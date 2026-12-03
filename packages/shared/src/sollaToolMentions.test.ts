import { describe, expect, it } from "vite-plus/test";
import {
  findSollaToolMentions,
  resolveSollaToolMention,
  searchSollaToolMentions,
} from "./sollaToolMentions.ts";

const catalog = [
  { category: "t3-preview", name: "preview_status", summary: "List open tabs" },
  { category: "t3-preview", name: "preview_open", summary: "Open a tab" },
  { category: "t3-artifacts", name: "thread_artifact", summary: "Publish an artifact" },
];

describe("Solla tool mention suggestions", () => {
  const labels = (query: string) =>
    searchSollaToolMentions(catalog, query).map((item) => item.label);

  it("suggests categories and narrows to the chosen category after a slash", () => {
    expect(labels("t3-pre")).toEqual(["@t3-preview"]);
    expect(labels("t3-preview/")).toEqual([
      "@t3-preview/preview_status",
      "@t3-preview/preview_open",
    ]);
    expect(labels("T3-PREVIEW/status")).toEqual(["@t3-preview/preview_status"]);
    expect(labels("t3-artifacts/status")).toEqual([]);
    expect(labels("src/index")).toEqual([]);
  });
});

it("uses the exact name in the reference instruction and resolves aliases for the tooltip", () => {
  expect(searchSollaToolMentions(catalog, "t3-pre")[0]?.description).toBe(
    "Reference the t3-preview tool to your agent",
  );
  expect(searchSollaToolMentions(catalog, "t3-preview/status")[0]?.description).toBe(
    "Reference the preview_status tool to your agent",
  );
  const [mention] = [...findSollaToolMentions("Use @t3-preview/status.")];
  expect(mention?.source).toBe("@t3-preview/status");
  expect(resolveSollaToolMention(catalog, mention!.category, mention!.name)).toEqual([catalog[0]]);
});
