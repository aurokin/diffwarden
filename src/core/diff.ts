export type LineRange = {
  start: number;
  end: number;
};

export type ChangedLineRanges = Record<string, LineRange[]>;

const hunkHeaderPattern = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseChangedLineRanges(diff: string): ChangedLineRanges {
  // No prototype: a file may be named "constructor".
  const ranges: ChangedLineRanges = Object.create(null);
  let currentFile: string | undefined;
  let newLine = 0;
  let activeRange: LineRange | undefined;
  // Removed lines have no line number in the new file; a finding about them points next to the gap.
  let deletionGap = false;
  // Hunk headers state how many lines follow, so content such as an added "++ x" line (rendered
  // "+++ x") is never mistaken for a file header.
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of diff.split("\n")) {
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith("+")) {
        deletionGap = false;
        extendRange(newLine);
        newLine += 1;
        newRemaining -= 1;
        continue;
      }
      if (line.startsWith("\\")) {
        continue;
      }
      finishRange();
      if (line.startsWith("-")) {
        deletionGap = true;
        oldRemaining -= 1;
        continue;
      }
      finishDeletionGap();
      if (line.startsWith(" ") || line.length === 0) {
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
        continue;
      }
      // Truncated hunk: resynchronize on the header below.
      oldRemaining = 0;
      newRemaining = 0;
    }

    finishRange();
    finishDeletionGap();
    if (line.startsWith("diff --git ")) {
      currentFile = undefined;
      continue;
    }

    if (line.startsWith("+++ ")) {
      currentFile = parseNewFilePath(line);
      continue;
    }

    const hunkMatch = hunkHeaderPattern.exec(line);
    if (hunkMatch) {
      oldRemaining = Number(hunkMatch[1] ?? 1);
      newLine = Number(hunkMatch[2]);
      newRemaining = Number(hunkMatch[3] ?? 1);
    }
  }

  finishRange();
  finishDeletionGap();
  return ranges;

  function extendRange(lineNumber: number) {
    if (activeRange === undefined) {
      activeRange = {
        start: lineNumber,
        end: lineNumber,
      };
      return;
    }

    activeRange.end = lineNumber;
  }

  function finishRange() {
    if (activeRange !== undefined) {
      pushRange(activeRange);
      activeRange = undefined;
    }
  }

  function finishDeletionGap() {
    if (deletionGap) {
      pushRange({ start: Math.max(1, newLine - 1), end: Math.max(1, newLine) });
      deletionGap = false;
    }
  }

  function pushRange(range: LineRange) {
    if (currentFile === undefined) {
      return;
    }
    const fileRanges = ranges[currentFile] ?? [];
    fileRanges.push(range);
    ranges[currentFile] = fileRanges;
  }
}

function parseNewFilePath(line: string): string | undefined {
  // Git appends a tab to names containing spaces and C-quotes names with special characters.
  const rawPath = line.slice("+++ ".length).replace(/\r?$/, "").replace(/\t$/, "");
  const filePath =
    rawPath.length > 1 && rawPath.startsWith('"') && rawPath.endsWith('"')
      ? unquoteGitPath(rawPath.slice(1, -1))
      : rawPath;
  if (filePath === "/dev/null") {
    return undefined;
  }
  return filePath.startsWith("b/") ? filePath.slice(2) : filePath;
}

/** Quote a path the way Git does in patch headers with core.quotePath=false. */
export function quoteGitPath(filePath: string): string {
  const escapes = new Map(
    Object.entries(gitPathEscapes).map(([letter, code]) => [String.fromCharCode(code), letter]),
  );
  const escaped = [...filePath]
    .map((character) => {
      const letter = escapes.get(character);
      if (letter !== undefined) {
        return `\\${letter}`;
      }
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? `\\${code.toString(8).padStart(3, "0")}` : character;
    })
    .join("");
  return escaped === filePath ? filePath : `"${escaped}"`;
}

const gitPathEscapes: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

function unquoteGitPath(quoted: string): string {
  const parts: Buffer[] = [];
  for (const [token] of quoted.matchAll(/\\[0-7]{3}|\\.|[^\\]+/gs)) {
    if (!token.startsWith("\\")) {
      parts.push(Buffer.from(token, "utf8"));
      continue;
    }
    const code = token.slice(1);
    const byte = /^[0-7]{3}$/.test(code) ? Number.parseInt(code, 8) : gitPathEscapes[code];
    parts.push(byte === undefined ? Buffer.from(token, "utf8") : Buffer.from([byte]));
  }
  return Buffer.concat(parts).toString("utf8");
}
