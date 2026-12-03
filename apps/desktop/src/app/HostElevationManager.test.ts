import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildMacosDetectedPrompt,
  HostElevationManager,
  parseMacosAuthWindowProbeOutput,
  parseMacosDialogButtonsOutput,
  parseWindowsScQueryState,
} from "./HostElevationManager.ts";

describe("HostElevationManager helpers", () => {
  it("parses Windows sc.exe query states accurately", () => {
    expect(
      parseWindowsScQueryState("SERVICE_NAME: SollaElevationService\n  STATE : 4  RUNNING\n"),
    ).toBe("running");
    expect(
      parseWindowsScQueryState("SERVICE_NAME: SollaElevationService\n  STATE : 1  STOPPED\n"),
    ).toBe("stopped");
    expect(parseWindowsScQueryState("[SC] EnumQueryServicesStatus:OpenService FAILED 1060:")).toBe(
      "not-installed",
    );
  });

  it("parses macOS SecurityAgent and coreautha window probe outputs", () => {
    expect(parseMacosAuthWindowProbeOutput("null\n")).toBeNull();
    expect(parseMacosAuthWindowProbeOutput("")).toBeNull();
    expect(parseMacosAuthWindowProbeOutput("not-json")).toBeNull();

    const securityAgent = parseMacosAuthWindowProbeOutput(
      JSON.stringify({ owner: "SecurityAgent", title: "codesign", windowNumber: 42 }),
    );
    expect(securityAgent).toEqual({ owner: "SecurityAgent", title: "codesign", windowNumber: 42 });

    const prompt = buildMacosDetectedPrompt(securityAgent!);
    expect(prompt.kind).toBe("macos-keychain");
    expect(prompt.inputMode).toBe("local-only");
    expect(prompt.canUnlockKeychainFallback).toBe(true);
    expect(prompt.promptId).toBe("macos-auth-securityagent-42");

    const coreautha = buildMacosDetectedPrompt({
      owner: "coreautha",
      title: "",
      windowNumber: 99,
    });
    expect(coreautha.kind).toBe("macos-os-auth");
    expect(coreautha.canUnlockKeychainFallback).toBeUndefined();
  });

  it("classifies a Simulator folder permission dialog separately even if the keychain is locked", () => {
    const prompt = buildMacosDetectedPrompt({
      owner: "UserNotificationCenter",
      title: "",
      windowNumber: 72,
      loginKeychainLocked: true,
    });
    expect(prompt).toMatchObject({
      kind: "macos-os-auth",
      macosPrivacyPrompt: true,
      inputMode: "local-only",
      title: "macOS permission request",
    });
    expect(prompt.message).toContain("Allow or Don’t Allow");
    expect(prompt.canUnlockKeychainFallback).toBeUndefined();
  });
});

describe("Mac login keychain preferences", () => {
  const locked = {
    owner: "SecurityAgent",
    title: "codesign",
    windowNumber: 42,
    loginKeychainLocked: true,
  };
  const privacy = {
    owner: "UserNotificationCenter",
    title: "",
    windowNumber: 43,
  };
  const unlockInput = {
    promptId: "macos-auth-securityagent-42",
    kind: "macos-keychain",
    decision: "approve",
    action: "unlock-keychain",
    secret: "fixture-password",
    keychainPreference: { mode: "remember", minutes: 5 },
  } as const;

  it("snoozes new keychain prompts until the chosen time without hiding privacy dialogs", async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn().mockResolvedValue(locked);
      const unlock = vi.fn().mockResolvedValue({ applied: true });
      const manager = new HostElevationManager({
        platform: "darwin",
        userDataDir: "",
        probeMacos: probe,
        unlockMacos: unlock,
      });
      const prompt = await manager.pollPrompt();
      expect(prompt?.kind).toBe("macos-keychain");
      expect(
        await manager.applyPromptResponse({
          promptId: prompt!.promptId,
          kind: "macos-keychain",
          decision: "deny",
          keychainPreference: { mode: "dismiss", minutes: 15 },
        }),
      ).toEqual({ applied: true });
      probe.mockResolvedValueOnce({ ...locked, windowNumber: 44 });
      expect(await manager.pollPrompt()).toBeNull();
      probe.mockResolvedValueOnce(privacy);
      expect((await manager.pollPrompt())?.macosPrivacyPrompt).toBe(true);
      vi.advanceTimersByTime(15 * 60_000);
      expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
      expect(unlock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses a validated password only when the login keychain is confirmed locked, and expires it", async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn().mockResolvedValue(locked);
      const unlock = vi.fn().mockResolvedValue({ applied: true });
      const manager = new HostElevationManager({
        platform: "darwin",
        userDataDir: "",
        probeMacos: probe,
        unlockMacos: unlock,
      });
      expect((await manager.pollPrompt())?.promptId).toBe(unlockInput.promptId);
      expect(await manager.applyPromptResponse(unlockInput)).toEqual({ applied: true });
      probe.mockResolvedValueOnce(privacy);
      expect((await manager.pollPrompt())?.macosPrivacyPrompt).toBe(true);
      probe.mockResolvedValueOnce({ ...locked, loginKeychainLocked: false });
      expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
      expect(unlock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(4 * 60_000);
      probe.mockResolvedValueOnce({ ...locked, windowNumber: 44 });
      expect(await manager.pollPrompt()).toBeNull();
      expect(unlock).toHaveBeenNthCalledWith(2, unlockInput.secret);
      vi.advanceTimersByTime(60_000);
      expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
      expect(unlock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a failed automatic unlock and clears a new grant when approvals go off", async () => {
    const unlock = vi.fn().mockResolvedValue({ applied: true });
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: async () => locked,
      unlockMacos: unlock,
    });
    await manager.pollPrompt();
    await manager.applyPromptResponse(unlockInput);
    unlock.mockResolvedValueOnce({ applied: false });
    expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
    expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
    expect(unlock).toHaveBeenCalledTimes(2);

    await manager.applyPromptResponse(unlockInput);
    await manager.pollPrompt(false);
    expect((await manager.pollPrompt())?.kind).toBe("macos-keychain");
    expect(unlock).toHaveBeenCalledTimes(3);
  });

  it("rejects timed responses for a stale window or a privacy dialog", async () => {
    const unlock = vi.fn().mockResolvedValue({ applied: true });
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: async () => privacy,
      unlockMacos: unlock,
    });
    const prompt = await manager.pollPrompt();
    expect((await manager.applyPromptResponse(unlockInput)).applied).toBe(false);
    expect(
      (
        await manager.applyPromptResponse({
          ...unlockInput,
          promptId: prompt!.promptId,
          kind: "macos-os-auth",
        })
      ).applied,
    ).toBe(false);
    expect(unlock).not.toHaveBeenCalled();
  });

  it("rechecks that a deferred unlock still belongs to the open keychain dialog", async () => {
    const probe = vi.fn().mockResolvedValueOnce(locked).mockResolvedValue(null);
    const unlock = vi.fn();
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: probe,
      unlockMacos: unlock,
    });
    await manager.pollPrompt();
    const { keychainPreference: _preference, ...plainUnlock } = unlockInput;
    expect((await manager.applyPromptResponse(plainUnlock)).applied).toBe(false);
    expect(unlock).not.toHaveBeenCalled();
  });
});

describe("macOS Privacy dialog buttons", () => {
  const dialog = {
    owner: "UserNotificationCenter",
    title: "",
    windowNumber: 43,
    pid: 900,
  };
  const promptId = "macos-auth-usernotificationcenter-43";
  const fakeControl = (buttons: ReadonlyArray<string> = ["Don’t Allow", "Allow"]) => ({
    readButtons: vi.fn(async () => buttons),
    pressButton: vi.fn(async () => true),
    capture: vi.fn(async () => ({ base64: "iVBORw0KGgo=", mimeType: "image/png" as const })),
  });

  it("offers the dialog's own buttons and its picture, read once per dialog", async () => {
    const control = fakeControl();
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: vi.fn().mockResolvedValue(dialog),
      macosDialog: control,
    });
    const prompt = await manager.pollPrompt();
    expect(prompt?.nativeChoices).toEqual(["Don’t Allow", "Allow"]);
    expect(prompt?.promptImageBase64).toBe("iVBORw0KGgo=");
    expect(prompt?.promptImageMimeType).toBe("image/png");
    await manager.pollPrompt();
    expect(control.readButtons).toHaveBeenCalledTimes(1);
    expect(control.readButtons).toHaveBeenCalledWith(900);
    expect(control.capture).toHaveBeenCalledWith(43);
  });

  it("stays a notice when the buttons cannot be read", async () => {
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: vi.fn().mockResolvedValue(dialog),
      macosDialog: fakeControl([]),
    });
    const prompt = await manager.pollPrompt();
    expect(prompt?.macosPrivacyPrompt).toBe(true);
    expect(prompt?.nativeChoices).toBeUndefined();
  });

  it("presses the chosen button and reports success only once the dialog has closed", async () => {
    vi.useFakeTimers();
    try {
      const control = fakeControl();
      const probe = vi.fn().mockResolvedValue(dialog);
      const manager = new HostElevationManager({
        platform: "darwin",
        userDataDir: "",
        probeMacos: probe,
        macosDialog: control,
      });
      await manager.pollPrompt();
      control.pressButton.mockImplementation(async () => {
        probe.mockResolvedValue(null);
        return true;
      });
      const result = manager.applyPromptResponse({
        promptId,
        kind: "macos-os-auth",
        decision: "approve",
        nativeChoice: "Allow",
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(await result).toEqual({ applied: true, detail: "Pressed “Allow” on the Mac." });
      expect(control.pressButton).toHaveBeenCalledWith(900, "Allow");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says so when the dialog stays open after the press", async () => {
    vi.useFakeTimers();
    try {
      const control = fakeControl();
      const manager = new HostElevationManager({
        platform: "darwin",
        userDataDir: "",
        probeMacos: vi.fn().mockResolvedValue(dialog),
        macosDialog: control,
      });
      await manager.pollPrompt();
      const result = manager.applyPromptResponse({
        promptId,
        kind: "macos-os-auth",
        decision: "approve",
        nativeChoice: "Don’t Allow",
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await result).applied).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never presses a button that is not on the open dialog, or on a dialog that has gone", async () => {
    const control = fakeControl();
    const probe = vi.fn().mockResolvedValue(dialog);
    const manager = new HostElevationManager({
      platform: "darwin",
      userDataDir: "",
      probeMacos: probe,
      macosDialog: control,
    });
    await manager.pollPrompt();
    expect(
      (
        await manager.applyPromptResponse({
          promptId,
          kind: "macos-os-auth",
          decision: "approve",
          nativeChoice: "Open System Settings",
        })
      ).applied,
    ).toBe(false);
    probe.mockResolvedValue({ ...dialog, windowNumber: 44 });
    expect(
      (
        await manager.applyPromptResponse({
          promptId,
          kind: "macos-os-auth",
          decision: "approve",
          nativeChoice: "Allow",
        })
      ).applied,
    ).toBe(false);
    expect(control.pressButton).not.toHaveBeenCalled();
  });
});

describe("macOS dialog button output", () => {
  it("keeps only short, distinct button titles", () => {
    expect(parseMacosDialogButtonsOutput('["Don’t Allow","Allow","Allow",""," "]')).toEqual([
      "Don’t Allow",
      "Allow",
    ]);
    expect(parseMacosDialogButtonsOutput(`["${"x".repeat(65)}","OK"]`)).toEqual(["OK"]);
    expect(parseMacosDialogButtonsOutput("not json")).toEqual([]);
    expect(parseMacosDialogButtonsOutput('{"title":"Allow"}')).toEqual([]);
  });
});
