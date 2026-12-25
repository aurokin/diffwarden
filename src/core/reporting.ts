import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { mergeResolutionMetadataRecords } from "../adapters/metadata.js";
import {
  isPathInside,
  pathIsInsideReviewWorkspace,
  realpathOrResolve,
} from "../adapters/workspace-paths.js";
import type { DiffwardenConfig } from "./config.js";
import { invalidCli, invalidConfig } from "./errors.js";
import type {
  ReviewArtifact,
  ReviewArtifactFinding,
  ReviewBatchArtifact,
  ReviewBatchLaneArtifact,
  ReviewFindingVerification,
  ReviewPlan,
  ReviewReviewerArtifact,
  ReviewRunArtifact,
  ReviewTargetResolved,
} from "./schema.js";

export type ReportingScope = "global" | "repo";
export type ReportStorageScope = ReportingScope | "custom-dir";
export type ReportingMode = "full" | "metadata";
export type ReviewReportOutputFormat = "human" | "agent" | "json" | "ndjson";

export type ReportingCliOptions = {
  report?: boolean;
  reportDir?: string;
  reportScope?: string;
  reportMode?: string;
};

export type ResolvedReportingOptions = {
  enabled: boolean;
  dir: string;
  scope: ReportStorageScope;
  mode: ReportingMode;
};

export type FindingCountsByPriority = {
  p0: number;
  p1: number;
  p2: number;
  p3: number;
  unspecified: number;
};

export type ReviewReportFinding =
  | ReviewArtifactFinding
  | {
      title: string;
      confidence_score: number;
      priority?: 0 | 1 | 2 | 3;
      code_location: ReviewArtifactFinding["code_location"];
      reviewer_ids?: string[];
      lane_ids?: string[];
      verification?: Omit<ReviewFindingVerification, "reason">;
    };

export type ReviewReport = {
  report_schema_version: 3;
  run_id: string;
  created_at: string;
  provenance: ReviewReportProvenance;
  invocation: {
    cwd: string;
    target: ReviewReportTarget;
    reporting: {
      scope: ReportStorageScope;
      mode: ReportingMode;
    };
  };
  reviewers: ReviewReportReviewer[];
  /** The combined findings with their verdicts. Present only when `--verify` produced any. */
  verified_findings?: ReviewReportFinding[];
  summary: {
    reviewer_count: number;
    successful_reviewer_count: number;
    failed_reviewer_count: number;
    finding_count: number;
    finding_counts_by_priority: FindingCountsByPriority;
    files_with_findings: string[];
    changed_file_count: number;
    elapsed_ms?: number;
    overall_correctness: ReviewArtifact["result"]["overall_correctness"];
    overall_confidence_score: number;
    lane_count?: number;
    successful_lane_count?: number;
    failed_lane_count?: number;
  };
  lanes?: ReviewReportLane[];
  artifact?: ReviewRunArtifact;
};

export type ReviewReportTarget = Omit<ReviewTargetResolved, "instructions"> & {
  custom_instructions?: string;
};

export type ReviewReportProvenance = {
  diffwarden: {
    version: string;
  };
  invocation: {
    target?: string;
    reviewers?: string[];
    reviewer_set?: string;
    model?: string;
    effort?: string;
    timeout_seconds?: number;
    strict: boolean;
    verify?: boolean;
    fail_on_findings?: string;
    format?: ReviewReportOutputFormat;
    output_mode?: ReviewReportOutputFormat;
    focus?: string[];
    include_overview?: boolean;
    review_plan?: ReviewPlan;
  };
  config?: {
    path: string;
    sha256: string;
    /** Present when a host-local overlay was merged over the user config. */
    local?: {
      path: string;
      sha256: string;
    };
  };
  reviewer_selection: {
    reviewer_set?: string;
    requested_reviewers?: string[];
    resolved_reviewers: string[];
  };
  target: {
    diff_sha256?: string;
    diff_bytes?: number;
    patch_persisted: false;
  };
};

export type ReviewReportReviewer = {
  id: string;
  engine: ReviewReviewerArtifact["engine"];
  transport?: NonNullable<ReviewReviewerArtifact["transport"]>;
  profile?: string;
  provider?: string;
  model?: string;
  model_resolution?: ReviewReportValueResolution;
  effort?: string;
  effort_resolution?: ReviewReportValueResolution;
  status: "success" | "failed";
  elapsed_ms?: number;
  usage?: unknown;
  adapter_metadata?: NonNullable<ReviewReviewerArtifact["adapter_metadata"]>;
  preflight_metadata?: NonNullable<NonNullable<ReviewReviewerArtifact["preflight"]>["metadata"]>;
  finding_count: number;
  finding_counts_by_priority: FindingCountsByPriority;
  findings: ReviewReportFinding[];
  error?: NonNullable<ReviewReviewerArtifact["error"]>;
};

export type ReviewReportLane = {
  id: string;
  kind: ReviewBatchLaneArtifact["kind"];
  focus?: string;
  status: ReviewBatchLaneArtifact["status"];
  elapsed_ms?: number;
  reviewer_count: number;
  successful_reviewer_count: number;
  failed_reviewer_count: number;
  finding_count: number;
  finding_counts_by_priority: FindingCountsByPriority;
  findings: ReviewReportFinding[];
  error?: NonNullable<Extract<ReviewBatchLaneArtifact, { status: "failed" }>["error"]>;
};

export type ReviewReportValueResolution = {
  requested?: string;
  resolved?: string;
  source?: string;
};

export type ReviewReportProvenanceInput = {
  diffwardenVersion?: string;
  targetSpec?: string;
  reviewers?: string[];
  reviewerSet?: string;
  model?: string;
  effort?: string;
  timeoutSeconds?: number;
  strict?: boolean;
  verify?: boolean;
  failOnFindings?: string;
  format?: ReviewReportOutputFormat;
  outputMode?: ReviewReportOutputFormat;
  focus?: string[];
  includeOverview?: boolean;
  reviewPlan?: ReviewPlan;
  config?: {
    path: string;
    sha256: string;
    local?: {
      path: string;
      sha256: string;
    };
  };
  diff?: string;
};

export type WriteReviewReportOptions = {
  artifact: ReviewRunArtifact;
  reporting: ResolvedReportingOptions;
  provenance?: ReviewReportProvenanceInput;
  now?: Date;
  runId?: string;
  /** Set when the user did not name the directory, so links in the repository are not followed. */
  confineTo?: { cwd: string; repoRoot: string };
};

export type WriteReviewReportResult = {
  path: string;
  report: ReviewReport;
};

export function resolveReportingOptions(options: {
  cwd: string;
  repoRoot: string;
  cli: ReportingCliOptions;
  config?: DiffwardenConfig;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): ResolvedReportingOptions {
  const config = options.config?.reporting;
  const enabled = options.cli.report ?? config?.enabled === true;
  const mode = parseReportingMode(options.cli.reportMode ?? config?.mode ?? "full");
  const configuredScope = options.cli.reportScope ?? config?.scope ?? "global";
  const scope = parseReportingScope(configuredScope);
  const explicitDir = options.cli.reportDir ?? config?.dir;

  if (!enabled) {
    return {
      enabled: false,
      dir: "",
      scope: explicitDir === undefined ? scope : "custom-dir",
      mode,
    };
  }

  if (explicitDir !== undefined) {
    return {
      enabled: true,
      dir: path.resolve(options.cwd, explicitDir),
      scope: "custom-dir",
      mode,
    };
  }

  return {
    enabled: true,
    dir:
      scope === "repo"
        ? path.join(options.repoRoot, ".diffwarden", "reports")
        : path.join(
            userStateDir(options.env ?? process.env, options.homeDir),
            "diffwarden",
            "reports",
          ),
    scope,
    mode,
  };
}

/** A link committed to the repository must not send reports somewhere else on the machine. */
export async function assertReportDirStaysInRepo(options: {
  cwd: string;
  repoRoot: string;
  reportsDir: string;
  now?: Date;
}): Promise<void> {
  const { cwd, repoRoot } = options;
  const dir = datedReportDir(options.reportsDir, options.now ?? new Date());
  const realDir = path.relative(await realpathOrResolve(repoRoot), await realpathOrResolve(dir));
  if (realDir.split(path.sep).some((segment) => segment.toLowerCase() === ".git")) {
    throw invalidConfig(`Reports cannot be written inside the .git directory: ${dir}`);
  }
  const looksInside = [cwd, repoRoot].some((root) => isPathInside(path.resolve(root), dir));
  if (looksInside && !(await pathIsInsideReviewWorkspace([repoRoot, cwd], dir))) {
    throw invalidConfig(
      `The report directory ${dir} leads outside the repository through a symbolic link. Pass --report-dir with the real path if that is intended.`,
    );
  }
}

function datedReportDir(reportsDir: string, now: Date): string {
  return path.join(
    reportsDir,
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
  );
}

export async function writeReviewReport(
  options: WriteReviewReportOptions,
): Promise<WriteReviewReportResult | undefined> {
  if (!options.reporting.enabled) {
    return undefined;
  }

  const now = options.now ?? new Date();
  const runId = options.runId ?? randomUUID();
  const report = createReviewReport({
    artifact: options.artifact,
    reporting: options.reporting,
    ...(options.provenance !== undefined ? { provenance: options.provenance } : {}),
    now,
    runId,
  });
  if (options.confineTo !== undefined) {
    // Checked before the review too; the date may have changed since.
    await assertReportDirStaysInRepo({
      ...options.confineTo,
      reportsDir: options.reporting.dir,
      now,
    });
  }
  const dir = datedReportDir(options.reporting.dir, now);
  const filePath = path.join(dir, `${safeTimestamp(now)}-${runId}.json`);

  await mkdir(dir, { recursive: true });
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });

  return {
    path: filePath,
    report,
  };
}

export function createReviewReport(options: {
  artifact: ReviewRunArtifact;
  reporting: Pick<ResolvedReportingOptions, "scope" | "mode">;
  provenance?: ReviewReportProvenanceInput;
  now?: Date;
  runId?: string;
}): ReviewReport {
  const createdAt = (options.now ?? new Date()).toISOString();
  const runId = options.runId ?? randomUUID();
  const reviewers = artifactReviewers(options.artifact).map((reviewer) =>
    createReviewerReport(reviewer, options.reporting.mode),
  );
  const summaryFindings = options.artifact.result.findings.map((finding) =>
    reportFinding(finding, options.reporting.mode),
  );
  const report: ReviewReport = {
    report_schema_version: 3,
    run_id: runId,
    created_at: createdAt,
    provenance: reportProvenance(options.artifact, options.provenance),
    invocation: {
      cwd: options.artifact.cwd,
      target: reportTarget(options.artifact.target),
      reporting: {
        scope: options.reporting.scope,
        mode: options.reporting.mode,
      },
    },
    reviewers,
    // Verdicts belong to the combined findings, not to what each reviewer reported.
    ...(summaryFindings.some((finding) => finding.verification !== undefined)
      ? { verified_findings: summaryFindings }
      : {}),
    summary: {
      reviewer_count: reviewers.length,
      successful_reviewer_count: reviewers.filter((reviewer) => reviewer.status === "success")
        .length,
      failed_reviewer_count: reviewers.filter((reviewer) => reviewer.status === "failed").length,
      finding_count: summaryFindings.length,
      finding_counts_by_priority: countFindingsByPriority(summaryFindings),
      files_with_findings: filesWithFindings(summaryFindings),
      changed_file_count: options.artifact.target.changed_files.length,
      ...(options.artifact.timing_ms !== undefined
        ? { elapsed_ms: options.artifact.timing_ms }
        : {}),
      overall_correctness: options.artifact.result.overall_correctness,
      overall_confidence_score: options.artifact.result.overall_confidence_score,
      ...batchSummaryCounts(options.artifact),
    },
    ...batchLaneReports(options.artifact, options.reporting.mode),
    ...(options.reporting.mode === "full" ? { artifact: options.artifact } : {}),
  };

  return report;
}

function createReviewerReport(
  reviewer: ReviewReviewerArtifact,
  mode: ReportingMode,
): ReviewReportReviewer {
  const findings = (reviewer.result?.findings ?? []).map((finding) => reportFinding(finding, mode));
  const modelResolution = reportValueResolution(reviewer, {
    requested: "requestedModel",
    resolved: "resolvedModel",
    source: "modelResolutionSource",
  });
  const effortResolution = reportValueResolution(reviewer, {
    requested: "requestedEffort",
    resolved: "resolvedEffort",
    source: "effortResolutionSource",
  });

  return {
    id: reviewer.id,
    engine: reviewer.engine,
    ...(reviewer.transport !== undefined ? { transport: reviewer.transport } : {}),
    ...(reviewer.profile !== undefined ? { profile: reviewer.profile } : {}),
    ...(reviewer.provider !== undefined ? { provider: reviewer.provider } : {}),
    ...(reviewer.model !== undefined ? { model: reviewer.model } : {}),
    ...(modelResolution !== undefined ? { model_resolution: modelResolution } : {}),
    ...(reviewer.effort !== undefined ? { effort: reviewer.effort } : {}),
    ...(effortResolution !== undefined ? { effort_resolution: effortResolution } : {}),
    status: reviewer.status === "failed" ? "failed" : "success",
    ...(reviewer.timing_ms !== undefined ? { elapsed_ms: reviewer.timing_ms } : {}),
    ...(reviewer.usage !== undefined ? { usage: reviewer.usage } : {}),
    ...(reviewer.adapter_metadata !== undefined
      ? { adapter_metadata: reviewer.adapter_metadata }
      : {}),
    ...(reviewer.preflight?.metadata !== undefined
      ? { preflight_metadata: reviewer.preflight.metadata }
      : {}),
    finding_count: findings.length,
    finding_counts_by_priority: countFindingsByPriority(findings),
    findings,
    ...(reviewer.error !== undefined ? { error: reviewer.error } : {}),
  };
}

function artifactReviewers(artifact: ReviewRunArtifact): ReviewReviewerArtifact[] {
  if (isBatchArtifact(artifact)) {
    const reviewersById = new Map<string, BatchReviewerAccumulator>();
    for (const lane of artifact.lanes) {
      if (lane.status === "failed") {
        continue;
      }
      for (const reviewer of lane.artifact.reviewers ?? []) {
        addBatchReviewer(reviewersById, lane.id, reviewer);
      }
    }
    return [...reviewersById.values()].map(materializeBatchReviewer);
  }

  return artifact.reviewers ?? [];
}

type BatchReviewerAccumulator = {
  first: ReviewReviewerArtifact;
  findings: ReviewArtifactFinding[];
  explanations: string[];
  confidenceScores: number[];
  hasIncorrectResult: boolean;
  sawResult: boolean;
  sawFailure: boolean;
  errors: Array<{
    lane_id: string;
    error: NonNullable<ReviewReviewerArtifact["error"]>;
  }>;
  timingMs: number;
  hasTiming: boolean;
  usageByLane: Array<{
    lane_id: string;
    usage: unknown;
  }>;
  adapterMetadataByLane: Array<{
    lane_id: string;
    adapter_metadata: NonNullable<ReviewReviewerArtifact["adapter_metadata"]>;
  }>;
  preflightMetadataByLane: Array<{
    lane_id: string;
    metadata: NonNullable<NonNullable<ReviewReviewerArtifact["preflight"]>["metadata"]>;
  }>;
};

function addBatchReviewer(
  reviewersById: Map<string, BatchReviewerAccumulator>,
  laneId: string,
  reviewer: ReviewReviewerArtifact,
): void {
  let accumulator = reviewersById.get(reviewer.id);
  if (accumulator === undefined) {
    accumulator = {
      first: reviewer,
      findings: [],
      explanations: [],
      confidenceScores: [],
      hasIncorrectResult: false,
      sawResult: false,
      sawFailure: false,
      errors: [],
      timingMs: 0,
      hasTiming: false,
      usageByLane: [],
      adapterMetadataByLane: [],
      preflightMetadataByLane: [],
    };
    reviewersById.set(reviewer.id, accumulator);
  }

  if (reviewer.status === "failed") {
    accumulator.sawFailure = true;
  }
  if (reviewer.error !== undefined) {
    accumulator.errors.push({ lane_id: laneId, error: reviewer.error });
  }
  if (reviewer.timing_ms !== undefined) {
    accumulator.timingMs += reviewer.timing_ms;
    accumulator.hasTiming = true;
  }
  if (reviewer.usage !== undefined) {
    accumulator.usageByLane.push({ lane_id: laneId, usage: reviewer.usage });
  }
  if (reviewer.adapter_metadata !== undefined) {
    accumulator.adapterMetadataByLane.push({
      lane_id: laneId,
      adapter_metadata: reviewer.adapter_metadata,
    });
  }
  if (reviewer.preflight?.metadata !== undefined) {
    accumulator.preflightMetadataByLane.push({
      lane_id: laneId,
      metadata: reviewer.preflight.metadata,
    });
  }

  const result = reviewer.result;
  if (result === undefined) {
    return;
  }

  accumulator.sawResult = true;
  accumulator.findings.push(...result.findings.map((finding) => findingWithLane(finding, laneId)));
  accumulator.explanations.push(`${laneId}: ${result.overall_explanation}`);
  accumulator.confidenceScores.push(result.overall_confidence_score);
  if (result.overall_correctness === "patch is incorrect") {
    accumulator.hasIncorrectResult = true;
  }
}

function materializeBatchReviewer(accumulator: BatchReviewerAccumulator): ReviewReviewerArtifact {
  const first = accumulator.first;
  return {
    ...first,
    status: accumulator.sawFailure ? "failed" : "success",
    ...(accumulator.sawResult
      ? {
          result: {
            findings: accumulator.findings,
            overall_correctness: accumulator.hasIncorrectResult
              ? "patch is incorrect"
              : "patch is correct",
            overall_explanation: accumulator.explanations.join("\n\n"),
            overall_confidence_score:
              accumulator.confidenceScores.length > 0
                ? Math.max(...accumulator.confidenceScores)
                : 0,
          },
        }
      : {}),
    ...(accumulator.hasTiming ? { timing_ms: accumulator.timingMs } : {}),
    ...(accumulator.usageByLane.length > 0 ? { usage: { lanes: accumulator.usageByLane } } : {}),
    ...(accumulator.adapterMetadataByLane.length > 0
      ? { adapter_metadata: batchAdapterMetadata(first, accumulator.adapterMetadataByLane) }
      : {}),
    ...(first.preflight !== undefined || accumulator.preflightMetadataByLane.length > 0
      ? { preflight: batchPreflight(first, accumulator.preflightMetadataByLane) }
      : {}),
    ...(accumulator.errors.length > 0
      ? { error: batchReviewerError(first, accumulator.errors) }
      : {}),
  };
}

function findingWithLane(
  finding: ReviewArtifactFinding,
  laneId: string,
): ReviewArtifactFinding & { lane_ids: string[] } {
  const existingLaneIds =
    "lane_ids" in finding && Array.isArray(finding.lane_ids)
      ? finding.lane_ids.filter((id): id is string => typeof id === "string")
      : [];
  return {
    ...finding,
    lane_ids: [...new Set([...existingLaneIds, laneId])],
  };
}

function batchAdapterMetadata(
  first: ReviewReviewerArtifact,
  laneMetadata: BatchReviewerAccumulator["adapterMetadataByLane"],
): NonNullable<ReviewReviewerArtifact["adapter_metadata"]> {
  return {
    ...(first.adapter_metadata ?? {}),
    lane_metadata: laneMetadata,
  } as NonNullable<ReviewReviewerArtifact["adapter_metadata"]>;
}

function batchPreflight(
  first: ReviewReviewerArtifact,
  laneMetadata: BatchReviewerAccumulator["preflightMetadataByLane"],
): NonNullable<ReviewReviewerArtifact["preflight"]> {
  return {
    checks: first.preflight?.checks ?? [],
    ...(first.preflight?.metadata !== undefined || laneMetadata.length > 0
      ? {
          metadata: {
            ...(first.preflight?.metadata ?? {}),
            ...(laneMetadata.length > 0 ? { lane_metadata: laneMetadata } : {}),
          } as NonNullable<NonNullable<ReviewReviewerArtifact["preflight"]>["metadata"]>,
        }
      : {}),
  };
}

function batchReviewerError(
  first: ReviewReviewerArtifact,
  errors: BatchReviewerAccumulator["errors"],
): NonNullable<ReviewReviewerArtifact["error"]> {
  const firstError = errors[0];
  if (errors.length === 1 && firstError !== undefined) {
    return firstError.error;
  }
  return {
    code: "reviewer_failed",
    message: `${first.id} failed in ${errors.length} lanes`,
  };
}

function batchSummaryCounts(
  artifact: ReviewRunArtifact,
): Pick<ReviewReport["summary"], "lane_count" | "successful_lane_count" | "failed_lane_count"> {
  if (!isBatchArtifact(artifact)) {
    return {};
  }

  return {
    lane_count: artifact.lanes.length,
    successful_lane_count: artifact.lanes.filter((lane) => lane.status === "success").length,
    failed_lane_count: artifact.lanes.filter((lane) => lane.status === "failed").length,
  };
}

function batchLaneReports(
  artifact: ReviewRunArtifact,
  mode: ReportingMode,
): Pick<ReviewReport, "lanes"> {
  if (!isBatchArtifact(artifact)) {
    return {};
  }

  return {
    lanes: artifact.lanes.map((lane) => createLaneReport(lane, mode)),
  };
}

function createLaneReport(lane: ReviewBatchLaneArtifact, mode: ReportingMode): ReviewReportLane {
  if (lane.status === "failed") {
    return {
      id: lane.id,
      kind: lane.kind,
      ...(lane.focus !== undefined ? { focus: lane.focus } : {}),
      status: lane.status,
      ...(lane.timing_ms !== undefined ? { elapsed_ms: lane.timing_ms } : {}),
      reviewer_count: 0,
      successful_reviewer_count: 0,
      failed_reviewer_count: 0,
      finding_count: 0,
      finding_counts_by_priority: countFindingsByPriority([]),
      findings: [],
      error: lane.error,
    };
  }

  const reviewers = lane.artifact.reviewers ?? [];
  const findings = lane.artifact.result.findings.map((finding) => reportFinding(finding, mode));
  return {
    id: lane.id,
    kind: lane.kind,
    ...(lane.focus !== undefined ? { focus: lane.focus } : {}),
    status: lane.status,
    ...(lane.timing_ms !== undefined ? { elapsed_ms: lane.timing_ms } : {}),
    reviewer_count: reviewers.length,
    successful_reviewer_count: reviewers.filter((reviewer) => reviewer.status !== "failed").length,
    failed_reviewer_count: reviewers.filter((reviewer) => reviewer.status === "failed").length,
    finding_count: findings.length,
    finding_counts_by_priority: countFindingsByPriority(findings),
    findings,
  };
}

function reportValueResolution(
  reviewer: ReviewReviewerArtifact,
  fields: {
    requested: string;
    resolved: string;
    source: string;
  },
): ReviewReportValueResolution | undefined {
  const metadata = mergeResolutionMetadataRecords(
    reviewer.preflight?.metadata,
    reviewer.adapter_metadata,
  );
  if (Object.keys(metadata).length === 0) {
    return undefined;
  }

  const resolution = {
    ...stringMetadataField(metadata, fields.requested, "requested"),
    ...stringMetadataField(metadata, fields.resolved, "resolved"),
    ...stringMetadataField(metadata, fields.source, "source"),
  };

  return Object.keys(resolution).length === 0 ? undefined : resolution;
}

function stringMetadataField<K extends keyof ReviewReportValueResolution>(
  metadata: Record<string, unknown>,
  metadataKey: string,
  reportKey: K,
): Pick<ReviewReportValueResolution, K> {
  const value = metadata[metadataKey];
  return typeof value === "string"
    ? ({ [reportKey]: value } as Pick<ReviewReportValueResolution, K>)
    : ({} as Pick<ReviewReportValueResolution, K>);
}

function reportProvenance(
  artifact: ReviewRunArtifact,
  input: ReviewReportProvenanceInput | undefined,
): ReviewReportProvenance {
  const diff = artifact.target.kind === "custom" ? undefined : input?.diff;

  return {
    diffwarden: {
      version: input?.diffwardenVersion ?? "unknown",
    },
    invocation: {
      ...(input?.targetSpec !== undefined ? { target: input.targetSpec } : {}),
      ...(input?.reviewers !== undefined ? { reviewers: input.reviewers } : {}),
      ...(input?.reviewerSet !== undefined ? { reviewer_set: input.reviewerSet } : {}),
      ...(input?.model !== undefined ? { model: input.model } : {}),
      ...(input?.effort !== undefined ? { effort: input.effort } : {}),
      ...(input?.timeoutSeconds !== undefined ? { timeout_seconds: input.timeoutSeconds } : {}),
      strict: input?.strict === true,
      ...(input?.verify === true ? { verify: true } : {}),
      ...(input?.failOnFindings !== undefined ? { fail_on_findings: input.failOnFindings } : {}),
      ...(input?.format !== undefined ? { format: input.format } : {}),
      ...(input?.outputMode !== undefined ? { output_mode: input.outputMode } : {}),
      ...(input?.focus !== undefined ? { focus: input.focus } : {}),
      ...(input?.includeOverview !== undefined ? { include_overview: input.includeOverview } : {}),
      ...(input?.reviewPlan !== undefined ? { review_plan: input.reviewPlan } : {}),
    },
    ...(input?.config !== undefined ? { config: input.config } : {}),
    reviewer_selection: {
      ...(input?.reviewerSet !== undefined ? { reviewer_set: input.reviewerSet } : {}),
      ...(input?.reviewers !== undefined ? { requested_reviewers: input.reviewers } : {}),
      resolved_reviewers: [...new Set(artifactReviewers(artifact).map((reviewer) => reviewer.id))],
    },
    target: {
      ...(diff !== undefined
        ? {
            diff_sha256: sha256(diff),
            diff_bytes: Buffer.byteLength(diff),
          }
        : {}),
      patch_persisted: false,
    },
  };
}

function reportFinding(finding: ReviewArtifactFinding, mode: ReportingMode): ReviewReportFinding {
  if (mode === "full") {
    return finding;
  }

  return {
    title: finding.title,
    confidence_score: finding.confidence_score,
    ...(finding.priority !== undefined ? { priority: finding.priority } : {}),
    code_location: finding.code_location,
    ...(finding.reviewer_ids !== undefined ? { reviewer_ids: finding.reviewer_ids } : {}),
    ...("lane_ids" in finding && Array.isArray(finding.lane_ids)
      ? { lane_ids: finding.lane_ids as string[] }
      : {}),
    ...(finding.verification !== undefined
      ? { verification: reportVerification(finding.verification) }
      : {}),
  };
}

/** The verdict's reason quotes code, so metadata reports leave it out like the finding body. */
function reportVerification(
  verification: ReviewFindingVerification,
): Omit<ReviewFindingVerification, "reason"> {
  const { reason: _reason, ...rest } = verification;
  return rest;
}

function isBatchArtifact(artifact: ReviewRunArtifact): artifact is ReviewBatchArtifact {
  return "kind" in artifact && artifact.kind === "batch";
}

function reportTarget(target: ReviewTargetResolved): ReviewReportTarget {
  const { instructions, ...rest } = target;
  return {
    ...rest,
    ...(instructions !== undefined ? { custom_instructions: instructions } : {}),
  };
}

function countFindingsByPriority(findings: ReviewReportFinding[]): FindingCountsByPriority {
  const counts: FindingCountsByPriority = {
    p0: 0,
    p1: 0,
    p2: 0,
    p3: 0,
    unspecified: 0,
  };

  for (const finding of findings) {
    if (finding.priority === 0) {
      counts.p0 += 1;
    } else if (finding.priority === 1) {
      counts.p1 += 1;
    } else if (finding.priority === 2) {
      counts.p2 += 1;
    } else if (finding.priority === 3) {
      counts.p3 += 1;
    } else {
      counts.unspecified += 1;
    }
  }

  return counts;
}

function filesWithFindings(findings: ReviewReportFinding[]): string[] {
  return [...new Set(findings.map((finding) => finding.code_location.absolute_file_path))].sort();
}

function parseReportingScope(value: string): ReportingScope {
  if (value === "global" || value === "repo") {
    return value;
  }

  throw invalidCli(`Invalid --report-scope value: ${value}`);
}

function parseReportingMode(value: string): ReportingMode {
  if (value === "full" || value === "metadata") {
    return value;
  }

  throw invalidCli(`Invalid --report-mode value: ${value}`);
}

function userStateDir(env: NodeJS.ProcessEnv, homeDir: string = homedir()): string {
  if (env.XDG_STATE_HOME?.trim()) {
    return env.XDG_STATE_HOME;
  }

  return path.join(env.HOME?.trim() ? env.HOME : homeDir, ".local", "state");
}

function safeTimestamp(date: Date): string {
  return date.toISOString().replaceAll(":", "-");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
