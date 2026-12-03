import { describe, expect, it } from "vite-plus/test";

import {
  decideRelocation,
  normalizeWrittenPath,
  relocationCandidates,
  relocationQuery,
} from "./missingFileRelocation";

const file = (path: string) => ({ path, kind: "file" as const });

describe("normalizeWrittenPath", () => {
  it("puts a written path in the index's form", () => {
    expect(normalizeWrittenPath("./tests/deform_timing.rs")).toBe("tests/deform_timing.rs");
    expect(normalizeWrittenPath("tests\\deform_timing.rs")).toBe("tests/deform_timing.rs");
    expect(normalizeWrittenPath("tests//a.rs/")).toBe("tests/a.rs");
  });

  it("refuses paths that can't be found by their tail", () => {
    expect(normalizeWrittenPath("")).toBeNull();
    expect(normalizeWrittenPath("/abs/a.rs")).toBeNull();
    expect(normalizeWrittenPath("../a.rs")).toBeNull();
    expect(normalizeWrittenPath("a/../b.rs")).toBeNull();
  });
});

describe("relocationQuery", () => {
  it("asks for the whole written path", () => {
    expect(relocationQuery("./tests/deform_timing.rs")).toBe("tests/deform_timing.rs");
    expect(relocationQuery("Bear.mp4")).toBe("Bear.mp4");
    expect(relocationQuery("../x.rs")).toBeNull();
    expect(relocationQuery(`${"a/".repeat(200)}x.rs`)).toBeNull();
  });
});

describe("relocationCandidates", () => {
  it("matches only at a folder boundary", () => {
    const entries = [
      file("Engine/crates/heist_render/tests/deform_timing.rs"),
      file("Engine/crates/heist_render/mytests/deform_timing.rs"),
      file("tests/deform_timing.rs.bak"),
      { path: "Engine/x/tests/deform_timing.rs", kind: "directory" as const },
    ];
    expect(relocationCandidates(entries, "tests/deform_timing.rs")).toEqual([
      "Engine/crates/heist_render/tests/deform_timing.rs",
    ]);
  });

  it("lists the nearest first and drops repeats", () => {
    const entries = [file("a/b/c/x.png"), file("a/x.png"), file("a/x.png")];
    expect(relocationCandidates(entries, "x.png")).toEqual(["a/x.png", "a/b/c/x.png"]);
  });

  it("never offers the written path itself", () => {
    expect(relocationCandidates([file("tests/a.rs")], "tests/a.rs")).toEqual([]);
  });
});

describe("decideRelocation", () => {
  it("opens a lone match by itself", () => {
    expect(decideRelocation(["a/b.rs"], false)).toEqual({ _tag: "Unique", path: "a/b.rs" });
  });

  it("offers a lone match when the search was cut short", () => {
    expect(decideRelocation(["a/b.rs"], true)).toEqual({ _tag: "Several", paths: ["a/b.rs"] });
  });

  it("offers several and gives up on none", () => {
    expect(decideRelocation(["a", "b"], false)).toEqual({ _tag: "Several", paths: ["a", "b"] });
    expect(decideRelocation([], false)).toEqual({ _tag: "None" });
  });
});
