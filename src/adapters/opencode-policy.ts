import { randomUUID } from "node:crypto";
import path from "node:path";
import { invalidCli, missingRequirement, reviewerFailed } from "../core/errors.js";
import { providerQualifiedModel, stringCliOption } from "./cli-helpers.js";
import { execCliFile } from "./cli-process.js";
import type { CliInvocation } from "./cli-types.js";
import type {
  ReviewAdapterInput,
  ReviewAdapterPreflightInput,
  ReviewReviewerConfig,
} from "./types.js";

export type OpencodeMajor = 1 | 2;

export const opencodeGeneratedAgentPrefix = "diffwarden-review";

/**
 * Turns repository config off in both major versions. OpenCode 2 reads the second name first, so
 * setting only the first lets an inherited `OPENCODE_CONFIG_PROJECT_DISABLE=0` turn it back on.
 *
 * This is not enough on its own: OpenCode 1.19.6 still loads `.opencode/plugins/*` and the
 * `plugins` list of a repository's `opencode.json` with this set and with `--pure`. Reviews and
 * model listing therefore also run from an empty directory.
 */
export const opencodeProjectConfigOffEnv = {
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
} as const;

export async function detectOpencodeMajor(
  executable: string,
  options: { env?: NodeJS.ProcessEnv | undefined; cwd: string; signal?: AbortSignal | undefined },
): Promise<OpencodeMajor> {
  const probe = async (args: string[]): Promise<string> => {
    try {
      const { stdout, stderr } = await execCliFile(executable, args, {
        cwd: options.cwd,
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        maxBuffer: 1024 * 1024,
        timeout: 20_000,
        closeStdin: true,
      });
      return `${stdout}${stderr}`;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw missingRequirement(`OpenCode executable policy preflight failed: ${detail}`);
    }
  };

  const version = (await probe(["--version"])).match(/\bv?(\d+)\.\d+\.\d+\S*/);
  if (version?.[1] === "1") {
    return 1;
  }
  if (version?.[1] === "2") {
    return 2;
  }
  if (version?.[1] === "0") {
    // Snapshot builds of either line report 0.0.0, so tell them apart by their flags.
    const help = await probe(["run", "--help"]);
    if (/(^|\s)--pure(?=\s|$)/m.test(help)) {
      return 1;
    }
    if (/(^|\s)--standalone(?=\s|$)/m.test(help)) {
      return 2;
    }
  }
  throw missingRequirement(
    `Diffwarden supports OpenCode 1 and 2, but this executable reports ${version?.[0] ?? "no version"}. Configure a supported OpenCode executable.`,
  );
}

/** Settings Diffwarden cannot combine with a read-only OpenCode review. */
export function assertOpencodeReviewSupported(
  major: OpencodeMajor,
  input: Pick<ReviewAdapterPreflightInput, "env" | "reviewer">,
): void {
  if (major === 1) {
    return;
  }
  const agent = stringCliOption(input.reviewer, "agent");
  if (agent !== undefined && agent !== opencodeGeneratedAgentPrefix) {
    throw invalidCli(
      "OpenCode 2 ignores the permission override Diffwarden uses for custom agents, so cliOptions.agent cannot be kept read-only. Remove cliOptions.agent or use OpenCode 1.",
    );
  }
  if ((input.env ?? process.env).OPENCODE_CONFIG_CONTENT !== undefined) {
    throw invalidCli(
      "OpenCode 2 reviews set OPENCODE_CONFIG_CONTENT to enforce read-only access. Unset it for Diffwarden and move that config to a file outside the repository.",
    );
  }
  opencodeV2Model(input.reviewer);
}

/**
 * Config files the user names in the environment may define plugins and MCP servers, so they must
 * not come from the reviewed repository. Relative paths are made absolute because the engine
 * starts in another directory.
 */
export function opencodeConfigPathEnv(
  env: NodeJS.ProcessEnv | undefined,
  cwd: string,
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR"]) {
    const value = (env ?? process.env)[key];
    if (value !== undefined && value !== "") {
      resolved[key] = path.resolve(cwd, value);
    }
  }
  return resolved;
}

export function opencodeConfigInsideRepositoryError(key: string): Error {
  return reviewerFailed(
    `${key} points inside the repository under review, whose config can run plugins and MCP servers. Point it outside the repository before running OpenCode reviews.`,
  );
}

/**
 * OpenCode 2 ignores OPENCODE_PERMISSION and allows every tool by default. The generated agent
 * denies everything but local reads; its config ranks above user config, and its random name keeps
 * another agent definition from merging into it. An unknown agent name makes OpenCode exit.
 */
export function applyOpencodeV2Invocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  readableRoots: readonly string[],
): void {
  const agent = `${opencodeGeneratedAgentPrefix}-${randomUUID()}`;
  const model = opencodeV2Model(input.reviewer);
  // Without --standalone, `run` attaches to a background service that has its own environment.
  invocation.args = ["run", "--standalone", "--format", "json", "--agent", agent];
  if (model !== undefined) {
    invocation.args.push("--model", model);
  }
  const { OPENCODE_PERMISSION: _permission, ...env } = invocation.env ?? {};
  invocation.env = {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      update: "disable",
      share: "disabled",
      automations: false,
      snapshots: false,
      lsp: false,
      formatter: false,
      default_agent: agent,
      plugins: ["-*", "opencode.*"],
      agents: {
        [agent]: {
          mode: "primary",
          description: "Low-tool read-only agent used by Diffwarden review runs.",
          permissions: [
            { action: "*", resource: "*", effect: "deny" },
            ...["read", "glob", "grep"].map((action) => ({
              action,
              resource: "*",
              effect: "allow",
            })),
            ...opencodeReadablePatterns(readableRoots).map((resource) => ({
              action: "external_directory",
              resource,
              effect: "allow",
            })),
          ],
        },
      },
    }),
  };
  invocation.metadata = { ...invocation.metadata, opencodeMajor: "2" };
}

export function opencodeReadablePatterns(roots: readonly string[]): string[] {
  return [...new Set(roots)].flatMap((root) => [root, path.join(root, "*")]);
}

function opencodeV2Model(reviewer: ReviewReviewerConfig): string | undefined {
  const model = providerQualifiedModel(reviewer);
  if (reviewer.effort === undefined || reviewer.effort === "off") {
    return model;
  }
  if (model === undefined || model.includes("#")) {
    throw invalidCli(
      model === undefined
        ? "OpenCode 2 sets effort as part of the model. Set the reviewer's model to use effort."
        : "The OpenCode model already names a variant. Remove it or remove effort.",
    );
  }
  return `${model}#${reviewer.effort}`;
}
