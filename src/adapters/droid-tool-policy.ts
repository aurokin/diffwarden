import { DiffwardenError, missingRequirement } from "../core/errors.js";
import { execCliFile } from "./cli-process.js";
import {
  droidFolderTrustFlag,
  droidGuardedEnv,
  withDroidNeutralDirectory,
} from "./droid-repo-config.js";

export const droidCliReviewAllowedTools = [
  "read-cli",
  "glob-search-cli",
  "grep_tool_cli",
  "ls-cli",
  "exit-spec-mode",
] as const;
export const droidSdkReviewAllowedTools = ["Read", "Glob", "Grep", "LS", "ExitSpecMode"] as const;

/**
 * Harness tools Droid keeps available whatever the tool controls say: "Droid also
 * keeps `ToolSearch`, to load listed tools on demand"
 * (https://docs.factory.ai/sdk/typescript, "Tool controls", read 2026-12-24).
 * Probed 0.218.0 through 1.41.0: it is the only tool that survives `disabledToolIds`.
 * The docs also exempt Script, WaitForScript, and AskUser, but those can be disabled
 * here, so they stay violations.
 */
export const droidSdkExemptHarnessTools = ["ToolSearch"] as const;

/** 0.212.0 renamed `--enabled-tools`; the old spelling became a hidden alias. */
const droidToolAllowlistFlags = ["--only-tools", "--enabled-tools"] as const;
/** Hidden from help. Accepted from 0.251.0; 0.230.0 and older reject it. */
const droidDirectToolsArgs = ["--tool-execution-mode", "direct-only"] as const;

export const droidCliReviewPolicyCliFlags = [
  "--cwd",
  "--output-format",
  "--use-spec",
  "--file",
  "--spec-model",
  "--spec-reasoning-effort",
  "--tag",
  "--enabled-tools",
  "--list-tools",
  "--log-group-id",
] as const;

const droidCliRequiredReviewPolicyCliFlags = [
  "--cwd",
  "--output-format",
  "--use-spec",
  "--file",
  "--tag",
  "--list-tools",
] as const;

export type DroidCliReviewPolicySupport = {
  logGroupId: boolean;
  /** Allowlist flag and any companion flags, as verified against `--list-tools`. */
  toolArgs: readonly string[];
  folderTrust: boolean;
  /** The effort to pass, after lowering `max` for models that do not list it. */
  effort?: string;
  /** Present only when the stream-json probe ran (streaming was requested). */
  streamJson?: boolean;
};

export type DroidCliReviewPolicyOptions = {
  cwd?: string;
  model?: string;
  effort?: string;
  /** Set true only when stream output was requested; adds the stream-json probe. */
  streamJson?: boolean;
};

export function droidCliReviewAllowedToolsArg(): string {
  return droidCliReviewAllowedTools.join(",");
}

export function droidSdkReviewAllowedToolList(): string[] {
  return [...droidSdkReviewAllowedTools];
}

export function droidCliReviewPolicyMetadata(): Record<string, unknown> {
  return {
    droidInteractionMode: "spec",
    droidAutonomyLevel: "default-readonly",
    droidToolPolicy: "allowlist",
    droidAllowedTools: [...droidCliReviewAllowedTools],
    droidMissionMode: "disabled",
  };
}

export function droidSdkReviewPolicyMetadata(): Record<string, unknown> {
  return {
    droidInteractionMode: "spec",
    droidAutonomyLevel: "off",
    droidToolPolicy: "allowlist",
    droidAllowedTools: [...droidSdkReviewAllowedTools],
  };
}

export async function assertDroidExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  options: DroidCliReviewPolicyOptions = {},
): Promise<DroidCliReviewPolicySupport> {
  const guardedEnv = droidGuardedEnv(env ?? process.env);
  // Droid starts the MCP servers of its working directory even to list tools, so
  // no probe may run in, or point --cwd at, the repository under review.
  return await withDroidNeutralDirectory(
    { cwd: options.cwd ?? process.cwd(), env: guardedEnv },
    async (neutralCwd) => {
      const output = await droidExecHelp(executable, guardedEnv, neutralCwd);
      const missingFlags = requiredDroidCliReviewPolicyFlags(options).filter(
        (flag) => !helpOutputHasFlag(output, flag),
      );
      const toolFlag = droidToolAllowlistFlags.find((flag) => helpOutputHasFlag(output, flag));
      if (toolFlag === undefined) missingFlags.push(droidToolAllowlistFlags.join(" or "));
      if (missingFlags.length || toolFlag === undefined) {
        throw missingRequirement(
          `Droid executable does not support Diffwarden review policy flags: ${missingFlags.join(", ")}. Upgrade Droid CLI or configure a newer executable.`,
        );
      }

      const effort = supportedDroidEffort(output, options);
      const toolArgs = await assertDroidToolAllowlist(
        executable,
        guardedEnv,
        { ...options, ...(effort !== undefined ? { effort } : {}) },
        neutralCwd,
        toolFlag,
      );

      return {
        logGroupId: helpOutputHasFlag(output, "--log-group-id"),
        toolArgs,
        folderTrust: helpOutputHasFlag(output, droidFolderTrustFlag),
        ...(effort !== undefined ? { effort } : {}),
        ...(options.streamJson === true
          ? {
              streamJson: await droidCliSupportsStreamJsonOutput(
                executable,
                guardedEnv,
                neutralCwd,
              ),
            }
          : {}),
      };
    },
  );
}

/** Whether Droid can be told to ignore the repository's own configuration. */
export async function droidSupportsFolderTrust(
  executable: string,
  input: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal | undefined },
): Promise<boolean> {
  return await withDroidNeutralDirectory(input, async (neutralCwd) =>
    helpOutputHasFlag(
      await droidExecHelp(executable, droidGuardedEnv(input.env), neutralCwd, input.signal),
      droidFolderTrustFlag,
    ),
  );
}

async function droidExecHelp(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const { stdout, stderr } = await execCliFile(executable, ["exec", "--help"], {
      cwd,
      env,
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
      ...(signal !== undefined ? { signal } : {}),
    });
    return `${stdout}${stderr}`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Droid executable policy preflight failed: ${detail}`);
  }
}

/**
 * Droid help does not enumerate --output-format values, so probe by running
 * exec with the format and no prompt: argument validation happens before any
 * prompt handling or model spend, and an unsupported value prints
 * "Invalid --output-format value" while a supported one fails on the missing
 * prompt. Unsupported or inconclusive probes degrade (json mode stays); they
 * never fail the review.
 */
async function droidCliSupportsStreamJsonOutput(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<boolean> {
  try {
    const { stdout, stderr } = await execCliFile(
      executable,
      ["exec", "--output-format", "stream-json"],
      {
        cwd,
        env,
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
        // Droid treats piped stdin as a prompt source and waits for EOF
        // before rejecting the missing prompt; leaving stdin open would stall
        // the probe until the timeout.
        closeStdin: true,
      },
    );
    return !droidInvalidOutputFormat(`${stdout}${stderr}`);
  } catch (error) {
    if (droidInvalidOutputFormat(execCliErrorText(error))) {
      return false;
    }
    // An inconclusive probe (timeout, spawn failure) must not switch the real
    // review to an unverified output format; staying on json is always safe.
    return probeExitedWithoutFormatComplaint(error);
  }
}

function droidInvalidOutputFormat(output: string): boolean {
  return (
    /--output-format|output format/i.test(output) &&
    /invalid|unknown|unsupported|unexpected/i.test(output)
  );
}

/** True only for a clean nonzero exit, the expected missing-prompt rejection. */
function probeExitedWithoutFormatComplaint(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { code?: unknown; killed?: unknown; signal?: unknown };
  return (
    typeof record.code === "number" &&
    record.killed !== true &&
    (record.signal === null || record.signal === undefined)
  );
}

function execCliErrorText(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return String(error);
  }
  const record = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return [record.stdout, record.stderr, record.message]
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

/** Returns the tool flags that produced exactly the review allowlist. */
async function assertDroidToolAllowlist(
  executable: string,
  env: NodeJS.ProcessEnv,
  options: DroidCliReviewPolicyOptions,
  neutralCwd: string,
  toolFlag: string,
): Promise<string[]> {
  const listTools = async (toolArgs: readonly string[]): Promise<Set<string>> => {
    const args = [
      "exec",
      "--list-tools",
      "--cwd",
      neutralCwd,
      "--output-format",
      "json",
      "--use-spec",
      ...toolArgs,
      ...(options.model !== undefined ? ["--spec-model", options.model] : []),
      ...(options.effort !== undefined ? ["--spec-reasoning-effort", options.effort] : []),
    ];
    const { stdout } = await execCliFile(executable, args, {
      cwd: neutralCwd,
      env,
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    return droidAllowedToolIdsFromListToolsJson(stdout);
  };

  let toolArgs: string[] = [toolFlag, droidCliReviewAllowedToolsArg()];
  let actualTools: Set<string>;
  try {
    // Without direct-only, newer versions add Script tools that run model-written
    // code. Help never mentions the flag, so try it and fall back when rejected.
    const directArgs = [...toolArgs, ...droidDirectToolsArgs];
    const direct =
      toolFlag === "--only-tools"
        ? await listTools(directArgs).catch((error: unknown) => {
            if (/unknown option|invalid flags/i.test(execCliErrorText(error))) return undefined;
            throw error;
          })
        : undefined;
    if (direct !== undefined) toolArgs = directArgs;
    actualTools = direct ?? (await listTools(toolArgs));
  } catch (error) {
    if (error instanceof DiffwardenError) throw error;
    // Droid checks the model here and, unlike its help text, knows aliases such as
    // claude-opus-*, custom models, and models added after the release.
    if (options.model !== undefined && /invalid model/i.test(execCliErrorText(error))) {
      throw missingRequirement(
        `Droid executable does not accept requested model: ${options.model}.`,
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Droid executable tool allowlist preflight failed: ${detail}`);
  }

  const expectedTools = new Set<string>(droidCliReviewAllowedTools);
  const missingTools = [...expectedTools].filter((tool) => !actualTools.has(tool));
  const unexpectedTools = [...actualTools].filter((tool) => !expectedTools.has(tool));
  if (missingTools.length || unexpectedTools.length) {
    throw missingRequirement(
      `Droid executable does not enforce Diffwarden review tool allowlist. Missing: ${formatList(missingTools)}. Unexpected: ${formatList(unexpectedTools)}.`,
    );
  }
  return toolArgs;
}

function droidAllowedToolIdsFromListToolsJson(stdout: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Droid executable returned invalid tool list JSON: ${detail}`);
  }
  if (!Array.isArray(parsed)) {
    throw missingRequirement("Droid executable returned an invalid tool list payload.");
  }

  const tools = new Set<string>();
  for (const tool of parsed) {
    if (
      typeof tool === "object" &&
      tool !== null &&
      "currentlyAllowed" in tool &&
      tool.currentlyAllowed === true &&
      "id" in tool &&
      typeof tool.id === "string"
    ) {
      tools.add(tool.id);
    }
  }
  return tools;
}

/** Droid accepts any effort for any model, so check it against the help text. */
function supportedDroidEffort(
  helpOutput: string,
  options: DroidCliReviewPolicyOptions,
): string | undefined {
  const { effort } = options;
  const models = parseDroidCliModels(helpOutput);
  const modelId =
    options.model === undefined
      ? models.defaultModelId
      : droidCliModelIdForHelpLookup(options.model, models);
  const supported = modelId === undefined ? undefined : models.get(modelId)?.supportedEfforts;
  if (effort === undefined || !supported?.size || supported.has(effort)) {
    return effort;
  }
  if (effort === "max" && supported.has("xhigh")) {
    return "xhigh";
  }
  throw missingRequirement(
    `Droid executable model ${modelId} does not support reasoning effort ${effort}. Supported efforts: ${[...supported].join(", ")}.`,
  );
}

function requiredDroidCliReviewPolicyFlags(options: DroidCliReviewPolicyOptions): string[] {
  return [
    ...droidCliRequiredReviewPolicyCliFlags,
    ...(options.model !== undefined ? ["--spec-model"] : []),
    ...(options.effort !== undefined ? ["--spec-reasoning-effort"] : []),
  ];
}

function helpOutputHasFlag(output: string, flag: string): boolean {
  const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escapedFlag}(?=$|[^\\w-])`).test(output);
}

type DroidCliModelInfo = {
  displayName: string;
  supportedEfforts: Set<string>;
};

type DroidCliModelRegistry = Map<string, DroidCliModelInfo> & {
  defaultModelId?: string;
};

function parseDroidCliModels(output: string): DroidCliModelRegistry {
  const models = new Map<string, DroidCliModelInfo>() as DroidCliModelRegistry;
  let section: "available" | "details" | undefined;
  const displayToModelIds = new Map<string, string[]>();

  for (const line of output.split(/\r?\n/)) {
    if (line.trim() === "Available Models:") {
      section = "available";
      continue;
    }
    if (line.trim() === "Model details:") {
      section = "details";
      continue;
    }
    if (section === "available") {
      const match = line.match(/^\s{2}(\S+)\s{2,}(.+?)\s*$/);
      if (match === null) {
        continue;
      }
      const modelId = match[1];
      const rawDisplayName = match[2];
      if (modelId === undefined || rawDisplayName === undefined) {
        continue;
      }
      const displayName = normalizeDroidModelDisplayName(rawDisplayName);
      models.set(modelId, { displayName, supportedEfforts: new Set() });
      const modelIds = displayToModelIds.get(displayName) ?? [];
      modelIds.push(modelId);
      displayToModelIds.set(displayName, modelIds);
      if (/\(default\)/.test(rawDisplayName)) {
        models.defaultModelId = modelId;
      }
      continue;
    }
    if (section === "details") {
      const match = line.match(
        /^\s*-\s+(.+?): supports reasoning: \S+; supported: \[([^\]]*)\]; default: \S+/,
      );
      if (match === null) {
        continue;
      }
      const rawDisplayName = match[1];
      const rawSupportedEfforts = match[2];
      if (rawDisplayName === undefined || rawSupportedEfforts === undefined) {
        continue;
      }
      const displayName = normalizeDroidModelDisplayName(rawDisplayName);
      const supportedEfforts = new Set(
        rawSupportedEfforts
          .split(",")
          .map((effort) => effort.trim())
          .filter((effort) => effort.length > 0),
      );
      for (const modelId of displayToModelIds.get(displayName) ?? []) {
        const model = models.get(modelId);
        if (model !== undefined) {
          model.supportedEfforts = supportedEfforts;
        }
      }
    }
  }

  return models;
}

function droidCliModelIdForHelpLookup(
  model: string | undefined,
  models: DroidCliModelRegistry,
): string | undefined {
  if (model === undefined || model.startsWith("custom:")) {
    return model;
  }
  if (models.has(model)) {
    return model;
  }

  const slashIndex = model.indexOf("/");
  if (slashIndex === -1) {
    return undefined;
  }

  const bareModel = model.slice(slashIndex + 1);
  return models.has(bareModel) ? bareModel : undefined;
}

function normalizeDroidModelDisplayName(value: string): string {
  return value.replace(/\s+\(default\)$/, "").trim();
}

function formatList(values: readonly string[]): string {
  return values.length ? values.join(", ") : "none";
}
