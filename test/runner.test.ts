import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ReviewAdapter,
  ReviewAdapterOutput,
  RunStructuredInput,
  RunStructuredOutput,
} from "../src/adapters/types.js";
import { reviewerEnvironmentFailed } from "../src/core/errors.js";
import type { ResolvedDiff } from "../src/core/git.js";
import { repairResponseJsonSchema } from "../src/core/repair.js";
import { runReview, runReviewerPreflightReport, windowsDoctorCaveat } from "../src/core/runner.js";
import { reviewArtifactSchema } from "../src/core/schema.js";

let repo: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (repo) {
    rmSync(repo, { force: true, recursive: true });
    repo = undefined;
  }
});

describe("runReview", () => {
  it("runs the fake reviewer and returns an artifact", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "fake",
    });

    expect(artifact.engine).toBe("fake");
    expect(artifact.schema_version).toBe(2);
    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
    expect(artifact.reviewers?.[0]?.preflight?.metadata?.readonlyCapability).toBe("enforced");
    expect(artifact.reviewers?.[0]?.adapter_metadata?.captureMode).toBe("native-structured");
    expect(artifact.validation.valid_schema).toBe(true);
    expect(artifact.result.overall_correctness).toBe("patch is correct");
  });

  it("runs custom targets without diff-backed location validation", async () => {
    repo = createWorkspace();
    const resolved = createCustomResolvedTarget(repo, "Review auth paths");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "fake",
    });

    expect(artifact.target.kind).toBe("custom");
    expect(artifact.target.instructions).toBe("Review auth paths");
    expect(artifact.target.changed_files).toEqual([]);
    expect(artifact.validation.valid_locations).toBe(true);
    expect(artifact.validation.findings_overlap_diff).toBe(true);
    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
  });

  it("rejects implicit reviewer selection without config", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    await expect(
      runReview({
        cwd: repo,
        resolved,
        adapters: {
          pi: piAdapter,
        },
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message: expect.stringContaining("No reviewer selected"),
    });
    expect(piAdapter.calls).toEqual([]);
  });

  it("runs the Pi reviewer through the adapter registry", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      model: "anthropic/claude-sonnet-4-5",
      adapters: {
        pi: piAdapter,
      },
    });

    expect(artifact.engine).toBe("pi");
    expect(artifact.reviewers?.[0]?.engine).toBe("pi");
    expect(artifact.reviewers?.[0]?.transport).toBe("native");
    expect(artifact.reviewers?.[0]?.model).toBe("anthropic/claude-sonnet-4-5");
    expect(artifact.reviewers?.[0]?.preflight?.metadata?.readonlyCapability).toBe(
      "tool-restricted",
    );
    expect(artifact.reviewers?.[0]?.adapter_metadata?.captureMode).toBe("tool-call");
    expect(piAdapter.calls).toEqual([
      {
        phase: "preflight",
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          model: "anthropic/claude-sonnet-4-5",
          modelSource: "requested",
        },
      },
      {
        phase: "run",
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          model: "anthropic/claude-sonnet-4-5",
          modelSource: "requested",
        },
      },
    ]);
  });

  it("splits the prompt for system-prompt transports and concatenates for the rest", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const prompts = new Map<string, { prompt: string; systemPrompt?: string }>();
    const captureAdapter = (name: string): ReviewAdapter => ({
      name,
      async run(input) {
        prompts.set(name, {
          prompt: input.prompt,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
        });
        return {
          structured: {
            findings: [],
            overall_correctness: "patch is correct",
            overall_explanation: "ok",
            overall_confidence_score: 1,
          },
        };
      },
    });

    await runReview({
      cwd: repo,
      resolved,
      reviewer: "claude",
      adapters: { claude: captureAdapter("claude:sdk") },
    });
    await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      model: "anthropic/claude-sonnet",
      adapters: { pi: captureAdapter("pi:sdk") },
    });
    await runReview({
      cwd: repo,
      resolved,
      reviewer: "codex-app-test",
      config: { reviewers: [{ id: "codex-app-test", sdk: "codex", transport: "app-server" }] },
      adapters: { codex: captureAdapter("codex:app-server") },
    });

    await runReview({
      cwd: repo,
      resolved,
      reviewer: "codex-native-test",
      config: {
        reviewers: [
          {
            id: "codex-native-test",
            sdk: "codex",
            transport: "app-server",
            appServerOptions: { reviewMode: "native" },
          },
        ],
      },
      adapters: { codex: captureAdapter("codex:native") },
    });
    expect(prompts.get("codex:native")?.systemPrompt).toBeUndefined();
    expect(prompts.get("codex:native")?.prompt).toContain("Review guidelines:");
    expect(prompts.get("codex:native")?.prompt).toContain("Patch provenance command:");

    const claudePrompts = prompts.get("claude:sdk");
    expect(claudePrompts?.systemPrompt).toContain("Review guidelines:");
    expect(claudePrompts?.systemPrompt).toContain(
      "You have read-only tools for this review: Read, Grep, and Glob.",
    );
    expect(claudePrompts?.systemPrompt).toContain("Return only a JSON object");
    expect(claudePrompts?.prompt).toContain("Review the code changes in this repository.");
    expect(claudePrompts?.prompt).not.toContain("Review guidelines:");

    const piPrompts = prompts.get("pi:sdk");
    expect(piPrompts?.systemPrompt).toBeUndefined();
    expect(piPrompts?.prompt).toContain("Review guidelines:");
    expect(piPrompts?.prompt).toContain("Review the code changes in this repository.");
    const codexPrompts = prompts.get("codex:app-server");
    expect(codexPrompts?.systemPrompt).toContain("Review guidelines:");
    expect(codexPrompts?.prompt).not.toContain("Review guidelines:");
    expect(codexPrompts?.prompt).toContain("Patch provenance command:");
  });

  it("passes environment-sourced model and effort provenance to adapters", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      model: "anthropic/claude-sonnet-4-5",
      modelSource: "env",
      effort: "high",
      effortSource: "env",
      adapters: {
        pi: piAdapter,
      },
    });

    expect(piAdapter.calls).toEqual([
      {
        phase: "preflight",
        reviewer: expect.objectContaining({
          model: "anthropic/claude-sonnet-4-5",
          modelSource: "env",
          effort: "high",
          effortSource: "env",
        }),
      },
      {
        phase: "run",
        reviewer: expect.objectContaining({
          model: "anthropic/claude-sonnet-4-5",
          modelSource: "env",
          effort: "high",
          effortSource: "env",
        }),
      },
    ]);
  });

  it("runs CLI-only reviewers through the cli adapter registry key", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const codexAdapter = createMockAdapter("codex:cli");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "codex",
      adapters: {
        "codex:cli": codexAdapter,
      },
    });

    expect(artifact.engine).toBe("codex");
    expect(artifact.reviewers?.[0]).toMatchObject({
      id: "codex",
      engine: "codex",
      transport: "cli",
    });
    expect(codexAdapter.calls).toEqual([
      {
        phase: "preflight",
        reviewer: {
          id: "codex",
          sdk: "codex",
          transport: "cli",
          readonly: true,
        },
      },
      {
        phase: "run",
        reviewer: {
          id: "codex",
          sdk: "codex",
          transport: "cli",
          readonly: true,
        },
      },
    ]);
  });

  it("respects CLI transport for Copilot reviewers", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const copilotSdkAdapter = createMockAdapter("copilot");
    const copilotCliAdapter = createMockAdapter("copilot:cli");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "copilot-cli",
      config: {
        reviewers: [
          {
            id: "copilot-cli",
            sdk: "copilot" as const,
            transport: "cli" as const,
          },
        ],
      },
      adapters: {
        copilot: copilotSdkAdapter,
        "copilot:cli": copilotCliAdapter,
      },
    });

    expect(artifact.reviewers?.[0]).toMatchObject({
      id: "copilot-cli",
      engine: "copilot",
      transport: "cli",
    });
    expect(copilotSdkAdapter.calls).toEqual([]);
    expect(copilotCliAdapter.calls.map((call) => call.phase)).toEqual(["preflight", "run"]);
  });

  it("preserves Codex app-server transport in review and preflight artifacts", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const codexAppServerAdapter = createMockAdapter("codex:app-server");
    const config = {
      reviewers: [
        {
          id: "codex-app-server",
          sdk: "codex" as const,
          transport: "app-server" as const,
        },
      ],
    };

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "codex-app-server",
      config,
      adapters: {
        "codex:app-server": codexAppServerAdapter,
      },
    });
    const preflight = await runReviewerPreflightReport({
      cwd: repo,
      reviewer: "codex-app-server",
      config,
      adapters: {
        "codex:app-server": codexAppServerAdapter,
      },
    });

    expect(artifact.reviewers?.[0]).toMatchObject({
      id: "codex-app-server",
      engine: "codex",
      transport: "app-server",
    });
    expect(preflight.reviewers[0]).toMatchObject({
      id: "codex-app-server",
      engine: "codex",
      transport: "app-server",
    });
  });

  it("passes the git repo root to standalone reviewer preflight reports", async () => {
    repo = createWorkspace();
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    const cwd = path.join(repo, "packages", "app");
    mkdirSync(cwd, { recursive: true });
    const piAdapter = createPreflightInputCaptureAdapter("pi");

    await runReviewerPreflightReport({
      cwd,
      reviewer: "pi",
      adapters: {
        pi: piAdapter,
      },
    });

    expect(piAdapter.repoRoots).toEqual([realpathSync(repo)]);
  });

  it("repairs schema-invalid structured output with one short structured request", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const malformed = { findings: "oops", overall_correctness: "patch is correct" };
    const adapter = createRepairScenarioAdapter({
      runOutputs: [{ structured: malformed, metadata: { captureMode: "native-structured" } }],
      repairOutput: {
        structured: { fixable: true, confidence: "high", review: validRepairReview() },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });
    const reviewer = artifact.reviewers?.[0];

    expect(adapter.runCalls).toBe(1);
    expect(adapter.repairCalls).toHaveLength(1);
    expect(adapter.repairCalls[0]?.prompt).toContain(JSON.stringify(malformed));
    expect(adapter.repairCalls[0]?.schema).toEqual(repairResponseJsonSchema);
    expect(reviewer?.result?.overall_explanation).toBe("Repaired review.");
    expect(reviewer?.validation?.valid_schema).toBe(true);
    expect(reviewer?.adapter_metadata).toMatchObject({
      captureMode: "repaired",
      repairConfidence: "high",
      repairFailureReason: "invalid_structured_output",
    });
    // The malformed original stays auditable.
    expect(reviewer?.raw_text).toBe(JSON.stringify(malformed));
    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
  });

  it("repairs unparseable text output using the raw text as material", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const garbled = "review: everything looked fine, no JSON today";
    const adapter = createRepairScenarioAdapter({
      runOutputs: [{ text: garbled, metadata: { captureMode: "text" } }],
      repairOutput: {
        text: JSON.stringify({ fixable: true, confidence: "medium", review: validRepairReview() }),
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });
    const reviewer = artifact.reviewers?.[0];

    expect(adapter.runCalls).toBe(1);
    expect(adapter.repairCalls[0]?.prompt).toContain(garbled);
    expect(reviewer?.adapter_metadata).toMatchObject({
      captureMode: "repaired",
      repairConfidence: "medium",
      repairFailureReason: "unparseable_text_output",
    });
    expect(reviewer?.raw_text).toBe(garbled);
  });

  it("sums engine-reported spend across the attempt and the repair request", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        {
          text: "not json",
          metadata: { captureMode: "text", durationMs: 1000, totalCostUsd: 0.2 },
        },
      ],
      repairOutput: {
        structured: { fixable: true, confidence: "high", review: validRepairReview() },
        metadata: { durationMs: 300, totalCostUsd: 0.05 },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });

    expect(artifact.reviewers?.[0]?.adapter_metadata).toMatchObject({
      captureMode: "repaired",
      durationMs: 1300,
      totalCostUsd: 0.25,
    });
  });

  it("sums engine-reported spend across both attempts of a labeled re-run", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        {
          text: "not json",
          metadata: { captureMode: "text", durationMs: 1000, totalCostUsd: 0.2 },
        },
        {
          structured: validRepairReview(),
          metadata: { captureMode: "native-structured", durationMs: 400, totalCostUsd: 0.1 },
        },
      ],
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });

    const metadata = artifact.reviewers?.[0]?.adapter_metadata;
    expect(metadata).toMatchObject({ attempts: 2, durationMs: 1400 });
    expect(metadata?.totalCostUsd).toBeCloseTo(0.3);
  });

  it("falls back to a labeled re-run when the repair confidence is low", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        { text: "not json", metadata: { captureMode: "text" } },
        { structured: validRepairReview(), metadata: { captureMode: "native-structured" } },
      ],
      repairOutput: {
        structured: { fixable: true, confidence: "low", review: validRepairReview() },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });
    const reviewer = artifact.reviewers?.[0];

    expect(adapter.runCalls).toBe(2);
    expect(adapter.repairCalls).toHaveLength(1);
    expect(reviewer?.validation?.valid_schema).toBe(true);
    expect(reviewer?.adapter_metadata).toMatchObject({
      captureMode: "native-structured",
      attempts: 2,
      firstAttemptFailureReason: "unparseable_text_output",
    });
    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
  });

  it("re-runs without repair when the adapter exposes no runStructured", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        { text: "not json", metadata: { captureMode: "text" } },
        { structured: validRepairReview(), metadata: { captureMode: "native-structured" } },
      ],
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });

    expect(adapter.runCalls).toBe(2);
    expect(artifact.reviewers?.[0]?.adapter_metadata).toMatchObject({
      attempts: 2,
      firstAttemptFailureReason: "unparseable_text_output",
    });
  });

  it("goes straight to the labeled re-run when no repair material survives", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        {
          text: "",
          metadata: {
            captureMode: "text",
            fallbackReason: "error_max_structured_output_retries",
          },
        },
        { structured: validRepairReview(), metadata: { captureMode: "native-structured" } },
      ],
      repairOutput: {
        structured: { fixable: true, confidence: "high", review: validRepairReview() },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });

    expect(adapter.repairCalls).toHaveLength(0);
    expect(adapter.runCalls).toBe(2);
    // The adapter-supplied failure label is preserved over the generic empty_output.
    expect(artifact.reviewers?.[0]?.adapter_metadata).toMatchObject({
      attempts: 2,
      firstAttemptFailureReason: "error_max_structured_output_retries",
    });
  });

  it.each([
    { spent: 0.5, calls: 2, budgets: [2, 1.5] },
    { spent: 2, calls: 1, budgets: [2] },
    { spent: undefined, calls: 1, budgets: [2] },
  ])("shares maxBudgetUsd across attempts ($spent spent)", async ({ spent, calls, budgets }) => {
    repo = createWorkspace();
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        { text: "", metadata: { captureMode: "text", totalCostUsd: spent } },
        { structured: validRepairReview(), metadata: { captureMode: "native-structured" } },
      ],
    });
    const run = adapter.run.bind(adapter);
    const seen: Array<number | undefined> = [];
    adapter.run = async (input) => {
      seen.push(input.reviewer.maxBudgetUsd);
      return await run(input);
    };

    const artifact = await runReview({
      cwd: repo,
      resolved: createResolvedTarget(repo),
      reviewer: "capped",
      config: { reviewers: [{ id: "capped", sdk: "claude", readonly: true, maxBudgetUsd: 2 }] },
      adapters: { claude: adapter },
    });

    expect(adapter.runCalls).toBe(calls);
    expect(seen).toEqual(budgets);
    expect(artifact.reviewers?.[0]?.validation?.valid_schema).toBe(calls === 2);
  });

  it("never repairs a repair: an invalid repair response falls through to one re-run", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        { text: "not json", metadata: { captureMode: "text" } },
        { text: "still not json", metadata: { captureMode: "text" } },
      ],
      repairOutput: {
        structured: { fixable: true, confidence: "high", review: { totally: "invalid" } },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });
    const reviewer = artifact.reviewers?.[0];

    // Exactly one repair request and exactly one re-run, even though both attempts failed.
    expect(adapter.repairCalls).toHaveLength(1);
    expect(adapter.runCalls).toBe(2);
    expect(reviewer?.validation?.valid_schema).toBe(false);
    expect(reviewer?.validation?.parse_mode).toBe("fallback-text");
    expect(reviewer?.adapter_metadata).toMatchObject({
      attempts: 2,
      firstAttemptFailureReason: "unparseable_text_output",
    });
  });

  it("never triggers repair for semantic validation failures", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    // Schema-valid review whose finding points outside the changed files.
    const adapter = createRepairScenarioAdapter({
      runOutputs: [
        {
          structured: {
            ...validRepairReview(),
            findings: [
              {
                title: "[P2] Out of range",
                body: "Points at an unchanged file.",
                confidence_score: 0.8,
                priority: 2,
                code_location: {
                  absolute_file_path: path.join(repo, "unrelated.txt"),
                  line_range: { start: 1, end: 1 },
                },
              },
            ],
          },
          metadata: { captureMode: "native-structured" },
        },
      ],
      repairOutput: {
        structured: { fixable: true, confidence: "high", review: validRepairReview() },
      },
    });

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: { pi: adapter },
    });
    const reviewer = artifact.reviewers?.[0];

    expect(adapter.runCalls).toBe(1);
    expect(adapter.repairCalls).toHaveLength(0);
    expect(reviewer?.validation?.valid_schema).toBe(true);
    expect(reviewer?.validation?.valid_locations).toBe(false);
    expect(reviewer?.adapter_metadata).not.toHaveProperty("attempts");
  });

  it("threads --fallback-model into standalone reviewer preflight reports", async () => {
    repo = createWorkspace();
    const fallbackModels: Array<string | undefined> = [];
    const claudeAdapter: ReviewAdapter = {
      name: "claude",
      async preflight(input) {
        fallbackModels.push(input.reviewer.fallbackModel);
        return { checks: [{ name: "mock", status: "passed" }] };
      },
      async run() {
        throw new Error("run should not be called");
      },
    };

    await runReviewerPreflightReport({
      cwd: repo,
      reviewer: "claude",
      fallbackModel: "sonnet",
      adapters: {
        claude: claudeAdapter,
      },
    });

    expect(fallbackModels).toEqual(["sonnet"]);
  });

  it("rejects reviewer profiles before adapter execution", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi:openrouter-high",
        adapters: {
          pi: piAdapter,
        },
      }),
    ).rejects.toMatchObject({
      code: "invalid_cli",
      exitCode: 2,
    });
    expect(piAdapter.calls).toEqual([]);
  });

  it("runs configured reviewer profiles through the matching adapter", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi:openrouter-high",
      config: {
        reviewers: [
          {
            id: "pi-openrouter-high",
            sdk: "pi",
            profile: "openrouter-high",
            provider: "openrouter",
            model: "anthropic/claude-sonnet",
          },
        ],
      },
      adapters: {
        pi: piAdapter,
      },
    });

    expect(artifact.reviewers?.[0]).toMatchObject({
      id: "pi-openrouter-high",
      engine: "pi",
      transport: "native",
      profile: "openrouter-high",
      provider: "openrouter",
      model: "anthropic/claude-sonnet",
    });
    expect(piAdapter.calls[0]?.reviewer).toMatchObject({
      id: "pi-openrouter-high",
      sdk: "pi",
      profile: "openrouter-high",
      provider: "openrouter",
      model: "anthropic/claude-sonnet",
      readonly: true,
    });
  });

  it("runs multiple reviewers and aggregates their artifacts", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");
    const claudeAdapter = createMockAdapter("claude");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: piAdapter,
        claude: claudeAdapter,
      },
    });

    expect(artifact.engine).toBeUndefined();
    expect(artifact.reviewers).toHaveLength(2);
    expect(artifact.reviewers?.map((reviewer) => reviewer.engine)).toEqual(["pi", "claude"]);
    expect(artifact.result.overall_correctness).toBe("patch is correct");
    expect(artifact.result.overall_explanation).toContain("pi: Mock pi review passed.");
    expect(artifact.result.overall_explanation).toContain("claude: Mock claude review passed.");
    expect(piAdapter.calls).toHaveLength(2);
    expect(claudeAdapter.calls).toHaveLength(2);
  });

  it("deduplicates aggregate findings and records reviewer attribution", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const findingPath = path.join(repo, "tracked.txt");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: createMockAdapter("pi", undefined, { findingFilePath: findingPath }),
        claude: createMockAdapter("claude", undefined, { findingFilePath: findingPath }),
      },
    });

    expect(artifact.result.findings).toHaveLength(1);
    expect(artifact.result.findings[0]?.reviewer_ids).toEqual(["pi", "claude"]);
  });

  it("records reviewer attribution for single-reviewer top-level findings", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      adapters: {
        pi: createMockAdapter("pi", undefined, {
          findingFilePath: path.join(repo, "tracked.txt"),
        }),
      },
    });

    expect(artifact.result.findings).toHaveLength(1);
    expect(artifact.result.findings[0]?.reviewer_ids).toEqual(["pi"]);
    expect(artifact.reviewers?.[0]?.result?.findings[0]).not.toHaveProperty("reviewer_ids");
  });

  it("keeps non-identical same-location findings separate", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const findingPath = path.join(repo, "tracked.txt");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: createMockAdapter("pi", undefined, {
          findingFilePath: findingPath,
          findingBody: "Pi body.",
        }),
        claude: createMockAdapter("claude", undefined, {
          findingFilePath: findingPath,
          findingBody: "Claude body.",
        }),
      },
    });

    expect(artifact.result.findings).toHaveLength(2);
    expect(artifact.result.findings.map((finding) => finding.body).sort()).toEqual([
      "Claude body.",
      "Pi body.",
    ]);
  });

  it("deduplicates matching findings with different confidence scores", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const findingPath = path.join(repo, "tracked.txt");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: createMockAdapter("pi", undefined, {
          findingFilePath: findingPath,
          findingConfidence: 0.7,
        }),
        claude: createMockAdapter("claude", undefined, {
          findingFilePath: findingPath,
          findingConfidence: 0.9,
        }),
      },
    });

    expect(artifact.result.findings).toHaveLength(1);
    expect(artifact.result.findings[0]?.reviewer_ids).toEqual(["pi", "claude"]);
  });

  it("preflights every selected reviewer before running any reviewer", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const events: string[] = [];
    const piAdapter = createMockAdapter("pi", events);
    const claudeAdapter = createMockAdapter("claude", events);

    await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: piAdapter,
        claude: claudeAdapter,
      },
    });

    expect(events).toEqual(["pi:preflight", "claude:preflight", "pi:run", "claude:run"]);
  });

  it("preserves unknown verdicts when aggregating reviewers", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: createMockAdapter("pi"),
        claude: createMockAdapter("claude", undefined, {
          overall_correctness: "unknown",
          overall_explanation: "Claude returned unstructured text.",
        }),
      },
    });

    expect(artifact.result.overall_correctness).toBe("unknown");
  });

  it("returns partial multi-reviewer results when one reviewer fails", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "claude"],
      adapters: {
        pi: createMockAdapter("pi"),
        claude: createFailingRunAdapter("claude", "Claude exploded"),
      },
    });

    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
    expect(artifact.reviewers).toHaveLength(2);
    expect(artifact.reviewers?.[0]).toMatchObject({ id: "pi", status: "success" });
    expect(artifact.reviewers?.[1]).toMatchObject({
      id: "claude",
      status: "failed",
      error: {
        code: "reviewer_failed",
        message: "Claude exploded",
      },
    });
    expect(artifact.warnings).toEqual(["Reviewer claude failed: Claude exploded"]);
    expect(artifact.result.overall_explanation).toContain("pi: Mock pi review passed.");
  });

  it("preserves structured reviewer environment failure metadata in artifacts", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewers: ["pi", "cursor"],
      adapters: {
        pi: createMockAdapter("pi"),
        cursor: createEnvironmentFailureAdapter("cursor"),
      },
    });

    expect(() => reviewArtifactSchema.parse(artifact)).not.toThrow();
    expect(artifact.reviewers?.find((reviewer) => reviewer.id === "cursor")).toMatchObject({
      status: "failed",
      error: {
        code: "reviewer_environment_failed",
        reason: "cursor_sdk_sandbox_unsupported",
        recovery: [
          "Run the Cursor reviewer on a host where Cursor SDK local sandboxing is supported.",
        ],
      },
    });
    expect(artifact.warnings?.[0]).toContain("Cursor sandbox unsupported");
  });

  it("fails partial multi-reviewer runs in strict mode", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewers: ["pi", "claude"],
        strict: true,
        adapters: {
          pi: createMockAdapter("pi"),
          claude: createFailingRunAdapter("claude", "Claude exploded"),
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
      message: expect.stringContaining("strict mode"),
    });
  });

  it("fails fallback reviewer output in strict mode", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        strict: true,
        adapters: {
          pi: createTextAdapter("pi", "not json"),
        },
      }),
    ).rejects.toMatchObject({
      code: "parse_failed",
      exitCode: 4,
    });
  });

  it("fails invalid reviewer finding locations in strict mode", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        strict: true,
        adapters: {
          pi: createMockAdapter("pi", undefined, {
            findingFilePath: "/repo/not-changed.ts",
          }),
        },
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      exitCode: 4,
    });
  });

  it("accepts a location that only the working-tree line numbers cover", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    // The staged patch puts the change on line 9; the reviewer read it on line 1.
    const staged = { ...resolved, diff: resolved.diff.replace("+1 @@", "+9 @@") };
    const run = (target: ResolvedDiff) =>
      runReview({
        cwd: repo ?? "",
        resolved: target,
        reviewer: "pi",
        strict: true,
        adapters: {
          pi: createMockAdapter("pi", undefined, {
            findingFilePath: path.join(repo ?? "", "tracked.txt"),
          }),
        },
      });

    await expect(run(staged)).rejects.toMatchObject({ code: "validation_failed" });
    await expect(run({ ...staged, locationDiff: resolved.diff })).resolves.toBeDefined();
  });

  it("preserves single-reviewer failure codes in strict mode", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        strict: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });

  it("preserves single-reviewer structured failure metadata on terminal throws", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "cursor",
        adapters: {
          cursor: createEnvironmentFailureAdapter("cursor"),
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_environment_failed",
      exitCode: 3,
      reason: "cursor_sdk_sandbox_unsupported",
      recovery: [
        "Run the Cursor reviewer on a host where Cursor SDK local sandboxing is supported.",
      ],
    });
  });

  it("fails multi-reviewer runs when every reviewer fails", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewers: ["pi", "claude"],
        adapters: {
          pi: createFailingRunAdapter("pi", "Pi exploded"),
          claude: createFailingRunAdapter("claude", "Claude exploded"),
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
      message: expect.stringContaining("All reviewers failed"),
    });
  });

  it("expands reviewer sets from config", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");
    const claudeAdapter = createMockAdapter("claude");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewerSet: "2",
      config: {
        reviewerSets: {
          "2": ["pi:openrouter-high", "claude-deep"],
        },
        reviewers: [
          { id: "pi-openrouter-high", sdk: "pi", profile: "openrouter-high" },
          { id: "claude-deep", sdk: "claude", model: "sonnet" },
        ],
      },
      adapters: {
        pi: piAdapter,
        claude: claudeAdapter,
      },
    });

    expect(artifact.reviewers?.map((reviewer) => reviewer.id)).toEqual([
      "pi-openrouter-high",
      "claude-deep",
    ]);
  });

  it("rejects model overrides for multiple reviewers", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewers: ["pi", "claude"],
        model: "sonnet",
      }),
    ).rejects.toMatchObject({
      code: "invalid_cli",
      exitCode: 2,
    });
  });

  it("times out slow reviewer runs", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createHangingRunAdapter("pi");
    vi.spyOn(Date, "now").mockReturnValue(0);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        timeoutSeconds: 0.001,
        adapters: {
          pi: piAdapter,
        },
      }),
    ).rejects.toMatchObject(timeoutMatch());
    expect(piAdapter.runSignals[0]?.aborted).toBe(true);
  });

  it("times out slow reviewer preflights before running adapters", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createHangingPreflightAdapter("pi");

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        timeoutSeconds: 0.001,
        adapters: {
          pi: piAdapter,
        },
      }),
    ).rejects.toMatchObject(timeoutMatch());
    expect(piAdapter.calls).toEqual([{ phase: "preflight", reviewer: expect.anything() }]);
    expect(piAdapter.preflightSignals[0]?.aborted).toBe(true);
  });

  it("reports timeout errors even when adapters reject synchronously on abort", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        timeoutSeconds: 0.001,
        adapters: {
          pi: createAbortRejectingRunAdapter("pi"),
        },
      }),
    ).rejects.toMatchObject(timeoutMatch());
  });

  it("passes only the remaining timeout budget to reviewer runs after preflight", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createTimeoutCaptureAdapter("pi");
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_250)
      .mockReturnValue(1_250);

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      timeoutSeconds: 1,
      adapters: {
        pi: piAdapter,
      },
    });

    expect(piAdapter.runTimeouts).toEqual([750]);
    expect(artifact.reviewers?.[0]?.timing_ms).toBe(250);
  });

  it("passes validated effort to single reviewers", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);
    const piAdapter = createMockAdapter("pi");

    const artifact = await runReview({
      cwd: repo,
      resolved,
      reviewer: "pi",
      effort: "high",
      adapters: {
        pi: piAdapter,
      },
    });

    expect(artifact.reviewers?.[0]?.effort).toBe("high");
    expect(piAdapter.calls[0]?.reviewer).toMatchObject({ effort: "high" });
    expect(piAdapter.calls[1]?.reviewer).toMatchObject({ effort: "high" });
  });

  it("fails Pi reviews clearly when no auth is available", async () => {
    repo = createWorkspace();
    const resolved = createResolvedTarget(repo);

    await expect(
      runReview({
        cwd: repo,
        resolved,
        reviewer: "pi",
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });
});

describe("windowsDoctorCaveat", () => {
  it("returns the caveat line on win32", () => {
    expect(windowsDoctorCaveat("win32")).toBe(
      "Windows is untested: diffwarden contains Windows-specific handling but it has not been validated on this platform.",
    );
  });

  it("returns undefined on darwin and linux", () => {
    expect(windowsDoctorCaveat("darwin")).toBeUndefined();
    expect(windowsDoctorCaveat("linux")).toBeUndefined();
  });
});

function createMockAdapter(
  name: ReviewAdapter["name"],
  events?: string[],
  resultOverrides?: {
    overall_correctness?: "patch is correct" | "patch is incorrect" | "unknown";
    overall_explanation?: string;
    findingFilePath?: string;
    findingBody?: string;
    findingConfidence?: number;
  },
): ReviewAdapter & {
  calls: Array<{ phase: "preflight" | "run"; reviewer: unknown }>;
} {
  const calls: Array<{ phase: "preflight" | "run"; reviewer: unknown }> = [];

  return {
    name,
    calls,
    async preflight(input) {
      events?.push(`${name}:preflight`);
      calls.push({ phase: "preflight", reviewer: input.reviewer });
      return {
        checks: [{ name: "mock", status: "passed" }],
        metadata: {
          readonlyCapability: "tool-restricted",
        },
      };
    },
    async run(input) {
      events?.push(`${name}:run`);
      calls.push({ phase: "run", reviewer: input.reviewer });
      return {
        structured: {
          findings:
            resultOverrides?.findingFilePath === undefined
              ? []
              : [
                  {
                    title: "[P2] Invalid location",
                    body: resultOverrides.findingBody ?? "Finding body.",
                    confidence_score: resultOverrides.findingConfidence ?? 0.8,
                    priority: 2,
                    code_location: {
                      absolute_file_path: resultOverrides.findingFilePath,
                      line_range: {
                        start: 1,
                        end: 1,
                      },
                    },
                  },
                ],
          overall_correctness: resultOverrides?.overall_correctness ?? "patch is correct",
          overall_explanation:
            resultOverrides?.overall_explanation ?? `Mock ${name} review passed.`,
          overall_confidence_score: 0.9,
        },
        metadata: {
          captureMode: "tool-call",
        },
      };
    },
  };
}

function validRepairReview() {
  return {
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "Repaired review.",
    overall_confidence_score: 0.9,
  };
}

/**
 * Adapter whose run() replays scripted outputs (attempt 1, attempt 2, ...) and whose optional
 * runStructured returns a fixed repair response — the whole repair pipeline drives off these.
 */
function createRepairScenarioAdapter(options: {
  runOutputs: ReviewAdapterOutput[];
  repairOutput?: RunStructuredOutput;
}): ReviewAdapter & { runCalls: number; repairCalls: RunStructuredInput[] } {
  const pendingOutputs = [...options.runOutputs];
  const repairCalls: RunStructuredInput[] = [];
  const adapter: ReviewAdapter & { runCalls: number; repairCalls: RunStructuredInput[] } = {
    name: "pi",
    runCalls: 0,
    repairCalls,
    async run() {
      adapter.runCalls += 1;
      const output = pendingOutputs.shift();
      if (output === undefined) {
        throw new Error("createRepairScenarioAdapter ran out of scripted outputs");
      }
      return output;
    },
  };
  if (options.repairOutput !== undefined) {
    const repairOutput = options.repairOutput;
    adapter.runStructured = async (input) => {
      repairCalls.push(input);
      return repairOutput;
    };
  }
  return adapter;
}

function createPreflightInputCaptureAdapter(
  name: ReviewAdapter["name"],
): ReviewAdapter & { repoRoots: Array<string | undefined> } {
  const repoRoots: Array<string | undefined> = [];
  return {
    name,
    repoRoots,
    async preflight(input) {
      repoRoots.push(input.repoRoot);
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run() {
      throw new Error("run should not be called");
    },
  };
}

function createHangingRunAdapter(name: ReviewAdapter["name"]): ReviewAdapter & {
  runSignals: AbortSignal[];
} {
  const runSignals: AbortSignal[] = [];
  return {
    name,
    runSignals,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run(input) {
      if (input.signal !== undefined) {
        runSignals.push(input.signal);
      }
      return waitForAbort(input.signal);
    },
  };
}

function createHangingPreflightAdapter(name: ReviewAdapter["name"]): ReviewAdapter & {
  calls: Array<{ phase: "preflight"; reviewer: unknown }>;
  preflightSignals: AbortSignal[];
} {
  const calls: Array<{ phase: "preflight"; reviewer: unknown }> = [];
  const preflightSignals: AbortSignal[] = [];
  return {
    name,
    calls,
    preflightSignals,
    async preflight(input) {
      calls.push({ phase: "preflight", reviewer: input.reviewer });
      if (input.signal !== undefined) {
        preflightSignals.push(input.signal);
      }
      return waitForAbort(input.signal);
    },
    async run() {
      throw new Error("run should not be called");
    },
  };
}

function createAbortRejectingRunAdapter(name: ReviewAdapter["name"]): ReviewAdapter {
  return {
    name,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run(input) {
      return new Promise((_, reject) => {
        input.signal?.addEventListener("abort", () => reject(new Error("adapter aborted")), {
          once: true,
        });
      });
    },
  };
}

function createFailingRunAdapter(name: ReviewAdapter["name"], message: string): ReviewAdapter {
  return {
    name,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run() {
      throw new Error(message);
    },
  };
}

function createEnvironmentFailureAdapter(name: ReviewAdapter["name"]): ReviewAdapter {
  return {
    name,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run() {
      throw reviewerEnvironmentFailed("Cursor sandbox unsupported", {
        reason: "cursor_sdk_sandbox_unsupported",
        recovery: [
          "Run the Cursor reviewer on a host where Cursor SDK local sandboxing is supported.",
        ],
      });
    },
  };
}

function createTextAdapter(name: ReviewAdapter["name"], text: string): ReviewAdapter {
  return {
    name,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run() {
      return { text };
    },
  };
}

function createTimeoutCaptureAdapter(name: ReviewAdapter["name"]): ReviewAdapter & {
  runTimeouts: Array<number | undefined>;
} {
  const runTimeouts: Array<number | undefined> = [];
  return {
    name,
    runTimeouts,
    async preflight() {
      return {
        checks: [{ name: "mock", status: "passed" }],
      };
    },
    async run(input) {
      runTimeouts.push(input.timeoutMs);
      return {
        structured: {
          findings: [],
          overall_correctness: "patch is correct",
          overall_explanation: `Mock ${name} review passed.`,
          overall_confidence_score: 0.9,
        },
      };
    },
  };
}

function waitForAbort<T>(signal: AbortSignal | undefined): Promise<T> {
  return new Promise((_, reject) => {
    const rejectWithAbortReason = (): void => reject(signal?.reason ?? new Error("aborted"));
    if (signal?.aborted) {
      rejectWithAbortReason();
      return;
    }
    signal?.addEventListener("abort", rejectWithAbortReason, { once: true });
  });
}

function timeoutMatch(): { code: "timeout"; exitCode: 3 } {
  return {
    code: "timeout",
    exitCode: 3,
  };
}

function createWorkspace(): string {
  const newRepo = mkdtempSync(path.join(tmpdir(), "diffwarden-"));
  return newRepo;
}

function createResolvedTarget(repoRoot: string): ResolvedDiff {
  return {
    diff: [
      "diff --git a/tracked.txt b/tracked.txt",
      "index e79c5e8..0835e4f 100644",
      "--- a/tracked.txt",
      "+++ b/tracked.txt",
      "@@ -1 +1 @@",
      "-initial",
      "+changed",
    ].join("\n"),
    target: {
      kind: "uncommitted",
      repo_root: repoRoot,
      head_sha: "0000000000000000000000000000000000000000",
      diff_command:
        "git diff --staged && git diff && git ls-files --others --exclude-standard --exclude='.diffwarden/reports/**'",
      changed_files: ["tracked.txt"],
    },
  };
}

function createCustomResolvedTarget(repoRoot: string, instructions: string): ResolvedDiff {
  return {
    diff: "",
    target: {
      kind: "custom",
      repo_root: repoRoot,
      head_sha: "0000000000000000000000000000000000000000",
      instructions,
      diff_command: "custom instructions",
      changed_files: [],
    },
  };
}
