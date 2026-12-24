import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";

/**
 * Some engines run hooks, MCP servers, or plugins that the current directory configures, and
 * offer no switch that turns all of it off. Those engines start in an empty directory and reach
 * the repository by absolute path, so nothing the reviewed code ships is loaded as engine config.
 */
export const neutralWorkspaceEnvKeys = ["PWD", "GIT_DIR", "GIT_WORK_TREE"] as const;

/** Variables that would point an engine back at the repository from the empty directory. */
export const neutralWorkspaceUnsetEnv = ["GIT_DIR", "GIT_WORK_TREE"];

export async function createNeutralWorkspace(tempDir: string): Promise<string> {
  const workspace = path.join(await realpath(tempDir), "workspace");
  await mkdir(workspace, { recursive: true });
  return workspace;
}

/** Environment for running a probe in `workspace` instead of the repository. */
export function neutralWorkspaceEnv(
  env: NodeJS.ProcessEnv | undefined,
  workspace: string,
): NodeJS.ProcessEnv {
  const next = { ...(env ?? process.env), PWD: workspace };
  for (const key of neutralWorkspaceUnsetEnv) {
    Reflect.deleteProperty(next, key);
  }
  return next;
}

export function neutralWorkspacePrompt(repoRoot: string, prompt: string): string {
  return [
    "Workspace note:",
    `- The repository under review is ${path.resolve(repoRoot)}. Your working directory is an empty folder outside it, so give your tools absolute paths under the repository.`,
    "- Project instruction files may not have been loaded for you; read the applicable AGENTS.md files with your read tool.",
    "",
    prompt,
  ].join("\n");
}
