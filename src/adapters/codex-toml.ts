/**
 * Just enough TOML to copy whole statements out of a user's Codex config.
 *
 * Diffwarden only selects statements by key path and re-emits their raw text, so values are
 * delimited (strings, nested brackets, comments) but never interpreted. A line-based copy
 * is not enough: multi-line arrays and `[[array.tables]]` would leak unrelated settings.
 */
export type TomlStatement = {
  /** Enclosing `[table]` path; empty at the top level. */
  table: string[];
  /** True when the enclosing table is an `[[array]]` element. */
  tableIsArray: boolean;
  /** Key path relative to `table`; undefined for the table header itself. */
  key?: string[];
  /** Raw value text; undefined for the table header itself. */
  value?: string;
  raw: string;
};

export function parseTomlStatements(source: string): TomlStatement[] {
  const statements: TomlStatement[] = [];
  let table: string[] = [];
  let tableIsArray = false;
  let position = 0;

  while (position < source.length) {
    if (/\s/.test(source[position] ?? "")) {
      position += 1;
      continue;
    }
    const end = statementEnd(source, position);
    const raw = source.slice(position, end).trim();
    position = end;
    if (raw === "") {
      // A comment line: skip to its newline.
      const newline = source.indexOf("\n", position);
      position = newline === -1 ? source.length : newline;
      continue;
    }
    if (raw.startsWith("[")) {
      tableIsArray = raw.startsWith("[[");
      table = parseTomlKey(raw.slice(tableIsArray ? 2 : 1)).path;
      statements.push({ table, tableIsArray, raw });
      continue;
    }
    const key = parseTomlKey(raw);
    if (key.path.length > 0 && raw[key.end] === "=") {
      statements.push({
        table,
        tableIsArray,
        key: key.path,
        value: raw.slice(key.end + 1).trim(),
        raw,
      });
    }
  }
  return statements;
}

/** Decode a single-line TOML string value, or undefined when it is any other value. */
export function tomlStringValue(value: string | undefined): string | undefined {
  if (value === undefined || value.startsWith('"""') || value.startsWith("'''")) {
    return undefined;
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length > 1) {
    return value.slice(1, -1);
  }
  if (!value.startsWith('"')) {
    return undefined;
  }
  try {
    const decoded: unknown = JSON.parse(value);
    return typeof decoded === "string" ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/** JSON string escapes are a subset of TOML basic-string escapes. */
export function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** Index just past the statement, excluding any trailing comment. */
function statementEnd(source: string, start: number): number {
  let depth = 0;
  let position = start;
  while (position < source.length) {
    const char = source[position];
    if (char === '"' || char === "'") {
      position = stringEnd(source, position);
      continue;
    }
    if (char === "#") {
      if (depth === 0) {
        return position;
      }
      const newline = source.indexOf("\n", position);
      position = newline === -1 ? source.length : newline;
      continue;
    }
    if (char === "\n" && depth === 0) {
      return position;
    }
    if (char === "[" || char === "{") {
      depth += 1;
    } else if (char === "]" || char === "}") {
      depth -= 1;
    }
    position += 1;
  }
  return position;
}

function stringEnd(source: string, start: number): number {
  const quote = source[start] ?? "";
  const triple = quote.repeat(3);
  const multiline = source.startsWith(triple, start);
  let position = start + (multiline ? 3 : 1);
  while (position < source.length) {
    const char = source[position];
    if (char === "\\" && quote === '"') {
      position += 2;
      continue;
    }
    if (multiline) {
      if (source.startsWith(triple, position)) {
        position += 3;
        // Up to two quotes may sit directly inside the closing delimiter.
        while (source[position] === quote) {
          position += 1;
        }
        return position;
      }
    } else if (char === quote || char === "\n") {
      return char === quote ? position + 1 : position;
    }
    position += 1;
  }
  return position;
}

/** Parse a dotted key; `end` is the index of the first character after it. */
function parseTomlKey(text: string): { path: string[]; end: number } {
  const path: string[] = [];
  const segment = /\s*(?:([A-Za-z0-9_-]+)|("(?:[^"\\\n]|\\.)*"|'[^'\n]*'))\s*/y;
  let end = 0;
  while (true) {
    segment.lastIndex = end;
    const match = segment.exec(text);
    if (match === null) {
      return { path, end };
    }
    path.push(match[1] ?? tomlStringValue(match[2]) ?? "");
    end = segment.lastIndex;
    if (text[end] !== ".") {
      return { path, end };
    }
    end += 1;
  }
}
