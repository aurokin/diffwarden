import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { reviewerFailed } from "../core/errors.js";

/**
 * `agy -p` runs hooks from the workspace as shell commands without a trust prompt, even with
 * `--sandbox` and with every command denied: hooks are outside its permission engine. There is no
 * switch for this through 1.6.4 (google-antigravity/antigravity-cli#1400), so Diffwarden refuses
 * a repository that ships config agy would execute.
 *
 * Observed with `agy -p /hooks` on 1.1.18 and 1.6.4: agy looks in every workspace folder and its
 * parents up to the first one holding `.git`, or in the workspace folder alone when none does.
 */
const customizationFolders = [".agents", "_agents", ".agent", "_agent"];
const executableFiles = [
  "hooks.json",
  "mcp_config.json",
  "mcp.json",
  "plugins.json",
  "agents.json",
  "workflows.json",
  "sidecars.json",
];

export async function assertNoAntigravityWorkspaceConfig(
  workspaceRoots: readonly string[],
): Promise<void> {
  for (const directory of await searchedDirectories(workspaceRoots)) {
    const found = await executableConfigIn(directory);
    if (found !== undefined) {
      throw reviewerFailed(
        `Antigravity would load ${found}, which can run commands from the repository under review, and it has no option to turn that off (google-antigravity/antigravity-cli#1400). Diffwarden will not run Antigravity here; use another reviewer or remove that config.`,
      );
    }
  }
}

async function searchedDirectories(workspaceRoots: readonly string[]): Promise<string[]> {
  const directories = new Set<string>();
  for (const root of workspaceRoots) {
    const lexical = path.resolve(root);
    for (const start of new Set([lexical, await realpath(lexical).catch(() => lexical)])) {
      const visited: string[] = [];
      let current = start;
      let foundRepository = false;
      while (!foundRepository) {
        visited.push(current);
        foundRepository = await exists(path.join(current, ".git"));
        const parent = path.dirname(current);
        if (parent === current) {
          break;
        }
        current = parent;
      }
      for (const directory of foundRepository ? visited : [start]) {
        directories.add(directory);
      }
    }
  }
  return [...directories];
}

async function executableConfigIn(directory: string): Promise<string | undefined> {
  for (const folder of await matchingEntries(directory, customizationFolders)) {
    for (const file of await matchingEntries(folder, executableFiles)) {
      return file;
    }
    for (const plugins of await matchingEntries(folder, ["plugins"])) {
      // Other agents keep plain files here, such as a marketplace.json agy does not read.
      for (const entry of await entriesOf(plugins)) {
        if (!(await isRegularFile(entry))) {
          return entry;
        }
      }
    }
    // A custom agent's frontmatter can declare hooks, plugins, and MCP servers.
    for (const agents of await matchingEntries(folder, ["agents"])) {
      for (const entry of await entriesOf(agents)) {
        if (path.basename(entry) !== ".gitkeep") {
          return entry;
        }
      }
    }
    // Markdown workflows are prompts; anything else is a Python workflow or its manifest.
    for (const workflows of await matchingEntries(folder, ["workflows"])) {
      for (const entry of await entriesOf(workflows)) {
        const name = path.basename(entry);
        const inert = name === ".gitkeep" || foldName(name).endsWith(".md");
        if (!inert || !(await isRegularFile(entry))) {
          return entry;
        }
      }
    }
  }
  // Sets environment variables and can point agy at another folder of hooks and plugins.
  for (const folder of await matchingEntries(directory, [".gemini"])) {
    for (const file of await matchingEntries(folder, ["config.json"])) {
      return file;
    }
  }
  return undefined;
}

/**
 * Compare real directory entries, not just the expected spelling: APFS opens `.agentſ/hookſ.json`
 * as `.agents/hooks.json`, and agy loads it. The direct lookup covers any file system rule the
 * folding below misses.
 */
async function matchingEntries(directory: string, names: readonly string[]): Promise<string[]> {
  const matches = (await entriesOf(directory)).filter((entry) =>
    names.includes(foldName(path.basename(entry))),
  );
  if (matches.length === 0) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (await exists(candidate)) {
        matches.push(candidate);
      }
    }
  }
  return matches;
}

function foldName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKC");
}

async function entriesOf(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).map((name) => path.join(directory, name));
  } catch (error) {
    if (isMissing(error)) {
      return [];
    }
    throw unreadable(directory, error);
  }
}

async function isRegularFile(entry: string): Promise<boolean> {
  try {
    return (await stat(entry)).isFile();
  } catch (error) {
    if (isMissing(error)) {
      return true;
    }
    throw unreadable(entry, error);
  }
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate);
    return true;
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw unreadable(candidate, error);
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function unreadable(target: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return reviewerFailed(
    `Diffwarden could not check ${target} for config that Antigravity would execute: ${detail}`,
  );
}
