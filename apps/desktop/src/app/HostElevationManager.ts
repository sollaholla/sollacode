// @effect-diagnostics globalTimers:off globalDate:off - The host-owned preference expires by wall time, including time spent asleep.
import type {
  DesktopHostElevationApplyInput,
  DesktopHostElevationApplyResult,
  DesktopHostElevationDetectedPrompt,
  DesktopHostElevationStatus,
} from "@t3tools/contracts";

import {
  MACOS_AUTH_WINDOW_PROBE_SCRIPT,
  MACOS_DIALOG_BUTTONS_SCRIPT,
  MACOS_PRESS_DIALOG_BUTTON_SCRIPT,
  buildMacosDetectedPrompt,
  defaultMacosLoginKeychainPath,
  macosDialogControl,
  parseMacosAuthWindowProbeOutput,
  parseMacosDialogButtonsOutput,
  probeMacosAuthWindow,
  unlockMacosLoginKeychain,
  type MacosDetectedAuthWindow,
  type MacosDialogControl,
} from "./hostElevationMacos.ts";
import {
  WINDOWS_ELEVATION_CONFIG_FILENAME,
  WINDOWS_ELEVATION_PIPE_PATH,
  WINDOWS_ELEVATION_PIPE_TOKEN_FILENAME,
  WINDOWS_ELEVATION_SERVICE_NAME,
  applyWindowsElevationPromptResponse,
  buildWindowsServiceInstallScript,
  buildWindowsServiceUninstallScript,
  captureWindowsSecureDesktopFrame,
  getWindowsElevationPipeAuthToken,
  getWindowsElevationStatus,
  installWindowsElevationService,
  parseWindowsScQueryState,
  pollWindowsElevationPrompt,
  resolveWindowsElevationPipeTokenPath,
  resolveWindowsServiceBinaryTarget,
  resolveWindowsServiceConfigPath,
  resolveWindowsServiceDirectory,
  setWindowsElevationUserDataDir,
  uninstallWindowsElevationService,
  type WindowsSecureDesktopCaptureOptions,
  type WindowsSecureDesktopCaptureResult,
  type WindowsServiceInstallScriptOptions,
} from "./hostElevationWindows.ts";

export {
  MACOS_AUTH_WINDOW_PROBE_SCRIPT,
  MACOS_DIALOG_BUTTONS_SCRIPT,
  MACOS_PRESS_DIALOG_BUTTON_SCRIPT,
  WINDOWS_ELEVATION_CONFIG_FILENAME,
  WINDOWS_ELEVATION_PIPE_PATH,
  WINDOWS_ELEVATION_PIPE_TOKEN_FILENAME,
  WINDOWS_ELEVATION_SERVICE_NAME,
  buildMacosDetectedPrompt,
  buildWindowsServiceInstallScript,
  buildWindowsServiceUninstallScript,
  captureWindowsSecureDesktopFrame,
  defaultMacosLoginKeychainPath,
  getWindowsElevationPipeAuthToken,
  parseMacosAuthWindowProbeOutput,
  parseMacosDialogButtonsOutput,
  parseWindowsScQueryState,
  resolveWindowsElevationPipeTokenPath,
  resolveWindowsServiceBinaryTarget,
  resolveWindowsServiceConfigPath,
  resolveWindowsServiceDirectory,
  setWindowsElevationUserDataDir,
  unlockMacosLoginKeychain,
  type MacosDetectedAuthWindow,
  type MacosDialogControl,
  type WindowsSecureDesktopCaptureOptions,
  type WindowsSecureDesktopCaptureResult,
  type WindowsServiceInstallScriptOptions,
};

function normalizePlatform(platform: NodeJS.Platform): DesktopHostElevationStatus["platform"] {
  if (platform === "darwin" || platform === "win32" || platform === "linux") return platform;
  return "other";
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class HostElevationManager {
  private readonly platform: NodeJS.Platform;
  private readonly userDataDir: string;
  private readonly probeMacos: typeof probeMacosAuthWindow;
  private readonly unlockMacos: typeof unlockMacosLoginKeychain;
  private readonly macosDialog: MacosDialogControl;
  /** Buttons and picture of the open Privacy dialog, read once per dialog. */
  private macosDialogDetails:
    | {
        readonly promptId: string;
        readonly choices: ReadonlyArray<string>;
        readonly image: Awaited<ReturnType<MacosDialogControl["capture"]>>;
      }
    | undefined;
  private macosPoll: Promise<DesktopHostElevationDetectedPrompt | null> | undefined;
  private macosPrompt: DesktopHostElevationDetectedPrompt | null = null;
  private snoozedUntil = 0;
  private keychainPreferenceRevision = 0;
  private rememberedPassword:
    | { readonly secret: Buffer; readonly expiresAt: number; readonly timer: NodeJS.Timeout }
    | undefined;

  constructor(options: {
    readonly platform: NodeJS.Platform;
    readonly userDataDir: string;
    readonly probeMacos?: typeof probeMacosAuthWindow;
    readonly unlockMacos?: typeof unlockMacosLoginKeychain;
    readonly macosDialog?: MacosDialogControl;
  }) {
    this.platform = options.platform;
    this.userDataDir = options.userDataDir;
    setWindowsElevationUserDataDir(options.userDataDir);
    this.probeMacos = options.probeMacos ?? probeMacosAuthWindow;
    this.unlockMacos = options.unlockMacos ?? unlockMacosLoginKeychain;
    this.macosDialog = options.macosDialog ?? macosDialogControl;
  }

  async getStatus(): Promise<DesktopHostElevationStatus> {
    const platform = normalizePlatform(this.platform);
    if (this.platform !== "win32") {
      return {
        platform,
        windowsServiceState: "unsupported",
        macosKeychainUnlockSupported: this.platform === "darwin",
        sudoAskpassSupported: this.platform === "darwin" || this.platform === "linux",
      };
    }
    return getWindowsElevationStatus();
  }

  async installWindowsService(): Promise<DesktopHostElevationStatus> {
    if (this.platform !== "win32") return this.getStatus();
    return installWindowsElevationService(this.userDataDir);
  }

  async uninstallWindowsService(): Promise<DesktopHostElevationStatus> {
    if (this.platform !== "win32") return this.getStatus();
    return uninstallWindowsElevationService(this.userDataDir);
  }

  async pollPrompt(enabled = true): Promise<DesktopHostElevationDetectedPrompt | null> {
    if (!enabled) {
      this.keychainPreferenceRevision += 1;
      this.macosPrompt = null;
      this.snoozedUntil = 0;
      this.forgetKeychainPassword();
      return null;
    }
    if (this.platform === "win32") {
      return pollWindowsElevationPrompt(this.userDataDir);
    }

    if (this.platform === "darwin") {
      this.macosPoll ??= this.pollMacosPrompt().finally(() => {
        this.macosPoll = undefined;
      });
      return this.macosPoll;
    }

    return null;
  }

  private forgetKeychainPassword(): void {
    const remembered = this.rememberedPassword;
    if (!remembered) return;
    this.rememberedPassword = undefined;
    clearTimeout(remembered.timer);
    remembered.secret.fill(0);
  }

  private async pollMacosPrompt(): Promise<DesktopHostElevationDetectedPrompt | null> {
    const revision = this.keychainPreferenceRevision;
    const window = await this.probeMacos();
    if (revision !== this.keychainPreferenceRevision) return null;
    let prompt = window ? buildMacosDetectedPrompt(window) : null;
    // A titleless SecurityAgent window can remain visible after a successful
    // unlock. Keep its classification until that particular window closes.
    if (
      prompt?.kind === "macos-os-auth" &&
      !prompt.macosPrivacyPrompt &&
      this.macosPrompt?.kind === "macos-keychain" &&
      this.macosPrompt.promptId === prompt.promptId
    ) {
      prompt = this.macosPrompt;
    }
    if (prompt?.macosPrivacyPrompt && window?.pid !== undefined) {
      prompt = await this.withMacosDialogButtons(prompt, window.pid, window.windowNumber);
    } else if (!prompt?.macosPrivacyPrompt) {
      this.macosDialogDetails = undefined;
    }
    this.macosPrompt = prompt;
    if (prompt?.kind !== "macos-keychain") return prompt;

    const now = Date.now();
    if (now < this.snoozedUntil) return null;
    if (this.rememberedPassword && now >= this.rememberedPassword.expiresAt) {
      this.forgetKeychainPassword();
    }
    const remembered = this.rememberedPassword;
    if (remembered && window?.loginKeychainLocked === true) {
      const result = await this.unlockMacos(remembered.secret.toString("utf8"));
      if (revision !== this.keychainPreferenceRevision) return null;
      if (result.applied) return null;
      if (this.rememberedPassword === remembered) this.forgetKeychainPassword();
    }
    return prompt;
  }

  /**
   * A Privacy dialog's own buttons and picture, so the person can answer it
   * from any device. Read once per dialog; a dialog whose buttons cannot be
   * read stays a notice to answer on the Mac.
   */
  private async withMacosDialogButtons(
    prompt: DesktopHostElevationDetectedPrompt,
    pid: number,
    windowNumber: number,
  ): Promise<DesktopHostElevationDetectedPrompt> {
    let details = this.macosDialogDetails;
    if (details?.promptId !== prompt.promptId) {
      const [choices, image] = await Promise.all([
        this.macosDialog.readButtons(pid).catch(() => []),
        this.macosDialog.capture(windowNumber).catch(() => null),
      ]);
      details = { promptId: prompt.promptId, choices, image };
      this.macosDialogDetails = details;
    }
    const [firstChoice, ...otherChoices] = details.choices;
    if (firstChoice === undefined) return prompt;
    return {
      ...prompt,
      message:
        "Choose an answer here and Solla presses that button in the dialog on the Mac, or answer it on the Mac.",
      nativeChoices: [firstChoice, ...otherChoices],
      ...(details.image
        ? { promptImageBase64: details.image.base64, promptImageMimeType: details.image.mimeType }
        : {}),
    };
  }

  /**
   * Presses one of the open dialog's own buttons, then confirms the dialog
   * actually closed. Only a button read from this same dialog is pressed.
   */
  private async pressMacosDialogButton(
    promptId: string,
    choice: string,
  ): Promise<DesktopHostElevationApplyResult> {
    const window = this.platform === "darwin" ? await this.probeMacos() : null;
    const details = this.macosDialogDetails;
    if (
      !window ||
      window.pid === undefined ||
      buildMacosDetectedPrompt(window).promptId !== promptId ||
      details?.promptId !== promptId
    ) {
      return { applied: false, detail: "This dialog is no longer open on the Mac." };
    }
    if (!details.choices.includes(choice)) {
      return { applied: false, detail: "That button is not on this dialog." };
    }
    if (!(await this.macosDialog.pressButton(window.pid, choice).catch(() => false))) {
      return {
        applied: false,
        detail: `Could not press “${choice}”. Answer the dialog on the Mac.`,
      };
    }
    for (let check = 0; check < 8; check += 1) {
      await sleep(250);
      const next = await this.probeMacos().catch(() => window);
      if (!next || buildMacosDetectedPrompt(next).promptId !== promptId) {
        return { applied: true, detail: `Pressed “${choice}” on the Mac.` };
      }
    }
    return {
      applied: false,
      detail: `Pressed “${choice}”, but the dialog is still open on the Mac.`,
    };
  }

  async applyPromptResponse(
    input: DesktopHostElevationApplyInput,
  ): Promise<DesktopHostElevationApplyResult> {
    if (input.nativeChoice !== undefined) {
      return this.pressMacosDialogButton(input.promptId, input.nativeChoice);
    }
    const preference = input.keychainPreference;
    if (preference) {
      if (
        this.platform !== "darwin" ||
        input.kind !== "macos-keychain" ||
        this.macosPrompt?.kind !== "macos-keychain" ||
        this.macosPrompt.promptId !== input.promptId
      ) {
        return { applied: false, detail: "This login keychain prompt is no longer active." };
      }
      if (preference.mode === "dismiss") {
        if (input.decision !== "deny" || input.secret || input.action) return { applied: false };
        this.keychainPreferenceRevision += 1;
        this.forgetKeychainPassword();
        this.snoozedUntil = Date.now() + preference.minutes * 60_000;
        return { applied: true };
      }
      if (input.decision !== "approve" || input.action !== "unlock-keychain" || !input.secret) {
        return { applied: false, detail: "Enter your macOS login password to enable auto-unlock." };
      }
    }

    if (input.kind === "windows-uac" && this.platform === "win32") {
      return applyWindowsElevationPromptResponse(input, this.userDataDir);
    }

    if (
      this.platform === "darwin" &&
      input.decision === "approve" &&
      (input.kind === "macos-keychain" || input.action === "unlock-keychain")
    ) {
      const revisionBeforeProbe = this.keychainPreferenceRevision;
      const window = await this.probeMacos();
      const active = window ? buildMacosDetectedPrompt(window) : null;
      if (
        revisionBeforeProbe !== this.keychainPreferenceRevision ||
        active?.promptId !== input.promptId ||
        !active.canUnlockKeychainFallback
      ) {
        return { applied: false, detail: "This macOS authentication prompt is no longer active." };
      }
      this.forgetKeychainPassword();
      const revision = ++this.keychainPreferenceRevision;
      const secret = input.secret ?? "";
      const result = await this.unlockMacos(secret);
      if (
        result.applied &&
        preference?.mode === "remember" &&
        revision === this.keychainPreferenceRevision
      ) {
        const durationMs = preference.minutes * 60_000;
        const timer = setTimeout(() => this.forgetKeychainPassword(), durationMs).unref();
        this.rememberedPassword = {
          secret: Buffer.from(secret, "utf8"),
          expiresAt: Date.now() + durationMs,
          timer,
        };
      }
      return result;
    }

    return { applied: input.decision === "deny" };
  }
}
