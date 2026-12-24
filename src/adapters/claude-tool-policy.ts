export const claudeReviewTools = ["Read", "Grep", "Glob"] as const;

/**
 * Defense in depth behind `--tools`: every other built-in named by SDK 0.3.357's
 * BUILTIN_TOOL_NAMES or the Claude Code tools reference (2026-12). Claude Code
 * accepts names it does not know, so listing newer or older tools is safe.
 */
export const claudeDisallowedTools = [
  "Bash",
  "PowerShell",
  "REPL",
  "Monitor",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Skill",
  "Workflow",
  "Artifact",
  "AskUserQuestion",
  "ClaudeDesign",
  "CodeHost",
  "CronCreate",
  "CronDelete",
  "CronList",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "ListAgents",
  "ListConnectors",
  "ListMcpResourcesTool",
  "ListPlugins",
  "ListSkills",
  "LSP",
  "McpEvents",
  "OfferChromeSetup",
  "Projects",
  "propose_skills",
  "PushNotification",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "ReadNotifications",
  "RemoteTrigger",
  "ReportFindings",
  "SavePlugin",
  "ScheduleWakeup",
  "SearchMcpRegistry",
  "SearchPlugins",
  "SearchSkills",
  "SendFeedback",
  "SendMessage",
  "SendUserFile",
  "SendUserMessage",
  "SetGoal",
  "ShareOnboardingGuide",
  "ShowOnboardingRolePicker",
  "SubagentHandback",
  "SuggestConnectors",
  "SuggestPluginInstall",
  "SuggestSkills",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WaitForMcpServers",
] as const;

/**
 * Tools Claude Code may add by itself, which cannot write, execute, or reach the
 * network: the --json-schema output tool, and EndConversation, which the tool
 * flags do not control.
 */
const claudeToleratedTools: readonly string[] = ["StructuredOutput", "EndConversation"];

/**
 * Tools the session offers beyond the review policy. An allowlist, not a match
 * against claudeDisallowedTools: a tool Diffwarden has never heard of is exactly
 * the one that must not run unnoticed.
 */
export function unexpectedClaudeTools(tools: readonly string[]): string[] {
  const allowed = new Set<string>([...claudeReviewTools, ...claudeToleratedTools]);
  return tools.filter((tool) => !allowed.has(tool));
}

/**
 * First Claude Code with permissions.blockReadsOutsideWorkingDirectories; it also
 * covers client_composed (2.1.248). Older versions ignore both silently, so this
 * has to be a version check: neither one shows in `--help`.
 */
export const claudeMinimumVersion = "2.1.257";

/** `--settings` value / SDK `settings` that confines file tools to the working directories. */
export const claudeReviewSettings = {
  permissions: { blockReadsOutsideWorkingDirectories: true },
};

/** Keeps the user's per-project auto memory out of the review, and the review out of it. */
export const claudeReviewEnv = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } as const;

/**
 * Working directories beyond cwd. A review may start in a subdirectory, and the
 * read block would otherwise refuse the rest of the repository. Claude Code
 * resolves links on both sides, so /tmp and /private/tmp spellings both match.
 */
export function claudeAdditionalDirectories(cwd: string, repoRoot: string | undefined): string[] {
  return repoRoot === undefined || repoRoot === cwd ? [] : [repoRoot];
}

export const claudeSdkReviewPolicyCliFlags = [
  "--allowedTools",
  "--disallowedTools",
  "--tools",
  "--strict-mcp-config",
  "--permission-mode",
  "--no-session-persistence",
] as const;

export const claudeCliReviewPolicyCliFlags = [
  ...claudeSdkReviewPolicyCliFlags,
  "--mcp-config",
  "--no-chrome",
  "--disable-slash-commands",
  "--setting-sources",
  "--json-schema",
  "--settings",
  "--add-dir",
  "--input-format",
] as const;

/** Probed against `--help`; absence degrades behavior instead of failing preflight. */
export const claudeCliOptionalCliFlags = [
  "--system-prompt",
  "--bare",
  "--fallback-model",
  "--max-budget-usd",
] as const;

export function claudeReviewToolList(): string[] {
  return [...claudeReviewTools];
}

export function claudeDisallowedToolList(): string[] {
  return [...claudeDisallowedTools];
}

export function claudeCliReviewToolsArg(): string {
  return claudeReviewTools.join(",");
}

export function claudeCliDisallowedToolsArg(): string {
  return claudeDisallowedTools.join(",");
}
