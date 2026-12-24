import { missingAuth, missingRequirement } from "../core/errors.js";
import { execCliFile } from "./cli-process.js";

/**
 * 1.1.9 added --disable-slash-commands and 1.1.18 stopped the prompt flag from swallowing the
 * flags after it. Before that, agy folds a flag it does not know into the paid prompt.
 */
export const antigravityMinimumReviewPolicyVersion = "1.1.18";
const antigravityLoginStatusVersion = "1.5.28";

export async function assertAntigravityExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string> {
  let output: string;
  try {
    const { stdout, stderr } = await execCliFile(executable, ["--version"], {
      ...(env !== undefined ? { env } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    output = `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Antigravity executable policy preflight failed: ${detail}`);
  }

  const version = antigravityVersion(output);
  if (version === undefined) {
    throw missingRequirement(
      "Antigravity executable policy preflight could not determine agy version. Upgrade Antigravity CLI or configure a newer executable.",
    );
  }

  if (compareVersions(version, antigravityMinimumReviewPolicyVersion) < 0) {
    throw missingRequirement(
      `Antigravity executable ${version} is older than Diffwarden's required review policy version ${antigravityMinimumReviewPolicyVersion}. Upgrade Antigravity CLI or configure a newer executable.`,
    );
  }
  return version;
}

export function antigravityCliEffort(effort: string): string {
  return effort === "off" ? "none" : effort;
}

/**
 * agy gained effort levels over time: max in 1.2.11, xhigh by 1.3.6, none by 1.5.27. The help
 * text lists the ones this build takes, and asking for help never starts a paid run.
 */
export async function assertAntigravityExecutableSupportsEffort(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  effort: string | undefined,
): Promise<void> {
  if (effort === undefined || ["low", "medium", "high"].includes(effort)) {
    return;
  }
  let help: string;
  try {
    const { stdout, stderr } = await execCliFile(executable, ["--help"], {
      ...(env !== undefined ? { env } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      closeStdin: true,
    });
    help = `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Antigravity effort preflight failed: ${detail}`);
  }
  const offered = help.match(/--effort\b[^\n]*\(([\w|]+)\)/)?.[1]?.split("|") ?? [];
  const requested = antigravityCliEffort(effort);
  if (!offered.includes(requested)) {
    throw missingRequirement(
      `This Antigravity executable does not support ${requested} effort${offered.length > 0 ? ` (it offers ${offered.join(", ")})` : ""}. Upgrade Antigravity CLI or choose another effort.`,
    );
  }
}

/**
 * Ask agy whether it is signed in, so a missing login fails here instead of as a 60-second wait
 * for a browser. Only a plain "not signed in" counts: the command also exits 1 when it cannot
 * reach Google to check, and it does not know about API-key setups (`usesLogin`).
 */
export async function assertAntigravitySignedIn(
  executable: string,
  version: string,
  options: { env: NodeJS.ProcessEnv; cwd: string; usesLogin: boolean },
): Promise<void> {
  if (!options.usesLogin || compareVersions(version, antigravityLoginStatusVersion) < 0) {
    return;
  }
  let output: string;
  try {
    await execCliFile(executable, ["login", "--status"], {
      env: options.env,
      cwd: options.cwd,
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
      closeStdin: true,
    });
    return;
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: unknown; stderr?: unknown };
    output = `${stdout ?? ""}${stderr ?? ""}`;
  }
  if (/not signed in/i.test(output)) {
    throw missingAuth(
      'Antigravity is not signed in, or its login is not reachable from the isolated home Diffwarden runs it in. Run "agy login", or set modelProvider and an API key in Antigravity\'s settings.',
    );
  }
}

/** Whether agy would authenticate with its Google login, rather than a key or gateway. */
export function antigravityUsesLogin(
  settings: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    settings.modelProvider === undefined &&
    settings.customModelsConfig === undefined &&
    settings.customModels === undefined &&
    settings.gcp === undefined &&
    !Object.keys(env).some((key) => key === "AGY_ADC_AUTH" || key.startsWith("AGY_LLM_GATEWAY"))
  );
}

export function antigravityVersion(output: string): string | undefined {
  return output.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
}

function compareVersions(left: string, right: string): number {
  const leftParts = versionParts(left);
  const rightParts = versionParts(right);
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const diff = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

function versionParts(version: string): number[] {
  return version.split(".").map((part) => Number.parseInt(part, 10) || 0);
}
