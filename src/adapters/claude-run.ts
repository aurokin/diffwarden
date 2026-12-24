import { missingAuth, reviewerFailed } from "../core/errors.js";
import { unexpectedClaudeTools } from "./claude-tool-policy.js";
import { modelResolutionMetadata } from "./metadata.js";

/**
 * What a Claude Code message stream says about the run. Both transports emit the
 * same messages (SDK objects, or CLI stream-json lines), so the policy checks and
 * the failure and model reporting live here once.
 */
export type ClaudeRunObservation = {
  result?: ClaudeResultMessage;
  /** Model named by the init message, before any switch. */
  initModel?: string;
  /** Models that answered in the main conversation, in order, without repeats in a row. */
  answeredBy: string[];
  refusalSwitch?: { from: string; to: string; category?: string };
};

export type ClaudeResultMessage = {
  type: "result";
  subtype: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  duration_ms?: number;
  total_cost_usd?: number;
  session_id?: string;
  modelUsage?: Record<string, unknown>;
  errors?: string[];
};

export function createClaudeRunObservation(): ClaudeRunObservation {
  return { answeredBy: [] };
}

/** Records one message. Returns an error when the run must stop now. */
export function observeClaudeMessage(
  observation: ClaudeRunObservation,
  message: { type: string; [key: string]: unknown },
): Error | undefined {
  if (message.type === "result" && typeof message.subtype === "string") {
    observation.result = message as ClaudeResultMessage;
    return undefined;
  }
  if (message.type === "system") {
    return observeSystemMessage(observation, message);
  }
  if (message.type === "assistant") {
    if (message.error === "authentication_failed") {
      return missingAuth("Claude reviewer authentication failed");
    }
    observeAssistantModel(observation, message);
  }
  return undefined;
}

function observeSystemMessage(
  observation: ClaudeRunObservation,
  message: Record<string, unknown>,
): Error | undefined {
  if (message.subtype === "init") {
    const model = modelId(message.model);
    if (model !== undefined) {
      observation.initModel = model;
    }
    const tools = Array.isArray(message.tools)
      ? message.tools.filter((tool): tool is string => typeof tool === "string")
      : [];
    const unexpected = unexpectedClaudeTools(tools);
    return unexpected.length === 0
      ? undefined
      : reviewerFailed(
          `Claude reviewer stopped: Claude Code offered tools outside the read-only review policy: ${unexpected.join(", ")}`,
        );
  }

  // The safety classifier refused and Claude Code moved the conversation to
  // another model. "local" switches cover only a side request, and "revert"
  // announces the way back; the assistant messages show who answered after it.
  if (
    message.subtype === "model_refusal_fallback" &&
    message.scope !== "local" &&
    message.direction !== "revert"
  ) {
    const from = modelId(message.original_model);
    const to = modelId(message.fallback_model);
    if (from !== undefined && to !== undefined) {
      const category = message.api_refusal_category;
      observation.refusalSwitch = {
        from,
        to,
        ...(typeof category === "string" && category !== "" ? { category } : {}),
      };
    }
  }
  return undefined;
}

function observeAssistantModel(
  observation: ClaudeRunObservation,
  message: Record<string, unknown>,
): void {
  if (typeof message.parent_tool_use_id === "string" || !isRecord(message.message)) {
    return;
  }
  const model = modelId(message.message.model);
  if (model !== undefined && observation.answeredBy.at(-1) !== model) {
    observation.answeredBy.push(model);
  }
}

/** The error a result stands for, or undefined when it completed a review. */
export function claudeResultFailure(result: ClaudeResultMessage): Error | undefined {
  // Budget and turn exhaustion get their own messages so the failure names the
  // limit the user configured instead of a generic non-success error.
  if (result.subtype === "error_max_budget_usd") {
    return reviewerFailed(
      "Claude reviewer stopped: the configured maxBudgetUsd was exhausted before the review completed",
    );
  }
  if (result.subtype === "error_max_turns") {
    return reviewerFailed(
      "Claude reviewer stopped: the configured maxTurns was reached before the review completed",
    );
  }
  // API failures arrive as subtype "success" with is_error and the error as the text.
  if (result.subtype !== "success" || result.is_error === true) {
    return reviewerFailed(`Claude reviewer failed: ${formatClaudeResultError(result)}`);
  }
  return undefined;
}

export function formatClaudeResultError(result: ClaudeResultMessage): string {
  if (result.errors?.length) {
    return result.errors.join("; ");
  }
  return result.result?.trim() || result.subtype;
}

/** Metadata for the model that actually ran, and why it differs from the one asked for. */
export function claudeRanModelMetadata(observation: ClaudeRunObservation): Record<string, string> {
  const answered = observation.answeredBy.at(-1);
  const resolution =
    answered !== undefined
      ? modelResolutionMetadata({ resolved: answered, source: "provider-result" })
      : observation.initModel !== undefined
        ? modelResolutionMetadata({ resolved: observation.initModel, source: "provider-init" })
        : {};

  const refusal = observation.refusalSwitch;
  if (refusal !== undefined) {
    return {
      ...resolution,
      modelSwitchReason: "safety-refusal",
      modelSwitchedFrom: refusal.from,
      modelSwitchedTo: refusal.to,
      ...(refusal.category !== undefined ? { modelSwitchCategory: refusal.category } : {}),
    };
  }
  const first = observation.answeredBy[0];
  return first !== undefined && answered !== undefined && first !== answered
    ? {
        ...resolution,
        modelSwitchReason: "fallback",
        modelSwitchedFrom: first,
        modelSwitchedTo: answered,
      }
    : resolution;
}

/** Drops context-window suffixes ("[1m]") and Claude Code's "<synthetic>" placeholder. */
function modelId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const id = value.replace(/\[[^\]]+\]$/, "").trim();
  return id === "" || id.startsWith("<") ? undefined : id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
