import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { piReviewOutputToolName, piSdkReviewTools } from "../src/adapters/pi-tool-policy.js";
import { createPiAdapter, piAdapter } from "../src/adapters/pi.js";
import type { ReviewAdapterInput } from "../src/adapters/types.js";
import { missingRequirement } from "../src/core/errors.js";
import { reviewResultJsonSchema } from "../src/core/schema.js";
import { isIntegrationDisabled } from "./integration.js";
import {
  createLiveAdapterInput,
  createLiveFixture,
  expectFixtureReadOnly,
  expectLiveAdapterOutput,
} from "./live/helpers.js";

const defaultPiSmokeModel = "anthropic/claude-sonnet-4-5";

describe("piAdapter", () => {
  it("constructs the installed model runtime with isolated asynchronous environment auth", async () => {
    const originalEnvironment = process.env;
    const reviewer = { id: "pi", sdk: "pi", provider: "anthropic", readonly: true } as const;
    if (piAdapter.preflight === undefined) throw new Error("missing Pi preflight");
    const [authenticated, unauthenticated] = await Promise.allSettled([
      piAdapter.preflight({
        cwd: process.cwd(),
        reviewer,
        readonly: true,
        env: { ANTHROPIC_API_KEY: "fixture-only-key" },
      }),
      piAdapter.preflight({ cwd: process.cwd(), reviewer, readonly: true, env: {} }),
    ]);
    expect(authenticated.status).toBe("fulfilled");
    expect(unauthenticated).toMatchObject({ status: "rejected", reason: { code: "missing_auth" } });
    expect(process.env).toBe(originalEnvironment);
  });

  it("constructs and disposes an installed SDK session without sending a model request", async () => {
    const controller = new AbortController();
    const abortReason = new Error("fixture stopped before prompting");
    controller.abort(abortReason);
    await expect(
      piAdapter.run({
        ...input(),
        reviewer: { id: "pi", sdk: "pi", provider: "anthropic", readonly: true },
        env: { ANTHROPIC_API_KEY: "fixture-only-key" },
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ message: "Pi reviewer failed: fixture stopped before prompting" });
  });

  it("fails preflight clearly when no Pi models are authenticated", async () => {
    const { adapter } = createMockPiAdapter([]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });

  it("preflights available Pi models without requiring live credentials in tests", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
      },
      readonly: true,
      env: {},
    });

    expect(preflight?.checks.map((check) => check.name)).toEqual([
      "sdk",
      "auth",
      "model",
      "readonly",
      "settings",
    ]);
    expect(preflight?.metadata).toMatchObject({
      readonlyCapability: "tool-restricted",
      preferredCaptureMode: "tool-call",
      availableModelCount: 1,
      model: "test/test-model",
      resolvedModel: "test/test-model",
      modelResolutionSource: "adapter-selection",
      piImplicitModelSelection: true,
      piImplicitModelCandidateCount: 1,
      piImplicitModelSelectionScope: "all-authenticated-models",
      piSettingsSource: "in-memory",
      piSettingsDiskInheritance: false,
      piTimeoutPolicy: "diffwarden-configured-reviewer-timeout",
    });
    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "passed",
      detail:
        "No Pi model configured; using only available Pi model: test/test-model in all authenticated Pi models.",
    });
  });

  it("defaults to isolated in-memory auth storage", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: { id: "pi", sdk: "pi", readonly: true },
      readonly: true,
      env: {},
    });

    expect(calls.authStorageMode).toBe("inMemory");
    expect(preflight?.metadata).toMatchObject({ authSource: "isolated" });
    expect(preflight?.metadata).not.toHaveProperty("authPath");
    expect(preflight?.checks.find((check) => check.name === "auth")?.detail).toContain(
      "environment-backed auth",
    );
  });

  it("warns when an unconfigured Pi model selects from multiple authenticated models", async () => {
    const { adapter } = createMockPiAdapter([
      { provider: "cerebras", id: "gpt-oss-120b" },
      { provider: "anthropic", id: "claude-test" },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: { id: "pi", sdk: "pi", readonly: true },
      readonly: true,
      env: {},
    });

    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "warning",
      detail:
        "No Pi model configured; using first available Pi model: cerebras/gpt-oss-120b from 2 candidate(s) in all authenticated Pi models. Pin reviewer.model for stable provider-heavy profiles.",
    });
    expect(preflight?.metadata).toMatchObject({
      model: "cerebras/gpt-oss-120b",
      resolvedModel: "cerebras/gpt-oss-120b",
      modelResolutionSource: "adapter-selection",
      piImplicitModelSelection: true,
      piImplicitModelCandidateCount: 2,
      piImplicitModelSelectionScope: "all-authenticated-models",
    });
  });

  it("does not warn when a Pi model is explicit", async () => {
    const { adapter } = createMockPiAdapter([
      { provider: "cerebras", id: "gpt-oss-120b" },
      { provider: "anthropic", id: "claude-test" },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        model: "anthropic/claude-test",
      },
      readonly: true,
      env: {},
    });

    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "passed",
      detail: "Using requested Pi model: anthropic/claude-test.",
    });
    expect(preflight?.metadata).toMatchObject({
      model: "anthropic/claude-test",
      requestedModel: "anthropic/claude-test",
      resolvedModel: "anthropic/claude-test",
      modelResolutionSource: "requested",
      piImplicitModelSelection: false,
    });
    expect(preflight?.metadata).not.toHaveProperty("piImplicitModelCandidateCount");
  });

  it("does not warn when a provider filter leaves one implicit Pi model candidate", async () => {
    const { adapter } = createMockPiAdapter([
      { provider: "cerebras", id: "gpt-oss-120b" },
      { provider: "anthropic", id: "claude-test" },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi-anthropic",
        sdk: "pi",
        readonly: true,
        provider: "anthropic",
      },
      readonly: true,
      env: {},
    });

    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "passed",
      detail:
        "No Pi model configured; using only available Pi model: anthropic/claude-test in provider anthropic.",
    });
    expect(preflight?.metadata).toMatchObject({
      model: "anthropic/claude-test",
      provider: "anthropic",
      piImplicitModelSelection: true,
      piImplicitModelCandidateCount: 1,
      piImplicitModelSelectionScope: "provider",
    });
  });

  it("warns when a provider filter leaves multiple implicit Pi model candidates", async () => {
    const { adapter } = createMockPiAdapter([
      { provider: "anthropic", id: "claude-sonnet" },
      { provider: "anthropic", id: "claude-opus" },
      { provider: "cerebras", id: "gpt-oss-120b" },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi-anthropic",
        sdk: "pi",
        readonly: true,
        provider: "anthropic",
      },
      readonly: true,
      env: {},
    });

    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "warning",
      detail:
        "No Pi model configured; using first available Pi model: anthropic/claude-sonnet from 2 candidate(s) in provider anthropic. Pin reviewer.model for stable provider-heavy profiles.",
    });
    expect(preflight?.metadata).toMatchObject({
      model: "anthropic/claude-sonnet",
      provider: "anthropic",
      piImplicitModelSelection: true,
      piImplicitModelCandidateCount: 2,
      piImplicitModelSelectionScope: "provider",
    });
  });

  it("uses isolated in-memory Pi settings and reports native runtime controls", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      settings: {
        retry: { enabled: true, maxRetries: 5, baseDelayMs: 1_500 },
        providerRetry: { timeoutMs: 120_000, maxRetries: 2, maxRetryDelayMs: 45_000 },
        compaction: { enabled: true, reserveTokens: 8_192, keepRecentTokens: 10_000 },
        httpIdleTimeoutMs: 300_000,
      },
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: { id: "pi", sdk: "pi", readonly: true },
      readonly: true,
      env: {},
    });

    expect(calls.settingsManagerMode).toBe("inMemory");
    expect(calls.settingsManagerSettings).toEqual({
      transport: "auto",
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
    });
    expect(preflight?.checks.find((check) => check.name === "settings")?.detail).toContain(
      "isolated in-memory settings",
    );
    expect(preflight?.metadata).toMatchObject({
      piSettingsSource: "in-memory",
      piSettingsDiskInheritance: false,
      piTimeoutPolicy: "diffwarden-configured-reviewer-timeout",
      piTransport: "auto",
      piTransportSource: "settings",
      piSteeringMode: "one-at-a-time",
      piSteeringModeSource: "settings",
      piFollowUpMode: "one-at-a-time",
      piFollowUpModeSource: "settings",
      piThinkingBudgets: null,
      piThinkingBudgetsSource: "unset",
      piRetryEnabled: true,
      piRetryMaxRetries: 5,
      piRetryBaseDelayMs: 1_500,
      piProviderTimeoutMs: 120_000,
      piProviderTimeoutSource: "settings",
      piProviderMaxRetries: 2,
      piProviderMaxRetriesSource: "settings",
      piProviderMaxRetryDelayMs: 45_000,
      piCompactionEnabled: true,
      piCompactionReserveTokens: 8_192,
      piCompactionKeepRecentTokens: 10_000,
      piHttpIdleTimeoutMs: 300_000,
      piHttpIdleTimeoutSource: "sdk-default",
    });

    const output = await adapter.run(input());

    expect(output.metadata).toMatchObject({
      piSettingsSource: "in-memory",
      piSettingsDiskInheritance: false,
      piTimeoutPolicy: "diffwarden-configured-reviewer-timeout",
      piTransport: "auto",
      piTransportSource: "settings",
      piSteeringMode: "one-at-a-time",
      piSteeringModeSource: "settings",
      piFollowUpMode: "one-at-a-time",
      piFollowUpModeSource: "settings",
      piThinkingBudgets: null,
      piThinkingBudgetsSource: "unset",
      piRetryEnabled: true,
      piRetryMaxRetries: 5,
      piRetryBaseDelayMs: 1_500,
      piProviderTimeoutMs: 120_000,
      piProviderTimeoutSource: "settings",
      piProviderMaxRetries: 2,
      piProviderMaxRetriesSource: "settings",
      piProviderMaxRetryDelayMs: 45_000,
      piCompactionEnabled: true,
      piCompactionReserveTokens: 8_192,
      piCompactionKeepRecentTokens: 10_000,
      piHttpIdleTimeoutMs: 300_000,
      piHttpIdleTimeoutSource: "sdk-default",
    });
    expect(calls.createAgentSession[0]).toMatchObject({
      settingsManager: calls.settingsManager,
    });
  });

  it("allows explicit Pi SDK runtime settings without inheriting settings files", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      settings: {
        transport: "websocket",
        steeringMode: "all",
        followUpMode: "all",
        thinkingBudgets: { high: 12_000 },
      },
    });

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        sdkOptions: {
          settings: {
            transport: "websocket",
            steeringMode: "all",
            followUpMode: "all",
            thinkingBudgets: { high: 12_000 },
          },
        },
      },
      readonly: true,
      env: {},
    });

    expect(calls.settingsManagerSettings).toEqual({
      transport: "websocket",
      steeringMode: "all",
      followUpMode: "all",
      thinkingBudgets: { high: 12_000 },
    });
    expect(preflight?.metadata).toMatchObject({
      piSettingsSource: "in-memory",
      piSettingsDiskInheritance: false,
      piTransport: "websocket",
      piSteeringMode: "all",
      piFollowUpMode: "all",
      piThinkingBudgets: { high: 12_000 },
    });
  });

  it("rejects unsupported Pi SDK runtime settings", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { settings: { transport: "invalid-transport" } },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message:
        "sdkOptions.settings.transport must be one of: auto, sse, websocket, websocket-cached",
    });
  });

  it("rejects unsupported Pi SDK settings keys instead of ignoring them", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { settings: { compaction: { enabled: false } } },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message:
        "Pi sdkOptions.settings.compaction is not supported; supported fields: transport, steeringMode, followUpMode, thinkingBudgets",
    });
  });

  it("rejects unsupported Pi SDK thinking budget keys instead of ignoring them", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { settings: { thinkingBudgets: { xhigh: 12_000 } } },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message:
        "sdkOptions.settings.thinkingBudgets.xhigh is not supported; supported fields: minimal, low, medium, high",
    });
  });

  it("reports Pi provider retry SDK defaults when no explicit provider controls are set", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      settings: {
        providerRetry: { maxRetryDelayMs: 60_000 },
        exposeHttpIdleTimeout: false,
      },
    });

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: { id: "pi", sdk: "pi", readonly: true },
      readonly: true,
      env: {},
    });

    expect(preflight?.metadata).toMatchObject({
      piProviderTimeoutMs: null,
      piProviderTimeoutSource: "sdk-default",
      piProviderMaxRetries: null,
      piProviderMaxRetriesSource: "sdk-default",
      piProviderMaxRetryDelayMs: 60_000,
      piHttpIdleTimeoutMs: null,
      piHttpIdleTimeoutSource: "not-exposed-by-installed-pi-sdk",
    });
  });

  it("uses shared CLI auth storage when authSource is shared", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "openai-codex", id: "gpt-test" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        sdkOptions: { authSource: "shared" },
      },
      readonly: true,
      env: {},
    });

    expect(calls.authStorageMode).toBe("create");
    expect(calls.authStoragePath).toBeUndefined();
    expect(preflight?.metadata).toMatchObject({ authSource: "shared" });
    expect(preflight?.checks.find((check) => check.name === "auth")?.detail).toContain(
      "shared CLI auth",
    );
  });

  it("expands a leading ~ in the shared authPath and reports it", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "openai-codex", id: "gpt-test" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        sdkOptions: { authSource: "shared", authPath: "~/.pi/agent/auth.json" },
      },
      readonly: true,
      env: {},
    });

    const expectedPath = path.join(homedir(), ".pi/agent/auth.json");
    expect(calls.authStorageMode).toBe("create");
    expect(calls.authStoragePath).toBe(expectedPath);
    expect(preflight?.metadata).toMatchObject({
      authSource: "shared",
      authPath: expectedPath,
    });
    expect(preflight?.checks.find((check) => check.name === "auth")?.detail).toContain(
      expectedPath,
    );
  });

  it("expands a bare ~ in the shared authPath to the home directory", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "openai-codex", id: "gpt-test" }]);

    await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        sdkOptions: { authSource: "shared", authPath: "~" },
      },
      readonly: true,
      env: {},
    });

    expect(calls.authStoragePath).toBe(homedir());
  });

  it("passes a non-tilde shared authPath through verbatim", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "openai-codex", id: "gpt-test" }]);

    await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi",
        sdk: "pi",
        readonly: true,
        sdkOptions: { authSource: "shared", authPath: "/tmp/custom/auth.json" },
      },
      readonly: true,
      env: {},
    });

    expect(calls.authStoragePath).toBe("/tmp/custom/auth.json");
  });

  it("uses shared CLI auth storage on the run path and reports it in output metadata", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "openai-codex", id: "gpt-test" }], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { authSource: "shared" },
        },
      }),
    );

    expect(output.structured).toEqual(validReview());
    expect(calls.authStorageMode).toBe("create");
    expect(output.metadata).toMatchObject({ authSource: "shared" });
  });

  it("rejects an unknown authSource", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { authSource: "wat" },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message: "Pi authSource must be one of: isolated, shared (got wat)",
    });
  });

  it("rejects authPath without shared auth source", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { authPath: "/tmp/auth.json" },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message: 'Pi authPath requires sdkOptions.authSource "shared"',
    });
  });

  it("fails clearly when the Pi SDK cannot load shared CLI auth", async () => {
    const adapter = createPiAdapter({
      async loadSdk() {
        return {
          createExtensionRuntime,
          ModelRuntime: {
            async create() {
              throw missingRequirement("Pi shared credentials unavailable");
            },
          },
          SessionManager: {
            inMemory(cwd?: string) {
              return { cwd };
            },
          },
          async createAgentSession() {
            throw new Error("unexpected session call");
          },
        };
      },
    });

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { authSource: "shared" },
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      exitCode: 3,
    });
  });

  it("fails clearly when the Pi SDK package is not installed", async () => {
    const adapter = createPiAdapter({
      async loadSdk() {
        throw missingRequirement("Failed to load @earendil-works/pi-coding-agent: missing");
      },
    });

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      exitCode: 3,
    });
  });

  it("isolates Pi model availability to the supplied env", async () => {
    const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "ambient-key";
    const adapter = createEnvSensitiveMockPiAdapter();

    try {
      await expect(
        adapter.preflight?.({
          cwd: process.cwd(),
          reviewer: {
            id: "pi",
            sdk: "pi",
            readonly: true,
          },
          readonly: true,
          env: {},
        }),
      ).rejects.toMatchObject({
        code: "missing_auth",
        exitCode: 3,
      });

      const preflight = await adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
        },
        readonly: true,
        env: {
          ANTHROPIC_API_KEY: "scoped-key",
        },
      });

      expect(preflight?.metadata?.availableModelCount).toBe(1);
    } finally {
      if (originalAnthropicKey === undefined) {
        Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
      } else {
        process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
      }
    }
  });

  it("maps Pi runtime context failures to reviewer errors", async () => {
    const adapter = createPiAdapter({
      async loadSdk() {
        return {
          createExtensionRuntime,
          ModelRuntime: {
            async create() {
              throw new Error("auth storage failed");
            },
          },
          SessionManager: {
            inMemory(cwd?: string) {
              return { cwd };
            },
          },
          async createAgentSession() {
            throw new Error("unexpected session call");
          },
        };
      },
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
      message: "Pi reviewer setup failed: auth storage failed",
    });
  });

  it("returns structured output captured by the terminating review_output tool", async () => {
    const review = validReview();
    const reviewModel = { provider: "test", id: "test-model" };
    const { adapter, calls } = createMockPiAdapter([reviewModel], {
      async prompt({ prompt, tool }) {
        expect(prompt).toBe("Return a minimal review result.");
        await tool.execute("tool-call-1", review);
      },
    });

    const output = await adapter.run(input());

    expect(output.structured).toEqual(review);
    expect(output.metadata).toMatchObject({
      captureMode: "tool-call",
      readonlyCapability: "tool-restricted",
      availableModelCount: 1,
      model: "test/test-model",
      resolvedModel: "test/test-model",
      modelResolutionSource: "adapter-selection",
      piImplicitModelSelection: true,
      piImplicitModelCandidateCount: 1,
      piImplicitModelSelectionScope: "all-authenticated-models",
    });
    expect(calls.createAgentSession).toHaveLength(1);
    expect(calls.createAgentSession[0]).toMatchObject({
      cwd: process.cwd(),
      model: reviewModel,
      scopedModels: [{ model: reviewModel }],
      tools: [...piSdkReviewTools],
      modelRuntime: calls.modelRegistry,
      settingsManager: calls.settingsManager,
    });
    expect(calls.createAgentSession[0]?.customTools.map((tool) => tool.name)).toEqual([
      piReviewOutputToolName,
    ]);
    expect(calls.createAgentSession[0]?.customTools[0]?.parameters).toBe(reviewResultJsonSchema);
    const resourceLoader = calls.createAgentSession[0]?.resourceLoader as
      | {
          getExtensions(): unknown;
          getSkills(): unknown;
          getPrompts(): unknown;
          getThemes(): unknown;
          getAgentsFiles(): unknown;
          getSystemPrompt(): unknown;
          getAppendSystemPrompt(): unknown;
          extendResources(): unknown;
          reload(): Promise<unknown>;
        }
      | undefined;
    expect(resourceLoader).toMatchObject({
      getExtensions: expect.any(Function),
      getSkills: expect.any(Function),
      getPrompts: expect.any(Function),
      getThemes: expect.any(Function),
      getAgentsFiles: expect.any(Function),
      getSystemPrompt: expect.any(Function),
      getAppendSystemPrompt: expect.any(Function),
      extendResources: expect.any(Function),
      reload: expect.any(Function),
    });
    expect(resourceLoader?.getExtensions()).toEqual({
      extensions: [],
      errors: [],
      runtime: expect.objectContaining({
        flagValues: expect.any(Map),
        pendingProviderRegistrations: [],
      }),
    });
    expect(resourceLoader?.getSkills()).toEqual({ skills: [], diagnostics: [] });
    expect(resourceLoader?.getPrompts()).toEqual({ prompts: [], diagnostics: [] });
    expect(resourceLoader?.getThemes()).toEqual({ themes: [], diagnostics: [] });
    expect(resourceLoader?.getAgentsFiles()).toEqual({ agentsFiles: [] });
    expect(resourceLoader?.getSystemPrompt()).toBeUndefined();
    expect(resourceLoader?.getAppendSystemPrompt()).toEqual([]);
    expect(resourceLoader?.extendResources()).toBeUndefined();
    await expect(resourceLoader?.reload()).resolves.toBeUndefined();
    expect(calls.disposed).toBe(1);
  });

  it("does not prompt after setup completes if the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("timed out"));
    let prompted = false;
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt() {
        prompted = true;
      },
    });

    await expect(adapter.run(input({ signal: controller.signal }))).rejects.toThrow("timed out");

    expect(prompted).toBe(false);
    expect(calls.aborted).toBe(1);
    expect(calls.disposed).toBe(1);
  });

  it("materializes scoped environment auth for Pi prompt execution", async () => {
    const adapter = createEnvSensitiveMockPiAdapter({
      async prompt({ tool, apiKey, model }) {
        expect(model).toMatchObject({ provider: "anthropic", id: "claude-test" });
        expect(apiKey("anthropic")).toBe("scoped-key");
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        env: {
          ANTHROPIC_API_KEY: "scoped-key",
        },
      }),
    );

    expect(output.structured).toEqual(validReview());
  });

  it("uses a requested Pi model when it is available", async () => {
    const requestedModel = { provider: "anthropic", id: "claude-test" };
    const fallbackModel = { provider: "openai", id: "gpt-test" };
    const { adapter, calls } = createMockPiAdapter([fallbackModel, requestedModel], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          model: "anthropic/claude-test",
        },
      }),
    );

    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({
      model: "anthropic/claude-test",
      requestedModel: "anthropic/claude-test",
      resolvedModel: "anthropic/claude-test",
      modelResolutionSource: "requested",
      piImplicitModelSelection: false,
    });
    expect(output.metadata).not.toHaveProperty("piImplicitModelCandidateCount");
    expect(calls.createAgentSession[0]).toMatchObject({
      model: requestedModel,
      scopedModels: [{ model: fallbackModel }, { model: requestedModel }],
    });
  });

  it("materializes configured provider auth before Pi model discovery", async () => {
    const openrouterModel = {
      provider: "openrouter",
      id: "anthropic/claude-test",
    };
    const fallbackModel = { provider: "anthropic", id: "claude-test" };
    const { adapter, calls } = createMockPiAdapter((authStorage) =>
      authStorage.getRuntimeApiKey("openrouter") === "openrouter-key"
        ? [fallbackModel, openrouterModel]
        : [fallbackModel],
    );

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "pi-openrouter-high",
        sdk: "pi",
        profile: "openrouter-high",
        provider: "openrouter",
        model: "anthropic/claude-test",
        providerOptions: {
          apiKeyEnv: "OPENROUTER_API_KEY",
          baseUrlEnv: "OPENROUTER_BASE_URL",
        },
        sdkOptions: {
          providerProfile: "openrouter",
        },
        readonly: true,
      },
      readonly: true,
      env: {
        OPENROUTER_API_KEY: "openrouter-key",
        OPENROUTER_BASE_URL: "https://openrouter.example/v1",
      },
    });

    expect(calls.authStorage.getRuntimeApiKey("openrouter")).toBe("openrouter-key");
    expect(calls.registerProvider).toEqual([
      {
        providerName: "openrouter",
        config: {
          apiKey: "openrouter-key",
          baseUrl: "https://openrouter.example/v1",
        },
      },
    ]);
    expect(preflight?.metadata).toMatchObject({
      model: "openrouter/anthropic/claude-test",
      provider: "openrouter",
      providerProfile: "openrouter",
      apiKeyEnv: "OPENROUTER_API_KEY",
      baseUrlEnv: "OPENROUTER_BASE_URL",
    });
  });

  it("runs Pi profiles against the requested provider when multiple providers are available", async () => {
    const openrouterModel = {
      provider: "openrouter",
      id: "anthropic/claude-test",
    };
    const fallbackModel = { provider: "anthropic", id: "claude-test" };
    const { adapter, calls } = createMockPiAdapter([fallbackModel, openrouterModel], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        reviewer: {
          id: "pi-openrouter-high",
          sdk: "pi",
          profile: "openrouter-high",
          provider: "openrouter",
          model: "anthropic/claude-test",
          readonly: true,
        },
      }),
    );

    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({
      provider: "openrouter",
    });
    expect(calls.createAgentSession[0]).toMatchObject({
      model: openrouterModel,
      scopedModels: [{ model: openrouterModel }],
    });
  });

  it("rejects incoherent Pi provider profile options", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "openrouter", id: "test-model" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi-openrouter-high",
          sdk: "pi",
          profile: "openrouter-high",
          provider: "openrouter",
          sdkOptions: { providerProfile: "anthropic" },
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message: "Pi providerProfile must match reviewer.provider for pi-openrouter-high: anthropic",
    });

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi-openrouter-high",
          sdk: "pi",
          profile: "openrouter-high",
          providerOptions: { apiKeyEnv: "OPENROUTER_API_KEY" },
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "invalid_config",
      exitCode: 2,
      message: "Pi provider options require reviewer.provider",
    });
  });

  it("reports missing configured provider auth env clearly", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "anthropic", id: "claude-test" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi-openrouter-high",
          sdk: "pi",
          profile: "openrouter-high",
          provider: "openrouter",
          providerOptions: {
            apiKeyEnv: "OPENROUTER_API_KEY",
          },
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
      message: "Missing OPENROUTER_API_KEY for Pi provider openrouter",
    });
  });

  it("reports provider-scoped unavailable models as missing auth", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "anthropic", id: "claude-test" }]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "pi-openrouter-high",
          sdk: "pi",
          profile: "openrouter-high",
          provider: "openrouter",
          readonly: true,
        },
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
      message: "No authenticated Pi models are available for provider: openrouter",
    });
  });

  it("passes clamped Pi thinking levels for requested effort", async () => {
    const reasoningModel = {
      provider: "test",
      id: "reasoning-model",
      reasoning: true,
      thinkingLevelMap: { minimal: null, xhigh: "max" },
    };
    const { adapter, calls } = createMockPiAdapter([reasoningModel], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          effort: "minimal",
        },
      }),
    );

    expect(calls.createAgentSession[0]).toMatchObject({
      model: reasoningModel,
      thinkingLevel: "low",
      scopedModels: [{ model: reasoningModel, thinkingLevel: "low" }],
    });
    expect(output.metadata).toMatchObject({
      requestedEffort: "minimal",
      resolvedEffort: "low",
      effortResolutionSource: "adapter-selection",
      effectiveEffort: "low",
      effort: "low",
      supportedEfforts: ["off", "low", "medium", "high", "xhigh"],
    });
  });

  it("passes max effort to models that support it", async () => {
    const { adapter, calls } = createMockPiAdapter(
      [
        {
          provider: "test",
          id: "reasoning-model",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        },
      ],
      {
        async prompt({ tool }) {
          await tool.execute("tool-call-1", validReview());
        },
      },
    );

    const output = await adapter.run(
      input({ reviewer: { id: "pi", sdk: "pi", readonly: true, effort: "max" } }),
    );

    expect(calls.createAgentSession[0]).toMatchObject({ thinkingLevel: "max" });
    expect(output.metadata).toMatchObject({
      requestedEffort: "max",
      resolvedEffort: "max",
      supportedEfforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    });
  });

  it("returns token usage and cost from the Pi session", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    expect((await adapter.run(input())).usage).toEqual(mockPiSessionStats);
  });

  it("disposes the model runtime on every path so rotated OAuth tokens are saved", async () => {
    const reviewer = { id: "pi", sdk: "pi", readonly: true } as const;
    let saved = false;
    const succeeding = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
      async disposeRuntime() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        saved = true;
      },
    });
    await succeeding.adapter.run(input());
    expect(saved).toBe(true);
    await succeeding.adapter.preflight?.({ cwd: "/repo", reviewer, readonly: true, env: {} });
    await succeeding.adapter.listModels?.({ reviewer, env: {} });
    expect(succeeding.calls.runtimeDisposed).toBe(3);

    const failing = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt() {
        throw new Error("provider failed");
      },
      async disposeRuntime() {
        throw new Error("credential write failed");
      },
    });
    await expect(failing.adapter.run(input())).rejects.toThrow("provider failed");
    await expect(
      failing.adapter.run(input({ reviewer: { ...reviewer, model: "missing" } })),
    ).rejects.toMatchObject({ code: "invalid_model" });
    expect(failing.calls.runtimeDisposed).toBe(2);

    const broken = createMockPiAdapter(() => {
      throw new Error("catalog failed");
    });
    await expect(broken.adapter.run(input())).rejects.toThrow("catalog failed");
    expect(broken.calls.runtimeDisposed).toBe(1);
  });

  it("keeps reviewers configured with Pi's old Azure provider name working", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "azure", id: "gpt-test" }]);
    const legacy = "azure-openai-responses";
    const env = { AZURE_KEY: "key", AZURE_URL: "https://azure.test" };

    for (const reviewer of [
      {
        provider: legacy,
        model: "gpt-test",
        providerOptions: { apiKeyEnv: "AZURE_KEY", baseUrlEnv: "AZURE_URL" },
        sdkOptions: { providerProfile: legacy },
      },
      { model: `${legacy}/gpt-test` },
    ]) {
      const preflight = await adapter.preflight?.({
        cwd: "/repo",
        reviewer: { id: "pi", sdk: "pi", readonly: true, ...reviewer },
        readonly: true,
        env,
      });
      expect(preflight?.metadata).toMatchObject({ resolvedModel: "azure/gpt-test" });
    }
    expect(calls.registerProvider).toEqual([
      { providerName: "azure", config: { baseUrl: env.AZURE_URL, apiKey: env.AZURE_KEY } },
    ]);
  });

  it("maps max effort to xhigh when the model does not support max", async () => {
    const reasoningModel = {
      provider: "test",
      id: "reasoning-model",
      reasoning: true,
      thinkingLevelMap: { xhigh: "max" },
    };
    const { adapter, calls } = createMockPiAdapter([reasoningModel], {
      async prompt({ tool }) {
        await tool.execute("tool-call-1", validReview());
      },
    });

    const output = await adapter.run(
      input({
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          effort: "max",
        },
      }),
    );

    expect(calls.createAgentSession[0]).toMatchObject({
      model: reasoningModel,
      thinkingLevel: "xhigh",
    });
    expect(output.metadata).toMatchObject({
      requestedEffort: "max",
      resolvedEffort: "xhigh",
      effortResolutionSource: "adapter-selection",
      effectiveEffort: "xhigh",
      effort: "xhigh",
    });
  });

  it("rejects unavailable requested Pi models", async () => {
    const { adapter } = createMockPiAdapter([{ provider: "openai", id: "gpt-test" }]);

    await expect(
      adapter.run(
        input({
          reviewer: {
            id: "pi",
            sdk: "pi",
            readonly: true,
            model: "anthropic/claude-test",
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "invalid_model",
      exitCode: 2,
      message: "Requested Pi model is not available: anthropic/claude-test",
    });
  });

  it("reports invalid review_output arguments even when Pi converts tool errors", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt({ tool }) {
        await expect(
          tool.execute("tool-call-1", { findings: "not-an-array" }),
        ).rejects.toMatchObject({
          code: "reviewer_failed",
        });
      },
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
      message: "Pi reviewer called review_output with invalid arguments",
    });
    expect(calls.disposed).toBe(1);
  });

  it("fails execution clearly when Pi does not call review_output", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt() {},
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
    });
    expect(calls.disposed).toBe(1);
  });

  it("maps prompt failures to reviewer errors and disposes the Pi session", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt() {
        throw new Error("prompt failed");
      },
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      exitCode: 3,
      message: "Pi reviewer failed: prompt failed",
    });
    expect(calls.disposed).toBe(1);
  });

  it.skipIf(isIntegrationDisabled("pi"))(
    "runs a live Pi structured review smoke test",
    async () => {
      const fixture = createLiveFixture("diffwarden-live-pi-sdk-");
      const smokeModel = process.env.PI_SMOKE_MODEL ?? defaultPiSmokeModel;
      const reviewer = {
        id: "pi",
        sdk: "pi" as const,
        readonly: true,
        model: smokeModel,
      };
      try {
        const preflight = await piAdapter.preflight?.({
          cwd: fixture.repo,
          reviewer,
          readonly: true,
          env: process.env,
        });
        const output = await piAdapter.run(
          await createLiveAdapterInput(fixture, reviewer, process.env),
        );

        expect(preflight?.metadata?.readonlyCapability).toBe("tool-restricted");
        expect(preflight?.metadata?.preferredCaptureMode).toBe("tool-call");
        expect(output.metadata?.captureMode).toBe("tool-call");
        expect(output.metadata?.readonlyCapability).toBe("tool-restricted");
        expectLiveAdapterOutput(output);
        expectFixtureReadOnly(fixture.repo);
      } finally {
        fixture.cleanup();
      }
    },
    120_000,
  );
});

describe("piAdapter listModels", () => {
  async function withSharedAuthDir<T>(run: (agentDir: string) => Promise<T>): Promise<T> {
    const agentDir = mkdtempSync(path.join(tmpdir(), "diffwarden-pi-agent-"));
    writeFileSync(path.join(agentDir, "auth.json"), "{}\n");
    try {
      return await run(agentDir);
    } finally {
      rmSync(agentDir, { force: true, recursive: true });
    }
  }

  it("lists with the CLI's shared auth when auth.json exists and maps levels verbatim", async () => {
    await withSharedAuthDir(async (agentDir) => {
      const { adapter, calls } = createMockPiAdapter(
        [
          {
            provider: "anthropic",
            id: "claude-opus-4-8",
            reasoning: true,
            thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" },
          },
          { provider: "openai", id: "gpt-5.2", reasoning: false },
        ],
        { agentDir },
      );

      const models = await adapter.listModels?.({
        reviewer: { id: "pi", sdk: "pi", readonly: true },
        env: {},
      });

      expect(models).toEqual([
        {
          value: "anthropic/claude-opus-4-8",
          supportedEffortLevels: ["off", "low", "medium", "high", "xhigh", "max"],
        },
        // Non-reasoning models narrow to off-only, exactly like the review-path resolution.
        { value: "openai/gpt-5.2", supportedEffortLevels: ["off"] },
      ]);
      // Shared CLI auth (AuthStorage.create), not the SDK-default isolated in-memory
      // storage, which would list an empty catalog for every pi-CLI-authenticated user.
      expect(calls.authStorageMode).toBe("create");
    });
  });

  it("stays isolated when no shared auth.json exists, so listing never creates one", async () => {
    // agentDir exposed but WITHOUT auth.json inside.
    const agentDir = mkdtempSync(path.join(tmpdir(), "diffwarden-pi-agent-"));
    try {
      const { adapter, calls } = createMockPiAdapter(
        [{ provider: "openai", id: "gpt-5.2", reasoning: false }],
        { agentDir },
      );
      // Env-API-key models still list through the isolated path.
      const models = await adapter.listModels?.({
        reviewer: { id: "pi", sdk: "pi", readonly: true },
        env: {},
      });
      expect(models).toHaveLength(1);
      expect(calls.authStorageMode).toBe("inMemory");
    } finally {
      rmSync(agentDir, { force: true, recursive: true });
    }
  });

  it("scopes to the reviewer's provider with bare ids, so values never double-qualify", async () => {
    await withSharedAuthDir(async (agentDir) => {
      const { adapter } = createMockPiAdapter(
        [
          { provider: "anthropic", id: "claude-opus-4-8", reasoning: true },
          { provider: "openai", id: "gpt-5.2", reasoning: false },
        ],
        { agentDir },
      );

      const models = await adapter.listModels?.({
        reviewer: { id: "pi", sdk: "pi", readonly: true, provider: "anthropic" },
        env: {},
      });

      // Bare id: the provider rides in the reviewer's own `provider` field, and the CLI path
      // would otherwise emit `--model anthropic/anthropic/claude-opus-4-8`.
      expect(models?.map((model) => model.value)).toEqual(["claude-opus-4-8"]);

      // A provider with no models gets the provider-scoped message, not the signed-out one.
      await expect(
        adapter.listModels?.({
          reviewer: { id: "pi", sdk: "pi", readonly: true, provider: "missing" },
          env: {},
        }),
      ).rejects.toThrow("No authenticated Pi models are available for provider: missing");
    });
  });

  it("treats an empty catalog as the signed-out state with one actionable sentence", async () => {
    const { adapter } = createMockPiAdapter([]);
    await expect(
      adapter.listModels?.({
        reviewer: { id: "pi", sdk: "pi", readonly: true },
        env: {},
      }),
    ).rejects.toThrow("pi is not authenticated — launch pi and run /login");
  });

  it("respects an explicit authSource instead of probing shared auth", async () => {
    await withSharedAuthDir(async (agentDir) => {
      const { adapter, calls } = createMockPiAdapter(
        [{ provider: "anthropic", id: "claude-opus-4-8", reasoning: true }],
        { agentDir },
      );
      await adapter.listModels?.({
        reviewer: {
          id: "pi",
          sdk: "pi",
          readonly: true,
          sdkOptions: { authSource: "isolated" },
        },
        env: {},
      });
      expect(calls.authStorageMode).toBe("inMemory");
    });
  });
});

describe("piAdapter SDK debug output", () => {
  const SENTINEL = "LEAK_ME";

  /** Scripted AgentSession subscribe events shared by every debug-output test. */
  function scriptedPiSessionEvents(): unknown[] {
    return [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_start", message: { role: "user", content: "review this diff" } },
      { type: "message_end", message: { role: "user", content: "review this diff" } },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: `${SENTINEL} partial` }] },
        assistantMessageEvent: { type: "text_delta", delta: `${SENTINEL} partial` },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: `${SENTINEL} reasoning` },
            { type: "text", text: "checking the diff" },
            { type: "toolCall", id: "t1", name: "read", arguments: { path: SENTINEL } },
          ],
        },
      },
      {
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "read",
        args: { path: SENTINEL },
      },
      {
        type: "tool_execution_update",
        toolCallId: "t1",
        toolName: "read",
        args: {},
        partialResult: SENTINEL,
      },
      {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "read",
        result: { content: [{ type: "text", text: SENTINEL }] },
        isError: false,
      },
      {
        type: "message_end",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "read",
          content: [{ type: "text", text: SENTINEL }],
          isError: false,
        },
      },
      {
        type: "turn_end",
        message: { role: "assistant", content: [{ type: "thinking", thinking: SENTINEL }] },
        toolResults: [{ role: "toolResult", content: [{ type: "text", text: SENTINEL }] }],
      },
      { type: "queue_update", steering: [], followUp: [] },
      {
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "thinking", thinking: SENTINEL }] }],
      },
    ];
  }

  function createDebugMockPiAdapter(options: { sessionWithoutSubscribe?: boolean } = {}) {
    return createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      ...options,
      async prompt({ tool, emit }) {
        for (const event of scriptedPiSessionEvents()) {
          emit(event);
        }
        await tool.execute("tool-call-1", validReview());
      },
    });
  }

  it("streams pi SDK event summaries into the debug callback", async () => {
    const { adapter } = createDebugMockPiAdapter();
    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];

    const output = await adapter.run({
      ...input(),
      debugOutput: { onChunk: (stream, text) => chunks.push({ stream, text }) },
    });

    // Exact line sequence: assistant prose renders once at message_end (the
    // assistant message_start shell and every message_update delta drop),
    // thinking parts never render, the echoed prompt reduces to size markers,
    // tool payloads reduce to markers, and agent_end/turn_end render as bare
    // markers with their embedded thinking-bearing messages dropped.
    expect(chunks).toEqual([
      { stream: "stdout", text: "[agent_start]\n" },
      { stream: "stdout", text: "[turn_start]\n" },
      { stream: "stdout", text: "[user message 16 chars]\n" },
      { stream: "stdout", text: "[user message 16 chars]\n" },
      { stream: "stdout", text: "checking the diff\n" },
      { stream: "stdout", text: "[tool_use read]\n" },
      { stream: "stdout", text: "[tool_result]\n" },
      { stream: "stdout", text: "[tool_result]\n" },
      { stream: "stdout", text: "[turn_end]\n" },
      { stream: "stdout", text: "[queue_update]\n" },
      { stream: "stdout", text: "[agent_end]\n" },
    ]);
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });

  it("produces an identical artifact with and without debug capture (non-authoritative debug invariant)", async () => {
    const { adapter } = createDebugMockPiAdapter();

    const baseline = await adapter.run(input());
    const debugged = await adapter.run({
      ...input(),
      debugOutput: { onChunk: () => {} },
    });

    expect(baseline.metadata).not.toHaveProperty("debugOutputMode");
    expect(debugged.metadata).toMatchObject({ debugOutputMode: "event-summary" });
    // Debug output is non-authoritative: removing its metadata key leaves the
    // artifacts deep-equal (debug_output itself is assembled by the runner
    // from the recorder, never by the adapter).
    expect(debugged).not.toHaveProperty("debug_output");
    const { debugOutputMode: _mode, ...debuggedMetadata } = debugged.metadata ?? {};
    expect({ ...debugged, metadata: debuggedMetadata }).toEqual(baseline);
  });

  it("keeps the artifact byte-identical without the debug opt-in", async () => {
    const { adapter } = createDebugMockPiAdapter();

    const output = await adapter.run(input());

    // Full-artifact fixture: the flag-off run carries no debug traces at all.
    expect(output).toEqual({
      structured: validReview(),
      usage: mockPiSessionStats,
      metadata: {
        captureMode: "tool-call",
        readonlyCapability: "tool-restricted",
        transport: "sdk",
        availableModelCount: 1,
        model: "test/test-model",
        resolvedModel: "test/test-model",
        modelResolutionSource: "adapter-selection",
        authSource: "isolated",
        piImplicitModelSelection: true,
        piImplicitModelCandidateCount: 1,
        piImplicitModelSelectionScope: "all-authenticated-models",
        piSettingsSource: "in-memory",
        piSettingsDiskInheritance: false,
        piTimeoutPolicy: "diffwarden-configured-reviewer-timeout",
        piTransport: "auto",
        piTransportSource: "settings",
        piSteeringMode: "one-at-a-time",
        piSteeringModeSource: "settings",
        piFollowUpMode: "one-at-a-time",
        piFollowUpModeSource: "settings",
        piThinkingBudgets: null,
        piThinkingBudgetsSource: "unset",
        piRetryEnabled: true,
        piRetryMaxRetries: 3,
        piRetryBaseDelayMs: 2000,
        piProviderTimeoutMs: null,
        piProviderTimeoutSource: "sdk-default",
        piProviderMaxRetries: null,
        piProviderMaxRetriesSource: "sdk-default",
        piProviderMaxRetryDelayMs: 60_000,
        piCompactionEnabled: true,
        piCompactionReserveTokens: 16_384,
        piCompactionKeepRecentTokens: 20_000,
        piHttpIdleTimeoutMs: 300_000,
        piHttpIdleTimeoutSource: "sdk-default",
      },
    });
  });

  it("subscribes only when a debug sink exists and unsubscribes on success", async () => {
    const { adapter, calls } = createDebugMockPiAdapter();

    await adapter.run(input());
    expect(calls.subscribes).toBe(0);

    await adapter.run({ ...input(), debugOutput: { onChunk: () => {} } });
    expect(calls.subscribes).toBe(1);
    expect(calls.unsubscribes).toBe(1);
  });

  it("unsubscribes and disposes when the prompt throws", async () => {
    const { adapter, calls } = createMockPiAdapter([{ provider: "test", id: "test-model" }], {
      async prompt() {
        throw new Error("prompt failed");
      },
    });

    await expect(
      adapter.run({ ...input(), debugOutput: { onChunk: () => {} } }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: "Pi reviewer failed: prompt failed",
    });

    expect(calls.subscribes).toBe(1);
    expect(calls.unsubscribes).toBe(1);
    expect(calls.disposed).toBe(1);
  });

  it("yields no debug output and no error when the session lacks subscribe", async () => {
    const { adapter, calls } = createDebugMockPiAdapter({ sessionWithoutSubscribe: true });
    const chunks: unknown[] = [];

    const output = await adapter.run({
      ...input(),
      debugOutput: { onChunk: (stream, text) => chunks.push([stream, text]) },
    });

    // A session without subscribe is a well-defined absence, not an error:
    // the review result is untouched and no event-summary mode is claimed.
    expect(chunks).toEqual([]);
    expect(calls.subscribes).toBe(0);
    expect(output.structured).toEqual(validReview());
    expect(output.metadata).not.toHaveProperty("debugOutputMode");
  });

  it("does not fail the run when the debug callback throws", async () => {
    const { adapter } = createDebugMockPiAdapter();

    const output = await adapter.run({
      ...input(),
      debugOutput: {
        onChunk: () => {
          throw new Error("recorder failed");
        },
      },
    });

    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });
});

type MockPiPromptHandler = (input: {
  prompt: string;
  model: unknown;
  tool: {
    execute(toolCallId: string, params: unknown): Promise<unknown>;
  };
  apiKey(provider: string): string | undefined;
  emit(event: unknown): void;
}) => Promise<void>;

type MockPiModel = {
  provider?: unknown;
  id?: unknown;
  reasoning?: unknown;
  thinkingLevelMap?: Partial<
    Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>
  >;
};

type MockPiModelRegistry = {
  getAvailable(): Promise<readonly MockPiModel[]>;
  getProviders(): [];
  registerNativeProvider(): void;
  setRuntimeApiKey(provider: string, apiKey: string): Promise<void>;
  getProviderAuthStatus?(provider: string): { source?: string; label?: string };
  registerProvider(providerName: string, config: { baseUrl?: string; apiKey?: string }): void;
  dispose(): Promise<void>;
};

type MockPiAuthStorage = {
  setRuntimeApiKey(provider: string, apiKey: string): void;
  getRuntimeApiKey(provider: string): string | undefined;
};

type MockPiSettings = {
  transport?: "auto" | "sse" | "websocket" | "websocket-cached";
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  thinkingBudgets?: {
    minimal?: number;
    low?: number;
    medium?: number;
    high?: number;
  };
  retry?: {
    enabled?: boolean;
    maxRetries?: number;
    baseDelayMs?: number;
  };
  providerRetry?: {
    timeoutMs?: number;
    maxRetries?: number;
    maxRetryDelayMs?: number;
  };
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
  };
  httpIdleTimeoutMs?: number;
  exposeHttpIdleTimeout?: boolean;
};

type MockPiSettingsManager = {
  getTransport(): string;
  getSteeringMode(): string;
  getFollowUpMode(): string;
  getThinkingBudgets(): Record<string, number> | undefined;
  getRetrySettings(): {
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
  };
  getProviderRetrySettings(): {
    timeoutMs?: number;
    maxRetries?: number;
    maxRetryDelayMs: number;
  };
  getCompactionSettings(): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  };
  getHttpIdleTimeoutMs?(): number;
};

const mockPiSessionStats = {
  tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, total: 126 },
  cost: 0.0125,
};

function createMockPiAdapter(
  availableModels: MockPiModel[] | ((authStorage: MockPiAuthStorage) => MockPiModel[]),
  options: {
    prompt?: MockPiPromptHandler;
    settings?: MockPiSettings;
    disposeRuntime?: () => Promise<void>;
    /** Simulate an older Pi SDK whose sessions expose no subscribe method. */
    sessionWithoutSubscribe?: boolean;
    /** Expose sdk.getAgentDir() pointing here (listModels probes it for auth.json). */
    agentDir?: string;
  } = {},
) {
  const settingsManager = createMockPiSettingsManager(options.settings);
  const calls: {
    createAgentSession: Array<{
      cwd: string;
      model: unknown;
      scopedModels: Array<{ model: unknown; thinkingLevel?: string }>;
      thinkingLevel?: string;
      tools: string[];
      customTools: Array<{
        name: string;
        parameters: unknown;
        execute(toolCallId: string, params: unknown): Promise<unknown>;
      }>;
      resourceLoader: unknown;
      sessionManager: unknown;
      settingsManager: unknown;
      modelRuntime: unknown;
    }>;
    aborted: number;
    disposed: number;
    runtimeDisposed: number;
    subscribes: number;
    unsubscribes: number;
    registerProvider: Array<{
      providerName: string;
      config: { baseUrl?: string; apiKey?: string };
    }>;
    authStorageMode?: "create" | "inMemory";
    authStoragePath?: string | undefined;
    authStorage: MockPiAuthStorage;
    modelRegistry: MockPiModelRegistry;
    settingsManagerMode?: "inMemory";
    settingsManagerSettings?: MockPiSettings;
    settingsManager: MockPiSettingsManager;
  } = {
    createAgentSession: [],
    aborted: 0,
    disposed: 0,
    runtimeDisposed: 0,
    subscribes: 0,
    unsubscribes: 0,
    registerProvider: [],
    authStorage: createMockPiAuthStorage(),
    settingsManager,
    modelRegistry: {
      getProviders() {
        return [];
      },
      registerNativeProvider() {},
      async setRuntimeApiKey(provider, key) {
        calls.authStorage.setRuntimeApiKey(provider, key);
      },
      async getAvailable() {
        return typeof availableModels === "function"
          ? availableModels(calls.authStorage)
          : availableModels;
      },
      registerProvider(providerName, config) {
        calls.registerProvider.push({ providerName, config });
      },
      async dispose() {
        calls.runtimeDisposed += 1;
        await options.disposeRuntime?.();
      },
    },
  };

  const agentDir = options.agentDir;
  const adapter = createPiAdapter({
    async loadSdk() {
      return {
        ...(agentDir !== undefined ? { getAgentDir: () => agentDir } : {}),
        createExtensionRuntime,
        ModelRuntime: {
          async create(options) {
            calls.authStorageMode = options.credentials === undefined ? "create" : "inMemory";
            calls.authStoragePath = options.authPath;
            return calls.modelRegistry;
          },
        },
        SessionManager: {
          inMemory(cwd?: string) {
            return { cwd };
          },
        },
        SettingsManager: {
          inMemory(settings?: MockPiSettings) {
            calls.settingsManagerMode = "inMemory";
            if (settings !== undefined) {
              calls.settingsManagerSettings = settings;
            }
            return calls.settingsManager;
          },
        },
        async createAgentSession(sessionOptions) {
          calls.createAgentSession.push(sessionOptions);
          const tool = sessionOptions.customTools[0];
          if (tool === undefined) {
            throw new Error("Missing review_output tool");
          }

          const listeners = new Set<(event: unknown) => void>();
          return {
            session: {
              async prompt(prompt: string) {
                await options.prompt?.({
                  prompt,
                  model: sessionOptions.model,
                  tool,
                  apiKey(provider) {
                    return calls.authStorage.getRuntimeApiKey(provider);
                  },
                  emit(event) {
                    for (const listener of listeners) {
                      listener(event);
                    }
                  },
                });
              },
              async abort() {
                calls.aborted += 1;
              },
              dispose() {
                calls.disposed += 1;
              },
              getSessionStats() {
                return mockPiSessionStats;
              },
              ...(options.sessionWithoutSubscribe === true
                ? {}
                : {
                    subscribe(listener: (event: unknown) => void) {
                      listeners.add(listener);
                      calls.subscribes += 1;
                      return () => {
                        listeners.delete(listener);
                        calls.unsubscribes += 1;
                      };
                    },
                  }),
            },
          };
        },
      };
    },
  });

  return { adapter, calls };
}

function createEnvSensitiveMockPiAdapter(options: { prompt?: MockPiPromptHandler } = {}) {
  return createPiAdapter({
    async loadSdk() {
      const authStorage = createMockPiAuthStorage();
      const settingsManager = createMockPiSettingsManager();
      let pending: Promise<void> = Promise.resolve();

      return {
        createExtensionRuntime,
        ModelRuntime: {
          async create() {
            let scopedKey: string | undefined;
            return {
              async getAvailable() {
                await pending;
                return scopedKey ? [{ provider: "anthropic", id: "claude-test" }] : [];
              },
              getProviders() {
                return [
                  {
                    id: "anthropic",
                    name: "Anthropic",
                    getModels() {
                      return [];
                    },
                    stream() {
                      throw new Error("unexpected stream");
                    },
                    streamSimple() {
                      throw new Error("unexpected stream");
                    },
                    auth: {
                      apiKey: {
                        name: "Anthropic key",
                        async resolve(input) {
                          const key = await input.ctx.env("ANTHROPIC_API_KEY");
                          return key ? { auth: { apiKey: key } } : undefined;
                        },
                      },
                    },
                  },
                ];
              },
              registerNativeProvider(provider) {
                // Availability follows the same scoped async auth callback as request auth.
                const resolve = provider.auth.apiKey?.resolve;
                if (resolve)
                  pending = resolve({
                    ctx: { env: async () => undefined, fileExists: async () => false },
                    signal: new AbortController().signal,
                  }).then((result) => {
                    scopedKey = result?.auth.apiKey;
                    if (scopedKey) authStorage.setRuntimeApiKey("anthropic", scopedKey);
                  });
              },
              async setRuntimeApiKey(provider, key) {
                authStorage.setRuntimeApiKey(provider, key);
              },
              registerProvider() {},
              async dispose() {},
            };
          },
        },
        SessionManager: {
          inMemory(cwd?: string) {
            return { cwd };
          },
        },
        SettingsManager: {
          inMemory() {
            return settingsManager;
          },
        },
        async createAgentSession(sessionOptions) {
          const tool = sessionOptions.customTools[0];
          if (tool === undefined) {
            throw new Error("Missing review_output tool");
          }

          return {
            session: {
              async prompt(prompt: string) {
                await options.prompt?.({
                  prompt,
                  model: sessionOptions.model,
                  tool,
                  apiKey(provider) {
                    return authStorage.getRuntimeApiKey(provider);
                  },
                  emit() {},
                });
              },
              async abort() {},
              dispose() {},
              getSessionStats() {
                return mockPiSessionStats;
              },
            },
          };
        },
      };
    },
  });
}

function createMockPiAuthStorage(): MockPiAuthStorage {
  const runtimeApiKeys = new Map<string, string>();
  return {
    setRuntimeApiKey(provider, apiKey) {
      runtimeApiKeys.set(provider, apiKey);
    },
    getRuntimeApiKey(provider) {
      return runtimeApiKeys.get(provider);
    },
  };
}

function createMockPiSettingsManager(settings: MockPiSettings = {}): MockPiSettingsManager {
  const transport = settings.transport ?? "auto";
  const steeringMode = settings.steeringMode ?? "one-at-a-time";
  const followUpMode = settings.followUpMode ?? "one-at-a-time";
  const thinkingBudgets = settings.thinkingBudgets;
  const retry = {
    enabled: settings.retry?.enabled ?? true,
    maxRetries: settings.retry?.maxRetries ?? 3,
    baseDelayMs: settings.retry?.baseDelayMs ?? 2000,
  };
  const providerRetry = {
    ...(settings.providerRetry?.timeoutMs !== undefined
      ? { timeoutMs: settings.providerRetry.timeoutMs }
      : {}),
    ...(settings.providerRetry?.maxRetries !== undefined
      ? { maxRetries: settings.providerRetry.maxRetries }
      : {}),
    maxRetryDelayMs: settings.providerRetry?.maxRetryDelayMs ?? 60_000,
  };
  const compaction = {
    enabled: settings.compaction?.enabled ?? true,
    reserveTokens: settings.compaction?.reserveTokens ?? 16_384,
    keepRecentTokens: settings.compaction?.keepRecentTokens ?? 20_000,
  };
  const manager: MockPiSettingsManager = {
    getTransport() {
      return transport;
    },
    getSteeringMode() {
      return steeringMode;
    },
    getFollowUpMode() {
      return followUpMode;
    },
    getThinkingBudgets() {
      return thinkingBudgets;
    },
    getRetrySettings() {
      return retry;
    },
    getProviderRetrySettings() {
      return providerRetry;
    },
    getCompactionSettings() {
      return compaction;
    },
  };

  if (settings.exposeHttpIdleTimeout !== false) {
    manager.getHttpIdleTimeoutMs = () => settings.httpIdleTimeoutMs ?? 300_000;
  }

  return manager;
}

function validReview() {
  return {
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "No findings.",
    overall_confidence_score: 0.9,
  };
}

function input(overrides: Partial<ReviewAdapterInput> = {}): ReviewAdapterInput {
  return {
    cwd: process.cwd(),
    reviewer: {
      id: "pi",
      sdk: "pi",
      readonly: true,
    },
    target: {
      kind: "uncommitted",
      repo_root: process.cwd(),
      diff_command: "git diff",
      changed_files: [],
    },
    diff: "",
    changedFiles: [],
    prompt: "Return a minimal review result.",
    readonly: true,
    env: {},
    ...overrides,
  };
}
