import { realpath } from "node:fs/promises";
import path from "node:path";
import type { PermissionRequest, PermissionRequestResult } from "@github/copilot-sdk";
import type { PermissionHandler } from "@github/copilot-sdk";

// Verified with session.tools.getCurrentMetadata on SDK runtime 1.0.83 and with CLI 1.0.79 and
// 1.0.129: content search is named `rg` for GPT models and `grep` for every other model. A
// session therefore resolves only one of the two and reports the other as unknown.
export const copilotReviewReadTools = ["view"] as const;
export const copilotReviewContentSearchTools = ["grep", "rg"] as const;
export const copilotReviewFileSearchTools = ["glob"] as const;
export const copilotReviewSearchTools = [
  ...copilotReviewContentSearchTools,
  ...copilotReviewFileSearchTools,
] as const;
export const copilotReviewAvailableTools = [
  ...copilotReviewReadTools,
  ...copilotReviewSearchTools,
] as const;
export const copilotSdkReviewAvailableTools = copilotReviewAvailableTools.map(
  (tool) => `builtin:${tool}`,
);

export const copilotReviewExcludedTools = [
  "create",
  "edit",
  "insert",
  "str_replace_editor",
  "bash",
  "shell",
  "web_fetch",
  "web_search",
  "delegate",
  "fleet",
  "task",
  "subagent",
  "memory",
] as const;

export const copilotCliReviewDeniedToolPatterns = ["write", "shell", "url"] as const;
export const copilotCliDisableMcpServerFlag = "--disable-mcp-server";
// CLI 1.0.129 help lists only the long name; 1.0.79 lists both, so the long name works for each.
export const copilotCliEffortFlag = "--reasoning-effort";
// Remote-session opt-outs, newest first. CLI 1.0.129 dropped --no-remote from its help in favor
// of --sync-session, while older CLIs only document --no-remote. Pass the documented one.
export const copilotCliRemoteOptOuts = [
  { flag: "--sync-session", arg: "--sync-session=off" },
  { flag: "--no-remote", arg: "--no-remote" },
] as const;

/** Ambient variables that let the reviewed workspace load code, config, or broader access. */
export const copilotUnsafeEnvKeys = [
  "COPILOT_ALLOW_ALL",
  "COPILOT_CUSTOM_INSTRUCTIONS_DIRS",
  "COPILOT_SKILLS_DIRS",
  "GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS",
  "GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS",
  "GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP",
] as const;

export const copilotCliReviewPolicyCliFlags = [
  "-C",
  "-p",
  "--output-format",
  "--stream",
  "--available-tools",
  "--excluded-tools",
  "--allow-all-tools",
  "--deny-tool",
  "--disable-builtin-mcps",
  "--no-custom-instructions",
  "--no-ask-user",
  "--no-auto-update",
  "--disallow-temp-dir",
  "--add-dir",
] as const;

export function copilotCliReviewPolicyFlagsForArgs(args: readonly string[]): string[] {
  const flags: string[] = [...copilotCliReviewPolicyCliFlags];
  for (const optionalFlag of [copilotCliDisableMcpServerFlag, "--model", copilotCliEffortFlag]) {
    if (args.some((arg) => arg === optionalFlag || arg.startsWith(`${optionalFlag}=`))) {
      flags.push(optionalFlag);
    }
  }
  return flags;
}

export const copilotReviewPolicyName = "read-search-allowlist";

export function copilotReviewAvailableToolsArg(): string {
  // Copilot CLI 1.0.60 documents bare --available-tools names; source-qualified
  // builtin:* filters are available through the SDK session options instead. CLI runs
  // use a run-scoped home/settings file, disabled extensions/plugins/MCP, and deny rules
  // to keep same-name non-builtin tools out of the review surface.
  return copilotReviewAvailableTools.join(",");
}

export function copilotReviewExcludedToolsArg(): string {
  return copilotReviewExcludedTools.join(",");
}

/**
 * Explain what a resolved tool list lacks, or return undefined when a review can read, search
 * contents, and find files. Copilot silently drops allowlisted names it does not know, so a
 * renamed tool would otherwise leave reviews without search.
 */
export function copilotReviewToolGap(resolvedTools: readonly string[]): string | undefined {
  const missing = [
    copilotReviewReadTools,
    copilotReviewContentSearchTools,
    copilotReviewFileSearchTools,
  ].filter((group) => !group.some((tool) => resolvedTools.includes(tool)));
  if (missing.length === 0) {
    return undefined;
  }
  const available = resolvedTools.length === 0 ? "none" : resolvedTools.join(", ");
  return `missing ${missing.map((group) => group.join("/")).join(", ")} (resolved: ${available})`;
}

export function copilotToolGapMessage(source: string, gap: string): string {
  return `${source} did not expose the tools a review needs: ${gap}. Copilot may have renamed its built-in tools; update Diffwarden or use a compatible Copilot runtime.`;
}

export function copilotReviewPolicyMetadata(): Record<string, unknown> {
  return {
    copilotToolPolicy: copilotReviewPolicyName,
    copilotAllowedTools: [...copilotReviewAvailableTools],
    copilotSdkAllowedTools: [...copilotSdkReviewAvailableTools],
    copilotAllowedToolSources: ["builtin"],
    copilotReadTools: [...copilotReviewReadTools],
    copilotSearchTools: [...copilotReviewSearchTools],
    copilotExcludedTools: [...copilotReviewExcludedTools],
    copilotDeniedToolPatterns: [...copilotCliReviewDeniedToolPatterns],
    copilotCliPromptTransport: "prompt-file",
    copilotCliHome: "run-scoped",
    copilotCliToolFilterFormat: "bare-tool-names",
    copilotBuiltinMcps: "disabled",
    copilotConfiguredMcps: "disabled",
    copilotCustomInstructions: "disabled",
    copilotSkills: "run-scoped-home",
    copilotPlugins: "run-scoped-home",
    copilotHooks: "disabled",
    copilotAskUser: "disabled",
    copilotRemoteControl: "disabled",
    copilotTempDirAccess: "run-scoped-tool-output-dir",
  };
}

export function createCopilotSdkPermissionHandler(
  cwd: string,
  extraReadRoots: readonly string[] = [],
): PermissionHandler {
  const roots = [cwd, ...extraReadRoots].map((root) => path.resolve(root));
  return async (request) => copilotSdkPermissionHandler(request, roots);
}

async function copilotSdkPermissionHandler(
  request: PermissionRequest,
  roots: readonly string[],
): Promise<PermissionRequestResult> {
  if (request.kind !== "read") {
    return {
      kind: "reject",
      feedback: `Diffwarden Copilot reviews allow read/search tools only; denied ${request.kind} permission request.`,
    };
  }

  for (const root of roots) {
    const requestedPath = path.resolve(root, request.path);
    if (await isPathWithinDirectory(requestedPath, root)) {
      return { kind: "approve-once" };
    }
  }

  return {
    kind: "reject",
    feedback:
      "Diffwarden Copilot reviews only approve reads inside the review workspace or run-scoped tool-output temp directory.",
  };
}

async function isPathWithinDirectory(candidate: string, root: string): Promise<boolean> {
  const [resolvedCandidate, resolvedRoot] = await Promise.all([
    realpath(candidate).catch(() => candidate),
    realpath(root).catch(() => root),
  ]);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
