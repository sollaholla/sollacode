import { describe, expect, it } from "vite-plus/test";

import { answersOnOpen, isEmbeddedCallPage } from "./embeddedCall";

describe("embedded call page", () => {
  it("is the call route hosted by a phone app", () => {
    expect(isEmbeddedCallPage("/call/studio-mac/c1", { embedded: 1 })).toBe(true);
    expect(isEmbeddedCallPage("/call/studio-mac/c1", { embedded: "1" })).toBe(true);
    expect(isEmbeddedCallPage("/call/studio-mac/c1", {})).toBe(false);
    expect(isEmbeddedCallPage("/studio-mac/thread-1", { embedded: 1 })).toBe(false);
  });

  it("answers on open only when embedded", () => {
    expect(answersOnOpen({ embedded: 1, answer: 1 })).toBe(true);
    expect(answersOnOpen({ answer: 1 })).toBe(false);
  });
});
