export const codexCliReviewBaseArgs = [
  "exec",
  "--json",
  "--sandbox",
  "read-only",
  "--ephemeral",
] as const;

export const codexCliOutputSchemaArg = "--output-schema";
export const codexCliOutputLastMessageArg = "--output-last-message";
export const codexCliCwdArg = "--cd";
export const codexCliPromptStdinArg = "-";
export const codexCliIgnoredRulesArg = "--ignore-rules";
export const codexCliIgnoredUserConfigArg = "--ignore-user-config";

export const codexAppServerExecEnabled = true;

export const codexAppServerThreadPermissionParams = {
  approvalPolicy: "never",
  sandbox: "read-only",
} as const;

export const codexAppServerReviewThreadParams = {
  ...codexAppServerThreadPermissionParams,
  ephemeral: true,
  experimentalRawEvents: false,
} as const;

export const codexAppServerTurnSandboxPolicy = {
  type: "readOnly",
  networkAccess: false,
} as const;

export const codexAppServerTurnPermissionParams = {
  approvalPolicy: "never",
  sandboxPolicy: codexAppServerTurnSandboxPolicy,
} as const;

/**
 * Tools a one-shot reviewer must not have, as Codex config keys. Verified against the model
 * request on codex-cli 0.177.3 and 0.180.0. `agents.enabled` is what removes the
 * collaboration tools and the "primary agent in a team" message; disabling the multi_agent
 * features alone does not. A config that enables multi_agent_v2 overrides `agents.enabled`,
 * so that feature must be off as well.
 *
 * `shell_snapshot` is not a tool. It starts the user's interactive shell in the repository,
 * outside the sandbox, and tools in shell startup files can run code the repository supplies
 * (a Bun-compiled tool ran its `bunfig.toml` preload).
 */
export const codexReviewToolConfig = {
  "agents.enabled": false,
  "tools.experimental_request_user_input.enabled": false,
  "features.goals": false,
  "features.hooks": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
  "features.shell_snapshot": false,
  "features.shell_snapshot_v2": false,
  "features.skill_mcp_dependency_install": false,
  "features.sleep_tool": false,
} as const;

/**
 * Full policy for homes Diffwarden creates. It lives in config.toml because Codex ignores
 * unknown keys there, while `--disable` and `-c` fail the run once a feature is retired.
 */
export const codexReviewHomeConfig = {
  approval_policy: "never",
  sandbox_mode: "read-only",
  ...codexReviewToolConfig,
  "features.apps": false,
  "features.browser_use": false,
  "features.computer_use": false,
  "features.image_generation": false,
  "features.in_app_browser": false,
  "features.plugins": false,
} as const;

export const codexReviewHomeConfigToml = Object.entries(codexReviewHomeConfig)
  .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
  .join("\n");

/** `-c` form of the same policy, for runs that must keep the user's CODEX_HOME. */
export const codexReviewConfigOverrides: readonly string[] = Object.entries(
  codexReviewHomeConfig,
).map(([key, value]) => `${key}=${JSON.stringify(value)}`);

/** `-c` settings that newer `codex exec` builds replaced with dedicated flags. */
export const codexExecReplacementFlags = [
  { key: "web_search", flag: "--web-search" },
  { key: "model_reasoning_effort", flag: "--effort" },
] as const;

export const codexNativeReviewOutput = "rendered-text";
export const codexNativeReviewStructuredFindings = false;
export const codexNativeReviewEffectiveWebSearchReason = "codex-native-review-disables-web-search";

export const codexAppServerDeveloperInstructions = [
  "You are running inside Diffwarden as a read-only code reviewer.",
  "Inspect the requested repository state and return only the requested review result.",
  "Complete the review without asking questions. Do not modify files or delegate the review.",
  "Read-only shell commands for file and Git inspection are allowed. Do not run tests, builds, health checks, or services.",
  "Command execution is currently enabled for this app-server transport, but approval escalations are denied and the sandbox is read-only.",
].join("\n");
