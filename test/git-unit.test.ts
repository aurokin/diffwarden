import { describe, expect, it } from "vitest";
import { type GitRunner, resolveGitTarget } from "../src/core/git.js";
import { parseTargetSpec } from "../src/core/target.js";

const patch =
  "-c core.quotePath=false diff --no-ext-diff --no-textconv --no-color --submodule=short --src-prefix=a/ --dst-prefix=b/ --unified=3 --find-renames --ignore-submodules=untracked";
const names = "diff --name-only -z --find-renames --ignore-submodules=untracked";
const attributes = "check-attr -z diff --";

describe("resolveGitTarget with a fake git runner", () => {
  it("resolves uncommitted tracked and untracked changes without launching git", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo/subdir\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      [`/repo\0${patch} --staged --`]: "",
      [`/repo\0${patch} --`]: "tracked diff",
      "/repo\0-c core.quotePath=false ls-files -z --others --exclude-standard --exclude=.diffwarden/reports/**":
        "new.txt\0",
      [`/repo\0${names} --staged --`]: "",
      [`/repo\0${names} --`]: "tracked.txt\0",
      [`/repo\0${attributes} new.txt tracked.txt`]: "",
      [`/repo\0${patch} --no-index -- /dev/null new.txt`]: "untracked diff",
    });

    const resolved = await resolveGitTarget("/repo/subdir", parseTargetSpec("uncommitted"), {
      runGit: git,
    });

    expect(resolved.target).toMatchObject({
      kind: "uncommitted",
      repo_root: "/repo",
      head_sha: "head-sha",
      changed_files: ["new.txt", "tracked.txt"],
    });
    expect(resolved.diff).toBe("tracked diff\nuntracked diff");
    expect(calls).toContainEqual({
      cwd: "/repo",
      args: [...patch.split(" "), "--no-index", "--", "/dev/null", "new.txt"],
      allowedExitCodes: [0, 1],
    });
    expect(resolved.target.diff_command).toContain("--exclude='.diffwarden/reports/**'");
  });

  it("resolves base branch changes from the merge base", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      "/repo\0rev-parse --verify --quiet main^{commit}": "main-sha",
      "/repo\0merge-base HEAD main": "merge-base-sha",
      [`/repo\0${patch} merge-base-sha HEAD --`]: "feature diff",
      [`/repo\0${names} merge-base-sha HEAD --`]: "tracked.txt\0",
      [`/repo\0${attributes} tracked.txt`]: "",
    });

    const resolved = await resolveGitTarget("/repo", parseTargetSpec("base:main"), {
      runGit: git,
    });

    expect(resolved.target).toMatchObject({
      kind: "base",
      repo_root: "/repo",
      base_ref: "main",
      base_sha: "merge-base-sha",
      head_sha: "head-sha",
      diff_command: "git diff merge-base-sha HEAD",
      changed_files: ["tracked.txt"],
    });
    expect(resolved.diff).toBe("feature diff");
    expect(calls).toContainEqual({
      cwd: "/repo",
      args: ["merge-base", "HEAD", "main"],
      allowedExitCodes: [0, 1],
    });
  });

  it("resolves commit diffs through the first parent", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      "/repo\0rev-parse --verify feature-sha^{commit}": "commit-sha",
      "/repo\0rev-list --parents -n 1 commit-sha": "commit-sha parent-sha",
      [`/repo\0${patch} parent-sha commit-sha --`]: "commit diff",
      [`/repo\0${names} parent-sha commit-sha --`]: "tracked.txt\0",
      [`/repo\0${attributes} tracked.txt`]: "",
    });

    const resolved = await resolveGitTarget("/repo", parseTargetSpec("commit:feature-sha"), {
      runGit: git,
    });

    expect(resolved.target).toMatchObject({
      kind: "commit",
      repo_root: "/repo",
      commit_sha: "commit-sha",
      diff_command: "git diff parent-sha commit-sha",
      changed_files: ["tracked.txt"],
    });
    expect(resolved.diff).toBe("commit diff");
  });

  it("resolves nested changed files for commit targets", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      "/repo\0rev-parse --verify feature-sha^{commit}": "commit-sha",
      "/repo\0rev-list --parents -n 1 commit-sha": "commit-sha parent-sha",
      [`/repo\0${patch} parent-sha commit-sha --`]: "nested diff",
      [`/repo\0${names} parent-sha commit-sha --`]: "src/nested/file.txt\0",
      [`/repo\0${attributes} src/nested/file.txt`]: "",
    });

    const resolved = await resolveGitTarget("/repo", parseTargetSpec("commit:feature-sha"), {
      runGit: git,
    });

    expect(resolved.target.changed_files).toEqual(["src/nested/file.txt"]);
    expect(resolved.diff).toBe("nested diff");
  });

  it("resolves merge commit changes against the first parent", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      "/repo\0rev-parse --verify merge-sha^{commit}": "merge-commit-sha",
      "/repo\0rev-list --parents -n 1 merge-commit-sha":
        "merge-commit-sha first-parent second-parent",
      [`/repo\0${patch} first-parent merge-commit-sha --`]: "feature diff",
      [`/repo\0${names} first-parent merge-commit-sha --`]: "feature.txt\0",
      [`/repo\0${attributes} feature.txt`]: "",
    });

    const resolved = await resolveGitTarget("/repo", parseTargetSpec("commit:merge-sha"), {
      runGit: git,
    });

    expect(resolved.target).toMatchObject({
      kind: "commit",
      commit_sha: "merge-commit-sha",
      diff_command: "git diff first-parent merge-commit-sha",
      changed_files: ["feature.txt"],
    });
    expect(resolved.diff).toBe("feature diff");
    expect(calls).not.toContainEqual({
      cwd: "/repo",
      args: ["diff", "second-parent", "merge-commit-sha"],
    });
  });

  it("resolves root commit changes with diff-tree", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
      "/repo\0rev-parse --verify root-sha^{commit}": "root-commit-sha",
      "/repo\0rev-list --parents -n 1 root-commit-sha": "root-commit-sha",
      "/repo\0cat-file commit root-commit-sha": "tree abc\n\nparent of nothing",
      "/repo\0-c core.quotePath=false diff-tree --patch --no-ext-diff --no-textconv --no-color --submodule=short --src-prefix=a/ --dst-prefix=b/ --unified=3 --find-renames --ignore-submodules=untracked --root --no-commit-id -r root-commit-sha --":
        "root diff",
      "/repo\0diff-tree --root --no-commit-id -r --name-only -z --find-renames --ignore-submodules=untracked root-commit-sha --":
        "tracked.txt\0",
      [`/repo\0${attributes} tracked.txt`]: "",
    });

    const resolved = await resolveGitTarget("/repo", parseTargetSpec("commit:root-sha"), {
      runGit: git,
    });

    expect(resolved.target).toMatchObject({
      kind: "commit",
      commit_sha: "root-commit-sha",
      diff_command: "git diff-tree --root --patch --no-commit-id root-commit-sha",
      changed_files: ["tracked.txt"],
    });
    expect(resolved.diff).toBe("root diff");
  });

  it("resolves custom instructions without collecting a diff", async () => {
    const calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }> = [];
    const git = fakeGit(calls, {
      "/repo/subdir\0rev-parse --show-toplevel": "/repo",
      "/repo\0rev-parse HEAD": "head-sha",
    });

    const resolved = await resolveGitTarget(
      "/repo/subdir",
      parseTargetSpec("custom:Review auth paths"),
      {
        runGit: git,
      },
    );

    expect(resolved.diff).toBe("");
    expect(resolved.target).toMatchObject({
      kind: "custom",
      repo_root: "/repo",
      head_sha: "head-sha",
      instructions: "Review auth paths",
      diff_command: "custom instructions",
      changed_files: [],
    });
    expect(calls).toEqual([
      { cwd: "/repo/subdir", args: ["rev-parse", "--show-toplevel"] },
      { cwd: "/repo", args: ["rev-parse", "HEAD"] },
    ]);
  });
});

function fakeGit(
  calls: Array<{ cwd: string; args: string[]; allowedExitCodes?: number[] }>,
  responses: Record<string, string>,
): GitRunner {
  return async (cwd, args, allowedExitCodes) => {
    calls.push({ cwd, args, ...(allowedExitCodes !== undefined ? { allowedExitCodes } : {}) });
    const key = `${cwd}\0${args.join(" ")}`;
    const response = responses[key];
    if (response === undefined) {
      throw new Error(`Unexpected git call: ${key}`);
    }
    return response;
  };
}
