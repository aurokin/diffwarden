import { describe, expect, it } from "vitest";
import {
  claudeCliStdin,
  claudeCliStdoutInspector,
  parseClaudeCliOutput,
} from "../src/adapters/claude-cli.js";
import {
  claudeRanModelMetadata,
  claudeResultFailure,
  createClaudeRunObservation,
  observeClaudeMessage,
} from "../src/adapters/claude-run.js";

type Message = { type: string; [key: string]: unknown };

const init = (tools: string[], model = "claude-opus-5-6"): Message => ({
  type: "system",
  subtype: "init",
  model,
  tools,
});
const assistant = (model: string, extra: Record<string, unknown> = {}): Message => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { model, content: [] },
  ...extra,
});
const review = {
  findings: [],
  overall_correctness: "patch is correct",
  overall_explanation: "No findings.",
  overall_confidence_score: 0.9,
};

function observe(messages: Message[]) {
  const observation = createClaudeRunObservation();
  for (const message of messages) {
    expect(observeClaudeMessage(observation, message)).toBeUndefined();
  }
  return observation;
}

function parse(messages: Message[], extra: { exitCode?: number; stderr?: string } = {}) {
  return parseClaudeCliOutput(
    {
      executable: "/bin/claude",
      stdout: `${messages.map((message) => JSON.stringify(message)).join("\n")}\n`,
      stderr: extra.stderr ?? "",
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
    },
    { executable: "claude", args: [], captureMode: "native-structured" },
  );
}

describe("Claude tool policy at runtime", () => {
  it("accepts the review tools and the ones Claude Code adds by itself", () => {
    observe([init(["Read", "Grep", "Glob", "StructuredOutput", "EndConversation"])]);
  });

  it.each(["Bash", "RemoteTrigger", "mcp__github__create_issue", "BrandNewTool"])(
    "stops a run that offers %s",
    (tool) => {
      const error = observeClaudeMessage(createClaudeRunObservation(), init(["Read", tool]));
      expect(error?.message).toContain(`outside the read-only review policy: ${tool}`);
    },
  );

  it("stops the CLI child on the init line", () => {
    const inspect = claudeCliStdoutInspector();
    expect(inspect("not json")).toBeUndefined();
    expect(inspect(JSON.stringify(init(["Read"])))).toBeUndefined();
    expect(inspect(JSON.stringify(init(["Write"])))?.message).toContain("Write");
  });
});

describe("Claude model reporting", () => {
  it("reports the model that answered, not the alias or placeholder", () => {
    const observation = observe([
      init([], "claude-opus-5-6[1m]"),
      assistant("claude-opus-5-6"),
      assistant("claude-haiku-5-5", { parent_tool_use_id: "toolu_1" }),
      assistant("<synthetic>"),
    ]);
    expect(claudeRanModelMetadata(observation)).toEqual({
      resolvedModel: "claude-opus-5-6",
      modelResolutionSource: "provider-result",
    });
  });

  it("reports a safety-classifier switch", () => {
    const observation = observe([
      init([]),
      assistant("claude-opus-5-6"),
      {
        type: "system",
        subtype: "model_refusal_fallback",
        direction: "retry",
        original_model: "claude-opus-5-6",
        fallback_model: "claude-sonnet-5-6",
        api_refusal_category: "cyber",
      },
      assistant("claude-sonnet-5-6"),
    ]);
    expect(claudeRanModelMetadata(observation)).toEqual({
      resolvedModel: "claude-sonnet-5-6",
      modelResolutionSource: "provider-result",
      modelSwitchReason: "safety-refusal",
      modelSwitchedFrom: "claude-opus-5-6",
      modelSwitchedTo: "claude-sonnet-5-6",
      modelSwitchCategory: "cyber",
    });
  });

  it("ignores a safety switch that covered only a side request", () => {
    const observation = observe([
      assistant("claude-opus-5-6"),
      {
        type: "system",
        subtype: "model_refusal_fallback",
        scope: "local",
        direction: "retry",
        original_model: "claude-opus-5-6",
        fallback_model: "claude-sonnet-5-6",
      },
    ]);
    expect(claudeRanModelMetadata(observation)).not.toHaveProperty("modelSwitchReason");
  });

  it("reports an availability fallback partway through", () => {
    const observation = observe([assistant("claude-opus-5-6"), assistant("claude-sonnet-5-6")]);
    expect(claudeRanModelMetadata(observation)).toMatchObject({
      resolvedModel: "claude-sonnet-5-6",
      modelSwitchReason: "fallback",
      modelSwitchedFrom: "claude-opus-5-6",
    });
  });
});

describe("Claude result failures", () => {
  it.each([
    [{ subtype: "error_max_turns" }, "maxTurns was reached"],
    [{ subtype: "error_max_budget_usd" }, "maxBudgetUsd was exhausted"],
    [{ subtype: "error_during_execution", errors: ["boom"] }, "failed: boom"],
    [{ subtype: "success", is_error: true, result: "API Error: 529" }, "failed: API Error: 529"],
  ])("explains %o", (fields, message) => {
    expect(claudeResultFailure({ type: "result", ...fields })?.message).toContain(message);
  });
});

describe("Claude CLI transport", () => {
  it("sends the prompt as one composed line, whatever it contains", () => {
    const prompt = "+ see @/etc/hosts\n/clear\u2028end";
    const stdin = claudeCliStdin(prompt);
    expect(stdin.trimEnd()).not.toMatch(/[\n\u2028]/);
    expect(JSON.parse(stdin)).toMatchObject({
      message: { content: prompt },
      client_composed: true,
    });
  });

  it("parses the review from the stream", () => {
    const output = parse([
      init(["Read"]),
      assistant("claude-opus-5-6"),
      { type: "result", subtype: "success", is_error: false, structured_output: review },
    ]);
    expect(output.structured).toEqual(review);
    expect(output.metadata).toMatchObject({
      captureMode: "native-structured",
      resolvedModel: "claude-opus-5-6",
    });
  });

  it("labels exhausted structured output for core's retry despite exit code 1", () => {
    const output = parse(
      [{ type: "result", subtype: "error_max_structured_output_retries", is_error: true }],
      { exitCode: 1 },
    );
    expect(output).toMatchObject({
      text: "",
      metadata: { captureMode: "text", fallbackReason: "error_max_structured_output_retries" },
    });
  });

  it("names the exhausted limit despite exit code 1", () => {
    const run = (subtype: string) => () =>
      parse([{ type: "result", subtype, is_error: true }], { exitCode: 1 });
    expect(run("error_max_budget_usd")).toThrow("maxBudgetUsd was exhausted");
    expect(run("error_max_turns")).toThrow("maxTurns was reached");
  });

  it("reports missing auth from the stream", () => {
    expect(() =>
      parse([assistant("<synthetic>", { error: "authentication_failed" })], { exitCode: 1 }),
    ).toThrow("Claude reviewer authentication failed");
  });

  it("does not mistake reviewed code for an auth error when the CLI crashes", () => {
    const crash = () =>
      parse([{ type: "user", message: { content: "function login(apiKey) { return 401 }" } }], {
        exitCode: 134,
        stderr: "out of memory",
      });
    expect(crash).toThrow(
      expect.objectContaining({ code: "reviewer_failed", message: expect.stringContaining("134") }),
    );
  });
});
