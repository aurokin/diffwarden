import type { AgentModeOption, AgentOptions, LocalAgentOptions } from "@cursor/sdk";
import { execCliFile } from "./cli-process.js";

// @cursor/sdk 1.0.27 added local tool allowlisting. Excluding task and mcp
// also prevents subagent delegation and custom MCP tools.
export const cursorReviewTools = ["read", "grep", "glob", "ls"] satisfies NonNullable<
  AgentOptions["tools"]
>;

export const cursorReviewMode = "plan" satisfies AgentModeOption;
export const cursorReviewAutoReview = true;
export const cursorReviewSettingSources = [] satisfies NonNullable<
  LocalAgentOptions["settingSources"]
>;
export const cursorReviewSandboxOptions = {
  enabled: true,
} satisfies NonNullable<LocalAgentOptions["sandboxOptions"]>;
export const cursorReviewMcpServers = {} satisfies NonNullable<AgentOptions["mcpServers"]>;

export const cursorCliReviewMode = "plan";
export const cursorCliSandboxMode = "enabled";

// Headless cursor-agent requires --trust, and a trusted workspace runs the repo's own code before
// the model answers: .cursor/hooks.json, .claude/settings.json hooks, and a repo-local
// node_modules/.bin/typescript-language-server (reproduced 2026-12-24 on 2026.08.04 and the
// current bundle; no documented flag turns this off). The review therefore starts in an empty
// temporary workspace and adds the repository with --add-dir, which loads none of them.
export const cursorCliWorkspaceDirectoryName = "cursor-workspace";
// --trust also records trust per workspace under $CURSOR_DATA_DIR/projects (default ~/.cursor).
// A temporary data directory keeps a review from trusting the repository for later sessions.
// Login and user configuration live elsewhere and are unaffected.
export const cursorCliDataDirEnvVar = "CURSOR_DATA_DIR";
export const cursorCliDataDirectoryName = "cursor-data";

export function cursorCliReviewPrompt(prompt: string, repositoryPath: string): string {
  return [
    `The repository under review is ${repositoryPath}; resolve relative paths in this prompt against it.`,
    "",
    prompt,
  ].join("\n");
}

// cursor-agent only accepts a --model value that exactly matches a listed id or a complete variant
// string. A partial override such as `id[effort=high]` exits with "Cannot use this model" when the
// model has other parameters, and the CLI's listing does not expose parameters to complete it.
export const cursorCliEffortAlternative =
  "set model to the variant you want instead, either an id from `cursor-agent models` or a complete variant such as 'claude-opus-4-8[context=1m,effort=high,fast=false]', or use the sdk transport";

/**
 * Help-text support probe for cursor-agent's native stream output mode. The
 * help output enumerates the --output-format values (live capture 2026-07-15:
 * "text | json | stream-json"), so both tokens must appear. FAIL CLOSED: any
 * probe failure (timeout, spawn error, nonzero exit) or a help text that does
 * not enumerate stream-json keeps the review on the verified json mode — the
 * probe must never switch the real review to an unverified output format.
 */
export async function cursorCliSupportsStreamJsonOutput(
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
      helpOutputHasToken(output, "--output-format") && helpOutputHasToken(output, "stream-json")
    );
  } catch {
    return false;
  }
}

function helpOutputHasToken(output: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escaped}(?=$|[^\\w-])`).test(output);
}
