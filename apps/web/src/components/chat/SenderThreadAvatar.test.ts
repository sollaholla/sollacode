import { describe, expect, it } from "vite-plus/test";

import {
  SENDER_AVATAR_HUES,
  senderAvatarHue,
  senderAvatarMonogram,
} from "@t3tools/client-runtime/state/thread-provenance";

describe("senderAvatarMonogram", () => {
  it("uses the first letter of the title, upper-cased", () => {
    expect(senderAvatarMonogram("Rust ECS game engine")).toBe("R");
    expect(senderAvatarMonogram("  lumen dashboard")).toBe("L");
    expect(senderAvatarMonogram("élan release notes")).toBe("É");
  });

  it("skips leading punctuation and keeps digits", () => {
    expect(senderAvatarMonogram("[WIP] orbit api")).toBe("W");
    expect(senderAvatarMonogram("3d viewer")).toBe("3");
  });

  it("falls back to the first whole grapheme when there is no letter", () => {
    expect(senderAvatarMonogram("🚀🚀")).toBe("🚀");
  });

  it("has no monogram for a missing or blank title", () => {
    expect(senderAvatarMonogram(undefined)).toBeNull();
    expect(senderAvatarMonogram("   ")).toBeNull();
  });
});

describe("senderAvatarHue", () => {
  it("is stable for a thread and always comes from the palette", () => {
    const hue = senderAvatarHue("thread-fcc19dfa");
    expect(senderAvatarHue("thread-fcc19dfa")).toBe(hue);
    for (const id of ["a", "thread-1", "fcc19dfa-7f0e", ""]) {
      expect(SENDER_AVATAR_HUES).toContain(senderAvatarHue(id));
    }
  });

  it("never lands on the gold, amber or red band", () => {
    for (const hue of SENDER_AVATAR_HUES) {
      expect(hue).toBeGreaterThan(140);
      expect(hue).toBeLessThan(340);
    }
  });

  it("spreads different threads across different hues", () => {
    const hues = new Set(
      [
        "thread-a",
        "thread-b",
        "thread-c",
        "thread-d",
        "thread-e",
        "thread-f",
        "thread-g",
        "thread-h",
      ].map(senderAvatarHue),
    );
    expect(hues.size).toBeGreaterThan(2);
  });
});
