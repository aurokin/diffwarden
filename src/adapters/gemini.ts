import { missingRequirement } from "../core/errors.js";
import { execCliFile } from "./cli-process.js";
import { geminiCliReviewPolicyCliFlags } from "./gemini-tool-policy.js";

export async function assertGeminiExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  requiredFlags: readonly string[] = geminiCliReviewPolicyCliFlags,
  cwd?: string,
): Promise<void> {
  let output: string;
  try {
    // Help printed with --skip-trust on the command line leaves that flag out (0.54.4, 0.74.1).
    const { stdout, stderr } = await execCliFile(executable, ["--help"], {
      ...(env !== undefined ? { env } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    output = `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Gemini executable policy preflight failed: ${detail}`);
  }

  const missingFlags = requiredFlags.filter((flag) => !helpOutputHasFlag(output, flag));
  if (missingFlags.length) {
    throw missingRequirement(
      `Gemini executable does not support Diffwarden review policy flags: ${missingFlags.join(", ")}. Upgrade Gemini CLI or configure a newer executable.`,
    );
  }
}

function helpOutputHasFlag(output: string, flag: string): boolean {
  const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escapedFlag}(?=$|[^\\w-])`).test(output);
}
