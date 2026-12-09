import { describe, expect, it } from "vite-plus/test";

import { modelClassOf, sameModelClass } from "./modelClass.ts";

describe("modelClassOf", () => {
  it("drops versions, dates, release channels and context suffixes", () => {
    expect(modelClassOf("claude-opus-5-5")).toBe("claude-opus");
    expect(modelClassOf("claude-opus-4-1-20250805")).toBe("claude-opus");
    expect(modelClassOf("claude-opus-5-5[1m]")).toBe("claude-opus");
    expect(modelClassOf("claude-3-5-sonnet-latest")).toBe("claude-sonnet");
    expect(modelClassOf("gemini-2.5-pro-preview-05-06")).toBe("gemini-pro");
    expect(modelClassOf("gpt-5.2-codex")).toBe("gpt-codex");
    expect(modelClassOf("gpt-4o")).toBe("gpt");
  });

  it("keeps tiers apart", () => {
    expect(sameModelClass("claude-opus-5-5", "claude-sonnet-5-5")).toBe(false);
    expect(sameModelClass("gpt-5-mini", "gpt-5.2")).toBe(false);
    expect(sameModelClass("o3", "o4-mini")).toBe(false);
    expect(sameModelClass("claude-haiku-4-5", "claude-haiku-5-5")).toBe(true);
  });

  it("falls back to the slug when nothing names a class", () => {
    expect(modelClassOf("2025")).toBe("2025");
    expect(modelClassOf("Default")).toBe("default");
  });
});
