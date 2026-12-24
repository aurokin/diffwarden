import { examplePath } from "./prompt.js";
import {
  type ParseMode,
  type ReviewArtifactResult,
  type ReviewValidation,
  createFallbackReviewResult,
  reviewResultSchema,
} from "./schema.js";

export type ParseReviewOutputInput =
  | {
      structured: unknown;
      text?: never;
    }
  | {
      structured?: never;
      text: string;
    };

export type ParseReviewOutputResult = {
  result: ReviewArtifactResult;
  rawText?: string;
  validation: ReviewValidation;
};

export function parseReviewOutput(input: ParseReviewOutputInput): ParseReviewOutputResult {
  if ("structured" in input) {
    const parsed = reviewResultSchema.safeParse(input.structured);
    if (parsed.success) {
      return buildParsedResult(parsed.data, "tool-output");
    }

    const text = stringifyFallback(input.structured);
    return buildFallbackResult(text);
  }

  const strict = parseJsonObject(input.text);
  if (strict !== undefined) {
    const parsed = reviewResultSchema.safeParse(strict);
    if (parsed.success) {
      return buildParsedResult(parsed.data, "strict-json", input.text);
    }
  }

  const reviews = extractJsonObjectCandidates(input.text).flatMap((candidate) => {
    const parsed = reviewResultSchema.safeParse(parseJsonObject(candidate));
    return parsed.success ? [parsed.data] : [];
  });
  // The last review is the final answer, unless it is empty and an earlier one is not: that is
  // what quoting a review-shaped fixture from the repository looks like, and it must not erase
  // the findings. The prompt's own example, echoed back, does not count as findings.
  const review =
    reviews
      .filter(({ findings }) =>
        findings.some((finding) => finding.code_location.absolute_file_path !== examplePath),
      )
      .at(-1) ?? reviews.at(-1);
  if (review !== undefined) {
    return buildParsedResult(review, "extracted-json", input.text);
  }

  return buildFallbackResult(input.text);
}

function buildParsedResult(
  result: ReviewArtifactResult,
  parseMode: ParseMode,
  rawText?: string,
): ParseReviewOutputResult {
  const parsed: ParseReviewOutputResult = {
    result,
    validation: {
      parse_mode: parseMode,
      valid_schema: true,
      findings_overlap_diff: false,
      valid_locations: false,
      invalid_locations: [],
    },
  };

  if (rawText !== undefined) {
    parsed.rawText = rawText;
  }

  return parsed;
}

function buildFallbackResult(text: string): ParseReviewOutputResult {
  return {
    result: createFallbackReviewResult(text),
    rawText: text,
    validation: {
      parse_mode: "fallback-text",
      valid_schema: false,
      findings_overlap_diff: false,
      valid_locations: false,
      invalid_locations: [],
    },
  };
}

function parseJsonObject(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stringifyFallback(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Bounds the rescans that text full of unclosed braces would otherwise cause. */
const maxAbandonedCandidates = 200;

export function extractJsonObjectCandidates(text: string): string[] {
  const candidates: string[] = [];
  let abandoned = 0;
  let start = text.indexOf("{");

  while (start !== -1 && abandoned < maxAbandonedCandidates) {
    // Prose such as "the new `if (x) {` branch" never opens a JSON object.
    if (!/^\{\s*["}]/.test(text.slice(start, start + 200))) {
      start = text.indexOf("{", start + 1);
      continue;
    }
    const end = jsonObjectEnd(text, start);
    const candidate = end === undefined ? undefined : text.slice(start, end);
    if (end !== undefined && candidate !== undefined && parseJsonObject(candidate) !== undefined) {
      candidates.push(candidate);
      start = text.indexOf("{", end);
      continue;
    }
    abandoned += 1;
    start = text.indexOf("{", start + 1);
  }

  return candidates;
}

/** Index after the brace that closes the object at `start`, or undefined when none does. */
function jsonObjectEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
    } else if (character === '"') {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return undefined;
}
