import { examplePath } from "./prompt.js";
import {
  type ParseMode,
  type ReviewArtifactResult,
  type ReviewResult,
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

  const reviews = extractJsonObjects(input.text, reviewKeys).flatMap((candidate) => {
    const parsed = reviewResultSchema.safeParse(candidate);
    return parsed.success && !isPromptExample(parsed.data) ? [parsed.data] : [];
  });
  const review = reviews.at(-1);
  // Reviews that disagree mean one of them is a draft or a fixture quoted from the repository.
  // Guessing could drop real findings or invent some, so leave it to the repair and re-run steps.
  if (review !== undefined && reviews.every((other) => hasSameOutcome(other, review))) {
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

const reviewKeys = Object.keys(reviewResultSchema.shape);

function isPromptExample(review: ReviewResult): boolean {
  return (
    review.findings.length > 0 &&
    review.findings.every(({ code_location }) => code_location.absolute_file_path === examplePath)
  );
}

function hasSameOutcome(left: ReviewResult, right: ReviewResult): boolean {
  return (
    left.overall_correctness === right.overall_correctness &&
    JSON.stringify(left.findings) === JSON.stringify(right.findings)
  );
}

/** Bounds the scans that text full of unclosed objects would otherwise cause. */
const maxObjectStarts = 200;

/**
 * Parse the JSON objects in a text that start with one of `keys`, in order. Schemas here are
 * strict, so a match cannot start with any other key, and other code in the text is skipped.
 */
export function extractJsonObjects(text: string, keys: readonly string[]): unknown[] {
  const starts = [...text.matchAll(new RegExp(`\\{\\s*"(?:${keys.join("|")})"\\s*:`, "g"))]
    .map((match) => match.index)
    .slice(-maxObjectStarts);
  const objects: unknown[] = [];
  let resumeAt = 0;
  for (const start of starts) {
    const end = start < resumeAt ? undefined : jsonObjectEnd(text, start);
    const object = end === undefined ? undefined : parseJsonObject(text.slice(start, end));
    if (end !== undefined && object !== undefined) {
      objects.push(object);
      resumeAt = end;
    }
  }
  return objects;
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
