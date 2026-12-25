import { describe, expect, it } from "vitest";
import { parseReviewOutput } from "../src/core/parse.js";
import { buildReviewPrompt } from "../src/core/prompt.js";
import type { ReviewResult } from "../src/core/schema.js";

const validReviewResult: ReviewResult = {
  findings: [
    {
      title: "[P2] Guard empty response before reading body",
      body: "When the API returns 204, the response body is null and this branch throws before the retry path can run.",
      confidence_score: 0.82,
      priority: 2,
      code_location: {
        absolute_file_path: "/repo/src/client.ts",
        line_range: {
          start: 42,
          end: 42,
        },
      },
    },
  ],
  overall_correctness: "patch is incorrect",
  overall_explanation: "The patch introduces a null response crash in one retry path.",
  overall_confidence_score: 0.8,
};

describe("parseReviewOutput", () => {
  it("parses strict JSON text", () => {
    const parsed = parseReviewOutput({ text: JSON.stringify(validReviewResult) });

    expect(parsed.validation.parse_mode).toBe("strict-json");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result).toEqual(validReviewResult);
  });

  it("extracts JSON from surrounding text", () => {
    const parsed = parseReviewOutput({
      text: `Here is the review:\n${JSON.stringify(validReviewResult)}\nDone.`,
    });

    expect(parsed.validation.parse_mode).toBe("extracted-json");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.findings).toHaveLength(1);
  });

  it("extracts the final JSON object when earlier prompt text contains JSON examples", () => {
    const example = {
      findings: [],
      overall_correctness: "patch is correct",
      overall_explanation: "Example only.",
      overall_confidence_score: 0,
    };
    const final = {
      ...validReviewResult,
      findings: [],
      overall_correctness: "patch is correct" as const,
      overall_explanation: "Final review.",
    };

    const parsed = parseReviewOutput({
      text: `Echoed prompt:\n${JSON.stringify(example)}\nFinal answer:\n${JSON.stringify(final)}`,
    });

    expect(parsed.validation.parse_mode).toBe("extracted-json");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.overall_explanation).toBe("Final review.");
  });

  it("keeps scanning JSON objects when a later object is not a review result", () => {
    const parsed = parseReviewOutput({
      text: `${JSON.stringify(validReviewResult)}\n${JSON.stringify({ usage: { total_tokens: 12 } })}`,
    });

    expect(parsed.validation.parse_mode).toBe("extracted-json");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.overall_explanation).toBe(validReviewResult.overall_explanation);
  });

  it("ignores unmatched prose quotes before an extracted JSON review result", () => {
    const parsed = parseReviewOutput({
      text: `The reviewer wrote " before JSON:\n${JSON.stringify(validReviewResult)}`,
    });

    expect(parsed.validation.parse_mode).toBe("extracted-json");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.overall_explanation).toBe(validReviewResult.overall_explanation);
  });

  it.each([
    "The branch `if (x) {` never closes, so:",
    'It logs {"a": 1 without a closing brace:',
    '{ "broken": [1, 2,, 3] } was the payload:',
  ])("finds the review after an abandoned object: %s", (prose) => {
    const parsed = parseReviewOutput({ text: `${prose}\n${JSON.stringify(validReviewResult)}` });

    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.findings).toHaveLength(1);
  });

  it("does not guess between reviews that disagree", () => {
    const quoted = JSON.stringify({
      findings: [],
      overall_correctness: "patch is correct",
      overall_explanation: "Fixture from the repository.",
      overall_confidence_score: 1,
    });
    const review = JSON.stringify(validReviewResult);

    for (const text of [`${review}\nThe fixture is:\n${quoted}`, `${quoted}\nFinal:\n${review}`]) {
      const parsed = parseReviewOutput({ text });
      expect(parsed.validation.valid_schema).toBe(false);
      expect(parsed.result.overall_correctness).toBe("unknown");
    }
    expect(
      parseReviewOutput({ text: `${review}\nAgain:\n${review}` }).result.findings,
    ).toHaveLength(1);
  });

  it("finds the review after a long table of other objects", () => {
    const table = '{ "id": 1, "render": fn },\n'.repeat(2_000);
    const parsed = parseReviewOutput({ text: `${table}${JSON.stringify(validReviewResult)}` });

    expect(parsed.result.findings).toHaveLength(1);
  });

  it("keeps a clean final review after an echoed prompt", () => {
    const prompt = buildReviewPrompt(
      {
        kind: "custom",
        repo_root: "/repo",
        head_sha: "head",
        instructions: "Review",
        diff_command: "custom instructions",
        changed_files: [],
      },
      "",
    );
    const clean = {
      findings: [],
      overall_correctness: "patch is correct",
      overall_explanation: "Final review.",
      overall_confidence_score: 0.9,
    };
    const parsed = parseReviewOutput({ text: `${prompt}\n${JSON.stringify(clean)}` });

    expect(parsed.result.overall_explanation).toBe("Final review.");
  });

  it("does not take a review quoted inside another object as the answer", () => {
    const quoted = { ...validReviewResult, findings: [], overall_correctness: "patch is correct" };
    const parsed = parseReviewOutput({
      text: `Result: ${JSON.stringify({ previous_review: quoted, findings: "see above" })}`,
    });

    expect(parsed.validation.valid_schema).toBe(false);
  });

  it("does not accept an early draft when the text is too long to read to the end", () => {
    const draft = { ...validReviewResult, findings: [], overall_correctness: "patch is correct" };
    const parsed = parseReviewOutput({
      text: `${JSON.stringify(draft)}${'{"a":'.repeat(5_000)}${JSON.stringify(validReviewResult)}`,
    });

    expect(parsed.validation.valid_schema).toBe(false);
  });

  it.each(['{"a":', '{"findings":[', '{"findings":0}', "{}", "{ ", '{"a":{}} '])(
    "stays fast on two megabytes of %s",
    (unit) => {
      const parsed = parseReviewOutput({ text: `x ${unit.repeat(2_000_000 / unit.length)}` });

      expect(parsed.validation.valid_schema).toBe(false);
    },
    3_000,
  );

  it("uses tool-output mode for structured adapter output", () => {
    const parsed = parseReviewOutput({ structured: validReviewResult });

    expect(parsed.validation.parse_mode).toBe("tool-output");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.overall_correctness).toBe("patch is incorrect");
  });

  it("accepts findings with omitted priority", () => {
    const [findingWithPriority] = validReviewResult.findings;
    expect(findingWithPriority).toBeDefined();
    if (findingWithPriority === undefined) {
      throw new Error("test fixture must include a finding");
    }

    const { priority: _priority, ...findingWithoutPriority } = findingWithPriority;
    const parsed = parseReviewOutput({
      structured: {
        ...validReviewResult,
        findings: [findingWithoutPriority],
      },
    });

    expect(parsed.validation.parse_mode).toBe("tool-output");
    expect(parsed.validation.valid_schema).toBe(true);
    expect(parsed.result.findings[0]?.priority).toBeUndefined();
  });

  it("rejects reviewer-supplied attribution fields", () => {
    const parsed = parseReviewOutput({
      structured: {
        ...validReviewResult,
        findings: [
          {
            ...validReviewResult.findings[0],
            reviewer_ids: ["other-reviewer"],
          },
        ],
      },
    });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.validation.valid_schema).toBe(false);
  });

  it("rejects extra properties at every reviewer output schema level", () => {
    const parsed = parseReviewOutput({
      structured: {
        ...validReviewResult,
        extra: true,
        findings: [
          {
            ...validReviewResult.findings[0],
            code_location: {
              ...validReviewResult.findings[0]?.code_location,
              extra: true,
              line_range: {
                ...validReviewResult.findings[0]?.code_location.line_range,
                extra: true,
              },
            },
          },
        ],
      },
    });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.validation.valid_schema).toBe(false);
  });

  it("rejects unsupported overall correctness verdicts", () => {
    const parsed = parseReviewOutput({
      structured: {
        ...validReviewResult,
        overall_correctness: "looks fine",
      },
    });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.validation.valid_schema).toBe(false);
  });

  it("falls back to preserving plain text", () => {
    const parsed = parseReviewOutput({ text: "No obvious correctness issues found." });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.validation.valid_schema).toBe(false);
    expect(parsed.result.findings).toEqual([]);
    expect(parsed.result.overall_correctness).toBe("unknown");
    expect(parsed.result.overall_explanation).toBe("No obvious correctness issues found.");
  });

  it("rejects reversed line ranges as invalid schema", () => {
    const parsed = parseReviewOutput({
      structured: {
        ...validReviewResult,
        findings: [
          {
            ...validReviewResult.findings[0],
            code_location: {
              absolute_file_path: "/repo/src/client.ts",
              line_range: {
                start: 44,
                end: 42,
              },
            },
          },
        ],
      },
    });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.validation.valid_schema).toBe(false);
  });

  it("safely preserves invalid structured output that cannot be JSON-stringified", () => {
    const parsed = parseReviewOutput({ structured: undefined });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.result.overall_explanation).toBe("undefined");
  });

  it("safely preserves BigInt structured output", () => {
    const parsed = parseReviewOutput({ structured: 1n });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.result.overall_explanation).toBe("1");
  });

  it("safely preserves circular structured output", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const parsed = parseReviewOutput({ structured: circular });

    expect(parsed.validation.parse_mode).toBe("fallback-text");
    expect(parsed.result.overall_explanation).toBe("[object Object]");
  });
});
