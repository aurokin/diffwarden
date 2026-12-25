import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type {
  CopilotClient,
  CopilotClientOptions,
  CopilotSession,
  CreateSessionOptions,
  SessionEvent,
} from "@microsoft/copilot-sdk";
import { normalizeJsonLikeAdapterOutput } from "../core/adapter-output.js";
import {
  DiffwardenError,
  missingAuth,
  missingRequirement,
  reviewerFailed,
} from "../core/errors.js";
import { tryGetRepoRoot } from "../core/git.js";
import { reviewResultPortableJsonSchema } from "../core/schema.js";
import { providerQualifiedModel } from "./cli-helpers.js";
import { execCliFile, resolveExecutable } from "./cli-process.js";
import {
  copilotCliRemoteOptOuts,
  copilotCliReviewPolicyCliFlags,
  copilotReviewExcludedTools,
  copilotReviewPolicyMetadata,
  copilotReviewToolGap,
  copilotSdkReviewAvailableTools,
  copilotToolGapMessage,
  copilotUnsafeEnvKeys,
  createCopilotSdkPermissionHandler,
} from "./copilot-tool-policy.js";
import {
  effortResolutionMetadata,
  modelResolutionMetadata,
  sdkOutputMetadata,
  sdkPreflightMetadata,
} from "./metadata.js";
import { activitySinkFromDebugOutput } from "./reviewer-activity.js";
import type {
  ListModelsInput,
  ModelCatalogEntry,
  ReviewAdapter,
  ReviewAdapterInput,
  ReviewAdapterOutput,
  ReviewAdapterPreflightInput,
  ReviewAdapterPreflightResult,
  ReviewReviewerConfig,
} from "./types.js";
import { pathIsInsideReviewWorkspace } from "./workspace-paths.js";

// Preflight imports this package directly so broken/missing published entrypoints fail before run.
const copilotPackageName = "@microsoft/copilot-sdk";
const defaultCopilotExecutable = "copilot";
const copilotRuntimeArgs = ["--no-auto-update", "--no-remote"];
const maxSdkWaitMs = 2_147_483_647;
const copilotIdleWithoutAssistantMessageSettleMs = 250;
const copilotToolProbeTimeoutMs = 20_000;
const copilotToolProbeProvider = "diffwarden-probe";
const copilotToolProbeProviderUrl = "http://127.0.0.1:9/v1";
const require = createRequire(import.meta.url);
const copilotAuthStateKeys = new Set([
  "copilotTokens",
  "lastLoggedInUser",
  "loggedInUsers",
  "staff",
]);
const copilotSdkProcessEnvUnsetKeys = [
  // Keep the staged HOME/COPILOT_HOME/GH_CONFIG_DIR/TMP* values built below;
  // this list only removes ambient escape hatches and runtime bootstrap hooks.
  ...copilotUnsafeEnvKeys,
  "HOMEDRIVE",
  "HOMEPATH",
  "NODE_OPTIONS",
  "NODE_PATH",
];

type CopilotSdk = typeof import("@microsoft/copilot-sdk");

type CopilotAdapterDependencies = {
  loadSdk: () => Promise<CopilotSdk>;
  readPackageVersion: () => Promise<string | undefined>;
  resolveBundledRuntimeExecutable: () => Promise<string>;
  readGithubCliToken: typeof readGithubCliToken;
};

type CopilotRunContext = {
  kind: "copilot";
  packageVersion?: string;
};

type CopilotSessionResult = {
  content: string;
  usage?: unknown;
  model?: string;
  effort?: string;
};

type CopilotReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Where a session signs in, in the order the runtime itself uses. Never holds the credential. */
type CopilotAuthSource = "environment" | "copilot-config" | "github-cli" | "none";

type CopilotLookupLimits = { signal?: AbortSignal; timeoutMs?: number };

const cliTransportSignInMessage = 'copilot is not authenticated — run "copilot" and use /login';

type CopilotRunDeadline = {
  expiresAtMs?: number;
};

type CopilotStagedBaseDirectory = {
  sourceBaseDirectory: string;
  baseDirectory: string;
  ghConfigDir: string;
  homeDirectory: string;
  toolOutputTempDir: string;
  tempRoot: string;
  cleanup(): Promise<void>;
};

const defaultCopilotAdapterDependencies: CopilotAdapterDependencies = {
  loadSdk: loadCopilotSdk,
  readPackageVersion: readCopilotPackageVersion,
  resolveBundledRuntimeExecutable: resolveCopilotBundledRuntimeExecutable,
  readGithubCliToken,
};

export function createCopilotAdapter(
  overrides: Partial<CopilotAdapterDependencies> = {},
): ReviewAdapter {
  const dependencies = { ...defaultCopilotAdapterDependencies, ...overrides };
  return {
    name: "copilot",
    async preflight(input: ReviewAdapterPreflightInput): Promise<ReviewAdapterPreflightResult> {
      return (await prepareCopilotAdapter(dependencies, input)).preflight;
    },
    async prepare(input: ReviewAdapterPreflightInput) {
      return prepareCopilotAdapter(dependencies, input);
    },
    async run(input: ReviewAdapterInput): Promise<ReviewAdapterOutput> {
      const sdk = await dependencies.loadSdk();
      const packageVersion =
        copilotRunContext(input.runContext)?.packageVersion ??
        (await dependencies.readPackageVersion());
      const reviewRoot = copilotReviewRoot(input);
      const deadline = createCopilotRunDeadline(input.timeoutMs);
      const runtime = await stageCopilotSdkRuntime(
        dependencies,
        input.reviewer,
        input.env,
        [reviewRoot, input.target.repo_root],
        copilotSourcePathRoot(input),
        {
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
        },
      );
      const stagedBaseDirectory = runtime.staged;
      let client: CopilotClient | undefined;
      let session: CopilotSession | undefined;

      try {
        const constructedClient = new sdk.CopilotClient(
          copilotClientOptions(
            sdk,
            runtime.env,
            stagedBaseDirectory.baseDirectory,
            runtime.resolvedExecutable,
            reviewRoot,
            runtime.githubToken,
          ),
        );
        client = constructedClient;
        const effort = await resolveCopilotSdkRunEffort(constructedClient, input, deadline);
        const review = async (responseSchema: Record<string, unknown> | undefined) => {
          session = await withCopilotDeadline({
            signal: input.signal,
            deadline,
            timeoutMessage: "Copilot reviewer timed out starting session",
            abortMessage: "Copilot reviewer aborted before session startup",
            operation: () =>
              constructedClient.createSession(
                copilotSessionConfig(
                  input.reviewer,
                  effort,
                  reviewRoot,
                  stagedBaseDirectory.toolOutputTempDir,
                ),
              ),
            onCancel: () => constructedClient.stop(),
            onLateValue: (lateSession) => lateSession.disconnect(),
          });
          await assertCopilotSessionReviewTools(session, input, deadline);
          return runCopilotSession(session, input, deadline, responseSchema);
        };
        let schemaRejected = false;
        const result = await review(reviewResultPortableJsonSchema).catch(async (error) => {
          // The model list does not say which models take an output schema. The provider refuses
          // before generating anything, so asking again without one costs no review output.
          if (!(error instanceof CopilotSchemaRejectedError)) {
            throw error;
          }
          schemaRejected = true;
          await session?.disconnect().catch(() => undefined);
          return review(undefined);
        });
        const output = normalizeJsonLikeAdapterOutput(result.content, {
          ...copilotOutputMetadata(input.reviewer, {
            baseDirectory: stagedBaseDirectory.baseDirectory,
            sourceBaseDirectory: stagedBaseDirectory.sourceBaseDirectory,
            executable: runtime.executable,
            resolvedExecutable: runtime.resolvedExecutable,
            runtimeSource: runtime.executable === undefined ? "sdk-bundled" : "config",
            packageVersion,
            model: result.model,
            effort: result.effort ?? effort,
            effortFromProvider: result.effort !== undefined,
            // Keyed on the opt-in itself: SDK debug capture is pure
            // observation, so there is no streaming gate to reflect.
            debugCapture: input.debugOutput !== undefined,
          }),
          copilotAuthSource: runtime.authSource,
          ...(schemaRejected
            ? { captureMode: "text", fallbackReason: "output_schema_rejected" }
            : {}),
        });
        if (result.usage !== undefined) {
          output.usage = result.usage;
        }
        return output;
      } catch (error) {
        if (error instanceof DiffwardenError) {
          throw error;
        }

        const detail = errorMessage(error);
        throwIfCopilotProtocolMismatch(detail, runtime);
        if (isCopilotAuthFailure(error)) {
          throw missingAuth(copilotAuthFailureMessage(runtime.authSource, detail));
        }
        throw reviewerFailed(`Copilot reviewer failed: ${detail}`);
      } finally {
        await session?.disconnect().catch(() => undefined);
        await client?.stop().catch(() => []);
        await stagedBaseDirectory.cleanup().catch(() => undefined);
      }
    },
    /**
     * List Copilot's model catalog by staging the same isolated runtime a review run uses
     * (auth staging is what makes `listModels()` answer with the user's entitled models) and
     * asking the runtime directly. Both transports list here: the catalog is served by the
     * same Copilot backend the CLI queries.
     */
    async listModels(input: ListModelsInput): Promise<ModelCatalogEntry[]> {
      const sdk = await dependencies.loadSdk();
      const cwd = path.resolve(input.cwd ?? process.cwd());
      throwIfAborted(input.signal, "Copilot model catalog fetch aborted");
      // No review target here — the workspace-isolation asserts cover the setup flow's cwd and
      // the repository around it, keeping the same fail-closed boundary for repo-local
      // runtimes/auth.
      const workspaceRoots = [cwd, (await tryGetRepoRoot(cwd)) ?? cwd];
      const runtime = await stageCopilotSdkRuntime(
        dependencies,
        input.reviewer,
        input.env,
        workspaceRoots,
        cwd,
        { ...(input.signal !== undefined ? { signal: input.signal } : {}) },
      );
      let client: CopilotClient | undefined;
      // The SDK's listModels() takes no signal, so stopping the client is the only
      // cancellation lever — and cleanup must also run for a timeout-abandoned fetch the
      // caller never awaits, which is why teardown is bound to the abort signal itself.
      const teardown = async () => {
        await client?.stop().catch(() => []);
        await runtime.staged.cleanup().catch(() => undefined);
      };
      const removeAbortListener = bindAbortSignal(input.signal, () => {
        void teardown();
      });
      try {
        throwIfAborted(input.signal, "Copilot model catalog fetch aborted");
        client = new sdk.CopilotClient(
          copilotClientOptions(
            sdk,
            runtime.env,
            runtime.staged.baseDirectory,
            runtime.resolvedExecutable,
            cwd,
            runtime.githubToken,
          ),
        );
        await client.start();
        const models = await client.listModels();
        throwIfAborted(input.signal, "Copilot model catalog fetch aborted");
        return copilotModelCatalogEntries(models, copilotEffectiveTransport(input.reviewer));
      } catch (error) {
        if (error instanceof DiffwardenError) {
          throw error;
        }
        throwIfAborted(input.signal, "Copilot model catalog fetch aborted");
        const detail = errorMessage(error);
        throwIfCopilotProtocolMismatch(detail, runtime);
        if (isCopilotAuthFailure(error)) {
          // The model picker prints this line, so leave out the SDK's own error text.
          throw missingAuth(
            copilotEffectiveTransport(input.reviewer) === "cli"
              ? cliTransportSignInMessage
              : copilotAuthFailureMessage(runtime.authSource),
          );
        }
        throw reviewerFailed(`Copilot model catalog fetch failed: ${detail}`);
      } finally {
        removeAbortListener();
        await teardown();
      }
    },
  };
}

type CopilotStagedRuntime = {
  executable: string | undefined;
  resolvedExecutable: string;
  staged: CopilotStagedBaseDirectory;
  env: NodeJS.ProcessEnv;
  authSource: CopilotAuthSource;
  /** Only set when the GitHub CLI supplied it; other sources reach the runtime by themselves. */
  githubToken: string | undefined;
};

/**
 * Shared staging for review runs and catalog listing: resolve the runtime executable, enforce
 * the workspace-isolation boundaries, stage the isolated base directory (with auth state), and
 * build the process env. `workspaceRoots` is [reviewRoot, repo_root] for reviews and the cwd
 * plus its repository for catalog listing. Callers own `staged.cleanup()`.
 */
async function stageCopilotSdkRuntime(
  dependencies: CopilotAdapterDependencies,
  reviewer: ReviewReviewerConfig,
  env: NodeJS.ProcessEnv | undefined,
  workspaceRoots: readonly string[],
  sourcePathRoot: string,
  limits: CopilotLookupLimits,
): Promise<CopilotStagedRuntime> {
  const executable = copilotSdkExecutable(reviewer);
  const resolvedExecutable =
    executable === undefined
      ? await dependencies.resolveBundledRuntimeExecutable()
      : await resolveCopilotRuntimeExecutable(executable, env, sourcePathRoot);
  assertCopilotRuntimeLaunchCommandSupported(resolvedExecutable);
  const sourceBaseDirectory = resolveCopilotReviewPath(
    requiredCopilotBaseDirectory(reviewer, env),
    sourcePathRoot,
  );
  await assertCopilotBaseDirectoryOutsideWorkspace(workspaceRoots, sourceBaseDirectory);
  // Even the adapter-default bundled runtime is executable code from the reviewed tree
  // in project-local installs, so fail closed and require an external runtime or CLI.
  await assertCopilotRuntimeOutsideWorkspace(workspaceRoots, resolvedExecutable);
  await assertCopilotGithubAuthDirsOutsideWorkspace(workspaceRoots, sourcePathRoot, env);
  const staged = await stageCopilotSdkBaseDirectory(
    sourceBaseDirectory,
    workspaceRoots,
    env,
    sourcePathRoot,
  );
  const processEnv = copilotProcessEnv(
    env,
    staged.baseDirectory,
    staged.ghConfigDir,
    staged.homeDirectory,
    staged.toolOutputTempDir,
  );
  try {
    // CLI reviews never use the gh login, so their catalog must not come from that account.
    const auth = await resolveCopilotSdkAuth(
      copilotEffectiveTransport(reviewer) === "cli"
        ? { ...dependencies, readGithubCliToken: async () => undefined }
        : dependencies,
      sourceBaseDirectory,
      env,
      workspaceRoots,
      sourcePathRoot,
      limits,
    );
    return { executable, resolvedExecutable, staged, env: processEnv, ...auth };
  } catch (error) {
    await staged.cleanup().catch(() => undefined);
    throw error;
  }
}

const copilotAuthEnvKeys = [
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_COPILOT_API_TOKEN",
];

/**
 * "copilot login" normally stores its token in the OS keychain, which the SDK turns off in empty
 * mode (it sets COPILOT_DISABLE_KEYTAR), and gh does the same with its own token. Without help an
 * SDK review would only work with a token in the environment or in plain text. The runtime's last
 * documented source is "gh auth token", so ask gh from the user's real environment.
 */
async function resolveCopilotSdkAuth(
  dependencies: CopilotAdapterDependencies,
  sourceBaseDirectory: string,
  env: NodeJS.ProcessEnv | undefined,
  workspaceRoots: readonly string[],
  sourcePathRoot: string,
  limits: CopilotLookupLimits,
): Promise<{ authSource: CopilotAuthSource; githubToken: string | undefined }> {
  const effectiveEnv = env ?? process.env;
  if (copilotAuthEnvKeys.some((key) => effectiveEnv[key]?.trim())) {
    return { authSource: "environment", githubToken: undefined };
  }
  const { copilotTokens } = await readCopilotSdkAuthState(sourceBaseDirectory);
  if (copilotTokens !== undefined) {
    return { authSource: "copilot-config", githubToken: undefined };
  }
  const githubToken = await dependencies.readGithubCliToken(
    env,
    workspaceRoots,
    sourcePathRoot,
    limits,
  );
  return { authSource: githubToken === undefined ? "none" : "github-cli", githubToken };
}

/** The token gh would use for github.com, or undefined when gh is missing or signed out. */
export async function readGithubCliToken(
  env: NodeJS.ProcessEnv | undefined,
  workspaceRoots: readonly string[],
  sourcePathRoot: string,
  limits: CopilotLookupLimits = {},
): Promise<string | undefined> {
  try {
    throwIfAborted(limits.signal, "Copilot login lookup aborted");
    const executable = await resolveExecutable("gh", env);
    if (await pathIsInsideReviewWorkspace(workspaceRoots, executable)) {
      return undefined;
    }
    const { stdout } = await execCliFile(
      executable,
      ["auth", "token", "--hostname", "github.com"],
      {
        // gh runs outside the workspace, so relative config paths must not follow its directory.
        env: absoluteGithubAuthEnv(env ?? process.env, sourcePathRoot),
        cwd: tmpdir(),
        timeout: Math.min(10_000, limits.timeoutMs ?? 10_000),
        ...(limits.signal !== undefined ? { signal: limits.signal } : {}),
      },
    );
    return stdout.trim() || undefined;
  } catch {
    throwIfAborted(limits.signal, "Copilot login lookup aborted");
    return undefined;
  }
}

function absoluteGithubAuthEnv(env: NodeJS.ProcessEnv, sourcePathRoot: string): NodeJS.ProcessEnv {
  const absolute = { ...env };
  for (const key of ["GH_CONFIG_DIR", "XDG_CONFIG_HOME", "HOME", "USERPROFILE", "APPDATA"]) {
    const value = env[key]?.trim();
    if (value) {
      absolute[key] = resolveCopilotReviewPath(value, sourcePathRoot);
    }
  }
  return absolute;
}

const copilotSignInHelp =
  'SDK reviews cannot read a Copilot login from the OS keychain. Sign in with "gh auth login", set COPILOT_GITHUB_TOKEN, or use transport: "cli".';

function copilotAuthFailureMessage(source: CopilotAuthSource, detail?: string): string {
  const message =
    source === "none"
      ? `Copilot is not signed in. ${copilotSignInHelp}`
      : `Copilot did not accept the login from ${copilotAuthSourceLabels[source]}.`;
  return detail === undefined ? message : `${message} (${detail})`;
}

const copilotAuthSourceLabels: Record<Exclude<CopilotAuthSource, "none">, string> = {
  environment: "environment variables",
  "copilot-config": "the Copilot configuration file",
  "github-cli": "the GitHub CLI",
};

function copilotEffectiveTransport(reviewer: ReviewReviewerConfig): "sdk" | "cli" {
  return reviewer.transport === "cli" ? "cli" : "sdk";
}

/**
 * Map Copilot's `listModels()` payload into catalog entries, narrowing each model's effort
 * levels to exactly what diffwarden can deliver over the effective transport:
 *
 * - reasoning models (`capabilities.supports.reasoningEffort === true`): per-model
 *   `supportedReasoningEfforts` minus native `none`/`minimal` — diffwarden translates those
 *   on delivery (off → none, minimal → low), so the raw values would commit params the
 *   translation layer never produces. Native `max` is delivered as-is on both transports;
 * - include "minimal" whenever "low" survives (delivery maps minimal → native low);
 * - include "off" only when the effective transport is cli AND the model advertises native
 *   `none` (`copilotCliEffort` maps off → `--effort none`; the SDK param cannot express
 *   disabling — `copilotSdkEffort` maps off to omission, which runs the model default);
 * - non-reasoning models (`supports.reasoningEffort === false`): ["off"] on both transports —
 *   SDK omission genuinely means no reasoning, and the CLI statically accepts `--effort none`
 *   for any model (verified against copilot CLI 0.0.354 --help), where it is a no-op;
 * - models with no `supports.reasoningEffort` flag at all (e.g. "auto") stay un-narrowed.
 */
export function copilotModelCatalogEntries(
  models: unknown,
  effectiveTransport: "sdk" | "cli",
): ModelCatalogEntry[] {
  if (!Array.isArray(models)) {
    return [];
  }
  const entries: ModelCatalogEntry[] = [];
  for (const item of models) {
    if (!isRecord(item) || typeof item.id !== "string" || item.id === "") {
      continue;
    }
    const capabilities = isRecord(item.capabilities) ? item.capabilities : undefined;
    const supports =
      capabilities !== undefined && isRecord(capabilities.supports)
        ? capabilities.supports
        : undefined;
    const supportsReasoning = supports?.reasoningEffort;
    let levels: string[] = [];
    if (supportsReasoning === true) {
      const native = Array.isArray(item.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts.filter(
            (level): level is string => typeof level === "string",
          )
        : [];
      const efforts = native.filter((level) => level !== "none" && level !== "minimal");
      const offEligible = effectiveTransport === "cli" && native.includes("none");
      if (efforts.length > 0 || offEligible) {
        levels = [
          ...(offEligible ? ["off"] : []),
          ...(efforts.includes("low") ? ["minimal"] : []),
          ...efforts,
        ];
      }
    } else if (supportsReasoning === false) {
      levels = ["off"];
    }
    entries.push({
      value: item.id,
      ...(typeof item.name === "string" ? { displayName: item.name } : {}),
      ...(levels.length > 0 ? { supportedEffortLevels: levels } : {}),
    });
  }
  return entries;
}

/** Whether the catalog lists native `max` for a model. Unknown models count as unsupported. */
export function copilotModelAdvertisesMaxEffort(
  models: readonly ModelCatalogEntry[],
  model: string,
): boolean {
  return models.some(
    (entry) => entry.value === model && entry.supportedEffortLevels?.includes("max") === true,
  );
}

async function resolveCopilotSdkRunEffort(
  client: CopilotClient,
  input: ReviewAdapterInput,
  deadline: CopilotRunDeadline,
): Promise<CopilotReasoningEffort | undefined> {
  const model = providerQualifiedModel(input.reviewer);
  const effort = copilotSdkEffort(input.reviewer.effort);
  if (input.reviewer.effort !== "max" || model === undefined) {
    return effort;
  }
  return await withCopilotDeadline({
    signal: input.signal,
    deadline,
    timeoutMessage: "Copilot reviewer timed out checking model effort support",
    abortMessage: "Copilot reviewer aborted before session startup",
    operation: async () => {
      await client.start();
      // A failed lookup keeps the safe downgrade; auth and session errors surface right after.
      const models = await client.listModels().catch(() => []);
      return copilotModelAdvertisesMaxEffort(copilotModelCatalogEntries(models, "sdk"), model)
        ? "max"
        : effort;
    },
    onCancel: () => client.stop(),
  });
}

async function assertCopilotSessionReviewTools(
  session: CopilotSession,
  input: ReviewAdapterInput,
  deadline: CopilotRunDeadline,
): Promise<void> {
  const tools = await withCopilotDeadline({
    signal: input.signal,
    deadline,
    timeoutMessage: "Copilot reviewer timed out resolving review tools",
    abortMessage: "Copilot reviewer aborted before sending prompt",
    // Preflight already proved the runtime answers this. Do not lose a review to a failed
    // recheck; only a successful answer without review tools stops the run.
    operation: () => resolveCopilotSessionTools(session).catch(() => undefined),
    onCancel: () => session.abort(),
  });
  const gap = tools === undefined ? undefined : copilotReviewToolGap(tools);
  if (gap !== undefined) {
    throw missingRequirement(copilotToolGapMessage("Copilot SDK session", gap));
  }
}

async function resolveCopilotSessionTools(session: CopilotSession): Promise<string[] | undefined> {
  await session.rpc.tools.initializeAndValidate();
  const { tools } = await session.rpc.tools.getCurrentMetadata();
  return tools?.map((tool) => tool.name);
}

/**
 * Start the runtime with no credentials and an unreachable custom provider, then read back the
 * tools a review session really gets. No prompt is sent, so this never makes a model request.
 */
async function assertCopilotRuntimeReviewTools(
  sdk: CopilotSdk,
  input: ReviewAdapterPreflightInput,
  runtime: { executable: string | undefined; resolvedExecutable: string },
  workspaceRoots: readonly string[],
  sourcePathRoot: string,
): Promise<string[]> {
  const source = input.env ?? process.env;
  const tempEnv = { TMPDIR: source.TMPDIR, TMP: source.TMP, TEMP: source.TEMP };
  const staged = await stageCopilotSdkBaseDirectory(
    // Staging copies auth state from its source; point it at nothing so the probe has none.
    path.join(copilotTempRoot(tempEnv, sourcePathRoot), "diffwarden-copilot-no-auth"),
    workspaceRoots,
    tempEnv,
    sourcePathRoot,
  );
  let client: CopilotClient | undefined;
  try {
    const env = copilotProcessEnv(
      input.env,
      staged.baseDirectory,
      staged.ghConfigDir,
      staged.homeDirectory,
      staged.toolOutputTempDir,
    );
    for (const key of Object.keys(env)) {
      if (/^COPILOT_PROVIDER|TOKEN$/i.test(key)) {
        deleteEnvKey(env, key);
      }
    }
    // Offline mode blocks GitHub and model traffic, and newer runtimes need a provider for it.
    env.COPILOT_OFFLINE = "true";
    env.COPILOT_PROVIDER_BASE_URL = copilotToolProbeProviderUrl;
    const probeClient = new sdk.CopilotClient({
      ...copilotClientOptions(
        sdk,
        env,
        staged.baseDirectory,
        runtime.resolvedExecutable,
        staged.homeDirectory,
        undefined,
      ),
      github: { useLoggedInUser: false },
    });
    client = probeClient;
    const tools = await withCopilotDeadline({
      signal: undefined,
      deadline: createCopilotRunDeadline(copilotToolProbeTimeoutMs),
      timeoutMessage: "Copilot SDK runtime timed out resolving review tools",
      abortMessage: "Copilot SDK tool check aborted",
      operation: async () => {
        const config = copilotSessionConfig(
          input.reviewer,
          undefined,
          staged.homeDirectory,
          staged.toolOutputTempDir,
        );
        // Tool names depend on the model family, so probe with the requested model.
        const modelId = providerQualifiedModel(input.reviewer) ?? "diffwarden-tool-probe";
        const session = await probeClient.createSession({
          ...config,
          model: `${copilotToolProbeProvider}/probe`,
          inference: {
            providers: [
              {
                name: copilotToolProbeProvider,
                type: "openai",
                baseUrl: copilotToolProbeProviderUrl,
                apiKey: "unused",
              },
            ],
            models: [
              { provider: copilotToolProbeProvider, id: "probe", modelId, wireModel: modelId },
            ],
          },
          github: { ...config.github, capi: { enabled: false } },
        });
        const resolved = (await resolveCopilotSessionTools(session)) ?? [];
        await session.disconnect().catch(() => undefined);
        return resolved;
      },
    });
    const gap = copilotReviewToolGap(tools);
    if (gap !== undefined) {
      throw missingRequirement(
        copilotToolGapMessage(`Copilot SDK runtime ${runtime.resolvedExecutable}`, gap),
      );
    }
    return tools;
  } catch (error) {
    if (error instanceof DiffwardenError) {
      throw error;
    }
    const detail = errorMessage(error);
    throwIfCopilotProtocolMismatch(detail, runtime);
    throw missingRequirement(
      `Copilot SDK runtime ${runtime.resolvedExecutable} could not list its review tools: ${detail}`,
    );
  } finally {
    await client?.stop().catch(() => []);
    await staged.cleanup().catch(() => undefined);
  }
}

function throwIfCopilotProtocolMismatch(
  detail: string,
  runtime: { executable: string | undefined; resolvedExecutable: string },
): void {
  if (!/protocol version mismatch/i.test(detail)) {
    return;
  }
  const recovery =
    runtime.executable === undefined
      ? `Reinstall Diffwarden so ${copilotPackageName} and its bundled runtime match.`
      : 'Remove sdkOptions.executable to use the bundled runtime, point it at a Copilot runtime with a supported protocol, or set transport: "cli" with cliOptions.executable to run this Copilot CLI directly.';
  throw missingRequirement(
    `Copilot runtime ${runtime.resolvedExecutable} is not compatible with the installed ${copilotPackageName}. ${recovery} (${detail})`,
  );
}

async function prepareCopilotAdapter(
  dependencies: CopilotAdapterDependencies,
  input: ReviewAdapterPreflightInput,
): Promise<{ preflight: ReviewAdapterPreflightResult; runContext: CopilotRunContext }> {
  const sdk = await dependencies.loadSdk();
  const packageVersion = await dependencies.readPackageVersion();
  const reviewRoot = await copilotPreflightReviewRoot(input);
  const sourcePathRoot = copilotSourcePathRoot(input);
  const baseDirectory = resolveCopilotReviewPath(
    requiredCopilotBaseDirectory(input.reviewer, input.env),
    sourcePathRoot,
  );
  const executable = copilotSdkExecutable(input.reviewer);
  const resolvedExecutable =
    executable === undefined
      ? await dependencies.resolveBundledRuntimeExecutable()
      : await resolveCopilotRuntimeExecutable(executable, input.env, sourcePathRoot);
  assertCopilotRuntimeLaunchCommandSupported(resolvedExecutable);
  await assertCopilotBaseDirectoryOutsideWorkspace([reviewRoot, input.cwd], baseDirectory);
  // Even the adapter-default bundled runtime is executable code from the reviewed tree
  // in project-local installs, so fail closed and require an external runtime or CLI.
  await assertCopilotRuntimeOutsideWorkspace([reviewRoot, input.cwd], resolvedExecutable);
  await assertCopilotGithubAuthDirsOutsideWorkspace(
    [reviewRoot, input.cwd],
    sourcePathRoot,
    input.env,
  );
  const tools = await assertCopilotRuntimeReviewTools(
    sdk,
    input,
    { executable, resolvedExecutable },
    [reviewRoot, input.cwd],
    sourcePathRoot,
  );
  const effort = copilotSdkEffort(input.reviewer.effort);
  const { authSource } = await resolveCopilotSdkAuth(
    dependencies,
    baseDirectory,
    input.env,
    [reviewRoot, input.cwd],
    sourcePathRoot,
    { ...(input.signal !== undefined ? { signal: input.signal } : {}) },
  );

  return {
    preflight: {
      checks: [
        {
          name: "sdk",
          status: "passed",
          detail: `${copilotPackageName} loaded successfully.`,
        },
        {
          name: "auth",
          status: authSource === "none" ? "warning" : "passed",
          detail:
            authSource === "none"
              ? `No Copilot login found. ${copilotSignInHelp}`
              : `Copilot login found in ${copilotAuthSourceLabels[authSource]}; Copilot checks it when the review starts.`,
        },
        {
          name: "runtime",
          status: "passed",
          detail:
            executable === undefined
              ? `Copilot SDK bundled runtime resolved: ${resolvedExecutable}.`
              : `Copilot SDK executable resolved: ${resolvedExecutable}.`,
        },
        {
          name: "readonly",
          status: "passed",
          detail:
            "Copilot SDK sessions use empty-mode defaults, read/search tool allowlisting, and a deny-by-default permission handler.",
        },
        {
          name: "tools",
          status: "passed",
          detail: `Copilot review tools are restricted to ${tools.join("/")}.`,
        },
        {
          name: "model",
          status: input.reviewer.model === undefined ? "skipped" : "passed",
          detail:
            input.reviewer.model === undefined
              ? "Using Copilot's default model."
              : `Passing model override to Copilot: ${providerQualifiedModel(input.reviewer)}.`,
        },
        {
          name: "effort",
          status: effort === undefined ? "skipped" : "passed",
          detail:
            effort === undefined
              ? "No SDK reasoning effort override was requested."
              : input.reviewer.effort === "max"
                ? "Passing reasoning effort to Copilot: max when the model advertises it, otherwise xhigh."
                : `Passing reasoning effort to Copilot: ${effort}.`,
        },
      ],
      metadata: sdkPreflightMetadata("copilot", {
        ...copilotReviewPolicyMetadata(),
        ...(packageVersion !== undefined ? { sdkVersion: packageVersion } : {}),
        ...(input.reviewer.model !== undefined ? { model: input.reviewer.model } : {}),
        ...copilotModelMetadata(input.reviewer),
        ...copilotSdkEffortMetadata(input.reviewer),
        copilotAuthSource: authSource,
        copilotBaseDirectory: baseDirectory,
        copilotBaseDirectorySource: copilotBaseDirectorySource(input.reviewer, input.env),
        copilotRuntimeSource: executable === undefined ? "sdk-bundled" : "config",
        ...(executable !== undefined ? { executable } : {}),
        resolvedExecutable,
      }),
    },
    runContext: {
      kind: "copilot",
      ...(packageVersion !== undefined ? { packageVersion } : {}),
    },
  };
}

async function copilotPreflightReviewRoot(input: ReviewAdapterPreflightInput): Promise<string> {
  return input.repoRoot ?? (await tryGetRepoRoot(input.cwd)) ?? input.cwd;
}

export const copilotAdapter = createCopilotAdapter();

export async function assertCopilotExecutableSupportsReviewPolicy(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  requiredFlags: readonly string[] = copilotCliReviewPolicyCliFlags,
): Promise<string> {
  let output: string;
  try {
    const { stdout, stderr } = await execCliFile(executable, ["--help"], {
      ...(env !== undefined ? { env } : {}),
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    });
    output = `${stdout}${stderr}`;
  } catch (error) {
    throw missingRequirement(`Copilot executable policy preflight failed: ${errorMessage(error)}`);
  }

  const missingFlags = requiredFlags.filter((flag) => !helpOutputHasFlag(output, flag));
  if (missingFlags.length) {
    throw missingRequirement(
      `Copilot executable does not support Diffwarden review policy flags: ${missingFlags.join(", ")}. Upgrade GitHub Copilot CLI or configure a newer executable.`,
    );
  }
  return output;
}

/** Pick the remote-session opt-out this CLI documents; reviews must not sync or be steered. */
export function copilotCliRemoteOptOutArg(helpOutput: string): string {
  const optOut = copilotCliRemoteOptOuts.find(({ flag }) => helpOutputHasFlag(helpOutput, flag));
  if (optOut === undefined) {
    throw missingRequirement(
      `Copilot executable does not document a flag to disable remote sessions (looked for ${copilotCliRemoteOptOuts.map(({ flag }) => flag).join(", ")}). Use a supported GitHub Copilot CLI version or update Diffwarden.`,
    );
  }
  return optOut.arg;
}

async function loadCopilotSdk(): Promise<CopilotSdk> {
  try {
    return await import("@microsoft/copilot-sdk");
  } catch (error) {
    throw missingRequirement(`Failed to load ${copilotPackageName}: ${errorMessage(error)}`);
  }
}

async function readCopilotPackageVersion(): Promise<string | undefined> {
  const packageRoot = await copilotSdkPackageRoot();
  if (packageRoot === undefined) {
    return undefined;
  }

  const packageJson = await readCopilotPackageJson(packageRoot);
  return typeof packageJson?.version === "string" ? packageJson.version : undefined;
}

async function copilotSdkPackageRoot(): Promise<string | undefined> {
  try {
    const entryPath = require.resolve(copilotPackageName);
    let directory = path.dirname(entryPath);
    while (true) {
      const packageJson = await readCopilotPackageJson(directory);
      if (packageJson?.name === copilotPackageName) {
        return directory;
      }

      const parent = path.dirname(directory);
      if (parent === directory) {
        return undefined;
      }
      directory = parent;
    }
  } catch {
    return undefined;
  }
}

export async function resolveCopilotBundledRuntimeExecutable(): Promise<string> {
  const packageRoot = await copilotSdkPackageRoot();
  if (packageRoot === undefined) {
    throw missingRequirement(
      `Failed to locate ${copilotPackageName} package root for bundled Copilot runtime.`,
    );
  }

  // Resolution may find a project-local runtime; review-root launch policy decides if it is safe.
  const runtime = await firstReadableFile(copilotBundledRuntimeCandidates(packageRoot));
  if (runtime === undefined) {
    throw missingRequirement(
      `Copilot SDK bundled runtime was not found. Reinstall dependencies so ${copilotPackageName}'s platform runtime dependency is available.`,
    );
  }
  return runtime;
}

function copilotBundledRuntimeCandidates(packageRoot: string): string[] {
  const sdkRequire = createRequire(path.join(packageRoot, "package.json"));
  // The SDK ships its native runtime in platform optional dependencies.
  const report = process.platform === "linux" ? process.report.getReport() : undefined;
  const header = isRecord(report) ? report.header : undefined;
  const platform =
    process.platform === "linux" && (!isRecord(header) || header.glibcVersionRuntime === undefined)
      ? "linuxmusl"
      : process.platform;
  const target = `${platform}-${process.arch}`;
  const runtimePackage = `@microsoft/copilot-sdk-${target}`;
  const searchPaths = sdkRequire.resolve.paths(runtimePackage) ?? [];
  const executable = process.platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime";
  return searchPaths.map((base) =>
    path.join(base, "@microsoft", `copilot-sdk-${target}`, "prebuilds", target, executable),
  );
}

async function firstReadableFile(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.R_OK);
      return candidate;
    } catch {
      // Keep searching Node's package resolution paths.
    }
  }
  return undefined;
}

async function stageCopilotSdkBaseDirectory(
  sourceBaseDirectory: string,
  reviewRoots: readonly string[],
  env: NodeJS.ProcessEnv | undefined,
  sourcePathRoot: string,
): Promise<CopilotStagedBaseDirectory> {
  const tempParent = copilotTempRoot(env, sourcePathRoot);
  if (await pathIsInsideReviewWorkspace(reviewRoots, tempParent)) {
    throw reviewerFailed(
      "Copilot SDK isolated base directory resolved inside the review workspace; set TMPDIR, TMP, or TEMP outside the repository before running Copilot SDK reviews.",
    );
  }
  await mkdir(tempParent, { recursive: true });
  const tempRoot = await mkdtemp(path.join(tempParent, "diffwarden-copilot-sdk-"));
  const baseDirectory = path.join(tempRoot, "base");
  const ghConfigDir = path.join(tempRoot, "gh");
  const homeDirectory = path.join(tempRoot, "home");
  const toolOutputTempDir = path.join(tempRoot, "tool-output-temp");
  try {
    if (await pathIsInsideReviewWorkspace(reviewRoots, baseDirectory)) {
      throw reviewerFailed(
        "Copilot SDK isolated base directory resolved inside the review workspace; set TMPDIR, TMP, or TEMP outside the repository before running Copilot SDK reviews.",
      );
    }
    await mkdir(baseDirectory, { recursive: true });
    await mkdir(ghConfigDir, { recursive: true });
    await mkdir(toolOutputTempDir, { recursive: true });
    await mkdir(path.join(homeDirectory, ".config"), { recursive: true });
    await mkdir(path.join(homeDirectory, ".local", "state"), { recursive: true });
    await mkdir(path.join(homeDirectory, ".cache"), { recursive: true });
    await mkdir(path.join(homeDirectory, "AppData", "Roaming"), { recursive: true });
    await mkdir(path.join(homeDirectory, "AppData", "Local"), { recursive: true });
    await stageCopilotSdkGithubAuthState(
      env,
      reviewRoots,
      sourcePathRoot,
      ghConfigDir,
      homeDirectory,
    );
    await writeCopilotJson(
      path.join(baseDirectory, "config.json"),
      await readCopilotSdkAuthState(sourceBaseDirectory),
    );
    await writeCopilotJson(path.join(baseDirectory, "settings.json"), copilotSdkReviewSettings());
    await writeFile(path.join(baseDirectory, "mcp-config.json"), "{}\n", "utf8");
  } catch (error) {
    await rm(tempRoot, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  }

  return {
    sourceBaseDirectory,
    baseDirectory,
    ghConfigDir,
    homeDirectory,
    toolOutputTempDir,
    tempRoot,
    cleanup: () => rm(tempRoot, { force: true, recursive: true }),
  };
}

function copilotTempRoot(env: NodeJS.ProcessEnv | undefined, sourcePathRoot: string): string {
  const effectiveEnv = env ?? process.env;
  const configured =
    effectiveEnv.TMPDIR?.trim() || effectiveEnv.TMP?.trim() || effectiveEnv.TEMP?.trim();
  if (configured !== undefined && configured !== "") {
    return path.isAbsolute(configured) ? configured : path.resolve(sourcePathRoot, configured);
  }
  return tmpdir();
}

async function readCopilotSdkAuthState(
  sourceBaseDirectory: string,
): Promise<Record<string, unknown>> {
  const filtered: Record<string, unknown> = {};
  for (const filename of ["config.json", "config"]) {
    let parsed: unknown;
    try {
      const raw = await readFile(path.join(sourceBaseDirectory, filename), "utf8");
      parsed = parseCopilotAuthConfig(raw, filename);
    } catch (error) {
      if (isNodeErrorWithCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
    if (!isRecord(parsed)) {
      continue;
    }

    for (const [key, value] of Object.entries(parsed)) {
      if (
        copilotAuthStateKeys.has(key) &&
        !hasCopilotAuthValue(filtered[key]) &&
        hasCopilotAuthValue(value)
      ) {
        filtered[key] = value;
      }
    }
  }
  return filtered;
}

async function stageCopilotSdkGithubAuthState(
  env: NodeJS.ProcessEnv | undefined,
  reviewRoots: readonly string[],
  sourcePathRoot: string,
  isolatedGhConfigDir: string,
  isolatedHome: string,
): Promise<void> {
  const sourceHosts = copilotGithubAuthDirs(env, sourcePathRoot).map((dir) =>
    path.join(dir, "hosts.yml"),
  );
  const sourceHost = await firstPresentFile(sourceHosts);
  if (sourceHost === undefined) {
    return;
  }
  const sourceDir = path.dirname(sourceHost);
  if (await pathIsInsideReviewWorkspace(reviewRoots, sourceDir)) {
    throw reviewerFailed(
      "Copilot SDK GitHub CLI auth state resolved inside the review workspace; set GH_CONFIG_DIR, XDG_CONFIG_HOME, HOME, or USERPROFILE outside the repository before running Copilot SDK reviews.",
    );
  }
  const isolatedHomeGhConfigDir = path.join(isolatedHome, ".config", "gh");
  const isolatedWindowsGhConfigDir = path.join(isolatedHome, "AppData", "Roaming", "GitHub CLI");
  await mkdir(isolatedHomeGhConfigDir, { recursive: true });
  await mkdir(isolatedWindowsGhConfigDir, { recursive: true });
  await copyFile(sourceHost, path.join(isolatedGhConfigDir, "hosts.yml"));
  await copyFile(sourceHost, path.join(isolatedHomeGhConfigDir, "hosts.yml"));
  await copyFile(sourceHost, path.join(isolatedWindowsGhConfigDir, "hosts.yml"));
}

function hasCopilotAuthValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
}

function parseCopilotAuthConfig(value: string, filename: string): unknown | undefined {
  return parseJsonc(value) ?? (filename === "config" ? parseLegacyCopilotConfig(value) : undefined);
}

function parseLegacyCopilotConfig(value: string): Record<string, unknown> | undefined {
  const parsed: Record<string, unknown> = {};
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      continue;
    }

    const separator = trimmed.indexOf("=");
    if (separator <= 0) {
      continue;
    }

    const key = trimmed.slice(0, separator).trim();
    const rawValue = trimmed.slice(separator + 1).trim();
    if (!key) {
      continue;
    }
    parsed[key] = parseJsonc(rawValue) ?? parseLegacyCopilotScalar(rawValue);
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed;
}

function parseLegacyCopilotScalar(value: string): unknown {
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function copilotSdkReviewSettings(): Record<string, unknown> {
  return {
    askUser: false,
    autoUpdate: false,
    memory: false,
    remoteSessions: false,
    skillDirectories: [],
    disabledSkills: ["*", "customize-cloud-agent"],
    disabledMcpServers: ["*"],
    enabledMcpServers: [],
    enabledPlugins: {},
    disableAllHooks: true,
    customAgents: {
      defaultLocalOnly: true,
    },
    extensions: {
      mode: "disabled",
      disabledExtensions: ["*"],
    },
  };
}

async function writeCopilotJson(filePath: string, value: Record<string, unknown>): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonc(value: string): unknown | undefined {
  return parseJson(value) ?? parseJson(removeJsonTrailingCommas(stripJsonComments(value)));
}

function parseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function stripJsonComments(value: string): string {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const next = value[index + 1];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (index < value.length && value[index] !== "\n") {
        index += 1;
      }
      output += "\n";
      continue;
    }

    if (char === "/" && next === "*") {
      index += 2;
      while (index < value.length && !(value[index] === "*" && value[index + 1] === "/")) {
        output += value[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      index += 1;
      continue;
    }

    output += char;
  }

  return output;
}

function removeJsonTrailingCommas(value: string): string {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }

    if (char === "," && nextJsonToken(value, index + 1)?.match(/^[}\]]$/)) {
      continue;
    }

    output += char;
  }

  return output;
}

function nextJsonToken(value: string, startIndex: number): string | undefined {
  for (let index = startIndex; index < value.length; index += 1) {
    const char = value[index];
    if (char !== undefined && !/\s/.test(char)) {
      return char;
    }
  }
  return undefined;
}

async function resolveCopilotRuntimeExecutable(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  sourcePathRoot: string,
): Promise<string> {
  const runtimeExecutable = resolveCopilotRuntimePath(executable, sourcePathRoot);
  if (path.extname(runtimeExecutable).toLowerCase() !== ".js") {
    const runtime = await resolveExecutable(runtimeExecutable, env);
    assertCopilotRuntimeExecutableName(runtime, executable);
    return runtime;
  }

  const runtime = await firstReadableFile(copilotRuntimeCandidates(runtimeExecutable, env));
  if (runtime === undefined) {
    throw missingRequirement(`CLI executable not found: ${executable}`);
  }
  return runtime;
}

function resolveCopilotRuntimePath(executable: string, sourcePathRoot: string): string {
  if (!isPathLikeCopilotRuntime(executable) || path.isAbsolute(executable)) {
    return executable;
  }
  return path.resolve(sourcePathRoot, executable);
}

function assertCopilotRuntimeExecutableName(resolvedExecutable: string, executable: string): void {
  const basename = path.basename(resolvedExecutable).toLowerCase();
  if (basename.includes("copilot")) {
    return;
  }

  throw missingRequirement(
    `Copilot SDK executable must be a Copilot runtime binary or readable .js entrypoint, not ${executable}.`,
  );
}

function copilotRuntimeCandidates(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
): string[] {
  if (isPathLikeCopilotRuntime(executable)) {
    return [executable];
  }

  return ((env === undefined ? process.env.PATH : env.PATH) ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((directory) => path.join(directory, executable));
}

function isPathLikeCopilotRuntime(executable: string): boolean {
  return (
    executable.includes(path.sep) || (process.platform === "win32" && executable.includes("/"))
  );
}

async function readCopilotPackageJson(
  directory: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function copilotClientOptions(
  sdk: CopilotSdk,
  env: NodeJS.ProcessEnv,
  baseDirectory: string,
  resolvedExecutable: string,
  workingDirectory: string,
  githubToken: string | undefined,
): CopilotClientOptions {
  return {
    mode: "empty",
    // SDK 2 loads the runtime into this process by default. A child process keeps the review's
    // environment and working directory isolated, and a runtime crash out of Diffwarden.
    runtime: sdk.RuntimeConnection.forSpawnedStdio({
      ...copilotRuntimeLaunchCommand(resolvedExecutable),
      baseDirectory,
      workingDirectory,
      env,
    }),
    ...(githubToken !== undefined ? { github: { token: githubToken } } : {}),
  };
}

function copilotRuntimeLaunchCommand(resolvedExecutable: string): { path: string; args: string[] } {
  const extension = path.extname(resolvedExecutable).toLowerCase();
  if (extension === ".js") {
    return { path: process.execPath, args: [resolvedExecutable, ...copilotRuntimeArgs] };
  }

  return { path: resolvedExecutable, args: [...copilotRuntimeArgs] };
}

function assertCopilotRuntimeLaunchCommandSupported(resolvedExecutable: string): void {
  const extension = path.extname(resolvedExecutable).toLowerCase();
  if (extension === ".cmd" || extension === ".bat") {
    throw reviewerFailed(
      "Copilot SDK command-script runtimes (.cmd/.bat) cannot preserve SDK stdio flags reliably; use Copilot CLI transport or configure a JavaScript/native SDK runtime executable.",
    );
  }
}

function copilotSessionConfig(
  reviewer: ReviewReviewerConfig,
  effort: CopilotReasoningEffort | undefined,
  reviewRoot: string,
  toolOutputTempDir: string,
): CreateSessionOptions {
  const model = providerQualifiedModel(reviewer);
  return {
    clientName: "diffwarden",
    workingDirectory: reviewRoot,
    enableConfigDiscovery: false,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { inference: { reasoningEffort: effort } } : {}),
    tools: {
      availableTools: [...copilotSdkReviewAvailableTools],
      excludedTools: [...copilotReviewExcludedTools],
      manageScheduleEnabled: false,
    },
    permissions: {
      onRequest: createCopilotSdkPermissionHandler(reviewRoot, [toolOutputTempDir]),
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
  };
}

async function runCopilotSession(
  session: CopilotSession,
  input: ReviewAdapterInput,
  deadline: CopilotRunDeadline,
  responseSchema: Record<string, unknown> | undefined,
): Promise<CopilotSessionResult> {
  // Debug capture rides a second, debug-only subscription so a defect in the
  // summary renderer stays structurally separated from the result handler
  // below. Event summaries deliberately feed both the live debug events and
  // the artifact's debug_output recorder (mirroring the claude/droid SDK
  // adapters): raw SessionEvents embed reasoning fields the debug contract
  // excludes. Observation only — the session invocation is identical either
  // way (`streaming: false` stays; events arrive incrementally regardless).
  const activity = activitySinkFromDebugOutput("copilot-sdk", input.debugOutput);
  const unsubscribeDebug =
    activity === undefined ? undefined : session.on((event: SessionEvent) => activity.event(event));
  try {
    return await runCopilotSessionInner(session, input, deadline, responseSchema);
  } finally {
    // Both paths — success and throw — drop the debug subscription and flush.
    unsubscribeDebug?.();
    activity?.end();
  }
}

async function runCopilotSessionInner(
  session: CopilotSession,
  input: ReviewAdapterInput,
  deadline: CopilotRunDeadline,
  responseSchema: Record<string, unknown> | undefined,
): Promise<CopilotSessionResult> {
  let lastAssistantContent: string | undefined;
  let lastAssistantModel: string | undefined;
  let usage: CopilotUsageTotals | undefined;
  let lastUsageEffort: string | undefined;
  let modelAnswered = false;
  const unsubscribe = session.on((event: SessionEvent) => {
    if (!isRootCopilotSessionEvent(event)) {
      return;
    }
    if (event.type === "assistant.message") {
      modelAnswered = true;
      if (event.data.toolRequests !== undefined && event.data.toolRequests.length > 0) {
        // Text sent along with tool calls is commentary, not the review.
        return;
      }
      lastAssistantContent = event.data.content;
      lastAssistantModel = event.data.model ?? lastAssistantModel;
      return;
    }
    if (event.type === "assistant.usage") {
      modelAnswered = true;
      usage = addCopilotUsage(usage, event.data);
      lastAssistantModel = event.data.model ?? lastAssistantModel;
      lastUsageEffort = event.data.reasoningEffort ?? lastUsageEffort;
    }
  });

  try {
    await waitForCopilotIdle(session, input, deadline, responseSchema, () => ({
      content: lastAssistantContent,
      usage,
      model: lastAssistantModel,
      effort: lastUsageEffort,
    }));
  } catch (error) {
    // Only the error that ended the run counts, since a denied tool call may mention schemas too,
    // and only before the model answered, so a retry never repeats paid work.
    if (
      responseSchema !== undefined &&
      !modelAnswered &&
      !(error instanceof DiffwardenError) &&
      isCopilotSchemaRejection(error)
    ) {
      throw new CopilotSchemaRejectedError(errorMessage(error));
    }
    throw error;
  } finally {
    unsubscribe();
  }

  if (lastAssistantContent === undefined || !lastAssistantContent.trim()) {
    throw reviewerFailed("Copilot reviewer did not return an assistant message");
  }

  return {
    content: lastAssistantContent,
    ...(usage !== undefined ? { usage } : {}),
    ...(lastAssistantModel !== undefined ? { model: lastAssistantModel } : {}),
    ...(lastUsageEffort !== undefined ? { effort: lastUsageEffort } : {}),
  };
}

class CopilotSchemaRejectedError extends Error {}

/** Whether a provider or the runtime refused the output schema rather than the request itself. */
function isCopilotSchemaRejection(error: unknown): boolean {
  const details = error instanceof CopilotSessionError ? error.data : undefined;
  const text = [errorMessage(error), details?.providerErrorParam, details?.providerErrorCode].join(
    " ",
  );
  return /response.?(?:format|schema)|json.?schema|structured.?output|output_config|output_format|text\.format/i.test(
    text,
  );
}

/** The error that ended a session; run() decides how to report it. */
class CopilotSessionError extends Error {
  constructor(
    message: string,
    readonly data?: Extract<SessionEvent, { type: "session.error" }>["data"],
  ) {
    super(message);
  }
}

const copilotAdditiveUsageFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "cost",
  "duration",
] as const;

type CopilotUsageTotals = {
  model?: string;
  reasoningEffort?: string;
  modelCalls: number;
} & Partial<Record<(typeof copilotAdditiveUsageFields)[number], number>>;

/**
 * Copilot reports usage once per model call, so a review that reads files spans many events.
 * Sum the additive fields; per-call details (request ids, latency, finish reason) are dropped.
 */
function addCopilotUsage(
  totals: CopilotUsageTotals | undefined,
  data: Extract<SessionEvent, { type: "assistant.usage" }>["data"],
): CopilotUsageTotals {
  const next: CopilotUsageTotals = { ...totals, modelCalls: (totals?.modelCalls ?? 0) + 1 };
  if (data.model !== undefined) {
    next.model = data.model;
  }
  if (data.reasoningEffort !== undefined) {
    next.reasoningEffort = data.reasoningEffort;
  }
  for (const field of copilotAdditiveUsageFields) {
    const value = data[field];
    if (typeof value === "number") {
      next[field] = (next[field] ?? 0) + value;
    }
  }
  return next;
}

async function waitForCopilotIdle(
  session: CopilotSession,
  input: ReviewAdapterInput,
  deadline: CopilotRunDeadline,
  responseSchema: Record<string, unknown> | undefined,
  currentResult: () => {
    content: string | undefined;
    usage: unknown;
    model: string | undefined;
    effort: string | undefined;
  },
): Promise<void> {
  let unsubscribeIdle: (() => void) | undefined;
  let promptStarted = false;
  let finishIdle: (() => void) | undefined;
  let sessionError: CopilotSessionError | undefined;
  let sawIdleBeforePromptStarted = false;
  let sawIdleWithoutAssistantMessage = false;
  let idleWithoutAssistantMessageTimer: NodeJS.Timeout | undefined;
  let settleAfterAssistantMessage: NodeJS.Timeout | undefined;
  const idle = new Promise<void>((resolve) => {
    const finish = () => {
      finishIdle = undefined;
      if (idleWithoutAssistantMessageTimer !== undefined) {
        clearTimeout(idleWithoutAssistantMessageTimer);
        idleWithoutAssistantMessageTimer = undefined;
      }
      if (settleAfterAssistantMessage !== undefined) {
        clearTimeout(settleAfterAssistantMessage);
        settleAfterAssistantMessage = undefined;
      }
      unsubscribeIdle?.();
      unsubscribeIdle = undefined;
      resolve();
    };
    finishIdle = finish;
    unsubscribeIdle = session.on((event: SessionEvent) => {
      if (!isRootCopilotSessionEvent(event)) {
        return;
      }
      if (event.type === "session.idle" && event.data.aborted === true) {
        sessionError ??= new CopilotSessionError("the session was aborted before it finished");
        finish();
        return;
      }
      if (event.type === "session.idle" && !promptStarted) {
        // Pre-send idle can be stale session state. Remember it only to release a
        // later assistant message; do not treat it as terminal no-output.
        sawIdleBeforePromptStarted = true;
        return;
      }
      if (event.type === "session.idle" && promptStarted) {
        if (copilotSessionResultHasAssistantMessage(currentResult())) {
          finish();
          return;
        }
        sawIdleWithoutAssistantMessage = true;
        idleWithoutAssistantMessageTimer ??= setTimeout(
          finish,
          copilotIdleWithoutAssistantMessageSettleMs,
        );
        // Idle can precede final SDK events; give them a bounded settle window.
        return;
      }
      if (
        event.type === "assistant.message" &&
        (sawIdleWithoutAssistantMessage || sawIdleBeforePromptStarted) &&
        settleAfterAssistantMessage === undefined &&
        copilotSessionResultHasAssistantMessage(currentResult())
      ) {
        // If idle arrived first, defer completion one turn so an immediately trailing
        // fatal error/shutdown can still win over provisional review text.
        settleAfterAssistantMessage = setTimeout(finish, 0);
        return;
      }
      if (event.type === "session.error" && !isRecoverableCopilotSessionError(event.data)) {
        sessionError ??= new CopilotSessionError(formatEventData(event.data), event.data);
        finish();
        return;
      }
      if (event.type === "session.shutdown" && promptStarted) {
        if (event.data.shutdownType === "error" && sessionError === undefined) {
          sessionError = new CopilotSessionError(
            typeof event.data.errorReason === "string" && event.data.errorReason.trim()
              ? event.data.errorReason.trim()
              : formatEventData(event.data),
          );
        }
        finish();
      }
    });
  });

  try {
    await withCopilotDeadline({
      signal: input.signal,
      deadline,
      timeoutMessage: "Copilot reviewer timed out waiting for session idle",
      abortMessage: "Copilot reviewer aborted before sending prompt",
      operation: async () => {
        await session.send({
          prompt: input.prompt,
          ...(responseSchema !== undefined ? { responseSchema } : {}),
        });
        promptStarted = true;
        if (copilotSessionResultHasAssistantMessage(currentResult())) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          finishIdle?.();
        }
        await idle;
      },
      onCancel: () => session.abort(),
    });
    const result = currentResult();
    if (sessionError !== undefined) {
      throw sessionError;
    }
    if (result.content === undefined) {
      throw reviewerFailed("Copilot reviewer became idle without producing an assistant message");
    }
  } finally {
    if (idleWithoutAssistantMessageTimer !== undefined) {
      clearTimeout(idleWithoutAssistantMessageTimer);
      idleWithoutAssistantMessageTimer = undefined;
    }
    if (settleAfterAssistantMessage !== undefined) {
      clearTimeout(settleAfterAssistantMessage);
      settleAfterAssistantMessage = undefined;
    }
    unsubscribeIdle?.();
  }
}

function copilotSessionResultHasAssistantMessage(result: { content: string | undefined }): boolean {
  return result.content !== undefined;
}

function isRootCopilotSessionEvent(event: SessionEvent): boolean {
  // Sub-agent lifecycle and usage events are independent from the root review response.
  const agentId = (event as { agentId?: unknown }).agentId;
  return typeof agentId !== "string" || agentId.trim() === "";
}

async function withCopilotDeadline<T>(options: {
  signal: AbortSignal | undefined;
  deadline: CopilotRunDeadline;
  timeoutMessage: string;
  abortMessage: string;
  operation: () => Promise<T>;
  onCancel?: () => Promise<unknown> | unknown;
  onLateValue?: (value: T) => Promise<unknown> | unknown;
}): Promise<T> {
  throwIfAborted(options.signal, options.abortMessage);
  const timeoutMs = remainingCopilotTimeoutMs(options.deadline, options.timeoutMessage);
  let timeout: NodeJS.Timeout | undefined;
  let removeAbortListener: (() => void) | undefined;
  let canceled = false;

  const guard = new Promise<never>((_, reject) => {
    removeAbortListener = bindAbortSignal(options.signal, () => {
      canceled = true;
      void Promise.resolve(options.onCancel?.()).catch(() => undefined);
      reject(reviewerFailed(options.abortMessage));
    });

    timeout = setTimeout(() => {
      canceled = true;
      void Promise.resolve(options.onCancel?.()).catch(() => undefined);
      reject(reviewerFailed(options.timeoutMessage));
    }, timeoutMs);
  });

  try {
    if (options.signal?.aborted) {
      canceled = true;
      void Promise.resolve(options.onCancel?.()).catch(() => undefined);
      throw reviewerFailed(options.abortMessage);
    }

    const operation = Promise.resolve().then(options.operation);
    operation.then(
      (value) => {
        if (canceled) {
          void Promise.resolve(options.onLateValue?.(value)).catch(() => undefined);
        }
      },
      () => undefined,
    );

    return await Promise.race([operation, guard]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
    removeAbortListener?.();
  }
}

function copilotOutputMetadata(
  reviewer: ReviewReviewerConfig,
  options: {
    baseDirectory: string;
    sourceBaseDirectory?: string | undefined;
    executable?: string | undefined;
    resolvedExecutable?: string | undefined;
    runtimeSource: "config" | "sdk-bundled";
    packageVersion?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    effortFromProvider?: boolean | undefined;
    debugCapture?: boolean | undefined;
  },
): NonNullable<ReviewAdapterOutput["metadata"]> {
  return sdkOutputMetadata("copilot", {
    ...copilotReviewPolicyMetadata(),
    ...(options.debugCapture === true ? { debugOutputMode: "event-summary" } : {}),
    ...(options.packageVersion !== undefined ? { sdkVersion: options.packageVersion } : {}),
    copilotBaseDirectory: options.baseDirectory,
    ...(options.sourceBaseDirectory !== undefined
      ? { copilotSourceBaseDirectory: options.sourceBaseDirectory }
      : {}),
    copilotRuntimeSource: options.runtimeSource,
    ...(options.executable !== undefined ? { executable: options.executable } : {}),
    ...(options.resolvedExecutable !== undefined
      ? { resolvedExecutable: options.resolvedExecutable }
      : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...copilotModelMetadata(reviewer, options.model),
    ...copilotSdkEffortMetadata(reviewer, options.effort, options.effortFromProvider),
  });
}

function copilotModelMetadata(
  reviewer: ReviewReviewerConfig,
  resolvedModel = providerQualifiedModel(reviewer),
): Record<string, string> {
  const requested = providerQualifiedModel(reviewer);
  return requested === undefined && resolvedModel === undefined
    ? {}
    : modelResolutionMetadata({
        requested,
        resolved: resolvedModel,
        source:
          resolvedModel === requested ? (reviewer.modelSource ?? "requested") : "provider-result",
      });
}

function copilotSdkEffortMetadata(
  reviewer: ReviewReviewerConfig,
  resolvedEffort?: string | undefined,
  fromProvider = false,
): Record<string, string> {
  const resolved = resolvedEffort ?? copilotSdkEffort(reviewer.effort);
  if (reviewer.effort === undefined && resolved === undefined) {
    return {};
  }

  return effortResolutionMetadata({
    requested: reviewer.effort,
    resolved,
    source: fromProvider
      ? "provider-result"
      : resolved === reviewer.effort
        ? (reviewer.effortSource ?? "requested")
        : "adapter-selection",
  });
}

function copilotSdkEffort(effort: string | undefined): CopilotReasoningEffort | undefined {
  if (effort === undefined || effort === "off") {
    return undefined;
  }
  if (effort === "minimal") {
    return "low";
  }
  // Runs upgrade this to native max once the catalog confirms the model supports it.
  return (effort === "max" ? "xhigh" : effort) as CopilotReasoningEffort;
}

function requiredCopilotBaseDirectory(
  reviewer: ReviewReviewerConfig,
  env: NodeJS.ProcessEnv | undefined,
): string {
  const baseDirectory = copilotBaseDirectory(reviewer, env);
  if (baseDirectory === undefined) {
    throw reviewerFailed(
      "Copilot SDK base directory could not be resolved from the explicit environment; set sdkOptions.baseDirectory, COPILOT_HOME, HOME, or USERPROFILE before running Copilot SDK reviews.",
    );
  }
  return baseDirectory;
}

function copilotBaseDirectory(
  reviewer: ReviewReviewerConfig,
  env: NodeJS.ProcessEnv | undefined,
): string | undefined {
  const configured = stringSdkOption(reviewer, "baseDirectory");
  if (configured !== undefined) {
    return configured;
  }
  const effectiveEnv = env ?? process.env;
  const copilotHome = effectiveEnv.COPILOT_HOME?.trim();
  if (copilotHome) {
    return copilotHome;
  }
  const home = effectiveEnv.HOME?.trim();
  if (home) {
    return path.join(home, ".copilot");
  }
  const userProfile = effectiveEnv.USERPROFILE?.trim();
  if (userProfile) {
    return path.join(userProfile, ".copilot");
  }
  const homeDrive = effectiveEnv.HOMEDRIVE?.trim();
  const homePath = effectiveEnv.HOMEPATH?.trim();
  if (homeDrive && homePath) {
    return path.join(`${homeDrive}${homePath}`, ".copilot");
  }
  if (env !== undefined && env !== process.env) {
    return undefined;
  }
  return path.join(homedir(), ".copilot");
}

async function assertCopilotBaseDirectoryOutsideWorkspace(
  reviewRoots: readonly string[],
  baseDirectory: string,
): Promise<void> {
  if (await pathIsInsideReviewWorkspace(reviewRoots, baseDirectory)) {
    throw reviewerFailed(
      "Copilot SDK base directory resolved inside the review workspace; set sdkOptions.baseDirectory, COPILOT_HOME, or HOME outside the repository before running Copilot SDK reviews.",
    );
  }
}

async function assertCopilotRuntimeOutsideWorkspace(
  reviewRoots: readonly string[],
  runtimePath: string,
): Promise<void> {
  // Intentional fail-closed boundary: SDK runtime code must not execute from the reviewed tree.
  // Project-local installs should use Copilot CLI transport or an external SDK runtime override.
  if (await pathIsInsideReviewWorkspace(reviewRoots, runtimePath)) {
    throw reviewerFailed(
      "Copilot SDK runtime resolved inside the review workspace; install Diffwarden outside the repository or set sdkOptions.executable to a Copilot runtime outside the repository.",
    );
  }
}

function copilotReviewRoot(input: ReviewAdapterInput): string {
  return path.resolve(input.target.repo_root || input.cwd);
}

function copilotSourcePathRoot(
  input: Pick<ReviewAdapterInput | ReviewAdapterPreflightInput, "cwd">,
): string {
  return path.resolve(input.cwd);
}

function resolveCopilotReviewPath(inputPath: string, pathRoot: string): string {
  return path.isAbsolute(inputPath) ? inputPath : path.resolve(pathRoot, inputPath);
}

function copilotBaseDirectorySource(
  reviewer: ReviewReviewerConfig,
  env: NodeJS.ProcessEnv | undefined,
): string {
  if (stringSdkOption(reviewer, "baseDirectory") !== undefined) {
    return "config";
  }
  const effectiveEnv = env ?? process.env;
  if (
    effectiveEnv.COPILOT_HOME?.trim() ||
    effectiveEnv.HOME?.trim() ||
    effectiveEnv.USERPROFILE?.trim() ||
    (effectiveEnv.HOMEDRIVE?.trim() && effectiveEnv.HOMEPATH?.trim())
  ) {
    return "env";
  }
  return "default";
}

function copilotSdkExecutable(reviewer: ReviewReviewerConfig): string | undefined {
  return stringSdkOption(reviewer, "executable");
}

function copilotProcessEnv(
  env: NodeJS.ProcessEnv | undefined,
  baseDirectory: string,
  ghConfigDir: string,
  homeDirectory: string,
  toolOutputTempDir: string,
): NodeJS.ProcessEnv {
  const next = {
    ...(env ?? process.env),
    HOME: homeDirectory,
    USERPROFILE: homeDirectory,
    XDG_CONFIG_HOME: path.join(homeDirectory, ".config"),
    XDG_STATE_HOME: path.join(homeDirectory, ".local", "state"),
    XDG_CACHE_HOME: path.join(homeDirectory, ".cache"),
    APPDATA: path.join(homeDirectory, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(homeDirectory, "AppData", "Local"),
    COPILOT_HOME: baseDirectory,
    COPILOT_CACHE_HOME: path.join(homeDirectory, ".cache", "copilot"),
    GH_CONFIG_DIR: ghConfigDir,
    COPILOT_AUTO_UPDATE: "false",
    COPILOT_OTEL_ENABLED: "false",
    OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false",
    TMPDIR: toolOutputTempDir,
    TMP: toolOutputTempDir,
    TEMP: toolOutputTempDir,
  };
  for (const key of copilotSdkProcessEnvUnsetKeys) {
    deleteEnvKey(next, key);
  }
  return next;
}

function deleteEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  Reflect.deleteProperty(env, key);
  const normalized = key.toLowerCase();
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === normalized) {
      Reflect.deleteProperty(env, existingKey);
    }
  }
}

async function assertCopilotGithubAuthDirsOutsideWorkspace(
  reviewRoots: readonly string[],
  sourcePathRoot: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<void> {
  const sourceHost = await firstPresentFile(
    copilotGithubAuthDirs(env, sourcePathRoot).map((dir) => path.join(dir, "hosts.yml")),
  );
  if (
    sourceHost !== undefined &&
    (await pathIsInsideReviewWorkspace(reviewRoots, path.dirname(sourceHost)))
  ) {
    throw reviewerFailed(
      "Copilot SDK GitHub CLI auth state resolved inside the review workspace; set GH_CONFIG_DIR, XDG_CONFIG_HOME, HOME, or USERPROFILE outside the repository before running Copilot SDK reviews.",
    );
  }
}

function copilotGithubAuthDirs(
  env: NodeJS.ProcessEnv | undefined,
  sourcePathRoot: string,
): string[] {
  const effectiveEnv = env ?? process.env;
  const configuredGhConfigDir = effectiveEnv.GH_CONFIG_DIR?.trim();
  if (configuredGhConfigDir) {
    return [resolveCopilotReviewPath(configuredGhConfigDir, sourcePathRoot)];
  }

  const dirs: string[] = [];
  const xdgConfigHome = effectiveEnv.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    dirs.push(path.join(resolveCopilotReviewPath(xdgConfigHome, sourcePathRoot), "gh"));
  }
  const home = copilotGithubAuthHome(env);
  if (home !== undefined) {
    dirs.push(path.join(resolveCopilotReviewPath(home, sourcePathRoot), ".config", "gh"));
  }
  const appData = copilotGithubAuthAppData(env, home);
  if (appData !== undefined) {
    dirs.push(path.join(resolveCopilotReviewPath(appData, sourcePathRoot), "GitHub CLI"));
  }
  return [...new Set(dirs)];
}

async function firstPresentFile(paths: readonly string[]): Promise<string | undefined> {
  for (const filePath of paths) {
    try {
      await access(filePath);
      return filePath;
    } catch (error) {
      if (!isNodeErrorWithCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  return undefined;
}

function copilotGithubAuthHome(
  env: NodeJS.ProcessEnv | undefined,
  fallbackHome = homedir(),
): string | undefined {
  const effectiveEnv = env ?? process.env;
  const home = effectiveEnv.HOME?.trim();
  if (home) {
    return home;
  }
  const userProfile = effectiveEnv.USERPROFILE?.trim();
  if (userProfile) {
    return userProfile;
  }
  const homeDrive = effectiveEnv.HOMEDRIVE?.trim();
  const homePath = effectiveEnv.HOMEPATH?.trim();
  if (homeDrive && homePath) {
    return path.join(`${homeDrive}${homePath}`);
  }
  if (env !== undefined && env !== process.env) {
    return undefined;
  }
  return fallbackHome;
}

function copilotGithubAuthAppData(
  env: NodeJS.ProcessEnv | undefined,
  home: string | undefined,
): string | undefined {
  const effectiveEnv = env ?? process.env;
  const configured = effectiveEnv.APPDATA?.trim();
  if (configured) {
    return configured;
  }
  const userProfile = effectiveEnv.USERPROFILE?.trim();
  if (userProfile) {
    return path.join(userProfile, "AppData", "Roaming");
  }
  return home === undefined ? undefined : path.join(home, "AppData", "Roaming");
}

function stringSdkOption(reviewer: ReviewReviewerConfig, key: string): string | undefined {
  const value = reviewer.sdkOptions?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function copilotRunContext(value: unknown): CopilotRunContext | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("kind" in value) ||
    value.kind !== "copilot"
  ) {
    return undefined;
  }

  return value as CopilotRunContext;
}

function createCopilotRunDeadline(timeoutMs: number | undefined): CopilotRunDeadline {
  if (timeoutMs === undefined) {
    return {};
  }

  return {
    expiresAtMs: Date.now() + Math.min(Math.max(timeoutMs, 0), maxSdkWaitMs),
  };
}

function remainingCopilotTimeoutMs(deadline: CopilotRunDeadline, timeoutMessage: string): number {
  if (deadline.expiresAtMs === undefined) {
    return maxSdkWaitMs;
  }

  const remainingMs = deadline.expiresAtMs - Date.now();
  if (remainingMs <= 0) {
    throw reviewerFailed(timeoutMessage);
  }
  return Math.min(remainingMs, maxSdkWaitMs);
}

function bindAbortSignal(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (signal === undefined) {
    return () => undefined;
  }
  if (signal.aborted) {
    onAbort();
    return () => undefined;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function throwIfAborted(signal: AbortSignal | undefined, message: string): void {
  if (signal === undefined || !signal.aborted) {
    return;
  }

  if (signal.reason instanceof DiffwardenError) {
    throw signal.reason;
  }

  throw reviewerFailed(message);
}

function isCopilotAuthFailure(error: unknown): boolean {
  if (error instanceof CopilotSessionError && error.data?.errorType === "authentication") {
    return true;
  }
  return /\b(?:o?auth|authenticat\w*|authoriz\w*|unauthenticated|unauthorized|forbidden|log ?in|logged in|signed in|401|403)\b/i.test(
    errorMessage(error),
  );
}

function helpOutputHasFlag(output: string, flag: string): boolean {
  const escapedFlag = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escapedFlag}(?=$|[^\\w-])`).test(output);
}

function formatEventData(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null && "message" in value) {
    const message = value.message;
    if (typeof message === "string") {
      return message;
    }
  }
  return JSON.stringify(value);
}

function isRecoverableCopilotSessionError(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "errorType" in value &&
    isRecoverableCopilotSessionErrorType(value.errorType)
  );
}

function isRecoverableCopilotSessionErrorType(errorType: unknown): boolean {
  return (
    errorType === "model_call" ||
    // Read-only reviews may deny exploratory tool calls before Copilot returns the final review.
    errorType === "permission" ||
    errorType === "permission_denied" ||
    errorType === "tool_call" ||
    errorType === "tool_permission"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code === code
  );
}

export const copilotDefaultExecutable = defaultCopilotExecutable;
