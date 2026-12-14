import { describe, expect, it } from "vite-plus/test";

import {
  formatWindowsPayloadManifest,
  parseWindowsPayloadManifest,
  WINDOWS_PAYLOAD_FILES,
  windowsUnpackedDirName,
} from "./windows-payload-manifest.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "0123456789abcdef".repeat(4);

const manifestText = (files: unknown, schemaVersion: unknown = 1) =>
  JSON.stringify({ schemaVersion, files });

describe("Windows payload manifest", () => {
  it("round-trips the files the installer checks", () => {
    const files = WINDOWS_PAYLOAD_FILES.map((path, index) => ({
      path,
      sha256: index === 0 ? HASH_A : HASH_B,
    }));
    const text = formatWindowsPayloadManifest(files);
    expect(text.endsWith("\n")).toBe(true);
    expect(parseWindowsPayloadManifest(text)).toEqual({ schemaVersion: 1, files });
  });

  it("names electron-builder's unpacked folder per arch", () => {
    expect(windowsUnpackedDirName("x64")).toBe("win-unpacked");
    expect(windowsUnpackedDirName("arm64")).toBe("win-arm64-unpacked");
  });

  it.each([
    ["not JSON", "{", "not valid JSON"],
    ["an array", "[]", "not an object"],
    ["another schema version", manifestText([{ path: "a", sha256: HASH_A }], 2), "schemaVersion 2"],
    ["no files", manifestText([]), "1 to 16 files"],
    ["files not an array", manifestText({ path: "a" }), "1 to 16 files"],
    [
      "too many files",
      manifestText(
        Array.from({ length: 17 }, (_, i) => ({ path: `f${String(i)}`, sha256: HASH_A })),
      ),
      "1 to 16 files",
    ],
    ["a non-object entry", manifestText(["resources/app.asar"]), "entry 0 is not an object"],
    [
      "a parent segment",
      manifestText([{ path: "resources/../x", sha256: HASH_A }]),
      "invalid path",
    ],
    ["a dot segment", manifestText([{ path: "./resources", sha256: HASH_A }]), "invalid path"],
    [
      "a rooted path",
      manifestText([{ path: "/resources/app.asar", sha256: HASH_A }]),
      "invalid path",
    ],
    ["a drive path", manifestText([{ path: "C:/app.asar", sha256: HASH_A }]), "invalid path"],
    [
      "a backslash",
      manifestText([{ path: "resources\\app.asar", sha256: HASH_A }]),
      "invalid path",
    ],
    [
      "an empty segment",
      manifestText([{ path: "resources//app.asar", sha256: HASH_A }]),
      "invalid path",
    ],
    ["a path ending in a newline", manifestText([{ path: "a\n", sha256: HASH_A }]), "invalid path"],
    [
      "a hash ending in a newline",
      manifestText([{ path: "a", sha256: `${HASH_A}\n` }]),
      "invalid sha256",
    ],
    ["a missing path", manifestText([{ sha256: HASH_A }]), "invalid path"],
    [
      "an uppercase hash",
      manifestText([{ path: "a", sha256: HASH_A.toUpperCase() }]),
      "invalid sha256",
    ],
    ["a short hash", manifestText([{ path: "a", sha256: "ab" }]), "invalid sha256"],
    [
      "a duplicate path differing only in case",
      manifestText([
        { path: "resources/app.asar", sha256: HASH_A },
        { path: "Resources/App.asar", sha256: HASH_B },
      ]),
      "lists Resources/App.asar twice",
    ],
    [
      "an oversized file",
      `${manifestText([{ path: "a", sha256: HASH_A }])}${" ".repeat(16 * 1024)}`,
      "too large",
    ],
  ])("rejects %s", (_label, text, message) => {
    expect(() => parseWindowsPayloadManifest(text)).toThrow(message);
  });

  it("refuses to write a manifest the installer would reject", () => {
    expect(() => formatWindowsPayloadManifest([{ path: "../app.asar", sha256: HASH_A }])).toThrow(
      "invalid path",
    );
    expect(() => formatWindowsPayloadManifest([])).toThrow("1 to 16 files");
  });
});
