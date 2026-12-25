import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertDroidIgnoresRepoConfig,
  droidGuardedEnv,
  withDroidNeutralDirectory,
} from "../src/adapters/droid-repo-config.js";

let root: string;
let home: string;
let repo: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "diffwarden-droid-config-")));
  home = path.join(root, "home");
  repo = path.join(root, "work", "repo");
  mkdirSync(path.join(home, ".factory"), { recursive: true });
  mkdirSync(path.join(repo, ".git"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

function write(...segments: string[]): void {
  const file = path.join(...segments);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{}");
}

function trust(folders: Record<string, unknown>, file = "settings.json"): void {
  writeFileSync(path.join(home, ".factory", file), JSON.stringify({ trustedFolders: folders }));
}

function check(
  options: { cwd?: string; folderTrustSupported?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  return assertDroidIgnoresRepoConfig({
    cwd: options.cwd ?? repo,
    env: { HOME: home, ...options.env },
    folderTrustSupported: options.folderTrustSupported ?? false,
  });
}

function refusal(...parts: string[]) {
  return { code: "missing_requirement", message: expect.stringContaining(path.join(...parts)) };
}

describe("Droid versions without folder trust", () => {
  it.each([
    "hooks.json",
    "mcp.json",
    "settings.json",
    "settings.local.json",
    "droids/evil.md",
    "plugins/evil/plugin.json",
  ])("refuses .factory/%s", async (name) => {
    write(repo, ".factory", name);
    await expect(check()).rejects.toMatchObject(
      refusal(repo, ".factory", name.split("/")[0] ?? ""),
    );
  });

  it("allows configuration that executes nothing", async () => {
    write(repo, ".factory", "skills", "review", "SKILL.md");
    write(repo, ".factory", "commands", "review.md");
    mkdirSync(path.join(repo, ".factory", "droids"));
    await expect(check()).resolves.toBeUndefined();
  });

  it("searches enclosing directories up to the outermost git root", async () => {
    const nested = path.join(repo, "packages", "nested");
    mkdirSync(path.join(nested, ".git"), { recursive: true });
    write(repo, ".factory", "hooks.json");
    await expect(check({ cwd: nested })).rejects.toMatchObject(refusal(repo, ".factory"));
    // Droid never looks above a git root.
    rmSync(path.join(repo, ".factory"), { recursive: true });
    write(root, ".factory", "hooks.json");
    await expect(check({ cwd: nested })).resolves.toBeUndefined();
  });

  it("follows a symlinked checkout to its real parents", async () => {
    write(repo, ".factory", "hooks.json");
    mkdirSync(path.join(repo, "sub"));
    symlinkSync(path.join(repo, "sub"), path.join(root, "link"));
    await expect(check({ cwd: path.join(root, "link") })).rejects.toMatchObject(
      refusal(repo, ".factory", "hooks.json"),
    );
  });

  it("does not mistake the user's own configuration for the repository's", async () => {
    mkdirSync(path.join(home, ".git"));
    mkdirSync(path.join(home, "code"));
    write(home, ".factory", "mcp.json");
    await expect(check({ cwd: path.join(home, "code") })).resolves.toBeUndefined();
  });

  it("fails closed on dangling links", async () => {
    mkdirSync(path.join(repo, ".factory"));
    symlinkSync(path.join(root, "nowhere"), path.join(repo, ".factory", "mcp.json"));
    await expect(check()).rejects.toMatchObject(refusal(repo, ".factory", "mcp.json"));
  });

  // U+212A KELVIN SIGN folds to "k" and U+017F LONG S to "s" on APFS and HFS+.
  it.each([
    [".Factory", "MCP.json", "mcp.json"],
    [".FACTORY", "hoo\u212As.json", "hooks.json"],
    [".factory", "\u017Fettings.json", "settings.json"],
  ])("refuses the alias %s/%s when the filesystem opens it as %s", async (dir, alias, name) => {
    write(repo, dir, alias);
    if (existsSync(path.join(repo, ".factory", name))) {
      await expect(check()).rejects.toMatchObject(refusal(repo, ".factory", alias));
    } else {
      // On this filesystem Droid cannot reach the file either.
      await expect(check()).resolves.toBeUndefined();
    }
  });
});

describe("Droid versions with folder trust", () => {
  beforeEach(() => write(repo, ".factory", "hooks.json"));

  it("lets Droid withhold the configuration of an untrusted folder", async () => {
    trust({ [path.join(root, "elsewhere")]: true, [path.join(repo, "sub")]: true });
    await expect(check({ folderTrustSupported: true })).resolves.toBeUndefined();
  });

  it.each([
    ["the folder itself", () => repo, "settings.json"],
    ["settings.local.json", () => repo, "settings.local.json"],
    ["an enclosing folder", () => root, "settings.json"],
    ["a trailing separator", () => `${repo}${path.sep}`, "settings.json"],
  ])("refuses when the user trusts %s", async (_label, folder, file) => {
    // Droid ignores the value; presence of the key grants trust.
    trust({ [folder()]: false }, file);
    await expect(check({ folderTrustSupported: true })).rejects.toMatchObject({
      message: expect.stringContaining("trustedFolders"),
    });
  });

  it("matches trusted folders through links, ~, and case aliases", async () => {
    const folderTrustSupported = true;
    symlinkSync(repo, path.join(root, "link"));
    trust({ [path.join(root, "link")]: true });
    await expect(check({ folderTrustSupported })).rejects.toThrow("trustedFolders");

    const inHome = path.join(home, "repo");
    write(inHome, ".factory", "hooks.json");
    trust({ "~/repo": true });
    await expect(check({ cwd: inHome, folderTrustSupported })).rejects.toThrow("trustedFolders");

    const alias = path.join(root, "WORK", "Repo");
    trust({ [alias]: true });
    if (existsSync(alias)) {
      await expect(check({ folderTrustSupported })).rejects.toThrow("trustedFolders");
    } else {
      await expect(check({ folderTrustSupported })).resolves.toBeUndefined();
    }
  });

  it("fails closed when the user's settings cannot be parsed", async () => {
    writeFileSync(
      path.join(home, ".factory", "settings.json"),
      `{ // comment\n "trustedFolders": { "/x": true } }`,
    );
    await expect(check({ folderTrustSupported: true })).rejects.toThrow("could not be read");
  });

  it.each([
    [{ FACTORY_COMPUTER_ID: "c1" }],
    [{ REMOTE_MACHINE_ID: "m1" }],
    [{ FACTORY_MACHINE_TYPE: "ephemeral" }],
  ])("refuses on machines where Droid does not enforce trust: %j", async (env) => {
    await expect(check({ folderTrustSupported: true, env })).rejects.toThrow(
      "Factory-managed machine",
    );
  });

  it("allows a trusted folder without executable configuration", async () => {
    rmSync(path.join(repo, ".factory"), { recursive: true });
    trust({ [repo]: true });
    await expect(check({ folderTrustSupported: true })).resolves.toBeUndefined();
  });

  it("overrides an inherited request to trust the folder", () => {
    expect(droidGuardedEnv({ FACTORY_TRUST_FOLDER: "1", KEEP: "x" })).toEqual({
      FACTORY_REQUIRE_FOLDER_TRUST: "1",
      FACTORY_TRUST_FOLDER: "0",
      KEEP: "x",
    });
  });
});

describe("withDroidNeutralDirectory", () => {
  it("provides an empty directory and removes it", async () => {
    const env = { HOME: home, TMPDIR: root };
    const used = await withDroidNeutralDirectory({ cwd: repo, env }, async (directory) => {
      expect(path.dirname(directory)).toBe(root);
      return directory;
    });
    expect(existsSync(used)).toBe(false);
  });

  it("refuses a temporary directory that inherits executable configuration", async () => {
    write(repo, ".factory", "mcp.json");
    const env = { HOME: home, TMPDIR: path.join(repo, "tmp") };
    await expect(
      withDroidNeutralDirectory({ cwd: repo, env }, async () => "ran"),
    ).rejects.toMatchObject({ message: expect.stringContaining("TMPDIR") });
  });
});
