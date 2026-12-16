import { describe, expect, it } from "vite-plus/test";

import {
  resolveVibeItemFastMode,
  vibeFastModeChoiceOf,
  vibeFastModeInheritLabel,
  vibeFastModeOverrideOf,
} from "./vibeFastMode.ts";

describe("vibeFastMode", () => {
  it("inherits the board default when the item has no override", () => {
    expect(resolveVibeItemFastMode({ fastMode: null }, { fastMode: true })).toEqual({
      fast: true,
      inherited: true,
      choice: "inherit",
    });
    expect(resolveVibeItemFastMode({}, { fastMode: false })).toEqual({
      fast: false,
      inherited: true,
      choice: "inherit",
    });
    expect(resolveVibeItemFastMode({}, null).fast).toBe(false);
  });

  it("lets an item override the board either way", () => {
    expect(resolveVibeItemFastMode({ fastMode: true }, { fastMode: false })).toEqual({
      fast: true,
      inherited: false,
      choice: "fast",
    });
    expect(resolveVibeItemFastMode({ fastMode: false }, { fastMode: true })).toEqual({
      fast: false,
      inherited: false,
      choice: "standard",
    });
  });

  it("round-trips picker choices and stored overrides", () => {
    for (const override of [null, true, false] as const) {
      expect(vibeFastModeOverrideOf(vibeFastModeChoiceOf(override))).toBe(override);
    }
    expect(vibeFastModeChoiceOf(undefined)).toBe("inherit");
  });

  it("names the board's current mode on the inherit option", () => {
    expect(vibeFastModeInheritLabel({ fastMode: true })).toBe("Board default (Fast)");
    expect(vibeFastModeInheritLabel(undefined)).toBe("Board default (Standard)");
  });
});
