import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { invalidCli, missingRequirement, reviewerFailed } from "../core/errors.js";
import { antigravityTranscriptDebugCapture } from "./antigravity-transcript.js";
import { assertNoAntigravityWorkspaceConfig } from "./antigravity-workspace.js";
import {
  antigravityCliEffort,
  antigravityUsesLogin,
  assertAntigravityExecutableSupportsEffort,
  assertAntigravityExecutableSupportsReviewPolicy,
  assertAntigravitySignedIn,
} from "./antigravity.js";
import { unsupportedCliEffortMessage } from "./capabilities.js";
import { claudeCliStdin } from "./claude-cli.js";
import { claudeCliReviewPolicyCliFlags, claudeReviewEnv } from "./claude-tool-policy.js";
import {
  assertClaudeExecutableSupportsReviewPolicy,
  claudeCliOptionalFlagSupport,
  claudeDefaultFallbackModel,
} from "./claude.js";
import {
  claudeCliEffort,
  cliCapability,
  cliExecutableMetadata,
  cliExecutableSelection,
  copilotCliEffort,
  droidCliEffort,
  grokCliEffort,
  providerQualifiedModel,
} from "./cli-helpers.js";
import { resolveExecutable, runCli, trimForMetadata } from "./cli-process.js";
import {
  antigravitySourceGeminiDir,
  cliSpecs,
  opencodeReadableRoots,
  readAntigravityBaseSettings,
} from "./cli-specs.js";
import { createCliStreamChunkParser } from "./cli-stream.js";
import type { CliEngine, CliInvocation, CliRunResult } from "./cli-types.js";
import { applyCodexExecFlags, codexExecFlagSupport } from "./codex-exec-flags.js";
import { codexCliWebSearchPolicy, codexWebSearchMetadata } from "./codex-options.js";
import {
  copilotCliEffortFlag,
  copilotCliReviewPolicyCliFlags,
  copilotCliReviewPolicyFlagsForArgs,
  copilotReviewPolicyMetadata,
  copilotUnsafeEnvKeys,
} from "./copilot-tool-policy.js";
import {
  assertCopilotExecutableSupportsReviewPolicy,
  copilotAdapter,
  copilotCliRemoteOptOutArg,
  copilotModelAdvertisesMaxEffort,
} from "./copilot.js";
import { cursorCliSupportsStreamJsonOutput } from "./cursor-policy.js";
import {
  assertDroidIgnoresRepoConfig,
  assertDroidNeutralDirectory,
  droidFolderTrustFlag,
  droidGuardedEnv,
} from "./droid-repo-config.js";
import {
  type DroidCliReviewPolicyOptions,
  type DroidCliReviewPolicySupport,
  assertDroidExecutableSupportsReviewPolicy,
  droidCliReviewPolicyMetadata,
} from "./droid-tool-policy.js";
import {
  geminiCliReviewPolicyCliFlags,
  geminiCliReviewTrustedFoldersFileName,
  geminiCliTrustWorkspaceEnvVar,
  geminiCliTrustedFoldersPathEnvVar,
} from "./gemini-tool-policy.js";
import { assertGeminiExecutableSupportsReviewPolicy } from "./gemini.js";
import { grokCliReviewPolicyCliFlags } from "./grok-tool-policy.js";
import {
  assertGrokExecutableSupportsReviewPolicy,
  grokCliSupportsStreamingJsonOutput,
  grokEffortFallback,
  grokSandboxStartError,
} from "./grok.js";
import {
  type ResolutionSource,
  effortResolutionMetadata,
  mergeResolutionMetadataRecords,
  modelResolutionMetadata,
} from "./metadata.js";
import { neutralWorkspaceEnv, neutralWorkspaceEnvKeys } from "./neutral-workspace.js";
import {
  type OpencodeMajor,
  applyOpencodeV2Invocation,
  assertOpencodeReviewSupported,
  detectOpencodeMajor,
  opencodeProjectConfigOffEnv,
} from "./opencode-policy.js";
import {
  type PiCliSupport,
  assertPiCliIgnoresRepoConfig,
  inspectPiCli,
  piCliNoApproveFlag,
} from "./pi-cli-policy.js";
import { currentPiModel } from "./pi-provider.js";
import type {
  ReviewAdapter,
  ReviewAdapterInput,
  ReviewAdapterOutput,
  ReviewAdapterPreflightInput,
  ReviewAdapterPreflightResult,
  ReviewReviewerConfig,
} from "./types.js";

type CliRunContext = {
  kind: "cli";
  requestedExecutable: string;
  resolvedExecutable: string;
  path?: string;
};

type CliPolicyCheckEngine = Extract<
  CliEngine,
  "antigravity" | "claude" | "copilot" | "droid" | "gemini" | "grok" | "pi"
>;
type CliExecutableIdentity = {
  realpath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
};
type PreparedPolicyCheckState = {
  policyChecks: Set<CliPolicyCheckEngine>;
  resolvedExecutable: string;
  executableIdentity?: CliExecutableIdentity;
  envFingerprint: string;
  policyFingerprint?: string;
  droidPolicySupport?: DroidCliReviewPolicySupport;
  piSupport?: PiCliSupport;
  claudeOptionalFlags?: string[];
  copilotRemoteOptOutArg?: string;
};

const preparedPolicyChecks = new WeakMap<object, PreparedPolicyCheckState>();
const copilotCatalogTimeoutMs = 20_000;
const copilotCliNodeBootstrapEnvKeys = ["NODE_OPTIONS", "NODE_PATH"];
const copilotCliPolicyEnvIgnoredKeys = [
  ...copilotUnsafeEnvKeys,
  "APPDATA",
  "COPILOT_AUTO_UPDATE",
  "COPILOT_CACHE_HOME",
  "COPILOT_HOME",
  "COPILOT_OTEL_ENABLED",
  "GH_CONFIG_DIR",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "NODE_OPTIONS",
  "NODE_PATH",
  "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
];

type CliAdapterDependencies = {
  listCopilotModels: NonNullable<ReviewAdapter["listModels"]>;
};

const defaultCliAdapterDependencies: CliAdapterDependencies = {
  listCopilotModels: async (input) => (await copilotAdapter.listModels?.(input)) ?? [],
};

export function createCliAdapter(
  engine: CliEngine,
  dependencies: CliAdapterDependencies = defaultCliAdapterDependencies,
): ReviewAdapter {
  const spec = cliSpecs[engine];
  const capability = cliCapability(engine);
  return {
    name: `${engine}:cli`,
    async preflight(input: ReviewAdapterPreflightInput): Promise<ReviewAdapterPreflightResult> {
      return prepareCliAdapter(engine, capability, input).then((prepared) => prepared.preflight);
    },
    async prepare(input: ReviewAdapterPreflightInput) {
      return prepareCliAdapter(engine, capability, input);
    },
    async run(input: ReviewAdapterInput): Promise<ReviewAdapterOutput> {
      validateSupportedCliOverrides(engine, input.reviewer);
      const tempDir = await createCliTempDir(input, "diffwarden-cli-", {
        requireOutsideWorkspace: cliTempRootRequiresExternalWorkspace(engine),
      });
      try {
        const invocation = await spec.buildInvocation(input, tempDir);
        const executableSelection = cliExecutableSelection(
          input.reviewer,
          capability.defaultExecutable,
        );
        const runContext = cliRunContext(input.runContext);
        const preparedRunContext = canUsePreparedExecutable(
          invocation.executable,
          input,
          runContext,
        )
          ? runContext
          : undefined;
        if (preparedRunContext !== undefined) {
          invocation.resolvedExecutable = preparedRunContext.resolvedExecutable;
        }
        if (engine === "claude") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await prepareClaudeCliInvocation(invocation, input, preparedPolicyCheck);
        }
        if (engine === "codex") {
          await prepareCodexCliInvocation(invocation, input);
        }
        if (engine === "cursor") {
          await prepareCursorCliInvocation(invocation, input);
        }
        if (engine === "gemini") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await prepareGeminiCliInvocation(invocation, input, preparedPolicyCheck !== undefined);
        }
        if (engine === "copilot") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await prepareCopilotCliInvocation(invocation, input, preparedPolicyCheck);
          await applyCopilotCliMaxEffort(dependencies, invocation, input);
        }
        if (engine === "droid") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await prepareDroidCliInvocation(invocation, input, preparedPolicyCheck);
        }
        if (engine === "pi") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await preparePiCliInvocation(invocation, input, preparedPolicyCheck);
        }
        if (engine === "grok") {
          const preparedPolicyCheck = await hasPreparedPolicyCheck(
            engine,
            preparedRunContext,
            invocation,
            input,
          );
          await prepareGrokCliInvocation(invocation, input, preparedPolicyCheck !== undefined);
        }
        if (engine === "opencode") {
          await prepareOpencodeCliInvocation(invocation, input);
        }
        if (engine === "antigravity") {
          await prepareAntigravityCliInvocation(invocation, input);
        }
        // Stream-mode runs parse raw JSONL chunks into compact summaries for
        // the debug callback; the flush drains any trailing partial line even
        // when the child process fails.
        const streamCapture = createCliStreamDebugCapture(invocation, input);
        // ⚠️ HARD SAFETY RULE: agy has no machine-readable stdout mode, and it
        // does NOT reject unknown flags in print mode — it folds them into the
        // prompt and launches a paid, tool-executing agent run (live-verified
        // 2026-07-15). Antigravity debug capture therefore never touches the
        // invocation: it tails the transcript JSONL agy live-appends under the
        // isolated HOME, a spend-free filesystem probe that degrades silently
        // when the file never appears. See antigravity-transcript.ts.
        const transcriptTail = antigravityTranscriptDebugCapture(invocation, input);
        let result: CliRunResult;
        try {
          result = await runCliWithEffortFallback(
            engine,
            invocation,
            streamCapture?.input ?? input,
          );
        } finally {
          streamCapture?.flush();
          // stop() never throws; the final drain catches transcript lines the
          // interval polls missed, even when the child process failed.
          await transcriptTail?.stop();
        }
        if (transcriptTail !== undefined) {
          // Like pi's live-subscription keying: event-summary mode is reported
          // only when the transcript was actually discovered (events could
          // flow); a never-appearing transcript records the degrade instead.
          invocation.metadata = {
            ...invocation.metadata,
            ...(transcriptTail.transcriptDiscovered()
              ? { debugOutputMode: "event-summary" }
              : { debugOutputDropped: "transcript-unavailable" }),
          };
        }
        const output = await spec.parseOutput(result, invocation);
        output.metadata = mergeResolutionMetadataRecords(
          cliSelectionMetadata(engine, input.reviewer),
          output.metadata,
          {
            transport: "cli",
            ...cliExecutableMetadata(executableSelection, result.executable),
            ...(invocation.metadata ?? {}),
            stderr: trimForMetadata(result.stderr),
          },
        );
        return output;
      } finally {
        await rm(tempDir, { force: true, recursive: true });
      }
    },
  };
}

async function prepareCliAdapter(
  engine: CliEngine,
  capability: ReturnType<typeof cliCapability>,
  input: ReviewAdapterPreflightInput,
): Promise<{ preflight: ReviewAdapterPreflightResult; runContext: CliRunContext }> {
  validateSupportedCliOverrides(engine, input.reviewer);
  const executableSelection = cliExecutableSelection(input.reviewer, capability.defaultExecutable);
  const resolvedExecutable = await resolveExecutable(executableSelection.executable, input.env);
  const executableIdentity = await cliExecutableIdentity(resolvedExecutable);
  const metadata: ReviewAdapterPreflightResult["metadata"] = {
    readonlyCapability: capability.readonlyCapability,
    transport: "cli",
    ...cliExecutableMetadata(executableSelection, resolvedExecutable),
    ...cliSelectionMetadata(engine, input.reviewer),
  };
  const policyChecks: ReviewAdapterPreflightResult["checks"] = [];
  const verifiedPolicyChecks: CliPolicyCheckEngine[] = [];
  let policyCheckEnvFingerprint: string | undefined;
  let policyCheckFingerprint: string | undefined;
  let droidPolicySupport: DroidCliReviewPolicySupport | undefined;
  let piSupport: PiCliSupport | undefined;

  let copilotRemoteOptOutArg: string | undefined;
  let claudeOptionalFlags: string[] | undefined;
  if (engine === "claude") {
    const policyEnv = input.env ?? process.env;
    const helpOutput = await assertClaudeExecutableSupportsReviewPolicy(
      resolvedExecutable,
      policyEnv,
      claudeCliReviewPolicyCliFlags,
    );
    claudeOptionalFlags = claudeCliOptionalFlagSupport(helpOutput);
    policyCheckEnvFingerprint = cliPolicyEnvFingerprint(policyEnv);
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "claude-policy",
      status: "passed",
      detail: "Claude executable supports Diffwarden review policy flags.",
    });
  }
  if (engine === "gemini") {
    policyCheckEnvFingerprint = await assertGeminiExecutableSupportsReviewPolicyWithIsolatedTrust(
      resolvedExecutable,
      input,
    );
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "gemini-policy",
      status: "passed",
      detail: "Gemini executable supports Diffwarden review policy flags.",
    });
  }
  if (engine === "copilot") {
    const requiredFlags = copilotCliReviewPolicyFlagsForArgs([
      ...copilotCliReviewPolicyCliFlags,
      ...(input.reviewer.model !== undefined ? ["--model"] : []),
      ...(input.reviewer.effort !== undefined ? [copilotCliEffortFlag] : []),
    ]);
    await assertCopilotCliExecutableOutsideWorkspace(resolvedExecutable, input);
    ({ envFingerprint: policyCheckEnvFingerprint, remoteOptOutArg: copilotRemoteOptOutArg } =
      await assertCopilotExecutableSupportsReviewPolicyWithIsolatedHome(
        resolvedExecutable,
        input,
        requiredFlags,
      ));
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "copilot-policy",
      status: "passed",
      detail: "Copilot executable supports Diffwarden review policy flags.",
    });
    Object.assign(metadata, copilotReviewPolicyMetadata());
  }
  if (engine === "droid") {
    const policyEnv = droidGuardedEnv(input.env ?? process.env);
    const droidPolicyOptions = droidCliReviewPolicyOptions(input.reviewer, input.cwd);
    droidPolicySupport = await assertDroidExecutableSupportsReviewPolicy(
      resolvedExecutable,
      policyEnv,
      droidPolicyOptions,
    );
    await assertDroidIgnoresRepoConfig({
      cwd: input.cwd,
      env: policyEnv,
      folderTrustSupported: droidPolicySupport.folderTrust,
    });
    policyCheckEnvFingerprint = cliPolicyEnvFingerprint(policyEnv);
    policyCheckFingerprint = droidCliReviewPolicyOptionsFingerprint(droidPolicyOptions);
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "droid-policy",
      status: "passed",
      detail: "Droid executable supports Diffwarden review policy flags and tool allowlist.",
    });
    Object.assign(
      metadata,
      droidCliReviewPolicyMetadata(),
      droidLoweredEffortMetadata(input.reviewer, droidPolicySupport),
    );
  }
  if (engine === "pi") {
    const policyEnv = input.env ?? process.env;
    piSupport = await inspectPiCli(resolvedExecutable, policyEnv, input.reviewer, input.signal);
    await assertPiCliIgnoresRepoConfig(input.cwd, piSupport);
    policyCheckEnvFingerprint = cliPolicyEnvFingerprint(policyEnv);
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "pi-policy",
      status: "passed",
      detail: "Pi will not load configuration from the reviewed repository.",
    });
    Object.assign(metadata, piLoweredEffortMetadata(input.reviewer, piSupport));
  }
  if (engine === "grok") {
    const policyEnv = input.env ?? process.env;
    await assertGrokExecutableSupportsReviewPolicy(
      resolvedExecutable,
      policyEnv,
      grokCliReviewPolicyCliFlags,
    );
    policyCheckEnvFingerprint = cliPolicyEnvFingerprint(policyEnv, cliPolicyEnvIgnoredKeys(engine));
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "grok-policy",
      status: "passed",
      detail: "Grok executable supports Diffwarden review policy flags.",
    });
  }
  if (engine === "opencode") {
    const major = await opencodeMajorFromEmptyDirectory(resolvedExecutable, input);
    assertOpencodeReviewSupported(major, input);
    policyChecks.push({
      name: "opencode-policy",
      status: "passed",
      detail: `Diffwarden has a review policy for OpenCode ${major}.`,
    });
  }
  if (engine === "antigravity") {
    const policyEnv = input.env ?? process.env;
    await assertNoAntigravityWorkspaceConfig([input.repoRoot ?? input.cwd]);
    await assertAntigravityExecutableSupportsReviewPolicy(resolvedExecutable, policyEnv);
    await assertAntigravityExecutableSupportsEffort(
      resolvedExecutable,
      policyEnv,
      input.reviewer.effort,
    );
    policyCheckEnvFingerprint = cliPolicyEnvFingerprint(policyEnv);
    verifiedPolicyChecks.push(engine);
    policyChecks.push({
      name: "antigravity-policy",
      status: "passed",
      detail: "Antigravity executable supports Diffwarden review policy settings.",
    });
  }

  const runContext: CliRunContext = {
    kind: "cli",
    requestedExecutable: executableSelection.executable,
    resolvedExecutable,
    ...pathContext(input.env),
  };
  if (verifiedPolicyChecks.length > 0 && policyCheckEnvFingerprint !== undefined) {
    preparedPolicyChecks.set(runContext, {
      policyChecks: new Set(verifiedPolicyChecks),
      resolvedExecutable,
      envFingerprint: policyCheckEnvFingerprint,
      ...(policyCheckFingerprint !== undefined
        ? { policyFingerprint: policyCheckFingerprint }
        : {}),
      ...(droidPolicySupport !== undefined ? { droidPolicySupport } : {}),
      ...(piSupport !== undefined ? { piSupport } : {}),
      ...(claudeOptionalFlags !== undefined ? { claudeOptionalFlags } : {}),
      ...(copilotRemoteOptOutArg !== undefined ? { copilotRemoteOptOutArg } : {}),
      ...(executableIdentity !== undefined
        ? { executableIdentity: { ...executableIdentity } }
        : {}),
    });
  }
  Object.freeze(runContext);

  return {
    preflight: {
      checks: [
        {
          name: "executable",
          status: "passed",
          detail: `Using ${resolvedExecutable}.`,
        },
        ...policyChecks,
        {
          name: "readonly",
          status: capability.readonlyCapability === "prompt-only" ? "warning" : "passed",
          detail: readonlyDetail(capability.readonlyCapability),
        },
        {
          name: "auth",
          status: "skipped",
          detail: "CLI authentication is delegated to the selected executable.",
        },
        {
          name: "model",
          status: input.reviewer.model === undefined ? "skipped" : "passed",
          detail:
            input.reviewer.model === undefined
              ? "No model override was requested."
              : `Passing model override to CLI: ${input.reviewer.model}.`,
        },
        {
          name: "effort",
          status: input.reviewer.effort === undefined ? "skipped" : "passed",
          detail:
            input.reviewer.effort === undefined
              ? "No effort override was requested."
              : `Passing effort override to CLI: ${metadata.effort ?? input.reviewer.effort}.`,
        },
      ],
      metadata,
    },
    runContext,
  };
}

async function runCliWithEffortFallback(
  engine: CliEngine,
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<CliRunResult> {
  try {
    return await runCli(invocation, input);
  } catch (error) {
    const sandboxError =
      engine === "grok" && error instanceof Error
        ? grokSandboxStartError(error.message)
        : undefined;
    if (sandboxError !== undefined) {
      throw sandboxError;
    }
    const fallback =
      engine === "grok" && error instanceof Error
        ? grokEffortFallback(input.reviewer.effort, error.message)
        : undefined;
    const flagIndex = invocation.args.indexOf("--reasoning-effort");
    if (fallback === undefined || flagIndex === -1) {
      throw error;
    }
    invocation.args.splice(
      flagIndex,
      2,
      ...(fallback.effort === undefined ? [] : ["--reasoning-effort", fallback.effort]),
    );
    invocation.metadata = {
      ...invocation.metadata,
      ...effortResolutionMetadata({
        requested: input.reviewer.effort,
        resolved: fallback.effort ?? "default",
        source: "provider-init",
      }),
    };
    return await runCli(invocation, input);
  }
}

function cliRunContext(value: unknown): CliRunContext | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("kind" in value) ||
    value.kind !== "cli" ||
    !("requestedExecutable" in value) ||
    typeof value.requestedExecutable !== "string" ||
    !("resolvedExecutable" in value) ||
    typeof value.resolvedExecutable !== "string"
  ) {
    return undefined;
  }

  return value as CliRunContext;
}

function canUsePreparedExecutable(
  executable: string,
  input: ReviewAdapterInput,
  runContext: CliRunContext | undefined,
): runContext is CliRunContext {
  return (
    runContext !== undefined &&
    runContext.requestedExecutable === executable &&
    runContext.path === pathContext(input.env).path
  );
}

async function hasPreparedPolicyCheck(
  engine: CliEngine,
  runContext: CliRunContext | undefined,
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<PreparedPolicyCheckState | undefined> {
  if (!isCliPolicyCheckEngine(engine) || runContext === undefined) {
    return undefined;
  }
  const policyChecks = preparedPolicyChecks.get(runContext);
  if (policyChecks?.policyChecks.delete(engine) !== true) {
    return undefined;
  }
  if (policyChecks.policyChecks.size === 0) {
    preparedPolicyChecks.delete(runContext);
  }
  if (policyChecks.executableIdentity === undefined) {
    return undefined;
  }
  if (policyChecks.envFingerprint !== cliPolicyCheckRunEnvFingerprint(engine, invocation, input)) {
    return undefined;
  }
  if (
    policyChecks.policyFingerprint !== undefined &&
    policyChecks.policyFingerprint !== cliPolicyCheckRunPolicyFingerprint(engine, input)
  ) {
    return undefined;
  }
  const currentIdentity = await cliExecutableIdentity(policyChecks.resolvedExecutable);
  return sameCliExecutableIdentity(policyChecks.executableIdentity, currentIdentity)
    ? policyChecks
    : undefined;
}

function isCliPolicyCheckEngine(engine: CliEngine): engine is CliPolicyCheckEngine {
  return (
    engine === "antigravity" ||
    engine === "claude" ||
    engine === "copilot" ||
    engine === "droid" ||
    engine === "gemini" ||
    engine === "grok" ||
    engine === "pi"
  );
}

async function cliExecutableIdentity(
  executable: string,
): Promise<CliExecutableIdentity | undefined> {
  try {
    const realExecutablePath = await realpath(executable);
    const stats = await stat(realExecutablePath);
    return {
      realpath: realExecutablePath,
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    };
  } catch {
    return undefined;
  }
}

function sameCliExecutableIdentity(
  expected: CliExecutableIdentity,
  actual: CliExecutableIdentity | undefined,
): boolean {
  return (
    actual !== undefined &&
    expected.realpath === actual.realpath &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.size === actual.size &&
    expected.mtimeMs === actual.mtimeMs
  );
}

function cliPolicyCheckRunEnvFingerprint(
  engine: CliPolicyCheckEngine,
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): string {
  return cliPolicyEnvFingerprint(
    cliInvocationEnv(invocation, input),
    cliPolicyEnvIgnoredKeys(engine),
  );
}

function cliPolicyEnvIgnoredKeys(engine: CliPolicyCheckEngine): string[] {
  if (engine === "gemini") {
    return [geminiCliTrustedFoldersPathEnvVar, ...neutralWorkspaceEnvKeys];
  }
  if (engine === "grok") {
    return [...neutralWorkspaceEnvKeys];
  }
  if (engine === "copilot") {
    return copilotCliPolicyEnvIgnoredKeys;
  }
  if (engine === "claude") {
    return Object.keys(claudeReviewEnv);
  }
  return [];
}

function cliPolicyCheckRunPolicyFingerprint(
  engine: CliPolicyCheckEngine,
  input: ReviewAdapterInput,
): string | undefined {
  if (engine !== "droid") {
    return undefined;
  }
  return droidCliReviewPolicyOptionsFingerprint(
    droidCliReviewPolicyOptions(input.reviewer, input.cwd, droidStreamingRequested(input)),
  );
}

function cliPolicyEnvFingerprint(env: NodeJS.ProcessEnv, ignoredKeys: string[] = []): string {
  const ignored = new Set(ignoredKeys);
  const hash = createHash("sha256");
  for (const key of Object.keys(env).sort()) {
    if (ignored.has(key)) {
      continue;
    }
    hash.update(key);
    hash.update("\0");
    hash.update(env[key] ?? "");
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function assertGeminiExecutableSupportsReviewPolicyWithIsolatedTrust(
  resolvedExecutable: string,
  input: ReviewAdapterPreflightInput,
): Promise<string> {
  const tempDir = await createCliTempDir(input, "diffwarden-gemini-preflight-");
  try {
    const trustedFoldersPath = path.join(tempDir, geminiCliReviewTrustedFoldersFileName);
    await writeFile(trustedFoldersPath, "{}\n", "utf8");
    const env = {
      ...(input.env ?? process.env),
      [geminiCliTrustedFoldersPathEnvVar]: trustedFoldersPath,
    };
    Reflect.deleteProperty(env, geminiCliTrustWorkspaceEnvVar);
    await assertGeminiExecutableSupportsReviewPolicy(
      resolvedExecutable,
      env,
      geminiCliReviewPolicyCliFlags,
      tempDir,
    );
    return cliPolicyEnvFingerprint(env, cliPolicyEnvIgnoredKeys("gemini"));
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

async function assertCopilotExecutableSupportsReviewPolicyWithIsolatedHome(
  resolvedExecutable: string,
  input: ReviewAdapterPreflightInput,
  requiredFlags: readonly string[],
): Promise<{ envFingerprint: string; remoteOptOutArg: string }> {
  const tempDir = await createCliTempDir(input, "diffwarden-copilot-preflight-", {
    requireOutsideWorkspace: true,
  });
  try {
    const env = await copilotCliPolicyProbeEnv(input, tempDir);
    const help = await assertCopilotExecutableSupportsReviewPolicy(
      resolvedExecutable,
      env,
      requiredFlags,
    );
    return {
      envFingerprint: cliPolicyEnvFingerprint(env, cliPolicyEnvIgnoredKeys("copilot")),
      remoteOptOutArg: copilotCliRemoteOptOutArg(help),
    };
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

async function copilotCliPolicyProbeEnv(
  input: ReviewAdapterPreflightInput,
  tempDir: string,
): Promise<NodeJS.ProcessEnv> {
  const home = path.join(tempDir, "copilot-home");
  const copilotHome = path.join(home, ".copilot");
  const ghConfigDir = path.join(home, ".config", "gh");
  const toolOutputTempDir = path.join(tempDir, "copilot-tool-output-temp");
  await Promise.all([
    mkdir(copilotHome, { recursive: true }),
    mkdir(ghConfigDir, { recursive: true }),
    mkdir(path.join(home, ".cache", "copilot"), { recursive: true }),
    mkdir(path.join(home, ".local", "state"), { recursive: true }),
    mkdir(path.join(home, "AppData", "Roaming"), { recursive: true }),
    mkdir(path.join(home, "AppData", "Local"), { recursive: true }),
    mkdir(toolOutputTempDir, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(path.join(copilotHome, "config.json"), "{}\n", "utf8"),
    writeFile(path.join(copilotHome, "settings.json"), "{}\n", "utf8"),
    writeFile(path.join(copilotHome, "mcp-config.json"), "{}\n", "utf8"),
  ]);

  return scrubCliEnvKeys(
    {
      ...(input.env ?? process.env),
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      GH_CONFIG_DIR: ghConfigDir,
      COPILOT_HOME: copilotHome,
      COPILOT_CACHE_HOME: path.join(home, ".cache", "copilot"),
      COPILOT_AUTO_UPDATE: "false",
      COPILOT_OTEL_ENABLED: "false",
      OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false",
      TMPDIR: toolOutputTempDir,
      TMP: toolOutputTempDir,
      TEMP: toolOutputTempDir,
    },
    [...copilotUnsafeEnvKeys, "HOMEDRIVE", "HOMEPATH", ...copilotCliNodeBootstrapEnvKeys],
  );
}

async function createCliTempDir(
  input: ReviewAdapterInput | ReviewAdapterPreflightInput,
  prefix: string,
  options: { requireOutsideWorkspace?: boolean } = {},
): Promise<string> {
  const parent = cliTempRoot(input.env, input.cwd);
  if (
    options.requireOutsideWorkspace === true &&
    (await pathIsInsideReviewWorkspace(cliTempReviewRoots(input), parent))
  ) {
    throw reviewerFailed(
      "CLI temporary directory resolved inside the review workspace; set TMPDIR, TMP, or TEMP outside the repository before running CLI reviews.",
    );
  }
  await mkdir(parent, { recursive: true });
  return await mkdtemp(path.join(parent, prefix));
}

function cliTempRootRequiresExternalWorkspace(engine: CliEngine): boolean {
  return ["antigravity", "copilot", "cursor", "gemini", "grok", "opencode"].includes(engine);
}

function cliTempRoot(env: NodeJS.ProcessEnv | undefined, cwd: string): string {
  const effectiveEnv = env ?? process.env;
  const configured =
    effectiveEnv.TMPDIR?.trim() || effectiveEnv.TMP?.trim() || effectiveEnv.TEMP?.trim();
  if (configured !== undefined && configured !== "") {
    return path.isAbsolute(configured) ? configured : path.resolve(cwd, configured);
  }
  return tmpdir();
}

function cliTempReviewRoots(input: ReviewAdapterInput | ReviewAdapterPreflightInput): string[] {
  const repoRoot = "target" in input ? input.target.repo_root : input.repoRoot;
  return [repoRoot, input.cwd].filter((root): root is string => Boolean(root));
}

async function pathIsInsideReviewWorkspace(
  reviewRoots: readonly string[],
  candidatePath: string,
): Promise<boolean> {
  const candidate = await realpathOrResolve(candidatePath);
  for (const reviewRoot of new Set(reviewRoots.filter(Boolean))) {
    if (isPathInside(await realpathOrResolve(reviewRoot), candidate)) {
      return true;
    }
  }
  return false;
}

async function realpathOrResolve(inputPath: string): Promise<string> {
  try {
    return await realpath(inputPath);
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      const resolved = path.resolve(inputPath);
      const parent = path.dirname(resolved);
      if (parent === resolved) {
        return resolved;
      }
      return path.join(await realpathOrResolve(parent), path.basename(resolved));
    }
    throw error;
  }
}

function isPathInside(parentPath: string, candidatePath: string): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function prepareCodexCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable ??= await resolveExecutable(invocation.executable, env);
  invocation.args = applyCodexExecFlags(
    invocation.args,
    await codexExecFlagSupport(invocation.resolvedExecutable, env),
  );
}

async function prepareClaudeCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  preparedPolicyCheck: PreparedPolicyCheckState | undefined,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  let optionalFlags = preparedPolicyCheck?.claudeOptionalFlags;
  if (preparedPolicyCheck === undefined || optionalFlags === undefined) {
    const helpOutput = await assertClaudeExecutableSupportsReviewPolicy(
      invocation.resolvedExecutable,
      env,
      claudeCliReviewPolicyCliFlags,
    );
    optionalFlags = claudeCliOptionalFlagSupport(helpOutput);
  }
  applyClaudeCliOptionalFlags(invocation, input, new Set(optionalFlags));
}

/**
 * Apply probed optional Claude CLI flags. A missing flag degrades: without
 * --system-prompt the contract is concatenated back into the stdin prompt, and
 * without --bare the invocation simply runs with the CLI's full startup.
 */
function applyClaudeCliOptionalFlags(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  supportedFlags: Set<string>,
): void {
  const metadata: Record<string, string> = {};

  if (input.systemPrompt !== undefined) {
    if (supportedFlags.has("--system-prompt")) {
      invocation.args.push("--system-prompt", input.systemPrompt);
      metadata.systemPromptMode = "system-prompt";
    } else {
      invocation.stdin = claudeCliStdin(`${input.systemPrompt}\n\n${input.prompt}`);
      metadata.systemPromptMode = "concatenated";
    }
  }

  // --bare skips hooks, plugins, and other session startup but restricts auth
  // to API keys, so it is only safe when the runtime selected api-key auth.
  if (invocation.claudeAuthMode === "api-key" && supportedFlags.has("--bare")) {
    invocation.args.push("--bare");
    metadata.bare = "true";
  } else {
    metadata.bare = "false";
  }

  const requestedFallback = input.reviewer.fallbackModel;
  const fallbackModel =
    requestedFallback ??
    (input.reviewer.model !== undefined
      ? claudeDefaultFallbackModel(input.reviewer.model)
      : undefined);
  if (fallbackModel !== undefined) {
    if (supportedFlags.has("--fallback-model")) {
      invocation.args.push("--fallback-model", fallbackModel);
      metadata.fallbackModel = fallbackModel;
      metadata.fallbackModelSource =
        requestedFallback !== undefined ? "requested" : "diffwarden-default";
    } else if (requestedFallback !== undefined) {
      // Fallback is an availability optimization; degrade but say so.
      metadata.fallbackModelDropped = "cli-unsupported";
    }
  }

  if (input.reviewer.maxBudgetUsd !== undefined) {
    if (!supportedFlags.has("--max-budget-usd")) {
      // Never silently drop a spend cap.
      throw missingRequirement(
        "Claude executable does not support --max-budget-usd; upgrade Claude Code or remove maxBudgetUsd",
      );
    }
    invocation.args.push("--max-budget-usd", String(input.reviewer.maxBudgetUsd));
    metadata.maxBudgetUsd = String(input.reviewer.maxBudgetUsd);
  }

  if (input.reviewer.maxTurns !== undefined) {
    // `--help` omits this flag, so there is nothing to probe. That is safe:
    // Claude Code rejects a flag it does not know before any model request.
    invocation.args.push("--max-turns", String(input.reviewer.maxTurns));
    metadata.maxTurns = String(input.reviewer.maxTurns);
  }

  if (input.debugOutput?.streaming === true) {
    metadata.debugStreamMode = "stream-json";
  }

  invocation.metadata = { ...invocation.metadata, ...metadata };
}

/**
 * Cursor mirrors the Claude stream wiring: switch to --output-format
 * stream-json only when the run requested live debug streaming (--ndjson with
 * --debug-reviewer-output), gated on the help-text support probe. Fail
 * closed: an unsupported or inconclusive probe keeps the byte-identical json
 * invocation and records the degrade. --stream-partial-output is never
 * passed: it adds text-delta events that would double-print assistant prose.
 */
async function prepareCursorCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<void> {
  if (input.debugOutput?.streaming !== true) {
    return;
  }
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  if (await cursorCliSupportsStreamJsonOutput(invocation.resolvedExecutable, env)) {
    const formatIndex = invocation.args.indexOf("--output-format");
    if (formatIndex !== -1) {
      invocation.args[formatIndex + 1] = "stream-json";
      invocation.streamFormat = "cursor-stream-json";
      invocation.metadata = { ...invocation.metadata, debugStreamMode: "stream-json" };
    }
  } else {
    invocation.metadata = { ...invocation.metadata, debugStreamModeDropped: "cli-unsupported" };
  }
}

async function prepareGeminiCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  policyAlreadyChecked = false,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  if (policyAlreadyChecked) {
    return;
  }
  await assertGeminiExecutableSupportsReviewPolicy(
    invocation.resolvedExecutable,
    env,
    geminiCliReviewPolicyCliFlags,
    invocation.cwd,
  );
}

async function prepareDroidCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  preparedPolicyCheck: PreparedPolicyCheckState | undefined,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  const support =
    preparedPolicyCheck?.droidPolicySupport ??
    (await assertDroidExecutableSupportsReviewPolicy(
      invocation.resolvedExecutable,
      env,
      droidCliReviewPolicyOptions(input.reviewer, input.cwd, droidStreamingRequested(input)),
    ));
  await assertDroidIgnoresRepoConfig({
    cwd: input.cwd,
    env,
    folderTrustSupported: support.folderTrust,
  });
  if (invocation.cwd !== undefined) {
    await assertDroidNeutralDirectory(invocation.cwd, env);
  }
  applyDroidCliPolicySupport(invocation, input, support);
}

async function prepareCopilotCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  preparedPolicyCheck: PreparedPolicyCheckState | undefined,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  await assertCopilotCliExecutableOutsideWorkspace(invocation.resolvedExecutable, input);
  const requiredFlags = copilotCliReviewPolicyFlagsForArgs(invocation.args);
  let remoteOptOutArg = preparedPolicyCheck?.copilotRemoteOptOutArg;
  if (
    remoteOptOutArg === undefined ||
    requiredFlags.length !== copilotCliReviewPolicyCliFlags.length
  ) {
    remoteOptOutArg = copilotCliRemoteOptOutArg(
      await assertCopilotExecutableSupportsReviewPolicy(
        invocation.resolvedExecutable,
        env,
        requiredFlags,
      ),
    );
  }
  invocation.args.splice(invocation.args.indexOf("--no-auto-update"), 0, remoteOptOutArg);
}

/**
 * buildInvocation maps "max" to "xhigh" because not every Copilot model accepts native max.
 * Restore max when the catalog says the model does; a failed lookup keeps the safe downgrade.
 */
async function applyCopilotCliMaxEffort(
  dependencies: CliAdapterDependencies,
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<void> {
  const { reviewer } = input;
  const model = providerQualifiedModel(reviewer);
  const effortIndex = invocation.args.indexOf(copilotCliEffortFlag);
  if (reviewer.effort !== "max" || model === undefined || effortIndex === -1) {
    return;
  }
  const timeout = AbortSignal.timeout(copilotCatalogTimeoutMs);
  const models = await dependencies
    .listCopilotModels({
      reviewer,
      cwd: input.cwd,
      ...(input.env !== undefined ? { env: input.env } : {}),
      signal: input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]),
    })
    .catch(() => []);
  if (!copilotModelAdvertisesMaxEffort(models, model)) {
    return;
  }
  invocation.args[effortIndex + 1] = "max";
  invocation.metadata = {
    ...invocation.metadata,
    ...effortResolutionMetadata({
      requested: "max",
      resolved: "max",
      source: reviewer.effortSource ?? "requested",
    }),
  };
}

function applyDroidCliPolicySupport(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  support: DroidCliReviewPolicySupport,
): void {
  const toolsIndex = invocation.args.indexOf("--enabled-tools");
  if (toolsIndex !== -1) {
    invocation.args.splice(toolsIndex, 2, ...support.toolArgs);
  }
  if (support.folderTrust) {
    invocation.args.push(droidFolderTrustFlag);
  }
  const effortIndex = invocation.args.indexOf("--spec-reasoning-effort");
  if (effortIndex !== -1 && support.effort !== undefined) {
    invocation.args[effortIndex + 1] = support.effort;
    invocation.metadata = {
      ...invocation.metadata,
      ...droidLoweredEffortMetadata(input.reviewer, support),
    };
  }

  if (droidStreamingRequested(input)) {
    if (support.streamJson === true) {
      const formatIndex = invocation.args.indexOf("--output-format");
      if (formatIndex !== -1) {
        invocation.args[formatIndex + 1] = "stream-json";
        invocation.streamFormat = "droid-stream-json";
        invocation.metadata = { ...invocation.metadata, debugStreamMode: "stream-json" };
      }
    } else {
      invocation.metadata = { ...invocation.metadata, debugStreamModeDropped: "cli-unsupported" };
    }
  }

  if (support.logGroupId) {
    return;
  }

  const index = invocation.args.indexOf("--log-group-id");
  if (index !== -1) {
    invocation.args.splice(index, 2);
  }
  invocation.droidLogGroupId = undefined;
}

/** Report the effort actually passed when the model does not offer the requested one. */
function droidLoweredEffortMetadata(
  reviewer: ReviewReviewerConfig,
  support: DroidCliReviewPolicySupport,
): Record<string, string> {
  if (
    reviewer.effort === undefined ||
    support.effort === undefined ||
    support.effort === droidCliEffort(reviewer.effort)
  ) {
    return {};
  }
  return effortResolutionMetadata({
    requested: reviewer.effort,
    resolved: support.effort,
    // From Droid's own model list; must outrank the "requested" value it replaces.
    source: "provider-init",
  });
}

async function preparePiCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  preparedPolicyCheck: PreparedPolicyCheckState | undefined,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  const support =
    preparedPolicyCheck?.piSupport ??
    (await inspectPiCli(invocation.resolvedExecutable, env, input.reviewer, input.signal));
  await assertPiCliIgnoresRepoConfig(input.cwd, support);
  if (support.noApprove) {
    invocation.args.push(piCliNoApproveFlag);
  }
  const effortIndex = invocation.args.indexOf("--thinking");
  if (invocation.args[effortIndex + 1] === "max" && !support.maxEffort) {
    invocation.args[effortIndex + 1] = "xhigh";
    invocation.metadata = {
      ...invocation.metadata,
      ...piLoweredEffortMetadata(input.reviewer, support),
    };
  }
  const modelIndex = invocation.args.indexOf("--model");
  const model = modelIndex === -1 ? undefined : invocation.args[modelIndex + 1];
  if (model !== undefined && support.azureRenamed) {
    invocation.args[modelIndex + 1] = currentPiModel(model);
  }
}

function piLoweredEffortMetadata(
  reviewer: ReviewReviewerConfig,
  support: PiCliSupport,
): Record<string, string> {
  return reviewer.effort === "max" && !support.maxEffort
    ? effortResolutionMetadata({ requested: "max", resolved: "xhigh", source: "provider-init" })
    : {};
}

function droidStreamingRequested(input: ReviewAdapterInput): boolean {
  return input.debugOutput?.streaming === true;
}

function droidCliReviewPolicyOptions(
  reviewer: ReviewReviewerConfig,
  cwd: string,
  streamJson = false,
): DroidCliReviewPolicyOptions {
  const model = providerQualifiedModel(reviewer);
  const effort =
    reviewer.effort !== undefined && reviewer.effort !== "off"
      ? droidCliEffort(reviewer.effort)
      : undefined;
  return {
    cwd,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    // Only ever true or absent: an explicit false would change the policy
    // fingerprint and defeat the preflight cache on non-streaming runs.
    ...(streamJson ? { streamJson: true } : {}),
  };
}

function droidCliReviewPolicyOptionsFingerprint(options: DroidCliReviewPolicyOptions): string {
  return JSON.stringify({
    cwd: options.cwd,
    model: options.model,
    effort: options.effort,
    streamJson: options.streamJson,
  });
}

async function prepareGrokCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
  policyAlreadyChecked = false,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  if (!policyAlreadyChecked) {
    await assertGrokExecutableSupportsReviewPolicy(
      invocation.resolvedExecutable,
      env,
      grokCliReviewPolicyCliFlags,
    );
  }
  // Grok mirrors the cursor stream wiring: switch to --output-format
  // streaming-json (grok's spelling — NOT stream-json) only when the run
  // requested live debug streaming (--ndjson with --debug-reviewer-output),
  // gated on the help-text support probe. Fail closed: an unsupported or
  // inconclusive probe keeps the byte-identical json invocation and records
  // the degrade.
  if (input.debugOutput?.streaming !== true) {
    return;
  }
  if (await grokCliSupportsStreamingJsonOutput(invocation.resolvedExecutable, env)) {
    const formatIndex = invocation.args.indexOf("--output-format");
    if (formatIndex !== -1) {
      invocation.args[formatIndex + 1] = "streaming-json";
      invocation.streamFormat = "grok-streaming-json";
      invocation.metadata = { ...invocation.metadata, debugStreamMode: "streaming-json" };
    }
  } else {
    invocation.metadata = { ...invocation.metadata, debugStreamModeDropped: "cli-unsupported" };
  }
}

async function opencodeMajorFromEmptyDirectory(
  resolvedExecutable: string,
  input: ReviewAdapterPreflightInput,
): Promise<OpencodeMajor> {
  const tempDir = await createCliTempDir(input, "diffwarden-opencode-preflight-", {
    requireOutsideWorkspace: true,
  });
  try {
    return await detectOpencodeMajor(resolvedExecutable, {
      cwd: tempDir,
      env: { ...neutralWorkspaceEnv(input.env, tempDir), ...opencodeProjectConfigOffEnv },
    });
  } finally {
    await rm(tempDir, { force: true, recursive: true });
  }
}

async function prepareOpencodeCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  const major = await detectOpencodeMajor(invocation.resolvedExecutable, {
    cwd: invocation.cwd ?? input.cwd,
    env,
    signal: input.signal,
  });
  assertOpencodeReviewSupported(major, input);
  if (major === 2) {
    applyOpencodeV2Invocation(invocation, input, await opencodeReadableRoots(input));
  }
}

async function prepareAntigravityCliInvocation(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): Promise<void> {
  const env = cliInvocationEnv(invocation, input);
  invocation.resolvedExecutable =
    invocation.resolvedExecutable ?? (await resolveExecutable(invocation.executable, env));
  const version = await assertAntigravityExecutableSupportsReviewPolicy(
    invocation.resolvedExecutable,
    env,
  );
  await assertAntigravityExecutableSupportsEffort(
    invocation.resolvedExecutable,
    env,
    input.reviewer.effort,
  );
  const cwd = invocation.cwd ?? input.cwd;
  const settings = await readAntigravityBaseSettings(antigravitySourceGeminiDir(input.env));
  await assertAntigravitySignedIn(invocation.resolvedExecutable, version, {
    env,
    cwd,
    usesLogin: antigravityUsesLogin(settings, env),
  });
  // Last, so that as little time as possible passes between this check and agy's own scan.
  await assertNoAntigravityWorkspaceConfig([input.target.repo_root, cwd]);
}

async function assertCopilotCliExecutableOutsideWorkspace(
  resolvedExecutable: string,
  input: ReviewAdapterInput | ReviewAdapterPreflightInput,
): Promise<void> {
  // The support probe executes before Copilot's own tool policy applies, so reject repo wrappers.
  if (await pathIsInsideReviewWorkspace(cliTempReviewRoots(input), resolvedExecutable)) {
    throw reviewerFailed(
      "Copilot CLI executable resolved inside the review workspace; install Copilot outside the repository or set cliOptions.executable to an external binary.",
    );
  }
}

type CliStreamDebugCapture = {
  input: ReviewAdapterInput;
  flush(): void;
};

/**
 * When the invocation's stdout is a JSONL event stream (native stream mode or
 * an always-JSONL engine), route stdout debug chunks through the stream parser
 * so the debug callback receives compact event summaries (reasoning excluded)
 * instead of raw JSONL. Stderr passes through untouched. The summaries
 * deliberately feed both the live events and the artifact's debug_output
 * recorder: raw JSONL embeds reasoning content the debug contract excludes,
 * and its envelope overhead would waste the bounded per-stream budget.
 */
function createCliStreamDebugCapture(
  invocation: CliInvocation,
  input: ReviewAdapterInput,
): CliStreamDebugCapture | undefined {
  const debugOutput = input.debugOutput;
  if (invocation.streamFormat === undefined || debugOutput === undefined) {
    return undefined;
  }

  const parser = createCliStreamChunkParser(invocation.streamFormat);
  invocation.metadata = { ...invocation.metadata, debugOutputMode: "event-summary" };
  return {
    input: {
      ...input,
      debugOutput: {
        ...debugOutput,
        onChunk(stream, text) {
          if (stream !== "stdout") {
            debugOutput.onChunk(stream, text);
            return;
          }
          for (const rendered of parser.push(text)) {
            debugOutput.onChunk("stdout", rendered);
          }
        },
      },
    },
    flush() {
      for (const rendered of parser.flush()) {
        debugOutput.onChunk("stdout", rendered);
      }
    },
  };
}

function cliInvocationEnv(
  invocation: CliInvocation,
  input: Pick<ReviewAdapterInput, "env">,
): NodeJS.ProcessEnv {
  const env = {
    ...(input.env ?? process.env),
    ...invocation.env,
  };

  for (const key of invocation.unsetEnv ?? []) {
    deleteCliEnvKey(env, key);
  }

  return env;
}

function scrubCliEnvKeys(env: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const key of keys) {
    deleteCliEnvKey(next, key);
  }
  return next;
}

function deleteCliEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  Reflect.deleteProperty(env, key);
  const normalized = key.toLowerCase();
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === normalized) {
      Reflect.deleteProperty(env, existingKey);
    }
  }
}

function pathContext(env: NodeJS.ProcessEnv | undefined): { path?: string } {
  const value = (env ?? process.env).PATH;
  return value === undefined ? {} : { path: value };
}

function validateSupportedCliOverrides(engine: CliEngine, reviewer: ReviewReviewerConfig): void {
  const capability = cliCapability(engine);
  if (!capability.supportsModel && reviewer.model !== undefined) {
    throw invalidCli(`${engine} CLI transport does not support per-run model overrides`);
  }
  if (!capability.supportsEffort && reviewer.effort !== undefined) {
    throw invalidCli(unsupportedCliEffortMessage(engine, capability));
  }
}

function cliSelectionMetadata(
  engine: CliEngine,
  reviewer: ReviewReviewerConfig,
): Record<string, string> {
  const model = engine === "codex" ? reviewer.model : providerQualifiedModel(reviewer);
  const effort = cliEffortResolution(engine, reviewer);
  const claudeKeepsThinking =
    engine === "claude" && reviewer.effort === "off" && effort?.resolved !== "off";

  return {
    ...(reviewer.model !== undefined ? { model: reviewer.model } : {}),
    ...(model !== undefined
      ? modelResolutionMetadata({
          requested: model,
          resolved: model,
          source: reviewer.modelSource ?? "requested",
        })
      : {}),
    ...(reviewer.effort !== undefined ? { effort: reviewer.effort } : {}),
    ...(claudeKeepsThinking
      ? { effort: effort?.resolved ?? "low", thinkingOff: "model-unsupported" }
      : {}),
    ...(effort !== undefined
      ? effortResolutionMetadata({
          requested: reviewer.effort,
          resolved: effort.resolved,
          source: effort.source,
        })
      : {}),
    ...(engine === "codex" ? codexWebSearchMetadata(codexCliWebSearchPolicy(reviewer)) : {}),
  };
}

function cliEffortResolution(
  engine: CliEngine,
  reviewer: ReviewReviewerConfig,
): { resolved?: string; source: ResolutionSource } | undefined {
  const effort = reviewer.effort;
  if (effort === undefined) {
    return undefined;
  }

  const resolved = cliResolvedEffort(engine, effort, reviewer.model);
  if (resolved === "off" && cliOmitsOffEffort(engine)) {
    return {
      source: "adapter-selection",
    };
  }

  return {
    resolved,
    source: resolved === effort ? (reviewer.effortSource ?? "requested") : "adapter-selection",
  };
}

function cliOmitsOffEffort(engine: CliEngine): boolean {
  return ["codex", "droid", "opencode"].includes(engine);
}

function cliResolvedEffort(engine: CliEngine, effort: string, model?: string): string {
  if (engine === "claude") {
    return claudeCliEffort(effort, model);
  }
  if (engine === "droid") {
    return effort === "off" ? "off" : droidCliEffort(effort);
  }
  if (engine === "copilot") {
    return copilotCliEffort(effort);
  }
  if (engine === "grok") {
    return grokCliEffort(effort);
  }
  if (engine === "antigravity") {
    return antigravityCliEffort(effort);
  }
  return effort;
}

function readonlyDetail(
  capability: NonNullable<ReviewAdapterOutput["metadata"]>["readonlyCapability"],
): string {
  if (capability === "enforced") {
    return "CLI invocation includes an engine-level read-only sandbox.";
  }
  if (capability === "tool-restricted") {
    return "CLI invocation restricts available tools to read-oriented review operations.";
  }
  return "CLI invocation uses the most restrictive documented mode, but read-only behavior is prompt-dependent.";
}
