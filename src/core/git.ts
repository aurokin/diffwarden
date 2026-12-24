import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { invalidCli } from "./errors.js";
import type { ReviewTargetResolved } from "./schema.js";
import type { ReviewTargetSpec } from "./target.js";

const execFileAsync = promisify(execFile);
const repoLocalReportExclude = ".diffwarden/reports/**";
const repoLocalReportExcludeForShell = "'.diffwarden/reports/**'";
const untrackedDiffConcurrency = 16;
const gitMaxOutputBytes = 50 * 1024 * 1024;

/**
 * Patch output must not depend on the user's Git configuration: an external diff driver replaces
 * the patch entirely (difftastic prints prose, others print nothing), color codes and custom
 * prefixes defeat changed-line parsing, and quoted paths never match a reviewer's file paths.
 */
const gitConfigArgs = ["-c", "core.quotePath=false"] as const;
const patchFormatArgs = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

export type ResolvedDiff = {
  target: ReviewTargetResolved;
  diff: string;
  /** Conditions that narrow what was reviewed; surfaced as artifact warnings. */
  warnings?: string[];
};

export type GitRunner = (
  cwd: string,
  args: string[],
  allowedExitCodes?: number[],
) => Promise<string>;

export type ResolveGitTargetOptions = {
  runGit?: GitRunner;
};

export async function resolveGitTarget(
  cwd: string,
  spec: ReviewTargetSpec,
  options: ResolveGitTargetOptions = {},
): Promise<ResolvedDiff> {
  const git = options.runGit ?? runGit;
  const repoRoot = await getRepoRoot(cwd, git);
  const headSha = await git(repoRoot, ["rev-parse", "HEAD"]);

  if (spec.kind === "uncommitted") {
    return resolveUncommittedTarget(repoRoot, headSha, git);
  }

  if (spec.kind === "base") {
    return resolveBaseTarget(repoRoot, spec.branch, headSha, git);
  }

  if (spec.kind === "custom") {
    return resolveCustomTarget(repoRoot, headSha, spec.instructions);
  }

  return resolveCommitTarget(repoRoot, spec.sha, git);
}

export async function tryGetRepoRoot(
  cwd: string,
  options: ResolveGitTargetOptions = {},
): Promise<string | undefined> {
  const git = options.runGit ?? runGit;
  try {
    return await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    return undefined;
  }
}

async function resolveUncommittedTarget(
  repoRoot: string,
  headSha: string,
  git: GitRunner,
): Promise<ResolvedDiff> {
  const [stagedDiff, unstagedDiff, untrackedText, changedFiles] = await Promise.all([
    gitPatch(repoRoot, ["diff", "--staged"], git),
    gitPatch(repoRoot, ["diff"], git),
    git(repoRoot, [
      ...gitConfigArgs,
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
      `--exclude=${repoLocalReportExclude}`,
    ]),
    gitChangedFiles(repoRoot, ["diff"], ["HEAD"], git),
  ]);
  const untracked = nulSeparated(untrackedText);
  // Git lists an untracked nested repository as one "dir/" entry and cannot diff it.
  const nestedRepos = untracked.filter((file) => file.endsWith("/"));
  const untrackedFiles = untracked.filter((file) => !file.endsWith("/"));
  const untrackedDiffs = await mapWithConcurrency(
    untrackedFiles,
    untrackedDiffConcurrency,
    (file) => diffUntrackedFile(repoRoot, file, git),
  );
  const diff = [stagedDiff, unstagedDiff, ...untrackedDiffs].filter(Boolean).join("\n");

  return resolvedDiff(
    diff,
    {
      kind: "uncommitted",
      repo_root: repoRoot,
      head_sha: headSha,
      diff_command: `git diff --staged && git diff && git ls-files --others --exclude-standard --exclude=${repoLocalReportExcludeForShell}`,
      changed_files: uniqueSorted([...changedFiles, ...untrackedFiles]),
    },
    nestedRepos.map((dir) => `Untracked nested Git repository was not reviewed: ${dir}`),
  );
}

async function resolveBaseTarget(
  repoRoot: string,
  branch: string,
  headSha: string,
  git: GitRunner,
): Promise<ResolvedDiff> {
  const comparisonRef = await resolveBaseComparisonRef(repoRoot, branch, git);
  const mergeBase = await gitMergeBase(repoRoot, comparisonRef, git);
  const [diff, changedFiles] = await Promise.all([
    gitPatch(repoRoot, ["diff", mergeBase, "HEAD"], git),
    gitChangedFiles(repoRoot, ["diff"], [mergeBase, "HEAD"], git),
  ]);

  return resolvedDiff(diff, {
    kind: "base",
    repo_root: repoRoot,
    base_ref: branch,
    ...(comparisonRef !== branch ? { base_comparison_ref: comparisonRef } : {}),
    base_sha: mergeBase,
    head_sha: headSha,
    diff_command: `git diff ${mergeBase} HEAD`,
    changed_files: changedFiles,
  });
}

/**
 * Compare against what would actually merge. A local base branch that lags its upstream makes
 * other people's merged commits look like part of the change, so prefer the upstream when it has
 * commits the local branch lacks (the rule Codex uses). A branch that only exists on origin, as in
 * most CI checkouts, resolves to its remote-tracking ref.
 */
async function resolveBaseComparisonRef(
  repoRoot: string,
  branch: string,
  git: GitRunner,
): Promise<string> {
  if (!(await refExists(repoRoot, branch, git))) {
    const remoteRef = `origin/${branch}`;
    if (await refExists(repoRoot, remoteRef, git)) {
      return remoteRef;
    }
    throw invalidCli(`Invalid target: base ref not found: ${branch}`);
  }

  const upstream = await tryGit(git, repoRoot, [
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    `${branch}@{upstream}`,
  ]);
  if (upstream === undefined || upstream === "") {
    return branch;
  }
  const missingCommits = await tryGit(git, repoRoot, [
    "rev-list",
    "--count",
    `${branch}..${upstream}`,
  ]);
  return missingCommits !== undefined && Number(missingCommits) > 0 ? upstream : branch;
}

async function refExists(repoRoot: string, ref: string, git: GitRunner): Promise<boolean> {
  const sha = await tryGit(git, repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return sha !== undefined && sha !== "";
}

async function gitMergeBase(repoRoot: string, ref: string, git: GitRunner): Promise<string> {
  // merge-base exits 1 with no output when the histories share no reachable commit.
  const mergeBase = await git(repoRoot, ["merge-base", "HEAD", ref], [0, 1]);
  if (mergeBase === "") {
    throw invalidCli(
      `No common ancestor between HEAD and ${ref}. If this is a shallow clone, fetch more history first (git fetch --unshallow).`,
    );
  }
  return mergeBase;
}

async function resolveCommitTarget(
  repoRoot: string,
  sha: string,
  git: GitRunner,
): Promise<ResolvedDiff> {
  const commitSha = await git(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`]);
  const [firstParent] = await commitParents(repoRoot, commitSha, git);
  if (firstParent === undefined) {
    await assertRootCommit(repoRoot, commitSha, git);
  }
  const [command, revisions] =
    firstParent === undefined
      ? [["diff-tree", "--root", "--no-commit-id", "-r"], [commitSha]]
      : [["diff"], [firstParent, commitSha]];
  const [diff, changedFiles] = await Promise.all([
    gitPatch(repoRoot, [...command, ...revisions], git),
    gitChangedFiles(repoRoot, command, revisions, git),
  ]);

  return resolvedDiff(diff, {
    kind: "commit",
    repo_root: repoRoot,
    commit_sha: commitSha,
    diff_command:
      firstParent === undefined
        ? `git diff-tree --root --patch --no-commit-id ${commitSha}`
        : `git diff ${firstParent} ${commitSha}`,
    changed_files: changedFiles,
  });
}

/** A shallow clone hides the boundary commit's parents, which would review the whole tree. */
async function assertRootCommit(repoRoot: string, commitSha: string, git: GitRunner) {
  const raw = await git(repoRoot, ["cat-file", "commit", commitSha]);
  const headers = raw.split("\n\n", 1)[0] ?? "";
  if (headers.split("\n").some((line) => line.startsWith("parent "))) {
    throw invalidCli(
      `Cannot review commit ${commitSha}: its parent is missing from this shallow clone. Fetch more history first (git fetch --deepen=1).`,
    );
  }
}

function resolvedDiff(
  diff: string,
  target: ReviewTargetResolved,
  warnings: string[] = [],
): ResolvedDiff {
  // Never let a reviewer approve a patch it was not given.
  if (diff.trim() === "" && target.changed_files.length > 0) {
    throw invalidCli(
      `Git produced an empty patch for ${target.changed_files.length} changed file(s): ${target.diff_command}`,
    );
  }
  const allWarnings =
    diff.trim() === "" ? [...warnings, "The target has no changes to review."] : warnings;
  return { diff, target, ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}) };
}

function resolveCustomTarget(
  repoRoot: string,
  headSha: string,
  instructions: string,
): ResolvedDiff {
  return {
    diff: "",
    target: {
      kind: "custom",
      repo_root: repoRoot,
      head_sha: headSha,
      instructions,
      diff_command: "custom instructions",
      changed_files: [],
    },
  };
}

async function commitParents(
  repoRoot: string,
  commitSha: string,
  git: GitRunner,
): Promise<string[]> {
  const parentLine = await git(repoRoot, ["rev-list", "--parents", "-n", "1", commitSha]);
  const [_commit, ...parents] = parentLine.split(/\s+/).filter(Boolean);
  return parents;
}

async function getRepoRoot(cwd: string, git: GitRunner): Promise<string> {
  try {
    return await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw invalidCli(`Not a git repository: ${cwd}`);
  }
}

async function diffUntrackedFile(repoRoot: string, file: string, git: GitRunner): Promise<string> {
  // The path stays repository-relative so patch headers and changed-line ranges match the target.
  // A bare "-" means standard input to --no-index, and "./-" would end up in the headers.
  const operand = file === "-" ? "./-" : file;
  const patch = await gitPatch(
    repoRoot,
    ["diff", "--no-index", "--", "/dev/null", operand],
    git,
    [0, 1],
  );
  return file === "-"
    ? patch
        .replace("diff --git a/./- b/./-", "diff --git a/- b/-")
        .replace("+++ b/./-", "+++ b/-")
        .replace("and b/./- differ", "and b/- differ")
    : patch;
}

async function gitPatch(
  repoRoot: string,
  command: readonly string[],
  git: GitRunner,
  allowedExitCodes?: number[],
): Promise<string> {
  const [subcommand = "diff", ...rest] = command;
  const args = [
    ...gitConfigArgs,
    subcommand,
    ...(subcommand === "diff-tree" ? ["--patch"] : []),
    ...patchFormatArgs,
    ...rest,
  ];
  return allowedExitCodes === undefined
    ? git(repoRoot, args)
    : git(repoRoot, args, allowedExitCodes);
}

async function gitChangedFiles(
  repoRoot: string,
  command: readonly string[],
  revisions: readonly string[],
  git: GitRunner,
): Promise<string[]> {
  return nulSeparated(await git(repoRoot, [...command, "--name-only", "-z", ...revisions]));
}

async function tryGit(git: GitRunner, cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function runGit(cwd: string, args: string[], allowedExitCodes = [0]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: gitMaxOutputBytes,
    });
    return stdout.trimEnd();
  } catch (error) {
    if (isExecError(error) && allowedExitCodes.includes(error.code)) {
      return error.stdout.trimEnd();
    }

    if (isExecError(error)) {
      throw invalidCli(error.stderr.trim() || `git ${args.join(" ")} failed`);
    }

    if (isMaxBufferError(error)) {
      throw invalidCli(
        `git ${args.join(" ")} produced more than ${gitMaxOutputBytes / 1024 / 1024} MB; review a smaller target`,
      );
    }

    throw error;
  }
}

function isMaxBufferError(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
  );
}

function nulSeparated(text: string): string[] {
  return text.split("\0").filter((entry) => entry.length > 0);
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function isExecError(error: unknown): error is { code: number; stdout: string; stderr: string } {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "stdout" in error &&
    "stderr" in error &&
    typeof error.code === "number" &&
    typeof error.stdout === "string" &&
    typeof error.stderr === "string"
  );
}
