import { constants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { invalidCli, missingAuth } from "../core/errors.js";
import {
  type TomlStatement,
  parseTomlStatements,
  tomlString,
  tomlStringValue,
} from "./codex-toml.js";
import {
  codexCliIgnoredRulesArg,
  codexCliIgnoredUserConfigArg,
  codexReviewConfigOverrides,
  codexReviewHomeConfigToml,
} from "./codex-tool-policy.js";

/**
 * Codex runs a repository's `.codex` MCP servers and hooks when CODEX_HOME marks that
 * repository trusted. Reviews therefore run against a temporary CODEX_HOME that carries only
 * the settings below. It must have no `[projects]` entry at all: an explicit
 * `trust_level = "untrusted"` blocks the same things but also drops the repository's
 * AGENTS.md (verified on codex-cli 0.177.3 and 0.180.0).
 */
const carriedTopLevelKeys = new Set([
  // Which model serves the review, and how to reach and authenticate against it.
  "model",
  "review_model",
  "model_provider",
  "model_reasoning_effort",
  "model_catalog_json",
  "service_tier",
  "openai_base_url",
  "chatgpt_base_url",
  "forced_login_method",
  "forced_chatgpt_workspace_id",
  // How AGENTS.md files are discovered.
  "project_doc_max_bytes",
  "project_doc_fallback_filenames",
  "project_root_markers",
]);
const carriedTables = new Set([
  "model_providers",
  // User restrictions and opt-outs that isolation must not silently relax.
  "shell_environment_policy",
  "analytics",
  // Selects the sandbox implementation on Windows.
  "windows",
]);

const authFile = "auth.json";
/** Codex locks this file while it saves refreshed tokens. */
const authLockFile = "auth.lock";
/** Codex loads provider API keys for `env_key` from this file. */
const envFile = ".env";
const globalInstructionFiles = ["AGENTS.md", "AGENTS.override.md"];

export type IsolatedCodexHomeOptions = {
  sourceHome: string;
  /** Prefix for the temporary directory, as for `mkdtemp`. */
  prefix: string;
  modelProvider?: string | undefined;
  inheritWebSearch: boolean;
  /** Keep the user's own CODEX_HOME AGENTS.md. */
  globalInstructions?: boolean;
};

export async function createIsolatedCodexHome(options: IsolatedCodexHomeOptions): Promise<string> {
  const statements = parseTomlStatements((await readSourceConfig(options.sourceHome)) ?? "");
  const codexHome = await mkdtemp(options.prefix);
  try {
    await mkdir(path.join(codexHome, "workspace"));
    for (const file of [
      authFile,
      envFile,
      ...(options.globalInstructions === true ? globalInstructionFiles : []),
    ]) {
      await linkIfReadable(path.join(options.sourceHome, file), path.join(codexHome, file));
    }
    await linkAuthLock(options.sourceHome, codexHome);
    // Provider tables may hold inline credentials.
    await writeFile(path.join(codexHome, "config.toml"), isolatedCodexConfig(statements, options), {
      encoding: "utf8",
      mode: 0o600,
    });
    return codexHome;
  } catch (error) {
    await rm(codexHome, { force: true, recursive: true });
    throw error;
  }
}

/**
 * Home and extra arguments for `codex exec`.
 *
 * A login stored in the OS keyring is keyed by the CODEX_HOME path, so a temporary home
 * cannot see it. Those runs keep the real home but ignore its config.toml, which removes the
 * trust entries just the same.
 */
export async function prepareCodexCliHome(options: {
  env: NodeJS.ProcessEnv;
  tempDir: string;
  modelProvider?: string | undefined;
  inheritWebSearch: boolean;
}): Promise<{ codexHome: string; globalArgs: string[]; execArgs: string[] }> {
  const sourceHome = codexCliHome(options.env);
  const statements = parseTomlStatements((await readSourceConfig(sourceHome)) ?? "");
  const store = topLevelString(statements, "cli_auth_credentials_store");
  const usesKeyring =
    store === "keyring" ||
    (store === "auto" && !(await isReadable(path.join(sourceHome, authFile))));
  const provider = options.modelProvider ?? topLevelString(statements, "model_provider");

  if (!usesKeyring || hasCodexEnvAuth(options.env) || !needsCodexLogin(statements, provider)) {
    return {
      codexHome: await createIsolatedCodexHome({
        sourceHome,
        prefix: path.join(options.tempDir, "codex-home-"),
        modelProvider: options.modelProvider,
        inheritWebSearch: options.inheritWebSearch,
        globalInstructions: true,
      }),
      globalArgs: [],
      execArgs: [],
    };
  }
  if (provider !== undefined && isCustomProvider(statements, provider)) {
    // Its table could only be passed as arguments, which would expose inline credentials.
    throw missingAuth(
      `Codex provider "${provider}" uses a login stored in the OS keyring, which isolated reviews cannot read. Set cli_auth_credentials_store = "file" in ${path.join(sourceHome, "config.toml")} and run "codex login" again`,
    );
  }

  const environmentPolicy = statements.find(
    ({ table, key }) =>
      table.length === 0 && key?.length === 1 && key[0] === "shell_environment_policy",
  );
  if (/[{,]\s*["']?set["']?\s*=/.test(environmentPolicy?.value ?? "")) {
    // `set` may hold secrets, and the rest of the policy must not be dropped with it.
    throw invalidCli(
      `Codex uses a login stored in the OS keyring, so Diffwarden would have to pass shell_environment_policy.set as visible command arguments. In ${path.join(sourceHome, "config.toml")}, write that setting as [shell_environment_policy] and [shell_environment_policy.set] tables instead of an inline table`,
    );
  }

  const overrides = [
    ...codexReviewConfigOverrides,
    `cli_auth_credentials_store=${tomlString(store ?? "keyring")}`,
    ...(options.modelProvider !== undefined
      ? [`model_provider=${tomlString(options.modelProvider)}`]
      : []),
    ...carriedStatements(statements, options, sourceHome).flatMap((statement) =>
      fallbackOverride(statement),
    ),
  ];
  return {
    codexHome: sourceHome,
    globalArgs: overrides.flatMap((override) => ["-c", override]),
    execArgs: [codexCliIgnoredUserConfigArg, codexCliIgnoredRulesArg],
  };
}

/** The home `codex` itself would use. */
export function codexCliHome(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME?.trim() || path.join(env.HOME?.trim() || homedir(), ".codex");
}

function isolatedCodexConfig(
  statements: TomlStatement[],
  options: IsolatedCodexHomeOptions,
): string {
  const carried = carriedStatements(statements, options, options.sourceHome);
  const isTopLevel = (statement: TomlStatement) => statement.table.length === 0;
  return [
    ...carried.filter(isTopLevel).map((statement) => statement.raw),
    ...(options.modelProvider !== undefined
      ? [`model_provider = ${tomlString(options.modelProvider)}`]
      : []),
    codexReviewHomeConfigToml,
    ...carried.filter((statement) => !isTopLevel(statement)).map((statement) => statement.raw),
    "",
  ].join("\n");
}

function carriedStatements(
  statements: TomlStatement[],
  options: { modelProvider?: string | undefined; inheritWebSearch: boolean },
  sourceHome: string,
): TomlStatement[] {
  return statements
    .filter((statement) => {
      const root = statement.table[0] ?? statement.key?.[0] ?? "";
      if (carriedTables.has(root)) {
        return true;
      }
      if (statement.table.length > 0) {
        return false;
      }
      if (root === "model_provider") {
        return options.modelProvider === undefined;
      }
      return carriedTopLevelKeys.has(root) || (root === "web_search" && options.inheritWebSearch);
    })
    .flatMap((statement) => anchorRelativePaths(statement, statements, sourceHome));
}

/**
 * Codex resolves these paths against the directory holding config.toml, which is about to
 * change. A provider's `auth.cwd` also defaults to that directory.
 */
function anchorRelativePaths(
  statement: TomlStatement,
  statements: TomlStatement[],
  sourceHome: string,
): TomlStatement[] {
  const fullPath = statementPath(statement);
  if (fullPath === undefined || statement.key === undefined) {
    return [statement];
  }
  const isProviderAuth = fullPath[0] === "model_providers" && fullPath[2] === "auth";
  if (
    (fullPath.length === 1 && fullPath[0] === "model_catalog_json") ||
    (isProviderAuth && fullPath[3] === "cwd")
  ) {
    const value = tomlStringValue(statement.value);
    if (value === undefined || value.startsWith("~") || path.isAbsolute(value)) {
      return [statement];
    }
    return [assignment(statement, statement.key, path.resolve(sourceHome, value))];
  }
  if (isProviderAuth && fullPath[3] === "command") {
    const hasCwd = statements.some((other) => {
      const otherPath = statementPath(other);
      return (
        otherPath?.length === 4 &&
        otherPath[3] === "cwd" &&
        otherPath.slice(0, 3).every((part, index) => part === fullPath[index])
      );
    });
    return hasCwd
      ? [statement]
      : [statement, assignment(statement, [...statement.key.slice(0, -1), "cwd"], sourceHome)];
  }
  if (isProviderAuth && fullPath.length === 3 && statement.value?.startsWith("{")) {
    const inlineCwd = /([{,]\s*cwd\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')/;
    const cwd = tomlStringValue(inlineCwd.exec(statement.value)?.[2]);
    if (cwd !== undefined && (cwd.startsWith("~") || path.isAbsolute(cwd))) {
      return [statement];
    }
    const value =
      cwd !== undefined
        ? statement.value.replace(
            inlineCwd,
            (_match, prefix: string) => `${prefix}${tomlString(path.resolve(sourceHome, cwd))}`,
          )
        : `{ cwd = ${tomlString(sourceHome)}, ${statement.value.slice(1).trimStart()}`;
    return [{ ...statement, value, raw: `${tomlKey(statement.key)} = ${value}` }];
  }
  return [statement];
}

function assignment(base: TomlStatement, key: string[], text: string): TomlStatement {
  const value = tomlString(text);
  return { ...base, key, value, raw: `${tomlKey(key)} = ${value}` };
}

function tomlKey(key: string[]): string {
  return key.map((part) => (/^[A-Za-z0-9_-]+$/.test(part) ? part : tomlString(part))).join(".");
}

function statementPath(statement: TomlStatement): string[] | undefined {
  return statement.key === undefined ? undefined : [...statement.table, ...statement.key];
}

/** `-c` splits keys on every dot, and arguments are visible to other local processes. */
function fallbackOverride(statement: TomlStatement): string[] {
  const fullPath = statementPath(statement);
  if (
    fullPath === undefined ||
    fullPath[0] === "model_providers" ||
    (fullPath[0] === "shell_environment_policy" && fullPath[1] === "set") ||
    !fullPath.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
  ) {
    return [];
  }
  return [`${fullPath.join(".")}=${statement.value ?? ""}`];
}

function topLevelString(statements: TomlStatement[], key: string): string | undefined {
  return tomlStringValue(
    statements.find(
      (statement) =>
        statement.table.length === 0 && statement.key?.length === 1 && statement.key[0] === key,
    )?.value,
  );
}

function isCustomProvider(statements: TomlStatement[], provider: string): boolean {
  return (
    provider !== "openai" &&
    statements.some((statement) => {
      const fullPath = [...statement.table, ...(statement.key ?? [])];
      return fullPath[0] === "model_providers" && fullPath[1] === provider;
    })
  );
}

/** Custom providers bring their own credentials unless they opt into the Codex login. */
function needsCodexLogin(statements: TomlStatement[], provider: string | undefined): boolean {
  if (provider === undefined || !isCustomProvider(statements, provider)) {
    return true;
  }
  return statements.some((statement) => {
    const fullPath = statementPath(statement);
    if (fullPath?.[0] !== "model_providers" || fullPath[1] !== provider) {
      return false;
    }
    return fullPath.length === 2
      ? /requires_openai_auth\s*=\s*true/.test(statement.value ?? "")
      : fullPath[2] === "requires_openai_auth" && statement.value === "true";
  });
}

function hasCodexEnvAuth(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CODEX_API_KEY?.trim() || env.CODEX_ACCESS_TOKEN?.trim());
}

async function readSourceConfig(sourceHome: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(sourceHome, "config.toml"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Share the source home's lock, so a review and the user's own Codex never save refreshed
 * tokens to the same auth.json at once. The link may dangle; Codex creates the file through it.
 */
async function linkAuthLock(sourceHome: string, codexHome: string): Promise<void> {
  try {
    if ((await lstat(path.join(codexHome, authFile))).isSymbolicLink()) {
      await symlink(path.resolve(sourceHome, authLockFile), path.join(codexHome, authLockFile));
    }
  } catch {
    // No auth.json, or it was copied on a platform without symlinks: nothing is shared.
  }
}

/**
 * Link rather than copy: Codex writes refreshed tokens through the link, so the user's own
 * login stays current. Platforms without symlinks fall back to a copy.
 */
async function linkIfReadable(source: string, target: string): Promise<void> {
  if (!(await isReadable(source))) {
    return;
  }
  try {
    await symlink(path.resolve(source), target);
  } catch {
    await copyFile(source, target);
  }
}

async function isReadable(file: string): Promise<boolean> {
  try {
    await access(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}
