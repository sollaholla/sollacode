import { describe, expect, it, vi } from "vite-plus/test";

import { makeSystemAudioMuteController } from "./SystemAudioMute.ts";

describe("SystemAudioMute", () => {
  it("mutes macOS output asynchronously for recording and restores an initially unmuted computer", async () => {
    const scripts: string[] = [];
    const cancelSafetyRestore = vi.fn();
    const controller = makeSystemAudioMuteController({
      platform: "darwin",
      runAppleScript: async (script) => {
        scripts.push(script);
        return script.startsWith("output muted") ? "false\n" : "";
      },
      scheduleSafetyRestore: () => cancelSafetyRestore,
    });

    expect(await controller.setCaptureActive("dictation", true)).toBe(true);
    expect(await controller.setCaptureActive("dictation", true)).toBe(true);
    expect(await controller.setCaptureActive("dictation", false)).toBe(true);
    expect(scripts).toEqual([
      "output muted of (get volume settings)",
      "set volume output muted true",
      "set volume output muted false",
    ]);
    expect(cancelSafetyRestore).toHaveBeenCalledOnce();
  });

  it("preserves an already-muted computer", async () => {
    const scripts: string[] = [];
    const controller = makeSystemAudioMuteController({
      platform: "darwin",
      runAppleScript: async (script) => {
        scripts.push(script);
        return "true\n";
      },
      scheduleSafetyRestore: () => () => undefined,
    });

    expect(await controller.setCaptureActive("dictation", true)).toBe(true);
    expect(await controller.setCaptureActive("dictation", false)).toBe(true);
    expect(scripts).toEqual(["output muted of (get volume settings)"]);
  });

  it("is a no-op outside macOS", async () => {
    const runAppleScript = vi.fn(async () => "");
    const controller = makeSystemAudioMuteController({
      platform: "win32",
      runAppleScript,
    });

    expect(await controller.setCaptureActive("dictation", true)).toBe(false);
    expect(await controller.setCaptureActive("dictation", false)).toBe(false);
    expect(runAppleScript).not.toHaveBeenCalled();
  });

  it("keeps output muted until every voice-capture owner releases it", async () => {
    const scripts: string[] = [];
    const controller = makeSystemAudioMuteController({
      platform: "darwin",
      runAppleScript: async (script) => {
        scripts.push(script);
        return script.startsWith("output muted") ? "false\n" : "";
      },
      scheduleSafetyRestore: () => () => undefined,
    });

    expect(await controller.setCaptureActive("dictation", true)).toBe(true);
    expect(await controller.setCaptureActive("orchestrator", true)).toBe(true);
    expect(await controller.setCaptureActive("dictation", false)).toBe(true);
    expect(scripts).toEqual([
      "output muted of (get volume settings)",
      "set volume output muted true",
    ]);

    expect(await controller.setCaptureActive("orchestrator", false)).toBe(true);
    expect(scripts).toEqual([
      "output muted of (get volume settings)",
      "set volume output muted true",
      "set volume output muted false",
    ]);
  });

  it("serializes concurrent mute/unmute operations and supports synchronous exit restoration", async () => {
    const asyncScripts: string[] = [];
    const syncScripts: string[] = [];
    const controller = makeSystemAudioMuteController({
      platform: "darwin",
      runAppleScript: async (script) => {
        asyncScripts.push(script);
        await Promise.resolve();
        return script.startsWith("output muted") ? "false\n" : "";
      },
      runAppleScriptSync: (script) => {
        syncScripts.push(script);
        return "";
      },
      scheduleSafetyRestore: () => () => undefined,
    });

    const [started, stopped] = await Promise.all([
      controller.setCaptureActive("dictation", true),
      controller.setCaptureActive("dictation", false),
    ]);
    expect(started).toBe(true);
    expect(stopped).toBe(true);
    expect(asyncScripts).toEqual([
      "output muted of (get volume settings)",
      "set volume output muted true",
      "set volume output muted false",
    ]);

    expect(await controller.setCaptureActive("orchestrator", true)).toBe(true);
    expect(controller.restoreAllSync()).toBe(true);
    expect(syncScripts).toEqual(["set volume output muted false"]);
  });
});
