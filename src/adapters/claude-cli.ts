import { normalizeJsonLikeAdapterOutput } from "../core/adapter-output.js";
import {
  claudeRanModelMetadata,
  claudeResultFailure,
  createClaudeRunObservation,
  observeClaudeMessage,
} from "./claude-run.js";
import { classifyCliExit } from "./cli-process.js";
import { cliRuntimeResolutionMetadata } from "./cli-runtime-metadata.js";
import { extractClaudeStreamResultStdout } from "./cli-stream.js";
import type { CliInvocation, CliRunResult } from "./cli-types.js";
import { mergeResolutionMetadataRecords } from "./metadata.js";
import type { ReviewAdapterOutput } from "./types.js";

/**
 * The prompt as one `--input-format stream-json` line. `client_composed` keeps
 * Claude Code from expanding `@path` or `/command` text quoted from a diff;
 * plain-text stdin has no such switch. Requires Claude Code 2.1.248.
 */
export function claudeCliStdin(prompt: string): string {
  const message = {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    client_composed: true,
  };
  // JSON leaves these two raw, and a line reader may split on them.
  return `${JSON.stringify(message)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")}\n`;
}

/** Stops the child as soon as a message breaks the review policy or auth fails. */
export function claudeCliStdoutInspector(): (line: string) => Error | undefined {
  const observation = createClaudeRunObservation();
  return (line) => {
    const message = parseClaudeMessage(line);
    return message === undefined ? undefined : observeClaudeMessage(observation, message);
  };
}

export function parseClaudeCliOutput(
  result: CliRunResult,
  invocation: CliInvocation,
): ReviewAdapterOutput {
  const observation = createClaudeRunObservation();
  for (const line of result.stdout.split("\n")) {
    const message = parseClaudeMessage(line);
    const stop = message === undefined ? undefined : observeClaudeMessage(observation, message);
    if (stop !== undefined) {
      throw stop;
    }
  }

  // The terminal result event has the envelope of --output-format json. Without
  // one, the raw stdout goes through the normal parse and repair pipeline.
  const envelope = extractClaudeStreamResultStdout(result.stdout) ?? result.stdout;
  const outcome = observation.result;
  const metadata = {
    ...(outcome?.total_cost_usd !== undefined ? { totalCostUsd: outcome.total_cost_usd } : {}),
    readonlyCapability: "tool-restricted" as const,
    // The first record reads modelUsage; the model that answered outranks it.
    ...mergeResolutionMetadataRecords(
      cliRuntimeResolutionMetadata(envelope),
      claudeRanModelMetadata(observation),
    ),
  };

  if (outcome?.subtype === "error_max_structured_output_retries") {
    // As on the SDK transport: labeled empty output lets core run its one retry.
    return {
      text: "",
      metadata: { ...metadata, captureMode: "text", fallbackReason: outcome.subtype },
    };
  }
  const failure = outcome === undefined ? undefined : claudeResultFailure(outcome);
  if (failure !== undefined) {
    throw failure;
  }
  if (result.exitCode !== undefined) {
    // No failed result to explain the exit. Leave the transcript out of the
    // detail: it quotes the code under review, which can read like an auth error.
    throw classifyCliExit(
      invocation.executable,
      result.exitCode,
      result.stderr.trim() || "no error output",
    );
  }

  return normalizeJsonLikeAdapterOutput(envelope, {
    ...metadata,
    captureMode: "native-structured",
  });
}

function parseClaudeMessage(line: string): { type: string; [key: string]: unknown } | undefined {
  if (!line.trimStart().startsWith("{")) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" &&
      value !== null &&
      "type" in value &&
      typeof value.type === "string"
      ? { ...value, type: value.type }
      : undefined;
  } catch {
    return undefined;
  }
}
