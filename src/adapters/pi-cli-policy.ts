import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { missingRequirement } from "../core/errors.js";
import { execCliFile } from "./cli-process.js";
import { usesLegacyPiAzureProvider } from "./pi-provider.js";
import type { ReviewReviewerConfig } from "./types.js";

export const piCliNoApproveFlag = "--no-approve";

/**
 * Pi reads these from `.pi` in its working directory even with every resource flag in
 * piCliReviewSurfaceArgs. `settings.json` can name an `npmCommand` that Pi executes, and the other
 * two change the system prompt.
 *
 * Checked with hostile repositories: Pi 0.75.3 always loads them. Pi 0.79.0 through 1.11.0 load them
 * once the folder is trusted, and `--no-approve` turns that off.
 */
const piRepoConfigNames = ["settings.json", "SYSTEM.md", "APPEND_SYSTEM.md"];

export type PiCliSupport = {
  noApprove: boolean;
  maxEffort: boolean;
  /** Pi 1.0.3 and newer only know the Azure provider as `azure`. */
  azureRenamed: boolean;
};

export async function inspectPiCli(
  executable: string,
  env: NodeJS.ProcessEnv,
  reviewer: ReviewReviewerConfig,
  signal?: AbortSignal,
): Promise<PiCliSupport> {
  // Pi loads project settings before it handles --help, so never run it in the repository.
  const directory = await mkdtemp(path.join(tmpdir(), "diffwarden-pi-"));
  try {
    const probe = async (...args: string[]): Promise<string> => {
      const { stdout, stderr } = await execCliFile(executable, args, {
        cwd: directory,
        env,
        timeout: 15_000,
        ...(signal !== undefined ? { signal } : {}),
      });
      return `${stdout}\n${stderr}`;
    };
    const [help, version] = await Promise.all([
      probe("--no-extensions", "--no-session", "--help"),
      usesLegacyPiAzureProvider(reviewer) ? probe("--version") : "",
    ]);
    return {
      noApprove: /^\s*(?:-na, )?--no-approve\b/m.test(help),
      maxEffort: /--thinking\b[^\n]*\bmax\b/.test(help),
      azureRenamed: isAzureRenamed(version),
    };
  } catch (error) {
    signal?.throwIfAborted();
    throw missingRequirement(
      `Failed to inspect Pi executable: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

/** Refuse Pi versions that cannot be told to ignore the repository's own configuration. */
export async function assertPiCliIgnoresRepoConfig(
  cwd: string,
  support: PiCliSupport,
): Promise<void> {
  if (support.noApprove) return;
  for (const name of piRepoConfigNames) {
    const file = path.join(cwd, ".pi", name);
    if (await mayExist(file)) {
      throw missingRequirement(
        `Refusing to run Pi: this Pi version does not support ${piCliNoApproveFlag} and would load ${file} from the reviewed repository. Upgrade Pi to 0.79.0 or newer.`,
      );
    }
  }
}

function isAzureRenamed(versionOutput: string): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const [major = 0, minor = 0, patch = 0] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 0 || patch >= 3));
}

async function mayExist(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The provider error Pi records on its last assistant message. */
export function piCliErrorMessage(stdout: string): string | undefined {
  let detail: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    let event: { type?: unknown; message?: { role?: unknown; errorMessage?: unknown } } | null;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== "message_end" || event.message?.role !== "assistant") continue;
    const { errorMessage } = event.message;
    detail = typeof errorMessage === "string" ? errorMessage.trim() || undefined : undefined;
  }
  return detail;
}
