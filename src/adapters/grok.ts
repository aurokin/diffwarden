import { missingRequirement, reviewerFailed } from "../core/errors.js";
import { execCliFile } from "./cli-process.js";
import { grokCliReviewPolicyCliFlags } from "./grok-tool-policy.js";

export async function assertGrokExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  requiredFlags: readonly string[] = grokCliReviewPolicyCliFlags,
): Promise<void> {
  let output: string;
  try {
    const { stdout, stderr } = await execCliFile(executable, ["--help"], {
      ...(env !== undefined ? { env } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    output = `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Grok executable policy preflight failed: ${detail}`);
  }

  const missingFlags = requiredFlags.filter((flag) => !helpOutputHasFlag(output, flag));
  if (missingFlags.length) {
    throw missingRequirement(
      `Grok executable does not support Diffwarden review policy flags: ${missingFlags.join(", ")}. Upgrade Grok CLI or configure a newer executable.`,
    );
  }
}

/**
 * Help-text support probe for grok's native stream output mode. The help
 * output enumerates the --output-format values (live capture 2026-07-15:
 * "plain, json, streaming-json"), so both tokens must appear. Note the
 * spelling: grok's value is `streaming-json`, NOT claude's `stream-json` —
 * the token match requires the full hyphen-bounded word, so a help text
 * enumerating only `stream-json` fails the probe. FAIL CLOSED: any probe
 * failure (timeout, spawn error, nonzero exit) or a help text that does not
 * enumerate streaming-json keeps the review on the verified json mode — the
 * probe must never switch the real review to an unverified output format.
 */
export async function grokCliSupportsStreamingJsonOutput(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<boolean> {
  try {
    const { stdout, stderr } = await execCliFile(executable, ["--help"], {
      ...(env !== undefined ? { env } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      // CLIs that treat piped stdin as a prompt source wait for EOF before
      // printing anything (droid's probe stalled 10s without this).
      closeStdin: true,
    });
    const output = `${stdout}${stderr}`;
    return (
      helpOutputHasFlag(output, "--output-format") && helpOutputHasFlag(output, "streaming-json")
    );
  } catch {
    return false;
  }
}

/**
 * An unknown name in --tools makes Grok offer its whole toolset. Versions from 1.0.55 on say so on
 * stderr; 1.0.46 and earlier stay silent, but those know every name Diffwarden passes.
 */
export function assertGrokAppliedToolAllowlist(stderr: string): void {
  const unknownTool = stderr.match(/--tools "([^"]*)" names no tool/)?.[1];
  if (unknownTool !== undefined) {
    throw reviewerFailed(
      `Grok does not recognize the review tool "${unknownTool}" and offered its full toolset instead, so the result was discarded. Use a Grok version Diffwarden supports.`,
    );
  }
}

/**
 * Docker Desktop makes /var/run/docker.sock a symlink on macOS. Grok 1.0.13 through 1.0.75 cannot
 * start the read-only sandbox then; 1.0.116 can.
 */
export function grokSandboxStartError(errorMessage: string): Error | undefined {
  if (!/could not resolve runtime-socket deny path/.test(errorMessage)) {
    return undefined;
  }
  return reviewerFailed(
    `This Grok version cannot start its read-only sandbox here because a runtime socket, usually Docker's, is a symlink. Run "grok update" (1.0.116 works). Grok said: ${errorMessage}`,
  );
}

const grokEffortTiers = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Grok checks --reasoning-effort against the selected model's own list and, before contacting
 * the model, exits naming the levels it accepts. `off`, `minimal`, and `max` mean "the lowest" or
 * "the highest" to a reviewer config, so give the nearest accepted level; `off` has no nearest
 * level and leaves the model's default. Any other rejected level is the user's to correct.
 */
export function grokEffortFallback(
  requested: string | undefined,
  errorMessage: string,
): { effort: string | undefined } | undefined {
  const offeredList = errorMessage.match(
    /unknown effort level '[^']*'; use one of: ([\w-]+(?:, [\w-]+)*)/,
  )?.[1];
  if (offeredList === undefined) {
    return undefined;
  }
  if (requested === "off") {
    return { effort: undefined };
  }
  const offered = offeredList.split(", ");
  const known = grokEffortTiers.filter((tier) => tier !== "none" && offered.includes(tier));
  const nearest =
    requested === "minimal" ? known[0] : requested === "max" ? known.at(-1) : undefined;
  return nearest === undefined ? undefined : { effort: nearest };
}

function helpOutputHasFlag(output: string, flag: string): boolean {
  const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escapedFlag}(?=$|[^\\w-])`).test(output);
}
