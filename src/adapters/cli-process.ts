import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { missingAuth, missingRequirement, reviewerFailed } from "../core/errors.js";
import type { CliInvocation, CliRunResult } from "./cli-types.js";
import type { ReviewAdapterInput } from "./types.js";

const abortKillGraceMs = 1_000;
const defaultWindowsPathExt = ".COM;.EXE;.BAT;.CMD";
const execFileAsync = promisify(execFile);

type ExecCliFileOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  signal?: AbortSignal;
  timeout?: number;
  /** Close the child's stdin immediately, for CLIs that wait for stdin EOF. */
  closeStdin?: boolean;
};

export async function runCli(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<CliRunResult> {
  throwIfAborted(input.signal, `${invocation.executable} reviewer aborted before start`);
  const env = {
    ...(input.env ?? process.env),
    ...invocation.env,
  };
  for (const key of invocation.unsetEnv ?? []) {
    deleteEnvKey(env, key);
  }
  // runCli and policy probes share resolveExecutable, which expands PATHEXT for Windows shims.
  const resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  // A relative path was checked against this process's directory, not the child's.
  const executable =
    invocation.cwd === undefined ? resolvedExecutable : path.resolve(resolvedExecutable);

  return await new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, invocation.args, {
        cwd: invocation.cwd ?? input.cwd,
        env,
        detached: process.platform !== "win32",
        shell: shouldUseWindowsCommandShell(executable),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(classifyCliStartError(executable, error));
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let abortError: Error | undefined;
    let abortKillTimer: NodeJS.Timeout | undefined;

    const stopChild = (error: Error): void => {
      if (abortError !== undefined) {
        return;
      }
      abortError = error;
      killChildProcess(child, "SIGTERM");
      abortKillTimer = setTimeout(() => killChildProcess(child, "SIGKILL"), abortKillGraceMs);
    };
    const removeAbortListener = bindAbortSignal(input.signal, () =>
      stopChild(reviewerFailed(`${invocation.executable} reviewer aborted`)),
    );
    const inspectStdout = createStdoutLineInspector(invocation.inspectStdoutLine, stopChild);

    const debugChunks = createDebugChunkForwarder(input.debugOutput);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      inspectStdout?.(chunk);
      debugChunks?.write("stdout", chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      debugChunks?.write("stderr", chunk);
    });
    child.stdin.on("error", (error) => {
      if (isNodeErrorWithCode(error, "EPIPE")) {
        return;
      }
      rejectOnce(reviewerFailed(`${invocation.executable} stdin failed: ${error.message}`));
    });
    child.on("error", (error) => {
      removeAbortListener();
      if (abortKillTimer !== undefined) {
        clearTimeout(abortKillTimer);
      }
      if (isNodeErrorWithCode(error, "ENOENT")) {
        rejectOnce(missingRequirement(`CLI executable not found: ${executable}`));
        return;
      }
      rejectOnce(classifyCliStartError(executable, error));
    });
    child.on("close", (code, signal) => {
      removeAbortListener();
      if (invocation.terminateProcessGroupOnExit === true) {
        killChildProcess(child, "SIGKILL");
      }
      if (abortKillTimer !== undefined) {
        clearTimeout(abortKillTimer);
      }
      debugChunks?.flush();
      if (abortError !== undefined) {
        rejectOnce(abortError);
        return;
      }
      const result = {
        executable,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };
      if (code !== 0 && invocation.parsesNonzeroExit === true) {
        resolveOnce({ ...result, exitCode: code });
        return;
      }
      if (code !== 0) {
        const stderrDetail =
          invocation.stderrNotice === undefined
            ? result.stderr
            : result.stderr.replace(invocation.stderrNotice, "");
        const detail = stderrDetail.trim() || result.stdout.trim() || `signal ${signal ?? "none"}`;
        rejectOnce(classifyCliExit(invocation.executable, code, detail));
        return;
      }
      resolveOnce(result);
    });

    try {
      if (invocation.stdin !== undefined) {
        child.stdin.end(invocation.stdin);
      } else {
        child.stdin.end();
      }
    } catch (error) {
      rejectOnce(reviewerFailed(`${invocation.executable} stdin failed: ${errorMessage(error)}`));
    }

    function resolveOnce(result: CliRunResult): void {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    }

    function rejectOnce(error: Error): void {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    }
  });
}

/** Splits stdout into lines for an invocation's inspector, until it asks for a stop. */
function createStdoutLineInspector(
  inspect: CliInvocation["inspectStdoutLine"],
  stop: (error: Error) => void,
): ((chunk: Buffer) => void) | undefined {
  if (inspect === undefined) {
    return undefined;
  }

  const decoder = new StringDecoder("utf8");
  let partial = "";
  let stopped = false;
  return (chunk) => {
    if (stopped) {
      return;
    }
    const lines = (partial + decoder.write(chunk)).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const error = inspect(line);
      if (error !== undefined) {
        stopped = true;
        stop(error);
        return;
      }
    }
  };
}

/**
 * Decode child output per stream for the opt-in debug capture callback.
 * StringDecoder keeps multi-byte characters that straddle chunk boundaries
 * intact; flush() drains any undecoded remainder when the process closes.
 */
function createDebugChunkForwarder(
  debugOutput: ReviewAdapterInput["debugOutput"],
): { write(stream: "stdout" | "stderr", chunk: Buffer): void; flush(): void } | undefined {
  if (debugOutput === undefined) {
    return undefined;
  }

  const decoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };
  return {
    write(stream, chunk) {
      const text = decoders[stream].write(chunk);
      if (text !== "") {
        debugOutput.onChunk(stream, text);
      }
    },
    flush() {
      for (const stream of ["stdout", "stderr"] as const) {
        const text = decoders[stream].end();
        if (text !== "") {
          debugOutput.onChunk(stream, text);
        }
      }
    },
  };
}

function killChildProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (child.killed && signal === "SIGTERM") {
    return;
  }

  try {
    if (process.platform !== "win32" && child.pid !== undefined) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch {
    // Fall back to killing the direct child below.
  }

  child.kill(signal);
}

/** Anchor a relative path to this process's directory; a bare name still goes through PATH. */
export function absoluteUnlessBare(executable: string): string {
  return path.basename(executable) === executable ? executable : path.resolve(executable);
}

/** Always absolute, because some CLIs start in a directory other than the current one. */
export async function resolveExecutable(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string> {
  if (isPathLikeExecutable(executable)) {
    for (const candidate of executableSearchNames(executable, env)) {
      try {
        await assertExecutable(candidate);
        return path.resolve(candidate);
      } catch {
        // Keep searching PATHEXT candidates on Windows.
      }
    }
    throw missingRequirement(`CLI executable not found: ${executable}`);
  }

  for (const directory of (searchPath(env) ?? "").split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    for (const executableName of executableSearchNames(executable, env)) {
      const candidate = path.join(directory, executableName);
      try {
        await assertExecutable(candidate);
        return path.resolve(candidate);
      } catch {
        // Keep searching PATH.
      }
    }
  }

  throw missingRequirement(`CLI executable not found: ${executable}`);
}

/** Windows spells it "Path", and a copied environment loses the case-insensitive lookup. */
export function searchPath(
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env === undefined || env.PATH !== undefined || platform !== "win32") {
    return (env ?? process.env).PATH;
  }
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return key === undefined ? undefined : env[key];
}

function deleteEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  Reflect.deleteProperty(env, key);
  const normalized = key.toLowerCase();
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === normalized) {
      Reflect.deleteProperty(env, existingKey);
    }
  }
}

export async function execCliFile(
  executable: string,
  args: string[],
  options: ExecCliFileOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { closeStdin, ...execOptions } = options;
  const file = options.cwd === undefined ? executable : absoluteUnlessBare(executable);
  const pending = execFileAsync(file, args, {
    ...execOptions,
    shell: shouldUseWindowsCommandShell(file),
  });
  if (closeStdin) {
    pending.child.stdin?.end();
  }
  const { stdout, stderr } = await pending;
  return {
    stdout: String(stdout),
    stderr: String(stderr),
  };
}

export function executableSearchNames(
  executable: string,
  env: NodeJS.ProcessEnv | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32" || path.extname(executable)) {
    return [executable];
  }

  return [
    executable,
    ...windowsPathExtensions(env).map((extension) => `${executable}${extension}`),
  ];
}

export function shouldUseWindowsCommandShell(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && /\.(?:bat|cmd)$/i.test(executable);
}

function isPathLikeExecutable(executable: string): boolean {
  return (
    executable.includes(path.sep) || (process.platform === "win32" && executable.includes("/"))
  );
}

function windowsPathExtensions(env: NodeJS.ProcessEnv | undefined): string[] {
  const pathext = env?.PATHEXT ?? defaultWindowsPathExt;
  return pathext
    .split(";")
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));
}

export function trimForMetadata(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}...` : trimmed;
}

function classifyCliStartError(executable: string, error: unknown): Error {
  if (isNodeErrorWithCode(error, "ENOENT")) {
    return missingRequirement(`CLI executable not found: ${executable}`);
  }

  if (isNodeErrorWithCode(error, "ENOEXEC")) {
    return missingRequirement(
      `CLI executable is not runnable: ${executable}${macosStartHint(executable)}`,
    );
  }

  if (isNodeErrorWithCode(error, "EPERM") || isNodeErrorWithCode(error, "EACCES")) {
    return missingRequirement(
      `CLI executable is not permitted to run: ${executable}${macosStartHint(executable)}`,
    );
  }

  return reviewerFailed(
    `${executable} failed to start: ${errorMessage(error)}${macosStartHint(executable)}`,
  );
}

export function classifyCliExit(executable: string, code: number | null, detail: string): Error {
  if (/max_turns exceeded/i.test(detail)) {
    return reviewerFailed(`${executable} exited with code ${code}: ${detail}`);
  }

  if (isMissingAuthOutput(detail)) {
    return missingAuth(`${executable} authentication is missing or expired: ${detail}`);
  }

  return reviewerFailed(`${executable} exited with code ${code}: ${detail}`);
}

function isMissingAuthOutput(detail: string): boolean {
  return /\b(auth|authentication|login|logged in|api key|unauthorized|401|403)\b/i.test(detail);
}

async function assertExecutable(executable: string): Promise<void> {
  try {
    await access(executable, constants.X_OK);
  } catch {
    throw missingRequirement(`CLI executable not found: ${executable}`);
  }
}

function bindAbortSignal(signal: AbortSignal | undefined, abort: () => void): () => void {
  if (signal === undefined) {
    return () => {};
  }
  if (signal.aborted) {
    abort();
    return () => {};
  }
  signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal?.aborted) {
    throw reviewerFailed(message);
  }
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function macosStartHint(executable: string): string {
  if (process.platform !== "darwin") {
    return "";
  }

  return `\nOn macOS this can be caused by Gatekeeper quarantine or an unsigned executable. Run: diffwarden macos doctor --path ${shellQuote(executable)}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
