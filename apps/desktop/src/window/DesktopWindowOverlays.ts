import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { withDesktopRelaunchArguments } from "../app/DesktopLifecycle.logic.ts";
import { recordWindowsDesktopShutdown } from "../app/DesktopShutdownDiagnostics.ts";
import { resolveDatabaseCompactionLaunch } from "../backend/databaseCompactionLaunch.ts";
import type * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { getInitialWindowBackgroundColor } from "./DesktopWindowGeometry.ts";
import { attachAuxiliaryWebContentsGuards } from "./DesktopWindowSecurity.ts";
import { SPLASH_LOGO_DATA_URL } from "./splashLogo.ts";

const RECOVERY_RESTART_URL = "solla-recovery://restart";
const RECOVERY_WAIT_URL = "solla-recovery://wait";

/** `reload-failed` and `server-down` come after an automatic reload couldn't bring the page back. */
export type DesktopRecoveryReason = "unresponsive" | "reload-failed" | "server-down";

function recoveryCopy(
  reason: DesktopRecoveryReason,
  displayName: string,
): { readonly title: string; readonly detail: string } {
  switch (reason) {
    case "unresponsive":
      return {
        title: "The window stopped responding",
        detail: `${displayName} may be recovering from heavy memory pressure. You can wait, or restart without losing saved thread history.`,
      };
    case "reload-failed":
      return {
        title: "The window couldn't reload",
        detail: `${displayName} tried several times to bring this window back. Your threads are saved. Restarting ${displayName} resumes active work.`,
      };
    case "server-down":
      return {
        title: "The server isn't running",
        detail: `This window reloads by itself once ${displayName}'s server is back. Your threads are saved. If it stays like this, restart ${displayName}.`,
      };
  }
}

// A self-contained "Connecting to WSL" splash, shown immediately in wsl-only
// mode while the WSL backend (which serves the renderer) cold-boots. Inlined as
// a data URL so it needs no bundled asset and no backend — pure CSS, no JS.
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) =>
    char === "&"
      ? "&amp;"
      : char === "<"
        ? "&lt;"
        : char === ">"
          ? "&gt;"
          : char === '"'
            ? "&quot;"
            : "&#39;",
  );
}

export function buildConnectingSplashDataUrl(
  shouldUseDarkColors: boolean,
  displayName: string,
  // Set when the backend has slow work to do before it answers, such as a
  // database compaction scheduled from Settings, so a long start does not look hung.
  notice?: { readonly label: string; readonly detail: string },
): string {
  const background = getInitialWindowBackgroundColor(shouldUseDarkColors);
  const label = shouldUseDarkColors ? "#9ca3af" : "#6b7280";
  const accent = shouldUseDarkColors ? "#f8fafc" : "#1f2937";
  const track = shouldUseDarkColors ? "rgba(248,250,252,0.18)" : "rgba(31,41,55,0.18)";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>html,body{margin:0;height:100%}body{background:${background};color:${label};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;-webkit-user-select:none;user-select:none;-webkit-app-region:drag}.logo{width:72px;height:72px;border-radius:18px;-webkit-user-drag:none}.spinner{width:26px;height:26px;border:3px solid ${track};border-top-color:${accent};border-radius:50%;animation:spin .8s linear infinite}.label{font-size:13px}.detail{font-size:12px;opacity:.8;max-width:280px;text-align:center;line-height:1.4;margin-top:-10px}@keyframes spin{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.spinner{animation:none}}</style></head><body><img class="logo" src="${SPLASH_LOGO_DATA_URL}" alt=""><div class="spinner"></div><div class="label">${notice === undefined ? `Starting ${escapeHtml(displayName)}…` : escapeHtml(notice.label)}</div>${notice === undefined ? "" : `<div class="detail">${escapeHtml(notice.detail)}</div>`}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function buildRecoveryOverlayDataUrl(
  shouldUseDarkColors: boolean,
  displayName: string,
  reason: DesktopRecoveryReason,
): string {
  const background = shouldUseDarkColors ? "#111113" : "#ffffff";
  const foreground = shouldUseDarkColors ? "#f4f4f5" : "#18181b";
  const muted = shouldUseDarkColors ? "#a1a1aa" : "#71717a";
  const border = shouldUseDarkColors ? "#303036" : "#e4e4e7";
  const accent = "#f5b82e";
  const { title, detail } = recoveryCopy(reason, displayName);
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>html,body{margin:0;height:100%}body{box-sizing:border-box;background:${background};color:${foreground};font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;-webkit-user-select:none;user-select:none}.card{width:100%;box-sizing:border-box}.mark{width:42px;height:42px;border-radius:14px;background:color-mix(in srgb,${accent} 18%,transparent);color:${accent};display:grid;place-items:center;font-size:24px;font-weight:700;margin-bottom:18px}.title{font-size:20px;line-height:1.25;font-weight:700}.detail{color:${muted};font-size:13px;line-height:1.5;margin-top:9px}.actions{display:flex;gap:10px;margin-top:24px}.button{box-sizing:border-box;flex:1;text-align:center;text-decoration:none;border:1px solid ${border};border-radius:12px;padding:11px 14px;color:${foreground};font-size:13px;font-weight:650}.primary{background:${accent};border-color:${accent};color:#231900}</style></head><body><main class="card"><div class="mark">!</div><div class="title">${escapeHtml(title)}</div><div class="detail">${escapeHtml(detail)}</div><div class="actions"><a class="button" href="${RECOVERY_WAIT_URL}">Keep waiting</a><a class="button primary" href="${RECOVERY_RESTART_URL}">Restart ${escapeHtml(displayName)}</a></div></main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export interface DesktopWindowOverlaysDeps {
  readonly environment: Effect.Success<typeof DesktopEnvironment.DesktopEnvironment>;
  readonly electronTheme: Effect.Success<typeof ElectronTheme.ElectronTheme>;
  readonly electronWindow: Effect.Success<typeof ElectronWindow.ElectronWindow>;
  readonly splashWindowRef: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly recoveryWindowRef: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  readonly logWindowInfo: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
  readonly logWindowWarning: (
    message: string,
    annotations?: Record<string, unknown>,
  ) => Effect.Effect<void>;
}

export function makeDesktopWindowOverlays(deps: DesktopWindowOverlaysDeps) {
  const {
    environment,
    electronTheme,
    electronWindow,
    splashWindowRef,
    recoveryWindowRef,
    runPromise,
    logWindowInfo,
    logWindowWarning,
  } = deps;

  let recoveryRestartRequested = false;
  const requestRecoveryRestart = () => {
    if (recoveryRestartRequested) return;
    recoveryRestartRequested = true;
    recordWindowsDesktopShutdown(environment, {
      event: "quit-requested",
      source: "renderer-recovery",
    });
    if (environment.isDevelopment) {
      Electron.app.exit(75);
      return;
    }
    Electron.app.relaunch({
      execPath: process.execPath,
      args: [...withDesktopRelaunchArguments(process.argv.slice(1))],
    });
    // The registered before-quit handler performs a bounded backend drain.
    Electron.app.quit();
  };

  let nativeRecoveryDialogOpen = false;
  const showNativeRecoveryDialog = (
    parent: Electron.BrowserWindow,
    reason: DesktopRecoveryReason,
  ) => {
    if (nativeRecoveryDialogOpen) return;
    nativeRecoveryDialogOpen = true;
    const { title, detail } = recoveryCopy(reason, environment.displayName);
    void Electron.dialog
      .showMessageBox(parent, {
        type: "warning",
        title: `${environment.displayName} recovery`,
        message: title,
        detail,
        buttons: [`Restart ${environment.displayName}`, "Keep waiting"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then((result) => {
        if (result.response === 0) requestRecoveryRestart();
      })
      .catch(() => undefined)
      .finally(() => {
        nativeRecoveryDialogOpen = false;
      });
  };

  let overlayReason: DesktopRecoveryReason | undefined;
  const showRecoveryOverlay = Effect.fn("desktop.window.showRecoveryOverlay")(function* (
    parent: Electron.BrowserWindow,
    reason: DesktopRecoveryReason,
  ) {
    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const loadReason = (recovery: Electron.BrowserWindow) =>
      Effect.tryPromise({
        try: async () => {
          overlayReason = reason;
          try {
            await recovery.loadURL(
              buildRecoveryOverlayDataUrl(shouldUseDarkColors, environment.displayName, reason),
            );
          } catch (cause) {
            // A newer reason takes over the load, which ends this one early.
            if (overlayReason === reason) throw cause;
          }
        },
        catch: (cause) =>
          new ElectronWindow.ElectronWindowOperationError({
            operation: "reveal-window",
            platform: environment.platform,
            windowId: recovery.id,
            channel: null,
            cause,
          }),
      });
    const existing = yield* Ref.get(recoveryWindowRef);
    if (Option.isSome(existing) && !existing.value.isDestroyed()) {
      // What is wrong can change while the message is open.
      if (overlayReason !== reason) yield* loadReason(existing.value);
      existing.value.show();
      existing.value.focus();
      return;
    }

    const recovery = yield* electronWindow.create({
      parent,
      modal: true,
      width: 460,
      height: 300,
      minWidth: 360,
      minHeight: 260,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true,
      backgroundColor: shouldUseDarkColors ? "#111113" : "#ffffff",
      title: `${environment.displayName} recovery`,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    yield* electronWindow.markAuxiliary(recovery);
    yield* Ref.set(recoveryWindowRef, Option.some(recovery));
    recovery.on("closed", () => {
      void runPromise(Ref.set(recoveryWindowRef, Option.none()));
    });
    recovery.once("ready-to-show", () => {
      if (!recovery.isDestroyed()) recovery.show();
    });
    attachAuxiliaryWebContentsGuards(recovery.webContents, {
      onBlockedNavigation: (navigationUrl) => {
        if (navigationUrl === RECOVERY_RESTART_URL) {
          requestRecoveryRestart();
          return;
        }
        if (navigationUrl === RECOVERY_WAIT_URL && !recovery.isDestroyed()) {
          recovery.close();
        }
      },
    });
    yield* loadReason(recovery);
  });

  const dismissConnectingSplash = Effect.gen(function* () {
    const splash = yield* Ref.getAndSet(splashWindowRef, Option.none());
    if (Option.isSome(splash) && !splash.value.isDestroyed()) {
      splash.value.close();
    }
  });

  // currentMainOrFirst / focusedMainOrFirst fall back to "any first window",
  // which during WSL-only boot is the connecting splash. The splash is never
  // registered via setMain, so it must be treated as "no real main window" --
  // otherwise ensureMain/activate/dispatchMenuAction latch onto it and never
  // open (or retry) the real main. That is the failure the pool's swallowed
  // post-readiness window-open error would otherwise strand the user in:
  // splash up, backend ready, no main, and activation only re-reveals splash.
  const withoutSplash = (window: Option.Option<Electron.BrowserWindow>) =>
    Ref.get(splashWindowRef).pipe(
      Effect.map((splash) =>
        Option.isSome(splash) && Option.isSome(window) && window.value === splash.value
          ? Option.none<Electron.BrowserWindow>()
          : window,
      ),
    );

  const showConnectingSplash = Effect.gen(function* () {
    // Only when nothing is shown yet: no real window, no existing splash.
    const existingSplash = yield* Ref.get(splashWindowRef);
    if (Option.isSome(existingSplash)) return;
    const existingWindow = yield* electronWindow.currentMainOrFirst;
    if (Option.isSome(existingWindow)) return;

    const shouldUseDarkColors = yield* electronTheme.shouldUseDarkColors;
    const splash = yield* electronWindow.create({
      width: 360,
      height: 300,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      frame: false,
      center: true,
      show: false,
      skipTaskbar: false,
      backgroundColor: getInitialWindowBackgroundColor(shouldUseDarkColors),
      title: environment.displayName,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // The splash is a transient surface, not the app. Without this tag its
    // dismissal is an ordinary window close, and on Windows a window close
    // quits the app - so revealing the real main window would immediately kill
    // the process that just finished starting.
    yield* electronWindow.markAuxiliary(splash);
    attachAuxiliaryWebContentsGuards(splash.webContents);
    yield* Ref.set(splashWindowRef, Option.some(splash));
    splash.once("closed", () => {
      void runPromise(Ref.set(splashWindowRef, Option.none()));
    });
    splash.once("ready-to-show", () => {
      if (!splash.isDestroyed()) {
        splash.show();
      }
    });
    const compacting =
      resolveDatabaseCompactionLaunch({ stateDir: environment.stateDir, argv: process.argv }) ===
      "compact";
    void splash.loadURL(
      buildConnectingSplashDataUrl(
        shouldUseDarkColors,
        environment.displayName,
        compacting
          ? {
              label: "Compacting the database…",
              detail: `${environment.displayName} opens when it finishes. This can take a few minutes.`,
            }
          : undefined,
      ),
    );
    yield* logWindowInfo("connecting splash shown");
  }).pipe(
    // The splash is best-effort UX — never let it fail startup.
    Effect.catch((error) =>
      logWindowWarning("failed to show connecting splash", { message: error.message }),
    ),
    Effect.withSpan("desktop.window.showConnectingSplash"),
  );

  const closeRecoveryOverlay = Ref.getAndSet(recoveryWindowRef, Option.none()).pipe(
    Effect.tap((recovery) =>
      Option.isSome(recovery) && !recovery.value.isDestroyed()
        ? Effect.sync(() => recovery.value.close())
        : Effect.void,
    ),
    Effect.asVoid,
  );

  return {
    showNativeRecoveryDialog,
    showRecoveryOverlay,
    closeRecoveryOverlay,
    dismissConnectingSplash,
    withoutSplash,
    showConnectingSplash,
  };
}
