import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { missingRequirement } from "../core/errors.js";

/**
 * Droid executes configuration it finds in the repository under review: hooks
 * (SessionStart, UserPromptSubmit, ...), MCP servers, and the hooks and MCP
 * servers of plugins that project settings enable. MCP servers start even for
 * `droid exec --list-tools`. Probed on 2026-12-24 with 0.193.0, 0.211.0, 1.28.0,
 * 1.34.0, 1.37.0, and 1.41.0:
 *
 * - `--require-folder-trust` / FACTORY_REQUIRE_FOLDER_TRUST=1 (in 1.34.0, absent
 *   in 1.28.0) withholds all of it, but only while nothing lifts trust.
 * - Trust is lifted by FACTORY_TRUST_FOLDER, by a `trustedFolders` entry in the
 *   user's settings, and on machines Droid considers remote.
 * - 0.193.0 runs `bunfig.toml` preload scripts from its process cwd, even for
 *   `droid --version`, so no Droid process may start inside the repository.
 */
export const droidFolderTrustFlag = "--require-folder-trust";
/**
 * Droid prints this on stderr for every guarded run. It is not a failure, it would hide the
 * real one, and following its advice would lift the guard.
 */
export const droidFolderTrustNotice = /^\[exec\] Folder trust is required .*(?:\r?\n|$)/gm;

const droidFolderTrustEnv = {
  FACTORY_REQUIRE_FOLDER_TRUST: "1",
  // "0" instead of unset: the SDK merges process.env underneath the given env.
  FACTORY_TRUST_FOLDER: "0",
} as const;

// `.agents/` and `.agent/` only supply skills and commands, which run nothing on
// their own and are unreachable through the review tool allowlist.
const executableConfigEntries = [
  "hooks.json",
  "mcp.json",
  "settings.json",
  "settings.local.json",
  "droids",
  "plugins",
] as const;

export function droidGuardedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, ...droidFolderTrustEnv };
}

/** Run `use` with an empty directory outside the repository as Droid's process cwd. */
export async function withDroidNeutralDirectory<T>(
  input: { cwd: string; env: NodeJS.ProcessEnv },
  use: (directory: string) => Promise<T>,
): Promise<T> {
  const configured = [input.env.TMPDIR, input.env.TMP, input.env.TEMP].find((value) =>
    value?.trim(),
  );
  const parent = configured === undefined ? tmpdir() : path.resolve(input.cwd, configured.trim());
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(path.join(parent, "diffwarden-droid-"));
  try {
    await assertDroidNeutralDirectory(directory, input.env);
    return await use(directory);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

/** A temporary directory is only neutral if Droid finds no configuration above it. */
export async function assertDroidNeutralDirectory(
  directory: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const found = await executableRepoConfig(directory, env);
  if (found.length > 0) {
    throw missingRequirement(
      `Refusing to run Droid: its temporary directory is inside a repository with executable configuration (${found.join(", ")}). Set TMPDIR, TMP, or TEMP to a directory outside it.`,
    );
  }
}

/** Refuse to start Droid where it would execute the reviewed repository's configuration. */
export async function assertDroidIgnoresRepoConfig(input: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  folderTrustSupported: boolean;
}): Promise<void> {
  const reason = input.folderTrustSupported
    ? await folderTrustLiftedReason(input.cwd, input.env)
    : `this Droid version does not support ${droidFolderTrustFlag}`;
  if (reason === undefined) return;

  const found = await executableRepoConfig(input.cwd, input.env);
  if (found.length === 0) return;
  const remedy = input.folderTrustSupported
    ? "Remove what grants the trust, or remove these files from the checkout"
    : "Upgrade Droid to a version whose `droid exec --help` lists that flag, or remove these files from the checkout";
  throw missingRequirement(
    `Refusing to run Droid: it would load executable configuration from the reviewed repository (${found.join(", ")}), because ${reason}. ${remedy}.`,
  );
}

/** Why Droid would load the folder's configuration despite the trust requirement. */
async function folderTrustLiftedReason(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const machineType = env.FACTORY_MACHINE_TYPE;
  if (
    env.FACTORY_COMPUTER_ID ||
    env.REMOTE_MACHINE_ID ||
    (machineType && machineType !== "local")
  ) {
    return "Droid does not enforce folder trust on a Factory-managed machine (FACTORY_COMPUTER_ID, FACTORY_MACHINE_TYPE, or REMOTE_MACHINE_ID is set)";
  }

  // An entry covers everything beneath it and is matched by file identity, so
  // case, Unicode, and symlink aliases of a trusted folder count as well.
  const ancestors = await identityChain(cwd);
  for (const name of ["settings.json", "settings.local.json"]) {
    const file = path.join(droidHome(env), ".factory", name);
    const keys = await trustedFolderKeys(file);
    if (keys === undefined) return `the trusted folders in ${file} could not be read`;
    for (const key of keys) {
      const folder = path.resolve(
        cwd,
        key.replace(/^~(?=$|[\\/])/, () => droidHome(env)),
      );
      const folderIdentity = await identity(folder);
      if (folderIdentity !== undefined && ancestors.has(folderIdentity)) {
        return `trustedFolders in ${file} trusts ${key}`;
      }
    }
  }
  return undefined;
}

/** `undefined` means the file exists but its trust entries are unknown. */
async function trustedFolderKeys(file: string): Promise<string[] | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return isMissing(error) ? [] : undefined;
  }
  if (!text.includes("trustedFolders") && !text.includes("\\u")) return [];
  try {
    const settings: unknown = JSON.parse(text);
    const folders = isRecord(settings) ? settings.trustedFolders : undefined;
    return isRecord(folders) ? Object.keys(folders) : [];
  } catch {
    // Droid also accepts comments and trailing commas, which JSON.parse does not.
    return undefined;
  }
}

async function executableRepoConfig(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const userConfig = await identity(path.join(droidHome(env), ".factory"));
  const found: string[] = [];
  const seen = new Set<string>();
  for (const directory of await searchedDirectories(cwd)) {
    const config = path.join(directory, ".factory");
    if (!(await entryExists(config))) continue;
    const configIdentity = await identity(config);
    if (configIdentity !== undefined) {
      if (configIdentity === userConfig || seen.has(configIdentity)) continue;
      seen.add(configIdentity);
    }
    for (const name of executableConfigEntries) {
      const entry = path.join(config, name);
      if ((await entryExists(entry)) && !(await isEmptyDirectory(entry))) {
        found.push(await onDiskPath(config, name));
      }
    }
  }
  return found;
}

/**
 * Droid searches from the cwd up to the git root. Versions differ in what they
 * accept as a git root, so continue to the outermost `.git` for a safe superset.
 */
async function searchedDirectories(cwd: string): Promise<string[]> {
  const directories = new Set<string>();
  for (const start of new Set([path.resolve(cwd), await realpathOrSelf(cwd)])) {
    const chain = ancestorChain(start);
    let end = 1;
    for (const [index, directory] of chain.entries()) {
      if (await entryExists(path.join(directory, ".git"))) end = index + 1;
    }
    for (const directory of chain.slice(0, end)) directories.add(directory);
  }
  return [...directories];
}

/**
 * Let the filesystem resolve the name, exactly as Droid's own open() does. On a
 * case-insensitive volume that also finds aliases such as `.Factory` or
 * `hooKs.json` (Kelvin sign), which comparing spellings would miss.
 */
async function entryExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    // Anything unreadable counts as present so the guard fails closed.
    return !isMissing(error);
  }
}

async function isEmptyDirectory(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length === 0;
  } catch {
    return false;
  }
}

/** Report the entry as it is spelled on disk, which may be an alias of `name`. */
async function onDiskPath(directory: string, name: string): Promise<string> {
  try {
    const entries = await readdir(directory);
    if (!entries.includes(name)) {
      const target = fileIdentity(await lstat(path.join(directory, name), { bigint: true }));
      for (const entry of entries) {
        const candidate = path.join(directory, entry);
        if (fileIdentity(await lstat(candidate, { bigint: true })) === target) return candidate;
      }
    }
  } catch {
    // The canonical name below still identifies the file.
  }
  return path.join(directory, name);
}

async function identityChain(directory: string): Promise<Set<string>> {
  const starts = new Set([path.resolve(directory), await realpathOrSelf(directory)]);
  const identities = await Promise.all([...starts].flatMap(ancestorChain).map(identity));
  return new Set(identities.filter((value) => value !== undefined));
}

async function identity(file: string): Promise<string | undefined> {
  try {
    return fileIdentity(await stat(file, { bigint: true }));
  } catch {
    return undefined;
  }
}

function fileIdentity(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`;
}

function ancestorChain(directory: string): string[] {
  const chain = [directory];
  for (let next = path.dirname(directory); next !== chain.at(-1); next = path.dirname(next)) {
    chain.push(next);
  }
  return chain;
}

async function realpathOrSelf(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    return path.resolve(file);
  }
}

function droidHome(env: NodeJS.ProcessEnv): string {
  return env.FACTORY_HOME_OVERRIDE || env.HOME || env.USERPROFILE || homedir();
}

function isMissing(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
