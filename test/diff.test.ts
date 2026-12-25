import { describe, expect, it } from "vitest";
import { parseChangedLineRanges } from "../src/core/diff.js";

describe("parseChangedLineRanges", () => {
  it("parses added file ranges", () => {
    const ranges = parseChangedLineRanges(`diff --git a/new.ts b/new.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+one
+two
`);

    expect(ranges).toEqual({
      "new.ts": [{ start: 1, end: 2 }],
    });
  });

  it("parses modified file ranges across multiple hunks", () => {
    const ranges = parseChangedLineRanges(`diff --git a/src/client.ts b/src/client.ts
index 1111111..2222222 100644
--- a/src/client.ts
+++ b/src/client.ts
@@ -1,4 +1,4 @@
 context
-old
+new
 context
@@ -10,3 +10,4 @@
 context
+added
 context
`);

    expect(ranges).toEqual({
      "src/client.ts": [
        { start: 2, end: 2 },
        { start: 11, end: 11 },
      ],
    });
  });

  it("uses the new path for renamed files", () => {
    const ranges = parseChangedLineRanges(`diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-old
+new
`);

    expect(ranges).toEqual({
      "new.ts": [{ start: 1, end: 1 }],
    });
  });

  it("does not read changed content as file headers", () => {
    const ranges = parseChangedLineRanges(`diff --git a/a.md b/a.md
--- a/a.md
+++ b/a.md
@@ -1,2 +1,3 @@
 context
--- old marker
+++ b/other.md
+@@ -1 +1 @@
@@ -9 +10 @@
-old
+new
\\ No newline at end of file
`);

    expect(ranges).toEqual({
      "a.md": [
        { start: 2, end: 3 },
        { start: 10, end: 10 },
      ],
    });
  });

  it("lets a finding about deleted lines point at the lines around the gap", () => {
    const ranges = parseChangedLineRanges(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -4,5 +4,3 @@
 before
-removed
-removed
 after
 end
@@ -20,3 +18,3 @@
 before
-old
+new
 after
@@ -40,2 +38 @@
 before
-last
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,2 +1 @@
-first
 second
`);

    expect(ranges).toEqual({
      "a.ts": [
        { start: 4, end: 5 },
        { start: 19, end: 19 },
        { start: 38, end: 39 },
      ],
      "b.ts": [{ start: 1, end: 1 }],
    });
  });

  it("keeps a file named like an object member", () => {
    const ranges = parseChangedLineRanges(`--- /dev/null
+++ b/constructor
@@ -0,0 +1 @@
+one
`);

    expect(ranges.constructor).toEqual([{ start: 1, end: 1 }]);
    expect(ranges.toString).toBeUndefined();
  });

  it("decodes quoted paths", () => {
    const ranges = parseChangedLineRanges(
      ["--- /dev/null", '+++ "b/caf\\303\\251 \\"x\\"\\\\\\t.txt"', "@@ -0,0 +1 @@", "+one"].join(
        "\n",
      ),
    );

    expect(ranges).toEqual({ 'café "x"\\\t.txt': [{ start: 1, end: 1 }] });
  });
});
