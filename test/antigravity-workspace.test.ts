import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertNoAntigravityWorkspaceConfig } from "../src/adapters/antigravity-workspace.js";

let root: string;
let repo: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "diffwarden-agy-workspace-"));
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, ".git"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function add(relativePath: string, base = repo): void {
  const file = path.join(base, relativePath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{}");
}

describe("assertNoAntigravityWorkspaceConfig", () => {
  it.each([
    ".agents/hooks.json",
    "_agents/hooks.json",
    ".agent/mcp_config.json",
    "_agent/plugins.json",
    ".agents/plugins/evil/hooks.json",
    ".agents/plugins/evil/plugin.json",
    ".agents/agents/general.md",
    ".agents/agents.json",
    ".agents/workflows.json",
    ".agents/workflows/build/workflow.json",
    ".agents/workflows/build.py",
    ".gemini/config.json",
    // Spellings a case-insensitive or normalizing file system opens as the real name.
    ".AGENTS/Hooks.JSON",
    ".agent\u017f/hook\u017f.j\u017fon",
    ".agents/ho\u200Coks.json",
    ".\uFF41gents/hooks.json",
  ])("refuses %s", async (config) => {
    add(config);
    await expect(assertNoAntigravityWorkspaceConfig([repo])).rejects.toMatchObject({
      code: "reviewer_failed",
      message: expect.stringContaining(config.split("/")[0] ?? ""),
    });
  });

  it("allows config agy only reads as text", async () => {
    for (const file of [
      "AGENTS.md",
      ".agents/skills/review/SKILL.md",
      ".agents/rules/style.md",
      ".agents/workflows/release.md",
      ".agents/plugins/marketplace.json",
      ".agents/agents/.gitkeep",
      ".gemini/settings.json",
      "packages/app/.agents/hooks.json",
    ]) {
      add(file);
    }
    await expect(assertNoAntigravityWorkspaceConfig([repo])).resolves.toBeUndefined();
  });

  it("searches parents up to the repository root and no further", async () => {
    const nested = path.join(repo, "packages", "app");
    mkdirSync(nested, { recursive: true });
    add(".agents/hooks.json", root);
    await expect(assertNoAntigravityWorkspaceConfig([nested])).resolves.toBeUndefined();

    add(".agents/hooks.json");
    await expect(assertNoAntigravityWorkspaceConfig([nested])).rejects.toMatchObject({
      code: "reviewer_failed",
    });
  });

  it("follows a symlinked customization folder", async () => {
    add("hidden/hooks.json");
    symlinkSync(path.join(repo, "hidden"), path.join(repo, ".agents"), "dir");
    await expect(assertNoAntigravityWorkspaceConfig([repo])).rejects.toMatchObject({
      code: "reviewer_failed",
    });
  });
});
