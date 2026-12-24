import type { CliStreamFormat } from "./cli-stream.js";
import type { ReviewAdapterInput, ReviewAdapterOutput, ReviewReviewerConfig } from "./types.js";

export type CliEngine = Exclude<ReviewReviewerConfig["sdk"], "fake">;

export type CliInvocation = {
  executable: string;
  resolvedExecutable?: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  unsetEnv?: string[];
  stdin?: string;
  /** Harmless stderr output to leave out of failure messages. */
  stderrNotice?: RegExp;
  outputPath?: string;
  /** End helper processes the CLI leaves running in its process group (POSIX only). */
  terminateProcessGroupOnExit?: boolean;
  droidLogGroupId?: string | undefined;
  droidSessionDirectory?: string;
  claudeAuthMode?: "api-key" | "claude-code";
  /**
   * Isolated HOME staged for the antigravity engine. When debug output is
   * requested, the adapter tails the transcript JSONL agy live-appends under
   * this home — a spend-free filesystem probe that never alters the
   * invocation (see antigravity-transcript.ts).
   */
  antigravityIsolatedHome?: string;
  /**
   * Set when the invocation's stdout is a JSONL event stream: either switched
   * to a native stream output mode (claude, droid) or always JSONL by default
   * (codex, opencode, copilot, pi). Debug stdout chunks are summarized through
   * this dialect whenever debug output is requested.
   */
  streamFormat?: CliStreamFormat;
  /**
   * Sees each stdout line as it arrives. A returned error stops the child and
   * fails the run, for problems that must not wait for the process to finish.
   */
  inspectStdoutLine?: (line: string) => Error | undefined;
  /**
   * Set when the engine explains a failed run on stdout: a nonzero exit then
   * reaches parseOutput, with CliRunResult.exitCode, instead of rejecting.
   */
  parsesNonzeroExit?: boolean;
  /** Invocation-level metadata merged into the run output metadata. */
  metadata?: Record<string, string>;
  captureMode: NonNullable<ReviewAdapterOutput["metadata"]>["captureMode"];
};

export type CliRunResult = {
  executable: string;
  stdout: string;
  stderr: string;
  /** Present only for a failed run handed to parseOutput (parsesNonzeroExit). */
  exitCode?: number | null;
};

export type CliSpec = {
  buildInvocation(input: ReviewAdapterInput, tempDir: string): Promise<CliInvocation>;
  parseOutput(result: CliRunResult, invocation: CliInvocation): Promise<ReviewAdapterOutput>;
};
