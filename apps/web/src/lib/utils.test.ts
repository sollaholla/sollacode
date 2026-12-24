import { describe, assert, it } from "vite-plus/test";
import { cn, isWindowsPlatform } from "./utils";

describe("isWindowsPlatform", () => {
  it("matches Windows platform identifiers", () => {
    assert.isTrue(isWindowsPlatform("Win32"));
    assert.isTrue(isWindowsPlatform("Windows"));
    assert.isTrue(isWindowsPlatform("windows_nt"));
  });

  it("does not match darwin", () => {
    assert.isFalse(isWindowsPlatform("darwin"));
  });
});

describe("cn with the type scale", () => {
  it("keeps a size beside a text color", () => {
    assert.equal(cn("text-caption", "text-muted-foreground"), "text-caption text-muted-foreground");
    assert.equal(cn("text-gold-600 text-micro"), "text-gold-600 text-micro");
  });

  it("lets the later size win, in both directions", () => {
    assert.equal(cn("text-xs", "text-micro"), "text-micro");
    assert.equal(cn("text-body", "text-sm"), "text-sm");
    assert.equal(cn("text-caption", "text-body"), "text-body");
  });

  it("merges breakpoint and line-height forms", () => {
    assert.equal(cn("text-xs sm:text-xs", "sm:text-caption"), "text-xs sm:text-caption");
    assert.equal(cn("text-xs", "text-micro/4"), "text-micro/4");
  });
});
