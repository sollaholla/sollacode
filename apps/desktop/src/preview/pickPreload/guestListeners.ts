import { ipcRenderer } from "electron";

import {
  HUMAN_INPUT_CHANNEL,
  SIGN_IN_ATTEMPT_CHANNEL,
  SIGN_IN_PAGE_CHANNEL,
  SIGN_IN_RECHECK_CHANNEL,
  SIGN_IN_USERNAME_CHANNEL,
  VIDEO_SOURCE_CHANGED_CHANNEL,
} from "../GuestProtocol.ts";
import { installSignInCapture } from "../signInCapture.ts";

/**
 * The link an input landed on. The event path crosses open shadow roots, where
 * component libraries render their links; `event.target` stops at the host.
 */
const linkForEvent = (event: Event): HTMLAnchorElement | null => {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement && node.hasAttribute("href")) return node;
  }
  return null;
};

const reportHumanPointerInput = (event: PointerEvent): void => {
  if (!event.isTrusted) return;
  const anchor = linkForEvent(event);
  const target = anchor?.getAttribute("target")?.trim().toLowerCase() ?? "";
  const opensNewTab =
    anchor !== null &&
    (target === "_blank" || event.metaKey || event.ctrlKey || event.button === 1);
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "pointer",
    x: event.clientX,
    y: event.clientY,
    button: event.button,
    directNewTabUrl: opensNewTab ? anchor.href : null,
  });
};

const reportHumanKeyInput = (event: KeyboardEvent): void => {
  if (!event.isTrusted) return;
  const anchor = linkForEvent(event);
  const target = anchor?.getAttribute("target")?.trim().toLowerCase() ?? "";
  ipcRenderer.send(HUMAN_INPUT_CHANNEL, {
    kind: "key",
    key: event.key,
    code: event.code,
    repeat: event.repeat,
    directNewTabUrl:
      event.key === "Enter" && anchor !== null && target === "_blank" ? anchor.href : null,
  });
};

export function installGuestListeners(): void {
  // The "Remember this?" bar. Top frame only: a sign-in embedded in another site
  // is that site's to remember, and an ad frame must not raise the question.
  if (window.top === window) {
    const signInCapture = installSignInCapture({
      document,
      origin: () => window.location.origin,
      isSecure: () => window.isSecureContext,
      sink: {
        username: (signal) => ipcRenderer.send(SIGN_IN_USERNAME_CHANNEL, signal),
        attempt: (signal) => ipcRenderer.send(SIGN_IN_ATTEMPT_CHANNEL, signal),
        page: (signal) => ipcRenderer.send(SIGN_IN_PAGE_CHANNEL, signal),
      },
    });
    ipcRenderer.on(SIGN_IN_RECHECK_CHANNEL, () => signInCapture.recheck());
    window.addEventListener("popstate", () => signInCapture.recheck());
    window.addEventListener("hashchange", () => signInCapture.recheck());
  }

  // Guest layout changes are native capture changes, even when the page does
  // not navigate. Report only events; there is no animation or polling loop.
  if (window.top === window) {
    const changed = () => ipcRenderer.send(VIDEO_SOURCE_CHANGED_CHANNEL);
    window.addEventListener("resize", changed);
    const watchDensity = () => {
      const density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      density.addEventListener(
        "change",
        () => {
          changed();
          watchDensity();
        },
        { once: true },
      );
    };
    watchDensity();
  }

  window.addEventListener("pointerdown", reportHumanPointerInput, true);
  window.addEventListener("keydown", reportHumanKeyInput, true);
}
