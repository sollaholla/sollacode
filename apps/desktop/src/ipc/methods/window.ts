import * as NodeCrypto from "node:crypto";

import {
  ContextMenuItemSchema,
  DesktopAppBrandingSchema,
  DesktopComposerClipboardInputSchema,
  DesktopEnvironmentBootstrapSchema,
  DesktopThemeSchema,
  PickFolderOptionsSchema,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts";
import {
  EXECUTABLE_HEADER_SNIFF_BYTES,
  hasExecutableBinaryHeader,
  hasGitMetadataSegment,
  hasShellExecutableExtension,
  isHardDeniedSensitiveHostPath,
  isPathWithinCanonicalRoot,
  isUncPath,
} from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopAssets from "../../app/DesktopAssets.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { setVoiceCaptureSystemAudioMuted as setSystemAudioMutedForVoiceCapture } from "../../app/SystemAudioMute.ts";
import * as DesktopWslBackend from "../../wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "../../wsl/DesktopWslEnvironment.ts";
import * as ElectronDialog from "../../electron/ElectronDialog.ts";
import * as ElectronMenu from "../../electron/ElectronMenu.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronTheme from "../../electron/ElectronTheme.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import {
  extractDistroFromUncPath,
  resolveWslPickFolderDefaultPath,
  wslUncPathToLinuxPath,
} from "../../wsl/wslPathParsing.ts";

const ContextMenuPosition = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

const ContextMenuInput = Schema.Struct({
  items: Schema.Array(ContextMenuItemSchema),
  position: Schema.optionalKey(ContextMenuPosition),
});

const MAX_THREAD_EXPORT_JSON_CHARS = 64 * 1024 * 1024;

const ThreadExportWriteInput = Schema.Struct({
  filename: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(180),
    Schema.isPattern(/^[^/\\:]+\.json$/i),
  ),
  contents: Schema.String.check(Schema.isMaxLength(MAX_THREAD_EXPORT_JSON_CHARS)),
});

function toWebSocketBaseUrl(httpBaseUrl: URL): string {
  const url = new URL(httpBaseUrl.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export const getAppBranding = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_APP_BRANDING_CHANNEL,
  result: Schema.NullOr(DesktopAppBrandingSchema),
  handler: Effect.fn("desktop.ipc.window.getAppBranding")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment.branding;
  }),
});

export const getWindowFullscreenState = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.getWindowFullscreenState")(function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.currentMainOrFirst;
    return Option.isSome(window) && window.value.isFullScreen();
  }),
});

const collectLocalEnvironmentBootstraps = Effect.fn(
  "desktop.ipc.window.collectLocalEnvironmentBootstraps",
)(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const instances = yield* pool.list;
  const bootstraps: DesktopEnvironmentBootstrap[] = [];
  for (const instance of instances) {
    const isPrimary = instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID;
    const config = yield* instance.currentConfig;
    const snapshot = yield* instance.snapshot;
    // A secondary backend (e.g. a parallel WSL backend) that hasn't produced
    // a config yet (mid-registration, before its first start cycle) or that
    // is retrying a *transient* preflight failure (WSL VM still booting, a
    // not-yet-built linux server entry) is not listening on a port. We
    // surface it as a *pending* bootstrap (null endpoints, no token) so the
    // renderer can show a "Connecting…" indicator while it retries — null
    // endpoints keep the renderer from dialing the dead port, avoiding the
    // needless /api/auth/bootstrap/bearer error cycles a real endpoint would
    // trigger.
    if (Option.isNone(config) || Option.isSome(config.value.preflightFailure)) {
      // Skip the primary (same-origin, no "connecting" affordance) and skip a
      // secondary whose preflight failed *fatally* (no node, wrong version,
      // missing build tools): it has stopped retrying, so an indefinite
      // "Connecting…" would be misleading — its error is surfaced by the
      // WSL-state UI instead.
      const fatalPreflight =
        Option.isSome(config) &&
        Option.isSome(config.value.preflightFailure) &&
        config.value.preflightFailure.value.fatal;
      const stoppedPreflight =
        Option.isSome(config) &&
        Option.isSome(config.value.preflightFailure) &&
        (!snapshot.desiredRunning || !snapshot.restartScheduled);
      if (isPrimary || fatalPreflight || stoppedPreflight) continue;
      bootstraps.push({
        id: instance.id,
        label: yield* instance.label,
        runningDistro: null,
        httpBaseUrl: null,
        wsBaseUrl: null,
      });
      continue;
    }
    const { bootstrap, httpBaseUrl } = config.value;
    const runningDistro = config.value.runningDistro ?? null;
    bootstraps.push({
      id: instance.id,
      label: runningDistro === null ? yield* instance.label : `WSL (${runningDistro})`,
      runningDistro,
      httpBaseUrl: httpBaseUrl.href,
      wsBaseUrl: toWebSocketBaseUrl(httpBaseUrl),
      ...(bootstrap.desktopBootstrapToken
        ? { bootstrapToken: bootstrap.desktopBootstrapToken }
        : {}),
    });
  }
  return bootstraps;
});

export const getLocalEnvironmentBootstraps = DesktopIpc.makeSyncIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL,
  result: Schema.Array(DesktopEnvironmentBootstrapSchema),
  handler: collectLocalEnvironmentBootstraps,
});

export const getLocalEnvironmentBootstrapsAsync = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL,
  payload: Schema.Undefined,
  result: Schema.Array(DesktopEnvironmentBootstrapSchema),
  handler: () => collectLocalEnvironmentBootstraps(),
});

// Pull the distro selection out of a backend instance id like
// "wsl:ubuntu". Returns null for "wsl:default", which is the sentinel
// for "track the user's WSL default distro" and maps to the
// wslEnv-derived default at picker time.
function extractWslDistroFromEnvironmentId(envId: string): string | null {
  if (!envId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX)) {
    return null;
  }
  const suffix = envId.slice(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX.length);
  return suffix === "default" || suffix.length === 0 ? null : suffix;
}

export const getLocalEnvironmentBearerToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.getLocalEnvironmentBearerToken")(function* () {
    const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
    return yield* localAuth.getBearerToken;
  }),
});

export const pickFolder = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PICK_FOLDER_CHANNEL,
  payload: Schema.UndefinedOr(PickFolderOptionsSchema),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.pickFolder")(function* (options) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const wslEnvironment = yield* DesktopWslEnvironment.DesktopWslEnvironment;
    // Three picker modes:
    //   - targetEnvironmentId omitted: default to the primary picker. Keeps
    //     the historical behavior unchanged for users who never enabled the
    //     WSL backend, and is what unfamiliar callers should get out of the
    //     box.
    //   - targetEnvironmentId starts with "wsl:": route to the WSL picker
    //     using the distro encoded in the id (or the user's selected
    //     wslDistro when the id is the "wsl:default" sentinel).
    //   - anything else (incl. PRIMARY_LOCAL_ENVIRONMENT_ID): primary picker.
    const targetId = options?.targetEnvironmentId;
    const wslDistroFromTarget =
      targetId !== undefined && targetId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX)
        ? extractWslDistroFromEnvironmentId(targetId)
        : null;
    const useWsl =
      targetId !== undefined &&
      targetId !== PRIMARY_LOCAL_ENVIRONMENT_ID &&
      targetId.startsWith(DesktopWslBackend.WSL_INSTANCE_ID_PREFIX);
    const settings = yield* appSettings.get;
    // Fall back to the persisted wslDistro when the id is the
    // "wsl:default" sentinel; the orchestrator uses the same fallback
    // for the actual backend.
    const wslDistro = useWsl ? (wslDistroFromTarget ?? settings.wslDistro) : null;
    const defaultPath = useWsl
      ? Option.fromNullishOr(
          resolveWslPickFolderDefaultPath(
            options,
            { distro: wslDistro },
            yield* wslEnvironment.listDistros,
            Option.getOrNull(yield* wslEnvironment.getUserHome(wslDistro)),
          ),
        )
      : environment.resolvePickFolderDefaultPath(options);
    const selectedPath = yield* dialog.pickFolder({
      owner: yield* electronWindow.focusedMainOrFirst,
      defaultPath,
    });
    if (Option.isNone(selectedPath)) {
      return null;
    }
    if (!useWsl) {
      return selectedPath.value;
    }

    const linuxUncPath = wslUncPathToLinuxPath(selectedPath.value);
    if (linuxUncPath !== null) {
      return linuxUncPath;
    }

    const converted = yield* wslEnvironment.windowsToWslPath(
      extractDistroFromUncPath(selectedPath.value) ?? wslDistro,
      selectedPath.value,
    );
    return Option.getOrElse(converted, () => selectedPath.value);
  }),
});

export const confirm = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONFIRM_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.confirm")(function* (message) {
    const dialog = yield* ElectronDialog.ElectronDialog;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    return yield* electronWindow.focusedMainOrFirst.pipe(
      Effect.flatMap((owner) => dialog.confirm({ owner, message })),
    );
  }),
});

export const setTheme = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_THEME_CHANNEL,
  payload: DesktopThemeSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.window.setTheme")(function* (theme) {
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    yield* electronTheme.setSource(theme);
  }),
});

export const showContextMenu = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONTEXT_MENU_CHANNEL,
  payload: ContextMenuInput,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.window.showContextMenu")(function* (input) {
    const electronMenu = yield* ElectronMenu.ElectronMenu;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.focusedMainOrFirst;
    if (Option.isNone(window)) {
      return null;
    }

    const selectedItemId = yield* electronMenu.showContextMenu({
      window: window.value,
      items: input.items,
      position: Option.fromNullishOr(input.position),
    });
    return Option.getOrNull(selectedItemId);
  }),
});

export const openExternal = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_EXTERNAL_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.openExternal")(function* (url) {
    const shell = yield* ElectronShell.ElectronShell;
    return yield* shell.openExternal(url);
  }),
});

export const saveThreadExportJson = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SAVE_THREAD_EXPORT_JSON_CHANNEL,
  payload: ThreadExportWriteInput,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.saveThreadExportJson")(function* (input) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const downloadsDirectory = yield* Effect.sync(() => Electron.app.getPath("downloads"));
    const exportDirectory = path.join(downloadsDirectory, "Solla Code Exports");
    yield* fileSystem.makeDirectory(exportDirectory, { recursive: true });

    const stem = input.filename.slice(0, -".json".length);
    let outputPath = path.join(exportDirectory, input.filename);
    let suffix = 2;
    while (yield* fileSystem.exists(outputPath)) {
      outputPath = path.join(exportDirectory, `${stem}-${suffix}.json`);
      suffix += 1;
    }

    const temporaryPath = `${outputPath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
    return yield* Effect.gen(function* () {
      yield* fileSystem.writeFileString(temporaryPath, `${input.contents}\n`);
      yield* fileSystem.rename(temporaryPath, outputPath);
      return outputPath;
    }).pipe(Effect.onError(() => fileSystem.remove(temporaryPath).pipe(Effect.ignore)));
  }),
});

const isSensitiveDesktopPath = Effect.fn("desktop.ipc.window.isSensitiveDesktopPath")(function* (
  canonicalPath: string,
  options?: { readonly allowBrowserDownloads?: boolean },
) {
  if (hasGitMetadataSegment(canonicalPath)) {
    return true;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const canonicalHomeDir = yield* fileSystem
    .realPath(environment.homeDirectory)
    .pipe(Effect.orElseSucceed(() => environment.homeDirectory));
  const canonicalBaseDir = yield* fileSystem
    .realPath(environment.baseDir)
    .pipe(Effect.orElseSucceed(() => environment.baseDir));
  const canonicalStateDir = yield* fileSystem
    .realPath(environment.stateDir)
    .pipe(Effect.orElseSucceed(() => environment.stateDir));

  if (options?.allowBrowserDownloads && environment.browserArtifactsDir) {
    const path = yield* Path.Path;
    const downloadsDir = path.join(environment.browserArtifactsDir, "downloads");
    const canonicalDownloadsDir = yield* fileSystem
      .realPath(downloadsDir)
      .pipe(Effect.orElseSucceed(() => downloadsDir));
    if (
      isPathWithinCanonicalRoot(canonicalPath, canonicalDownloadsDir, { caseInsensitive: true })
    ) {
      return false;
    }
  }

  return isHardDeniedSensitiveHostPath(canonicalPath, {
    homeDir: canonicalHomeDir,
    baseDir: canonicalBaseDir,
    stateDir: canonicalStateDir,
  });
});

export const revealFile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_FILE_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.revealFile")(function* (requestedPath) {
    if (isUncPath(requestedPath) || hasGitMetadataSegment(requestedPath)) return false;
    const path = yield* Path.Path;
    if (!path.isAbsolute(requestedPath)) return false;
    const fileSystem = yield* FileSystem.FileSystem;
    if (!(yield* fileSystem.exists(requestedPath))) return false;
    const canonicalPath = yield* fileSystem
      .realPath(requestedPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (canonicalPath === null || isUncPath(canonicalPath)) return false;
    if (yield* isSensitiveDesktopPath(canonicalPath, { allowBrowserDownloads: true })) {
      return false;
    }
    const electronShell = yield* ElectronShell.ElectronShell;
    yield* electronShell.revealFile(canonicalPath);
    return true;
  }),
});

/**
 * Open a file with the system's default application.
 *
 * Answers a reason string rather than a bare false: "no application is
 * registered for .foo" and "the file is gone" need different words in front of
 * the user, and Electron already distinguishes them.
 */
export const openPath = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_PATH_CHANNEL,
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.window.openPath")(function* (requestedPath) {
    if (isUncPath(requestedPath)) {
      return "Network UNC paths cannot be opened directly.";
    }
    if (hasGitMetadataSegment(requestedPath)) {
      return "Opening sensitive system or credential files is not allowed.";
    }
    const path = yield* Path.Path;
    if (!path.isAbsolute(requestedPath)) return "That path is not absolute.";
    const fileSystem = yield* FileSystem.FileSystem;
    if (!(yield* fileSystem.exists(requestedPath))) {
      return "The file no longer exists on this computer.";
    }
    const canonicalPath = yield* fileSystem
      .realPath(requestedPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (canonicalPath === null) {
      return "Could not resolve the file path safely.";
    }
    if (isUncPath(canonicalPath)) {
      return "Network UNC paths cannot be opened directly.";
    }
    if (yield* isSensitiveDesktopPath(canonicalPath, { allowBrowserDownloads: true })) {
      return "Opening sensitive system or credential files is not allowed.";
    }

    if (hasShellExecutableExtension(requestedPath) || hasShellExecutableExtension(canonicalPath)) {
      return "Executable files must be launched through the reviewed execution prompt rather than opened directly.";
    }

    const stat = yield* fileSystem.stat(canonicalPath).pipe(Effect.orElseSucceed(() => null));
    if (stat === null) {
      return "Could not inspect the file before opening.";
    }
    if (stat.type === "File") {
      const head = yield* Effect.scoped(
        fileSystem.open(canonicalPath, { flag: "r" }).pipe(
          Effect.flatMap((file) => file.readAlloc(FileSystem.Size(EXECUTABLE_HEADER_SNIFF_BYTES))),
          Effect.map((chunk) => Option.getOrElse(chunk, () => new Uint8Array())),
          Effect.orElseSucceed(() => null),
        ),
      );
      if (head === null) {
        return "Could not inspect the file header before opening.";
      }
      if (hasExecutableBinaryHeader(head, stat.mode)) {
        return "Executable files must be launched through the reviewed execution prompt rather than opened directly.";
      }
    }

    const electronShell = yield* ElectronShell.ElectronShell;
    return yield* electronShell.openPath(canonicalPath);
  }),
});

export const writeComposerClipboard = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.WRITE_COMPOSER_CLIPBOARD_CHANNEL,
  payload: DesktopComposerClipboardInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.writeComposerClipboard")(function* (input) {
    const electronShell = yield* ElectronShell.ElectronShell;
    return yield* electronShell.writeComposerClipboard(input);
  }),
});

export const setVoiceCaptureSystemAudioMuted = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_VOICE_CAPTURE_SYSTEM_AUDIO_MUTED_CHANNEL,
  payload: Schema.Struct({
    owner: Schema.Literals(["dictation", "orchestrator"]),
    muted: Schema.Boolean,
  }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.setVoiceCaptureSystemAudioMuted")(function* (input) {
    const platform = yield* HostProcessPlatform;
    return yield* Effect.promise(() =>
      setSystemAudioMutedForVoiceCapture(platform, input.owner, input.muted),
    );
  }),
});

export const startFileDrag = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.START_FILE_DRAG_CHANNEL,
  payload: Schema.String,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.startFileDrag")(function* (requestedPath) {
    if (isUncPath(requestedPath) || hasGitMetadataSegment(requestedPath)) return false;
    const path = yield* Path.Path;
    if (!path.isAbsolute(requestedPath)) return false;
    const fileSystem = yield* FileSystem.FileSystem;
    if (!(yield* fileSystem.exists(requestedPath))) return false;
    const canonicalPath = yield* fileSystem
      .realPath(requestedPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (canonicalPath === null || isUncPath(canonicalPath)) return false;
    if (yield* isSensitiveDesktopPath(canonicalPath)) {
      return false;
    }
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const window = yield* electronWindow.focusedMainOrFirst;
    if (Option.isNone(window)) return false;
    const assets = yield* DesktopAssets.DesktopAssets;
    const iconPaths = yield* assets.iconPaths;
    const icon = Option.match(iconPaths.png, {
      onNone: () => Electron.nativeImage.createEmpty(),
      onSome: (iconPath) => Electron.nativeImage.createFromPath(iconPath).resize({ width: 32 }),
    });
    window.value.webContents.startDrag({ file: canonicalPath, icon });
    return true;
  }),
});
