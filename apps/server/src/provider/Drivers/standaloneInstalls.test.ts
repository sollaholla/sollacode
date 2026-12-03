import { expect, it } from "@effect/vitest";

import { AntigravityProviderMaintenance } from "./AntigravityDriver.ts";
import { KimiProviderMaintenance } from "./KimiDriver.ts";

const found = (commandPath: string, realPath = commandPath, casks: ReadonlyArray<string> = []) => ({
  binaryPath: commandPath,
  resolvedCommandPath: commandPath,
  realCommandPath: realPath,
  homebrewCasks: casks,
});

it("removes the one binary Kimi's installer writes, and its backup, in its default folder only", () => {
  expect(
    KimiProviderMaintenance.resolve(found("/Users/me/.kimi-code/bin/kimi")).uninstall,
  ).toMatchObject({
    kind: "files",
    entries: [
      { path: "/Users/me/.kimi-code/bin/kimi", type: "file" },
      { path: "/Users/me/.kimi-code/bin/kimi.bak", type: "file" },
    ],
  });
  // A custom install directory, or a helper beside it, is left to the person.
  expect(KimiProviderMaintenance.resolve(found("/usr/local/bin/kimi")).uninstall).toEqual({
    kind: "manual",
    path: "/usr/local/bin/kimi",
  });
  expect(KimiProviderMaintenance.resolve(found("/Users/me/.kimi-code/bin/fd")).uninstall).toEqual({
    kind: "manual",
    path: "/Users/me/.kimi-code/bin/fd",
  });
});

it("removes Antigravity through Homebrew when its cask is installed, else the script's one file", () => {
  expect(
    AntigravityProviderMaintenance.resolve(
      found("/opt/homebrew/bin/agy", "/opt/homebrew/bin/agy", ["antigravity-cli"]),
    ).uninstall,
  ).toMatchObject({
    kind: "command",
    action: { command: "brew uninstall --cask antigravity-cli" },
  });
  expect(
    AntigravityProviderMaintenance.resolve(found("/Users/me/.local/bin/agy")).uninstall,
  ).toMatchObject({
    kind: "files",
    entries: [{ path: "/Users/me/.local/bin/agy", type: "file" }],
  });
  // In Homebrew's bin with no cask on record: not ours to guess.
  expect(AntigravityProviderMaintenance.resolve(found("/opt/homebrew/bin/agy")).uninstall).toEqual({
    kind: "manual",
    path: "/opt/homebrew/bin/agy",
  });
});
