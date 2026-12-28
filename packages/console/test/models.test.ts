import { describe, expect, test } from "bun:test";
import { modelName, seatModelLabel } from "../src/client/models";

describe("readable model names", () => {
  test("ids from the table read as names; unknown ids stay as they are", () => {
    expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
    expect(modelName("gemini-4-neon-high")).toBe("Gemini Neon 4 high");
    expect(modelName("gpt-6.2-sol")).toBe("GPT Sol 6.2");
    expect(modelName("grok-4.7")).toBe("Grok 4.7");
    expect(modelName("k3-256k")).toBe("Kimi K3");
    expect(modelName("deepseek-flash")).toBe("DeepSeek Flash");
    expect(modelName("claude-sonnet-6-1")).toBe("Claude Sonnet 6.1");
    expect(modelName("mystery-model-9")).toBe("mystery-model-9");
  });

  test("the effort follows the name once", () => {
    expect(seatModelLabel({ model: "claude-opus-5-5", effort: "high" })).toBe("Claude Opus 5.5 high");
    expect(seatModelLabel({ model: "gemini-4-neon-high", effort: "high" })).toBe("Gemini Neon 4 high");
    expect(seatModelLabel({ model: "gpt-6.2-sol" })).toBe("GPT Sol 6.2");
    expect(seatModelLabel({ model: null })).toBe("");
    expect(seatModelLabel({ model: "claude-opus-5-5", effort: "high" }, { capitalizeEffort: true })).toBe("Claude Opus 5.5 High");
    expect(seatModelLabel({ model: "gemini-4-neon-high", effort: "high" }, { capitalizeEffort: true })).toBe("Gemini Neon 4 high");
  });
});
