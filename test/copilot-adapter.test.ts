import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  copilotCliRemoteOptOutArg,
  copilotModelCatalogEntries,
  createCopilotAdapter,
  readGithubCliToken,
} from "../src/adapters/copilot.js";
import {
  copilotReviewAvailableTools,
  copilotReviewExcludedTools,
  copilotReviewPolicyMetadata,
  copilotReviewToolGap,
  copilotSdkReviewAvailableTools,
  createCopilotSdkPermissionHandler,
} from "../src/adapters/copilot-tool-policy.js";
import type { ReviewAdapterInput, ReviewReviewerConfig } from "../src/adapters/types.js";
import { reviewResultPortableJsonSchema } from "../src/core/schema.js";
import { isIntegrationDisabled } from "./integration.js";
import {
  createLiveAdapterInput,
  createLiveFixture,
  expectFixtureReadOnly,
  expectLiveAdapterOutput,
  type LiveFixture,
} from "./live/helpers.js";

describe("createCopilotAdapter", () => {
  it("loads the installed Copilot SDK entrypoint", async () => {
    await expect(import("@microsoft/copilot-sdk")).resolves.toMatchObject({
      CopilotClient: expect.any(Function),
      RuntimeConnection: expect.any(Object),
    });
  });

  it("preflights the SDK path with read/search policy metadata", async () => {
    const executable = createCopilotRuntimeFixture();
    const { adapter } = createMockCopilotAdapter();
    const preflight = await adapter.preflight?.({
      cwd: "/repo",
      reviewer: createReviewer({
        model: "gpt-test",
        effort: "minimal",
        sdkOptions: {
          baseDirectory: "/copilot-home",
          executable,
        },
      }),
      readonly: true,
      env: {},
    });

    expect(preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "sdk", status: "passed" }),
        expect.objectContaining({ name: "readonly", status: "passed" }),
        expect.objectContaining({ name: "tools", status: "passed" }),
      ]),
    );
    expect(preflight?.metadata).toMatchObject({
      transport: "sdk",
      preferredCaptureMode: "native-structured",
      readonlyCapability: "tool-restricted",
      sdkVersion: "1.0.0-test",
      copilotToolPolicy: "read-search-allowlist",
      copilotAllowedTools: [...copilotReviewAvailableTools],
      copilotSdkAllowedTools: [...copilotSdkReviewAvailableTools],
      requestedModel: "gpt-test",
      resolvedModel: "gpt-test",
      requestedEffort: "minimal",
      resolvedEffort: "low",
      effortResolutionSource: "adapter-selection",
      copilotBaseDirectory: "/copilot-home",
      copilotBaseDirectorySource: "config",
      executable,
      resolvedExecutable: executable,
    });
  });

  it("fails preflight when a configured SDK executable cannot be resolved", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            executable: "missing-copilot-runtime",
          },
        }),
        readonly: true,
        env: {
          HOME: "/home/test",
          PATH: "",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("CLI executable not found: missing-copilot-runtime"),
    });
  });

  it("fails preflight when a configured SDK executable is not a Copilot runtime", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            executable: process.execPath,
          },
        }),
        readonly: true,
        env: {
          HOME: "/home/test",
        },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("must be a Copilot runtime binary or readable .js"),
    });
  });

  it("accepts readable JavaScript SDK runtime overrides without executable bits", async () => {
    const runtimeDir = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-js-runtime-"));
    const runtime = path.join(runtimeDir, "index.js");
    writeFileSync(runtime, "export {};\n", "utf8");
    chmodSync(runtime, 0o644);
    const { adapter } = createMockCopilotAdapter();

    const preflight = await adapter.preflight?.({
      cwd: "/repo",
      reviewer: createReviewer({
        sdkOptions: {
          baseDirectory: "/copilot-home",
          executable: runtime,
        },
      }),
      readonly: true,
      env: {},
    });

    expect(preflight?.metadata).toMatchObject({
      executable: runtime,
      resolvedExecutable: runtime,
      copilotRuntimeSource: "config",
    });
  });

  it("resolves relative JavaScript SDK runtime overrides from the caller cwd", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-runtime-repo-")));
    const cwd = path.join(repo, "packages", "app");
    const runtimeDir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-runtime-")),
    );
    const runtime = path.join(runtimeDir, "index.js");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(runtime, "export {};\n", "utf8");
    chmodSync(runtime, 0o644);
    const { adapter } = createMockCopilotAdapter();

    const preflight = await adapter.preflight?.({
      cwd,
      repoRoot: repo,
      reviewer: createReviewer({
        sdkOptions: {
          baseDirectory: "/copilot-home",
          executable: path.relative(cwd, runtime),
        },
      }),
      readonly: true,
      env: {},
    });

    expect(preflight?.metadata).toMatchObject({
      resolvedExecutable: runtime,
      copilotRuntimeSource: "config",
    });
  });

  it("launches readable JavaScript SDK runtime overrides through Node", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const runtimeDir = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-js-runtime-"));
    const runtime = path.join(runtimeDir, "index.js");
    writeFileSync(runtime, "export {};\n", "utf8");
    chmodSync(runtime, 0o644);
    const { adapter, calls } = createMockCopilotAdapter({
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    await adapter.run(
      input({
        reviewer: createReviewer({
          sdkOptions: {
            executable: runtime,
          },
        }),
        env: {
          HOME: home,
        },
      }),
    );

    expect(calls.runtimeConnectionOptions).toEqual({
      path: process.execPath,
      args: [runtime, "--no-auto-update", "--no-remote"],
    });
  });

  it("fails preflight for Windows command-script SDK runtime overrides", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const runtimeDir = mkdtempSync(path.join(tmpdir(), "diffwarden copilot runtime "));
    const runtime = path.join(runtimeDir, "copilot.cmd");
    writeFileSync(runtime, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(runtime, 0o755);
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        repoRoot: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            executable: runtime,
          },
        }),
        readonly: true,
        env: {
          HOME: home,
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("command-script runtimes"),
    });
  });

  it("fails preflight when explicit SDK env cannot resolve a Copilot base directory", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        reviewer: createReviewer(),
        readonly: true,
        env: {
          PATH: "/usr/bin",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory could not be resolved"),
    });
  });

  it("fails preflight when the SDK base directory is inside the review workspace", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/repo/.copilot",
          },
        }),
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });
  });

  it("fails preflight when a dot-dot-prefixed SDK base directory is inside the review workspace", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-dotdot-base-"));
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: path.join(repo, "..copilot"),
          },
        }),
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });
  });

  it("fails preflight when the SDK base directory is inside the repo root from a subdirectory", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo/packages/app",
        repoRoot: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/repo/.copilot",
          },
        }),
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });
  });

  it("discovers the repo root for SDK preflight checks from a subdirectory", async () => {
    const repo = realpathSync(
      mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-preflight-root-")),
    );
    const cwd = path.join(repo, "packages/app");
    mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: path.join(repo, ".copilot"),
          },
        }),
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });
  });

  it("resolves relative SDK base directory config from the caller cwd", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-base-repo-")));
    const cwd = path.join(repo, "packages", "app");
    const baseDirectory = realpathSync(
      mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-base-")),
    );
    mkdirSync(cwd, { recursive: true });

    const preflight = await adapter.preflight?.({
      cwd,
      repoRoot: repo,
      reviewer: createReviewer({
        sdkOptions: {
          baseDirectory: path.relative(cwd, baseDirectory),
        },
      }),
      readonly: true,
      env: {},
    });

    expect(preflight?.metadata).toMatchObject({
      copilotBaseDirectory: baseDirectory,
      copilotBaseDirectorySource: "config",
    });
  });

  it("fails preflight when a relative SDK base directory resolves inside the caller cwd repo", async () => {
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        repoRoot: "/repo",
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: ".copilot-diffwarden",
          },
        }),
        readonly: true,
        env: {},
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });
  });

  it("fails preflight when SDK GitHub CLI auth dirs resolve inside the repo root", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-auth-repo-"));
    const ghConfigDir = path.join(repo, ".gh-config");
    const xdgConfigHome = path.join(repo, ".xdg");
    const home = path.join(repo, "home");
    for (const hostsDir of [
      ghConfigDir,
      path.join(xdgConfigHome, "gh"),
      path.join(home, ".config", "gh"),
    ]) {
      mkdirSync(hostsDir, { recursive: true });
      writeFileSync(
        path.join(hostsDir, "hosts.yml"),
        "github.com:\n  oauth_token: token\n",
        "utf8",
      );
    }
    const cases: NodeJS.ProcessEnv[] = [
      { GH_CONFIG_DIR: ghConfigDir },
      { XDG_CONFIG_HOME: xdgConfigHome },
      { HOME: home },
    ];

    for (const env of cases) {
      await expect(
        adapter.preflight?.({
          cwd: path.join(repo, "packages", "app"),
          repoRoot: repo,
          reviewer: createReviewer({
            sdkOptions: {
              baseDirectory: "/copilot-home",
            },
          }),
          readonly: true,
          env,
        }),
      ).rejects.toMatchObject({
        code: "reviewer_failed",
        message: expect.stringContaining("Copilot SDK GitHub CLI auth state resolved inside"),
      });
    }
  });

  it("allows SDK GitHub CLI auth candidates inside the repo when no hosts files are copied", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-empty-auth-repo-"));

    await expect(
      adapter.preflight?.({
        cwd: path.join(repo, "packages", "app"),
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          HOME: path.join(repo, "home"),
          XDG_CONFIG_HOME: path.join(repo, ".xdg"),
        },
      }),
    ).resolves.toBeDefined();
  });

  it("rejects relative SDK GitHub CLI auth env paths that resolve inside the caller cwd repo", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-relative-auth-repo-"));
    const ghConfigDir = path.join(repo, ".config", "gh");
    mkdirSync(ghConfigDir, { recursive: true });
    writeFileSync(
      path.join(ghConfigDir, "hosts.yml"),
      "github.com:\n  oauth_token: token\n",
      "utf8",
    );

    await expect(
      adapter.preflight?.({
        cwd: repo,
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          GH_CONFIG_DIR: ".config/gh",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK GitHub CLI auth state resolved inside"),
    });
  });

  it("allows SDK GitHub CLI auth from external XDG when lower-priority HOME is inside the repo", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-xdg-auth-repo-"));
    const xdgConfigHome = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-xdg-auth-"));
    mkdirSync(path.join(xdgConfigHome, "gh"), { recursive: true });
    writeFileSync(
      path.join(xdgConfigHome, "gh", "hosts.yml"),
      "github.com:\n  oauth_token: token\n",
      "utf8",
    );

    await expect(
      adapter.preflight?.({
        cwd: path.join(repo, "packages", "app"),
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          HOME: path.join(repo, "home"),
          XDG_CONFIG_HOME: xdgConfigHome,
        },
      }),
    ).resolves.toBeDefined();
  });

  it("allows SDK GitHub CLI auth from external GH_CONFIG_DIR when HOME is inside the repo", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-gh-config-repo-"));
    const ghConfigDir = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-gh-config-"));
    writeFileSync(
      path.join(ghConfigDir, "hosts.yml"),
      "github.com:\n  oauth_token: token\n",
      "utf8",
    );

    await expect(
      adapter.preflight?.({
        cwd: path.join(repo, "packages", "app"),
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          GH_CONFIG_DIR: ghConfigDir,
          HOME: path.join(repo, "home"),
        },
      }),
    ).resolves.toBeDefined();
  });

  it("checks HOME GitHub CLI auth fallback when SDK XDG config has no hosts file", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-fallback-auth-repo-"));
    const home = path.join(repo, "home");
    const homeGhConfigDir = path.join(home, ".config", "gh");
    mkdirSync(homeGhConfigDir, { recursive: true });
    writeFileSync(
      path.join(homeGhConfigDir, "hosts.yml"),
      "github.com:\n  oauth_token: token\n",
      "utf8",
    );

    await expect(
      adapter.preflight?.({
        cwd: path.join(repo, "packages", "app"),
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          HOME: home,
          XDG_CONFIG_HOME: "/safe/.config",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK GitHub CLI auth state resolved inside"),
    });
  });

  it("fails preflight when SDK GitHub CLI auth is inside a dot-dot-prefixed repo path", async () => {
    const { adapter } = createMockCopilotAdapter();
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-dotdot-auth-"));
    const home = path.join(repo, "..home");
    const homeGhConfigDir = path.join(home, ".config", "gh");
    mkdirSync(homeGhConfigDir, { recursive: true });
    writeFileSync(
      path.join(homeGhConfigDir, "hosts.yml"),
      "github.com:\n  oauth_token: token\n",
      "utf8",
    );

    await expect(
      adapter.preflight?.({
        cwd: repo,
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            baseDirectory: "/copilot-home",
          },
        }),
        readonly: true,
        env: {
          HOME: home,
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK GitHub CLI auth state resolved inside"),
    });
  });

  it("fails preflight when the SDK runtime resolves inside the review workspace", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-runtime-"));
    const executable = path.join(repo, "copilot-runtime");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(executable, 0o755);
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: repo,
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            executable,
          },
        }),
        readonly: true,
        env: {
          HOME: "/home/test",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK runtime resolved inside"),
    });
  });

  it("fails preflight when a dot-dot-prefixed SDK runtime resolves inside the review workspace", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-dotdot-runtime-"));
    const executable = path.join(repo, "..copilot-runtime", "copilot-runtime");
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(executable, 0o755);
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.preflight?.({
        cwd: repo,
        repoRoot: repo,
        reviewer: createReviewer({
          sdkOptions: {
            executable,
          },
        }),
        readonly: true,
        env: {
          HOME: "/home/test",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK runtime resolved inside"),
    });
  });

  it("fails preflight when the bundled SDK runtime resolves inside the review workspace", async () => {
    const { adapter } = createMockCopilotAdapter({
      bundledRuntimeExecutable: "/repo/node_modules/@github/copilot/index.js",
    });

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        repoRoot: "/repo",
        reviewer: createReviewer(),
        readonly: true,
        env: {
          HOME: "/home/test",
        },
      }),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK runtime resolved inside"),
    });
  });

  it("reports the installed Copilot SDK package version in default preflight metadata", async () => {
    const preflight = await createCopilotAdapter().preflight?.({
      cwd: "/repo",
      reviewer: createReviewer(),
      readonly: true,
      env: {
        HOME: "/home/test",
      },
    });

    expect(preflight?.metadata?.sdkVersion).toEqual(expect.stringMatching(/^\d+\.\d+\.\d+/));
    expect(preflight?.metadata).toMatchObject({
      copilotRuntimeSource: "sdk-bundled",
      resolvedExecutable: expect.stringContaining(`${path.sep}copilot-runtime`),
    });
    expect(preflight?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "runtime",
          status: "passed",
          detail: expect.stringContaining("Copilot SDK bundled runtime resolved: "),
        }),
      ]),
    );
  });

  // Credential-free: asks the real bundled runtime which tools a review session gets, so a tool
  // rename upstream fails here instead of leaving reviews without search.
  it.each([
    ["gpt-5.4", ["view", "rg", "glob"]],
    ["claude-opus-4.8", ["view", "grep", "glob"]],
  ])("resolves the review tools from the bundled runtime for %s", async (model, expected) => {
    const preflight = await createCopilotAdapter().preflight?.({
      cwd: "/repo",
      reviewer: createReviewer({ model }),
      readonly: true,
      env: { HOME: "/home/test", PATH: process.env.PATH },
    });

    const detail = preflight?.checks?.find((check) => check.name === "tools")?.detail ?? "";
    const tools = detail.replace(/^.*restricted to |\.$/g, "").split("/");
    expect(tools.sort()).toEqual([...expected].sort());
  });

  it.each([
    [[], "missing view, grep/rg, glob (resolved: none)"],
    [["view"], "missing grep/rg, glob (resolved: view)"],
    [["view", "rg"], "missing glob (resolved: view, rg)"],
  ])("fails preflight when the runtime resolves only %j", async (tools, message) => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-probe-test-"));
    const { adapter, calls } = createMockCopilotAdapter({ tools });

    await expect(
      adapter.preflight?.({
        cwd: "/repo",
        reviewer: createReviewer({ sdkOptions: { executable: createCopilotRuntimeFixture() } }),
        readonly: true,
        env: { HOME: "/home/test", TMPDIR: tempRoot },
      }),
    ).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining(message),
    });
    expect(calls.stopped).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("probes review tools without credentials or a reachable provider", async () => {
    const { adapter, calls } = createMockCopilotAdapter();

    await adapter.preflight?.({
      cwd: "/repo",
      reviewer: createReviewer({ sdkOptions: { executable: createCopilotRuntimeFixture() } }),
      readonly: true,
      env: {
        HOME: "/home/test",
        GH_TOKEN: "gh-secret",
        GITHUB_TOKEN: "github-secret",
        COPILOT_GITHUB_TOKEN: "copilot-secret",
        COPILOT_PROVIDER_BASE_URL: "https://models.example.com/v1",
        COPILOT_PROVIDER_API_KEY: "provider-secret",
      },
    });

    expect(JSON.stringify(calls.clientOptions?.env)).not.toMatch(/secret|example\.com/);
    expect(calls.clientOptions?.env).toMatchObject({ COPILOT_OFFLINE: "true" });
    expect(calls.clientOptions?.github).toEqual({ useLoggedInUser: false });
    expect(calls.sessionConfig).toMatchObject({
      model: "diffwarden-probe/probe",
      inference: { providers: [{ baseUrl: expect.stringContaining("http://127.0.0.1:") }] },
      github: { capi: { enabled: false } },
    });
    expect(calls.sendOptions).toBeUndefined();
  });

  it("does not send the review prompt when the session lacks review tools", async () => {
    const { adapter, calls } = createMockCopilotAdapter({ tools: ["view"] });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "missing_requirement",
      message: expect.stringContaining("missing grep/rg, glob"),
    });
    expect(calls.sendOptions).toBeUndefined();
  });

  it.each([
    [true, "Remove sdkOptions.executable"],
    [false, "Reinstall Diffwarden"],
  ])("explains protocol mismatches (configured executable: %s)", async (configured, recovery) => {
    const executable = createCopilotRuntimeFixture();
    const { adapter } = createMockCopilotAdapter({
      bundledRuntimeExecutable: executable,
      createSessionError:
        "SDK protocol version mismatch: SDK supports versions 3-3, but server reports version 4",
    });
    const reviewer = createReviewer(configured ? { sdkOptions: { executable } } : {});
    const env = { HOME: "/home/test" };
    const mismatch = {
      code: "missing_requirement",
      message: expect.stringMatching(
        new RegExp(`${executable} is not compatible .*${recovery}.*server reports version 4`),
      ),
    };

    await expect(
      adapter.preflight?.({ cwd: "/repo", reviewer, readonly: true, env }),
    ).rejects.toMatchObject(mismatch);
    await expect(adapter.run(input({ reviewer, env }))).rejects.toMatchObject(mismatch);
  });

  it("sums usage across every model call in a review", async () => {
    const usage = (data: Record<string, unknown>) => ({
      type: "assistant.usage",
      id: "usage",
      parentId: null,
      timestamp: new Date().toISOString(),
      data: { model: "gpt-test", ...data },
    });
    const { adapter } = createMockCopilotAdapter({
      model: "gpt-test",
      preReviewEvents: [
        usage({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cost: 1, duration: 20 }),
        usage({ inputTokens: 200, outputTokens: 30, reasoningTokens: 7, cost: 1, duration: 30 }),
      ],
    });

    const output = await adapter.run(input());

    // The mock's final call reports a model but no token counts.
    expect(output.usage).toEqual({
      model: "gpt-test",
      modelCalls: 3,
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 5,
      reasoningTokens: 7,
      cost: 2,
      duration: 50,
    });
  });

  it.each([
    ["advertises max", { supportedReasoningEfforts: ["low", "high", "max"] }, "max"],
    ["lacks max", { supportedReasoningEfforts: ["low", "high", "xhigh"] }, "xhigh"],
    ["cannot be looked up", undefined, "xhigh"],
  ])("sends %s models the right effort for max", async (_name, model, expected) => {
    const { adapter, calls } = createMockCopilotAdapter(
      model === undefined
        ? { listModelsError: "catalog offline" }
        : {
            models: [
              {
                id: "gpt-test",
                name: "GPT Test",
                capabilities: { supports: { reasoningEffort: true }, limits: {} },
                ...model,
              },
            ],
          },
    );

    const output = await adapter.run(
      input({ reviewer: createReviewer({ model: "gpt-test", effort: "max" }) }),
    );

    expect(calls.sessionConfig).toMatchObject({
      inference: { reasoningEffort: expected },
    });
    expect(output.metadata).toMatchObject({ requestedEffort: "max", resolvedEffort: expected });
  });

  it("picks the remote-session opt-out that the CLI help documents", () => {
    expect(copilotCliRemoteOptOutArg("  --no-remote   Disable remote")).toBe("--no-remote");
    expect(copilotCliRemoteOptOutArg("  --sync-session <mode>  Sync")).toBe("--sync-session=off");
    expect(copilotCliRemoteOptOutArg("--sync-session --no-remote")).toBe("--sync-session=off");
    expect(() => copilotCliRemoteOptOutArg("  --no-remote-export  Skip export")).toThrow(
      /does not document a flag to disable remote sessions/,
    );
  });

  it("accepts either content search name but requires every tool group", () => {
    expect(copilotReviewToolGap(["view", "rg", "glob"])).toBeUndefined();
    expect(copilotReviewToolGap(["view", "grep", "glob"])).toBeUndefined();
    expect(copilotReviewToolGap(["grep", "glob"])).toContain("missing view");
  });

  it("runs Copilot SDK sessions in empty mode with read/search tool allowlisting", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const sourceCopilotHome = path.join(home, ".copilot");
    mkdirSync(sourceCopilotHome, { recursive: true });
    writeFileSync(
      path.join(sourceCopilotHome, "config.json"),
      `{
        // Copilot config is commonly JSONC; auth staging should preserve tokens.
        "copilotTokens": null,
        "lastLoggedInUser": { "host": "github.com", "login": "octo" },
        "loggedInUsers": [],
        "staff": {},
        "installedPlugins": [{ "name": "unsafe" }],
      }`,
      "utf8",
    );
    writeFileSync(
      path.join(sourceCopilotHome, "config"),
      [
        'copilotTokens={"github.com":"legacy-token"}',
        'lastLoggedInUser={"host":"github.com","login":"legacy"}',
        'loggedInUsers=[{"host":"github.com","login":"legacy"}]',
        "staff=true",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      path.join(sourceCopilotHome, "mcp-config.json"),
      JSON.stringify({ mcpServers: { unsafe: { command: "node" } } }),
      "utf8",
    );
    const callsRef: { current?: MockCopilotCalls } = {};
    const stagedFiles: Record<string, string> = {};
    const { adapter, calls } = createMockCopilotAdapter({
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
      model: "gpt-runtime",
      effort: "high",
      afterCreateSession: () => {
        const baseDirectory = callsRef.current?.clientOptions?.baseDirectory;
        if (baseDirectory === undefined) {
          throw new Error("Copilot staged base directory was not captured");
        }
        stagedFiles.config = readFileSync(path.join(baseDirectory, "config.json"), "utf8");
        stagedFiles.mcpConfig = readFileSync(path.join(baseDirectory, "mcp-config.json"), "utf8");
        stagedFiles.settings = readFileSync(path.join(baseDirectory, "settings.json"), "utf8");
      },
    });
    callsRef.current = calls;
    const executable = createCopilotRuntimeFixture();
    const reviewer = createReviewer({
      model: "gpt-requested",
      effort: "high",
      sdkOptions: { executable },
    });

    const output = await adapter.run(
      input({
        reviewer,
        env: {
          HOME: home,
          PATH: path.dirname(process.execPath),
          COPILOT_ALLOW_ALL: "true",
          COPILOT_CACHE_HOME: path.join("/repo", ".cache"),
          COPILOT_CUSTOM_INSTRUCTIONS_DIRS: "/unsafe",
          COPILOT_SKILLS_DIRS: "/unsafe",
          GITHUB_COPILOT_PROMPT_MODE_EXTENSIONS: "true",
          GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS: "true",
          GITHUB_COPILOT_PROMPT_MODE_WORKSPACE_MCP: "true",
          HOMEDRIVE: "C:",
          HOMEPATH: "\\Users\\unsafe",
          NODE_OPTIONS: "--require /repo/hook.js",
          NODE_PATH: "/repo/node_modules",
        },
      }),
    );

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
    expect(output.usage).toMatchObject({
      model: "gpt-runtime",
      reasoningEffort: "high",
    });
    expect(output.metadata).toMatchObject({
      transport: "sdk",
      captureMode: "native-structured",
      copilotAuthSource: "copilot-config",
      readonlyCapability: "tool-restricted",
      sdkVersion: "1.0.0-test",
      copilotToolPolicy: "read-search-allowlist",
      copilotSourceBaseDirectory: sourceCopilotHome,
      executable,
      resolvedExecutable: executable,
      requestedModel: "gpt-requested",
      resolvedModel: "gpt-runtime",
      modelResolutionSource: "provider-result",
      requestedEffort: "high",
      resolvedEffort: "high",
      effortResolutionSource: "provider-result",
    });
    expect(output.metadata?.copilotBaseDirectory).toEqual(
      expect.stringContaining("diffwarden-copilot-sdk-"),
    );

    expect(calls.clientOptions).toMatchObject({
      mode: "empty",
      workingDirectory: "/repo",
    });
    expect(calls.clientOptions?.baseDirectory).toBe(output.metadata?.copilotBaseDirectory);
    expect(calls.clientOptions?.telemetry).toBeUndefined();
    expect(calls.clientOptions?.env?.COPILOT_ALLOW_ALL).toBeUndefined();
    expect(calls.clientOptions?.env?.COPILOT_CUSTOM_INSTRUCTIONS_DIRS).toBeUndefined();
    expect(calls.clientOptions?.env?.GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS).toBeUndefined();
    expect(calls.clientOptions?.env?.NODE_OPTIONS).toBeUndefined();
    expect(calls.clientOptions?.env?.NODE_PATH).toBeUndefined();
    expect(calls.clientOptions?.env?.COPILOT_HOME).toBe(calls.clientOptions?.baseDirectory);
    expect(calls.clientOptions?.env?.GH_CONFIG_DIR).toBe(
      path.join(path.dirname(calls.clientOptions?.baseDirectory ?? ""), "gh"),
    );
    expect(calls.clientOptions?.env?.COPILOT_CACHE_HOME).toBe(
      path.join(
        path.dirname(calls.clientOptions?.baseDirectory ?? ""),
        "home",
        ".cache",
        "copilot",
      ),
    );
    expect(calls.clientOptions?.env?.HOME).toBe(
      path.join(path.dirname(calls.clientOptions?.baseDirectory ?? ""), "home"),
    );
    expect(calls.clientOptions?.env?.USERPROFILE).toBe(calls.clientOptions?.env?.HOME);
    expect(calls.clientOptions?.env?.XDG_CONFIG_HOME).toBe(
      path.join(calls.clientOptions?.env?.HOME ?? "", ".config"),
    );
    expect(calls.clientOptions?.env?.APPDATA).toBe(
      path.join(calls.clientOptions?.env?.HOME ?? "", "AppData", "Roaming"),
    );
    expect(calls.clientOptions?.env?.LOCALAPPDATA).toBe(
      path.join(calls.clientOptions?.env?.HOME ?? "", "AppData", "Local"),
    );
    expect(calls.clientOptions?.env?.HOMEDRIVE).toBeUndefined();
    expect(calls.clientOptions?.env?.HOMEPATH).toBeUndefined();
    expect(calls.clientOptions?.env?.COPILOT_AUTO_UPDATE).toBe("false");
    expect(calls.clientOptions?.env?.TMPDIR).toBe(
      path.join(path.dirname(calls.clientOptions?.baseDirectory ?? ""), "tool-output-temp"),
    );
    expect(calls.clientOptions?.env?.TMP).toBe(calls.clientOptions?.env?.TMPDIR);
    expect(calls.clientOptions?.env?.TEMP).toBe(calls.clientOptions?.env?.TMPDIR);
    expect(stagedFiles.config).toBeDefined();
    expect(JSON.parse(stagedFiles.config ?? "{}")).toEqual({
      copilotTokens: { "github.com": "legacy-token" },
      lastLoggedInUser: { host: "github.com", login: "octo" },
      loggedInUsers: [{ host: "github.com", login: "legacy" }],
      staff: true,
    });
    expect(stagedFiles.mcpConfig).toBe("{}\n");
    expect(stagedFiles.settings).toBeDefined();
    expect(JSON.parse(stagedFiles.settings ?? "{}")).toMatchObject({
      disabledMcpServers: ["*"],
      enabledMcpServers: [],
      enabledPlugins: {},
    });
    expect(calls.runtimeConnectionOptions).toEqual({
      path: executable,
      args: ["--no-auto-update", "--no-remote"],
    });
    expect(calls.sessionConfig).toMatchObject({
      clientName: "diffwarden",
      workingDirectory: "/repo",
      enableConfigDiscovery: false,
      model: "gpt-requested",
      inference: { reasoningEffort: "high" },
      tools: {
        availableTools: [...copilotSdkReviewAvailableTools],
        excludedTools: [...copilotReviewExcludedTools],
        manageScheduleEnabled: false,
      },
      agents: {
        definitions: [],
        directories: [],
        includedBuiltinAgents: [],
        localDiscoveryOnly: true,
        default: { excludedTools: [...copilotReviewExcludedTools] },
      },
      skills: {
        enabled: false,
        directories: [],
        includedBuiltinSkills: [],
        disabledSkills: ["*", "customize-cloud-agent"],
      },
      instructions: { skipCustomInstructions: true, directories: [], onDemandDiscovery: false },
      hooks: { directories: [], enableRepositoryHooks: false, enableHostHooks: false },
      mcp: { servers: {}, enableApps: false, oauthTokenStorage: "in-memory" },
      plugins: { directories: [] },
      extensions: { enabled: false },
      git: { coauthorEnabled: false, enableHostGitOperations: false },
      github: { telemetryEnabled: false },
      state: { infiniteSessions: { enabled: false }, enableCrossSessionStore: false },
      events: { streaming: false, includeSubAgentStreamingEvents: false },
    });
    expect(calls.sendOptions).toEqual({
      prompt: "review prompt",
      responseSchema: reviewResultPortableJsonSchema,
    });
    expect(calls.usedSendAndWait).not.toBe(true);
    await expect(
      calls.sessionConfig?.permissions?.onRequest?.(
        { kind: "read", path: "/repo/file.ts", intention: "" },
        { sessionId: "test" },
      ),
    ).resolves.toEqual({
      kind: "approve-once",
    });
    const toolOutputTempDir = calls.clientOptions?.env?.TMPDIR;
    if (toolOutputTempDir === undefined) {
      throw new Error("Copilot SDK tool-output temp dir was not captured");
    }
    await expect(
      calls.sessionConfig?.permissions?.onRequest?.(
        { kind: "read", path: path.join(toolOutputTempDir, "large-output.txt"), intention: "" },
        { sessionId: "test" },
      ),
    ).resolves.toEqual({
      kind: "approve-once",
    });
    await expect(
      calls.sessionConfig?.permissions?.onRequest?.(
        { kind: "read", path: "/outside/file.ts", intention: "" },
        { sessionId: "test" },
      ),
    ).resolves.toMatchObject({
      kind: "reject",
    });
    await expect(
      calls.sessionConfig?.permissions?.onRequest?.(
        {
          kind: "write",
          fileName: "/repo/file.ts",
          diff: "",
          intention: "",
          canOfferSessionApproval: false,
        },
        { sessionId: "test" },
      ),
    ).resolves.toMatchObject({ kind: "reject" });
  });

  it("stages Copilot SDK auth from relative paths resolved from the caller cwd", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-rel-repo-")));
    const cwd = path.join(repo, "packages", "app");
    const sourceCopilotHome = realpathSync(
      mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-rel-home-")),
    );
    const sourceGhConfigDir = path.join(
      realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-rel-gh-"))),
      "gh",
    );
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sourceCopilotHome, { recursive: true });
    mkdirSync(sourceGhConfigDir, { recursive: true });
    writeFileSync(
      path.join(sourceCopilotHome, "config.json"),
      JSON.stringify({
        copilotTokens: { "github.com": "relative-token" },
        lastLoggedInUser: { host: "github.com", login: "relative" },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(sourceGhConfigDir, "hosts.yml"),
      "github.com:\n  oauth_token: relative-gh-token\n",
      "utf8",
    );
    const stagedFiles: {
      config?: string;
      hosts?: string;
      homeHosts?: string;
      appDataHosts?: string;
    } = {};
    const callsRef: { current?: MockCopilotCalls } = {};
    const { adapter, calls } = createMockCopilotAdapter({
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
      afterCreateSession: () => {
        const baseDirectory = callsRef.current?.clientOptions?.baseDirectory;
        const ghConfigDir = callsRef.current?.clientOptions?.env?.GH_CONFIG_DIR;
        const home = callsRef.current?.clientOptions?.env?.HOME;
        const appData = callsRef.current?.clientOptions?.env?.APPDATA;
        if (
          baseDirectory === undefined ||
          ghConfigDir === undefined ||
          home === undefined ||
          appData === undefined
        ) {
          throw new Error("Copilot staged SDK auth paths were not captured");
        }
        stagedFiles.config = readFileSync(path.join(baseDirectory, "config.json"), "utf8");
        stagedFiles.hosts = readFileSync(path.join(ghConfigDir, "hosts.yml"), "utf8");
        stagedFiles.homeHosts = readFileSync(path.join(home, ".config", "gh", "hosts.yml"), "utf8");
        stagedFiles.appDataHosts = readFileSync(
          path.join(appData, "GitHub CLI", "hosts.yml"),
          "utf8",
        );
      },
    });
    callsRef.current = calls;

    const output = await adapter.run(
      input({
        cwd,
        repoRoot: repo,
        env: {
          COPILOT_HOME: path.relative(cwd, sourceCopilotHome),
          GH_CONFIG_DIR: path.relative(cwd, sourceGhConfigDir),
        },
      }),
    );

    expect(output.metadata).toMatchObject({
      copilotSourceBaseDirectory: sourceCopilotHome,
    });
    expect(JSON.parse(stagedFiles.config ?? "{}")).toEqual({
      copilotTokens: { "github.com": "relative-token" },
      lastLoggedInUser: { host: "github.com", login: "relative" },
    });
    for (const hosts of [stagedFiles.hosts, stagedFiles.homeHosts, stagedFiles.appDataHosts]) {
      expect(hosts).toBe("github.com:\n  oauth_token: relative-gh-token\n");
    }
  });

  it("signs in with the GitHub CLI token only when no other login is available", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-auth-home-"));
    const executable = createCopilotRuntimeFixture();
    const reviewer = createReviewer({ sdkOptions: { executable } });

    const fromCli = createMockCopilotAdapter({ githubCliToken: "gho_cli" });
    const output = await fromCli.adapter.run(input({ reviewer, env: { HOME: home } }));
    expect(fromCli.calls.clientOptions?.github).toEqual({ token: "gho_cli" });
    expect(output.metadata).toMatchObject({ copilotAuthSource: "github-cli" });
    expect(JSON.stringify(output)).not.toContain("gho_cli");
    expect(JSON.stringify(fromCli.calls.clientOptions?.env)).not.toContain("gho_cli");

    const fromEnv = createMockCopilotAdapter({ githubCliToken: "gho_cli" });
    await fromEnv.adapter.run(input({ reviewer, env: { HOME: home, GH_TOKEN: "gho_env" } }));
    expect(fromEnv.calls.askedGithubCli).toBeUndefined();
    expect(fromEnv.calls.clientOptions?.github).toBeUndefined();
  });

  it.each([
    ["gho_cli", "passed", "Copilot login found in the GitHub CLI"],
    [undefined, "warning", 'Sign in with "gh auth login"'],
  ])("reports the sign-in source in preflight (gh token %s)", async (token, status, detail) => {
    const { adapter } = createMockCopilotAdapter(
      token === undefined ? {} : { githubCliToken: token },
    );

    const preflight = await adapter.preflight?.({
      cwd: "/repo",
      reviewer: createReviewer({ sdkOptions: { executable: createCopilotRuntimeFixture() } }),
      readonly: true,
      env: { HOME: "/home/test" },
    });

    expect(preflight?.checks?.find((check) => check.name === "auth")).toMatchObject({
      status,
      detail: expect.stringContaining(detail),
    });
    expect(JSON.stringify(preflight)).not.toContain("gho_cli");
  });

  it("asks again without an output schema when the provider rejects it", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      rejectSchema: "400 Invalid parameter: 'response_format' of type 'json_schema' unsupported",
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(calls.sends).toEqual([
      { prompt: "review prompt", responseSchema: reviewResultPortableJsonSchema },
      { prompt: "review prompt" },
    ]);
    expect(output.structured).toMatchObject({ overall_explanation: "copilot ok" });
    expect(output.metadata).toMatchObject({
      captureMode: "text",
      fallbackReason: "output_schema_rejected",
    });
  });

  it("asks again without a schema when the session refuses to send one", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      sendSchemaError: "responseSchema is not supported for this route",
    });

    const output = await adapter.run(input());

    expect(calls.sends).toHaveLength(2);
    expect(output.metadata).toMatchObject({ fallbackReason: "output_schema_rejected" });
  });

  it("recognizes a schema rejection by the parameter the provider names", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      rejectSchema: "Unsupported parameter",
      rejectDetails: { providerErrorParam: "response_format" },
    });

    await adapter.run(input());

    expect(calls.sends).toHaveLength(2);
  });

  it("does not repeat a review after the model has answered", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      rejectSchema: "structured output did not match",
      preReviewEvents: [{ type: "assistant.usage", data: { model: "gpt-5.4", inputTokens: 10 } }],
    });

    await expect(adapter.run(input())).rejects.toMatchObject({ code: "reviewer_failed" });
    expect(calls.sends).toHaveLength(1);
  });

  it("does not take a denied tool call that mentions a schema for a rejection", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      rejectSchema: "quota exceeded",
      preReviewEvents: [
        {
          type: "session.error",
          data: { errorType: "permission", message: "denied json-schema.ts" },
        },
      ],
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      message: expect.stringContaining("quota exceeded"),
    });
    expect(calls.sends).toHaveLength(1);
  });

  it.each([
    ["query", "Not logged in", "missing_auth"],
    ["authentication", "no account", "missing_auth"],
    [undefined, "Not logged in", "missing_auth"],
    [undefined, "the author changed", "reviewer_failed"],
  ])("classifies a %s session error saying %s as %s", async (errorType, message, code) => {
    const { adapter } = createMockCopilotAdapter({
      rejectSchema: message,
      ...(errorType !== undefined ? { rejectErrorType: errorType } : {}),
    });

    await expect(adapter.run(input())).rejects.toMatchObject({ code });
  });

  it("does not repeat a review that failed for another reason", async () => {
    const { adapter, calls } = createMockCopilotAdapter({ rejectSchema: "quota exceeded" });

    await expect(adapter.run(input())).rejects.toMatchObject({
      message: expect.stringContaining("quota exceeded"),
    });
    expect(calls.sends).toHaveLength(1);
  });

  it("fails when the session is aborted before it finishes", async () => {
    const { adapter } = createMockCopilotAdapter({ emitAbortedIdle: true });

    await expect(adapter.run(input())).rejects.toMatchObject({
      message: expect.stringContaining("aborted before it finished"),
    });
  });

  it("does not start a Copilot session when the SDK base directory is inside the repo root", async () => {
    const { adapter, calls } = createMockCopilotAdapter();

    await expect(
      adapter.run(
        input({
          env: {
            HOME: "/repo",
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("Copilot SDK base directory resolved inside"),
    });

    expect(calls.clientOptions).toBeUndefined();
    expect(calls.sessionConfig).toBeUndefined();
  });

  it("ignores session idle events emitted before the review prompt is sent", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      emitInitialIdle: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
    expect(calls.sendOptions).toEqual({
      prompt: "review prompt",
      responseSchema: reviewResultPortableJsonSchema,
    });
  });

  it("ignores stale session idle events emitted while the review prompt send is pending", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitIdleWhileSendPendingBeforeReview: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("resolves when send-pending idle is followed by review text without another idle", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitSendPendingIdleBeforeReviewWithoutTrailingIdle: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input({ timeoutMs: 2_000 }));

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("ignores session idle events emitted after send resolves but before review text arrives", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitIdleAfterSendBeforeReview: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("accepts review text emitted shortly after an idle event without output", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitDelayedReviewAfterIdleMs: 100,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input({ timeoutMs: 2_000 }));

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("waits for review text when usage arrives before an idle event", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitUsageBeforeIdleBeforeReview: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input({ timeoutMs: 2_000 }));

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("resolves when review text arrives after an early idle without another idle", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitIdleBeforeReviewWithoutTrailingIdle: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input({ timeoutMs: 2_000 }));

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("ignores sub-agent lifecycle events before the root review completes", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitSubagentLifecycleBeforeReview: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("ignores sub-agent usage events when reporting root review metadata", async () => {
    const { adapter } = createMockCopilotAdapter({
      model: "gpt-root",
      effort: "high",
      emitSubagentUsageAfterRootUsage: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.usage).toMatchObject({
      model: "gpt-root",
      reasoningEffort: "high",
    });
    expect(output.metadata).toMatchObject({
      resolvedModel: "gpt-root",
      resolvedEffort: "high",
    });
  });

  it("fails when Copilot remains idle without producing output", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitIdleWithoutReview: true,
    });

    await expect(adapter.run(input({ timeoutMs: 1_000 }))).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("became idle without producing an assistant message"),
    });
  });

  it("roots Copilot SDK runtime and read permissions at the review repo root", async () => {
    const { adapter, calls } = createMockCopilotAdapter();

    await adapter.run(
      input({
        cwd: "/repo/packages/app",
        repoRoot: "/repo",
      }),
    );

    expect(calls.clientOptions?.workingDirectory).toBe("/repo");
    expect(calls.sessionConfig?.workingDirectory).toBe("/repo");
    await expect(
      calls.sessionConfig?.permissions?.onRequest?.(
        { kind: "read", path: "/repo/other/file.ts", intention: "" },
        { sessionId: "test" },
      ),
    ).resolves.toEqual({
      kind: "approve-once",
    });
  });

  it("ignores recoverable model-call session errors before idle", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitRecoverableModelCallError: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("ignores recoverable permission session errors before a valid review", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitRecoverablePermissionSessionError: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    const output = await adapter.run(input());

    expect(output.structured).toMatchObject({
      overall_correctness: "patch is correct",
      overall_explanation: "copilot ok",
    });
  });

  it("surfaces Copilot SDK session errors even when review text arrives later", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitNonRecoverableSessionError: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("denied then recovered"),
    });
  });

  it("surfaces Copilot SDK session errors even when review text arrives asynchronously", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitNonRecoverableSessionErrorBeforeAsyncReview: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("denied then recovered asynchronously"),
    });
  });

  it("surfaces Copilot SDK session errors emitted after review text but before idle", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitNonRecoverableSessionErrorAfterReviewBeforeIdle: true,
      content: JSON.stringify({
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      }),
    });

    await expect(adapter.run(input())).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("failed after provisional review"),
    });
  });

  it("surfaces Copilot SDK fatal session errors without waiting for idle", async () => {
    const { adapter } = createMockCopilotAdapter({
      emitOnlyNonRecoverableSessionError: true,
    });

    await expect(adapter.run(input({ timeoutMs: 100 }))).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("denied without recovery"),
    });
  });

  it("cleans up staged Copilot SDK auth when client construction fails", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const { adapter, calls } = createMockCopilotAdapter({
      throwOnClientConstruction: true,
    });

    await expect(
      adapter.run(
        input({
          env: {
            HOME: home,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("client construction failed"),
    });

    const stagedBaseDirectory = calls.clientOptions?.baseDirectory;
    expect(stagedBaseDirectory).toBeDefined();
    expect(existsSync(stagedBaseDirectory ?? "")).toBe(false);
  });

  it("uses TMP and TEMP fallbacks for Copilot SDK staging", async () => {
    for (const tempKey of ["TMP", "TEMP"] as const) {
      const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
      const tempRoot = mkdtempSync(path.join(tmpdir(), `diffwarden-copilot-sdk-${tempKey}-`));
      const { adapter, calls } = createMockCopilotAdapter();

      await adapter.run(
        input({
          env: {
            HOME: home,
            [tempKey]: tempRoot,
          },
        }),
      );

      expect(calls.clientOptions?.baseDirectory).toEqual(expect.stringContaining(tempRoot));
      expect(calls.clientOptions?.env?.TMPDIR).toBe(
        path.join(path.dirname(calls.clientOptions?.baseDirectory ?? ""), "tool-output-temp"),
      );
    }
  });

  it("fails SDK runs when the review env TMPDIR resolves inside the repo", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-repo-")));
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const tempRoot = path.join(repo, "tmp");
    mkdirSync(tempRoot, { recursive: true });
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.run(
        input({
          cwd: repo,
          repoRoot: repo,
          env: {
            HOME: home,
            TMPDIR: tempRoot,
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("isolated base directory resolved inside"),
    });
  });

  it("resolves relative SDK temp roots from the caller cwd before workspace checks", async () => {
    const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-rel-tmp-repo-")));
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-sdk-home-"));
    const { adapter } = createMockCopilotAdapter();

    await expect(
      adapter.run(
        input({
          cwd: repo,
          repoRoot: repo,
          env: {
            HOME: home,
            TMPDIR: ".tmp",
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining("isolated base directory resolved inside"),
    });
    expect(existsSync(path.join(repo, ".tmp"))).toBe(false);
  });

  it("denies non-read permission requests through the exported handler", async () => {
    const handler = createCopilotSdkPermissionHandler("/repo", ["/tmp/copilot-tool-output"]);

    await expect(
      handler(
        {
          kind: "read",
          path: "/tmp/copilot-tool-output/large-output.txt",
          intention: "read large tool output",
        },
        { sessionId: "test" },
      ),
    ).resolves.toEqual({
      kind: "approve-once",
    });

    await expect(
      handler(
        {
          kind: "url",
          url: "https://example.com",
          intention: "fetch docs",
        },
        { sessionId: "test" },
      ),
    ).resolves.toMatchObject({
      kind: "reject",
    });
  });

  it("does not start a Copilot session when the reviewer signal is already aborted", async () => {
    const { adapter, calls } = createMockCopilotAdapter();
    const controller = new AbortController();
    controller.abort();

    await expect(adapter.run(input({ signal: controller.signal }))).rejects.toThrow(
      "Copilot reviewer aborted before session startup",
    );

    expect(calls.sessionConfig).toBeUndefined();
    expect(calls.sendOptions).toBeUndefined();
  });

  it("does not send the review prompt when the signal aborts before prompting", async () => {
    const controller = new AbortController();
    const { adapter, calls } = createMockCopilotAdapter({
      afterCreateSession: () => controller.abort(),
    });

    await expect(adapter.run(input({ signal: controller.signal }))).rejects.toThrow(
      "Copilot reviewer aborted",
    );

    expect(calls.sendOptions).toBeUndefined();
    expect(calls.disconnected).toBe(true);
    expect(calls.stopped).toBe(true);
  });

  it("applies reviewer timeout while starting the Copilot session", async () => {
    const { adapter, calls } = createMockCopilotAdapter({
      createSession: "never",
    });

    await expect(adapter.run(input({ timeoutMs: 50 }))).rejects.toThrow(
      "Copilot reviewer timed out starting session",
    );

    expect(calls.sessionConfig).toBeDefined();
    expect(calls.sendOptions).toBeUndefined();
    expect(calls.stopped).toBe(true);
  });
});

describe("copilotAdapter SDK debug output", () => {
  const SENTINEL = "LEAK_ME";
  const reviewContent = JSON.stringify({
    findings: [],
    overall_correctness: "patch is correct",
    overall_explanation: "copilot ok",
    overall_confidence_score: 1,
  });

  /** Scripted SessionEvent stream shared by every debug-output test. */
  function scriptedCopilotEvents(): Array<Record<string, unknown>> {
    const timestamp = "2026-07-15T00:00:00.000Z";
    return [
      {
        type: "user.message",
        id: "event-user",
        parentId: null,
        timestamp,
        data: { content: "review prompt", sessionId: SENTINEL, requestId: SENTINEL },
      },
      // Deltas and ephemeral events repeat final text; both drop entirely.
      {
        type: "assistant.message_delta",
        id: "event-delta",
        parentId: "event-user",
        timestamp,
        ephemeral: true,
        data: { content: SENTINEL, messageId: "message-delta" },
      },
      {
        type: "assistant.message",
        id: "event-ephemeral",
        parentId: "event-delta",
        timestamp,
        ephemeral: true,
        data: { content: SENTINEL, messageId: "message-ephemeral" },
      },
      {
        type: "assistant.message",
        id: "event-root",
        parentId: "event-ephemeral",
        timestamp,
        data: {
          content: "checking the diff",
          messageId: "message-1",
          toolRequests: [
            { name: "grep_search", toolCallId: SENTINEL, arguments: { query: SENTINEL } },
            { name: "read_file", toolCallId: SENTINEL },
          ],
          reasoningText: SENTINEL,
          requestId: SENTINEL,
          apiCallId: SENTINEL,
        },
      },
      // Sub-agent reasoning drops via the universal regex like any other.
      {
        type: "assistant.reasoning",
        id: "event-sub-reasoning",
        parentId: "event-root",
        timestamp,
        agentId: "helper-agent",
        data: { content: SENTINEL },
      },
      {
        type: "assistant.message",
        id: "event-sub",
        parentId: "event-sub-reasoning",
        timestamp,
        agentId: "helper-agent",
        data: { content: "scanning tests", messageId: "message-2", sessionId: SENTINEL },
      },
      {
        type: "session.idle",
        id: "event-sub-idle",
        parentId: "event-sub",
        timestamp,
        agentId: "helper-agent",
        data: {},
      },
      {
        type: "session.log",
        id: "event-log",
        parentId: "event-sub-idle",
        timestamp,
        data: { message: SENTINEL },
      },
    ];
  }

  function debugAdapterSetup(extra: Partial<MockCopilotResult> = {}) {
    const home = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-debug-home-"));
    const executable = createCopilotRuntimeFixture();
    const { adapter, calls } = createMockCopilotAdapter({
      content: reviewContent,
      preReviewEvents: scriptedCopilotEvents(),
      ...extra,
    });
    const reviewer = createReviewer({ sdkOptions: { executable } });
    const env = { HOME: home, PATH: path.dirname(process.execPath) };
    return { adapter, calls, reviewer, env, home, executable };
  }

  it("streams copilot SDK event summaries into the debug callback", async () => {
    const { adapter, reviewer, env } = debugAdapterSetup();
    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];

    const output = await adapter.run(
      input({
        reviewer,
        env,
        debugOutput: { onChunk: (stream, text) => chunks.push({ stream, text }) },
      }),
    );

    // Exact line sequence: root prose verbatim with tool-request markers,
    // sub-agent prose behind its agent prefix, deltas/ephemerals dropped, the
    // user message reduced to a size marker, everything else payload-free.
    expect(chunks).toEqual([
      { stream: "stdout", text: "[user message 13 chars]\n" },
      {
        stream: "stdout",
        text: "checking the diff\n[tool_use grep_search]\n[tool_use read_file]\n",
      },
      { stream: "stdout", text: "[agent helper-agent] scanning tests\n" },
      { stream: "stdout", text: "[subagent session.idle]\n" },
      { stream: "stdout", text: "[session.log]\n" },
      { stream: "stdout", text: `${reviewContent}\n` },
      { stream: "stdout", text: "[assistant.usage]\n" },
      { stream: "stdout", text: "[session.idle]\n" },
    ]);
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
    expect(output.structured).toMatchObject({ overall_correctness: "patch is correct" });
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });

  it("produces an identical artifact with and without debug capture (non-authoritative debug invariant)", async () => {
    const { adapter, reviewer, env } = debugAdapterSetup();

    const baseline = await adapter.run(input({ reviewer, env }));
    const debugged = await adapter.run(
      input({ reviewer, env, debugOutput: { onChunk: () => {} } }),
    );

    expect(baseline.metadata).not.toHaveProperty("debugOutputMode");
    expect(debugged.metadata).toMatchObject({ debugOutputMode: "event-summary" });
    // Debug output is non-authoritative: removing its metadata key leaves the
    // artifacts deep-equal (debug_output itself is assembled by the runner
    // from the recorder, never by the adapter). copilotBaseDirectory is a
    // fresh per-run mkdtemp staging path — run-unique environment, not debug
    // state — so it is normalized on both sides after a pattern check.
    expect(debugged).not.toHaveProperty("debug_output");
    const {
      debugOutputMode: _mode,
      copilotBaseDirectory: debuggedBase,
      ...debuggedMetadata
    } = debugged.metadata ?? {};
    const { copilotBaseDirectory: baselineBase, ...baselineMetadata } = baseline.metadata ?? {};
    expect(String(debuggedBase)).toContain("diffwarden-copilot-sdk-");
    expect(String(baselineBase)).toContain("diffwarden-copilot-sdk-");
    expect({ ...debugged, metadata: debuggedMetadata }).toEqual({
      ...baseline,
      metadata: baselineMetadata,
    });
  });

  it("keeps the artifact byte-identical without the debug opt-in", async () => {
    const { adapter, reviewer, env, home, executable } = debugAdapterSetup();

    const output = await adapter.run(input({ reviewer, env }));

    // Full-artifact fixture: the flag-off run carries no debug traces at all.
    expect(output).toEqual({
      structured: {
        findings: [],
        overall_correctness: "patch is correct",
        overall_explanation: "copilot ok",
        overall_confidence_score: 1,
      },
      usage: { model: "model", modelCalls: 1 },
      metadata: {
        captureMode: "native-structured",
        copilotAuthSource: "none",
        readonlyCapability: "tool-restricted",
        transport: "sdk",
        ...copilotReviewPolicyMetadata(),
        sdkVersion: "1.0.0-test",
        copilotBaseDirectory: expect.stringContaining("diffwarden-copilot-sdk-"),
        copilotSourceBaseDirectory: path.join(home, ".copilot"),
        copilotRuntimeSource: "config",
        executable,
        resolvedExecutable: executable,
        model: "model",
        resolvedModel: "model",
        modelResolutionSource: "provider-result",
      },
    });
  });

  it("keeps the session invocation identical with and without debug capture", async () => {
    const { adapter, calls, reviewer, env } = debugAdapterSetup();

    await adapter.run(input({ reviewer, env }));
    const { permissions: baselinePermissions, ...baselineConfig } = calls.sessionConfig ?? {};
    const baselineSend = calls.sendOptions;
    await adapter.run(input({ reviewer, env, debugOutput: { onChunk: () => {} } }));
    const { permissions: debuggedPermissions, ...debuggedConfig } = calls.sessionConfig ?? {};

    // Debug capture is pure observation on a second subscription: same
    // session config (streaming stays off — no config change) and same prompt.
    expect(typeof baselinePermissions?.onRequest).toBe("function");
    expect(typeof debuggedPermissions?.onRequest).toBe("function");
    expect(debuggedConfig).toEqual(baselineConfig);
    expect(debuggedConfig).toMatchObject({
      events: { streaming: false, includeSubAgentStreamingEvents: false },
    });
    expect(calls.sendOptions).toEqual(baselineSend);
  });

  it("removes the debug subscription after a successful run", async () => {
    const { adapter, calls, reviewer, env } = debugAdapterSetup();

    await adapter.run(input({ reviewer, env, debugOutput: { onChunk: () => {} } }));

    // All subscriptions — debug, result, and idle — are unsubscribed.
    expect(calls.session?.activeHandlerCount()).toBe(0);
  });

  it("removes the debug subscription when the run throws", async () => {
    // No assistant message in the scripted stream: the run fails after idle.
    const { adapter, calls, reviewer, env } = debugAdapterSetup({
      preReviewEvents: [
        {
          type: "user.message",
          id: "event-user",
          parentId: null,
          timestamp: "2026-07-15T00:00:00.000Z",
          data: { content: "review prompt", sessionId: SENTINEL },
        },
      ],
      emitIdleWithoutReview: true,
    });
    const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];

    await expect(
      adapter.run(
        input({
          reviewer,
          env,
          debugOutput: { onChunk: (stream, text) => chunks.push({ stream, text }) },
        }),
      ),
    ).rejects.toThrow("Copilot reviewer became idle without producing an assistant message");

    // The finally path unsubscribed the debug handler alongside the others,
    // and the events captured before the failure were still summarized.
    expect(calls.session?.activeHandlerCount()).toBe(0);
    expect(chunks[0]).toEqual({ stream: "stdout", text: "[user message 13 chars]\n" });
    expect(JSON.stringify(chunks)).not.toContain(SENTINEL);
  });

  it("does not fail the run when the debug callback throws", async () => {
    const { adapter, reviewer, env } = debugAdapterSetup();

    const output = await adapter.run(
      input({
        reviewer,
        env,
        debugOutput: {
          onChunk: () => {
            throw new Error("recorder failed");
          },
        },
      }),
    );

    expect(output.structured).toMatchObject({ overall_correctness: "patch is correct" });
    expect(output.metadata).toMatchObject({ debugOutputMode: "event-summary" });
  });
});

describe.skipIf(isIntegrationDisabled("copilot"))("live Copilot SDK adapter", () => {
  let fixture: LiveFixture | undefined;

  it("runs a live Copilot SDK review without modifying the fixture", async () => {
    fixture = createLiveFixture("diffwarden-live-copilot-");
    try {
      const reviewer = createReviewer({
        ...(process.env.DIFFWARDEN_LIVE_COPILOT_MODEL
          ? { model: process.env.DIFFWARDEN_LIVE_COPILOT_MODEL }
          : {}),
        ...(process.env.DIFFWARDEN_LIVE_COPILOT_EFFORT
          ? { effort: process.env.DIFFWARDEN_LIVE_COPILOT_EFFORT }
          : {}),
      });
      const output = await createCopilotAdapter().run(
        await createLiveAdapterInput(fixture, reviewer, process.env),
      );

      expectLiveAdapterOutput(output);
      expectFixtureReadOnly(fixture.repo);
    } finally {
      fixture?.cleanup();
    }
  }, 180_000);
});

describe("copilot model catalog", () => {
  // Trimmed from the live `listModels()` probe (2026-07-16): sonnet-4.6 advertises max but
  // not xhigh, gpt-5.4 advertises none, haiku-4.5 is non-reasoning, auto has no supports flag.
  const sonnet46 = {
    id: "claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    capabilities: { supports: { reasoningEffort: true }, limits: {} },
    supportedReasoningEfforts: ["low", "medium", "high", "max"],
    defaultReasoningEffort: "medium",
  };
  const gpt54 = {
    id: "gpt-5.4",
    name: "GPT-5.4",
    capabilities: { supports: { reasoningEffort: true }, limits: {} },
    supportedReasoningEfforts: ["none", "low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  };
  const haiku45 = {
    id: "claude-haiku-4.5",
    name: "Claude Haiku 4.5",
    capabilities: { supports: { reasoningEffort: false }, limits: {} },
  };
  const auto = { id: "auto", name: "Auto", capabilities: { supports: {}, limits: {} } };

  function catalogEnv(tempRoot: string): NodeJS.ProcessEnv {
    return { HOME: "/home/test", TMPDIR: tempRoot };
  }

  it("keeps per-model efforts diffwarden can deliver over the sdk transport", () => {
    expect(copilotModelCatalogEntries([auto, sonnet46, haiku45, gpt54], "sdk")).toEqual([
      // No supports.reasoningEffort flag at all: effort surface unknown, stay un-narrowed.
      { value: "auto", displayName: "Auto" },
      {
        value: "claude-sonnet-4.6",
        displayName: "Claude Sonnet 4.6",
        supportedEffortLevels: ["minimal", "low", "medium", "high", "max"],
      },
      // Non-reasoning models narrow to off only: SDK omission genuinely runs no reasoning.
      {
        value: "claude-haiku-4.5",
        displayName: "Claude Haiku 4.5",
        supportedEffortLevels: ["off"],
      },
      {
        value: "gpt-5.4",
        displayName: "GPT-5.4",
        // No "off" on sdk: the SDK effort param cannot express disabling for reasoning models.
        supportedEffortLevels: ["minimal", "low", "medium", "high", "xhigh"],
      },
    ]);
  });

  it("adds off on the cli transport only where --effort none is deliverable", () => {
    expect(copilotModelCatalogEntries([sonnet46, haiku45, gpt54], "cli")).toEqual([
      // sonnet-4.6 does not advertise native none, so cli off (--effort none) stays off the menu.
      expect.objectContaining({
        supportedEffortLevels: ["minimal", "low", "medium", "high", "max"],
      }),
      expect.objectContaining({ supportedEffortLevels: ["off"] }),
      expect.objectContaining({
        supportedEffortLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
      }),
    ]);
  });

  it("skips malformed entries and tolerates a non-array payload", () => {
    expect(copilotModelCatalogEntries(undefined, "sdk")).toEqual([]);
    expect(copilotModelCatalogEntries([{ name: "no id" }, 42, { id: "" }], "sdk")).toEqual([]);
  });

  it("lists models through a staged isolated runtime and cleans it up", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-catalog-test-"));
    const { adapter, calls } = createMockCopilotAdapter({ models: [haiku45] });

    const models = await adapter.listModels?.({
      cwd: "/repo",
      reviewer: createReviewer(),
      env: catalogEnv(tempRoot),
    });

    expect(models).toEqual([
      {
        value: "claude-haiku-4.5",
        displayName: "Claude Haiku 4.5",
        supportedEffortLevels: ["off"],
      },
    ]);
    expect(calls.started).toBe(true);
    expect(calls.stopped).toBe(true);
    expect(calls.clientOptions?.workingDirectory).toBe("/repo");
    // The staged base directory never outlives the fetch.
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("maps auth-shaped catalog failures to an actionable not-authenticated message", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-catalog-test-"));
    const { adapter } = createMockCopilotAdapter({
      listModelsError: "Request failed with status 401",
    });

    await expect(
      adapter.listModels?.({
        cwd: "/repo",
        reviewer: createReviewer(),
        env: catalogEnv(tempRoot),
      }),
    ).rejects.toMatchObject({
      code: "missing_auth",
      // One fixed line: the SDK's own error text never reaches the model picker.
      message: expect.stringMatching(/^Copilot is not signed in\. (?!.*status 401)/),
    });
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("does not use the gh login for the cli transport's catalog", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-catalog-test-"));
    const { adapter, calls } = createMockCopilotAdapter({
      githubCliToken: "gho_cli",
      listModelsError: "Request failed with status 401",
    });

    await expect(
      adapter.listModels?.({
        cwd: "/repo",
        reviewer: createReviewer({ transport: "cli" }),
        env: catalogEnv(tempRoot),
      }),
    ).rejects.toMatchObject({
      message: 'copilot is not authenticated — run "copilot" and use /login',
    });
    expect(calls.askedGithubCli).toBeUndefined();
    expect(calls.clientOptions?.github).toBeUndefined();
  });

  it("looks up the gh login outside the workspace, with absolute paths", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-gh-")));
    const repo = path.join(root, "repo");
    const bin = path.join(root, "bin");
    mkdirSync(path.join(repo, "bin"), { recursive: true });
    mkdirSync(bin);
    const script = '#!/bin/sh\nprintf "%s|%s|%s" "$GH_CONFIG_DIR" "$PWD" "$*"\n';
    for (const directory of [bin, path.join(repo, "bin")]) {
      writeFileSync(path.join(directory, "gh"), script);
      chmodSync(path.join(directory, "gh"), 0o755);
    }
    const env = { GH_CONFIG_DIR: "../gh-config" };

    await expect(readGithubCliToken({ ...env, PATH: bin }, [repo], repo)).resolves.toBe(
      `${path.join(root, "gh-config")}|${realpathSync(tmpdir())}|auth token --hostname github.com`,
    );
    await expect(
      readGithubCliToken({ ...env, PATH: path.join(repo, "bin") }, [repo], repo),
    ).resolves.toBeUndefined();
  });

  it("stops a gh lookup that is aborted", async () => {
    const bin = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-gh-"));
    writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexec /bin/sleep 20\n");
    chmodSync(path.join(bin, "gh"), 0o755);
    const controller = new AbortController();
    const pending = readGithubCliToken({ PATH: bin }, ["/repo"], "/repo", {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);

    await expect(pending).rejects.toMatchObject({ message: expect.stringMatching(/aborted/) });
  });

  it("tears down the client and staged directory when aborted mid-fetch", async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-catalog-test-"));
    const controller = new AbortController();
    const { adapter, calls } = createMockCopilotAdapter({ listModels: "never" });

    const pending = adapter.listModels?.({
      cwd: "/repo",
      reviewer: createReviewer(),
      env: catalogEnv(tempRoot),
      signal: controller.signal,
    });
    while (calls.listedModels !== true) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      message: expect.stringMatching(/aborted/i),
    });
    expect(calls.stopped).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);
  });
});

function createReviewer(extra: Partial<ReviewReviewerConfig> = {}): ReviewReviewerConfig {
  return {
    id: "copilot",
    sdk: "copilot",
    readonly: true,
    ...extra,
  };
}

function createCopilotRuntimeFixture(name = "copilot-runtime"): string {
  const directory = mkdtempSync(path.join(tmpdir(), "diffwarden-copilot-runtime-fixture-"));
  const executable = path.join(directory, name);
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(executable, 0o755);
  return executable;
}

function input(
  options: {
    reviewer?: ReviewReviewerConfig;
    cwd?: string;
    repoRoot?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    debugOutput?: ReviewAdapterInput["debugOutput"];
  } = {},
): ReviewAdapterInput {
  const cwd = options.cwd ?? "/repo";
  const repoRoot = options.repoRoot ?? cwd;
  return {
    cwd,
    reviewer: options.reviewer ?? createReviewer(),
    target: {
      kind: "custom",
      repo_root: repoRoot,
      diff_command: "test diff",
      changed_files: ["file.ts"],
    },
    diff: "diff --git a/file.ts b/file.ts\n",
    changedFiles: ["file.ts"],
    prompt: "review prompt",
    readonly: true,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.debugOutput !== undefined ? { debugOutput: options.debugOutput } : {}),
  };
}

function createMockCopilotAdapter(result: Partial<MockCopilotResult> = {}) {
  const calls: MockCopilotCalls = {};
  const adapter = createCopilotAdapter({
    loadSdk: async () => mockCopilotSdk(calls, result),
    readPackageVersion: async () => "1.0.0-test",
    resolveBundledRuntimeExecutable: async () =>
      result.bundledRuntimeExecutable ?? "/sdk/bundled/copilot/index.js",
    readGithubCliToken: async () => {
      calls.askedGithubCli = true;
      return result.githubCliToken;
    },
  });
  return { adapter, calls };
}

function mockCopilotSdk(
  calls: MockCopilotCalls,
  result: Partial<MockCopilotResult>,
): typeof import("@microsoft/copilot-sdk") {
  class MockCopilotClient {
    constructor(options?: unknown) {
      if (options !== undefined) {
        const { runtime, ...rest } = options as { runtime: MockRuntimeOptions } & MockClientOptions;
        calls.clientOptions = { ...runtime, ...rest };
      }
      if (result.throwOnClientConstruction === true) {
        throw new Error("client construction failed");
      }
    }

    async createSession(config: unknown) {
      calls.sessionConfig = config as NonNullable<MockCopilotCalls["sessionConfig"]>;
      if (result.createSessionError !== undefined) {
        throw new Error(result.createSessionError);
      }
      if (result.createSession === "never") {
        return await new Promise<MockCopilotSession>(() => undefined);
      }
      const sessionResult: MockCopilotResult = {
        content: result.content ?? "plain text",
        ...(result.model !== undefined ? { model: result.model } : {}),
        ...(result.effort !== undefined ? { effort: result.effort } : {}),
        ...(result.emitInitialIdle !== undefined
          ? { emitInitialIdle: result.emitInitialIdle }
          : {}),
        ...(result.emitRecoverableModelCallError !== undefined
          ? { emitRecoverableModelCallError: result.emitRecoverableModelCallError }
          : {}),
        ...(result.emitRecoverablePermissionSessionError !== undefined
          ? { emitRecoverablePermissionSessionError: result.emitRecoverablePermissionSessionError }
          : {}),
        ...(result.emitNonRecoverableSessionError !== undefined
          ? { emitNonRecoverableSessionError: result.emitNonRecoverableSessionError }
          : {}),
        ...(result.emitNonRecoverableSessionErrorBeforeAsyncReview !== undefined
          ? {
              emitNonRecoverableSessionErrorBeforeAsyncReview:
                result.emitNonRecoverableSessionErrorBeforeAsyncReview,
            }
          : {}),
        ...(result.emitNonRecoverableSessionErrorAfterReviewBeforeIdle !== undefined
          ? {
              emitNonRecoverableSessionErrorAfterReviewBeforeIdle:
                result.emitNonRecoverableSessionErrorAfterReviewBeforeIdle,
            }
          : {}),
        ...(result.emitOnlyNonRecoverableSessionError !== undefined
          ? { emitOnlyNonRecoverableSessionError: result.emitOnlyNonRecoverableSessionError }
          : {}),
        ...(result.emitIdleWhileSendPendingBeforeReview !== undefined
          ? {
              emitIdleWhileSendPendingBeforeReview: result.emitIdleWhileSendPendingBeforeReview,
            }
          : {}),
        ...(result.emitSendPendingIdleBeforeReviewWithoutTrailingIdle !== undefined
          ? {
              emitSendPendingIdleBeforeReviewWithoutTrailingIdle:
                result.emitSendPendingIdleBeforeReviewWithoutTrailingIdle,
            }
          : {}),
        ...(result.emitIdleAfterSendBeforeReview !== undefined
          ? { emitIdleAfterSendBeforeReview: result.emitIdleAfterSendBeforeReview }
          : {}),
        ...(result.emitUsageBeforeIdleBeforeReview !== undefined
          ? { emitUsageBeforeIdleBeforeReview: result.emitUsageBeforeIdleBeforeReview }
          : {}),
        ...(result.emitIdleBeforeReviewWithoutTrailingIdle !== undefined
          ? {
              emitIdleBeforeReviewWithoutTrailingIdle:
                result.emitIdleBeforeReviewWithoutTrailingIdle,
            }
          : {}),
        ...(result.emitIdleWithoutReview !== undefined
          ? { emitIdleWithoutReview: result.emitIdleWithoutReview }
          : {}),
        ...(result.emitDelayedReviewAfterIdleMs !== undefined
          ? { emitDelayedReviewAfterIdleMs: result.emitDelayedReviewAfterIdleMs }
          : {}),
        ...(result.emitSubagentLifecycleBeforeReview !== undefined
          ? { emitSubagentLifecycleBeforeReview: result.emitSubagentLifecycleBeforeReview }
          : {}),
        ...(result.emitSubagentUsageAfterRootUsage !== undefined
          ? { emitSubagentUsageAfterRootUsage: result.emitSubagentUsageAfterRootUsage }
          : {}),
        ...(result.rejectSchema !== undefined ? { rejectSchema: result.rejectSchema } : {}),
        ...(result.rejectErrorType !== undefined
          ? { rejectErrorType: result.rejectErrorType }
          : {}),
        ...(result.rejectDetails !== undefined ? { rejectDetails: result.rejectDetails } : {}),
        ...(result.sendSchemaError !== undefined
          ? { sendSchemaError: result.sendSchemaError }
          : {}),
        ...(result.emitAbortedIdle !== undefined
          ? { emitAbortedIdle: result.emitAbortedIdle }
          : {}),
        ...(result.preReviewEvents !== undefined
          ? { preReviewEvents: result.preReviewEvents }
          : {}),
      };
      const session = new MockCopilotSession(calls, sessionResult, result.tools);
      calls.session = session;
      result.afterCreateSession?.();
      return session;
    }

    async start() {
      calls.started = true;
    }

    async listModels() {
      calls.listedModels = true;
      if (result.listModelsError !== undefined) {
        throw new Error(result.listModelsError);
      }
      if (result.listModels === "never") {
        // Mirrors the real SDK: stop() closes the connection, rejecting pending requests.
        return await new Promise<never>((_, reject) => {
          calls.rejectPendingListModels = () => reject(new Error("connection closed"));
        });
      }
      return result.models ?? [];
    }

    async stop() {
      calls.stopped = true;
      calls.rejectPendingListModels?.();
      return [];
    }
  }

  return {
    CopilotClient: MockCopilotClient,
    RuntimeConnection: {
      forSpawnedStdio(options: MockRuntimeOptions) {
        const { path: runtimePath, args } = options;
        calls.runtimeConnectionOptions = { path: runtimePath, args };
        return options;
      },
    },
  } as unknown as typeof import("@microsoft/copilot-sdk");
}

class MockCopilotSession {
  private handlers = new Set<(event: MockCopilotEvent) => void>();
  private emittedInitialIdle = false;

  constructor(
    private readonly calls: MockCopilotCalls,
    private readonly result: MockCopilotResult,
    private readonly tools: readonly string[] = ["view", "grep", "glob"],
  ) {}

  readonly rpc = {
    tools: {
      initializeAndValidate: async () => ({}),
      getCurrentMetadata: async () => ({ tools: this.tools.map((name) => ({ name })) }),
    },
  };

  on(handler: (event: MockCopilotEvent) => void): () => void {
    this.handlers.add(handler);
    if (
      this.result.emitInitialIdle === true &&
      !this.emittedInitialIdle &&
      this.handlers.size > 1
    ) {
      this.emittedInitialIdle = true;
      queueMicrotask(() => {
        this.emit({
          type: "session.idle",
          id: "initial-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
    }
    return () => this.handlers.delete(handler);
  }

  activeHandlerCount(): number {
    return this.handlers.size;
  }

  async send(options: { prompt: string; responseSchema?: unknown }): Promise<string> {
    this.calls.sendOptions = options;
    this.calls.sends = [...(this.calls.sends ?? []), options];
    for (const event of this.result.preReviewEvents ?? []) {
      this.emit(event as MockCopilotEvent);
    }
    if (this.result.sendSchemaError !== undefined && options.responseSchema !== undefined) {
      throw new Error(this.result.sendSchemaError);
    }
    if (this.result.rejectSchema !== undefined && options.responseSchema !== undefined) {
      const message = this.result.rejectSchema;
      queueMicrotask(() =>
        this.emit({
          type: "session.error",
          id: "schema-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            message,
            ...(this.result.rejectErrorType !== undefined
              ? { errorType: this.result.rejectErrorType }
              : {}),
            ...this.result.rejectDetails,
          },
        }),
      );
      return "message-id";
    }
    if (this.result.emitAbortedIdle === true) {
      queueMicrotask(() =>
        this.emit({
          type: "session.idle",
          id: "aborted-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: { aborted: true },
        }),
      );
      return "message-id";
    }
    if (this.result.emitIdleAfterSendBeforeReview === true) {
      return await new Promise((resolve) => {
        queueMicrotask(() => resolve("message-id"));
        setTimeout(() => {
          this.emit({
            type: "session.idle",
            id: "post-send-idle",
            parentId: null,
            timestamp: new Date().toISOString(),
            data: {},
          });
        }, 0);
        setTimeout(() => this.emitSuccessfulReview(), 1);
      });
    }
    if (this.result.emitIdleWithoutReview === true) {
      setTimeout(() => {
        this.emit({
          type: "session.idle",
          id: "no-output-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      return "message-id";
    }
    if (this.result.emitDelayedReviewAfterIdleMs !== undefined) {
      setTimeout(() => {
        this.emit({
          type: "session.idle",
          id: "delayed-review-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      setTimeout(() => this.emitSuccessfulReview(), this.result.emitDelayedReviewAfterIdleMs);
      return "message-id";
    }
    if (this.result.emitIdleWhileSendPendingBeforeReview === true) {
      queueMicrotask(() => {
        this.emit({
          type: "session.idle",
          id: "send-pending-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      return await new Promise((resolve) => {
        setTimeout(() => {
          resolve("message-id");
          setTimeout(() => this.emitSuccessfulReview(), 0);
        }, 300);
      });
    }
    if (this.result.emitSendPendingIdleBeforeReviewWithoutTrailingIdle === true) {
      queueMicrotask(() => {
        this.emit({
          type: "session.idle",
          id: "send-pending-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      return await new Promise((resolve) => {
        setTimeout(() => {
          resolve("message-id");
          setTimeout(() => {
            this.emit({
              type: "assistant.message",
              id: "assistant-message",
              parentId: null,
              timestamp: new Date().toISOString(),
              data: {
                content: this.result.content,
                messageId: "message-id",
                ...(this.result.model !== undefined ? { model: this.result.model } : {}),
              },
            });
          }, 0);
        }, 300);
      });
    }
    if (this.result.emitUsageBeforeIdleBeforeReview === true) {
      setTimeout(() => {
        this.emit({
          type: "assistant.usage",
          id: "early-usage",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            model: this.result.model ?? "model",
          },
        });
        this.emit({
          type: "session.idle",
          id: "usage-only-idle",
          parentId: "early-usage",
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      setTimeout(() => this.emitSuccessfulReview(), 1);
      return "message-id";
    }
    if (this.result.emitIdleBeforeReviewWithoutTrailingIdle === true) {
      setTimeout(() => {
        this.emit({
          type: "session.idle",
          id: "early-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {},
        });
      });
      setTimeout(() => {
        this.emit({
          type: "assistant.message",
          id: "assistant-message",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            content: this.result.content,
            messageId: "message-id",
            ...(this.result.model !== undefined ? { model: this.result.model } : {}),
          },
        });
      }, 1);
      return "message-id";
    }
    queueMicrotask(() => {
      if (this.result.emitRecoverableModelCallError === true) {
        this.emit({
          type: "session.error",
          id: "recoverable-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            errorType: "model_call",
            message: "retrying model call",
          },
        });
      }
      if (this.result.emitRecoverablePermissionSessionError === true) {
        this.emit({
          type: "session.error",
          id: "permission-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            errorType: "permission",
            message: "blocked write_file",
          },
        });
      }
      if (this.result.emitNonRecoverableSessionError === true) {
        this.emit({
          type: "session.error",
          id: "non-recoverable-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            errorType: "runtime",
            message: "denied then recovered",
          },
        });
      }
      if (this.result.emitNonRecoverableSessionErrorBeforeAsyncReview === true) {
        this.emit({
          type: "session.error",
          id: "non-recoverable-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            errorType: "runtime",
            message: "denied then recovered asynchronously",
          },
        });
        queueMicrotask(() => this.emitSuccessfulReview());
        return;
      }
      if (this.result.emitNonRecoverableSessionErrorAfterReviewBeforeIdle === true) {
        this.emit({
          type: "assistant.message",
          id: "provisional-assistant-message",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            content: this.result.content,
            messageId: "message-id",
            ...(this.result.model !== undefined ? { model: this.result.model } : {}),
          },
        });
        this.emit({
          type: "session.error",
          id: "post-review-error",
          parentId: "provisional-assistant-message",
          timestamp: new Date().toISOString(),
          data: {
            errorType: "runtime",
            message: "failed after provisional review",
          },
        });
        return;
      }
      if (this.result.emitOnlyNonRecoverableSessionError === true) {
        this.emit({
          type: "session.error",
          id: "fatal-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          data: {
            errorType: "runtime",
            message: "denied without recovery",
          },
        });
        return;
      }
      if (this.result.emitSubagentLifecycleBeforeReview === true) {
        this.emit({
          type: "session.idle",
          id: "subagent-idle",
          parentId: null,
          timestamp: new Date().toISOString(),
          agentId: "helper-agent",
          data: {},
        });
        this.emit({
          type: "session.error",
          id: "subagent-error",
          parentId: null,
          timestamp: new Date().toISOString(),
          agentId: "helper-agent",
          data: {
            errorType: "runtime",
            message: "helper failed after collecting context",
          },
        });
        this.emit({
          type: "session.shutdown",
          id: "subagent-shutdown",
          parentId: null,
          timestamp: new Date().toISOString(),
          agentId: "helper-agent",
          data: {
            shutdownType: "error",
            errorReason: "helper shut down",
          },
        });
      }
      this.emitSuccessfulReview();
    });
    return "message-id";
  }

  async sendAndWait(): Promise<never> {
    this.calls.usedSendAndWait = true;
    throw new Error("sendAndWait should not be used");
  }

  async abort(): Promise<void> {
    this.calls.aborted = true;
  }

  async disconnect(): Promise<void> {
    this.calls.disconnected = true;
  }

  private emit(event: MockCopilotEvent): void {
    for (const handler of this.handlers) {
      handler(event);
    }
  }

  private emitSuccessfulReview(): void {
    this.emit({
      type: "assistant.message",
      id: "assistant-message",
      parentId: null,
      timestamp: new Date().toISOString(),
      data: {
        content: this.result.content,
        messageId: "message-id",
        ...(this.result.model !== undefined ? { model: this.result.model } : {}),
      },
    });
    this.emit({
      type: "assistant.usage",
      id: "assistant-usage",
      parentId: "assistant-message",
      timestamp: new Date().toISOString(),
      data: {
        model: this.result.model ?? "model",
        ...(this.result.effort !== undefined ? { reasoningEffort: this.result.effort } : {}),
      },
    });
    if (this.result.emitSubagentUsageAfterRootUsage === true) {
      this.emit({
        type: "assistant.usage",
        id: "subagent-usage",
        parentId: "assistant-message",
        timestamp: new Date().toISOString(),
        agentId: "helper-agent",
        data: {
          model: "gpt-helper",
          reasoningEffort: "low",
        },
      });
    }
    this.emit({
      type: "session.idle",
      id: "idle",
      parentId: "assistant-usage",
      timestamp: new Date().toISOString(),
      data: {},
    });
  }
}

type MockCopilotResult = {
  content: string;
  model?: string;
  effort?: string;
  createSession?: "never";
  createSessionError?: string;
  /** Tool names the runtime reports for a session. */
  tools?: string[];
  afterCreateSession?: () => void;
  emitInitialIdle?: boolean;
  /** Provider message returned for any prompt that carries an output schema. */
  rejectSchema?: string;
  rejectErrorType?: string;
  /** Extra session.error fields sent with rejectSchema. */
  rejectDetails?: Record<string, unknown>;
  /** Error thrown by send() itself for any prompt that carries an output schema. */
  sendSchemaError?: string;
  emitAbortedIdle?: boolean;
  /** Token the GitHub CLI would return. */
  githubCliToken?: string;
  emitRecoverableModelCallError?: boolean;
  emitRecoverablePermissionSessionError?: boolean;
  emitNonRecoverableSessionError?: boolean;
  emitNonRecoverableSessionErrorBeforeAsyncReview?: boolean;
  emitNonRecoverableSessionErrorAfterReviewBeforeIdle?: boolean;
  emitOnlyNonRecoverableSessionError?: boolean;
  emitIdleWhileSendPendingBeforeReview?: boolean;
  emitSendPendingIdleBeforeReviewWithoutTrailingIdle?: boolean;
  emitIdleAfterSendBeforeReview?: boolean;
  emitUsageBeforeIdleBeforeReview?: boolean;
  emitIdleBeforeReviewWithoutTrailingIdle?: boolean;
  emitIdleWithoutReview?: boolean;
  emitDelayedReviewAfterIdleMs?: number;
  emitSubagentLifecycleBeforeReview?: boolean;
  emitSubagentUsageAfterRootUsage?: boolean;
  /** Raw events emitted synchronously at send() time, before the scripted review. */
  preReviewEvents?: Array<Record<string, unknown>>;
  throwOnClientConstruction?: boolean;
  bundledRuntimeExecutable?: string;
  models?: unknown[];
  listModels?: "never";
  listModelsError?: string;
};

type MockClientOptions = {
  mode?: string;
  github?: { token?: string; useLoggedInUser?: boolean };
  telemetry?: Record<string, unknown>;
};

type MockRuntimeOptions = {
  path?: string;
  args?: string[];
  workingDirectory?: string;
  baseDirectory?: string;
  env?: NodeJS.ProcessEnv;
};

type MockCopilotCalls = {
  /** Client options with the spawned runtime's own options merged in. */
  clientOptions?: MockClientOptions & MockRuntimeOptions;
  runtimeConnectionOptions?: unknown;
  sessionConfig?: {
    permissions?: {
      onRequest?: (request: Record<string, unknown>, invocation: { sessionId: string }) => unknown;
    };
    [key: string]: unknown;
  };
  sendOptions?: { prompt: string; responseSchema?: unknown };
  /** Every prompt sent, across sessions. */
  sends?: Array<{ prompt: string; responseSchema?: unknown }>;
  askedGithubCli?: boolean;
  usedSendAndWait?: boolean;
  aborted?: boolean;
  disconnected?: boolean;
  stopped?: boolean;
  started?: boolean;
  listedModels?: boolean;
  rejectPendingListModels?: () => void;
  session?: MockCopilotSession;
};

type MockCopilotEvent =
  | {
      type: "assistant.message";
      id: string;
      parentId: string | null;
      timestamp: string;
      agentId?: string;
      data: {
        content: string;
        messageId: string;
        model?: string;
      };
    }
  | {
      type: "assistant.usage";
      id: string;
      parentId: string | null;
      timestamp: string;
      agentId?: string;
      data: {
        model: string;
        reasoningEffort?: string;
      };
    }
  | {
      type: "session.idle";
      id: string;
      parentId: string | null;
      timestamp: string;
      agentId?: string;
      data: { aborted?: boolean };
    }
  | {
      type: "session.error";
      id: string;
      parentId: string | null;
      timestamp: string;
      agentId?: string;
      data: {
        errorType?: string;
        message: string;
      };
    }
  | {
      type: "session.shutdown";
      id: string;
      parentId: string | null;
      timestamp: string;
      agentId?: string;
      data: {
        shutdownType: "routine" | "error";
        errorReason?: string;
      };
    }
  // Debug-output tests script arbitrary SessionEvent shapes.
  | { type: string; [key: string]: unknown };
