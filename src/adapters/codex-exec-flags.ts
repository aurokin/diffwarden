import { execCliFile } from "./cli-process.js";
import { codexExecReplacementFlags } from "./codex-tool-policy.js";

const helpProbes = new Map<string, Promise<ReadonlySet<string>>>();

/**
 * Which replacement flags this `codex exec` accepts, read from its help once per process.
 * A failed probe reports none, which keeps the older `-c` form that every version accepts.
 */
export function codexExecFlagSupport(
  executable: string,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlySet<string>> {
  let probe = helpProbes.get(executable);
  if (probe === undefined) {
    probe = execCliFile(executable, ["exec", "--help"], { env, timeout: 5_000, closeStdin: true })
      .then(({ stdout }) => {
        const listed = new Set(stdout.match(/--[a-z][a-z-]*/g));
        return new Set(
          codexExecReplacementFlags.map(({ flag }) => flag).filter((flag) => listed.has(flag)),
        );
      })
      .catch(() => new Set<string>());
    helpProbes.set(executable, probe);
  }
  return probe;
}

/** Move `-c key="value"` pairs to their dedicated `exec` flags where supported. */
export function applyCodexExecFlags(
  args: readonly string[],
  supported: ReadonlySet<string>,
): string[] {
  const globalArgs: string[] = [];
  // The flags reject repetition, whereas the last `-c` for a key wins.
  const execFlags = new Map<string, string>();
  const execIndex = args.indexOf("exec");
  for (let index = 0; index < execIndex; index += 1) {
    const arg = args[index] ?? "";
    const next = args[index + 1] ?? "";
    const replacement = codexExecReplacementFlags.find(
      ({ key, flag }) => arg === "-c" && next.startsWith(`${key}="`) && supported.has(flag),
    );
    if (replacement === undefined) {
      globalArgs.push(arg);
      continue;
    }
    execFlags.set(replacement.flag, JSON.parse(next.slice(replacement.key.length + 1)) as string);
    index += 1;
  }
  return [...globalArgs, "exec", ...[...execFlags].flat(), ...args.slice(execIndex + 1)];
}
