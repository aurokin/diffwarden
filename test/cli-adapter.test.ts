import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { antigravityCliReviewDeniedPermissions } from "../src/adapters/antigravity-tool-policy.js";
import {
  claudeCliOptionalCliFlags,
  claudeCliReviewPolicyCliFlags,
  claudeMinimumVersion,
} from "../src/adapters/claude-tool-policy.js";
import { createCliAdapter } from "../src/adapters/cli.js";
import {
  copilotCliReviewDeniedToolPatterns,
  copilotCliReviewPolicyCliFlags,
  copilotReviewAvailableToolsArg,
  copilotReviewExcludedToolsArg,
} from "../src/adapters/copilot-tool-policy.js";
import {
  droidCliReviewAllowedTools,
  droidCliReviewAllowedToolsArg,
  droidCliReviewPolicyCliFlags,
} from "../src/adapters/droid-tool-policy.js";
import {
  geminiCliReviewMcpAllowlist,
  geminiCliReviewPolicyCliFlags,
  geminiCliSkipTrustFlag,
  geminiCliTrustWorkspaceEnvVar,
  geminiCliTrustedFoldersPathEnvVar,
} from "../src/adapters/gemini-tool-policy.js";
import {
  grokCliDisallowedToolsArg,
  grokCliReviewPermissionMode,
  grokCliReviewPolicyCliFlags,
  grokCliReviewSandbox,
  grokCliReviewToolsArg,
} from "../src/adapters/grok-tool-policy.js";
import { opencodeListModels } from "../src/adapters/opencode.js";
import type { ReviewAdapterInput, ReviewReviewerConfig } from "../src/adapters/types.js";

type CliEngine = Exclude<ReviewReviewerConfig["sdk"], "fake">;

let root: string | undefined;

afterEach(() => {
  if (root) {
    rmSync(root, { force: true, recursive: true });
    root = undefined;
  }
});

describe("createCliAdapter", () => {
  it("runs Codex CLI through a read-only exec invocation and reads the structured output file", async () => {
    const harness = createHarness("codex");
    const adapter = createCliAdapter("codex");
    const reviewer = createReviewer("codex", harness.executable, {
      model: "gpt-test",
      effort: "high",
    });

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(preflight?.metadata?.readonlyCapability).toBe("enforced");
    expect(preflight?.metadata).toMatchObject({
      executable: harness.executable,
      requestedExecutable: harness.executable,
      executableSource: "config",
      model: "gpt-test",
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
      modelResolutionSource: "requested",
      effort: "high",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "requested",
      webSearchPolicy: "disabled",
      webSearchMode: "disabled",
    });
    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "codex ok",
    });
    expect(output.metadata).toMatchObject({
      captureMode: "native-structured",
      executable: harness.executable,
      requestedExecutable: harness.executable,
      executableSource: "config",
      model: "gpt-test",
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
      modelResolutionSource: "requested",
      effort: "high",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "requested",
      webSearchPolicy: "disabled",
      webSearchMode: "disabled",
    });
    expect(invocation.args).toContain("--model");
    expect(invocation.args).toContain("gpt-test");
    expect(invocation.args).toContain('web_search="disabled"');
    expect(invocation.args).toContain('model_reasoning_effort="high"');
    expect(invocation.args).toContain("exec");
    expect(invocation.args).toContain("--sandbox");
    expect(invocation.args).toContain("read-only");
    expect(invocation.stdin).toBe("review prompt");
  });

  it("spawns a text CLI and captures stdout", async () => {
    const harness = createHarness("gemini");
    (harness.env as NodeJS.ProcessEnv)[geminiCliTrustWorkspaceEnvVar] = "true";
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable, { model: "test-model" });

    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(output.text).toContain("gemini text");
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "tool-restricted",
      model: "test-model",
      requestedModel: "test-model",
      resolvedModel: "test-model",
      modelResolutionSource: "requested",
    });
    expect(invocation.stdin).toContain("review prompt");
    expect(path.relative(harness.cwd, invocation.cwd)).toMatch(/^\.\./);
    expect(invocation.env[geminiCliTrustWorkspaceEnvVar]).toBeUndefined();
    expect(invocation.env[geminiCliTrustedFoldersPathEnvVar]).toContain(
      "gemini-trusted-folders.json",
    );
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        geminiCliSkipTrustFlag,
        "--approval-mode",
        "plan",
        "--policy",
        expect.stringContaining("gemini-review-policy.toml"),
        "--admin-policy",
        expect.stringContaining("gemini-review-policy.toml"),
        "--allowed-mcp-server-names",
        geminiCliReviewMcpAllowlist,
        "--extensions",
        "none",
      ]),
    );
    expect(invocation.args).not.toContain("--sandbox");
  });

  it("runs Opencode with stdin prompt input and low-tool review agent config", async () => {
    const harness = createHarness("opencode");
    const adapter = createCliAdapter("opencode");
    const reviewer = createReviewer("opencode", harness.executable);

    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(output.text).toContain("opencode first");
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "prompt-only",
    });
    expect(invocation.args).toEqual([
      "run",
      "--pure",
      "--format",
      "json",
      "--dir",
      invocation.cwd,
      "--agent",
      expect.stringMatching(/^diffwarden-review-[0-9a-f-]{36}$/),
    ]);
    expect(path.relative(harness.cwd, invocation.cwd)).toMatch(/^\.\./);
    const agent = invocation.args[invocation.args.indexOf("--agent") + 1] ?? "";
    expect(invocation.stdin).toContain("OpenCode transport note:");
    expect(invocation.stdin).toContain("Only read, glob, and grep are available");
    expect(invocation.stdin).toContain("review prompt");
    const config = JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config).toMatchObject({
      agent: {
        [agent]: {
          mode: "primary",
          permission: {
            "*": "deny",
            read: "allow",
            glob: "allow",
            grep: "allow",
          },
        },
      },
    });
    expect(config.agent[agent]).not.toHaveProperty("steps");
    expect(JSON.parse(invocation.env.OPENCODE_PERMISSION ?? "{}")).toMatchObject({
      "*": "deny",
      read: "allow",
      glob: "allow",
      grep: "allow",
    });
  });

  it("runs Grok with read-only sandboxing and low-tool review controls", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable, {
      model: "grok-test",
      effort: "minimal",
    });

    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    if (prepared === undefined) {
      throw new Error("Grok CLI adapter did not return a prepared run context");
    }
    if (prepared.preflight === undefined) {
      throw new Error("Grok CLI adapter did not return preflight metadata");
    }
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      runContext: prepared.runContext,
    });
    const invocation = harness.readInvocation();

    expect(prepared.preflight.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "grok-policy",
          status: "passed",
        }),
        expect.objectContaining({
          name: "readonly",
          status: "passed",
        }),
      ]),
    );
    expect(output.text).toContain("grok text");
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "enforced",
      grokPermissionMode: grokCliReviewPermissionMode,
      grokSandboxMode: grokCliReviewSandbox,
      grokAllowedTools: ["read_file", "grep", "list_dir"],
    });
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        grokCliReviewPermissionMode,
        "--tools",
        grokCliReviewToolsArg(),
        "--disallowed-tools",
        grokCliDisallowedToolsArg(),
        "--sandbox",
        grokCliReviewSandbox,
        "--no-subagents",
        "--no-memory",
        "--disable-web-search",
        "--model",
        "grok-test",
        "--reasoning-effort",
        "minimal",
        "--cwd",
        invocation.cwd,
      ]),
    );
    expect(path.relative(harness.cwd, invocation.cwd)).toMatch(/^\.\./);
    expect(invocation.args).toEqual(expect.arrayContaining(["--allow", "Read"]));
    expect(invocation.args).toEqual(expect.arrayContaining(["--allow", "Grep"]));
    expect(invocation.args).toEqual(expect.arrayContaining(["--deny", "Bash"]));
    expect(invocation.args).toEqual(expect.arrayContaining(["--deny", "MCPTool"]));
    expect(invocation.args).not.toContain("--max-turns");
  });

  it("accepts Grok versions that leave --no-memory out of their help", async () => {
    expect(grokCliReviewPolicyCliFlags).not.toContain("--no-memory");
  });

  it.each([
    ["max", "low, medium, high", ["--reasoning-effort", "high"], "high"],
    ["minimal", "low, medium, high", ["--reasoning-effort", "low"], "low"],
    ["off", "low, medium, high", [], "default"],
  ] as const)(
    "falls back to a Grok effort the model accepts for %s",
    async (effort, offered, expectedArgs, resolvedEffort) => {
      const harness = createHarness("grok");
      const adapter = createCliAdapter("grok");
      const reviewer = createReviewer("grok", harness.executable, { effort });

      const output = await adapter.run({
        ...createInput(reviewer, harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_GROK_EFFORTS: offered },
      });
      const { args } = harness.readInvocation();
      const flagIndex = args.indexOf("--reasoning-effort");

      expect(flagIndex === -1 ? [] : args.slice(flagIndex, flagIndex + 2)).toEqual(expectedArgs);
      expect(output.metadata).toMatchObject({ requestedEffort: effort, resolvedEffort });
    },
  );

  it("reports a Grok effort the model rejects instead of picking another", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable, { effort: "xhigh" });

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_GROK_EFFORTS: "low, medium, high" },
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("use one of: low, medium, high") });
  });

  it("discards a Grok review that ran with an unrestricted toolset", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_GROK_STDERR:
            'warning: --tools "list_dir" names no tool, so other tools stay available',
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining('review tool "list_dir"'),
    });
  });

  it("explains how to fix a Grok sandbox that cannot start", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_GROK_EXIT: "1",
          DIFFWARDEN_FAKE_GROK_STDERR:
            "warning: sandbox could not be applied: socket deny resolution failed: could not resolve runtime-socket deny path /var/run/docker.sock: endpoint is a symlink",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining('Run "grok update"'),
    });
  });

  it("rewrites the Opencode invocation for OpenCode 2", async () => {
    const harness = createHarness("opencode");
    const adapter = createCliAdapter("opencode");
    const reviewer = createReviewer("opencode", harness.executable, {
      provider: "openai",
      model: "gpt-test",
      effort: "high",
    });

    await adapter.run({
      ...createInput(reviewer, harness),
      env: { ...harness.env, DIFFWARDEN_FAKE_OPENCODE_VERSION: "opencode v2.6.7" },
    });
    const invocation = harness.readInvocation();

    expect(invocation.args).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
      "--agent",
      expect.stringMatching(/^diffwarden-review-[0-9a-f-]{36}$/),
      "--model",
      "openai/gpt-test#high",
    ]);
    expect(path.relative(harness.cwd, invocation.cwd)).toMatch(/^\.\./);
    expect(invocation.env.OPENCODE_PERMISSION).toBeUndefined();
    const config = JSON.parse(invocation.env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config.agents[invocation.args[5] ?? ""].permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "deny",
    });
  });

  it.each([
    ["an OpenCode major it has no policy for", "opencode v3.0.0", "supports OpenCode 1 and 2"],
    ["output without a version", "hello", "reports no version"],
  ])("fails Opencode preflight on %s", async (_name, version, message) => {
    const harness = createHarness("opencode");
    const adapter = createCliAdapter("opencode");

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer: createReviewer("opencode", harness.executable),
        readonly: true,
        env: { ...harness.env, DIFFWARDEN_FAKE_OPENCODE_VERSION: version },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining(message),
    });
  });

  it("lists Opencode models from outside the current repository", async () => {
    const harness = createHarness("opencode");
    const cwdCapturePath = path.join(harness.cwd, "models-cwd.txt");

    const models = await opencodeListModels({
      reviewer: createReviewer("opencode", harness.executable),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_OPENCODE_VERSION: "opencode v2.6.7",
        DIFFWARDEN_OPENCODE_MODELS_CAPTURE_PATH: cwdCapturePath,
      },
    });

    expect(models).toEqual([{ value: "openai/gpt-test" }]);
    const [cwd, args] = readFileSync(cwdCapturePath, "utf8").split("\n");
    expect(cwd).toContain("diffwarden-opencode-models-");
    expect(args).toBe("models --standalone");
  });

  it("refuses to list Opencode models with a config from the current repository", async () => {
    const harness = createHarness("opencode");
    const list = opencodeListModels({
      cwd: harness.cwd,
      reviewer: createReviewer("opencode", harness.executable),
      env: { ...harness.env, OPENCODE_CONFIG: "opencode.json" },
    });

    await expect(list).rejects.toThrow("OPENCODE_CONFIG points inside the repository");
  });

  it("runs Copilot CLI with read/search tool allowlisting", async () => {
    const harness = createHarness("copilot");
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-cli-temp-"));
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable, {
      model: "gpt-test",
      effort: "off",
    });

    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        COPILOT_ALLOW_ALL: "true",
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/unsafe",
        GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: "true",
        COPILOT_CACHE_HOME: path.join(harness.cwd, ".cache"),
        NODE_OPTIONS: "--require /repo/hook.js",
        NODE_PATH: "/repo/node_modules",
        copilot_allow_all: "true",
        node_options: "--require /repo/lower-hook.js",
        TMP: path.join(harness.cwd, ".tmp"),
        TEMP: path.join(harness.cwd, ".temp"),
        TMPDIR: tempRoot,
      },
    });
    if (prepared === undefined) {
      throw new Error("Copilot CLI adapter did not return a prepared run context");
    }
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      runContext: prepared.runContext,
      env: {
        ...harness.env,
        COPILOT_ALLOW_ALL: "true",
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/unsafe",
        GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: "true",
        NODE_OPTIONS: "--require /repo/hook.js",
        NODE_PATH: "/repo/node_modules",
        copilot_allow_all: "true",
        node_options: "--require /repo/lower-hook.js",
        TMPDIR: tempRoot,
      },
    });
    const invocation = harness.readInvocation();

    expect(prepared.preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "copilot-policy",
          status: "passed",
        }),
      ]),
    );
    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "tool-restricted",
      copilotToolPolicy: "read-search-allowlist",
      copilotAllowedTools: ["view", "grep", "rg", "glob"],
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
      requestedEffort: "off",
      resolvedEffort: "none",
      effortResolutionSource: "adapter-selection",
    });
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "-C",
        harness.cwd,
        "--output-format",
        "json",
        "--stream",
        "off",
        "--available-tools",
        copilotReviewAvailableToolsArg(),
        "--excluded-tools",
        copilotReviewExcludedToolsArg(),
        "--allow-all-tools",
        "--disable-builtin-mcps",
        "--no-custom-instructions",
        "--no-ask-user",
        "--sync-session=off",
        "--no-auto-update",
        "--disallow-temp-dir",
        "--add-dir",
        "--model",
        "gpt-test",
        "--reasoning-effort",
        "none",
        "-p",
      ]),
    );
    for (const pattern of copilotCliReviewDeniedToolPatterns) {
      expect(invocation.args).toEqual(expect.arrayContaining(["--deny-tool", pattern]));
    }
    const promptIndex = invocation.args.indexOf("-p");
    expect(promptIndex).toBeGreaterThanOrEqual(0);
    const promptArg = invocation.args[promptIndex + 1];
    if (promptArg === undefined) {
      throw new Error("Copilot prompt argument was not captured");
    }
    expect(promptArg).toContain("copilot-prompt.txt");
    expect(promptArg).not.toContain("GitHub Copilot transport note:");
    const promptPath = promptArg.match(/from (.+copilot-prompt\.txt)\./)?.[1];
    if (promptPath === undefined) {
      throw new Error("Copilot prompt file path was not captured");
    }
    expect(invocation.args).toEqual(
      expect.arrayContaining(["--add-dir", path.dirname(promptPath)]),
    );
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "--add-dir",
        path.join(path.dirname(path.dirname(promptPath)), "copilot-tool-output-temp"),
      ]),
    );
    expect(invocation.args).not.toContain("--attachment");
    expect(invocation.stdin).toBe("");
    expect(invocation.args).not.toContain("--allow-all");
    expect(invocation.args).not.toContain("--yolo");
    expect(invocation.env.COPILOT_ALLOW_ALL).toBeUndefined();
    expect(invocation.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBeUndefined();
    expect(invocation.env.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS).toBeUndefined();
    expect(invocation.env.NODE_OPTIONS).toBeUndefined();
    expect(invocation.env.NODE_PATH).toBeUndefined();
    expect(invocation.env.copilot_allow_all).toBeUndefined();
    expect(invocation.env.node_options).toBeUndefined();
    expect(invocation.env.COPILOT_AUTO_UPDATE).toBe("false");
    expect(invocation.env.COPILOT_OTEL_ENABLED).toBe("false");
    expect(invocation.env.HOME).toContain("diffwarden-cli-");
    expect(invocation.env.HOME).toEqual(expect.stringContaining(tempRoot));
    expect(invocation.env.USERPROFILE).toBe(invocation.env.HOME);
    expect(invocation.env.COPILOT_HOME).toBe(path.join(invocation.env.HOME ?? "", ".copilot"));
    expect(invocation.env.COPILOT_CACHE_HOME).toBe(
      path.join(invocation.env.HOME ?? "", ".cache", "copilot"),
    );
    expect(invocation.env.TMPDIR).toEqual(expect.stringContaining(tempRoot));
    expect(invocation.env.TMPDIR).toEqual(expect.stringContaining("copilot-tool-output-temp"));
    expect(invocation.env.TMP).toBe(invocation.env.TMPDIR);
    expect(invocation.env.TEMP).toBe(invocation.env.TMPDIR);
    expect(invocation.env.XDG_CONFIG_HOME).toBe(path.join(invocation.env.HOME ?? "", ".config"));
    expect(invocation.env.XDG_STATE_HOME).toBe(
      path.join(invocation.env.HOME ?? "", ".local", "state"),
    );
    expect(invocation.env.XDG_CACHE_HOME).toBe(path.join(invocation.env.HOME ?? "", ".cache"));
    expect(invocation.env.APPDATA).toBe(path.join(invocation.env.HOME ?? "", "AppData", "Roaming"));
    expect(invocation.env.LOCALAPPDATA).toBe(
      path.join(invocation.env.HOME ?? "", "AppData", "Local"),
    );
    expect(invocation.env.HOMEDRIVE).toBeUndefined();
    expect(invocation.env.HOMEPATH).toBeUndefined();
    expect(JSON.parse(invocation.copilotConfig ?? "{}")).toEqual({});
    expect(JSON.parse(invocation.copilotSettings ?? "{}")).toMatchObject({
      skillDirectories: [],
      disabledSkills: ["*", "customize-cloud-agent"],
      enabledPlugins: {},
      disableAllHooks: true,
    });
  });

  it("rejects CLI temp roots inside the review workspace before creating them", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);
    const repoTempRoot = path.join(harness.cwd, ".tmp", "diffwarden");

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          TMPDIR: repoTempRoot,
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("CLI temporary directory resolved inside"),
    });
    expect(existsSync(repoTempRoot)).toBe(false);
  });

  it("resolves relative CLI temp roots from the review cwd before workspace checks", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);
    const repoTempRoot = path.join(harness.cwd, ".tmp");

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          TMPDIR: ".tmp",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("CLI temporary directory resolved inside"),
    });
    expect(existsSync(repoTempRoot)).toBe(false);
  });

  it.each(["codex", "cursor", "gemini", "grok", "opencode"] as const)(
    "rejects repo-local temp roots for %s, whose working directory they would hold",
    async (engine) => {
      const harness = createHarness(engine);
      const reviewer = createReviewer(engine, harness.executable);

      await expect(
        createCliAdapter(engine).run({
          ...createInput(reviewer, harness),
          env: { ...harness.env, TMPDIR: ".tmp" },
        }),
      ).rejects.toMatchObject({
        code: "reviewer_failed",
        message: expect.stringContaining("temporary directory resolved inside the review"),
      });
    },
  );

  it("allows repo-local temp roots for CLI transports without isolated homes", async () => {
    const harness = createHarness("pi");
    const adapter = createCliAdapter("pi");
    const reviewer = createReviewer("pi", harness.executable);
    const repoTempRoot = path.join(harness.cwd, ".tmp");

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        TMPDIR: ".tmp",
      },
    });

    expect(output.text).toContain("pi first");
    expect(existsSync(repoTempRoot)).toBe(true);
  });

  it("rejects Copilot CLI preflight when PATH resolves to a repo-local executable", async () => {
    const harness = createHarness("copilot");
    const repoExecutable = path.join(harness.cwd, "copilot");
    writeFileSync(repoExecutable, fakeCliScript("copilot"), "utf8");
    chmodSync(repoExecutable, 0o755);
    const adapter = createCliAdapter("copilot");
    const reviewer = {
      id: "copilot",
      sdk: "copilot",
      transport: "cli",
      readonly: true,
    } satisfies ReviewReviewerConfig;

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          PATH: `${harness.cwd}${path.delimiter}${path.dirname(process.execPath)}`,
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot CLI executable resolved inside"),
    });
  });

  it("rejects Copilot CLI runs when the configured executable is inside the review workspace", async () => {
    const harness = createHarness("copilot");
    const repoExecutable = path.join(harness.cwd, "copilot");
    writeFileSync(repoExecutable, fakeCliScript("copilot"), "utf8");
    chmodSync(repoExecutable, 0o755);
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", repoExecutable);

    await expect(adapter.run(createInput(reviewer, harness))).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot CLI executable resolved inside"),
    });
  });

  it("isolates Copilot CLI preflight probes from ambient user state", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);
    const capturePath = path.join(path.dirname(harness.executable), "copilot-help-env.json");
    const userHome = path.join(harness.cwd, "ambient-home");

    await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_CAPTURE_COPILOT_HELP_ENV: capturePath,
        HOME: userHome,
        COPILOT_HOME: path.join(userHome, ".copilot"),
        COPILOT_ALLOW_ALL: "true",
        COPILOT_AUTO_UPDATE: "true",
        COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/unsafe",
        GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: "true",
        HOMEDRIVE: "C:",
        HOMEPATH: "\\Users\\unsafe",
        NODE_OPTIONS: "--require /repo/hook.js",
        NODE_PATH: "/repo/node_modules",
      },
    });

    const helpEnv = JSON.parse(readFileSync(capturePath, "utf8")) as Record<
      string,
      string | undefined
    >;
    expect(helpEnv.HOME).toContain("diffwarden-copilot-preflight-");
    expect(helpEnv.HOME).not.toBe(userHome);
    expect(helpEnv.USERPROFILE).toBe(helpEnv.HOME);
    expect(helpEnv.COPILOT_HOME).toBe(path.join(helpEnv.HOME ?? "", ".copilot"));
    expect(helpEnv.COPILOT_CACHE_HOME).toBe(path.join(helpEnv.HOME ?? "", ".cache", "copilot"));
    expect(helpEnv.GH_CONFIG_DIR).toBe(path.join(helpEnv.HOME ?? "", ".config", "gh"));
    expect(helpEnv.COPILOT_ALLOW_ALL).toBeUndefined();
    expect(helpEnv.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBeUndefined();
    expect(helpEnv.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS).toBeUndefined();
    expect(helpEnv.HOMEDRIVE).toBeUndefined();
    expect(helpEnv.HOMEPATH).toBeUndefined();
    expect(helpEnv.NODE_OPTIONS).toBeUndefined();
    expect(helpEnv.NODE_PATH).toBeUndefined();
    expect(helpEnv.COPILOT_AUTO_UPDATE).toBe("false");
    expect(helpEnv.COPILOT_OTEL_ENABLED).toBe("false");
    expect(helpEnv.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT).toBe("false");
    expect(helpEnv.TMPDIR).toContain("copilot-tool-output-temp");
    expect(helpEnv.TMP).toBe(helpEnv.TMPDIR);
    expect(helpEnv.TEMP).toBe(helpEnv.TMPDIR);
  });

  it("fails Copilot CLI preflight when the executable lacks prompt mode support", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_COPILOT_NO_PROMPT_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("-p"),
    });
  });

  it("fails Copilot CLI preflight when configured model and effort flags are unsupported", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable, {
      model: "gpt-test",
      effort: "minimal",
    });

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_COPILOT_NO_MODEL_EFFORT_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--model"),
    });
  });

  it("uses the remote-session opt-out older Copilot CLIs document", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);
    const env = { ...harness.env, DIFFWARDEN_FAKE_COPILOT_REMOTE_FLAG: "--no-remote" };

    await adapter.run({ ...createInput(reviewer, harness), env });

    expect(harness.readInvocation().args).toContain("--no-remote");
    expect(harness.readInvocation().args).not.toContain("--sync-session=off");
  });

  it("fails Copilot CLI preflight when no remote-session opt-out is documented", async () => {
    const harness = createHarness("copilot");
    await expect(
      createCliAdapter("copilot").preflight?.({
        cwd: harness.cwd,
        reviewer: createReviewer("copilot", harness.executable),
        readonly: true,
        env: { ...harness.env, DIFFWARDEN_FAKE_COPILOT_REMOTE_FLAG: "" },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("disable remote sessions"),
    });
  });

  it.each([
    [["low", "high", "max"], "max"],
    [["low", "high", "xhigh"], "xhigh"],
  ])("maps Copilot CLI max effort through catalog levels %j", async (levels, expected) => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot", {
      listCopilotModels: async () => [{ value: "gpt-test", supportedEffortLevels: levels }],
    });
    const reviewer = createReviewer("copilot", harness.executable, {
      model: "gpt-test",
      effort: "max",
    });

    const output = await adapter.run(createInput(reviewer, harness));

    const { args } = harness.readInvocation();
    expect(args[args.indexOf("--reasoning-effort") + 1]).toBe(expected);
    expect(output.metadata).toMatchObject({ requestedEffort: "max", resolvedEffort: expected });
  });

  it("reuses Copilot CLI policy preflight checks during prepared runs", async () => {
    const harness = createHarness("copilot");
    const failHelpMarker = path.join(harness.cwd, "fail-copilot-help");
    const env = {
      ...harness.env,
      DIFFWARDEN_FAIL_COPILOT_HELP_IF_MARKER: failHelpMarker,
    };
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env,
    });
    writeFileSync(failHelpMarker, "fail repeated help");

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      runContext: prepared?.runContext,
      env,
    });

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("fails Copilot CLI reviews when a non-recoverable session error arrives before review text", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_COPILOT_SESSION_ERROR_BEFORE_REVIEW: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("runtime failed before review"),
    });
  });

  it("allows Copilot CLI reviews when a recoverable permission error arrives before review text", async () => {
    const harness = createHarness("copilot");
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_COPILOT_SESSION_ERROR_BEFORE_REVIEW: "1",
        DIFFWARDEN_FAKE_COPILOT_SESSION_ERROR_TYPE: "permission",
      },
    });

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("rechecks Copilot CLI support for configured MCP disabling only when needed", async () => {
    const harness = createHarness("copilot");
    writeFileSync(
      path.join(harness.cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { local: { command: "node" } } }),
      "utf8",
    );
    const adapter = createCliAdapter("copilot");
    const reviewer = createReviewer("copilot", harness.executable);

    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        runContext: prepared?.runContext,
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--disable-mcp-server"),
    });
  });

  it("records adapter-default executable provenance when no executable is configured", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer: ReviewReviewerConfig = {
      id: "gemini",
      sdk: "gemini",
      transport: "cli",
      readonly: true,
    };

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    const output = await adapter.run(createInput(reviewer, harness));

    expect(preflight?.metadata).toMatchObject({
      executable: harness.executable,
      requestedExecutable: "gemini",
      executableSource: "adapter-default",
    });
    expect(preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "gemini-policy",
          status: "passed",
        }),
      ]),
    );
    expect(output.metadata).toMatchObject({
      executable: harness.executable,
      requestedExecutable: "gemini",
      executableSource: "adapter-default",
    });
  });

  it("runs Antigravity with the prompt-bearing print flag", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);

    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(output.text).toContain("antigravity text");
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "tool-restricted",
      antigravityToolPermission: "strict",
      antigravitySandbox: "enabled",
    });
    expect(invocation.args[0]).toBe("--print");
    expect(invocation.args[1]).toContain("Read the full Diffwarden review prompt from");
    expect(invocation.args[1]).toContain("antigravity-prompt.txt");
    expect(invocation.cwd).toContain("antigravity-prompt");
    expect(invocation.args).toEqual(
      expect.arrayContaining(["--sandbox", "--add-dir", harness.cwd]),
    );
    expect(invocation.args).not.toContain("--print-timeout");
    expect(invocation.args).not.toContain("review prompt");
    expect(invocation.env.HOME).toContain("diffwarden-cli-");
    const isolatedHome = invocation.env.HOME;
    if (isolatedHome === undefined) {
      throw new Error("Antigravity isolated HOME was not captured");
    }
    expect(invocation.env.USERPROFILE).toBe(isolatedHome);
    expect(invocation.env.HOMEDRIVE).toBeUndefined();
    expect(invocation.env.HOMEPATH).toBeUndefined();
    expect(invocation.env.XDG_CONFIG_HOME).toBe(path.join(isolatedHome, ".config"));
    expect(invocation.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    const settings = JSON.parse(invocation.antigravitySettings ?? "{}");
    expect(settings.permissions.deny).toEqual([...antigravityCliReviewDeniedPermissions]);
    expect(settings.permissions.allow).toEqual(["read_file(*)"]);
    expect(settings.trustedWorkspaces).toEqual(
      expect.arrayContaining([expect.stringContaining("diffwarden-cli-"), harness.cwd]),
    );
    expect(settings.trustedWorkspaces).not.toContain(isolatedHome);
    expect(path.relative(invocation.cwd, isolatedHome).startsWith("..")).toBe(true);
    expect(invocation.stdin).toBe("");
  });

  it("preflights Antigravity review policy support", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });

    expect(preflight?.metadata?.readonlyCapability).toBe("tool-restricted");
    expect(preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "antigravity-policy",
          status: "passed",
        }),
      ]),
    );
  });

  it("fails Antigravity preflight when the executable predates review policy support", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: { ...harness.env, DIFFWARDEN_FAKE_OLD_ANTIGRAVITY_VERSION: "1" },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("required review policy version"),
    });
  });

  it("refuses Antigravity reviews of a repository whose config agy would execute", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    mkdirSync(path.join(harness.cwd, ".agents"));
    writeFileSync(path.join(harness.cwd, ".agents", "hooks.json"), "{}");
    const refusal = {
      code: "reviewer_failed",
      message: expect.stringContaining(path.join(".agents", "hooks.json")),
    };

    await expect(
      adapter.preflight?.({ cwd: harness.cwd, reviewer, readonly: true, env: harness.env }),
    ).rejects.toMatchObject(refusal);
    // Added after preflight passed.
    await expect(
      adapter.run({ ...createInput(reviewer, harness), runContext: prepared?.runContext }),
    ).rejects.toMatchObject(refusal);
    expect(() => harness.readInvocation()).toThrow();
  });

  it.each([
    ["is signed out", "Error: not signed in; run 'antigravity login'", "missing_auth"],
    ["cannot check the login", "could not verify saved credentials: Post https://", undefined],
  ])("handles an Antigravity that %s", async (_name, status, code) => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const run = adapter.run({
      ...createInput(createReviewer("antigravity", harness.executable), harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_ANTIGRAVITY_VERSION: "1.5.28",
        DIFFWARDEN_FAKE_ANTIGRAVITY_LOGIN: status,
      },
    });

    if (code === undefined) {
      await expect(run).resolves.toMatchObject({ text: "antigravity text" });
    } else {
      await expect(run).rejects.toMatchObject({ code });
      expect(() => harness.readInvocation()).toThrow();
    }
  });

  it("checks extended Antigravity efforts against the executable's help", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const preflight = (effort: "off" | "max", offered: string) =>
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer: createReviewer("antigravity", harness.executable, { effort }),
        readonly: true,
        env: { ...harness.env, DIFFWARDEN_FAKE_ANTIGRAVITY_EFFORTS: offered },
      });

    await expect(preflight("max", "low|medium|high|max")).resolves.toBeDefined();
    await expect(preflight("off", "low|medium|high|max")).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("does not support none effort"),
    });
  });

  it("rechecks Antigravity review policy under the isolated run environment", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    const versionHomeCapturePath = path.join(harness.cwd, "antigravity-version-home.txt");

    await adapter.run({
      ...createInput(reviewer, harness),
      runContext: prepared?.runContext,
      env: {
        ...harness.env,
        DIFFWARDEN_ANTIGRAVITY_VERSION_HOME_CAPTURE_PATH: versionHomeCapturePath,
      },
    });

    expect(readFileSync(versionHomeCapturePath, "utf8")).toContain("antigravity-home");
  });

  it("summarizes the Antigravity transcript tail when debug output is requested", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);
    const env = { ...harness.env, DIFFWARDEN_FAKE_ANTIGRAVITY_TRANSCRIPT: "1" };

    const baseline = await adapter.run({ ...createInput(reviewer, harness), env });
    const baselineArgs = harness.readInvocation().args;

    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    const debugged = await adapter.run({
      ...createInput(reviewer, harness),
      env,
      debugOutput: {
        onChunk: (stream, text) => chunks.push({ stream, text }),
      },
    });
    const debugArgs = harness.readInvocation().args;

    // Zero invocation changes: the transcript tail is a filesystem probe, so
    // debug capture must never alter the argv (unknown agy flags are a paid
    // agent-run hazard, see antigravity-transcript.ts).
    expect(debugArgs.map((arg) => arg.replace(/diffwarden-cli-[A-Za-z0-9]+/g, "TMP"))).toEqual(
      baselineArgs.map((arg) => arg.replace(/diffwarden-cli-[A-Za-z0-9]+/g, "TMP")),
    );
    // Stdout parsing stays the source of truth for the review result.
    expect(debugged.text).toEqual(baseline.text);
    expect(baseline.metadata).not.toHaveProperty("debugOutputMode");
    expect(debugged.metadata).toMatchObject({ debugOutputMode: "event-summary" });

    const stdoutText = chunks
      .filter((chunk) => chunk.stream === "stdout")
      .map((chunk) => chunk.text)
      .join("");
    expect(stdoutText).toContain("inspecting the diff");
    expect(stdoutText).toContain("[tool_use view_file]");
    expect(stdoutText).toContain("[USER_INPUT 20 chars]");
    expect(stdoutText).toContain("[CHECKPOINT 20 chars]");
    expect(stdoutText).toContain("antigravity summary done");
    // The raw stdout passthrough (the review text itself) still flows.
    expect(stdoutText).toContain("antigravity text");
    // Thinking, the echoed prompt, and tool payloads never render.
    expect(stdoutText).not.toContain("secret reasoning");
    expect(stdoutText).not.toContain("echoed review prompt");
    expect(stdoutText).not.toContain("secret file contents");
    expect(stdoutText).not.toContain("secret path");
  });

  it("degrades Antigravity debug capture silently when the transcript never appears", async () => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable);

    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: {
        onChunk: (stream, text) => chunks.push({ stream, text }),
      },
    });

    // The review proceeds normally with only the raw stdout passthrough.
    expect(output.text).toContain("antigravity text");
    expect(output.metadata).toMatchObject({ debugOutputDropped: "transcript-unavailable" });
    expect(output.metadata).not.toHaveProperty("debugOutputMode");
    expect(chunks.map((chunk) => chunk.text).join("")).toBe("antigravity text");
  });

  it("runs Codex CLI in a temporary CODEX_HOME and reports the plain model", async () => {
    const harness = createHarness("codex");
    const reviewer = createReviewer("codex", harness.executable, {
      provider: "mock",
      model: "gpt-test",
    });

    const output = await createCliAdapter("codex").run(createInput(reviewer, harness));

    const codexHome = harness.readInvocation().env.CODEX_HOME ?? "";
    expect(codexHome).toContain("codex-home-");
    expect(existsSync(codexHome)).toBe(false);
    expect(output.metadata).toMatchObject({
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
    });
  });

  it.each([
    {
      name: "uses dedicated Codex exec flags when the CLI has them",
      help: "--web-search <MODE> --effort <LEVEL>",
      expected: ["exec", "--web-search", "disabled", "--effort", "high", "--json"],
    },
    {
      name: "keeps the -c form for Codex CLIs without the flags",
      help: "--sandbox --json",
      expected: ["-c", 'web_search="disabled"', "-c", 'model_reasoning_effort="high"', "exec"],
    },
  ])("$name, probing once", async ({ help, expected }) => {
    const harness = createHarness("codex");
    const adapter = createCliAdapter("codex");
    const input = createInput(
      createReviewer("codex", harness.executable, { effort: "high" }),
      harness,
    );
    const env = { ...harness.env, DIFFWARDEN_FAKE_CODEX_HELP: help };

    await Promise.all([adapter.run({ ...input, env }), adapter.run({ ...input, env })]);

    expect(harness.readInvocation().args.slice(0, expected.length)).toEqual(expected);
    const probes = readFileSync(`${harness.env.DIFFWARDEN_INVOCATION_PATH}.help`, "utf8");
    expect(probes).toBe("exec --help\n");
  });

  it("prefers provider-observed CLI metadata over deterministic request metadata", async () => {
    const harness = createHarness("codex");
    const adapter = createCliAdapter("codex");
    const reviewer = createReviewer("codex", harness.executable, {
      model: "requested-model",
      effort: "high",
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_RUNTIME_JSONL: JSON.stringify({
          type: "session_configured",
          model: "runtime-model",
          model_reasoning_effort: "medium",
        }),
      },
    });

    expect(output.metadata).toMatchObject({
      requestedModel: "requested-model",
      resolvedModel: "runtime-model",
      modelResolutionSource: "provider-init",
      requestedEffort: "high",
      resolvedEffort: "medium",
      effortResolutionSource: "provider-init",
    });
  });

  it("labels deterministic CLI metadata sourced from reviewer config", async () => {
    const harness = createHarness("codex");
    const adapter = createCliAdapter("codex");
    const reviewer = createReviewer("codex", harness.executable, {
      model: "configured-model",
      modelSource: "config",
      effort: "high",
      effortSource: "config",
    });

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    const output = await adapter.run(createInput(reviewer, harness));

    expect(preflight?.metadata).toMatchObject({
      requestedModel: "configured-model",
      resolvedModel: "configured-model",
      modelResolutionSource: "config",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "config",
    });
    expect(output.metadata).toMatchObject({
      requestedModel: "configured-model",
      resolvedModel: "configured-model",
      modelResolutionSource: "config",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "config",
    });
  });

  it("keeps explicit Droid CLI metadata ahead of local session settings", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const homeDir = path.join(harness.cwd, "home");
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const sessionDirectory = path.join(
      homeDir,
      ".factory",
      "sessions",
      realpathSync(harness.cwd).replace(/[:\\/]/g, "-"),
    );
    mkdirSync(sessionDirectory, { recursive: true });
    writeFileSync(
      path.join(sessionDirectory, `${sessionId}.settings.json`),
      JSON.stringify({
        model: "droid-session-model",
        reasoningEffort: "medium",
      }),
    );
    const reviewer = createReviewer("droid", harness.executable, {
      model: "configured-model",
      modelSource: "config",
      effort: "high",
      effortSource: "config",
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        HOME: homeDir,
        DIFFWARDEN_FAKE_DROID_SESSION_ID: sessionId,
      },
    });

    expect(output.metadata).toMatchObject({
      requestedModel: "configured-model",
      resolvedModel: "configured-model",
      modelResolutionSource: "config",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "config",
      droidSessionId: sessionId,
      droidSessionModel: "droid-session-model",
      droidSessionEffort: "medium",
    });
  });

  it("preflights and runs Droid CLI reviews with explicit read-only tool policy", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const env = {
      ...harness.env,
      DIFFWARDEN_FORBID_DROID_CWD: harness.cwd,
    };
    const reviewer = createReviewer("droid", harness.executable, {
      model: "claude-opus-4-8",
      effort: "minimal",
    });

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env,
    });
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env,
    });
    const invocation = harness.readInvocation();

    expect(preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "droid-policy",
          status: "passed",
        }),
        expect.objectContaining({
          name: "readonly",
          status: "passed",
        }),
      ]),
    );
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      readonlyCapability: "enforced",
      droidInteractionMode: "spec",
      droidAutonomyLevel: "default-readonly",
      droidToolPolicy: "allowlist",
      droidAllowedTools: [
        "read-cli",
        "glob-search-cli",
        "grep_tool_cli",
        "ls-cli",
        "exit-spec-mode",
      ],
      droidMissionMode: "disabled",
      droidLogGroupId: expect.stringMatching(/^diffwarden-droid-[0-9a-f-]{36}$/),
    });
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "exec",
        "--output-format",
        "json",
        "--use-spec",
        "--enabled-tools",
        droidCliReviewAllowedToolsArg(),
        "--spec-model",
        "claude-opus-4-8",
        "--spec-reasoning-effort",
        "low",
        "--log-group-id",
        expect.stringMatching(/^diffwarden-droid-[0-9a-f-]{36}$/),
      ]),
    );
    expect(invocation.args).not.toContain("--disabled-tools");
    expect(invocation.args).not.toContain("--auto");
    expect(invocation.args).not.toContain("--skip-permissions-unsafe");
    expect(invocation.args).not.toContain("--mission");
  });

  it("uses the renamed Droid allowlist flag, direct tools, and folder trust when offered", async () => {
    for (const [modern, directArgs] of [
      ["direct-only", ["--tool-execution-mode", "direct-only"]],
      ["no-direct-only", []],
    ] as const) {
      const harness = createHarness("droid");
      const adapter = createCliAdapter("droid");
      const reviewer = createReviewer("droid", harness.executable);
      mkdirSync(path.join(harness.cwd, ".factory"));
      writeFileSync(path.join(harness.cwd, ".factory", "hooks.json"), "{}");
      const env = {
        ...harness.env,
        HOME: path.join(harness.cwd, "home"),
        DIFFWARDEN_FAKE_MODERN_DROID: modern,
        DIFFWARDEN_FORBID_DROID_CWD: harness.cwd,
      };
      const input = { ...createInput(reviewer, harness), env };
      const prepared = await adapter.prepare?.(input);
      await adapter.run({ ...input, runContext: prepared?.runContext });
      const { args } = harness.readInvocation();

      const toolsIndex = args.indexOf("--only-tools");
      expect(args.slice(toolsIndex, toolsIndex + 2 + directArgs.length), modern).toEqual([
        "--only-tools",
        droidCliReviewAllowedToolsArg(),
        ...directArgs,
      ]);
      expect(args).not.toContain("--enabled-tools");
      expect(args).toContain("--require-folder-trust");
    }
  });

  it("refuses Droid CLI reviews that would execute repository configuration", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);
    mkdirSync(path.join(harness.cwd, ".factory"));
    writeFileSync(path.join(harness.cwd, ".factory", "mcp.json"), "{}");
    const input = {
      ...createInput(reviewer, harness),
      env: { ...harness.env, HOME: path.join(harness.cwd, "home") },
    };
    const refusal = {
      code: "missing_requirement",
      message: expect.stringContaining(path.join(".factory", "mcp.json")),
    };

    await expect(adapter.preflight?.(input)).rejects.toMatchObject(refusal);
    await expect(adapter.run(input)).rejects.toMatchObject(refusal);
    expect(() => harness.readInvocation()).toThrow();
  });

  it("passes max to Droid models that list it and xhigh to those that stop there", async () => {
    for (const [model, effort] of [
      ["claude-opus-4-6", "max"],
      ["gpt-5.5", "xhigh"],
      // Not in help: Droid resolves aliases itself, so nothing is known to lower it for.
      ["claude-opus-*", "max"],
    ] as const) {
      const harness = createHarness("droid");
      const adapter = createCliAdapter("droid");
      const reviewer = createReviewer("droid", harness.executable, { model, effort: "max" });
      const output = await adapter.run({
        ...createInput(reviewer, harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_DROID_MODELS_HELP: "1" },
      });
      const { args } = harness.readInvocation();
      expect(args[args.indexOf("--spec-model") + 1]).toBe(model);
      expect(args[args.indexOf("--spec-reasoning-effort") + 1], model).toBe(effort);
      expect(output.metadata).toMatchObject({ requestedEffort: "max", resolvedEffort: effort });
    }
  });

  it("does not require Droid model and effort flags for default CLI reviews", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_DROID_NO_MODEL_FLAGS_HELP: "1",
      },
    });

    expect(preflight?.checks).toContainEqual(
      expect.objectContaining({
        name: "droid-policy",
        status: "passed",
      }),
    );
  });

  it("omits Droid log group metadata when the executable lacks that optional flag", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_DROID_NO_LOG_GROUP_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--log-group-id");
    expect(output.metadata).not.toHaveProperty("droidLogGroupId");
  });

  it("accepts provider-qualified Droid CLI models when help lists bare model ids", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable, {
      provider: "factory",
      model: "claude-opus-4-8",
      effort: "high",
    });

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_DROID_MODELS_HELP: "1",
      },
    });

    expect(preflight?.checks).toContainEqual(
      expect.objectContaining({
        name: "droid-policy",
        status: "passed",
      }),
    );
  });

  it("rechecks prepared Droid CLI policy when model requirements change", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer: createReviewer("droid", harness.executable),
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_DROID_NO_MODEL_FLAGS_HELP: "1",
      },
    });
    const reviewer = createReviewer("droid", harness.executable, { model: "claude-opus-4-8" });

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        runContext: prepared?.runContext,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_DROID_NO_MODEL_FLAGS_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--spec-model"),
    });
  });

  it("rechecks prepared Droid CLI policy when review cwd changes", async () => {
    const harness = createHarness("droid");
    const markerPath = path.join(harness.cwd, "droid-list-tools.log");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_DROID_LIST_TOOLS_MARKER: markerPath,
      },
    });
    const otherCwd = path.join(harness.cwd, "other-workspace");
    mkdirSync(otherCwd);

    await adapter.run({
      ...createInput(reviewer, harness),
      cwd: otherCwd,
      target: {
        kind: "custom",
        repo_root: otherCwd,
        diff_command: "test diff",
        changed_files: ["file.ts"],
      },
      runContext: prepared?.runContext,
      env: {
        ...harness.env,
        DIFFWARDEN_DROID_LIST_TOOLS_MARKER: markerPath,
      },
    });

    const listToolRuns = readFileSync(markerPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(listToolRuns).toHaveLength(2);
    for (const args of listToolRuns) {
      expect(args[args.indexOf("--cwd") + 1]).toContain("diffwarden-droid-");
    }
  });

  it("prefers Claude Code auth for Claude CLI runs and strips API credentials", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, { model: "test-model" });

    await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        ANTHROPIC_API_KEY: "test-key",
        ANTHROPIC_AUTH_TOKEN: "test-token",
        CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(invocation.env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    // Setup tokens from `claude setup-token` must survive the credential strip
    // so delegated Claude Code auth can keep using them.
    expect(invocation.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "test-setup-token" });
  });

  it("passes the diffwarden contract via --system-prompt when the Claude CLI supports it", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      sdkOptions: { authMode: "api-key" },
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      systemPrompt: "stable diffwarden contract",
      env: {
        ...harness.env,
        ANTHROPIC_API_KEY: "test-key",
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    const flagIndex = invocation.args.indexOf("--system-prompt");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(invocation.args[flagIndex + 1]).toBe("stable diffwarden contract");
    expect(claudePrompt(invocation.stdin)).toBe("review prompt");
    expect(invocation.args).toContain("--bare");
    expect(output.metadata).toMatchObject({
      systemPromptMode: "system-prompt",
      bare: "true",
    });
  });

  it("concatenates the contract into stdin when the Claude CLI lacks --system-prompt", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      sdkOptions: { authMode: "api-key" },
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      systemPrompt: "stable diffwarden contract",
      env: {
        ...harness.env,
        ANTHROPIC_API_KEY: "test-key",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--system-prompt");
    expect(invocation.args).not.toContain("--bare");
    expect(claudePrompt(invocation.stdin)).toBe("stable diffwarden contract\n\nreview prompt");
    expect(output.metadata).toMatchObject({
      systemPromptMode: "concatenated",
      bare: "false",
    });
  });

  it("does not pass --bare for Claude Code delegated auth", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable);

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--bare");
    expect(output.metadata).toMatchObject({ bare: "false" });
    expect(output.metadata).not.toHaveProperty("systemPromptMode");
  });

  it("passes an explicit fallback model via --fallback-model when the Claude CLI supports it", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      model: "opus",
      fallbackModel: "sonnet",
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    const flagIndex = invocation.args.indexOf("--fallback-model");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(invocation.args[flagIndex + 1]).toBe("sonnet");
    expect(output.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "requested",
    });
  });

  it("derives a default sonnet fallback for non-sonnet Claude CLI models", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, { model: "opus" });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    const flagIndex = invocation.args.indexOf("--fallback-model");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(invocation.args[flagIndex + 1]).toBe("sonnet");
    expect(output.metadata).toMatchObject({
      fallbackModel: "sonnet",
      fallbackModelSource: "diffwarden-default",
    });
  });

  it("omits the fallback when the Claude CLI model is already sonnet", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, { model: "sonnet" });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--fallback-model");
    expect(output.metadata).not.toHaveProperty("fallbackModel");
    expect(output.metadata).not.toHaveProperty("fallbackModelDropped");
  });

  it("drops an explicit fallback with metadata when the Claude CLI lacks --fallback-model", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      model: "opus",
      fallbackModel: "sonnet",
    });

    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--fallback-model");
    expect(output.metadata).toMatchObject({ fallbackModelDropped: "cli-unsupported" });
    expect(output.metadata).not.toHaveProperty("fallbackModel");
  });

  it("silently skips the default fallback when the Claude CLI lacks --fallback-model", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, { model: "opus" });

    const output = await adapter.run(createInput(reviewer, harness));
    const invocation = harness.readInvocation();

    expect(invocation.args).not.toContain("--fallback-model");
    expect(output.metadata).not.toHaveProperty("fallbackModel");
    expect(output.metadata).not.toHaveProperty("fallbackModelDropped");
  });

  it("passes --max-budget-usd when the Claude CLI supports it", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      model: "sonnet",
      maxBudgetUsd: 2.5,
    });

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
      },
    });
    const invocation = harness.readInvocation();

    const flagIndex = invocation.args.indexOf("--max-budget-usd");
    expect(flagIndex).toBeGreaterThan(-1);
    expect(invocation.args[flagIndex + 1]).toBe("2.5");
    expect(output.metadata).toMatchObject({ maxBudgetUsd: "2.5" });
  });

  it("fails instead of silently dropping maxBudgetUsd on an old Claude CLI", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      model: "sonnet",
      maxBudgetUsd: 2.5,
    });

    await expect(adapter.run(createInput(reviewer, harness))).rejects.toThrow(
      "does not support --max-budget-usd",
    );
  });

  it("passes --max-turns to the Claude CLI though its help omits the flag", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, { maxTurns: 12 });

    const output = await adapter.run(createInput(reviewer, harness));
    const { args, env } = harness.readInvocation();

    expect(args[args.indexOf("--max-turns") + 1]).toBe("12");
    expect(output.metadata).toMatchObject({ maxTurns: "12" });
    expect(env).toMatchObject({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });

  it("explains a failed Claude CLI run from its result, not its exit code", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const run = (subtype: string) =>
      adapter.run({
        ...createInput(createReviewer("claude", harness.executable), harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_CLAUDE_ERROR: subtype },
      });

    await expect(run("error_max_budget_usd")).rejects.toThrow("maxBudgetUsd was exhausted");
    await expect(run("error_max_structured_output_retries")).resolves.toMatchObject({
      text: "",
      metadata: { fallbackReason: "error_max_structured_output_retries" },
    });
  });

  it("kills a Claude CLI run that offers a tool outside the policy", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");

    await expect(
      adapter.run({
        ...createInput(createReviewer("claude", harness.executable), harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_CLAUDE_TOOLS: "Read,Bash" },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Bash"),
    });
  });

  it("fails Claude CLI preflight when the executable cannot confine reads", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer: createReviewer("claude", harness.executable),
        readonly: true,
        env: { ...harness.env, DIFFWARDEN_FAKE_CLAUDE_VERSION: "2.1.256" },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("too old to confine a review"),
    });
  });

  it("fails Claude CLI preflight when the executable lacks review policy flags", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_CLAUDE_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--allowedTools"),
    });
  });

  it("checks Claude CLI policy flags during direct API key runs", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      sdkOptions: { authMode: "api-key" },
    });

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          ANTHROPIC_API_KEY: "test-key",
          DIFFWARDEN_FAKE_OLD_CLAUDE_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--allowedTools"),
    });
  });

  it("fails Gemini CLI preflight when the executable lacks review policy flags", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GEMINI_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--admin-policy"),
    });
  });

  it("does not treat Gemini --admin-policy help text as --policy support", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_GEMINI_ADMIN_POLICY_ONLY: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--policy"),
    });
  });

  it("isolates Gemini CLI trust state during preflight policy checks", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    const preflight = await adapter.preflight?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: {
        ...harness.env,
        DIFFWARDEN_FAIL_ON_TRUSTED_GEMINI_HELP: "1",
        [geminiCliTrustWorkspaceEnvVar]: "true",
      },
    });

    expect(preflight?.checks).toContainEqual(
      expect.objectContaining({
        name: "gemini-policy",
        status: "passed",
      }),
    );
  });

  it("checks Gemini CLI policy flags during direct runs", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GEMINI_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--admin-policy"),
    });
  });

  it("fails Droid CLI preflight when the executable lacks review policy flags", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_DROID_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--enabled-tools"),
    });
  });

  it("checks Droid CLI policy flags during direct runs", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_DROID_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--enabled-tools"),
    });
  });

  it("fails Droid CLI preflight when the executable exposes unexpected review tools", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_DROID_BAD_TOOLS: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("tool allowlist"),
    });
  });

  it("fails Droid CLI preflight when Droid rejects the requested model", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable, { model: "missing-model" });

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_DROID_MODELS_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: "Droid executable does not accept requested model: missing-model.",
    });
  });

  it("fails Droid CLI preflight when the requested effort is unsupported", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable, {
      model: "gpt-5.4-mini",
      effort: "minimal",
    });

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_DROID_MODELS_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("does not support reasoning effort low"),
    });
  });

  it("fails Grok CLI preflight when the executable lacks review policy flags", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GROK_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--tools"),
    });
  });

  it("checks Grok CLI policy flags during direct runs", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GROK_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--tools"),
    });
  });

  it("reuses Gemini CLI policy preflight checks during prepared runs", async () => {
    const harness = createHarness("gemini");
    const failHelpMarker = path.join(harness.cwd, "fail-gemini-help");
    const env = {
      ...harness.env,
      DIFFWARDEN_FAIL_GEMINI_HELP_IF_MARKER: failHelpMarker,
    };
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env,
    });
    expect(Object.isFrozen(prepared?.runContext)).toBe(true);
    expect(prepared?.runContext).not.toHaveProperty("executableIdentity");
    writeFileSync(failHelpMarker, "fail repeated help");

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      runContext: prepared?.runContext,
      env,
    });

    expect(output.text).toContain("gemini text");
  });

  it("rechecks Gemini CLI policy flags when the prepared run environment changes", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        runContext: prepared?.runContext,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GEMINI_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--admin-policy"),
    });
  });

  it("rechecks Gemini CLI policy flags when the prepared executable changes", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);
    const prepared = await adapter.prepare?.({
      cwd: harness.cwd,
      reviewer,
      readonly: true,
      env: harness.env,
    });
    writeFileSync(harness.executable, `${fakeCliScript("gemini")}\n// changed after prepare\n`);
    chmodSync(harness.executable, 0o755);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        runContext: prepared?.runContext,
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GEMINI_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--admin-policy"),
    });
  });

  it("does not trust caller-supplied Gemini run contexts as policy preflight proof", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        runContext: {
          kind: "cli",
          requestedExecutable: harness.executable,
          resolvedExecutable: harness.executable,
          policyChecks: ["gemini"],
        },
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_OLD_GEMINI_HELP: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("--admin-policy"),
    });
  });

  it("can force Claude API key auth for Claude CLI runs", async () => {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      model: "test-model",
      sdkOptions: { authMode: "api-key" },
    });

    await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        ...harness.env,
        ANTHROPIC_API_KEY: "test-key",
      },
    });
    const invocation = harness.readInvocation();

    expect(invocation.env).toMatchObject({ ANTHROPIC_API_KEY: "test-key" });
  });

  it("fails preflight when the configured executable is missing", async () => {
    root = mkdtempSync(path.join(tmpdir(), "diffwarden-cli-adapter-"));
    const adapter = createCliAdapter("gemini");
    const missing = path.join(root, "missing-gemini");

    await expect(
      adapter.preflight?.({
        cwd: root,
        reviewer: createReviewer("gemini", missing),
        readonly: true,
        env: { PATH: "" },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("CLI executable not found"),
    });
  });

  it("does not use process PATH when preflight receives an isolated env", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", "gemini");

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: "CLI executable not found: gemini",
    });
  });

  it("spawns the same executable path that preflight resolves from PATH", async () => {
    const harness = createHarness("gemini");
    const safeBin = path.join(harness.cwd, "safe-bin");
    mkdirSync(safeBin);
    const safeExecutable = path.join(safeBin, "gemini");
    writeFileSync(safeExecutable, fakeCliScript("gemini"), "utf8");
    chmodSync(safeExecutable, 0o755);
    writeFileSync(
      path.join(harness.cwd, "gemini"),
      "#!/bin/sh\necho shadow executable should not run >&2\nexit 99\n",
    );
    chmodSync(path.join(harness.cwd, "gemini"), 0o755);
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", "gemini");

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: {
        PATH: `${path.delimiter}${safeBin}${path.delimiter}${path.dirname(process.execPath)}`,
        DIFFWARDEN_FAKE_CLI: "gemini",
        DIFFWARDEN_INVOCATION_PATH: path.join(harness.cwd, "gemini-invocation.json"),
      },
    });

    expect(output.text).toContain("gemini text");
    expect(output.metadata?.executable).toBe(safeExecutable);
  });

  it("classifies CLI auth failures as missing auth", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);

    await expect(
      adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_EXIT_AUTH: "1",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      message: expect.stringContaining("authentication"),
    });
  });

  it("tells Pi to ignore repository configuration and probes it outside the repository", async () => {
    const harness = createHarness("pi");
    const adapter = createCliAdapter("pi");
    const reviewer = createReviewer("pi", harness.executable, {
      effort: "max",
      provider: "azure-openai-responses",
      model: "gpt-test",
    });
    mkdirSync(path.join(harness.cwd, ".pi"));
    writeFileSync(path.join(harness.cwd, ".pi", "settings.json"), "{}");
    const env = { ...harness.env, DIFFWARDEN_FORBID_PI_PROBE_CWD: harness.cwd };
    const input = { ...createInput(reviewer, harness), env };

    for (const [version, provider] of [
      ["1.11.0", "azure"],
      ["1.0.2", "azure-openai-responses"],
    ]) {
      const versioned = { ...input, env: { ...env, DIFFWARDEN_FAKE_PI_VERSION: version } };
      const prepared = await adapter.prepare?.(versioned);
      for (const runContext of [prepared?.runContext, undefined]) {
        await adapter.run({ ...versioned, runContext });
        const { args } = harness.readInvocation();
        expect(args).toContain("--no-approve");
        expect(args[args.indexOf("--thinking") + 1]).toBe("max");
        expect(args[args.indexOf("--model") + 1]).toBe(`${provider}/gpt-test`);
      }
    }
  });

  it("runs relative executables although the CLI starts in another directory", async () => {
    for (const engine of ["droid", "pi"] as const) {
      const harness = createHarness(engine);
      const adapter = createCliAdapter(engine);
      const relative = path.relative(process.cwd(), harness.executable);
      const executable = relative.startsWith(".") ? relative : `./${relative}`;
      const input = createInput(createReviewer(engine, executable), harness);

      const prepared = await adapter.prepare?.(input);
      const output = await adapter.run({ ...input, runContext: prepared?.runContext });
      expect(output.metadata?.executable, engine).toBe(harness.executable);
    }
  });

  it("refuses repository configuration that an old Pi would load", async () => {
    for (const name of ["settings.json", "SYSTEM.md", "APPEND_SYSTEM.md"]) {
      const harness = createHarness("pi");
      const adapter = createCliAdapter("pi");
      const reviewer = createReviewer("pi", harness.executable, { effort: "max" });
      const env = { ...harness.env, DIFFWARDEN_FAKE_OLD_PI: "1" };
      const input = { ...createInput(reviewer, harness), env };

      const prepared = await adapter.prepare?.(input);
      const output = await adapter.run({ ...input, runContext: prepared?.runContext });
      const { args } = harness.readInvocation();
      expect(args).not.toContain("--no-approve");
      expect(args[args.indexOf("--thinking") + 1]).toBe("xhigh");
      expect(output.metadata).toMatchObject({ requestedEffort: "max", resolvedEffort: "xhigh" });

      mkdirSync(path.join(harness.cwd, ".pi"));
      writeFileSync(path.join(harness.cwd, ".pi", name), "{}");
      const refusal = { code: "missing_requirement", message: expect.stringContaining(name) };
      await expect(adapter.prepare?.(input)).rejects.toMatchObject(refusal);
      await expect(
        adapter.run({ ...input, runContext: prepared?.runContext }),
      ).rejects.toMatchObject(refusal);
    }
  });

  it("reports the real Droid failure instead of the folder trust notice", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const env = { ...harness.env, DIFFWARDEN_FAKE_DROID_NOTICE_EXIT: "1" };

    await expect(
      adapter.run({
        ...createInput(createReviewer("droid", harness.executable), harness),
        env,
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      message: expect.not.stringContaining("trustedFolders"),
    });
  });

  it("reaps CLI processes after abort", async () => {
    const harness = createHarness("gemini");
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable);
    const abortController = new AbortController();
    const run = adapter.run({
      ...createInput(reviewer, harness),
      signal: abortController.signal,
      env: {
        ...harness.env,
        DIFFWARDEN_FAKE_HANG: "1",
      },
    });
    // Observe the run promise up front. Under heavy parallel load the fake CLI
    // can be slow to start, so waitForInvocation may throw before we abort;
    // without an attached handler the eventual rejection would surface as an
    // unhandled rejection, and the spawned process would outlive the test.
    const runOutcome = run.then(
      () => undefined,
      (error: unknown) => error,
    );

    try {
      await waitForInvocation(harness);
      const pid = harness.readInvocation().pid;
      abortController.abort(new Error("test abort"));

      await expect(run).rejects.toMatchObject({
        code: "reviewer_failed",
        message: expect.stringContaining("reviewer aborted"),
      });
      expect(isProcessAlive(pid)).toBe(false);
    } finally {
      // Guarantee the child is signalled and reaped before afterEach deletes
      // the harness directory, even if the assertions above threw.
      abortController.abort(new Error("test cleanup"));
      await runOutcome;
    }
  });

  it.each([
    ["model", { model: "test-model" }],
    ["effort", { effort: "high" }],
  ] as const)("accepts supported Antigravity %s overrides", async (_name, extra) => {
    const harness = createHarness("antigravity");
    const adapter = createCliAdapter("antigravity");
    const reviewer = createReviewer("antigravity", harness.executable, extra);

    await expect(
      adapter.preflight?.({
        cwd: harness.cwd,
        reviewer,
        readonly: true,
        env: harness.env,
      }),
    ).resolves.toMatchObject({
      metadata: { transport: "cli", ...extra },
    });
  });
});

describe("cli adapter debug output capture", () => {
  it("forwards raw child process output to the opt-in debug callback", async () => {
    const harness = createHarness("gemini");
    (harness.env as NodeJS.ProcessEnv)[geminiCliTrustWorkspaceEnvVar] = "true";
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable, { model: "test-model" });

    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: {
        onChunk: (stream, text) => chunks.push({ stream, text }),
      },
    });

    const stdoutText = chunks
      .filter((chunk) => chunk.stream === "stdout")
      .map((chunk) => chunk.text)
      .join("");
    expect(stdoutText).toContain("gemini text");
    // The callback observes the same bytes the buffered result parses.
    expect(output.text).toContain("gemini text");
  });

  it("does not invoke any capture path when debugOutput is absent", async () => {
    const harness = createHarness("gemini");
    (harness.env as NodeJS.ProcessEnv)[geminiCliTrustWorkspaceEnvVar] = "true";
    const adapter = createCliAdapter("gemini");
    const reviewer = createReviewer("gemini", harness.executable, { model: "test-model" });

    const output = await adapter.run(createInput(reviewer, harness));
    expect(output.text).toContain("gemini text");
  });
});

describe("cli adapter streaming debug output", () => {
  function collectChunks() {
    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    return {
      chunks,
      onChunk: (stream: "stdout" | "stderr", text: string) => chunks.push({ stream, text }),
      stdoutText: () =>
        chunks
          .filter((chunk) => chunk.stream === "stdout")
          .map((chunk) => chunk.text)
          .join(""),
    };
  }

  function claudeStreamSetup() {
    const harness = createHarness("claude");
    const adapter = createCliAdapter("claude");
    const reviewer = createReviewer("claude", harness.executable, {
      sdkOptions: { authMode: "api-key" },
    });
    const env = {
      ...harness.env,
      ANTHROPIC_API_KEY: "test-key",
      DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP: "1",
    };
    return { harness, adapter, reviewer, env };
  }

  it("summarizes Claude's stream the same way with and without a live consumer", async () => {
    for (const streaming of [true, false]) {
      const { harness, adapter, reviewer, env } = claudeStreamSetup();
      const capture = collectChunks();

      const output = await adapter.run({
        ...createInput(reviewer, harness),
        env,
        debugOutput: { onChunk: capture.onChunk, streaming },
      });
      const { args } = harness.readInvocation();

      expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
      expect(args).toContain("--verbose");
      expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
      expect(output.metadata?.debugStreamMode).toBe(streaming ? "stream-json" : undefined);
      // The artifact parses from the extracted terminal result event.
      expect(output.structured).toMatchObject({ overall_explanation: "claude ok" });
      // Debug chunks are compact event summaries, with reasoning excluded.
      const stdoutText = capture.stdoutText();
      expect(stdoutText).toContain("[system:init]");
      expect(stdoutText).toContain("claude streaming");
      expect(stdoutText).toContain("[result:success turns=2 duration_ms=5]");
      expect(stdoutText).not.toContain("secret reasoning");
      rmSync(path.dirname(harness.cwd), { force: true, recursive: true });
    }
  });

  it("switches Droid to stream-json output when the probe confirms support", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);
    const capture = collectChunks();

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk, streaming: true },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    expect(invocation.args[formatIndex + 1]).toBe("stream-json");
    expect(output.metadata).toMatchObject({ debugStreamMode: "stream-json" });
    // The artifact parses from the completion event mapped onto the json envelope.
    expect(output.text).toContain("droid text");
    const stdoutText = capture.stdoutText();
    expect(stdoutText).toContain("[system:init]");
    expect(stdoutText).toContain("[user message");
    expect(stdoutText).toContain("droid streaming");
    expect(stdoutText).toContain("[completion turns=1 duration_ms=4]");
    expect(stdoutText).not.toContain("secret reasoning");
  });

  it("keeps the Droid invocation on json output when capture is not streaming", async () => {
    const harness = createHarness("droid");
    const adapter = createCliAdapter("droid");
    const reviewer = createReviewer("droid", harness.executable);
    const capture = collectChunks();

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    expect(invocation.args[formatIndex + 1]).toBe("json");
    expect(invocation.args).not.toContain("stream-json");
    expect(output.metadata).not.toHaveProperty("debugStreamMode");
    expect(output.text).toContain("droid text");
  });

  it("switches Cursor to stream-json output when the help probe confirms support", async () => {
    const harness = createHarness("cursor");
    const adapter = createCliAdapter("cursor");
    const reviewer = createReviewer("cursor", harness.executable);
    const capture = collectChunks();

    const baseline = await adapter.run(createInput(reviewer, harness));
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk, streaming: true },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    expect(invocation.args[formatIndex + 1]).toBe("stream-json");
    // Never passed: it adds text-delta events that would double-print.
    expect(invocation.args).not.toContain("--stream-partial-output");
    expect(output.metadata).toMatchObject({
      debugStreamMode: "stream-json",
      debugOutputMode: "event-summary",
    });
    // The artifact parses from the extracted terminal result event exactly as
    // in json mode (the result event is byte-shape-identical to json stdout).
    expect(output.text).toBe(baseline.text);
    expect(output.text).toContain("cursor text");
    // system:init carries session_id/model, so the full-transcript runtime
    // metadata extraction works as in claude's stream mode.
    expect(output.metadata).toMatchObject({ resolvedModel: "cursor-test-model" });
    const stdoutText = capture.stdoutText();
    expect(stdoutText).toContain("[system:init]");
    // The echoed review prompt reduces to a size marker, never re-rendered.
    expect(stdoutText).toMatch(/\[user message \d+ chars\]/);
    expect(stdoutText).not.toContain("review prompt");
    expect(stdoutText).toContain("cursor streaming");
    expect(stdoutText).toContain("[tool_call]");
    expect(stdoutText).toContain("[result:success duration_ms=12]");
    // Top-level thinking deltas drop entirely, not one [thinking] per delta.
    expect(stdoutText).not.toContain("[thinking]");
    expect(stdoutText).not.toContain("secret reasoning");
  });

  // A trusted workspace runs the repository's own hooks and language server, so the CLI must
  // start somewhere else and only receive the repository as an additional directory.
  it("starts Cursor outside the reviewed repository", async () => {
    const harness = createHarness("cursor");

    await createCliAdapter("cursor").run(
      createInput(createReviewer("cursor", harness.executable), harness),
    );

    const { args, cwd, env } = harness.readInvocation();
    const workspace = args[args.indexOf("--workspace") + 1] ?? "";
    expect(args[args.indexOf("--add-dir") + 1]).toBe(harness.cwd);
    expect(path.basename(cwd)).toBe("cursor-workspace");
    expect(path.relative(harness.cwd, workspace)).toMatch(/^\.\./);
    expect(env.CURSOR_DATA_DIR).toBe(path.join(path.dirname(workspace), "cursor-data"));
    expect(existsSync(workspace)).toBe(false);
  });

  it("refuses to stage the Cursor workspace inside the reviewed repository", async () => {
    const harness = createHarness("cursor");

    await expect(
      createCliAdapter("cursor").run({
        ...createInput(createReviewer("cursor", harness.executable), harness),
        env: { ...harness.env, TMPDIR: path.join(harness.cwd, "tmp") },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("temporary directory resolved inside"),
    });
  });

  it.skipIf(process.platform === "win32")(
    "ends helper processes that Cursor leaves running",
    async () => {
      const harness = createHarness("cursor");
      const pidPath = path.join(harness.cwd, "worker.pid");

      await createCliAdapter("cursor").run({
        ...createInput(createReviewer("cursor", harness.executable), harness),
        env: { ...harness.env, DIFFWARDEN_FAKE_CURSOR_WORKER_PID: pidPath },
      });

      const pid = Number(readFileSync(pidPath, "utf8"));
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    },
  );

  it("tells Cursor CLI users how to choose an effort variant", async () => {
    const harness = createHarness("cursor");
    const reviewer = createReviewer("cursor", harness.executable, { effort: "high" });

    await expect(
      createCliAdapter("cursor").run(createInput(reviewer, harness)),
    ).rejects.toMatchObject({
      code: "invalid_cli",
      message: expect.stringContaining("cursor-agent models"),
    });
  });

  it("keeps the Cursor invocation byte-identical when capture is not streaming", async () => {
    const harness = createHarness("cursor");
    const adapter = createCliAdapter("cursor");
    const reviewer = createReviewer("cursor", harness.executable);
    const capture = collectChunks();
    // Each run gets its own temporary workspace; everything else must match.
    const stableArgs = (args: string[]) =>
      args.map((arg) => arg.replace(/diffwarden-cli-[^/\\]+(?=[/\\]cursor-workspace$)/, "TMP"));

    await adapter.run(createInput(reviewer, harness));
    const baselineArgs = stableArgs(harness.readInvocation().args);
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk },
    });
    const invocation = harness.readInvocation();

    // Without both --ndjson and --debug-reviewer-output (streaming unset) the
    // invocation is byte-identical to a run without any debug capture.
    expect(stableArgs(invocation.args)).toEqual(baselineArgs);
    expect(invocation.args[invocation.args.indexOf("--output-format") + 1]).toBe("json");
    expect(output.metadata).not.toHaveProperty("debugStreamMode");
    expect(output.metadata).not.toHaveProperty("debugOutputMode");
    expect(output.text).toContain("cursor text");
    // Raw passthrough: the callback sees the buffered json output unmodified.
    expect(capture.stdoutText()).toContain('"result"');
  });

  it.each([
    ["help lacks stream-json", { DIFFWARDEN_FAKE_CURSOR_NO_STREAM_JSON: "1" }],
    ["help probe fails", { DIFFWARDEN_FAKE_CURSOR_HELP_FAIL: "1" }],
  ])("degrades Cursor streaming to json output, failing closed (%s)", async (_name, extraEnv) => {
    const harness = createHarness("cursor");
    const adapter = createCliAdapter("cursor");
    const reviewer = createReviewer("cursor", harness.executable);
    const capture = collectChunks();

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: { ...harness.env, ...extraEnv },
      debugOutput: { onChunk: capture.onChunk, streaming: true },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    expect(invocation.args[formatIndex + 1]).toBe("json");
    expect(output.metadata).toMatchObject({ debugStreamModeDropped: "cli-unsupported" });
    // The artifact still parses via the verified json mode.
    expect(output.text).toContain("cursor text");
  });

  it("switches Grok to streaming-json output when the help probe confirms support", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);
    const capture = collectChunks();

    const baseline = await adapter.run(createInput(reviewer, harness));
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk, streaming: true },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    // Grok's flag value is streaming-json, NOT claude's stream-json.
    expect(invocation.args[formatIndex + 1]).toBe("streaming-json");
    expect(output.metadata).toMatchObject({
      debugStreamMode: "streaming-json",
      debugOutputMode: "event-summary",
    });
    // The artifact parses from the synthesized json envelope (end event
    // fields plus concatenated text deltas) identically to json mode.
    expect(output.text).toBe(baseline.text);
    expect(output.text).toContain("grok text");
    // The end event carries the same modelUsage as json mode, so runtime
    // metadata extraction is unchanged.
    expect(output.metadata).toMatchObject({ resolvedModel: "grok-test-model" });
    const stdoutChunks = capture.chunks
      .filter((chunk) => chunk.stream === "stdout")
      .map((chunk) => chunk.text);
    // Token-level text deltas coalesce into per-turn blocks — never one
    // debug event per token.
    expect(stdoutChunks).toContain("I'll read the files.\n");
    expect(stdoutChunks).toContain("grok text\n");
    expect(stdoutChunks).not.toContain("I'll\n");
    const stdoutText = capture.stdoutText();
    expect(stdoutText).toContain("[end:EndTurn turns=2]");
    // Verbatim reasoning (thought deltas) never renders.
    expect(stdoutText).not.toContain("secret");
    expect(stdoutText).not.toContain("hidden");
  });

  it("keeps the Grok invocation byte-identical when capture is not streaming", async () => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);
    const capture = collectChunks();

    await adapter.run(createInput(reviewer, harness));
    const baselineArgs = harness.readInvocation().args;
    const output = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: { onChunk: capture.onChunk },
    });
    const invocation = harness.readInvocation();

    // Without both --ndjson and --debug-reviewer-output (streaming unset) the
    // invocation is byte-identical to a run without any debug capture, modulo
    // the per-run temp dir embedded in the --prompt-file path.
    const maskTempDir = (args: string[]) =>
      args.map((arg) => arg.replace(/diffwarden-cli-[A-Za-z0-9]+/g, "diffwarden-cli-TMP"));
    expect(maskTempDir(invocation.args)).toEqual(maskTempDir(baselineArgs));
    expect(invocation.args[invocation.args.indexOf("--output-format") + 1]).toBe("json");
    expect(output.metadata).not.toHaveProperty("debugStreamMode");
    expect(output.metadata).not.toHaveProperty("debugOutputMode");
    expect(output.text).toContain("grok text");
    // Raw passthrough: the callback sees the buffered json output unmodified.
    expect(capture.stdoutText()).toContain('"text"');
  });

  it.each([
    ["help lacks streaming-json", "1"],
    ["help enumerates only the claude-spelled stream-json", "claude-spelling"],
  ])("degrades Grok streaming to json output, failing closed (%s)", async (_name, variant) => {
    const harness = createHarness("grok");
    const adapter = createCliAdapter("grok");
    const reviewer = createReviewer("grok", harness.executable);
    const capture = collectChunks();

    const output = await adapter.run({
      ...createInput(reviewer, harness),
      env: { ...harness.env, DIFFWARDEN_FAKE_GROK_NO_STREAMING_JSON: variant },
      debugOutput: { onChunk: capture.onChunk, streaming: true },
    });
    const invocation = harness.readInvocation();

    const formatIndex = invocation.args.indexOf("--output-format");
    expect(invocation.args[formatIndex + 1]).toBe("json");
    expect(output.metadata).toMatchObject({ debugStreamModeDropped: "cli-unsupported" });
    // The artifact still parses via the verified json mode.
    expect(output.text).toContain("grok text");
  });

  it.each([
    ["canonical wording", "1"],
    ["alternative wording", "alt"],
  ])(
    "degrades Droid streaming to json when the probe rejects stream-json (%s)",
    async (_name, variant) => {
      const harness = createHarness("droid");
      const adapter = createCliAdapter("droid");
      const reviewer = createReviewer("droid", harness.executable);
      const capture = collectChunks();

      const output = await adapter.run({
        ...createInput(reviewer, harness),
        env: {
          ...harness.env,
          DIFFWARDEN_FAKE_DROID_NO_STREAM_JSON: variant,
        },
        debugOutput: { onChunk: capture.onChunk, streaming: true },
      });
      const invocation = harness.readInvocation();

      const formatIndex = invocation.args.indexOf("--output-format");
      expect(invocation.args[formatIndex + 1]).toBe("json");
      expect(output.metadata).toMatchObject({ debugStreamModeDropped: "cli-unsupported" });
      expect(output.text).toContain("droid text");
    },
  );
});

describe("cli adapter always-JSONL debug summaries", () => {
  /** Random per-run path segments (temp dirs, generated agent ids) masked out. */
  function normalizedArgs(args: string[]): string[] {
    return args.map((arg) =>
      arg
        .replace(/diffwarden-cli-[A-Za-z0-9]+/g, "diffwarden-cli-TMP")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID"),
    );
  }

  /**
   * Runs the same adapter twice — without and with the debug callback — and
   * enforces the AUR-688 contract: zero invocation changes and byte-identical
   * review output either way, with summaries only on the debug run.
   */
  async function runWithAndWithoutDebug(engine: CliEngine) {
    const harness = createHarness(engine);
    const adapter = createCliAdapter(engine);
    const reviewer = createReviewer(engine, harness.executable);

    const baseline = await adapter.run(createInput(reviewer, harness));
    const baselineArgs = harness.readInvocation().args;

    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
    const debugged = await adapter.run({
      ...createInput(reviewer, harness),
      debugOutput: {
        onChunk: (stream, text) => chunks.push({ stream, text }),
      },
    });
    const debugArgs = harness.readInvocation().args;

    // Zero invocation changes: debug output must never alter the argv.
    expect(normalizedArgs(debugArgs)).toEqual(normalizedArgs(baselineArgs));
    // The parsed review result is identical with and without debug capture.
    expect(debugged.structured).toEqual(baseline.structured);
    expect(debugged.text).toEqual(baseline.text);
    // Summaries are flagged in metadata only when they are in effect.
    expect(baseline.metadata).not.toHaveProperty("debugOutputMode");
    expect(debugged.metadata).toMatchObject({ debugOutputMode: "event-summary" });

    const stdoutText = chunks
      .filter((chunk) => chunk.stream === "stdout")
      .map((chunk) => chunk.text)
      .join("");
    // Compact summaries, never the raw JSONL envelope.
    expect(stdoutText).not.toContain('"type"');
    return { baseline, debugged, stdoutText };
  }

  it("summarizes Codex debug output, deduping item updates and excluding reasoning", async () => {
    const { stdoutText } = await runWithAndWithoutDebug("codex");

    expect(stdoutText).toContain("[thread.started]");
    expect(stdoutText).toContain("[turn.started]");
    expect(stdoutText).toContain("[command_execution 20 chars]");
    expect(stdoutText).toContain("codex streaming");
    expect(stdoutText).toContain("[turn.completed]");
    // item.updated payloads render once, at item.completed.
    expect(stdoutText).not.toContain("partial answer");
    // reasoning items and command output never render.
    expect(stdoutText).not.toContain("secret reasoning");
    expect(stdoutText).not.toContain("secret file contents");
  });

  it("summarizes OpenCode debug output from part-nested payloads", async () => {
    const { stdoutText } = await runWithAndWithoutDebug("opencode");

    expect(stdoutText).toContain("[step_start]");
    expect(stdoutText).toContain("[tool_use grep] [input 18 chars] [output 20 chars]");
    expect(stdoutText).toContain("opencode first");
    expect(stdoutText).toContain("opencode second");
    expect(stdoutText).toContain("[step_finish reason=stop]");
    expect(stdoutText).not.toContain("secret reasoning");
    expect(stdoutText).not.toContain("secret file contents");
  });

  it("summarizes Copilot debug output with the strict assistant.message allowlist", async () => {
    const { stdoutText } = await runWithAndWithoutDebug("copilot");

    expect(stdoutText).toContain("[session.started]");
    expect(stdoutText).toContain("copilot streaming\n[tool_use grep]");
    // The legacy assistant event renders as a payload-free marker.
    expect(stdoutText).toContain("[assistant]");
    // message_delta events are skipped entirely (duplication hazard).
    expect(stdoutText).not.toContain("secret partial");
    // Embedded ids never render.
    expect(stdoutText).not.toContain("sess-1");
    expect(stdoutText).not.toContain("req-1");
    expect(stdoutText).not.toContain("call-1");
  });

  it("summarizes Pi debug output without message_update or payload echoes", async () => {
    const { stdoutText } = await runWithAndWithoutDebug("pi");

    expect(stdoutText).toContain("[agent_start]");
    expect(stdoutText).toMatch(/\[user message \d+ chars\]/);
    expect(stdoutText).toMatch(/\[toolResult message \d+ chars\]/);
    expect(stdoutText).toContain("[tool_execution_start read]");
    expect(stdoutText).toContain("pi first");
    expect(stdoutText).toContain("pi second");
    expect(stdoutText).toContain("[agent_end]");
    // message_update re-embeds the full message and is dropped outright.
    expect(stdoutText).not.toContain("partial answer");
    expect(stdoutText).not.toContain("secret reasoning");
    // User echo and tool payloads reduce to size markers.
    expect(stdoutText).not.toContain("echoed review diff");
    expect(stdoutText).not.toContain("ignored tool result");
  });
});

function createHarness(engine: CliEngine) {
  root = mkdtempSync(path.join(tmpdir(), "diffwarden-cli-adapter-"));
  const cwd = path.join(root, "repo");
  const bin = path.join(root, "bin");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const executable = path.join(bin, engine);
  const invocationPath = path.join(root, `${engine}-invocation.json`);
  writeFileSync(executable, fakeCliScript(engine), "utf8");
  chmodSync(executable, 0o755);

  return {
    cwd,
    executable,
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      CODEX_HOME: path.join(root, "source-codex-home"),
      DIFFWARDEN_FAKE_CLI: engine,
      DIFFWARDEN_INVOCATION_PATH: invocationPath,
    },
    readInvocation() {
      return JSON.parse(readFileSync(invocationPath, "utf8")) as {
        args: string[];
        antigravitySettings?: string;
        copilotConfig?: string;
        copilotSettings?: string;
        cwd: string;
        env: Record<string, string | undefined>;
        pid: number;
        stdin: string;
      };
    },
  };
}

/** Unwraps the stream-json line, which must keep mentions in the diff inert. */
function claudePrompt(stdin: string): string {
  const message = JSON.parse(stdin);
  expect(message.client_composed).toBe(true);
  return message.message.content;
}

function createReviewer(
  engine: CliEngine,
  executable: string,
  extra: Partial<ReviewReviewerConfig> = {},
): ReviewReviewerConfig {
  return {
    id: engine,
    sdk: engine,
    transport: "cli",
    readonly: true,
    cliOptions: { executable },
    ...extra,
  };
}

function createInput(reviewer: ReviewReviewerConfig, harness: ReturnType<typeof createHarness>) {
  return {
    cwd: harness.cwd,
    reviewer,
    target: {
      kind: "custom",
      repo_root: harness.cwd,
      diff_command: "test diff",
      changed_files: ["file.ts"],
    },
    diff: "diff --git a/file.ts b/file.ts\n",
    changedFiles: ["file.ts"],
    prompt: "review prompt",
    readonly: true,
    env: harness.env,
  } satisfies ReviewAdapterInput;
}

function fakeCliScript(engine: CliEngine): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const engine = process.env.DIFFWARDEN_FAKE_CLI;
const invocationPath = process.env.DIFFWARDEN_INVOCATION_PATH;
if (engine === "claude" && process.argv[2] === "auth" && process.argv[3] === "status") {
  if (process.env.ANTHROPIC_API_KEY) {
    process.stdout.write(JSON.stringify({ loggedIn: true, apiKeySource: "ANTHROPIC_API_KEY" }));
  } else {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }));
  }
  process.exit(0);
}
if (engine === "claude" && process.argv[2] === "--version") {
  process.stdout.write((process.env.DIFFWARDEN_FAKE_CLAUDE_VERSION || "${claudeMinimumVersion}") + " (Claude Code)");
  process.exit(0);
}
if (engine === "pi" && (process.argv.includes("--help") || process.argv.includes("--version"))) {
  const forbidden = process.env.DIFFWARDEN_FORBID_PI_PROBE_CWD;
  if (forbidden && fs.realpathSync(forbidden) === fs.realpathSync(process.cwd())) {
    process.stderr.write("pi probed inside the repository");
    process.exit(68);
  }
  const old = process.env.DIFFWARDEN_FAKE_OLD_PI === "1";
  process.stdout.write(
    process.argv.includes("--version")
      ? (process.env.DIFFWARDEN_FAKE_PI_VERSION || "1.11.0")
      : "  --thinking <level>  Set thinking level: off, minimal, low, medium, high, xhigh" +
          (old ? "\\n" : ", max\\n  --no-approve, -na  Ignore project-local files for this run\\n"),
  );
  process.exit(0);
}
if (engine === "claude" && process.argv.includes("--help")) {
  if (process.env.DIFFWARDEN_FAKE_OLD_CLAUDE_HELP === "1") {
    process.stdout.write("--tools --disallowedTools --permission-mode");
  } else if (process.env.DIFFWARDEN_FAKE_CLAUDE_OPTIONAL_HELP === "1") {
    process.stdout.write(${JSON.stringify(
      [...claudeCliReviewPolicyCliFlags, ...claudeCliOptionalCliFlags].join(" "),
    )});
  } else {
    process.stdout.write(${JSON.stringify(claudeCliReviewPolicyCliFlags.join(" "))});
  }
  process.exit(0);
}
if (engine === "codex" && process.argv.includes("--help")) {
  // Exit before the review branch: without --output-last-message it would write to argv[0].
  fs.appendFileSync(invocationPath + ".help", process.argv.slice(2).join(" ") + "\\n");
  process.stdout.write(process.env.DIFFWARDEN_FAKE_CODEX_HELP ?? "--sandbox --json");
  process.exit(0);
}
if (engine === "gemini" && process.argv.includes("--help")) {
  const failHelpMarker = process.env.DIFFWARDEN_FAIL_GEMINI_HELP_IF_MARKER;
  if (failHelpMarker && fs.existsSync(failHelpMarker)) {
    process.stderr.write("gemini help repeated after marker");
    process.exit(67);
  }
  if (
    process.env.DIFFWARDEN_FAIL_ON_TRUSTED_GEMINI_HELP === "1" &&
    process.env.GEMINI_CLI_TRUST_WORKSPACE === "true"
  ) {
    process.stderr.write("gemini help inherited trusted workspace");
    process.exit(66);
  }
  if (process.env.DIFFWARDEN_FAKE_GEMINI_ADMIN_POLICY_ONLY === "1") {
    process.stdout.write(${JSON.stringify(
      geminiCliReviewPolicyCliFlags.filter((flag) => flag !== "--policy").join(" "),
    )});
    process.exit(0);
  }
  if (process.env.DIFFWARDEN_FAKE_OLD_GEMINI_HELP === "1") {
    process.stdout.write("--prompt --output-format --approval-mode --allowed-mcp-server-names --extensions");
  } else {
    process.stdout.write(${JSON.stringify(geminiCliReviewPolicyCliFlags.join(" "))});
  }
  process.exit(0);
}
if (engine === "cursor" && process.argv.includes("--help")) {
  // Stream-json support probe: cursor help enumerates --output-format values.
  if (process.env.DIFFWARDEN_FAKE_CURSOR_HELP_FAIL === "1") {
    process.stderr.write("cursor-agent help failed");
    process.exit(1);
  }
  const formats = process.env.DIFFWARDEN_FAKE_CURSOR_NO_STREAM_JSON === "1"
    ? "text | json"
    : "text | json | stream-json";
  process.stdout.write("--output-format <format>  Output format (" + formats + ")");
  process.exit(0);
}
if (engine === "grok" && process.argv.includes("--help")) {
  if (process.env.DIFFWARDEN_FAKE_OLD_GROK_HELP === "1") {
    process.stdout.write("--prompt-file --cwd --output-format --permission-mode");
  } else {
    // Real grok help enumerates the --output-format values; the stream probe
    // requires the streaming-json token (grok's spelling, NOT stream-json).
    const formats = process.env.DIFFWARDEN_FAKE_GROK_NO_STREAMING_JSON === "claude-spelling"
      ? "plain, json, stream-json"
      : process.env.DIFFWARDEN_FAKE_GROK_NO_STREAMING_JSON === "1"
        ? "plain, json"
        : "plain, json, streaming-json";
    process.stdout.write(${JSON.stringify(grokCliReviewPolicyCliFlags.join(" "))} + " [possible values: " + formats + "]");
  }
  process.exit(0);
}
if (engine === "copilot" && process.argv.includes("--help")) {
  const helpEnvPath = process.env.DIFFWARDEN_CAPTURE_COPILOT_HELP_ENV;
  if (helpEnvPath) {
    fs.writeFileSync(helpEnvPath, JSON.stringify({
      APPDATA: process.env.APPDATA,
      COPILOT_ALLOW_ALL: process.env.COPILOT_ALLOW_ALL,
      COPILOT_AUTO_UPDATE: process.env.COPILOT_AUTO_UPDATE,
      COPILOT_CACHE_HOME: process.env.COPILOT_CACHE_HOME,
      COPILOT_HOME: process.env.COPILOT_HOME,
      COPILOT_CUSTOM_INSTRUCTIONS_DIRS: process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,
      COPILOT_OTEL_ENABLED: process.env.COPILOT_OTEL_ENABLED,
      GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
      GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS:
        process.env.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS,
      HOME: process.env.HOME,
      HOMEDRIVE: process.env.HOMEDRIVE,
      HOMEPATH: process.env.HOMEPATH,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      NODE_PATH: process.env.NODE_PATH,
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT:
        process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      TMPDIR: process.env.TMPDIR,
      USERPROFILE: process.env.USERPROFILE,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    }));
  }
  const failHelpMarker = process.env.DIFFWARDEN_FAIL_COPILOT_HELP_IF_MARKER;
  if (failHelpMarker && fs.existsSync(failHelpMarker)) {
    process.stderr.write("copilot help repeated after marker");
    process.exit(67);
  }
  if (process.env.DIFFWARDEN_FAKE_OLD_COPILOT_HELP === "1") {
    process.stdout.write("-p -C --output-format");
  } else {
    let flagsHelp = ${JSON.stringify([...copilotCliReviewPolicyCliFlags, "--model", "--reasoning-effort"])};
    const remoteFlag = process.env.DIFFWARDEN_FAKE_COPILOT_REMOTE_FLAG ?? "--sync-session";
    if (remoteFlag) flagsHelp.push(remoteFlag);
    if (process.env.DIFFWARDEN_FAKE_COPILOT_NO_PROMPT_HELP === "1") {
      flagsHelp = flagsHelp.filter((flag) => flag !== "-p");
    }
    if (process.env.DIFFWARDEN_FAKE_COPILOT_NO_MODEL_EFFORT_HELP === "1") {
      flagsHelp = flagsHelp.filter((flag) => flag !== "--model" && flag !== "--reasoning-effort");
    }
    process.stdout.write(flagsHelp.join(" "));
  }
  process.exit(0);
}
const forbiddenDroidCwd = process.env.DIFFWARDEN_FORBID_DROID_CWD;
if (engine === "droid" && forbiddenDroidCwd) {
  const cwdFlag = process.argv.indexOf("--cwd");
  const probesRepo = process.argv.includes("--list-tools") && process.argv[cwdFlag + 1] === forbiddenDroidCwd;
  if (probesRepo || process.cwd() === fs.realpathSync(forbiddenDroidCwd)) {
    process.stderr.write("droid started inside the reviewed repository");
    process.exit(75);
  }
}
const modernDroid = process.env.DIFFWARDEN_FAKE_MODERN_DROID;
if (engine === "droid" && process.argv[2] === "exec" && process.argv.includes("--help")) {
  if (process.env.DIFFWARDEN_FAKE_OLD_DROID_HELP === "1") {
    process.stdout.write("--cwd --output-format --use-spec --file --spec-model --spec-reasoning-effort --tag");
  } else {
    let flagsHelp = ${JSON.stringify([...droidCliReviewPolicyCliFlags])};
    if (process.env.DIFFWARDEN_FAKE_DROID_NO_MODEL_FLAGS_HELP === "1") {
      flagsHelp = flagsHelp.filter((flag) => flag !== "--spec-model" && flag !== "--spec-reasoning-effort");
    }
    if (modernDroid) {
      flagsHelp = flagsHelp.map((flag) => (flag === "--enabled-tools" ? "--only-tools" : flag));
      flagsHelp.push("--require-folder-trust");
    }
    if (process.env.DIFFWARDEN_FAKE_DROID_NO_LOG_GROUP_HELP === "1") {
      flagsHelp = flagsHelp.filter((flag) => flag !== "--log-group-id");
    }
    const modelsHelp = process.env.DIFFWARDEN_FAKE_DROID_MODELS_HELP === "1"
      ? "\\nAvailable Models:\\n  claude-opus-4-8              Claude Opus 4.8 (default)\\n  gpt-5.4-mini                 GPT 5.4 Mini\\n  gpt-5.5                      GPT 5.5\\n  claude-opus-4-6              Opus 4.6 [Deprecated]\\nModel details:\\n  - Claude Opus 4.8: supports reasoning: Yes; supported: [off, low, medium, high]; default: high\\n  - GPT 5.4 Mini: supports reasoning: Yes; supported: [high]; default: high\\n  - GPT 5.5: supports reasoning: Yes; supported: [low, medium, high, xhigh]; default: medium\\n  - Opus 4.6 [Deprecated]: supports reasoning: Yes; supported: [off, low, medium, high, max]; default: high\\n"
      : "";
    process.stdout.write(flagsHelp.join(" ") + modelsHelp);
  }
  process.exit(0);
}
if (engine === "droid" && process.argv[2] === "exec" && process.argv.includes("--list-tools")) {
  const markerPath = process.env.DIFFWARDEN_DROID_LIST_TOOLS_MARKER;
  if (markerPath) {
    fs.appendFileSync(markerPath, JSON.stringify(process.argv.slice(2)) + "\\n");
  }
  const directOnly = process.argv.includes("--tool-execution-mode");
  if (directOnly && modernDroid !== "direct-only") {
    process.stderr.write("Invalid flags: tool execution overrides are only supported for one-shot session creation.");
    process.exit(1);
  }
  if (process.argv.includes("missing-model")) {
    process.stderr.write("Invalid model: missing-model\\n\\nAvailable built-in models:\\n  auto");
    process.exit(1);
  }
  const expectedTools = ${JSON.stringify([...droidCliReviewAllowedTools])};
  const tools = expectedTools.map((id) => ({
    id,
    llmId: id === "exit-spec-mode" ? "ExitSpecMode" : id,
    currentlyAllowed: true,
  }));
  tools.push({
    id: "script-cli",
    llmId: "Script",
    currentlyAllowed: modernDroid === "direct-only" && !directOnly,
  });
  tools.push({
    id: "execute-cli",
    llmId: "Execute",
    currentlyAllowed: process.env.DIFFWARDEN_FAKE_DROID_BAD_TOOLS === "1",
  });
  process.stdout.write(JSON.stringify(tools));
  process.exit(0);
}
if (
  engine === "droid" &&
  process.argv[2] === "exec" &&
  !process.argv.includes("--help") &&
  !process.argv.includes("--list-tools") &&
  !process.argv.includes("--file")
) {
  // Output-format probe: droid validates arguments before reading any prompt.
  const formatIndex = process.argv.indexOf("--output-format");
  const format = formatIndex === -1 ? undefined : process.argv[formatIndex + 1];
  if (format === "stream-json" && process.env.DIFFWARDEN_FAKE_DROID_NO_STREAM_JSON) {
    if (process.env.DIFFWARDEN_FAKE_DROID_NO_STREAM_JSON === "alt") {
      process.stderr.write("error: invalid value 'stream-json' for '--output-format <FORMAT>'");
    } else {
      process.stderr.write("error: Invalid --output-format value: stream-json");
    }
    process.exit(1);
  }
  process.stderr.write("error: a prompt or --file is required");
  process.exit(1);
}
if (engine === "antigravity" && process.argv.includes("--version")) {
  if (process.env.DIFFWARDEN_ANTIGRAVITY_VERSION_HOME_CAPTURE_PATH) {
    fs.appendFileSync(
      process.env.DIFFWARDEN_ANTIGRAVITY_VERSION_HOME_CAPTURE_PATH,
      (process.env.HOME ?? "") + "\\n",
    );
  }
  process.stdout.write(process.env.DIFFWARDEN_FAKE_OLD_ANTIGRAVITY_VERSION === "1" ? "1.1.17" : process.env.DIFFWARDEN_FAKE_ANTIGRAVITY_VERSION ?? "1.1.18");
  process.exit(0);
}
if (engine === "antigravity" && process.argv.includes("--help")) {
  process.stdout.write("  --effort    Reasoning effort for the current CLI session (" + process.env.DIFFWARDEN_FAKE_ANTIGRAVITY_EFFORTS + ")\\n");
  process.exit(0);
}
if (engine === "antigravity" && process.argv[2] === "login") {
  process.stderr.write(process.env.DIFFWARDEN_FAKE_ANTIGRAVITY_LOGIN ?? "");
  process.exit(1);
}
if (engine === "opencode" && process.argv.includes("--version")) {
  process.stdout.write(process.env.DIFFWARDEN_FAKE_OPENCODE_VERSION ?? "1.19.6");
  process.exit(0);
}
if (engine === "opencode" && process.argv[2] === "models") {
  fs.writeFileSync(
    process.env.DIFFWARDEN_OPENCODE_MODELS_CAPTURE_PATH,
    process.cwd() + "\\n" + process.argv.slice(2).join(" "),
  );
  process.stdout.write("openai/gpt-test\\n");
  process.exit(0);
}
if (engine === "grok" && process.env.DIFFWARDEN_FAKE_GROK_STDERR) {
  process.stderr.write(process.env.DIFFWARDEN_FAKE_GROK_STDERR);
  if (process.env.DIFFWARDEN_FAKE_GROK_EXIT) process.exit(Number(process.env.DIFFWARDEN_FAKE_GROK_EXIT));
}
if (engine === "grok" && process.env.DIFFWARDEN_FAKE_GROK_EFFORTS) {
  const effortIndex = process.argv.indexOf("--reasoning-effort");
  const effort = process.argv[effortIndex + 1];
  const offered = process.env.DIFFWARDEN_FAKE_GROK_EFFORTS;
  if (effortIndex !== -1 && !offered.split(", ").includes(effort)) {
    process.stderr.write("Error: --effort/--reasoning-effort: unknown effort level '" + effort + "'; use one of: " + offered);
    process.exit(1);
  }
}
const stdin = fs.readFileSync(0, "utf8");
const antigravitySettingsPath = process.env.HOME
  ? path.join(process.env.HOME, ".gemini", "antigravity-cli", "settings.json")
  : undefined;
const copilotConfigPath = process.env.COPILOT_HOME
  ? path.join(process.env.COPILOT_HOME, "config.json")
  : undefined;
const copilotSettingsPath = process.env.COPILOT_HOME
  ? path.join(process.env.COPILOT_HOME, "settings.json")
  : undefined;
fs.writeFileSync(invocationPath, JSON.stringify({
  args: process.argv.slice(2),
  antigravitySettings:
    antigravitySettingsPath && fs.existsSync(antigravitySettingsPath)
      ? fs.readFileSync(antigravitySettingsPath, "utf8")
      : undefined,
  copilotConfig:
    copilotConfigPath && fs.existsSync(copilotConfigPath)
      ? fs.readFileSync(copilotConfigPath, "utf8")
      : undefined,
  copilotSettings:
    copilotSettingsPath && fs.existsSync(copilotSettingsPath)
      ? fs.readFileSync(copilotSettingsPath, "utf8")
      : undefined,
  cwd: process.cwd(),
  env: {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
      APPDATA: process.env.APPDATA,
      CODEX_HOME: process.env.CODEX_HOME,
      COPILOT_ALLOW_ALL: process.env.COPILOT_ALLOW_ALL,
      CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR,
      copilot_allow_all: process.env.copilot_allow_all,
      COPILOT_AUTO_UPDATE: process.env.COPILOT_AUTO_UPDATE,
      COPILOT_CACHE_HOME: process.env.COPILOT_CACHE_HOME,
      COPILOT_HOME: process.env.COPILOT_HOME,
      COPILOT_CUSTOM_INSTRUCTIONS_DIRS: process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS,
      COPILOT_OTEL_ENABLED: process.env.COPILOT_OTEL_ENABLED,
      GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS:
        process.env.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS,
      GEMINI_CLI_TRUST_WORKSPACE: process.env.GEMINI_CLI_TRUST_WORKSPACE,
      GEMINI_CLI_TRUSTED_FOLDERS_PATH: process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH,
      HOME: process.env.HOME,
      HOMEDRIVE: process.env.HOMEDRIVE,
      HOMEPATH: process.env.HOMEPATH,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      NODE_PATH: process.env.NODE_PATH,
      node_options: process.env.node_options,
      OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT,
      OPENCODE_PERMISSION: process.env.OPENCODE_PERMISSION,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      TMPDIR: process.env.TMPDIR,
      USERPROFILE: process.env.USERPROFILE,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    },
  pid: process.pid,
  stdin,
}));
if (process.env.DIFFWARDEN_FAKE_RUNTIME_JSONL) {
  process.stdout.write(process.env.DIFFWARDEN_FAKE_RUNTIME_JSONL + "\\n");
}
if (process.env.DIFFWARDEN_FAKE_DROID_NOTICE_EXIT === "1") {
  process.stderr.write("[exec] Folder trust is required and this folder is not trusted, so its own hooks were not loaded. Add it to trustedFolders in ~/.factory/settings.json to load them.\\n");
  process.stdout.write("401 Unauthorized");
  process.exitCode = 1;
  return;
}
if (process.env.DIFFWARDEN_FAKE_EXIT_AUTH === "1") {
  process.stderr.write("not logged in: API key required");
  process.exit(1);
}
if (process.env.DIFFWARDEN_FAKE_HANG === "1") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
const review = {
  findings: [],
  overall_correctness: "patch is correct",
  overall_explanation: engine + " ok",
  overall_confidence_score: 1
};
if (engine === "codex") {
  const outputIndex = process.argv.indexOf("--output-last-message");
  fs.writeFileSync(process.argv[outputIndex + 1], JSON.stringify(review));
  // codex --json always emits JSONL on stdout regardless of debug flags.
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "th_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "reasoning", text: "secret reasoning" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "rg diff" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.updated", item: { id: "item_1", type: "command_execution", command: "rg diff", aggregated_output: "secret file contents" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "rg diff", aggregated_output: "secret file contents" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.updated", item: { id: "item_2", type: "agent_message", text: "partial answer" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "codex streaming" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10 } }) + "\\n");
} else if (engine === "claude") {
  if (process.env.DIFFWARDEN_FAKE_CLAUDE_TOOLS) {
    // Stays alive after init: only a runtime policy check ends this run.
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", tools: process.env.DIFFWARDEN_FAKE_CLAUDE_TOOLS.split(",") }) + "\\n");
    setInterval(() => {}, 1000);
  } else if (process.env.DIFFWARDEN_FAKE_CLAUDE_ERROR) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: process.env.DIFFWARDEN_FAKE_CLAUDE_ERROR, is_error: true }) + "\\n");
    process.exitCode = 1;
  } else {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [
      { type: "thinking", thinking: "secret reasoning" },
      { type: "text", text: "claude streaming" },
    ] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", num_turns: 2, duration_ms: 5, result: review }) + "\\n");
  }
} else if (engine === "cursor") {
  if (process.env.DIFFWARDEN_FAKE_CURSOR_WORKER_PID) {
    // Like cursor-agent's worker-server: same process group, outlives the CLI.
    const worker = require("node:child_process").spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" },
    );
    worker.unref();
    fs.writeFileSync(process.env.DIFFWARDEN_FAKE_CURSOR_WORKER_PID, String(worker.pid));
  }
  // cursor's terminal stream result event is byte-shape-identical to the
  // whole stdout of --output-format json (live-verified 2026-07-15).
  const cursorResult = JSON.stringify({ type: "result", subtype: "success", is_error: false, duration_ms: 12, result: engine + " text", session_id: "sess-cursor" });
  if (process.argv.includes("stream-json")) {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-cursor", model: "cursor-test-model" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "thinking", subtype: "delta", text: "secret reasoning" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "thinking", subtype: "completed" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "review prompt" }] }, session_id: "sess-cursor" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "cursor streaming" }] }, session_id: "sess-cursor" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "tool_call", subtype: "started", session_id: "sess-cursor" }) + "\\n");
    process.stdout.write(cursorResult + "\\n");
  } else {
    process.stdout.write(cursorResult);
  }
} else if (engine === "gemini") {
  process.stdout.write(JSON.stringify({ response: engine + " text" }));
} else if (engine === "droid") {
  if (process.argv.includes("stream-json")) {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", role: "user", text: "review prompt" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "reasoning", text: "secret reasoning" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", role: "assistant", text: "droid streaming" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "completion", finalText: engine + " text", numTurns: 1, durationMs: 4, session_id: process.env.DIFFWARDEN_FAKE_DROID_SESSION_ID }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ result: engine + " text", session_id: process.env.DIFFWARDEN_FAKE_DROID_SESSION_ID }));
  }
} else if (engine === "grok") {
  // Envelope fields shared by json mode and the streaming end event
  // (live-verified 2026-07-15: end = json envelope minus text/thought).
  const grokEnvelope = { stopReason: "EndTurn", sessionId: "sess-grok", requestId: "req-grok", usage: { input_tokens: 10 }, num_turns: 2, modelUsage: { "grok-test-model": { modelCalls: 2 } } };
  const grokFormatIndex = process.argv.indexOf("--output-format");
  if (process.argv[grokFormatIndex + 1] === "streaming-json") {
    process.stdout.write(JSON.stringify({ type: "thought", data: "secret reasoning" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", data: "I'll" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", data: " read the files." }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "thought", data: "hidden turn-two reasoning" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", data: "grok" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", data: " text" }) + "\\n");
    process.stdout.write(JSON.stringify(Object.assign({ type: "end" }, grokEnvelope)) + "\\n");
  } else {
    // json mode's .text naively merges multi-turn text with no separator
    // (live-verified); the stream deltas above concatenate to exactly it.
    process.stdout.write(JSON.stringify(Object.assign({ text: "I'll read the files.grok text", thought: "secret reasoning" }, grokEnvelope)));
  }
} else if (engine === "copilot") {
  if (process.env.DIFFWARDEN_FAKE_COPILOT_SESSION_ERROR_BEFORE_REVIEW === "1") {
    const errorType = process.env.DIFFWARDEN_FAKE_COPILOT_SESSION_ERROR_TYPE || "runtime";
    const message = errorType === "permission" ? "blocked write_file" : "runtime failed before review";
    process.stdout.write(JSON.stringify({ type: "session.error", data: { errorType, message } }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "session.started", sessionId: "sess-1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "assistant.message_delta", data: { content: "secret partial", requestId: "req-1" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "assistant.message", data: { content: "copilot streaming", toolRequests: [{ name: "grep" }], sessionId: "sess-1", requestId: "req-1", apiCallId: "call-1" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "assistant", message: { result: review } }) + "\\n");
} else if (engine === "opencode" || engine === "pi") {
  process.stdout.write(JSON.stringify({ type: "tool_use", content: "ignored tool output" }) + "\\n");
  if (engine === "opencode") {
    process.stdout.write(JSON.stringify({ type: "step_start", part: { type: "step_start" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "secret reasoning" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "tool", part: { type: "tool", tool: "grep", state: { status: "completed", input: { pattern: "diff" }, output: "secret file contents" } } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: engine + " first", time: { end: 1 } } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "text", part: { type: "text", text: engine + " second", time: { end: 2 } } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "step_finish", part: { type: "step_finish", reason: "stop" } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "echoed review diff" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_update", message: { role: "assistant", content: [{ type: "thinking", thinking: "secret reasoning" }, { type: "text", text: "partial answer" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ignored tool result" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "read" }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: engine + " first" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: engine + " second" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "secret reasoning" }] }] }) + "\\n");
  }
} else if (engine === "antigravity") {
  // agy has no machine-readable stdout mode; when enabled, the fake mimics
  // the transcript JSONL agy live-appends under the isolated HOME's brain dir.
  if (process.env.DIFFWARDEN_FAKE_ANTIGRAVITY_TRANSCRIPT === "1" && process.env.HOME) {
    const logsDir = path.join(
      process.env.HOME,
      ".gemini",
      "antigravity-cli",
      "brain",
      "11111111-2222-4333-8444-555555555555",
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "echoed review prompt" }) + "\\n" +
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "inspecting the diff", thinking: "secret reasoning", tool_calls: [{ name: "view_file", args: { path: "secret path" } }] }) + "\\n" +
        JSON.stringify({ type: "VIEW_FILE", content: "secret file contents" }) + "\\n" +
        JSON.stringify({ type: "CHECKPOINT", content: "context summary blob" }) + "\\n" +
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "antigravity summary done", thinking: "secret reasoning" }) + "\\n",
    );
  }
  process.stdout.write(engine + " text");
} else {
  process.stderr.write("unexpected engine " + engine);
  process.exit(1);
}
`;
}

async function waitForInvocation(harness: ReturnType<typeof createHarness>): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      harness.readInvocation();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("fake CLI did not record invocation");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
