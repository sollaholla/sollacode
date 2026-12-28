import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { assert, describe, it } from "vite-plus/test";

import { isDirectCliInvocation } from "./ensure-electron-runtime.mjs";

describe("ensure-electron-runtime CLI entrypoint check", () => {
  it("matches absolute argv paths containing spaces and URL-significant characters", () => {
    const workspaceDir = NodePath.resolve("/Volumes/Work Drive/acme #1");
    const scriptPath = NodePath.join(
      workspaceDir,
      "apps",
      "desktop",
      "scripts",
      "ensure-electron-runtime.mjs",
    );
    const moduleUrl = NodeURL.pathToFileURL(scriptPath).href;

    assert.include(moduleUrl, "%20");
    assert.include(moduleUrl, "%23");
    assert.isTrue(isDirectCliInvocation(scriptPath, moduleUrl, workspaceDir, "darwin"));
  });

  it("matches relative and unnormalized argv paths resolved against a cwd with spaces", () => {
    const desktopDir = NodePath.resolve("/Volumes/Work Drive/acme/apps/desktop");
    const scriptPath = NodePath.join(desktopDir, "scripts", "ensure-electron-runtime.mjs");
    const moduleUrl = NodeURL.pathToFileURL(scriptPath).href;

    assert.isTrue(
      isDirectCliInvocation("scripts/ensure-electron-runtime.mjs", moduleUrl, desktopDir, "darwin"),
    );
    assert.isTrue(
      isDirectCliInvocation(
        "./scripts/../scripts/ensure-electron-runtime.mjs",
        moduleUrl,
        desktopDir,
        "darwin",
      ),
    );
    assert.isTrue(
      isDirectCliInvocation(
        "../desktop/scripts/ensure-electron-runtime.mjs",
        moduleUrl,
        desktopDir,
        "darwin",
      ),
    );
  });

  it("returns false for missing, empty, unrelated, or query-suffixed invocations", () => {
    const desktopDir = NodePath.resolve("/Volumes/Work Drive/acme/apps/desktop");
    const scriptPath = NodePath.join(desktopDir, "scripts", "ensure-electron-runtime.mjs");
    const moduleUrl = NodeURL.pathToFileURL(scriptPath).href;

    assert.isFalse(isDirectCliInvocation(undefined, moduleUrl, desktopDir, "darwin"));
    assert.isFalse(isDirectCliInvocation("", moduleUrl, desktopDir, "darwin"));
    assert.isFalse(isDirectCliInvocation(scriptPath, "", desktopDir, "darwin"));
    assert.isFalse(
      isDirectCliInvocation("scripts/electron-launcher.mjs", moduleUrl, desktopDir, "darwin"),
    );
    assert.isFalse(isDirectCliInvocation(scriptPath, `${moduleUrl}?t=123`, desktopDir, "darwin"));
  });

  it("normalizes file URL casing on win32 only", () => {
    const workspaceDir = NodePath.resolve("/Volumes/Work Drive/Acme");
    const scriptPath = NodePath.join(
      workspaceDir,
      "apps",
      "desktop",
      "scripts",
      "ensure-electron-runtime.mjs",
    );
    const moduleUrl = NodeURL.pathToFileURL(scriptPath).href;

    assert.isTrue(
      isDirectCliInvocation(scriptPath.toLowerCase(), moduleUrl, workspaceDir, "win32"),
    );
    assert.isFalse(
      isDirectCliInvocation(scriptPath.toLowerCase(), moduleUrl, workspaceDir, "darwin"),
    );
    assert.isFalse(
      isDirectCliInvocation(scriptPath.toLowerCase(), moduleUrl, workspaceDir, "linux"),
    );
  });

  it("matches invocations through a symlinked directory containing spaces", () => {
    const tempDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "ensure-electron-runtime-test-"),
    );
    try {
      const realDir = NodePath.join(tempDir, "real workspace");
      const realScriptsDir = NodePath.join(realDir, "scripts");
      const realScriptPath = NodePath.join(realScriptsDir, "ensure-electron-runtime.mjs");
      NodeFS.mkdirSync(realScriptsDir, { recursive: true });
      NodeFS.writeFileSync(realScriptPath, "");

      const linkedDir = NodePath.join(tempDir, "linked workspace");
      NodeFS.symlinkSync(realDir, linkedDir, "junction");

      const canonicalScriptPath = NodeFS.realpathSync(realScriptPath);
      const moduleUrl = NodeURL.pathToFileURL(canonicalScriptPath).href;
      const linkedScriptPath = NodePath.join(linkedDir, "scripts", "ensure-electron-runtime.mjs");

      assert.isTrue(isDirectCliInvocation(linkedScriptPath, moduleUrl, tempDir));
      assert.isTrue(
        isDirectCliInvocation("scripts/ensure-electron-runtime.mjs", moduleUrl, linkedDir),
      );
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
