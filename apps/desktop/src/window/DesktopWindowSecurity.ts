// @effect-diagnostics nodeBuiltinImport:off - Synchronous Electron will-attach-webview guards normalize preload URLs/paths directly.
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ElectronMenu from "../electron/ElectronMenu.ts";
import { isUntrustedDesktopContentPath } from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import { MENU_ACTION_CHANNEL } from "../ipc/channels.ts";
import type * as PreviewManager from "../preview/Manager.ts";

export const DEVELOPMENT_LOAD_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;

const DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES = new Set([
  -2, // ERR_FAILED
  -7, // ERR_TIMED_OUT
  -9, // ERR_UNEXPECTED (custom protocol handler rejected)
  -102, // ERR_CONNECTION_REFUSED
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -118, // ERR_CONNECTION_TIMED_OUT
]);

const AUTO_RESUME_ARGUMENT = "--auto-resume";
const AUTO_RESUME_QUERY_PARAMETER = "solla_auto_resume";

export function isAllowedPreviewWebviewSrc(src: unknown): boolean {
  if (src === undefined || src === null || src === "") {
    return true;
  }
  if (typeof src !== "string") {
    return false;
  }
  const trimmed = src.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "about:blank") {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizePreloadCandidate(value: string, platform: NodeJS.Platform): string | null {
  const trimmed = value.trim();
  if (trimmed === "") {
    return null;
  }
  let filePath = trimmed;
  if (trimmed.toLowerCase().startsWith("file:")) {
    try {
      filePath = NodeURL.fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  const resolved = NodePath.resolve(filePath);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isAllowedPreviewWebviewPreload(
  candidate: unknown,
  allowedPreloadPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (candidate === undefined || candidate === null || candidate === "") {
    return true;
  }
  if (typeof candidate !== "string") {
    return false;
  }
  const normalizedCandidate = normalizePreloadCandidate(candidate, platform);
  const normalizedAllowed = normalizePreloadCandidate(allowedPreloadPath, platform);
  return (
    normalizedCandidate !== null &&
    normalizedAllowed !== null &&
    normalizedCandidate === normalizedAllowed
  );
}

/**
 * Enforces Electron Security Checklist #12 before any `<webview>` guest attaches:
 * requires an owned preview partition, an allowed `about:blank`/`http(s):` src,
 * an empty or exact allowlisted picker preload path, and hardened webPreferences.
 */
export function guardPreviewWebviewAttachment(input: {
  readonly event: { preventDefault: () => void };
  readonly webPreferences: Electron.WebPreferences;
  readonly params: Record<string, string>;
  readonly isBrowserPartition: (partition: string) => boolean;
  readonly allowedPreloadPath: string;
  readonly platform: NodeJS.Platform;
}): boolean {
  const { event, webPreferences, params, platform } = input;
  if (typeof params.partition !== "string" || !input.isBrowserPartition(params.partition)) {
    delete webPreferences.preload;
    event.preventDefault();
    return false;
  }
  if (!isAllowedPreviewWebviewSrc(params.src)) {
    delete webPreferences.preload;
    event.preventDefault();
    return false;
  }
  if (
    !isAllowedPreviewWebviewPreload(webPreferences.preload, input.allowedPreloadPath, platform) ||
    !isAllowedPreviewWebviewPreload(params.preload, input.allowedPreloadPath, platform)
  ) {
    delete webPreferences.preload;
    event.preventDefault();
    return false;
  }

  webPreferences.sandbox = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  // This must be applied to the guest itself. Disabling throttling on the
  // host BrowserWindow keeps its renderer alive, but a background webview
  // otherwise still suspends auth hydration and reports a hidden page
  // until the user focuses the window, owning thread, and preview tab.
  webPreferences.backgroundThrottling = false;
  return true;
}

export function isSameOriginRendererNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  try {
    const application = new URL(input.applicationUrl);
    const navigation = new URL(input.navigationUrl);
    if (isUntrustedDesktopContentPath(navigation.pathname)) {
      return false;
    }
    if (application.origin !== "null" && navigation.origin !== "null") {
      return application.origin === navigation.origin;
    }
    // Non-special/custom schemes (e.g. `sollacode://app/`, `t3code-dev://app/`,
    // `file:`, `data:`, `javascript:`) serialize `.origin` to opaque `"null"`.
    // Require exact protocol and non-empty host parity so opaque URLs never
    // equate via `"null" === "null"`.
    return (
      application.protocol === navigation.protocol &&
      application.host.length > 0 &&
      application.host === navigation.host
    );
  } catch {
    return false;
  }
}

/**
 * Allows safe main-window subframe (`<iframe>`) navigations for sandboxed
 * workspace HTML dashboards (`about:srcdoc`) and artifact previews (same
 * scheme+host as the app or opaque/app `blob:` URLs), while blocking
 * cross-origin frames, `file:`, `javascript:`, `data:`, and external protocols.
 */
export function isAllowedMainWindowSubframeNavigation(input: {
  readonly applicationUrl: string;
  readonly navigationUrl: string;
}): boolean {
  const trimmed = input.navigationUrl.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "about:blank" || lower === "about:srcdoc") {
    return true;
  }
  try {
    const application = new URL(input.applicationUrl);
    if (lower.startsWith("blob:")) {
      const inner = trimmed.slice("blob:".length).trim().toLowerCase();
      const appPrefix = `${application.protocol}//${application.host}/`.toLowerCase();
      return inner.startsWith("null/") || inner.startsWith(appPrefix);
    }
    const navigation = new URL(trimmed);
    if (navigation.pathname.startsWith("//") || navigation.pathname.includes("\\")) {
      return false;
    }
    if (application.origin !== "null" && navigation.origin !== "null") {
      return application.origin === navigation.origin;
    }
    return (
      application.protocol === navigation.protocol &&
      application.host.length > 0 &&
      application.host === navigation.host
    );
  } catch {
    return false;
  }
}

export function withStartupAutoResumeRequest(
  applicationUrl: string,
  argv: readonly string[] = process.argv,
): string {
  if (!argv.includes(AUTO_RESUME_ARGUMENT)) {
    return applicationUrl;
  }

  const url = new URL(applicationUrl);
  url.searchParams.set(AUTO_RESUME_QUERY_PARAMETER, "1");
  return url.toString();
}

export function isRetryableDevelopmentRendererLoadFailure(input: {
  readonly applicationUrl: string;
  readonly errorCode: number;
  readonly isMainFrame: boolean;
  readonly validatedUrl: string;
}): boolean {
  return (
    input.isMainFrame &&
    DEVELOPMENT_RETRYABLE_LOAD_ERROR_CODES.has(input.errorCode) &&
    isSameOriginRendererNavigation({
      applicationUrl: input.applicationUrl,
      navigationUrl: input.validatedUrl,
    })
  );
}

// Electron defaults to granting every permission a renderer asks for. Now
// that the app can hold the microphone open for a whole orchestrator
// conversation, be explicit: allow what the app actually uses, and deny
// everything else rather than inheriting a blanket yes.
//
// `clipboard-sanitized-write` is the permission behind
// `navigator.clipboard.writeText()` — not `clipboard-write`, which is not a
// valid Electron permission name. Denying it broke every copy button in the
// app with "Write permission denied". Async clipboard writes consult the
// permission *check* handler as well as the request handler, so both have to
// allow it; see the same pairing in `preview/BrowserSession.ts`.
const ALLOWED_RENDERER_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  // Element fullscreen is a permission in Electron; denying it turns the
  // remote-control viewer's fullscreen button into a silent no-op.
  "fullscreen",
  // Pointer lock backs the remote-control mouse-look mirror (a game on
  // the host capturing the cursor); denied, the request quietly fails and
  // relative motion never engages.
  "pointerLock",
]);

function isAudioOnlyMediaRequest(details: unknown): boolean {
  const requested = (details as { mediaTypes?: ReadonlyArray<string> }).mediaTypes ?? [];
  // The app never captures video, so a video request is a signal something
  // unexpected is happening.
  return requested.every((type) => type === "audio");
}

export function attachMainWindowWebContentsPolicies(input: {
  readonly window: Electron.BrowserWindow;
  readonly applicationUrl: string;
  readonly preloadPath: string;
  readonly platform: NodeJS.Platform;
  readonly previewManager: Effect.Success<typeof PreviewManager.PreviewManager>;
  readonly electronMenu: Effect.Success<typeof ElectronMenu.ElectronMenu>;
  readonly electronShell: Effect.Success<typeof ElectronShell.ElectronShell>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
}): void {
  const {
    window,
    applicationUrl,
    preloadPath,
    platform,
    previewManager,
    electronMenu,
    electronShell,
    runPromise,
  } = input;

  const allowedPreviewPreloadPath = NodePath.resolve(
    NodePath.dirname(preloadPath),
    "preview-pick-preload.cjs",
  );
  window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    guardPreviewWebviewAttachment({
      event,
      webPreferences,
      params,
      isBrowserPartition: (partition) => previewManager.isBrowserPartition(partition),
      allowedPreloadPath: allowedPreviewPreloadPath,
      platform,
    });
  });

  window.webContents.on("context-menu", (event, params) => {
    event.preventDefault();

    const menuTemplate: Electron.MenuItemConstructorOptions[] = [];

    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        menuTemplate.push({
          label: suggestion,
          click: () => window.webContents.replaceMisspelling(suggestion),
        });
      }
      if (params.dictionarySuggestions.length === 0) {
        menuTemplate.push({ label: "No suggestions", enabled: false });
      }
      menuTemplate.push({ type: "separator" });
    }

    if (Option.isSome(ElectronShell.parseSafeExternalUrl(params.linkURL))) {
      menuTemplate.push(
        {
          label: "Copy Link",
          click: () => {
            void runPromise(electronShell.copyText(params.linkURL));
          },
        },
        { type: "separator" },
      );
    }

    if (params.mediaType === "image") {
      menuTemplate.push({
        label: "Copy Image",
        click: () => window.webContents.copyImageAt(params.x, params.y),
      });
      menuTemplate.push({ type: "separator" });
    }

    // Quoting only makes sense for a transcript selection, so it is offered
    // whenever text is selected outside an editable field — inside the
    // composer the selection is already the user's own draft.
    if (params.selectionText.trim().length > 0 && !params.isEditable) {
      menuTemplate.push(
        {
          label: "Quote",
          click: () => {
            if (window.isDestroyed()) return;
            window.webContents.send(MENU_ACTION_CHANNEL, "quote-selection");
          },
        },
        { type: "separator" },
      );
    }

    menuTemplate.push(
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { role: "selectAll", enabled: params.editFlags.canSelectAll },
    );

    void runPromise(electronMenu.popupTemplate({ window, template: menuTemplate }));
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
      void runPromise(electronShell.openExternal(url));
    }
    return { action: "deny" };
  });

  // Agent alerts and incoming agent calls are renderer notifications. Only
  // the app's own top-level pages may request or hold sensitive permissions,
  // never an embedded iframe, opaque `srcDoc` frame, or same-origin untrusted
  // file/artifact proxy route.
  // Scheme and host, not `URL.origin`: the app's custom scheme has an opaque
  // origin, which would make every custom-scheme URL look the same.
  const isApplicationPage = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    try {
      const application = new URL(applicationUrl);
      const page = new URL(candidate);
      if (isUntrustedDesktopContentPath(page.pathname)) {
        return false;
      }
      return (
        page.protocol === application.protocol &&
        page.host.length > 0 &&
        page.host === application.host
      );
    } catch {
      return false;
    }
  };

  window.webContents.session.setPermissionRequestHandler(
    (_webContents, permission, callback, details) => {
      if (details.isMainFrame !== true || !isApplicationPage(details.requestingUrl)) {
        callback(false);
        return;
      }
      if (permission === "media") {
        callback(isAudioOnlyMediaRequest(details));
        return;
      }
      if (permission === "notifications") {
        callback(true);
        return;
      }
      callback(ALLOWED_RENDERER_PERMISSIONS.has(permission));
    },
  );

  window.webContents.session.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin, details) => {
      if (details?.isMainFrame !== true || !isApplicationPage(requestingOrigin)) {
        return false;
      }
      if (details.requestingUrl && !isApplicationPage(details.requestingUrl)) {
        return false;
      }
      if (permission === "notifications") return true;
      if (permission === "media") {
        // Only an explicit video check is refused. Chromium also runs this
        // check with `mediaType: "unknown"` — device enumeration, label
        // exposure — and answering no there tells the app the microphone is
        // unavailable. The request handler above is the real gate for capture,
        // so this stays deliberately permissive rather than risking a mute.
        const mediaType = (details as { mediaType?: string } | undefined)?.mediaType;
        return mediaType !== "video";
      }
      return ALLOWED_RENDERER_PERMISSIONS.has(permission);
    },
  );

  const handleRendererNavigation = (event: Electron.Event, url: string) => {
    if (
      isSameOriginRendererNavigation({
        applicationUrl,
        navigationUrl: url,
      })
    ) {
      return;
    }

    event.preventDefault();
    if (Option.isSome(ElectronShell.parseSafeExternalUrl(url))) {
      void runPromise(electronShell.openExternal(url));
    }
  };
  window.webContents.on("will-navigate", handleRendererNavigation);
  window.webContents.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    const mainFrame =
      typeof isMainFrame === "boolean"
        ? isMainFrame
        : ((event as { readonly isMainFrame?: boolean }).isMainFrame ?? true);
    if (!mainFrame) {
      // Subframe redirects (e.g. inside sandboxed artifact iframes) must never
      // invoke `shell.openExternal` or bypass iframe sandbox restrictions.
      if (
        !isAllowedMainWindowSubframeNavigation({
          applicationUrl,
          navigationUrl: url,
        })
      ) {
        event.preventDefault();
      }
      return;
    }
    handleRendererNavigation(event, url);
  });
  window.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) {
      handleRendererNavigation(details, details.url);
      return;
    }
    if (
      !isAllowedMainWindowSubframeNavigation({
        applicationUrl,
        navigationUrl: details.url,
      })
    ) {
      details.preventDefault();
    }
  });
}

/**
 * Hardens self-contained auxiliary Electron windows (splash, recovery modal,
 * preview PiP) so they can never open popups, attach webviews, or navigate
 * or redirect (top-level or subframe) away from their static host document.
 */
export function attachAuxiliaryWebContentsGuards(
  webContents: Electron.WebContents,
  options?: {
    readonly onBlockedNavigation?: ((url: string) => void) | undefined;
  },
): void {
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  const handleBlockedNavigation = (event: Electron.Event, navigationUrl: string) => {
    event.preventDefault();
    options?.onBlockedNavigation?.(navigationUrl);
  };
  webContents.on("will-navigate", handleBlockedNavigation);
  webContents.on("will-redirect", handleBlockedNavigation);
  webContents.on("will-frame-navigate", (details) => {
    details.preventDefault();
    options?.onBlockedNavigation?.(details.url);
  });
}
