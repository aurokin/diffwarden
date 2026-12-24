import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeDisallowedTools,
  claudeMinimumVersion,
  claudeReviewTools,
  claudeSdkReviewPolicyCliFlags,
} from "../src/adapters/claude-tool-policy.js";
import {
  claudeAdapter,
  claudeDefaultFallbackModel,
  claudeModelFamily,
  createClaudeAdapter,
  resolveClaudeRuntime,
} from "../src/adapters/claude.js";
import type { ReviewAdapterInput } from "../src/adapters/types.js";
import { isIntegrationDisabled } from "./integration.js";
import {
  createLiveAdapterInput,
  createLiveFixture,
  expectFixtureReadOnly,
  expectLiveAdapterOutput,
} from "./live/helpers.js";

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { force: true, recursive: true });
    tempDir = undefined;
  }
});

describe("claudeAdapter", () => {
  it("fails preflight clearly when API key and Claude Code executable are missing", async () => {
    await expect(
      claudeAdapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          readonly: true,
        },
        readonly: true,
        env: { PATH: "" },
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });

  it("preflights API key auth without requiring a Claude Code executable", async () => {
    const preflight = await claudeAdapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        ANTHROPIC_API_KEY: "test-key",
        PATH: "",
      },
    });

    expect(preflight?.metadata?.authMode).toBe("api-key");
  });

  it("rejects a Claude Code executable that is not authenticated", async () => {
    const fakeBin = createFakeClaudeExecutable({ loggedIn: false });

    await expect(
      claudeAdapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          readonly: true,
        },
        readonly: true,
        env: {
          PATH: fakeBin,
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });

  it("preflights Claude Code auth without requiring an API key", async () => {
    const { adapter } = createMockClaudePreflightAdapter([{ value: "sonnet" }], {
      authMode: "claude-code",
      authPreference: "auto",
      executable: "claude",
      env: { PATH: "" },
    });

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        PATH: "",
      },
    });

    expect(preflight?.metadata?.authMode).toBe("claude-code");
    expect(preflight?.metadata?.executable).toBe("claude");
  });

  it("prefers Claude Code subscription auth over ANTHROPIC_API_KEY in auto mode", async () => {
    const fakeBin = createEnvSensitiveFakeClaudeExecutable();
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        ANTHROPIC_API_KEY: "test-key",
        ANTHROPIC_AUTH_TOKEN: "test-token",
        PATH: fakeBin,
      },
    });

    expect(preflight?.metadata).toMatchObject({
      authMode: "claude-code",
      authPreference: "auto",
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "max",
      executable: "claude",
    });
    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBe("claude");
    expect(calls[0]?.options?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(calls[0]?.options?.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });

  it("falls back to API key auth in auto mode when Claude Code lacks policy flags", async () => {
    const fakeBin = createEnvSensitiveFakeClaudeExecutable({ policyFlags: false });
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        ANTHROPIC_API_KEY: "test-key",
        PATH: fakeBin,
      },
    });

    expect(preflight?.metadata).toMatchObject({
      authMode: "api-key",
      authPreference: "auto",
    });
    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBeUndefined();
  });

  it("fails forced Claude Code auth when Claude Code lacks policy flags", async () => {
    const fakeBin = createEnvSensitiveFakeClaudeExecutable({ policyFlags: false });

    await expect(
      claudeAdapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          readonly: true,
          sdkOptions: { authMode: "claude-code" },
        },
        readonly: true,
        env: {
          PATH: fakeBin,
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--allowedTools"),
    });
  });

  it("can force Claude API key auth when Claude Code auth is available", async () => {
    const fakeBin = createEnvSensitiveFakeClaudeExecutable();
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude-api-key",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
        sdkOptions: { authMode: "api-key" },
      },
      readonly: true,
      env: {
        ANTHROPIC_API_KEY: "test-key",
        PATH: fakeBin,
      },
    });

    expect(preflight?.metadata).toMatchObject({
      authMode: "api-key",
      authPreference: "api-key",
    });
    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBeUndefined();
    expect(calls[0]?.options?.env).toMatchObject({ ANTHROPIC_API_KEY: "test-key" });
  });

  it("falls back to process env auth when adapter env is omitted", async () => {
    const fakeBin = createFakeClaudeExecutable({ loggedIn: false });
    const originalApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "process-test-key";
    try {
      const runtime = await resolveClaudeRuntime(
        {
          reviewer: {
            id: "claude",
            sdk: "claude",
            model: "sonnet",
            readonly: true,
          },
        },
        path.join(fakeBin, "claude"),
      );

      expect(runtime).toMatchObject({
        authMode: "api-key",
        authPreference: "auto",
      });
    } finally {
      if (originalApiKey === undefined) {
        Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
      } else {
        process.env.ANTHROPIC_API_KEY = originalApiKey;
      }
    }
  });

  it("authenticates the SDK transport with CLAUDE_CODE_OAUTH_TOKEN without an executable", async () => {
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        PATH: "",
        CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
      },
    });

    expect(preflight?.metadata).toMatchObject({
      authMode: "claude-code",
      authPreference: "auto",
      authMethod: "oauth_token",
    });
    expect(preflight?.metadata?.executable).toBeUndefined();
    expect(preflight?.checks.find((check) => check.name === "auth")).toMatchObject({
      status: "passed",
      detail: expect.stringContaining("not validated until the first request"),
    });
    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBeUndefined();
    expect(calls[0]?.options?.env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
    });
  });

  it("uses the normal executable path when a setup token and executable are both present", async () => {
    // Mirrors real CLI behavior (verified on 2.1.206): `claude auth status`
    // reports loggedIn true with authMethod oauth_token for any token value.
    const fakeBin = createEnvSensitiveFakeClaudeExecutable();
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        PATH: fakeBin,
        CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
      },
    });

    expect(preflight?.metadata).toMatchObject({
      authMode: "claude-code",
      authMethod: "oauth_token",
      executable: "claude",
    });
    // A repository's .claude/settings.json must not decide how the review signs in.
    expect(readFileSync(path.join(fakeBin, "claude.auth-cwd"), "utf8")).toContain(
      "diffwarden-claude-auth-",
    );
    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBe("claude");
    expect(calls[0]?.options?.env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
    });
  });

  it("prefers the setup token over ANTHROPIC_API_KEY in auto mode without an executable", async () => {
    const { adapter, calls } = createMockClaudePreflightAdapterWithRuntime([{ value: "sonnet" }]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: {
        PATH: "",
        CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
        ANTHROPIC_API_KEY: "test-key",
        ANTHROPIC_AUTH_TOKEN: "test-token",
      },
    });

    expect(preflight?.metadata?.authMode).toBe("claude-code");
    expect(calls[0]?.options?.env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
    });
    expect(calls[0]?.options?.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(calls[0]?.options?.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });

  it("lets forced api-key auth ignore the setup token", async () => {
    const runtime = await resolveClaudeRuntime({
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        readonly: true,
        sdkOptions: { authMode: "api-key" },
      },
      env: {
        PATH: "",
        CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
        ANTHROPIC_API_KEY: "test-key",
      },
    });

    expect(runtime).toMatchObject({ authMode: "api-key", authPreference: "api-key" });
  });

  it("does not use the setup token for the CLI transport without an executable", async () => {
    await expect(
      resolveClaudeRuntime(
        {
          reviewer: {
            id: "claude",
            sdk: "claude",
            model: "sonnet",
            readonly: true,
          },
          env: {
            PATH: "",
            CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
          },
        },
        "claude",
        "cli",
      ),
    ).rejects.toMatchObject({
      code: "missing_auth",
      message: expect.stringContaining("CLAUDE_CODE_OAUTH_TOKEN"),
    });
  });

  it("names every Claude auth path when none is available", async () => {
    await expect(
      claudeAdapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          readonly: true,
        },
        readonly: true,
        env: { PATH: "" },
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      message:
        "Missing Claude auth: set ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, or log in with Claude Code",
    });
  });

  it("preflights Claude model availability through the SDK model catalog", async () => {
    const { adapter, calls, closeCalls } = createMockClaudePreflightAdapter([
      {
        value: "sonnet",
        displayName: "Sonnet",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
    ]);
    const abortController = new AbortController();

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "sonnet",
        effort: "xhigh",
        effortSource: "config",
        readonly: true,
      },
      readonly: true,
      signal: abortController.signal,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({
      cwd: process.cwd(),
      tools: [...claudeReviewTools],
      allowedTools: [...claudeReviewTools],
      disallowedTools: [...claudeDisallowedTools],
      permissionMode: "dontAsk",
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
    });
    expect(calls[0]?.options).not.toHaveProperty("maxTurns");
    expect(calls[0]?.options).not.toHaveProperty("systemPrompt");
    expect(preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "passed",
      detail: "Claude model is available: sonnet.",
    });
    expect(preflight?.metadata).toMatchObject({
      model: "sonnet",
      requestedModel: "sonnet",
      resolvedModel: "sonnet",
      modelResolutionSource: "requested",
      modelDisplayName: "Sonnet",
      effort: "max",
      requestedEffort: "xhigh",
      resolvedEffort: "max",
      effortResolutionSource: "adapter-selection",
      supportedEffortLevels: ["low", "medium", "high", "max"],
    });
    expect(calls[0]?.options?.abortController).toBeInstanceOf(AbortController);
    expect(closeCalls()).toBe(1);
  });

  it("keeps xhigh unclamped when the model catalog lists it", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "default",
        displayName: "Default",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "default",
        effort: "xhigh",
        effortSource: "config",
        readonly: true,
      },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(preflight?.metadata).toMatchObject({
      effort: "xhigh",
      requestedEffort: "xhigh",
      resolvedEffort: "xhigh",
      effortResolutionSource: "config",
    });
  });

  it("clamps max to xhigh when the model catalog lists only xhigh", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "legacy",
        displayName: "Legacy",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh"],
      },
    ]);

    const preflight = await adapter.preflight?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "legacy",
        effort: "max",
        effortSource: "config",
        readonly: true,
      },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(preflight?.metadata).toMatchObject({
      effort: "xhigh",
      requestedEffort: "max",
      resolvedEffort: "xhigh",
      effortResolutionSource: "adapter-selection",
    });
  });

  it("rejects top-tier effort when the model catalog supports neither xhigh nor max", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "basic",
        displayName: "Basic",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
    ]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "basic",
          effort: "max",
          effortSource: "config",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toMatchObject({
      code: "invalid_effort",
      exitCode: 2,
    });
  });

  it("rejects unavailable Claude models during preflight", async () => {
    const { adapter, closeCalls } = createMockClaudePreflightAdapter([
      {
        value: "sonnet",
      },
    ]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "opus",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toMatchObject({
      code: "invalid_model",
      exitCode: 2,
    });
    expect(closeCalls()).toBe(1);
  });

  it("rejects Claude efforts that the selected model does not support", async () => {
    const { adapter, closeCalls } = createMockClaudePreflightAdapter([
      {
        value: "sonnet",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high"],
      },
    ]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          effort: "xhigh",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toMatchObject({
      code: "invalid_effort",
      exitCode: 2,
    });
    expect(closeCalls()).toBe(1);
  });

  it("rejects Claude efforts when the selected model omits effort capability metadata", async () => {
    const { adapter, closeCalls } = createMockClaudePreflightAdapter([
      {
        value: "haiku",
      },
    ]);

    await expect(
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "haiku",
          effort: "high",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toMatchObject({
      code: "invalid_effort",
      exitCode: 2,
    });
    expect(closeCalls()).toBe(1);
  });

  it("drops a diffwarden-default effort when the model does not support effort", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "haiku",
        supportsEffort: false,
      },
    ]);

    const prepared = await adapter.prepare?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "haiku",
        effort: "high",
        effortSource: "diffwarden-default",
        readonly: true,
      },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(prepared?.preflight?.checks.find((check) => check.name === "model")).toMatchObject({
      status: "passed",
    });
    expect(prepared?.preflight?.metadata).toMatchObject({
      requestedEffort: "high",
      effortResolutionSource: "adapter-selection",
      effortDropped: "model-unsupported",
    });
    expect(prepared?.preflight?.metadata).not.toHaveProperty("effort");
    expect(prepared?.preflight?.metadata).not.toHaveProperty("resolvedEffort");
    expect(prepared?.runContext).toMatchObject({ kind: "claude", effortDropped: true });
  });

  it("still rejects user-requested efforts the model does not support", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "haiku",
        supportsEffort: false,
      },
    ]);

    await expect(
      adapter.prepare?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "haiku",
          effort: "high",
          effortSource: "config",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toMatchObject({
      code: "invalid_effort",
      exitCode: 2,
    });
  });

  it.each([
    ["2.1.256", false],
    ["2.0.999", false],
    ["2.1.257", true],
    ["2.2.0", true],
    ["unknown", false],
  ])("checks that Claude Code %s can confine reads", async (version, supported) => {
    const env = { PATH: createEnvSensitiveFakeClaudeExecutable({ version }) };
    const runtime = resolveClaudeRuntime({
      env,
      reviewer: { id: "claude", sdk: "claude", readonly: true },
    });

    if (supported) {
      await expect(runtime).resolves.toMatchObject({ authMode: "claude-code" });
    } else {
      await expect(runtime).rejects.toMatchObject({
        code: "missing_requirement",
        message: expect.stringContaining("too old to confine a review"),
      });
    }
  });

  it("isolates the run from memory, outside files, and mentions in the diff", async () => {
    const result = { type: "result", subtype: "success", structured_output: validReview() };
    const { adapter, calls } = createMockClaudeAdapter([result, result] as MockClaudeResult[]);
    const env = { ANTHROPIC_API_KEY: "test-key" };
    const base = input({ env });

    await adapter.run({
      ...base,
      cwd: "/repo/src",
      target: { ...base.target, repo_root: "/repo" },
    });
    await adapter.runStructured?.({
      cwd: "/repo",
      reviewer: base.reviewer,
      prompt: "repair this",
      schema: { type: "object" },
      env,
    });

    for (const call of calls) {
      expect(call.options).toMatchObject({
        verbatimPrompts: true,
        settings: { permissions: { blockReadsOutsideWorkingDirectories: true } },
        settingsDelivery: "argv",
        mcpServersDelivery: "argv",
        env: { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
      });
    }
    expect(calls[0]?.options).toMatchObject({ additionalDirectories: ["/repo"] });
  });

  it("stops the SDK run when Claude Code offers a tool outside the policy", async () => {
    const { adapter } = createMockClaudeStreamAdapter([
      { type: "system", subtype: "init", tools: ["Read", "Bash"] },
      { type: "result", subtype: "success", structured_output: validReview() },
    ] as MockClaudeStreamMessage[]);

    await expect(
      adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } })),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Bash"),
    });
  });

  it("fails on an API error delivered as a successful result", async () => {
    const { adapter } = createMockClaudeAdapter([
      { type: "result", subtype: "success", is_error: true, result: "API Error: 529 Overloaded" },
    ] as unknown as MockClaudeResult[]);

    await expect(adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }))).rejects.toThrow(
      "Claude reviewer failed: API Error: 529 Overloaded",
    );
  });

  it("records the model a safety refusal switched to", async () => {
    const { adapter } = createMockClaudeStreamAdapter([
      { type: "assistant", message: { model: "claude-opus-5-6", content: [] } },
      {
        type: "system",
        subtype: "model_refusal_fallback",
        direction: "retry",
        original_model: "claude-opus-5-6",
        fallback_model: "claude-sonnet-5-6",
      },
      { type: "assistant", message: { model: "claude-sonnet-5-6", content: [] } },
      { type: "result", subtype: "success", structured_output: validReview() },
    ] as MockClaudeStreamMessage[]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
      }),
    );

    expect(output.metadata).toMatchObject({
      requestedModel: "opus",
      resolvedModel: "claude-sonnet-5-6",
      modelResolutionSource: "provider-result",
      modelSwitchReason: "safety-refusal",
      fallbackModelUsed: "true",
    });
  });

  it("sends and reports the lowest effort when a model cannot stop thinking", async () => {
    const models = [
      {
        value: "opus",
        resolvedModel: "claude-opus-5-6",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
        supportsThinkingOff: false,
      },
      {
        value: "claude-opus-5",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
        supportsThinkingOff: true,
      },
    ];
    const env = { ANTHROPIC_API_KEY: "test-key" };
    const runOff = async (model: string) => {
      const reviewer = {
        id: "claude",
        sdk: "claude" as const,
        model,
        effort: "off",
        readonly: true,
      };
      const prepared = await createMockClaudePreflightAdapter(models).adapter.prepare?.({
        cwd: process.cwd(),
        reviewer,
        readonly: true,
        env,
      });
      const { adapter, calls } = createMockClaudeAdapter([
        { type: "result", subtype: "success", structured_output: validReview() },
      ] as MockClaudeResult[]);
      const output = await adapter.run(input({ env, reviewer, runContext: prepared?.runContext }));
      return { options: calls[0]?.options, metadata: output.metadata };
    };

    const always = await runOff("opus");
    expect(always.options).toMatchObject({ effort: "low" });
    expect(always.options).not.toHaveProperty("thinking");
    expect(always.metadata).toMatchObject({
      effort: "low",
      requestedEffort: "off",
      resolvedEffort: "low",
      thinkingOff: "model-unsupported",
    });

    const optional = await runOff("claude-opus-5");
    expect(optional.options).toMatchObject({ thinking: { type: "disabled" } });
    expect(optional.options).not.toHaveProperty("effort");
    expect(optional.metadata).toMatchObject({ effort: "off", resolvedEffort: "off" });
    expect(optional.metadata).not.toHaveProperty("thinkingOff");
  });

  it("accepts pinned ids through resolvedModel, and unlisted claude-* ids with a warning", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      {
        value: "sonnet",
        resolvedModel: "claude-sonnet-5-6",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
      },
    ]);
    const preflight = (model: string, fallbackModel?: string) =>
      adapter.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model,
          effort: "high",
          readonly: true,
          ...(fallbackModel !== undefined ? { fallbackModel } : {}),
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      });
    const modelCheck = async (...args: Parameters<typeof preflight>) =>
      (await preflight(...args))?.checks.find((check) => check.name === "model");

    expect(await modelCheck("claude-sonnet-5-6")).toMatchObject({
      status: "passed",
      detail: expect.stringContaining("claude-sonnet-5-6"),
    });
    expect(await modelCheck("claude-opus-4-1-20250805")).toMatchObject({
      status: "warning",
      detail: expect.stringContaining("claude-opus-4-1-20250805"),
    });
    expect(await modelCheck("sonnet", "claude-opus-4-1-20250805")).toMatchObject({
      status: "warning",
    });
    await expect(preflight("gpt-6")).rejects.toMatchObject({ code: "invalid_model" });
  });

  it("fails clearly when no Claude auth path is available", async () => {
    await expect(claudeAdapter.run(input({ env: { PATH: "" } }))).rejects.toMatchObject({
      code: "missing_auth",
      exitCode: 3,
    });
  });

  it("runs Claude Code auth with API credentials removed from the SDK environment", async () => {
    const { adapter, calls } = createMockClaudeRuntimeAdapter(
      {
        authMode: "claude-code",
        authPreference: "auto",
        executable: "claude",
        env: { PATH: "/fake/bin" },
        subscriptionType: "max",
      },
      [
        {
          type: "result",
          subtype: "success",
          structured_output: validReview(),
          duration_ms: 12,
          session_id: "structured-session",
        },
      ],
    );

    const output = await adapter.run(
      input({
        env: {
          ANTHROPIC_API_KEY: "test-key",
          ANTHROPIC_AUTH_TOKEN: "test-token",
          PATH: "/fake/bin",
        },
      }),
    );

    expect(calls[0]?.options?.pathToClaudeCodeExecutable).toBe("claude");
    expect(calls[0]?.options?.env).toEqual({
      PATH: "/fake/bin",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    });
    expect(output.metadata).toMatchObject({
      authMode: "claude-code",
      authPreference: "auto",
      subscriptionType: "max",
    });
  });

  it("passes schema-invalid structured output through for the core repair stage", async () => {
    const malformed = {
      findings: [
        {
          title: "Bad range",
          body: "The native result is malformed.",
          confidence_score: 0.9,
          code_location: {
            absolute_file_path: "/tmp/file.ts",
            line_range: {
              start: 5,
              end: 1,
            },
          },
        },
      ],
      overall_correctness: "patch is incorrect",
      overall_explanation: "Malformed location.",
      overall_confidence_score: 0.8,
    };
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: malformed,
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));

    // One query only — validation and repair belong to core, not the adapter.
    expect(calls).toHaveLength(1);
    expect(output.structured).toEqual(malformed);
    expect(output.metadata).toMatchObject({
      captureMode: "native-structured",
      sessionId: "structured-session",
      durationMs: 12,
      authMode: "api-key",
    });
  });

  it("returns labeled empty output when Claude reaches structured output retry limits", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "error_max_structured_output_retries",
        // SDK 0.3.260 adds the last schema validation error, not a candidate review.
        errors: ["StructuredOutput: findings must be an array"],
        duration_ms: 15,
        total_cost_usd: 0.15,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));

    // This subtype carries no repair material; the label sends core to its retry, not repair.
    expect(calls).toHaveLength(1);
    expect(output.structured).toBeUndefined();
    expect(output.text).toBe("");
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      fallbackReason: "error_max_structured_output_retries",
      durationMs: 15,
    });
  });

  it("runs one-shot structured queries with the most restricted invocation", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: { fixable: true, confidence: "high", review: null },
        duration_ms: 8,
        total_cost_usd: 0.02,
        session_id: "repair-session",
      },
    ]);
    const schema = { type: "object", properties: { fixable: { type: "boolean" } } };

    const output = await adapter.runStructured?.({
      cwd: process.cwd(),
      reviewer: { id: "claude", sdk: "claude", model: "sonnet", readonly: true },
      prompt: "repair this",
      schema,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(output).toEqual({
      structured: { fixable: true, confidence: "high", review: null },
      metadata: { durationMs: 8, totalCostUsd: 0.02 },
    });
    expect(calls[0]?.prompt).toBe("repair this");
    expect(calls[0]?.options).toMatchObject({
      tools: [],
      allowedTools: [],
      permissionMode: "dontAsk",
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      outputFormat: { type: "json_schema", schema },
    });
    expect(calls[0]?.options).not.toHaveProperty("systemPrompt");
    expect(calls[0]?.options).not.toHaveProperty("effort");
  });

  it("fails one-shot structured queries loudly on non-success results", async () => {
    const { adapter } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "error_max_structured_output_retries",
        duration_ms: 8,
        session_id: "repair-session",
      },
    ]);

    await expect(
      adapter.runStructured?.({
        cwd: process.cwd(),
        reviewer: { id: "claude", sdk: "claude", model: "sonnet", readonly: true },
        prompt: "repair this",
        schema: { type: "object" },
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toThrow("Claude structured query failed");
  });

  it("maps public effort to Claude query options and metadata", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "default",
          effort: "xhigh",
          readonly: true,
        },
      }),
    );

    expect(calls[0]?.options).toMatchObject({
      tools: [...claudeReviewTools],
      allowedTools: [...claudeReviewTools],
      disallowedTools: [...claudeDisallowedTools],
      permissionMode: "dontAsk",
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
      effort: "xhigh",
    });
    expect(calls[0]?.options).not.toHaveProperty("maxTurns");
    expect(output.metadata).toMatchObject({
      effort: "xhigh",
      requestedEffort: "xhigh",
      resolvedEffort: "xhigh",
      effortResolutionSource: "requested",
      requestedModel: "default",
      resolvedModel: "default",
      modelResolutionSource: "requested",
    });
  });

  it("prefers the preflight-resolved effort from the run context", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "sonnet",
          effort: "xhigh",
          readonly: true,
        },
        runContext: {
          kind: "claude",
          runtime: { authMode: "api-key", authPreference: "auto" },
          resolvedEffort: "max",
        },
      }),
    );

    expect(calls[0]?.options).toMatchObject({
      effort: "max",
    });
    expect(output.metadata).toMatchObject({
      effort: "max",
      requestedEffort: "xhigh",
      resolvedEffort: "max",
      effortResolutionSource: "adapter-selection",
    });
  });

  it("delivers the diffwarden contract as the SDK system prompt", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        prompt: "Review the code changes in this repository.",
        systemPrompt: "Review guidelines: stable diffwarden contract.",
      }),
    );

    expect(calls[0]?.options).toMatchObject({
      systemPrompt: "Review guidelines: stable diffwarden contract.",
    });
    expect(calls[0]?.prompt).toBe("Review the code changes in this repository.");
    expect(output.metadata).toMatchObject({ systemPromptMode: "system-prompt" });
  });

  it("omits the system prompt option when no contract is supplied", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));

    expect(calls[0]?.options).not.toHaveProperty("systemPrompt");
    expect(output.metadata).not.toHaveProperty("systemPromptMode");
  });

  it("omits effort entirely when the run context marks it dropped", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "haiku",
          effort: "high",
          effortSource: "diffwarden-default",
          readonly: true,
        },
        runContext: {
          kind: "claude",
          runtime: { authMode: "api-key", authPreference: "auto" },
          effortDropped: true,
        },
      }),
    );

    expect(calls[0]?.options).not.toHaveProperty("effort");
    expect(calls[0]?.options).not.toHaveProperty("thinking");
    expect(output.metadata).toMatchObject({
      requestedEffort: "high",
      effortResolutionSource: "adapter-selection",
      effortDropped: "model-unsupported",
    });
    expect(output.metadata).not.toHaveProperty("effort");
    expect(output.metadata).not.toHaveProperty("resolvedEffort");
  });

  it("derives model families and default sonnet fallbacks", () => {
    expect(claudeModelFamily("claude-opus-4-8")).toBe("opus");
    expect(claudeModelFamily("sonnet")).toBe("sonnet");
    expect(claudeModelFamily("claude-fable-5")).toBe("fable");
    expect(claudeModelFamily("default")).toBeUndefined();

    expect(claudeDefaultFallbackModel("opus")).toBe("sonnet");
    expect(claudeDefaultFallbackModel("claude-haiku-4-5")).toBe("sonnet");
    expect(claudeDefaultFallbackModel("sonnet")).toBeUndefined();
    expect(claudeDefaultFallbackModel("default")).toBeUndefined();

    expect(claudeDefaultFallbackModel("opus", [{ value: "sonnet" }, { value: "opus" }])).toBe(
      "sonnet",
    );
    expect(claudeDefaultFallbackModel("opus", [{ value: "claude-sonnet-4-5" }])).toBe(
      "claude-sonnet-4-5",
    );
    // Never invent a fallback that the catalog does not offer, and never haiku.
    expect(
      claudeDefaultFallbackModel("opus", [{ value: "opus" }, { value: "haiku" }]),
    ).toBeUndefined();
  });

  it("selects a default sonnet fallback during preflight for non-sonnet primaries", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      { value: "opus", displayName: "Opus" },
      { value: "sonnet", displayName: "Sonnet" },
    ]);

    const prepared = await adapter.prepare?.({
      cwd: process.cwd(),
      reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(prepared?.preflight?.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "diffwarden-default",
    });
    expect(prepared?.runContext).toMatchObject({ fallbackModel: "sonnet" });
  });

  it("omits the fallback when the primary is already sonnet", async () => {
    const { adapter } = createMockClaudePreflightAdapter([
      { value: "opus", displayName: "Opus" },
      { value: "sonnet", displayName: "Sonnet" },
    ]);

    const prepared = await adapter.prepare?.({
      cwd: process.cwd(),
      reviewer: { id: "claude", sdk: "claude", model: "sonnet", readonly: true },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(prepared?.preflight?.metadata).not.toHaveProperty("fallbackModel");
    expect(prepared?.runContext).not.toHaveProperty("fallbackModel");
  });

  it("validates an explicit fallback model against the catalog", async () => {
    const models = [
      { value: "opus", displayName: "Opus" },
      { value: "sonnet", displayName: "Sonnet" },
    ];

    const { adapter } = createMockClaudePreflightAdapter(models);
    const prepared = await adapter.prepare?.({
      cwd: process.cwd(),
      reviewer: {
        id: "claude",
        sdk: "claude",
        model: "opus",
        fallbackModel: "sonnet",
        readonly: true,
      },
      readonly: true,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });
    expect(prepared?.preflight?.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "requested",
    });

    const { adapter: rejecting } = createMockClaudePreflightAdapter(models);
    await expect(
      rejecting.preflight?.({
        cwd: process.cwd(),
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "opus",
          fallbackModel: "opus-mini",
          readonly: true,
        },
        readonly: true,
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toThrow("Claude fallback model is not available: opus-mini");
  });

  it("maps fallbackModel, maxTurns, and maxBudgetUsd to Claude query options", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: {
          id: "claude",
          sdk: "claude",
          model: "opus",
          fallbackModel: "sonnet",
          maxTurns: 40,
          maxBudgetUsd: 2.5,
          readonly: true,
        },
      }),
    );

    expect(calls[0]?.options).toMatchObject({
      fallbackModel: "sonnet",
      maxTurns: 40,
      maxBudgetUsd: 2.5,
    });
    // Limit metadata is stringly typed to match the CLI transport's shape.
    expect(output.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "requested",
      maxTurns: "40",
      maxBudgetUsd: "2.5",
    });
  });

  it("applies the default sonnet fallback on runs without a run context", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
      }),
    );

    expect(calls[0]?.options).toMatchObject({ fallbackModel: "sonnet" });
    expect(calls[0]?.options).not.toHaveProperty("maxTurns");
    expect(calls[0]?.options).not.toHaveProperty("maxBudgetUsd");
    expect(output.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "diffwarden-default",
    });
  });

  it("prefers the preflight-resolved fallback from the run context", async () => {
    const { adapter, calls } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "structured-session",
      },
    ]);

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
        runContext: {
          kind: "claude",
          runtime: { authMode: "api-key", authPreference: "auto" },
          fallbackModel: "claude-sonnet-4-5",
        },
      }),
    );

    expect(calls[0]?.options).toMatchObject({ fallbackModel: "claude-sonnet-4-5" });
    expect(output.metadata).toMatchObject({ fallbackModel: "claude-sonnet-4-5" });
  });

  it("reports whether the fallback model actually served the run", async () => {
    const usedResult: MockClaudeResult = {
      type: "result",
      subtype: "success",
      structured_output: validReview(),
      duration_ms: 12,
      total_cost_usd: 0.1,
      session_id: "structured-session",
      modelUsage: {
        "claude-opus-4-8": { outputTokens: 10 },
        "claude-sonnet-4-5": { outputTokens: 900 },
      },
    };
    const { adapter, calls } = createMockClaudeAdapter([usedResult]);
    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(output.metadata).toMatchObject({ fallbackModelUsed: "true" });

    const { adapter: primaryOnly } = createMockClaudeAdapter([
      { ...usedResult, modelUsage: { "claude-opus-4-8": { outputTokens: 900 } } },
    ]);
    const primaryOutput = await primaryOnly.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        reviewer: { id: "claude", sdk: "claude", model: "opus", readonly: true },
      }),
    );
    expect(primaryOutput.metadata).toMatchObject({ fallbackModelUsed: "false" });
  });

  it("fails with a budget-specific error when the run exhausts maxBudgetUsd", async () => {
    const { adapter } = createMockClaudeAdapter([
      {
        type: "result",
        subtype: "error_max_budget_usd",
        duration_ms: 15,
        total_cost_usd: 2.5,
        session_id: "budget-session",
      },
    ]);

    await expect(
      adapter.run(
        input({
          env: { ANTHROPIC_API_KEY: "test-key" },
          reviewer: {
            id: "claude",
            sdk: "claude",
            model: "sonnet",
            maxBudgetUsd: 2.5,
            readonly: true,
          },
        }),
      ),
    ).rejects.toThrow("maxBudgetUsd was exhausted before the review completed");
  });

  it("lists the model catalog through the preflight query pattern", async () => {
    const { adapter, calls, closeCalls } = createMockClaudePreflightAdapter([
      { value: "default", displayName: "Default (recommended)" },
      {
        value: "sonnet",
        displayName: "Sonnet",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "max"],
      },
      {
        value: "haiku",
        displayName: "Haiku",
        supportsEffort: false,
        resolvedModel: "claude-haiku-4-5-20251001",
      },
      {
        value: "claude-opus-5",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high"],
        supportsThinkingOff: true,
      },
    ]);

    const models = await adapter.listModels?.({
      reviewer: { id: "claude", sdk: "claude", readonly: true },
      env: { ANTHROPIC_API_KEY: "test-key" },
    });

    expect(models).toEqual([
      // Unknown effort support (no supportsEffort flag) stays un-narrowed.
      { value: "default", displayName: "Default (recommended)" },
      // Native levels plus low-backed "minimal"; "off" only where thinking can stop.
      {
        value: "sonnet",
        displayName: "Sonnet",
        supportedEffortLevels: ["minimal", "low", "medium", "high", "max"],
        default: true,
      },
      // Declared no effort support narrows to off-only.
      { value: "haiku", displayName: "Haiku", supportedEffortLevels: ["off"] },
      { value: "claude-opus-5", supportedEffortLevels: ["off", "minimal", "low", "high"] },
    ]);
    // Same locked-down query options as model preflight; the query is closed after use.
    expect(calls[0]?.options).toMatchObject({
      permissionMode: "dontAsk",
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
    });
    expect(closeCalls()).toBe(1);
  });

  it("classifies a listModels auth failure into one actionable sentence", async () => {
    const { adapter, closeCalls } = createThrowingClaudeListAdapter(
      new Error("Request failed with status 401 Unauthorized"),
    );
    await expect(
      adapter.listModels?.({
        reviewer: { id: "claude", sdk: "claude", readonly: true },
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toThrow('claude is not authenticated — run "claude /login" or set ANTHROPIC_API_KEY');
    // The query is still closed when the fetch fails.
    expect(closeCalls()).toBe(1);
  });

  it("passes non-auth listModels failures through unclassified", async () => {
    const { adapter } = createThrowingClaudeListAdapter(new Error("connect ECONNREFUSED"));
    await expect(
      adapter.listModels?.({
        reviewer: { id: "claude", sdk: "claude", readonly: true },
        env: { ANTHROPIC_API_KEY: "test-key" },
      }),
    ).rejects.toThrow("connect ECONNREFUSED");
  });

  it.skipIf(isIntegrationDisabled("claude"))(
    "runs a live Claude local review smoke test",
    async () => {
      const fixture = createLiveFixture("diffwarden-live-claude-sdk-");
      const reviewer = {
        id: "claude",
        sdk: "claude" as const,
        model: process.env.CLAUDE_SMOKE_MODEL ?? "sonnet",
        readonly: true,
      };
      try {
        const preflight = await claudeAdapter.preflight?.({
          cwd: fixture.repo,
          reviewer,
          readonly: true,
          env: process.env,
        });
        const output = await claudeAdapter.run(
          await createLiveAdapterInput(fixture, reviewer, process.env),
        );

        expect(preflight?.metadata?.readonlyCapability).toBe("tool-restricted");
        expect(["api-key", "claude-code"]).toContain(preflight?.metadata?.authMode);
        expect(["native-structured", "text"]).toContain(output.metadata?.captureMode);
        expectLiveAdapterOutput(output);
        expectFixtureReadOnly(fixture.repo);
      } finally {
        fixture.cleanup();
      }
    },
    120_000,
  );
});

describe("claudeAdapter SDK debug output", () => {
  const SENTINEL = "LEAK_ME";

  /** Scripted SDK message stream shared by every debug-output test. */
  function scriptedClaudeStream(): MockClaudeStreamMessage[] {
    return [
      { type: "system", subtype: "init", session_id: "debug-session" },
      {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: `${SENTINEL} reasoning` },
            { type: "text", text: "checking the diff" },
            { type: "tool_use", name: "Read", input: { secret: SENTINEL } },
          ],
        },
      },
      { type: "user", message: { content: [{ type: "tool_result", content: "abcdefgh" }] } },
      // thinking_tokens-style kinds are dropped by the universal reasoning regex.
      { type: "thinking_tokens", tokens: 42, text: SENTINEL },
      {
        type: "result",
        subtype: "success",
        structured_output: validReview(),
        duration_ms: 12,
        total_cost_usd: 0.1,
        session_id: "debug-session",
        num_turns: 2,
      },
    ];
  }

  it("streams claude SDK event summaries into the debug callback", async () => {
    const { adapter } = createMockClaudeStreamAdapter(scriptedClaudeStream());
    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        debugOutput: { onChunk: (stream, text) => chunks.push({ stream, text }) },
      }),
    );

    // Exact line sequence: assistant text verbatim, tool payloads as markers,
    // thinking blocks and thinking-typed events never render.
    expect(chunks).toEqual([
      { stream: "stdout", text: "[system:init]\n" },
      { stream: "stdout", text: "checking the diff\n[tool_use Read]\n" },
      { stream: "stdout", text: "[tool_result 8 chars]\n" },
      { stream: "stdout", text: "[result:success turns=2 duration_ms=12]\n" },
    ]);
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });

  it("produces an identical artifact with and without debug capture (non-authoritative debug invariant)", async () => {
    const { adapter } = createMockClaudeStreamAdapter(scriptedClaudeStream());

    const baseline = await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));
    const debugged = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        debugOutput: { onChunk: () => {} },
      }),
    );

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
    const { adapter, calls } = createMockClaudeStreamAdapter(scriptedClaudeStream());

    const output = await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));

    // Full-artifact fixture: the flag-off run carries no debug traces at all.
    expect(output).toEqual({
      structured: validReview(),
      metadata: {
        captureMode: "native-structured",
        readonlyCapability: "tool-restricted",
        transport: "sdk",
        sessionId: "debug-session",
        model: "sonnet",
        requestedModel: "sonnet",
        resolvedModel: "sonnet",
        modelResolutionSource: "requested",
        durationMs: 12,
        totalCostUsd: 0.1,
        authMode: "api-key",
        authPreference: "auto",
      },
    });
    expect(calls).toHaveLength(1);
  });

  it("keeps the query invocation identical with and without debug capture", async () => {
    const { adapter, calls } = createMockClaudeStreamAdapter(scriptedClaudeStream());

    await adapter.run(input({ env: { ANTHROPIC_API_KEY: "test-key" } }));
    await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        debugOutput: { onChunk: () => {} },
      }),
    );

    // SDK debug capture is pure observation: same prompt, same options.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });

  it("does not fail the run when the debug callback throws", async () => {
    const { adapter } = createMockClaudeStreamAdapter(scriptedClaudeStream());

    const output = await adapter.run(
      input({
        env: { ANTHROPIC_API_KEY: "test-key" },
        debugOutput: {
          onChunk: () => {
            throw new Error("recorder failed");
          },
        },
      }),
    );

    expect(output.structured).toEqual(validReview());
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });
});

type MockClaudeResult = {
  type: "result";
  subtype: string;
  errors?: string[];
  result?: string;
  structured_output?: unknown;
  duration_ms?: number;
  total_cost_usd?: number;
  session_id?: string;
  modelUsage?: Record<string, unknown>;
};

type MockClaudeQueryCall = {
  prompt: string | AsyncIterable<unknown>;
  options?: {
    outputFormat?: unknown;
    [key: string]: unknown;
  };
};

type MockClaudeStreamMessage = { type: string; [key: string]: unknown };

type MockClaudeModel = {
  value: string;
  displayName?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  resolvedModel?: string;
  supportsThinkingOff?: boolean;
};

/** The SDK yields an error result and then throws instead of finishing (0.3.357). */
function throwLikeSdk(message: MockClaudeResult | MockClaudeStreamMessage): void {
  const result = message as { type: string; subtype?: string; is_error?: boolean };
  if (result.type === "result" && (result.subtype !== "success" || result.is_error === true)) {
    throw new Error(`Claude Code returned an error result: ${result.subtype}`);
  }
}

function createMockClaudeAdapter(results: MockClaudeResult[]) {
  const pendingResults = [...results];
  const calls: MockClaudeQueryCall[] = [];
  const query = async function* (params: MockClaudeQueryCall) {
    calls.push(params);
    const result = pendingResults.shift();
    if (result !== undefined) {
      yield result;
      throwLikeSdk(result);
    }
  };

  const adapter = createClaudeAdapter({
    async loadSdk() {
      return { query };
    },
    async resolveRuntime() {
      return { authMode: "api-key", authPreference: "auto" };
    },
  });

  return { adapter, calls };
}

/** Replays the same scripted SDK message stream on every run call. */
function createMockClaudeStreamAdapter(messages: MockClaudeStreamMessage[]) {
  const calls: MockClaudeQueryCall[] = [];
  const query = async function* (params: MockClaudeQueryCall) {
    calls.push(params);
    for (const message of messages) {
      yield message;
      throwLikeSdk(message);
    }
  };

  const adapter = createClaudeAdapter({
    async loadSdk() {
      return { query };
    },
    async resolveRuntime() {
      return { authMode: "api-key", authPreference: "auto" };
    },
  });

  return { adapter, calls };
}

function createThrowingClaudeListAdapter(error: Error) {
  let closed = 0;
  const adapter = createClaudeAdapter({
    async loadSdk() {
      return {
        query: () => ({
          async *[Symbol.asyncIterator]() {},
          async supportedModels() {
            throw error;
          },
          close() {
            closed += 1;
          },
        }),
      };
    },
    async resolveRuntime() {
      return { authMode: "api-key", authPreference: "auto" };
    },
  });
  return { adapter, closeCalls: () => closed };
}

function createMockClaudePreflightAdapter(
  models: MockClaudeModel[],
  runtime:
    | { authMode: "api-key"; authPreference: "auto" | "api-key" | "claude-code" }
    | {
        authMode: "claude-code";
        authPreference: "auto" | "api-key" | "claude-code";
        executable: string;
        env: NodeJS.ProcessEnv;
        subscriptionType?: string;
      } = {
    authMode: "api-key",
    authPreference: "auto",
  },
) {
  const calls: MockClaudeQueryCall[] = [];
  let closed = 0;
  const query = (params: MockClaudeQueryCall) => {
    calls.push(params);
    return {
      async *[Symbol.asyncIterator]() {},
      async supportedModels() {
        return models;
      },
      close() {
        closed += 1;
      },
    };
  };

  const adapter = createClaudeAdapter({
    async loadSdk() {
      return { query };
    },
    async resolveRuntime() {
      return runtime;
    },
  });

  return { adapter, calls, closeCalls: () => closed };
}

function createMockClaudePreflightAdapterWithRuntime(models: MockClaudeModel[]) {
  const calls: MockClaudeQueryCall[] = [];
  let closed = 0;
  const query = (params: MockClaudeQueryCall) => {
    calls.push(params);
    return {
      async *[Symbol.asyncIterator]() {},
      async supportedModels() {
        return models;
      },
      close() {
        closed += 1;
      },
    };
  };

  const adapter = createClaudeAdapter({
    async loadSdk() {
      return { query };
    },
    resolveRuntime: resolveClaudeRuntime,
  });

  return { adapter, calls, closeCalls: () => closed };
}

function createMockClaudeRuntimeAdapter(
  runtime:
    | { authMode: "api-key"; authPreference: "auto" | "api-key" | "claude-code" }
    | {
        authMode: "claude-code";
        authPreference: "auto" | "api-key" | "claude-code";
        executable: string;
        env: NodeJS.ProcessEnv;
        subscriptionType?: string;
      },
  results: MockClaudeResult[],
) {
  const pendingResults = [...results];
  const calls: MockClaudeQueryCall[] = [];
  const query = async function* (params: MockClaudeQueryCall) {
    calls.push(params);
    const result = pendingResults.shift();
    if (result !== undefined) {
      yield result;
      throwLikeSdk(result);
    }
  };

  const adapter = createClaudeAdapter({
    async loadSdk() {
      return { query };
    },
    async resolveRuntime() {
      return runtime;
    },
  });

  return { adapter, calls };
}

function validReviewText(): string {
  return JSON.stringify({
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "No findings.",
    overall_confidence_score: 0.91,
  });
}

function validReview() {
  return {
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "No findings.",
    overall_confidence_score: 0.91,
  };
}

function input(overrides: Partial<ReviewAdapterInput> = {}): ReviewAdapterInput {
  return {
    cwd: process.cwd(),
    reviewer: {
      id: "claude",
      sdk: "claude",
      model: "sonnet",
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
    env: overrides.env ?? process.env,
    ...overrides,
  };
}

function createFakeClaudeExecutable(options: { loggedIn: boolean }): string {
  tempDir = mkdtempSync(path.join(tmpdir(), "diffwarden-claude-"));
  const executable = path.join(tempDir, "claude");
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":${options.loggedIn ? "true" : "false"}}'
  exit 0
fi
if [ "$1" = "--help" ]; then
  echo '${claudeSdkReviewPolicyCliFlags.join(" ")}'
  exit 0
fi
echo '${claudeMinimumVersion} (Claude Code)'
`,
  );
  chmodSync(executable, 0o755);
  return tempDir;
}

function createEnvSensitiveFakeClaudeExecutable(
  options: { policyFlags?: boolean; version?: string } = {},
): string {
  tempDir = mkdtempSync(path.join(tmpdir(), "diffwarden-claude-"));
  const executable = path.join(tempDir, "claude");
  writeFileSync(
    executable,
    `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  pwd > "$0.auth-cwd"
  if [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then
    echo '{"loggedIn":true,"authMethod":"oauth_token"}'
  elif [ -n "$ANTHROPIC_API_KEY" ]; then
    echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","apiKeySource":"ANTHROPIC_API_KEY"}'
  else
    echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max"}'
  fi
  exit 0
fi
if [ "$1" = "--help" ]; then
  echo '${options.policyFlags === false ? "--tools --disallowedTools --permission-mode" : claudeSdkReviewPolicyCliFlags.join(" ")}'
  exit 0
fi
echo '${options.version ?? claudeMinimumVersion} (Claude Code)'
`,
  );
  chmodSync(executable, 0o755);
  return tempDir;
}
