import { describe, expect, it } from "vitest";
import { applyCodexExecFlags } from "../src/adapters/codex-exec-flags.js";

describe("applyCodexExecFlags", () => {
  it("passes a setting given twice once, with its last value", () => {
    const args = [
      ...["-c", 'model_reasoning_effort="high"', "-c", 'model="gpt-test"'],
      ...["-c", 'model_reasoning_effort="low"', "exec", "--json"],
    ];

    expect(applyCodexExecFlags(args, new Set(["--effort"]))).toEqual([
      ...["-c", 'model="gpt-test"', "exec", "--effort", "low", "--json"],
    ]);
  });
});
