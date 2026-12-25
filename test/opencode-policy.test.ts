import { describe, expect, it } from "vitest";
import type { CliInvocation } from "../src/adapters/cli-types.js";
import {
  applyOpencodeV2Invocation,
  assertOpencodeReviewSupported,
} from "../src/adapters/opencode-policy.js";
import type { ReviewAdapterInput, ReviewReviewerConfig } from "../src/adapters/types.js";

function reviewer(extra: Partial<ReviewReviewerConfig> = {}): ReviewReviewerConfig {
  return { id: "opencode", sdk: "opencode", transport: "cli", readonly: true, ...extra };
}

describe("OpenCode 2 review policy", () => {
  it("allows only local reads, only in the repository, whatever the user config says", () => {
    const invocation: CliInvocation = {
      executable: "opencode",
      args: ["run", "--pure"],
      env: { OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_PERMISSION: "{}" },
      captureMode: "text",
    };
    applyOpencodeV2Invocation(invocation, { reviewer: reviewer() } as ReviewAdapterInput, [
      "/repo",
      "/private/repo",
    ]);

    // --standalone keeps `run` off a background service that never saw this environment.
    expect(invocation.args.slice(0, 5)).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
      "--agent",
    ]);
    const agent = invocation.args[5] ?? "";
    expect(invocation.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(invocation.env).not.toHaveProperty("OPENCODE_PERMISSION");
    const config = JSON.parse(invocation.env?.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(config).toMatchObject({
      default_agent: agent,
      share: "disabled",
      plugins: ["-*", "opencode.*"],
      lsp: false,
      formatter: false,
    });
    // OpenCode 2 applies the last rule that matches, so the denial has to come first.
    expect(config.agents[agent].permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      ...["/repo", "/repo/*", "/private/repo", "/private/repo/*"].map((resource) => ({
        action: "external_directory",
        resource,
        effect: "allow",
      })),
    ]);
  });

  it.each([
    ["a custom agent", reviewer({ cliOptions: { agent: "mine" } }), {}, "cliOptions.agent"],
    ["inherited inline config", reviewer(), { OPENCODE_CONFIG_CONTENT: "{}" }, "Unset it"],
    ["effort without a model", reviewer({ effort: "high" }), {}, "Set the reviewer's model"],
    [
      "effort next to a model variant",
      reviewer({ model: "openai/gpt-test#low", effort: "high" }),
      {},
      "already names a variant",
    ],
  ])("refuses %s on OpenCode 2 only", (_name, config, env, message) => {
    expect(() => assertOpencodeReviewSupported(1, { reviewer: config, env })).not.toThrow();
    expect(() => assertOpencodeReviewSupported(2, { reviewer: config, env })).toThrow(message);
  });
});
