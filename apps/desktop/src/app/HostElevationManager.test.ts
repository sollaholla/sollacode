// @effect-diagnostics nodeBuiltinImport:off - Tests filesystem token storage and inspects native C# source.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  computeWindowsElevationChallengeProof,
  installWindowsElevationService,
  parseWindowsWhoamiSid,
  queryWindowsElevationPipe,
  uninstallWindowsElevationService,
  writeRestrictedWindowsPipeAuthToken,
} from "./hostElevationWindows.ts";
import { connectDefaultWindowsElevatedPipe } from "./remoteInput/elevatedPipe.ts";

import {
  buildMacosDetectedPrompt,
  buildWindowsServiceInstallScript,
  buildWindowsServiceUninstallScript,
  getWindowsElevationPipeAuthToken,
  HostElevationManager,
  parseMacosAuthWindowProbeOutput,
  parseMacosDialogButtonsOutput,
  parseWindowsScQueryState,
  resolveWindowsElevationPipeTokenPath,
  resolveWindowsServiceBinaryTarget,
  resolveWindowsServiceConfigPath,
  resolveWindowsServiceDirectory,
  setWindowsElevationUserDataDir,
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

describe("Windows elevation service hardening", () => {
  it("installs the service binary and authorized-client config under ProgramData, never AppData", () => {
    const dir = resolveWindowsServiceDirectory(String.raw`C:\ProgramData`);
    const binary = resolveWindowsServiceBinaryTarget(String.raw`C:\ProgramData`);
    const config = resolveWindowsServiceConfigPath(String.raw`C:\ProgramData`);

    expect(dir).toBe(String.raw`C:\ProgramData\Solla Code\ElevationService`);
    expect(binary).toBe(
      String.raw`C:\ProgramData\Solla Code\ElevationService\SollaElevationService.exe`,
    );
    expect(config).toBe(
      String.raw`C:\ProgramData\Solla Code\ElevationService\authorized-client.json`,
    );
    expect(binary.toLowerCase()).not.toContain("appdata");
  });

  it("locks down directory ownership and ACLs before compiling inside the protected directory", () => {
    const script = buildWindowsServiceInstallScript({
      sourcePath: String.raw`C:\Program Files\Solla Code\resources\windows-elevation-service\SollaElevationService.cs`,
      binaryPath: resolveWindowsServiceBinaryTarget(String.raw`C:\ProgramData`),
      configPath: resolveWindowsServiceConfigPath(String.raw`C:\ProgramData`),
      tokenPath: String.raw`C:\Users\me\AppData\Roaming\Solla Code\windows-elevation-pipe-token`,
      clientExePath: String.raw`C:\Program Files\Solla Code\Solla Code.exe`,
      cscPath: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
      wpfRefDir: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF`,
    });

    const parentOwnerIndex = script.indexOf("& icacls.exe $parentDir /L /setowner '*S-1-5-32-544'");
    const parentAclIndex = script.indexOf(
      "& icacls.exe $parentDir /L /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'",
    );
    const parentPostAclCheckIndex = script.indexOf("$parentItemAfter = Get-Item", parentAclIndex);
    const createDirIndex = script.indexOf("New-Item -ItemType Directory -Path $dir -Force");
    const dirAclIndex = script.indexOf(
      "& icacls.exe $dir /L /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'",
    );
    const dirPostAclCheckIndex = script.indexOf("$dirItemPostAcl = Get-Item", dirAclIndex);
    const compileIndex = script.indexOf("& $csc /nologo /target:exe");
    const stagedCfgOpenIndex = script.indexOf(
      "[System.IO.File]::Open($stagedCfg, [System.IO.FileMode]::CreateNew",
    );
    const stagedCfgAclIndex = script.indexOf(
      "& icacls.exe $stagedCfg /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F'",
    );
    const moveCfgIndex = script.indexOf("Move-Item -LiteralPath $stagedCfg -Destination $cfg");
    const cfgAclIndex = script.indexOf(
      "& icacls.exe $cfg /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F'",
    );
    const binAclIndex = script.indexOf(
      "& icacls.exe $bin /L /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F'",
    );

    expect(parentOwnerIndex).toBeGreaterThan(-1);
    expect(parentAclIndex).toBeGreaterThan(parentOwnerIndex);
    expect(parentPostAclCheckIndex).toBeGreaterThan(parentAclIndex);
    expect(createDirIndex).toBeGreaterThan(parentPostAclCheckIndex);
    expect(dirAclIndex).toBeGreaterThan(createDirIndex);
    expect(dirPostAclCheckIndex).toBeGreaterThan(dirAclIndex);
    expect(compileIndex).toBeGreaterThan(dirPostAclCheckIndex);
    expect(stagedCfgOpenIndex).toBeGreaterThan(compileIndex);
    expect(stagedCfgAclIndex).toBeGreaterThan(stagedCfgOpenIndex);
    expect(moveCfgIndex).toBeGreaterThan(stagedCfgAclIndex);
    expect(cfgAclIndex).toBeGreaterThan(moveCfgIndex);
    expect(binAclIndex).toBeGreaterThan(cfgAclIndex);
    // Never write secret config directly over a potentially pre-created `$cfg`.
    expect(script).not.toContain("WriteAllText($cfg");
    // BUILTIN\Users (*S-1-5-32-545) must never be granted access to the service
    // directory, binary, or authorized-client config.
    expect(script).not.toContain("*S-1-5-32-545");
    expect(script).toContain("ReparsePoint");
    expect(script).toContain("New-Service -Name $svc -BinaryPathName ('\"' + $bin + '\"')");
    expect(script).toContain("clientExePath = $clientExe; authToken = $token");
    expect(script).toContain(
      String.raw`$staged = 'C:\ProgramData\Solla Code\ElevationService\SollaElevationService.staging.exe'`,
    );
  });

  it("rejects control characters in installer paths and removes service artifacts on uninstall", () => {
    expect(() =>
      buildWindowsServiceInstallScript({
        sourcePath: "C:\\bad\npath.cs",
        binaryPath: resolveWindowsServiceBinaryTarget(String.raw`C:\ProgramData`),
        configPath: resolveWindowsServiceConfigPath(String.raw`C:\ProgramData`),
        tokenPath: String.raw`C:\Users\me\token`,
        clientExePath: String.raw`C:\Program Files\Solla Code\Solla Code.exe`,
        cscPath: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
        wpfRefDir: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF`,
      }),
    ).toThrow(/control character/i);

    const uninstall = buildWindowsServiceUninstallScript({
      binaryPath: resolveWindowsServiceBinaryTarget(String.raw`C:\ProgramData`),
      configPath: resolveWindowsServiceConfigPath(String.raw`C:\ProgramData`),
    });
    expect(uninstall).toContain("sc.exe stop $svc");
    expect(uninstall).toContain("sc.exe delete $svc");
    expect(uninstall).toContain("Remove-Item -LiteralPath $target -Force");
  });

  it("escapes ASCII and Unicode smart single quotes in elevated PowerShell installer literals", () => {
    const script = buildWindowsServiceInstallScript({
      sourcePath: String.raw`C:\Program Files\Solla Code\SollaElevationService.cs`,
      binaryPath: resolveWindowsServiceBinaryTarget(String.raw`C:\ProgramData`),
      configPath: resolveWindowsServiceConfigPath(String.raw`C:\ProgramData`),
      tokenPath: "C:\\Users\\Alice\u2018\u2019\u201a\u201b's\\token",
      clientExePath: String.raw`C:\Program Files\Solla Code\Solla Code.exe`,
      cscPath: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`,
      wpfRefDir: String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF`,
    });

    expect(script).toContain(
      "$tokenPath = 'C:\\Users\\Alice\u2018\u2018\u2019\u2019\u201a\u201a\u201b\u201b''s\\token'",
    );
  });

  it("loads only valid 64-hex pipe auth tokens from userDataDir", async () => {
    const dir = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-elev-token-"));
    try {
      setWindowsElevationUserDataDir(dir);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBeNull();

      const tokenPath = resolveWindowsElevationPipeTokenPath(dir);
      await NodeFS.promises.writeFile(tokenPath, "too-short", "utf8");
      expect(await getWindowsElevationPipeAuthToken(dir)).toBeNull();

      const validToken = "a".repeat(64);
      await NodeFS.promises.writeFile(tokenPath, `${validToken}\n`, "utf8");
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(validToken);
    } finally {
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("locks the Windows pipe token file ACL before writing secret bytes and fails closed on ACL error", async () => {
    expect(parseWindowsWhoamiSid('"ACME\\alice","S-1-5-21-100-200-300-1001"\r\n')).toBe(
      "S-1-5-21-100-200-300-1001",
    );
    expect(parseWindowsWhoamiSid("malformed output")).toBeNull();

    const dir = await NodeFS.promises.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-elev-token-acl-"),
    );
    const tokenPath = resolveWindowsElevationPipeTokenPath(dir);
    const authToken = "c".repeat(64);
    try {
      const commands: Array<{
        readonly file: string;
        readonly args: ReadonlyArray<string>;
        readonly fileSizeAtCall: number;
      }> = [];
      await writeRestrictedWindowsPipeAuthToken(tokenPath, authToken, {
        applyWindowsAcl: true,
        runCommand: async (file, args) => {
          const currentSize = (await NodeFS.promises.stat(tokenPath)).size;
          commands.push({ file, args, fileSizeAtCall: currentSize });
          if (file === "whoami.exe") {
            return {
              stdout: '"ACME\\alice","S-1-5-21-100-200-300-1001"\r\n',
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      });

      expect(commands).toEqual([
        {
          file: "whoami.exe",
          args: ["/user", "/fo", "csv", "/nh"],
          fileSizeAtCall: 0,
        },
        {
          file: "icacls.exe",
          args: [
            tokenPath,
            "/inheritance:r",
            "/grant:r",
            "*S-1-5-21-100-200-300-1001:F",
            "*S-1-5-18:F",
            "*S-1-5-32-544:F",
          ],
          fileSizeAtCall: 0,
        },
      ]);
      expect(await NodeFS.promises.readFile(tokenPath, "utf8")).toBe(authToken);

      // Fail closed and delete the file if icacls.exe fails.
      await expect(
        writeRestrictedWindowsPipeAuthToken(tokenPath, "d".repeat(64), {
          applyWindowsAcl: true,
          runCommand: async (file) =>
            file === "whoami.exe"
              ? {
                  stdout: '"ACME\\alice","S-1-5-21-100-200-300-1001"\r\n',
                  stderr: "",
                  exitCode: 0,
                }
              : { stdout: "", stderr: "access denied", exitCode: 5 },
        }),
      ).rejects.toThrow(/ACL/i);
      expect(NodeFS.existsSync(tokenPath)).toBe(false);
    } finally {
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves the live Windows pipe token on cancelled/failed UAC reinstall and promotes only after exit 0", async () => {
    const dir = await NodeFS.promises.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-elev-reinstall-"),
    );
    const tokenPath = resolveWindowsElevationPipeTokenPath(dir);
    const originalToken = "e".repeat(64);
    try {
      await NodeFS.promises.writeFile(tokenPath, originalToken, "utf8");
      setWindowsElevationUserDataDir(dir);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(originalToken);

      // 1. Cancelled UAC while old service is still RUNNING must keep original token and report error.
      const cancelledStatus = await installWindowsElevationService(dir, {
        sourcePath: String.raw`C:\Program Files\Solla Code\SollaElevationService.cs`,
        applyWindowsAcl: false,
        runCommand: async (file) => {
          if (file === "powershell.exe") {
            return { stdout: "", stderr: "cancelled", exitCode: 1 };
          }
          return {
            stdout: "SERVICE_NAME: SollaElevationService\n  STATE : 4  RUNNING\n",
            stderr: "",
            exitCode: 0,
          };
        },
      });
      expect(cancelledStatus.windowsServiceDetail).toContain("Could not install");
      expect(await NodeFS.promises.readFile(tokenPath, "utf8")).toBe(originalToken);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(originalToken);
      expect(
        (await NodeFS.promises.readdir(dir)).filter((name) => name.includes(".pending.")),
      ).toEqual([]);

      // 2. Successful elevated reinstall atomically rotates the token and cleans up staging files.
      const installedStatus = await installWindowsElevationService(dir, {
        sourcePath: String.raw`C:\Program Files\Solla Code\SollaElevationService.cs`,
        applyWindowsAcl: false,
        runCommand: async (file) => {
          if (file === "powershell.exe") {
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          return {
            stdout: "SERVICE_NAME: SollaElevationService\n  STATE : 4  RUNNING\n",
            stderr: "",
            exitCode: 0,
          };
        },
      });
      expect(installedStatus.windowsServiceState).toBe("running");
      expect(installedStatus.windowsServiceDetail).toBeUndefined();
      const rotatedToken = (await NodeFS.promises.readFile(tokenPath, "utf8")).trim();
      expect(rotatedToken).toMatch(/^[0-9a-f]{64}$/);
      expect(rotatedToken).not.toBe(originalToken);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(rotatedToken);
      expect(
        (await NodeFS.promises.readdir(dir)).filter((name) => name.includes(".pending.")),
      ).toEqual([]);
    } finally {
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves the live Windows pipe token on cancelled/failed UAC uninstall and deletes it only after uninstall succeeds", async () => {
    const dir = await NodeFS.promises.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-elev-uninstall-"),
    );
    const tokenPath = resolveWindowsElevationPipeTokenPath(dir);
    const liveToken = "f".repeat(64);
    try {
      await NodeFS.promises.writeFile(tokenPath, liveToken, "utf8");
      setWindowsElevationUserDataDir(dir);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(liveToken);

      // 1. Cancelled UAC uninstall while service stays RUNNING must keep token file + cache intact.
      const cancelled = await uninstallWindowsElevationService(dir, {
        runCommand: async (file) =>
          file === "powershell.exe"
            ? { stdout: "", stderr: "cancelled", exitCode: 1 }
            : {
                stdout: "SERVICE_NAME: SollaElevationService\n  STATE : 4  RUNNING\n",
                stderr: "",
                exitCode: 0,
              },
      });
      expect(cancelled.windowsServiceState).toBe("running");
      expect(cancelled.windowsServiceDetail).toContain("Could not uninstall");
      expect(await NodeFS.promises.readFile(tokenPath, "utf8")).toBe(liveToken);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBe(liveToken);

      // 2. Clean uninstall deletes token file and clears cache.
      const uninstalled = await uninstallWindowsElevationService(dir, {
        runCommand: async (file) =>
          file === "powershell.exe"
            ? { stdout: "", stderr: "", exitCode: 0 }
            : {
                stdout: "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:",
                stderr: "",
                exitCode: 1060,
              },
      });
      expect(uninstalled.windowsServiceState).toBe("not-installed");
      expect(NodeFS.existsSync(tokenPath)).toBe(false);
      expect(await getWindowsElevationPipeAuthToken(dir)).toBeNull();
    } finally {
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("verifies SollaElevationService.cs enforces pre-read caller identity, mandatory challenge-response, bounded worker reads, and SHA-256 promptId verification", async () => {
    const sourcePath = NodePath.resolve(
      import.meta.dirname,
      "../../native/windows-elevation-service/SollaElevationService.cs",
    );
    const source = await NodeFS.promises.readFile(sourcePath, "utf8");
    expect(source).toContain("GetNamedPipeClientProcessId");
    expect(source).toContain("QueryFullProcessImageNameW");
    expect(source).toContain("VerifyAuthorizedClientProcess");
    expect(source).toContain("VerifyAuthorizedClientToken");
    expect(source).toContain("FixedTimeEquals");
    expect(source).toContain("MaxConcurrentClients");
    expect(source).toContain("MaxInitialRequestBytes");
    expect(source).toContain("MaxWorkerResponseBytes");
    expect(source).toContain("InitialRequestReadTimeoutMs");
    expect(source).toContain("WorkerInputReadTimeoutMs");
    expect(source).toContain("WinlogonWorkerReadTimeoutMs");
    expect(source).toContain("BoundedPipeLineReader");
    // Worker pipes must use bounded timed reads (never unbounded synchronous StreamReader.ReadLine).
    expect(source).not.toContain("workerReader.ReadLine()");
    expect(source).toContain("workerReader.TryReadLine(MaxWorkerResponseBytes");
    // CaptureElementJpegBase64 must confirm Winlogon both before and after CopyFromScreen.
    const captureFnIdx = source.indexOf("CaptureElementJpegBase64(");
    const copyScreenIdx = source.indexOf("graphics.CopyFromScreen(", captureFnIdx);
    const postWinlogonCheckIdx = source.indexOf(
      "if (!IsWinlogonActive()) return null;",
      copyScreenIdx,
    );
    expect(captureFnIdx).toBeGreaterThan(-1);
    expect(copyScreenIdx).toBeGreaterThan(captureFnIdx);
    expect(postWinlogonCheckIdx).toBeGreaterThan(copyScreenIdx);
    expect(source).toContain('request.Remove("authToken")');
    expect(source).toContain('request.Remove("clientProof")');
    expect(source).toContain("ComputeChallengeProofHex");
    // Mandatory mutual HMAC handshake with no unchallenged plaintext authToken fallback.
    expect(source).toContain('if (initialKind != "challenge")');
    expect(source).not.toContain('request["authToken"]');
    // Deterministic SHA-256 promptId verified before applying UAC responses (no GetHashCode/Math.Abs).
    expect(source).toContain("ComputeUacPromptId(");
    expect(source).toContain("SHA256.Create()");
    expect(source).not.toContain("GetHashCode()");
    expect(source).toContain("ApplyUacResponse(expectedPromptId, decision, secret)");
    expect(source).toContain("string.Equals(activePrompt.PromptId, expectedPromptId");
    // Caller process verification must execute before reading any bytes from the pipe.
    const handleIdx = source.indexOf("HandleClient(NamedPipeServerStream pipe");
    const procCheckIdx = source.indexOf("VerifyAuthorizedClientProcess(", handleIdx);
    const readIdx = source.indexOf("lineReader.TryReadLine(", handleIdx);
    expect(handleIdx).toBeGreaterThan(-1);
    expect(procCheckIdx).toBeGreaterThan(handleIdx);
    expect(readIdx).toBeGreaterThan(procCheckIdx);
  });

  it("authenticates the Windows pipe server via mutual HMAC before sending secrets and caps oversized pipe reads", async () => {
    const dir = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-elev-pipe-"));
    const token = "b".repeat(64);
    const tokenPath = resolveWindowsElevationPipeTokenPath(dir);
    await NodeFS.promises.writeFile(tokenPath, `${token}\n`, "utf8");
    setWindowsElevationUserDataDir(dir);

    const listenOnTempSocket = async (
      name: string,
      onConnection: (socket: NodeNet.Socket) => void,
    ) => {
      const sockPath = NodePath.join(dir, name);
      const server = NodeNet.createServer((socket) => {
        socket.on("error", () => {});
        onConnection(socket);
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      return { server, sockPath };
    };

    try {
      // 1. Fake squatter server returns invalid proof: must NEVER receive authToken or UAC secret.
      const squatterLines: string[] = [];
      const squatter = await listenOnTempSocket("squatter.sock", (socket) => {
        let buf = "";
        socket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          squatterLines.push(buf.slice(0, nl));
          socket.write(
            `${JSON.stringify({ ok: true, serverNonce: "0".repeat(32), serverProof: "f".repeat(64) })}\n`,
          );
        });
      });
      try {
        const squatterReply = await queryWindowsElevationPipe(
          { kind: "respond", promptId: "p1", decision: "approve", secret: "super-secret-password" },
          1_000,
          dir,
          squatter.sockPath,
        );
        expect(squatterReply).toBeNull();
        expect(squatterLines.length).toBe(1);
        expect(squatterLines.join("\n")).not.toContain(token);
        expect(squatterLines.join("\n")).not.toContain("super-secret-password");

        const squatterSession = await connectDefaultWindowsElevatedPipe({
          pipePath: squatter.sockPath,
          userDataDir: dir,
        });
        expect(squatterSession).toBeNull();
      } finally {
        await new Promise<void>((resolve) => squatter.server.close(() => resolve()));
      }

      // 2. Oversized non-newline handshake stream must abort immediately without OOM.
      const flood = await listenOnTempSocket("flood.sock", (socket) => {
        socket.once("data", () => {
          socket.write("x".repeat(32 * 1024));
        });
      });
      try {
        const floodReply = await queryWindowsElevationPipe(
          { kind: "ping" },
          1_000,
          dir,
          flood.sockPath,
        );
        expect(floodReply).toBeNull();
      } finally {
        await new Promise<void>((resolve) => flood.server.close(() => resolve()));
      }

      // 3. Genuine mutual-HMAC server completes challenge and receives clientProof (never raw token).
      const genuineRequests: Record<string, unknown>[] = [];
      const genuine = await listenOnTempSocket("genuine.sock", (socket) => {
        let buf = "";
        let serverNonce = "";
        let clientNonce = "";
        socket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.kind === "challenge") {
              clientNonce = String(msg.clientNonce);
              serverNonce = "1".repeat(32);
              const serverProof = computeWindowsElevationChallengeProof(
                token,
                "solla-elev-server",
                clientNonce,
                serverNonce,
              );
              socket.write(`${JSON.stringify({ ok: true, serverNonce, serverProof })}\n`);
            } else {
              genuineRequests.push(msg);
              const expectedClientProof = computeWindowsElevationChallengeProof(
                token,
                "solla-elev-client",
                clientNonce,
                serverNonce,
              );
              const ok = msg.clientProof === expectedClientProof;
              socket.write(`${JSON.stringify({ ok, ready: true })}\n`);
            }
          }
        });
      });
      try {
        const reply = await queryWindowsElevationPipe(
          { kind: "ping" },
          1_000,
          dir,
          genuine.sockPath,
        );
        expect(reply).toEqual({ ok: true, ready: true });
        expect(genuineRequests[0]?.authToken).toBeUndefined();
        expect(typeof genuineRequests[0]?.clientProof).toBe("string");

        const session = await connectDefaultWindowsElevatedPipe({
          pipePath: genuine.sockPath,
          userDataDir: dir,
        });
        expect(session).not.toBeNull();
        session?.close();
      } finally {
        await new Promise<void>((resolve) => genuine.server.close(() => resolve()));
      }
    } finally {
      await NodeFS.promises.rm(dir, { recursive: true, force: true });
    }
  });
});
