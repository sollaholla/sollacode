// @effect-diagnostics nodeBuiltinImport:off - Interactive macOS audio muting uses async execFile; process exit restoration requires synchronous execFileSync.
// @effect-diagnostics globalTimers:off - A short unref'ed safety timer restores audio if the renderer disappears.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

const APPLE_SCRIPT_PATH = "/usr/bin/osascript";
const APPLE_SCRIPT_TIMEOUT_MS = 2_000;
const MAX_RECORDING_MUTE_MS = 125_000;

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

type RunAppleScriptAsync = (script: string) => Promise<string>;
type RunAppleScriptSync = (script: string) => string;

export interface SystemAudioMuteController {
  readonly setCaptureActive: (
    owner: VoiceCaptureAudioMuteOwner,
    active: boolean,
  ) => Promise<boolean>;
  readonly restoreAll: () => Promise<boolean>;
  /** Synchronous best-effort restore for `process.once("exit")`, where async I/O cannot run. */
  readonly restoreAllSync: () => boolean;
}

export type VoiceCaptureAudioMuteOwner = "dictation" | "orchestrator";

export function makeSystemAudioMuteController(input: {
  readonly platform: NodeJS.Platform;
  readonly runAppleScript?: RunAppleScriptAsync;
  readonly runAppleScriptSync?: RunAppleScriptSync;
  readonly scheduleSafetyRestore?: (restore: () => void) => () => void;
}): SystemAudioMuteController {
  const platform = input.platform;
  const runAppleScript: RunAppleScriptAsync =
    input.runAppleScript ??
    (async (script: string) => {
      const { stdout } = await execFileAsync(APPLE_SCRIPT_PATH, ["-e", script], {
        encoding: "utf8",
        timeout: APPLE_SCRIPT_TIMEOUT_MS,
      });
      return stdout;
    });
  const runAppleScriptSync: RunAppleScriptSync =
    input.runAppleScriptSync ??
    ((script: string) =>
      NodeChildProcess.execFileSync(APPLE_SCRIPT_PATH, ["-e", script], {
        encoding: "utf8",
        timeout: APPLE_SCRIPT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      }));
  const scheduleSafetyRestore =
    input.scheduleSafetyRestore ??
    ((restore: () => void) => {
      const timeout = setTimeout(restore, MAX_RECORDING_MUTE_MS);
      timeout.unref();
      return () => clearTimeout(timeout);
    });

  let originalMuted: boolean | null = null;
  let cancelSafetyRestore: (() => void) | null = null;
  const activeOwners = new Set<VoiceCaptureAudioMuteOwner>();
  let pendingOperation: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = pendingOperation.then(operation, operation);
    pendingOperation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const restoreAsync = async (): Promise<boolean> => {
    activeOwners.clear();
    if (originalMuted === null) return platform === "darwin";
    const shouldRemainMuted = originalMuted;
    originalMuted = null;
    cancelSafetyRestore?.();
    cancelSafetyRestore = null;
    try {
      if (!shouldRemainMuted) {
        await runAppleScript("set volume output muted false");
      }
      return true;
    } catch {
      return false;
    }
  };

  const restoreSync = (): boolean => {
    activeOwners.clear();
    if (originalMuted === null) return platform === "darwin";
    const shouldRemainMuted = originalMuted;
    originalMuted = null;
    cancelSafetyRestore?.();
    cancelSafetyRestore = null;
    try {
      if (!shouldRemainMuted) {
        runAppleScriptSync("set volume output muted false");
      }
      return true;
    } catch {
      return false;
    }
  };

  return {
    setCaptureActive(owner, active) {
      if (platform !== "darwin") return Promise.resolve(false);
      return enqueue(async () => {
        if (!active) {
          activeOwners.delete(owner);
          return activeOwners.size > 0 || (await restoreAsync());
        }
        if (activeOwners.has(owner)) return true;
        activeOwners.add(owner);
        if (originalMuted !== null) return true;

        let wasMuted = false;
        try {
          wasMuted =
            (await runAppleScript("output muted of (get volume settings)")).trim() === "true";
          if (!wasMuted) {
            await runAppleScript("set volume output muted true");
          }
          originalMuted = wasMuted;
          cancelSafetyRestore = scheduleSafetyRestore(() => {
            void enqueue(restoreAsync);
          });
          return true;
        } catch {
          activeOwners.delete(owner);
          if (!wasMuted) {
            try {
              await runAppleScript("set volume output muted false");
            } catch {
              // Best effort: audio muting must never prevent microphone capture.
            }
          }
          originalMuted = null;
          return false;
        }
      });
    },
    restoreAll: () => enqueue(restoreAsync),
    restoreAllSync: restoreSync,
  };
}

let systemAudioMuteController: SystemAudioMuteController | null = null;

process.once("exit", () => {
  systemAudioMuteController?.restoreAllSync();
});

export function setVoiceCaptureSystemAudioMuted(
  platform: NodeJS.Platform,
  owner: VoiceCaptureAudioMuteOwner,
  muted: boolean,
): Promise<boolean> {
  systemAudioMuteController ??= makeSystemAudioMuteController({ platform });
  return systemAudioMuteController.setCaptureActive(owner, muted);
}
