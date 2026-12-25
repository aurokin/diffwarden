import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { buildTextAdapterOutput } from "../core/adapter-output.js";
import {
  DiffwardenError,
  missingAuth,
  missingRequirement,
  reviewerFailed,
} from "../core/errors.js";
import { reviewResultJsonSchema } from "../core/schema.js";
import {
  type ClaudeResultMessage,
  type ClaudeRunObservation,
  claudeRanModelMetadata,
  claudeResultFailure,
  createClaudeRunObservation,
  formatClaudeResultError,
  observeClaudeMessage,
} from "./claude-run.js";
import { claudeModelCanDisableThinking } from "./claude-thinking.js";
import {
  claudeAdditionalDirectories,
  claudeCliOptionalCliFlags,
  claudeDisallowedToolList,
  claudeMinimumVersion,
  claudeReviewEnv,
  claudeReviewSettings,
  claudeReviewToolList,
  claudeSdkReviewPolicyCliFlags,
} from "./claude-tool-policy.js";
import { execCliFile, resolveExecutable } from "./cli-process.js";
import {
  effortResolutionMetadata,
  mergeResolutionMetadataRecords,
  modelResolutionMetadata,
  sdkOutputMetadata,
  sdkPreflightMetadata,
} from "./metadata.js";
import { activitySinkFromDebugOutput } from "./reviewer-activity.js";
import type {
  ListModelsInput,
  ModelCatalogEntry,
  ReviewAdapter,
  ReviewAdapterInput,
  ReviewAdapterOutput,
  ReviewAdapterPreflightInput,
  ReviewAdapterPreflightResult,
  RunStructuredInput,
  RunStructuredOutput,
} from "./types.js";

const defaultClaudeModel = "sonnet";
const defaultClaudeExecutable = "claude";

type ClaudeAdapterDependencies = {
  loadSdk: () => Promise<ClaudeSdk>;
  resolveRuntime: (
    input: Pick<ReviewAdapterInput | ReviewAdapterPreflightInput, "env" | "reviewer">,
  ) => Promise<ClaudeRuntime>;
};

type ClaudeNativeEffort = "low" | "medium" | "high" | "xhigh" | "max";

type ClaudeRunContext = {
  kind: "claude";
  runtime: ClaudeRuntime;
  /** Native effort to send. Absent with a requested "off" means thinking is disabled. */
  resolvedEffort?: ClaudeNativeEffort;
  /** A diffwarden-default effort the model rejected at preflight; omit effort entirely. */
  effortDropped?: boolean;
  /** Catalog-validated fallback model resolved at preflight; absent means no fallback. */
  fallbackModel?: string;
};

const defaultClaudeAdapterDependencies: ClaudeAdapterDependencies = {
  loadSdk: loadClaudeSdk,
  resolveRuntime: resolveClaudeRuntime,
};

export function createClaudeAdapter(
  dependencies: ClaudeAdapterDependencies = defaultClaudeAdapterDependencies,
): ReviewAdapter {
  return {
    name: "claude",
    async preflight(input: ReviewAdapterPreflightInput): Promise<ReviewAdapterPreflightResult> {
      return (await prepareClaudeAdapter(dependencies, input)).preflight;
    },
    async prepare(input: ReviewAdapterPreflightInput) {
      return prepareClaudeAdapter(dependencies, input);
    },
    async run(input: ReviewAdapterInput): Promise<ReviewAdapterOutput> {
      const { query } = await dependencies.loadSdk();
      const runContext = claudeRunContext(input.runContext);
      const runtime = runContext?.runtime ?? (await dependencies.resolveRuntime(input));
      const resolvedEffort =
        runContext !== undefined
          ? runContext.resolvedEffort
          : claudeUncataloguedEffort(input.reviewer);
      // Only prepare() can prove a drop; runs without a run context pass the
      // configured effort through and leave rejection to the platform.
      const effortDropped = runContext?.effortDropped === true;
      const fallbackModel =
        runContext !== undefined
          ? runContext.fallbackModel
          : (input.reviewer.fallbackModel ??
            claudeDefaultFallbackModel(input.reviewer.model ?? defaultClaudeModel));

      try {
        const { result: structuredResult, observation } = await runClaudeQuery({
          query,
          input,
          runtime,
          resolvedEffort,
          effortDropped,
          fallbackModel,
          outputFormat: true,
        });

        const output = {
          input,
          result: structuredResult,
          observation,
          runtime,
          resolvedEffort,
          effortDropped,
          fallbackModel,
        };

        if (structuredResult.subtype === "error_max_structured_output_retries") {
          // SDK 0.3.260 adds validation errors to this subtype, but still no
          // candidate review for the repair stage to transcribe. Return labeled empty
          // output so core runs its single labeled retry instead of failing.
          return buildTextAdapterOutput({
            text: "",
            metadata: claudeOutputMetadata({
              ...output,
              captureMode: "text",
              fallbackReason: structuredResult.subtype,
            }),
          });
        }

        const failure = claudeResultFailure(structuredResult);
        if (failure !== undefined) {
          throw failure;
        }

        if (structuredResult.structured_output !== undefined) {
          // Schema validation happens in core: an invalid payload is repair
          // material for the shared repair stage, not an adapter concern.
          return {
            structured: structuredResult.structured_output,
            metadata: claudeOutputMetadata({ ...output, captureMode: "native-structured" }),
          };
        }

        return buildTextAdapterOutput({
          text: structuredResult.result ?? "",
          metadata: claudeOutputMetadata({
            ...output,
            captureMode: "text",
            fallbackReason: "missing_structured_output",
          }),
        });
      } catch (error) {
        if (error instanceof DiffwardenError) {
          throw error;
        }

        const detail = error instanceof Error ? error.message : String(error);
        throw reviewerFailed(`Claude reviewer failed: ${detail}`);
      }
    },
    // Deliberately not wired to reviewer activity/debug output: repair and
    // one-shot invocations never emit debug output by construction
    // (RunStructuredInput carries no debugOutput channel).
    async runStructured(input: RunStructuredInput): Promise<RunStructuredOutput> {
      const { query } = await dependencies.loadSdk();
      const runContext = claudeRunContext(input.runContext);
      const runtime = runContext?.runtime ?? (await dependencies.resolveRuntime(input));
      const abortBridge = createAbortBridge(input.signal);
      const queryOptions: ClaudeQueryOptions = {
        cwd: input.cwd,
        model: input.reviewer.model ?? defaultClaudeModel,
        // Most restricted invocation: a structured one-shot reads no files and runs no tools.
        tools: [],
        allowedTools: [],
        disallowedTools: claudeDisallowedToolList(),
        permissionMode: "dontAsk",
        ...claudeIsolationOptions(input.cwd, undefined),
        outputFormat: { type: "json_schema", schema: input.schema },
      };
      if (abortBridge.controller !== undefined) {
        queryOptions.abortController = abortBridge.controller;
      }
      queryOptions.env = claudeQueryEnv(input.env, runtime);
      if (runtime.executable !== undefined) {
        queryOptions.pathToClaudeCodeExecutable = runtime.executable;
      }

      try {
        const { result } = await collectClaudeRun(
          query({ prompt: input.prompt, options: queryOptions }),
        );
        if (result === undefined) {
          throw reviewerFailed("Claude structured query did not return a result");
        }
        if (result.subtype !== "success" || result.is_error === true) {
          throw reviewerFailed(
            `Claude structured query failed: ${formatClaudeResultError(result)}`,
          );
        }
        const metadata = {
          ...(result.duration_ms !== undefined ? { durationMs: result.duration_ms } : {}),
          ...(result.total_cost_usd !== undefined ? { totalCostUsd: result.total_cost_usd } : {}),
        };
        return {
          ...(result.structured_output !== undefined
            ? { structured: result.structured_output }
            : {}),
          ...(result.result !== undefined ? { text: result.result } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        };
      } finally {
        abortBridge.dispose();
      }
    },
    async listModels(input: ListModelsInput): Promise<ModelCatalogEntry[]> {
      const sdk = await dependencies.loadSdk();
      const runtime = await dependencies.resolveRuntime(input);
      const abortBridge = createAbortBridge(input.signal);
      const query = sdk.query({
        prompt: emptyClaudeStreamingInput(),
        options: buildClaudeModelPreflightOptions(
          {
            cwd: input.cwd ?? process.cwd(),
            reviewer: input.reviewer,
            readonly: true,
            ...(input.env !== undefined ? { env: input.env } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {}),
          },
          runtime,
          abortBridge.controller,
        ),
      });

      try {
        if (query.supportedModels === undefined) {
          throw missingRequirement("Claude SDK query does not expose supportedModels()");
        }
        return (await query.supportedModels()).map(claudeCatalogEntry);
      } catch (error) {
        if (error instanceof DiffwardenError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        if (isClaudeAuthenticationErrorDetail(detail)) {
          throw missingAuth(
            'claude is not authenticated — run "claude /login" or set ANTHROPIC_API_KEY',
          );
        }
        throw error;
      } finally {
        abortBridge.dispose();
        query.close?.();
      }
    },
  };
}

function claudeCatalogEntry(model: ClaudeModelInfo): ModelCatalogEntry {
  const effortLevels = claudeCatalogEffortLevels(model);
  return {
    value: model.value,
    ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
    ...(model.description !== undefined ? { description: model.description } : {}),
    ...(effortLevels !== undefined ? { supportedEffortLevels: effortLevels } : {}),
    ...(model.value === defaultClaudeModel ? { default: true } : {}),
  };
}

/**
 * Catalog entries list exactly the diffwarden levels deliverable to the model: the SDK's native
 * levels, plus "off" when the model can stop thinking and "minimal" whenever "low" is advertised
 * (diffwarden maps minimal to native low). Models that declare no effort support narrow to
 * off-only; models with unknown support (no supportsEffort flag) stay un-narrowed.
 */
function claudeCatalogEffortLevels(model: ClaudeModelInfo): string[] | undefined {
  const off = claudeThinkingCanBeOff(model) ? ["off"] : [];
  if (model.supportsEffort === true && model.supportedEffortLevels !== undefined) {
    return [
      ...off,
      ...(model.supportedEffortLevels.includes("low") ? ["minimal"] : []),
      ...model.supportedEffortLevels,
    ];
  }
  if (model.supportsEffort === false) {
    return off;
  }
  return undefined;
}

function claudeThinkingCanBeOff(model: ClaudeModelInfo): boolean {
  return (
    model.supportsThinkingOff ?? claudeModelCanDisableThinking(model.resolvedModel ?? model.value)
  );
}

async function prepareClaudeAdapter(
  dependencies: ClaudeAdapterDependencies,
  input: ReviewAdapterPreflightInput,
): Promise<{ preflight: ReviewAdapterPreflightResult; runContext: ClaudeRunContext }> {
  const sdk = await dependencies.loadSdk();
  const runtime = await dependencies.resolveRuntime(input);
  const model = input.reviewer.model ?? defaultClaudeModel;
  const modelPreflight = await preflightClaudeModel({
    query: sdk.query,
    input,
    runtime,
    model,
  });

  return {
    preflight: {
      checks: [
        {
          name: "auth",
          status: "passed",
          detail:
            runtime.authMode === "api-key"
              ? "ANTHROPIC_API_KEY is present."
              : claudeCodeAuthDetail(runtime),
        },
        {
          name: "sdk",
          status: "passed",
          detail: "@anthropic-ai/claude-agent-sdk loaded successfully.",
        },
        {
          name: "model",
          status: modelPreflight.unlistedModels.length === 0 ? "passed" : "warning",
          detail:
            modelPreflight.unlistedModels.length === 0
              ? `Claude model is available: ${modelPreflight.model.value}.`
              : `Not in the Claude model catalog, passing through unchecked: ${modelPreflight.unlistedModels.join(", ")}.`,
        },
        {
          name: "readonly",
          status: "passed",
          detail: "Claude SDK is restricted to Read, Grep, and Glob inside the repository.",
        },
      ],
      metadata: sdkPreflightMetadata("claude", {
        model: modelPreflight.model.value,
        ...claudeModelResolutionMetadata(input.reviewer, modelPreflight.model.value),
        ...(modelPreflight.model.displayName !== undefined
          ? { modelDisplayName: modelPreflight.model.displayName }
          : {}),
        ...(modelPreflight.model.supportsEffort !== undefined
          ? { supportsEffort: modelPreflight.model.supportsEffort }
          : {}),
        ...(modelPreflight.model.supportedEffortLevels !== undefined
          ? { supportedEffortLevels: modelPreflight.model.supportedEffortLevels }
          : {}),
        ...claudeEffortMetadata(
          input.reviewer,
          modelPreflight.resolvedEffort,
          modelPreflight.effortDropped,
        ),
        ...claudeFallbackModelMetadata(input.reviewer, modelPreflight.fallbackModel),
        ...claudeRunLimitMetadata(input.reviewer),
        authMode: runtime.authMode,
        authPreference: runtime.authPreference,
        authMethod: runtime.authMethod,
        apiProvider: runtime.apiProvider,
        subscriptionType: runtime.subscriptionType,
        executable: runtime.executable,
      }),
    },
    runContext: {
      kind: "claude",
      runtime,
      ...(modelPreflight.resolvedEffort !== undefined
        ? { resolvedEffort: modelPreflight.resolvedEffort }
        : {}),
      ...(modelPreflight.effortDropped ? { effortDropped: true } : {}),
      ...(modelPreflight.fallbackModel !== undefined
        ? { fallbackModel: modelPreflight.fallbackModel }
        : {}),
    },
  };
}

function claudeRunContext(value: unknown): ClaudeRunContext | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("kind" in value) ||
    value.kind !== "claude" ||
    !("runtime" in value)
  ) {
    return undefined;
  }

  return value as ClaudeRunContext;
}

export const claudeAdapter = createClaudeAdapter();

type RunClaudeQueryInput = {
  query: ClaudeSdk["query"];
  input: ReviewAdapterInput;
  runtime: ClaudeRuntime;
  resolvedEffort?: ClaudeNativeEffort | undefined;
  effortDropped?: boolean | undefined;
  fallbackModel?: string | undefined;
  outputFormat: boolean;
};

type ClaudeSdk = {
  query(params: {
    prompt: string | AsyncIterable<SDKUserMessage>;
    options?: ClaudeQueryOptions;
  }): ClaudeQuery;
};

type ClaudeQuery = AsyncIterable<ClaudeSdkMessage> & {
  supportedModels?: () => Promise<ClaudeModelInfo[]>;
  close?: () => void;
};

type ClaudeModelInfo = {
  value: string;
  /** Canonical id behind the row, e.g. "claude-sonnet-5-6" for "sonnet". */
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  /** Set by findClaudeModel on an id the catalog does not list. */
  unlisted?: boolean;
  /** Sent by Claude Code 2.1.357, though missing from SDK 0.3.357's ModelInfo type. */
  supportsThinkingOff?: boolean;
};

type ClaudeQueryOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
  systemPrompt?: string;
  settingSources?: Array<"user" | "project" | "local">;
  settings?: NonNullable<Options["settings"]>;
  settingsDelivery?: NonNullable<Options["settingsDelivery"]>;
  additionalDirectories?: string[];
  verbatimPrompts?: boolean;
  mcpServers?: NonNullable<Options["mcpServers"]>;
  mcpServersDelivery?: NonNullable<Options["mcpServersDelivery"]>;
  strictMcpConfig?: boolean;
  persistSession?: boolean;
  maxTurns?: number;
  maxBudgetUsd?: number;
  fallbackModel?: string;
  thinking?: { type: "disabled" | "adaptive" } | { type: "enabled"; budgetTokens: number };
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  pathToClaudeCodeExecutable?: string;
  abortController?: AbortController;
  outputFormat?: {
    type: "json_schema";
    schema: Record<string, unknown>;
  };
};

async function preflightClaudeModel(options: {
  query: ClaudeSdk["query"];
  input: ReviewAdapterPreflightInput;
  runtime: ClaudeRuntime;
  model: string;
}): Promise<{
  model: ClaudeModelInfo;
  resolvedEffort?: ClaudeNativeEffort;
  effortDropped?: boolean;
  fallbackModel?: string;
  /** Requested ids the catalog does not list; they run unchecked. */
  unlistedModels: string[];
}> {
  const abortBridge = createAbortBridge(options.input.signal);
  const query = options.query({
    prompt: emptyClaudeStreamingInput(),
    options: buildClaudeModelPreflightOptions(
      options.input,
      options.runtime,
      abortBridge.controller,
    ),
  });

  try {
    if (query.supportedModels === undefined) {
      throw missingRequirement("Claude SDK query does not expose supportedModels()");
    }

    const models = await query.supportedModels();
    const model = findClaudeModel(models, options.model);
    if (model === undefined) {
      throw new DiffwardenError(
        "invalid_model",
        `Claude model is not available: ${options.model}`,
        2,
      );
    }

    let resolvedEffort: ClaudeNativeEffort | undefined;
    let effortDropped = false;
    try {
      resolvedEffort = resolveClaudeModelEffort(model, options.input.reviewer.effort);
    } catch (error) {
      // A diffwarden-supplied default must degrade to "no effort" instead of
      // failing preflight; user-requested efforts keep failing loudly.
      if (
        options.input.reviewer.effortSource === "diffwarden-default" &&
        error instanceof DiffwardenError &&
        error.code === "invalid_effort"
      ) {
        effortDropped = true;
      } else {
        throw error;
      }
    }

    const requestedFallback = options.input.reviewer.fallbackModel;
    let requestedFallbackRow: ClaudeModelInfo | undefined;
    let fallbackModel: string | undefined;
    if (requestedFallback !== undefined) {
      requestedFallbackRow = findClaudeModel(models, requestedFallback);
      if (requestedFallbackRow === undefined) {
        throw new DiffwardenError(
          "invalid_model",
          `Claude fallback model is not available: ${requestedFallback}`,
          2,
        );
      }
      fallbackModel = requestedFallback;
    } else {
      fallbackModel = claudeDefaultFallbackModel(model.value, models);
    }

    return {
      model,
      unlistedModels: [model, requestedFallbackRow].flatMap((row) =>
        row?.unlisted === true ? [row.value] : [],
      ),
      ...(resolvedEffort !== undefined ? { resolvedEffort } : {}),
      ...(effortDropped ? { effortDropped: true } : {}),
      ...(fallbackModel !== undefined ? { fallbackModel } : {}),
    };
  } catch (error) {
    if (error instanceof DiffwardenError) {
      throw error;
    }

    const detail = error instanceof Error ? error.message : String(error);
    if (isClaudeAuthenticationErrorDetail(detail)) {
      throw missingAuth(`Claude model preflight authentication failed: ${detail}`);
    }
    throw reviewerFailed(`Claude model preflight failed: ${detail}`);
  } finally {
    abortBridge.dispose();
    query.close?.();
  }
}

/**
 * The catalog row for a requested id, carrying that id as its value. Rows are
 * mostly aliases, so a pinned id usually matches through resolvedModel. The
 * catalog also omits ids the API still serves: an unlisted claude-* id passes
 * through as a bare row and Claude Code has the last word on it.
 */
function findClaudeModel(models: ClaudeModelInfo[], id: string): ClaudeModelInfo | undefined {
  const row =
    models.find((candidate) => candidate.value === id) ??
    models.find((candidate) => candidate.resolvedModel === id);
  if (row !== undefined) {
    return { ...row, value: id };
  }
  return /^claude-/i.test(id) ? { value: id, unlisted: true } : undefined;
}

/**
 * Shared by every query, so none can miss one: no user, project, or MCP
 * configuration, no transcript, reads confined to the repository, and prompt
 * text (which quotes the diff) sent without expanding `@path` or `/command`.
 */
function claudeIsolationOptions(
  cwd: string,
  repoRoot: string | undefined,
): Partial<ClaudeQueryOptions> {
  const additionalDirectories = claudeAdditionalDirectories(cwd, repoRoot);
  return {
    settingSources: [],
    settings: claudeReviewSettings,
    // argv works with every Claude Code version, and nothing sent here is secret.
    // The SDK's "initialize" deliveries need a local Claude Code of 2.1.327 or newer.
    settingsDelivery: "argv",
    mcpServersDelivery: "argv",
    ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
    verbatimPrompts: true,
    mcpServers: {},
    strictMcpConfig: true,
    persistSession: false,
  };
}

function buildClaudeModelPreflightOptions(
  input: ReviewAdapterPreflightInput,
  runtime: ClaudeRuntime,
  abortController: AbortController | undefined,
): ClaudeQueryOptions {
  const queryOptions: ClaudeQueryOptions = {
    cwd: input.cwd,
    tools: claudeReviewToolList(),
    allowedTools: claudeReviewToolList(),
    disallowedTools: claudeDisallowedToolList(),
    permissionMode: "dontAsk",
    ...claudeIsolationOptions(input.cwd, input.repoRoot),
  };

  if (abortController !== undefined) {
    queryOptions.abortController = abortController;
  }

  queryOptions.env = claudeQueryEnv(input.env, runtime);

  if (runtime.executable !== undefined) {
    queryOptions.pathToClaudeCodeExecutable = runtime.executable;
  }

  return queryOptions;
}

async function* emptyClaudeStreamingInput(): AsyncIterable<SDKUserMessage> {}

function resolveClaudeModelEffort(
  model: ClaudeModelInfo,
  requestedEffort: string | undefined,
): ClaudeNativeEffort | undefined {
  if (requestedEffort === undefined) {
    return undefined;
  }
  if (requestedEffort === "off" && claudeThinkingCanBeOff(model)) {
    return undefined;
  }

  if (model.unlisted === true) {
    return claudeNativeEffort(requestedEffort);
  }

  if (model.supportsEffort !== true) {
    throw new DiffwardenError(
      "invalid_effort",
      `Claude model does not support effort controls: ${model.value}`,
      2,
    );
  }

  const nativeEffort = claudeNativeEffort(requestedEffort);
  const supportedLevels = model.supportedEffortLevels;
  if (supportedLevels === undefined || supportedLevels.includes(nativeEffort)) {
    return nativeEffort;
  }

  // The catalog's top-tier composition varies (sonnet has been observed both
  // with and without xhigh); substitute within the top tier instead of failing.
  if (nativeEffort === "xhigh" && supportedLevels.includes("max")) {
    return "max";
  }
  if (nativeEffort === "max" && supportedLevels.includes("xhigh")) {
    return "xhigh";
  }

  throw new DiffwardenError(
    "invalid_effort",
    `Claude model ${model.value} does not support effort: ${nativeEffort}`,
    2,
  );
}

/** Effort for a run that skipped preflight, so has no catalog row to judge by. */
function claudeUncataloguedEffort(
  reviewer: ReviewAdapterInput["reviewer"],
): ClaudeNativeEffort | undefined {
  return reviewer.effort === undefined ||
    (reviewer.effort === "off" &&
      claudeModelCanDisableThinking(reviewer.model ?? defaultClaudeModel))
    ? undefined
    : claudeNativeEffort(reviewer.effort);
}

type ClaudeRuntime =
  | {
      authMode: "api-key";
      authPreference: ClaudeAuthPreference;
      executable?: undefined;
      env?: undefined;
      authMethod?: undefined;
      apiProvider?: undefined;
      subscriptionType?: undefined;
    }
  | {
      authMode: "claude-code";
      authPreference: ClaudeAuthPreference;
      /** Absent when a setup-token authenticates the SDK's bundled Claude Code CLI. */
      executable?: string;
      env: NodeJS.ProcessEnv;
      authMethod?: string;
      apiProvider?: string;
      subscriptionType?: string;
    };

type ClaudeAuthPreference = "auto" | "api-key" | "claude-code";

type ClaudeAuthStatus = {
  loggedIn?: unknown;
  authMethod?: unknown;
  apiProvider?: unknown;
  email?: unknown;
  orgId?: unknown;
  orgName?: unknown;
  subscriptionType?: unknown;
};

type ClaudeSdkMessage =
  | {
      type: "assistant";
      error?: string;
    }
  | ClaudeResultMessage
  | {
      type: string;
      [key: string]: unknown;
    };

/**
 * Drains a query. The SDK yields a failed run's result message and then throws
 * "Claude Code returned an error result: ..." (sdk.mjs 0.3.357, Query.readMessages).
 * The result says more than that error does, so it wins.
 */
async function collectClaudeRun(
  messages: AsyncIterable<ClaudeSdkMessage>,
  onMessage?: (message: ClaudeSdkMessage) => void,
): Promise<ClaudeRunObservation> {
  const observation = createClaudeRunObservation();
  try {
    for await (const message of messages) {
      onMessage?.(message);
      const stop = observeClaudeMessage(observation, message);
      if (stop !== undefined) {
        throw stop;
      }
    }
  } catch (error) {
    const result = observation.result;
    if (
      error instanceof DiffwardenError ||
      result === undefined ||
      claudeResultFailure(result) === undefined
    ) {
      throw error;
    }
  }
  return observation;
}

async function runClaudeQuery(
  options: RunClaudeQueryInput,
): Promise<{ result: ClaudeResultMessage; observation: ClaudeRunObservation }> {
  const abortBridge = createAbortBridge(options.input.signal);
  const queryOptions = buildClaudeQueryOptions(options, abortBridge.controller);
  // Event summaries deliberately feed both the live debug events and the
  // artifact's debug_output recorder (mirroring createCliStreamDebugCapture):
  // raw SDK messages embed reasoning content the debug contract excludes.
  // Observation only — the query invocation is identical either way, and
  // includePartialMessages stays off.
  const activity = activitySinkFromDebugOutput("claude-sdk", options.input.debugOutput);

  try {
    const observation = await collectClaudeRun(
      options.query({ prompt: options.input.prompt, options: queryOptions }),
      (message) => activity?.event(message),
    );
    if (observation.result === undefined) {
      throw reviewerFailed("Claude reviewer did not return a result");
    }
    return { result: observation.result, observation };
  } finally {
    activity?.end();
    abortBridge.dispose();
  }
}

function buildClaudeQueryOptions(
  options: RunClaudeQueryInput,
  abortController: AbortController | undefined,
): ClaudeQueryOptions {
  const queryOptions: ClaudeQueryOptions = {
    cwd: options.input.cwd,
    model: options.input.reviewer.model ?? defaultClaudeModel,
    // Unlike the user-supplied CLI executable, the Agent SDK is a pinned
    // diffwarden dependency, so systemPrompt support needs no runtime probe.
    ...(options.input.systemPrompt !== undefined
      ? { systemPrompt: options.input.systemPrompt }
      : {}),
    tools: claudeReviewToolList(),
    allowedTools: claudeReviewToolList(),
    disallowedTools: claudeDisallowedToolList(),
    permissionMode: "dontAsk",
    ...claudeIsolationOptions(options.input.cwd, options.input.target.repo_root),
    ...(options.effortDropped === true
      ? {}
      : claudeQueryEffortOptions(options.input.reviewer.effort, options.resolvedEffort)),
    ...(options.fallbackModel !== undefined ? { fallbackModel: options.fallbackModel } : {}),
    ...(options.input.reviewer.maxTurns !== undefined
      ? { maxTurns: options.input.reviewer.maxTurns }
      : {}),
    ...(options.input.reviewer.maxBudgetUsd !== undefined
      ? { maxBudgetUsd: options.input.reviewer.maxBudgetUsd }
      : {}),
  };

  if (abortController !== undefined) {
    queryOptions.abortController = abortController;
  }

  if (options.outputFormat) {
    queryOptions.outputFormat = {
      type: "json_schema",
      schema: reviewResultJsonSchema,
    };
  }

  queryOptions.env = claudeQueryEnv(options.input.env, options.runtime);

  if (options.runtime.executable !== undefined) {
    queryOptions.pathToClaudeCodeExecutable = options.runtime.executable;
  }

  return queryOptions;
}

function createAbortBridge(signal: AbortSignal | undefined): {
  controller: AbortController | undefined;
  dispose: () => void;
} {
  if (signal === undefined) {
    return { controller: undefined, dispose: () => {} };
  }

  const controller = new AbortController();
  const abort = (): void => controller.abort(signal.reason);

  if (signal.aborted) {
    abort();
    return { controller, dispose: () => {} };
  }

  signal.addEventListener("abort", abort, { once: true });
  return {
    controller,
    dispose: () => signal.removeEventListener("abort", abort),
  };
}

function claudeOutputMetadata(options: {
  input: ReviewAdapterInput;
  result: ClaudeResultMessage;
  observation: ClaudeRunObservation;
  runtime: ClaudeRuntime;
  resolvedEffort?: ClaudeNativeEffort | undefined;
  effortDropped?: boolean | undefined;
  fallbackModel?: string | undefined;
  captureMode: "native-structured" | "text";
  fallbackReason?: string;
}): NonNullable<ReviewAdapterOutput["metadata"]> {
  const model = options.input.reviewer.model ?? defaultClaudeModel;
  const configured = sdkOutputMetadata("claude", {
    captureMode: options.captureMode,
    // Debug capture is pure observation on the SDK transport, so the flag is
    // keyed on the opt-in itself (no streaming gate: nothing about the
    // invocation changes either way).
    ...(options.input.debugOutput !== undefined ? { debugOutputMode: "event-summary" } : {}),
    sessionId: options.result.session_id,
    model,
    ...claudeModelResolutionMetadata(options.input.reviewer, model),
    ...claudeEffortMetadata(options.input.reviewer, options.resolvedEffort, options.effortDropped),
    ...(options.input.systemPrompt !== undefined ? { systemPromptMode: "system-prompt" } : {}),
    ...claudeFallbackModelMetadata(options.input.reviewer, options.fallbackModel),
    ...claudeFallbackUsageMetadata(
      options.fallbackModel,
      model,
      options.observation.answeredBy.length > 0
        ? options.observation.answeredBy
        : options.result.modelUsage && Object.keys(options.result.modelUsage),
    ),
    ...claudeRunLimitMetadata(options.input.reviewer),
    durationMs: options.result.duration_ms,
    totalCostUsd: options.result.total_cost_usd,
    authMode: options.runtime.authMode,
    authPreference: options.runtime.authPreference,
    authMethod: options.runtime.authMethod,
    apiProvider: options.runtime.apiProvider,
    subscriptionType: options.runtime.subscriptionType,
    executable: options.runtime.executable,
  });
  const metadata = mergeResolutionMetadataRecords(
    configured,
    claudeRanModelMetadata(options.observation),
  );

  if (options.fallbackReason !== undefined) {
    return {
      ...metadata,
      fallbackReason: options.fallbackReason,
    };
  }

  return metadata;
}

function claudeModelResolutionMetadata(
  reviewer: ReviewAdapterInput["reviewer"] | ReviewAdapterPreflightInput["reviewer"],
  resolvedModel: string,
): Record<string, string> {
  return modelResolutionMetadata({
    requested: reviewer.model,
    resolved: resolvedModel,
    source:
      reviewer.model === undefined ? "adapter-default" : (reviewer.modelSource ?? "requested"),
  });
}

function claudeQueryEffortOptions(
  effort: string | undefined,
  modelResolvedEffort?: ClaudeNativeEffort,
): Partial<ClaudeQueryOptions> {
  if (effort === undefined) {
    return {};
  }

  if (effort === "off" && modelResolvedEffort === undefined) {
    return {
      thinking: { type: "disabled" },
    };
  }

  return {
    effort: modelResolvedEffort ?? claudeNativeEffort(effort),
  };
}

function claudeEffortMetadata(
  reviewer: ReviewAdapterInput["reviewer"] | ReviewAdapterPreflightInput["reviewer"],
  modelResolvedEffort?: ClaudeNativeEffort,
  effortDropped?: boolean,
): Record<string, string> {
  const effort = reviewer.effort;
  if (effort === undefined) {
    return {};
  }

  if (effortDropped === true) {
    return {
      ...effortResolutionMetadata({ requested: effort, source: "adapter-selection" }),
      effortDropped: "model-unsupported",
    };
  }
  const resolvedEffort =
    modelResolvedEffort ?? (effort === "off" ? "off" : claudeNativeEffort(effort));

  return {
    effort: resolvedEffort,
    ...effortResolutionMetadata({
      requested: effort,
      resolved: resolvedEffort,
      source:
        effort === "off" || resolvedEffort !== effort
          ? "adapter-selection"
          : (reviewer.effortSource ?? "requested"),
    }),
    ...(effort === "off" && resolvedEffort !== "off" ? { thinkingOff: "model-unsupported" } : {}),
  };
}

const claudeModelFamilies = ["sonnet", "opus", "haiku", "fable", "mythos"] as const;

export function claudeModelFamily(model: string): string | undefined {
  const normalized = model.toLowerCase();
  return claudeModelFamilies.find((family) => normalized.includes(family));
}

/**
 * Default fallback model: sonnet, only when the primary is provably a
 * different family. Unrecognized primaries get no default, and no code path
 * ever selects haiku. With a catalog, the fallback must exist in it.
 */
export function claudeDefaultFallbackModel(
  primaryModel: string,
  catalogModels?: Array<{ value: string }>,
): string | undefined {
  const primaryFamily = claudeModelFamily(primaryModel);
  if (primaryFamily === undefined || primaryFamily === "sonnet") {
    return undefined;
  }
  if (catalogModels === undefined) {
    return "sonnet";
  }
  const sonnet =
    catalogModels.find((model) => model.value === "sonnet") ??
    catalogModels.find((model) => claudeModelFamily(model.value) === "sonnet");
  return sonnet?.value;
}

function claudeFallbackModelMetadata(
  reviewer: ReviewAdapterInput["reviewer"] | ReviewAdapterPreflightInput["reviewer"],
  fallbackModel: string | undefined,
): Record<string, string> {
  if (fallbackModel === undefined) {
    return {};
  }
  return {
    fallbackModel,
    fallbackModelSource: reviewer.fallbackModel !== undefined ? "requested" : "diffwarden-default",
  };
}

function claudeFallbackUsageMetadata(
  fallbackModel: string | undefined,
  primaryModel: string,
  ranModels: string[] | undefined,
): Record<string, string> {
  if (fallbackModel === undefined || ranModels === undefined) {
    return {};
  }
  const fallbackFamily = claudeModelFamily(fallbackModel);
  const primaryFamily = claudeModelFamily(primaryModel);
  if (fallbackFamily === undefined || fallbackFamily === primaryFamily) {
    return {};
  }
  const used = ranModels.some((model) => claudeModelFamily(model) === fallbackFamily);
  return { fallbackModelUsed: used ? "true" : "false" };
}

// Strings, matching the CLI transport's Record<string, string> invocation
// metadata so both transports report the same shape for the same keys.
function claudeRunLimitMetadata(
  reviewer: ReviewAdapterInput["reviewer"] | ReviewAdapterPreflightInput["reviewer"],
): Record<string, string> {
  return {
    ...(reviewer.maxTurns !== undefined ? { maxTurns: String(reviewer.maxTurns) } : {}),
    ...(reviewer.maxBudgetUsd !== undefined ? { maxBudgetUsd: String(reviewer.maxBudgetUsd) } : {}),
  };
}

function claudeNativeEffort(effort: string): ClaudeNativeEffort {
  // "off" reaches here only for models that cannot stop thinking.
  if (effort === "off" || effort === "minimal" || effort === "low") {
    return "low";
  }

  if (effort === "medium") {
    return "medium";
  }

  if (effort === "xhigh" || effort === "max") {
    return effort;
  }

  return "high";
}

async function loadClaudeSdk(): Promise<ClaudeSdk> {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Failed to load @anthropic-ai/claude-agent-sdk: ${detail}`);
  }
}

export async function resolveClaudeRuntime(
  input: Pick<ReviewAdapterInput | ReviewAdapterPreflightInput, "env" | "reviewer">,
  executable = defaultClaudeExecutable,
  transport: "sdk" | "cli" = "sdk",
): Promise<ClaudeRuntime> {
  const env = input.env;
  const effectiveEnv = env ?? process.env;
  const authPreference = claudeAuthPreference(input.reviewer);
  const apiKey = effectiveEnv.ANTHROPIC_API_KEY?.trim();
  const oauthToken = effectiveEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();

  if (authPreference === "api-key") {
    if (!apiKey) {
      throw missingAuth("Missing Claude API key: set ANTHROPIC_API_KEY");
    }
    return {
      authMode: "api-key",
      authPreference,
    };
  }

  const claudeCodeEnv = withoutAnthropicApiCredentials(env);
  const claudeCodeStatus = await getClaudeCodeAuthStatus(claudeCodeEnv, executable);

  if (isLoggedInClaudeStatus(claudeCodeStatus)) {
    try {
      await assertClaudeExecutableSupportsReviewPolicy(executable, claudeCodeEnv);
      return {
        authMode: "claude-code",
        authPreference,
        executable,
        env: claudeCodeEnv,
        ...claudeCodeStatusMetadata(claudeCodeStatus),
      };
    } catch (error) {
      if (!(error instanceof DiffwardenError) || authPreference === "claude-code" || !apiKey) {
        throw error;
      }
    }
  }

  if (claudeCodeStatus === undefined && oauthToken && transport === "sdk") {
    // `claude auth status` was unavailable — no executable on PATH, or the
    // status call failed or returned unparseable output. The SDK transport
    // bundles its own Claude Code CLI, so a setup-token (`claude setup-token`)
    // can still authenticate it directly, bypassing the local executable.
    return {
      authMode: "claude-code",
      authPreference,
      env: claudeCodeEnv,
      authMethod: "oauth_token",
    };
  }

  if (authPreference === "claude-code") {
    throw missingAuth(
      'Missing Claude Code auth: log in with Claude Code, set CLAUDE_CODE_OAUTH_TOKEN, or set sdkOptions.authMode to "api-key"',
    );
  }

  if (apiKey) {
    return {
      authMode: "api-key",
      authPreference,
    };
  }

  throw missingAuth(
    "Missing Claude auth: set ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, or log in with Claude Code",
  );
}

export async function assertClaudeExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  requiredFlags: readonly string[] = claudeSdkReviewPolicyCliFlags,
): Promise<string> {
  let stdout: string;
  let version: string;
  try {
    const options = { ...(env !== undefined ? { env } : {}), timeout: 5_000 };
    const [help, versionOutput] = await Promise.all([
      execCliFile(executable, ["--help"], options),
      execCliFile(executable, ["--version"], options),
    ]);
    stdout = help.stdout;
    version = versionOutput.stdout.trim();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw missingRequirement(`Claude executable policy preflight failed: ${detail}`);
  }

  const missingFlags = requiredFlags.filter((flag) => !stdout.includes(flag));
  if (missingFlags.length) {
    throw missingRequirement(
      `Claude executable does not support Diffwarden review policy flags: ${missingFlags.join(", ")}. Upgrade Claude Code or use sdkOptions.authMode "api-key".`,
    );
  }

  if (!claudeVersionSupportsReviewPolicy(version)) {
    throw missingRequirement(
      `Claude executable is too old to confine a review to the repository: found ${version || "no version"}, need ${claudeMinimumVersion} or newer. Upgrade Claude Code or use sdkOptions.authMode "api-key".`,
    );
  }

  return stdout;
}

function claudeVersionSupportsReviewPolicy(version: string): boolean {
  const found = /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (found === undefined) {
    return false;
  }
  const minimum = claudeMinimumVersion.split(".").map(Number);
  const index = found.findIndex((part, position) => part !== minimum[position]);
  return index === -1 || (found[index] ?? 0) > (minimum[index] ?? 0);
}

/**
 * Optional Claude CLI flags probed against `--help` output. Unlike the review
 * policy flags, a missing optional flag degrades behavior instead of failing
 * preflight, so older-but-working CLIs keep running.
 */
export function claudeCliOptionalFlagSupport(helpOutput: string): string[] {
  return claudeCliOptionalCliFlags.filter((flag) => helpOutput.includes(flag));
}

async function getClaudeCodeAuthStatus(
  env: NodeJS.ProcessEnv | undefined,
  executable: string,
): Promise<ClaudeAuthStatus | undefined> {
  let directory: string | undefined;
  try {
    // The answer reflects the settings of the current directory, and a repository's
    // `apiKeyHelper` or Bedrock setting does not apply to the review.
    directory = await mkdtemp(path.join(tmpdir(), "diffwarden-claude-auth-"));
    // Resolved first: a relative PATH entry means something else in that directory.
    const command = path.resolve(await resolveExecutable(executable, env));
    const { stdout } = await execCliFile(command, ["auth", "status", "--json"], {
      cwd: directory,
      timeout: 5_000,
      ...(env !== undefined ? { env } : {}),
    });
    return parseClaudeAuthStatus(stdout);
  } catch {
    return undefined;
  } finally {
    if (directory !== undefined) {
      await rm(directory, { force: true, recursive: true });
    }
  }
}

function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatus | undefined {
  try {
    return JSON.parse(stdout) as ClaudeAuthStatus;
  } catch {
    return undefined;
  }
}

function isLoggedInClaudeStatus(status: ClaudeAuthStatus | undefined): status is ClaudeAuthStatus {
  return status?.loggedIn === true;
}

function withoutAnthropicApiCredentials(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env ?? process.env).filter(
      ([key]) => key !== "ANTHROPIC_API_KEY" && key !== "ANTHROPIC_AUTH_TOKEN",
    ),
  );
}

function claudeQueryEnv(
  inputEnv: NodeJS.ProcessEnv | undefined,
  runtime: ClaudeRuntime,
): NodeJS.ProcessEnv {
  // The SDK replaces the child environment with this value, never merges it.
  const env = runtime.authMode === "claude-code" ? runtime.env : (inputEnv ?? process.env);
  return { ...env, ...claudeReviewEnv };
}

/** Merged over the reviewer environment by runCli. */
export function claudeCliEnv(runtime: ClaudeRuntime): NodeJS.ProcessEnv {
  return { ...(runtime.authMode === "claude-code" ? runtime.env : {}), ...claudeReviewEnv };
}

function claudeAuthPreference(
  reviewer: ReviewAdapterInput["reviewer"] | ReviewAdapterPreflightInput["reviewer"],
): ClaudeAuthPreference {
  const value = reviewer.sdkOptions?.authMode;
  if (value === undefined || value === "auto") {
    return "auto";
  }

  if (value === "api-key" || value === "claude-code") {
    return value;
  }

  throw new DiffwardenError(
    "invalid_config",
    `Claude sdkOptions.authMode must be one of auto, api-key, or claude-code: ${String(value)}`,
    2,
  );
}

function claudeCodeStatusMetadata(status: ClaudeAuthStatus): {
  authMethod?: string;
  apiProvider?: string;
  subscriptionType?: string;
} {
  return {
    ...(typeof status.authMethod === "string" ? { authMethod: status.authMethod } : {}),
    ...(typeof status.apiProvider === "string" ? { apiProvider: status.apiProvider } : {}),
    ...(typeof status.subscriptionType === "string"
      ? { subscriptionType: status.subscriptionType }
      : {}),
  };
}

function claudeCodeAuthDetail(
  runtime: Extract<ClaudeRuntime, { authMode: "claude-code" }>,
): string {
  if (runtime.authMethod === "oauth_token" && runtime.executable === undefined) {
    // `claude auth status` reports loggedIn for any CLAUDE_CODE_OAUTH_TOKEN
    // value without validating it, so token auth is only proven on first use.
    return "CLAUDE_CODE_OAUTH_TOKEN is present; the token is not validated until the first request.";
  }
  const subscription =
    runtime.subscriptionType === undefined ? "" : ` (${runtime.subscriptionType} subscription)`;
  return `Claude Code executable reports authenticated local auth${subscription}.`;
}

function isClaudeAuthenticationErrorDetail(detail: string): boolean {
  return /auth|api key|unauthorized|forbidden/i.test(detail);
}
