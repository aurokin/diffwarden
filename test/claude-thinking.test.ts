import { describe, expect, it } from "vitest";
import { claudeModelCanDisableThinking } from "../src/adapters/claude-thinking.js";

describe("claudeModelCanDisableThinking", () => {
  it.each([
    "claude-3-5-sonnet-20241022",
    "claude-haiku-4-5-20251001",
    "claude-opus-4-8[1m]",
    "claude-sonnet-5",
    "claude-opus-5-20260401",
    "us.anthropic.claude-opus-5-v1:0",
  ])("allows %s", (model) => {
    expect(claudeModelCanDisableThinking(model)).toBe(true);
  });

  it.each([
    undefined,
    "default",
    "opus",
    "sonnet",
    "claude-haiku-5-5",
    "claude-sonnet-5-5",
    "claude-opus-5-6",
    "claude-opus-6",
    "claude-fable-5",
    "claude-mythos-5-2",
  ])("refuses %s", (model) => {
    expect(claudeModelCanDisableThinking(model)).toBe(false);
  });
});
