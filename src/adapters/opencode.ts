import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { missingAuth } from "../core/errors.js";
import { cliExecutable } from "./cli-helpers.js";
import { execCliFile, resolveExecutable } from "./cli-process.js";
import { createNeutralWorkspace, neutralWorkspaceEnv } from "./neutral-workspace.js";
import {
  detectOpencodeMajor,
  opencodeConfigInsideRepositoryError,
  opencodeConfigPathEnv,
  opencodeProjectConfigOffEnv,
} from "./opencode-policy.js";
import type { ListModelsInput, ModelCatalogEntry } from "./types.js";
import { pathIsInsideReviewWorkspace } from "./workspace-paths.js";

/**
 * Opencode model listing: shell `opencode models` and take each plain `provider/model` line as
 * an id. Ids only, deliberately — opencode's effort variants are arbitrary model-specific
 * strings delivered verbatim as `--variant`, so there is no effort metadata to narrow with,
 * and the effort menu stays full exactly as it is today.
 */
export async function opencodeListModels(input: ListModelsInput): Promise<ModelCatalogEntry[]> {
  const executable = await resolveExecutable(cliExecutable(input.reviewer, "opencode"), input.env);
  const cwd = input.cwd ?? process.cwd();
  const configPathEnv = opencodeConfigPathEnv(input.env, cwd);
  for (const [key, configPath] of Object.entries(configPathEnv)) {
    if (await pathIsInsideReviewWorkspace([cwd], configPath)) {
      throw opencodeConfigInsideRepositoryError(key);
    }
  }
  // `opencode models` loads the plugins and MCP servers of the directory it runs in.
  const tempDir = await mkdtemp(path.join(tmpdir(), "diffwarden-opencode-models-"));
  try {
    const workspace = await createNeutralWorkspace(tempDir);
    const options = {
      cwd: workspace,
      env: {
        ...neutralWorkspaceEnv(input.env, workspace),
        ...configPathEnv,
        ...opencodeProjectConfigOffEnv,
      },
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    };
    const major = await detectOpencodeMajor(executable, options);
    const args = major === 2 ? ["models", "--standalone"] : ["models"];
    const { stdout } = await execCliFile(executable, args, { ...options, closeStdin: true });
    return parseOpencodeModels(stdout, input.reviewer.provider);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/not (logged|signed) in|unauthorized|unauthenticated|log ?in|authenticat/i.test(detail)) {
      throw missingAuth('opencode is not authenticated — run "opencode auth login"');
    }
    throw error;
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

/**
 * One `provider/model` id per line; anything else (banners, blank lines, log noise with
 * spaces) is skipped, so an empty result degrades to the catalog session's "unavailable".
 *
 * A provider-scoped reviewer gets BARE ids under its provider: the provider already rides in
 * the reviewer's own `provider` field, and a qualified value would double-qualify the CLI
 * invocation (`--model anthropic/anthropic/...`).
 */
export function parseOpencodeModels(stdout: string, provider?: string): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const id = line.trim();
    if (id === "" || id.includes(" ") || !id.includes("/")) {
      continue;
    }
    if (provider === undefined) {
      entries.push({ value: id });
    } else if (id.startsWith(`${provider}/`)) {
      entries.push({ value: id.slice(provider.length + 1) });
    }
  }
  return entries;
}
