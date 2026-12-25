import { invalidCli } from "../core/errors.js";
import { getTransportCapability } from "./capabilities.js";
import type { ReviewerTransportCapability } from "./capabilities.js";
import { claudeModelCanDisableThinking } from "./claude-thinking.js";
import type { CliEngine } from "./cli-types.js";
import { codexCliWebSearchPolicy, codexWebSearchMode } from "./codex-options.js";
import type { ReviewReviewerConfig } from "./types.js";

export type CliExecutableSource = "adapter-default" | "config";

export type CliExecutableSelection = {
  executable: string;
  source: CliExecutableSource;
};

export function cliExecutable(reviewer: ReviewReviewerConfig, fallback: string): string {
  return cliExecutableSelection(reviewer, fallback).executable;
}

export function cliExecutableSelection(
  reviewer: ReviewReviewerConfig,
  fallback: string,
): CliExecutableSelection {
  const executable = reviewer.cliOptions?.executable;
  return typeof executable === "string" && executable.trim()
    ? { executable: executable.trim(), source: "config" }
    : { executable: fallback, source: "adapter-default" };
}

export function cliExecutableMetadata(
  selection: CliExecutableSelection,
  resolvedExecutable: string,
): Record<string, string> {
  return {
    executable: resolvedExecutable,
    requestedExecutable: selection.executable,
    executableSource: selection.source,
  };
}

export function cliCapability(
  engine: CliEngine,
): ReviewerTransportCapability & { defaultExecutable: string } {
  const capability = getTransportCapability(engine, "cli");
  if (capability === undefined || capability.defaultExecutable === undefined) {
    throw invalidCli(`${engine} CLI transport is not supported`);
  }
  return capability as ReviewerTransportCapability & { defaultExecutable: string };
}

export function defaultCliExecutable(engine: CliEngine): string {
  return cliCapability(engine).defaultExecutable;
}

export function numberCliOption(reviewer: ReviewReviewerConfig, key: string): number | undefined {
  const value = reviewer.cliOptions?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function stringCliOption(reviewer: ReviewReviewerConfig, key: string): string | undefined {
  const value = reviewer.cliOptions?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function codexGlobalArgs(reviewer: ReviewReviewerConfig): string[] {
  const args: string[] = [];
  // Codex selects its provider through config (see codex-home.ts), never a model prefix.
  if (reviewer.model !== undefined) {
    args.push("--model", reviewer.model);
  }
  const webSearch = codexWebSearchMode(codexCliWebSearchPolicy(reviewer));
  if (webSearch !== undefined) {
    args.push("-c", `web_search="${webSearch}"`);
  }
  if (reviewer.effort !== undefined && reviewer.effort !== "off") {
    args.push("-c", `model_reasoning_effort="${codexCliEffort(reviewer.effort)}"`);
  }
  return args;
}

function codexCliEffort(effort: string): string {
  if (effort === "minimal") {
    return "low";
  }
  // "max" passes through verbatim: current codex accepts it as a distinct native level above
  // xhigh (verified codex-cli 0.144.5). Models that don't advertise it reject with the
  // platform's own 400 and the catalog only offers max where the model declares it;
  // diffwarden supports only the latest engine release, so there is no downgrade path.
  return effort;
}

export function pushModelAndEffort(
  args: string[],
  reviewer: ReviewReviewerConfig,
  mapEffort: (effort: string) => string,
): void {
  pushModel(args, reviewer);
  if (reviewer.effort !== undefined && reviewer.effort !== "off") {
    args.push("--effort", mapEffort(reviewer.effort));
  }
}

export function pushModel(args: string[], reviewer: ReviewReviewerConfig): void {
  const model = providerQualifiedModel(reviewer);
  if (model !== undefined) {
    args.push("--model", model);
  }
}

export function pushPromptArg(args: string[], prompt: string, engine: CliEngine): void {
  const maxBytes = 128 * 1024;
  const byteLength = Buffer.byteLength(prompt, "utf8");
  if (byteLength > maxBytes) {
    throw invalidCli(
      `${engine} CLI transport requires prompt argv input and the assembled review prompt is too large (${byteLength} bytes)`,
    );
  }
  args.push(prompt);
}

export function providerQualifiedModel(reviewer: ReviewReviewerConfig): string | undefined {
  if (reviewer.model === undefined) {
    return undefined;
  }
  if (reviewer.provider === undefined) {
    return reviewer.model;
  }
  return `${reviewer.provider}/${reviewer.model}`;
}

/** Models that always think get the lowest effort for "off", so report that. */
export function claudeCliEffort(effort: string, model?: string): string {
  if (effort === "off") {
    return claudeModelCanDisableThinking(model) ? "off" : "low";
  }
  return effort === "minimal" ? "low" : effort;
}

export function pushClaudeModelAndEffort(args: string[], reviewer: ReviewReviewerConfig): void {
  pushModel(args, reviewer);
  if (reviewer.effort === undefined) {
    return;
  }
  const effort = claudeCliEffort(reviewer.effort, reviewer.model);
  if (effort === "off") {
    // Absent from `--help`, but it is how the Agent SDK sends thinking: disabled.
    args.push("--thinking", "disabled");
    return;
  }
  args.push("--effort", effort);
}

/** Every level is its own tier in Grok; which ones a model accepts is up to the model. */
export function grokCliEffort(effort: string): string {
  return effort === "off" ? "none" : effort;
}

/** Preflight lowers `max` to `xhigh` for models that do not list it. */
export function droidCliEffort(effort: string): string {
  return effort === "minimal" ? "low" : effort;
}

export function copilotCliEffort(effort: string): string {
  if (effort === "off") {
    return "none";
  }
  if (effort === "minimal") {
    return "low";
  }
  return effort === "max" ? "xhigh" : effort;
}
