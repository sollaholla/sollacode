/**
 * webPreferences override applied to every preview `<webview>` element via
 * its `webpreferences="..."` attribute. Single source of truth so all guest
 * surfaces inherit the same security posture.
 *
 * Lives in its own electron-free module so the value is unit-testable
 * without importing `Manager.ts` (which transitively imports
 * `electron` and blows up under vitest).
 *
 * - `contextIsolation=false`: the picker preload needs to share `globalThis`
 *   with the page so react-grab/bippy can read the React DevTools hook
 *   (`__REACT_DEVTOOLS_GLOBAL_HOOK__`) and resolve component names. Without
 *   this every pick comes back with `componentName: null` even on dev React
 *   apps.
 * - `sandbox=true`: keeps the OS-level renderer sandbox enabled. Critical
 *   when paired with `contextIsolation=false` — without sandbox, the preload
 *   has full Node access (`require`, `fs`, `child_process`, ...) and that
 *   `require` would land on the page's shared `globalThis`, giving any
 *   third-party page in the preview full Node + IPC access to the host.
 *   In sandboxed mode Electron still synthesizes the `electron` module for
 *   the preload's `import { ipcRenderer }` line, but no Node globals leak.
 * - `nodeIntegration=false`: pinned for clarity (the page itself never gets
 *   Node access).
 * - `backgroundThrottling=false`: preview tabs remain live browser sessions
 *   even while their owning thread, tab, or window is in the background.
 *   Auth SDKs commonly finish hydration in timers or animation frames; the
 *   default throttling can otherwise leave a guest on its logged-out shell
 *   until the user visibly focuses every owning surface.
 *
 * - `disableBlinkFeatures=FedCm`: Electron 41 exposes IdentityCredential but
 *   does not implement Chromium's identity-request dialog. GIS then chooses
 *   FedCM and rejects without displaying sign-in. Disable that unsupported
 *   API natively so providers can select their ordinary OAuth popup flow.
 *
 * Format notes (locked down by `WebviewPreferences.test.ts`):
 * - Whitespace-free. Electron's webpreferences parser splits on `,` and
 *   does not trim, so a leading space would turn a key into an unknown one
 *   and silently drop it.
 * - Boolean values are JS-boolean strings (`true`/`false`) — `yes`/`no` are not
 *   special-cased by the parser; `value="no"` becomes the truthy STRING
 *   `"no"` when assigned to a boolean webPreferences key. Most critically,
 *   `contextIsolation="no"` is truthy → contextIsolation stays ENABLED →
 *   react-grab can't see the React DevTools hook.
 *
 * Defense in depth: `apps/desktop/src/main.ts` also runs a
 * `will-attach-webview` handler that force-sets `sandbox: true` and
 * `nodeIntegration*: false` on the actual webPreferences object, gated on
 * the preview partition, so even if this string is ever wrong, the
 * security-critical flags can't regress on preview tabs.
 */
export const PREVIEW_WEBVIEW_PREFERENCES =
  "contextIsolation=false,sandbox=true,nodeIntegration=false,backgroundThrottling=false,disableBlinkFeatures=FedCm";

/**
 * What a sign-in window opened by a preview page keeps from the tab that
 * opened it. Electron copies only the security preferences to a child window,
 * so without these a Google popup throttled itself in the background and
 * offered FedCM, which Electron cannot show, exactly like a bare tab would.
 */
export const PREVIEW_POPUP_WEB_PREFERENCES = {
  backgroundThrottling: false,
  disableBlinkFeatures: "FedCm",
} as const;

/**
 * A Google sign-in window also goes without WebAuthn. Google offers an
 * account's passkey first whenever the browser has the API, and none of the
 * passkeys a person has can work here: iCloud's need an Apple entitlement
 * Electron apps don't get, and a phone's need Bluetooth pairing UI Electron
 * doesn't have, so the window ended on "Something went wrong. Make sure
 * Bluetooth is on". Without the API Google asks for the password (or another
 * method) straight away. Other sites keep it: Solla-held passkeys work there.
 */
export const GOOGLE_SIGN_IN_POPUP_WEB_PREFERENCES = {
  backgroundThrottling: false,
  disableBlinkFeatures: "FedCm,WebAuth",
} as const;

/** The preferences for a window a preview page opens to `url`. */
export function previewPopupWebPreferences(
  url: string,
): typeof PREVIEW_POPUP_WEB_PREFERENCES | typeof GOOGLE_SIGN_IN_POPUP_WEB_PREFERENCES {
  if (!URL.canParse(url)) return PREVIEW_POPUP_WEB_PREFERENCES;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && hostname === "accounts.google.com"
    ? GOOGLE_SIGN_IN_POPUP_WEB_PREFERENCES
    : PREVIEW_POPUP_WEB_PREFERENCES;
}
