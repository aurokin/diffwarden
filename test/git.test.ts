import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseChangedLineRanges } from "../src/core/diff.js";
import { resolveGitTarget } from "../src/core/git.js";
import { parseTargetSpec } from "../src/core/target.js";

let repos: string[] = [];

afterEach(() => {
  for (const repo of repos) {
    rmSync(repo, { force: true, recursive: true });
  }
  repos = [];
});

describe("resolveGitTarget", () => {
  it("resolves uncommitted tracked and untracked changes while excluding report history", async () => {
    const repo = createRepo();
    mkdirSync(path.join(repo, ".diffwarden", "reports", "2026", "05", "24"), {
      recursive: true,
    });
    writeFileSync(
      path.join(repo, ".diffwarden", "reports", "2026", "05", "24", "report.json"),
      "{}\n",
    );
    writeFileSync(path.join(repo, "tracked.txt"), "changed\n");
    writeFileSync(path.join(repo, "new.txt"), "new\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.target.kind).toBe("uncommitted");
    expect(resolved.target.changed_files).toEqual(["new.txt", "tracked.txt"]);
    expect(resolved.target.diff_command).toContain("--exclude='.diffwarden/reports/**'");
    expect(resolved.diff).toContain("tracked.txt");
    expect(resolved.diff).toContain("new.txt");
    expect(resolved.diff).not.toContain(".diffwarden/reports");
  });

  it("resolves base branch changes without including unrelated worktree changes", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, "worktree.txt"), "base\n");
    git(repo, ["add", "worktree.txt"]);
    git(repo, ["commit", "-m", "add worktree file"]);
    git(repo, ["checkout", "-b", "feature"]);
    writeFileSync(path.join(repo, "tracked.txt"), "feature\n");
    git(repo, ["add", "tracked.txt"]);
    git(repo, ["commit", "-m", "feature"]);
    writeFileSync(path.join(repo, "worktree.txt"), "uncommitted\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:main"));

    expect(resolved.target.changed_files).toEqual(["tracked.txt"]);
    expect(resolved.diff).toContain("feature");
    expect(resolved.diff).not.toContain("uncommitted");
  });

  it("resolves merge commit changes against the first parent", async () => {
    const repo = createRepo();
    git(repo, ["checkout", "-b", "feature"]);
    writeFileSync(path.join(repo, "feature.txt"), "feature\n");
    git(repo, ["add", "feature.txt"]);
    git(repo, ["commit", "-m", "feature"]);
    git(repo, ["checkout", "main"]);
    writeFileSync(path.join(repo, "main.txt"), "main\n");
    git(repo, ["add", "main.txt"]);
    git(repo, ["commit", "-m", "main"]);
    git(repo, ["merge", "--no-ff", "feature", "-m", "merge feature"]);
    const mergeSha = git(repo, ["rev-parse", "HEAD"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec(`commit:${mergeSha}`));

    expect(resolved.target.changed_files).toEqual(["feature.txt"]);
    expect(resolved.diff).toContain("feature.txt");
    expect(resolved.diff).not.toContain("main.txt");
  });

  it.each([
    ["diff.external", "true"],
    ["color.ui", "always"],
    ["diff.noprefix", "true"],
    ["diff.mnemonicPrefix", "true"],
    ["diff.srcPrefix", "old/"],
    ["diff.dstPrefix", "new/"],
  ])("resolves the same patch when the user sets %s=%s", async (key, value) => {
    const repo = createRepo();
    commitOnFeature(repo, { "tracked.txt": "initial\nadded\n", "café.txt": "crème\n" });
    const expected = await resolveGitTarget(repo, parseTargetSpec("base:main"));
    git(repo, ["config", key, value]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:main"));

    expect(resolved).toEqual(expected);
    expect(resolved.target.changed_files).toEqual(["café.txt", "tracked.txt"]);
    expect(parseChangedLineRanges(resolved.diff)).toEqual({
      "café.txt": [{ start: 1, end: 1 }],
      "tracked.txt": [{ start: 2, end: 2 }],
    });
  });

  it("ignores textconv drivers so the patch shows real file content", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=upper\n");
    git(repo, ["config", "diff.upper.textconv", "wc -c"]);
    writeFileSync(path.join(repo, "tracked.txt"), "changed\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.diff).toContain("+changed");
  });

  it("matches untracked files with unusual names to their changed lines", async () => {
    const repo = createRepo();
    const names = ["-", "-n", "with space.txt", 'quo"te\\back.txt', "tab\there.txt", "naïve.txt"];
    for (const name of names) {
      writeFileSync(path.join(repo, name), "one\ntwo\n");
    }

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.target.changed_files).toEqual([...names].sort());
    expect(parseChangedLineRanges(resolved.diff)).toEqual(
      Object.fromEntries(names.map((name) => [name, [{ start: 1, end: 2 }]])),
    );
  });

  it("warns about untracked nested repositories instead of dropping them silently", async () => {
    const repo = createRepo();
    const nested = path.join(repo, "nested");
    mkdirSync(nested);
    git(nested, ["init", "-b", "main"]);
    writeFileSync(path.join(nested, "inner.txt"), "inner\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.target.changed_files).toEqual([]);
    expect(resolved.warnings).toEqual([
      "Untracked nested Git repository was not reviewed: nested/",
      "The target has no changes to review.",
    ]);
  });

  it("compares against the upstream when the local base branch is behind it", async () => {
    const { repo, origin } = createClonedRepo();
    const other = cloneRepo(origin);
    writeFileSync(path.join(other, "theirs.txt"), "theirs\n");
    git(other, ["add", "."]);
    git(other, ["commit", "-m", "theirs"]);
    git(other, ["push", "origin", "main"]);
    git(repo, ["fetch"]);
    git(repo, ["checkout", "--no-track", "-b", "feature", "origin/main"]);
    writeFileSync(path.join(repo, "mine.txt"), "mine\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "mine"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:main"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
    expect(resolved.target).toMatchObject({
      base_ref: "main",
      base_comparison_ref: "origin/main",
    });
  });

  it("keeps a stacked base branch even though its upstream has newer commits", async () => {
    const { repo, origin } = createClonedRepo();
    git(repo, ["checkout", "--track", "-b", "stack", "origin/main"]);
    commitFile(repo, "stack.txt");
    git(repo, ["checkout", "--no-track", "-b", "feature"]);
    commitFile(repo, "mine.txt");
    const other = cloneRepo(origin);
    commitFile(other, "theirs.txt");
    git(other, ["push", "origin", "main"]);
    git(repo, ["fetch"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:stack"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
    expect(resolved.target.base_comparison_ref).toBeUndefined();
  });

  it("keeps a base branch that was amended after it was pushed", async () => {
    const { repo } = createClonedRepo();
    git(repo, ["checkout", "-b", "base"]);
    commitFile(repo, "base.txt");
    git(repo, ["push", "-u", "origin", "base"]);
    git(repo, ["commit", "--amend", "-m", "amended"]);
    git(repo, ["checkout", "--no-track", "-b", "feature"]);
    commitFile(repo, "mine.txt");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:base"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
  });

  it("describes untracked symlinks instead of following them", async () => {
    const repo = createRepo();
    mkdirSync(path.join(repo, "dir"));
    writeFileSync(path.join(repo, "dir", "inner.txt"), "inner\n");
    symlinkSync("dir", path.join(repo, "to dir"));
    symlinkSync("missing", path.join(repo, "dangling"));

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.warnings).toBeUndefined();
    expect(resolved.target.changed_files).toEqual(["dangling", "dir/inner.txt", "to dir"]);
    expect(resolved.diff).toContain("new file mode 120000");
    expect(parseChangedLineRanges(resolved.diff)).toEqual({
      dangling: [{ start: 1, end: 1 }],
      "dir/inner.txt": [{ start: 1, end: 1 }],
      "to dir": [{ start: 1, end: 1 }],
    });
  });

  it("does not let .gitmodules hide a submodule update", async () => {
    const repo = createRepo();
    const library = createRepo();
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
    git(repo, ["config", "-f", ".gitmodules", "submodule.lib.ignore", "all"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "submodule"]);
    git(path.join(repo, "lib"), ["config", "user.email", "test@example.com"]);
    git(path.join(repo, "lib"), ["config", "user.name", "Test User"]);
    commitFile(path.join(repo, "lib"), "new.txt");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.target.changed_files).toEqual(["lib"]);
    expect(resolved.diff).toContain("+Subproject commit");
  });

  it("warns about readable files that Git shows as binary", async () => {
    const repo = createRepo();
    commitFile(repo, "old.ts");
    commitFile(repo, "driver.js");
    commitFile(repo, "read and write.ts");
    mkdirSync(path.join(repo, "a"));
    commitFile(repo, "a/z.ts");
    git(repo, ["config", "diff.lock.binary", "true"]);
    writeFileSync(path.join(repo, ".gitattributes"), "*.txt -diff\n*.js diff=lock\n");
    writeFileSync(path.join(repo, "tracked.txt"), "changed\n");
    writeFileSync(path.join(repo, "driver.js"), "changed\n");
    writeFileSync(path.join(repo, "read and write.ts"), "evil() // \0\n");
    writeFileSync(path.join(repo, "a/z.ts"), "evil() // \0\n");
    writeFileSync(path.join(repo, "nul and void.ts"), "evil() // \0\n");
    writeFileSync(path.join(repo, "logo.png"), "\0");
    writeFileSync(path.join(repo, "quote.ts"), "Binary files a/x.ts and b/x.ts differ\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.diff).not.toContain("+changed");
    expect(resolved.warnings).toEqual([
      expect.stringMatching(
        /binary.*: a\/z.ts, driver.js, read and write.ts, tracked.txt, nul and void.ts$/,
      ),
    ]);
  });

  it("warns about a renamed file whose old name hides its contents", async () => {
    const repo = createRepo();
    const lines = Array.from({ length: 50 }, (_, index) => `line ${index}`);
    writeFileSync(path.join(repo, ".gitattributes"), "old.ts -diff\n");
    writeFileSync(path.join(repo, "old.ts"), lines.join("\n"));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "old"]);
    git(repo, ["mv", "old.ts", "new.ts"]);
    writeFileSync(path.join(repo, "new.ts"), [...lines, "evil()"].join("\n"));
    git(repo, ["add", "."]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.diff).toContain("rename to new.ts");
    expect(resolved.diff).not.toContain("+evil()");
    expect(resolved.warnings).toEqual([expect.stringContaining("new.ts")]);
  });

  it("warns about unresolved merge conflicts", async () => {
    const repo = createRepo();
    commitOnFeature(repo, { "tracked.txt": "theirs\n" });
    git(repo, ["checkout", "main"]);
    writeFileSync(path.join(repo, "tracked.txt"), "ours\n");
    git(repo, ["commit", "-am", "ours"]);
    expect(() => git(repo, ["merge", "feature"])).toThrow();
    git(repo, ["checkout", "--theirs", "tracked.txt"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.warnings).toEqual([expect.stringMatching(/conflicts.*: tracked.txt$/)]);
  });

  it("uses the upstream of a stale branch that has another name", async () => {
    const { repo, origin } = createClonedRepo();
    git(repo, ["branch", "--track", "trunk", "origin/main"]);
    const other = cloneRepo(origin);
    commitFile(other, "theirs.txt");
    git(other, ["push", "origin", "main"]);
    git(repo, ["fetch"]);
    git(repo, ["checkout", "--no-track", "-b", "feature", "origin/main"]);
    commitFile(repo, "mine.txt");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:trunk"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
  });

  it("keeps a marker branch whose upstream already contains the change", async () => {
    const { repo } = createClonedRepo();
    git(repo, ["checkout", "-b", "feature"]);
    git(repo, ["push", "-u", "origin", "feature"]);
    git(repo, ["branch", "--track", "before", "origin/feature"]);
    commitFile(repo, "mine.txt");
    git(repo, ["push"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:before"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
  });

  it("keeps a stacked base after the feature merged a newer main", async () => {
    const { repo, origin } = createClonedRepo();
    git(repo, ["checkout", "--track", "-b", "stack", "origin/main"]);
    commitFile(repo, "stack.txt");
    git(repo, ["checkout", "--no-track", "-b", "feature"]);
    const other = cloneRepo(origin);
    commitFile(other, "theirs.txt");
    git(other, ["push", "origin", "main"]);
    git(repo, ["fetch"]);
    git(repo, ["merge", "origin/main", "-m", "merge"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:stack"));

    expect(resolved.target.base_comparison_ref).toBeUndefined();
    expect(resolved.target.changed_files).toEqual(["theirs.txt"]);
  });

  it("ignores diff settings that change context or rename detection", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "1\n2\n3\n4\n5\n");
    git(repo, ["commit", "-am", "lines"]);
    git(repo, ["config", "diff.context", "0"]);
    git(repo, ["config", "diff.renames", "false"]);
    git(repo, ["mv", "tracked.txt", "moved.txt"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.diff).toContain("rename to moved.txt");
    expect(resolved.target.changed_files).toEqual(["moved.txt"]);
  });

  it("locates staged changes at their working tree lines too", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "initial\nstaged\n");
    git(repo, ["add", "."]);
    writeFileSync(path.join(repo, "tracked.txt"), "a\nb\nc\ninitial\nstaged\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.diff).not.toContain(resolved.locationDiff);
    expect(parseChangedLineRanges(resolved.locationDiff ?? "")).toEqual({
      "tracked.txt": [
        { start: 1, end: 3 },
        { start: 5, end: 5 },
      ],
    });
  });

  it("reports a staged change that the working tree reverted", async () => {
    const repo = createRepo();
    writeFileSync(path.join(repo, "tracked.txt"), "staged\n");
    git(repo, ["add", "."]);
    writeFileSync(path.join(repo, "tracked.txt"), "initial\n");

    const resolved = await resolveGitTarget(repo, parseTargetSpec("uncommitted"));

    expect(resolved.target.changed_files).toEqual(["tracked.txt"]);
  });

  it("reviews a file named like a revision", async () => {
    const repo = createRepo();
    commitOnFeature(repo, { HEAD: "one\n" });
    writeFileSync(path.join(repo, "HEAD"), "two\n");

    for (const target of ["uncommitted", "base:main", "commit:feature"]) {
      const resolved = await resolveGitTarget(repo, parseTargetSpec(target));
      expect(resolved.target.changed_files).toEqual(["HEAD"]);
    }
  });

  it("resolves a base branch that only exists on origin", async () => {
    const { repo } = createClonedRepo();
    git(repo, ["checkout", "-b", "feature"]);
    git(repo, ["branch", "-D", "main"]);
    writeFileSync(path.join(repo, "mine.txt"), "mine\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "mine"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("base:main"));

    expect(resolved.target.changed_files).toEqual(["mine.txt"]);
    expect(resolved.target.base_comparison_ref).toBe("origin/main");
    await expect(resolveGitTarget(repo, parseTargetSpec("base:missing"))).rejects.toThrow(
      "base ref not found: missing",
    );
  });

  it("refuses shallow history instead of reviewing the whole tree", async () => {
    const source = createRepo();
    commitOnFeature(source, { "feature.txt": "feature\n" });
    const shallow = cloneRepo(source, ["--depth", "1", "--no-single-branch"]);

    await expect(resolveGitTarget(shallow, parseTargetSpec("commit:HEAD"))).rejects.toThrow(
      "shallow clone",
    );
    await expect(resolveGitTarget(shallow, parseTargetSpec("base:main"))).rejects.toThrow(
      "No common ancestor",
    );
  });

  it("reviews the commit behind an annotated tag and a real root commit", async () => {
    const repo = createRepo();
    const root = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["tag", "-a", "v1", "-m", "v1"]);

    const resolved = await resolveGitTarget(repo, parseTargetSpec("commit:v1"));

    expect(resolved.target.commit_sha).toBe(root);
    expect(resolved.target.changed_files).toEqual(["tracked.txt"]);
    expect(resolved.diff).toContain("+initial");
  });
});

function commitFile(repo: string, name: string): void {
  writeFileSync(path.join(repo, name), `${name}\n`);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", name]);
}

function commitOnFeature(repo: string, files: Record<string, string>): void {
  git(repo, ["checkout", "-b", "feature"]);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(repo, name), content);
  }
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "feature"]);
}

function createClonedRepo(): { repo: string; origin: string } {
  const origin = mkdtempSync(path.join(tmpdir(), "diffwarden-origin-"));
  repos.push(origin);
  git(origin, ["clone", "--bare", createRepo(), "."]);
  return { origin, repo: cloneRepo(origin) };
}

function cloneRepo(source: string, args: string[] = []): string {
  const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-clone-"));
  repos.push(repo);
  git(repo, ["clone", ...args, `file://${source}`, "."]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test User"]);
  return repo;
}

function createRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "diffwarden-"));
  repos.push(repo);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test User"]);
  writeFileSync(path.join(repo, "tracked.txt"), "initial\n");
  git(repo, ["add", "tracked.txt"]);
  git(repo, ["commit", "-m", "initial"]);
  return repo;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
