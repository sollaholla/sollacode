import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import { createHashHistory, createBrowserHistory } from "@tanstack/react-router";

import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "./index.css";
// xterm CSS must live in the always-loaded shell. Putting it on the lazy
// terminal drawer made Vite emit ThreadTerminalDrawer-*.css and preload it
// when the pane opened. That preload 404s or errors on sollacode://, which
// rejects the dynamic import and crashes the chat with "Unable to preload CSS".
import "@xterm/xterm/css/xterm.css";

import { preventPagePinchZoom } from "./lib/preventPagePinchZoom";
import { preventPageHistorySwipe } from "./lib/preventPageHistorySwipe";
import { restorePageAfterKeyboard } from "./lib/restorePageAfterKeyboard";
import { APP_VERSION } from "./branding";
import { isElectron } from "./env";
import { syncDocumentIosWebKitClass } from "./browser/isIosWebKit";
import { installWebPageLifecycle, recordWebPageLifecycleEvent } from "./browser/webPageLifecycle";
import { registerAppServiceWorker } from "./browser/webPush";
import { getRouter } from "./router";
import {
  syncDocumentElectronPlatformClasses,
  syncDocumentWindowControlsOverlayClass,
} from "./lib/windowControlsOverlay";
import {
  installDynamicImportRecoveryListeners,
  probeServerBuildChanged,
} from "./lib/dynamicImportRecoveryListeners";
import { AppRoot } from "./AppRoot";
import { IntentionalShutdownOverlay } from "./components/IntentionalShutdownOverlay";
import { finishStartup, setStartupStage } from "./startupSplash";

if (import.meta.env.PROD && !isElectron) installWebPageLifecycle(window, APP_VERSION);

// The app's code has loaded; next the startup splash waits for sign-in.
setStartupStage("signing-in");

const removePagePinchGuard = preventPagePinchZoom(document);
if (import.meta.hot) import.meta.hot.dispose(removePagePinchGuard);
const removePageHistorySwipeGuard = preventPageHistorySwipe(document, (outcome) =>
  recordWebPageLifecycleEvent(`history-edge-${outcome}`),
);
if (import.meta.hot) import.meta.hot.dispose(removePageHistorySwipeGuard);
const removeKeyboardRestore = restorePageAfterKeyboard(window);
if (import.meta.hot) import.meta.hot.dispose(removeKeyboardRestore);

const OrchestratorBubbleApp = lazy(() =>
  import("./orchestrator/OrchestratorBubbleApp").then((module) => ({
    default: module.OrchestratorBubbleApp,
  })),
);

// The floating voice orb is a second desktop window that must not boot the
// full app (router, environment connections, its own voice session) — it is a
// pure mirror fed over the desktop bridge. Branching on the hash here keeps it
// out of the route tree entirely.
const isOrchestratorBubbleWindow =
  isElectron && window.location.hash.startsWith("#/orchestrator-bubble");
// The floating orb is a tiny mirror window; it has no startup to cover.
if (isOrchestratorBubbleWindow) finishStartup();

// A release replaces every hashed chunk, so an already-open client 404s on its
// next lazy import. Install this before anything can be imported lazily: the
// router's error boundary only sees route loads, and these are the failures
// that reach no boundary at all.
const currentModuleEntrySrc =
  document
    .querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')
    ?.getAttribute("src") ?? null;

installDynamicImportRecoveryListeners({
  appVersion: APP_VERSION,
  target: window,
  getStorage: () => window.sessionStorage,
  location: window.location,
  now: () => Date.now(),
  desktopBridgeAvailable: () => window.desktopBridge !== undefined,
  isVisible: () => document.visibilityState === "visible",
  isOnline: () => navigator.onLine !== false,
  onRecovery: (result) => {
    if (result === "reloading") recordWebPageLifecycleEvent("reload-module-recovery");
  },
  verifyStaleBuild: import.meta.env.PROD
    ? () => probeServerBuildChanged({ currentEntrySrc: currentModuleEntrySrc })
    : undefined,
});

// Electron loads the app from a file-backed shell, so hash history avoids path resolution issues.
const history = isElectron ? createHashHistory() : createBrowserHistory();

if (isElectron) {
  syncDocumentElectronPlatformClasses(navigator.platform);
  syncDocumentWindowControlsOverlayClass();
} else {
  syncDocumentIosWebKitClass();
}

const app = isOrchestratorBubbleWindow ? (
  <Suspense fallback={null}>
    <OrchestratorBubbleApp />
  </Suspense>
) : (
  <>
    <AppRoot router={getRouter(history)} />
    <IntentionalShutdownOverlay />
  </>
);

// Gives the installed web app an offline screen when the computer can't be
// reached; see public/web-push-worker.js.
registerAppServiceWorker({ production: import.meta.env.PROD, desktop: isElectron });

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{app}</React.StrictMode>,
);
