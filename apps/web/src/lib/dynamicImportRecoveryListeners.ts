/**
 * App-wide net for dynamic-import failures.
 *
 * Hashed asset filenames are served `immutable`, and a release replaces them,
 * so every chunk from the previous build starts returning 404 the moment the
 * server updates. Any client that was already open — a phone left on a tab, a
 * laptop asleep — then dies on its next lazy import with Safari's "Importing a
 * module script failed" (or the Chrome/Firefox equivalents). Reported from
 * mobile Safari on 2026-09-03, right after a desktop update swapped the assets
 * out from under a connected phone.
 *
 * The router error boundary already recovers from this, but it only sees
 * failures raised while a *route* loads. A stale page that lazily pulls a file
 * preview, a syntax-highlighter language chunk or the command palette raises an
 * unhandled rejection with no boundary above it, and Vite's own
 * `vite:preloadError` was not listened for at all. Those paths left the app
 * dead until someone knew to reload by hand.
 *
 * These listeners route every one of those into the same
 * `attemptDynamicImportRecovery`, so its one-shot URL marker and per-version
 * cooldown remain the single guard against reload loops.
 */

import {
  attemptDynamicImportRecovery,
  type DynamicImportRecoveryResult,
  isDynamicImportFailure,
  shouldAutoRecoverDynamicImportFailure,
} from "~/routes/-rootErrorRecovery.logic";

/**
 * Pull the underlying error out of a window event, whatever shape it arrived in.
 *
 * Vite sets `payload` on its `vite:preloadError` event; rejections carry
 * `reason`; error events carry `error` and fall back to `message`.
 */
export function dynamicImportErrorFromEvent(event: Event): unknown {
  const candidate = event as Event & {
    readonly payload?: unknown;
    readonly detail?: unknown;
    readonly reason?: unknown;
    readonly error?: unknown;
    readonly message?: unknown;
  };
  return (
    candidate.payload ??
    candidate.detail ??
    candidate.reason ??
    candidate.error ??
    candidate.message ??
    null
  );
}

/** True when this event is a dynamic-import failure worth recovering from. */
export function isRecoverableDynamicImportEvent(event: Event): boolean {
  return isDynamicImportFailure(dynamicImportErrorFromEvent(event));
}

export interface DynamicImportRecoveryListenerOptions {
  readonly appVersion: string;
  readonly target: Pick<Window, "addEventListener" | "removeEventListener">;
  readonly getStorage: () => Storage;
  readonly location: {
    readonly href: string;
    readonly pathname: string;
    readonly reload: () => void;
    readonly replace: (url: string) => void;
  };
  readonly now: () => number;
  readonly desktopBridgeAvailable: () => boolean;
  readonly isVisible?: (() => boolean) | undefined;
  readonly isOnline?: (() => boolean) | undefined;
  /**
   * Optional async check confirming the server actually replaced the build
   * before reloading an open page. Prevents transient mobile/VPN network drops
   * on lazy chunks from triggering a disruptive full page reload.
   */
  readonly verifyStaleBuild?: (() => Promise<boolean>) | undefined;
  readonly onRecovery?: ((result: DynamicImportRecoveryResult) => void) | undefined;
}

const RECOVERABLE_EVENTS = ["vite:preloadError", "unhandledrejection", "error"] as const;

const MODULE_ENTRY_SCRIPT_SRC_PATTERN =
  /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']|<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\btype=["']module["']/iu;

/**
 * Extracts the Vite entry module script URL from served HTML so a client can
 * tell whether the server actually rolled over to a new hashed build.
 */
export function extractModuleEntryScriptSrc(html: string): string | null {
  const match = MODULE_ENTRY_SCRIPT_SRC_PATTERN.exec(html);
  const src = match?.[1] ?? match?.[2] ?? null;
  return src && src.trim().length > 0 ? src.trim() : null;
}

/**
 * Probes the live app shell to confirm whether a dynamic-import error came from
 * a server release (entry bundle hash changed) rather than a transient network
 * or VPN drop on mobile. Returns false if the server is unreachable or still
 * serving the exact same entry bundle.
 */
export async function probeServerBuildChanged(options: {
  readonly currentEntrySrc: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly shellUrl?: string;
  readonly timeoutMs?: number;
}): Promise<boolean> {
  if (!options.currentEntrySrc) {
    return false;
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return false;
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeout =
    controller !== null
      ? globalThis.setTimeout(() => controller.abort(), options.timeoutMs ?? 4_000)
      : null;
  try {
    const response = await fetchFn(options.shellUrl ?? "/", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { accept: "text/html" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) {
      return false;
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) {
      return false;
    }
    const html = await response.text();
    const liveEntrySrc = extractModuleEntryScriptSrc(html);
    if (liveEntrySrc === null) {
      return false;
    }
    return liveEntrySrc !== options.currentEntrySrc;
  } catch {
    return false;
  } finally {
    if (timeout !== null) {
      globalThis.clearTimeout(timeout);
    }
  }
}

export function installDynamicImportRecoveryListeners(
  options: DynamicImportRecoveryListenerOptions,
): () => void {
  let disposed = false;
  let verifying = false;

  const recover = (error: unknown) => {
    const result = attemptDynamicImportRecovery({
      appVersion: options.appVersion,
      error,
      getStorage: options.getStorage,
      location: options.location,
      now: options.now(),
    });
    options.onRecovery?.(result);
  };

  const handle = (event: Event) => {
    const error = dynamicImportErrorFromEvent(event);
    if (
      !shouldAutoRecoverDynamicImportFailure({
        dynamicImportFailure: isDynamicImportFailure(error),
        desktopBridgeAvailable: options.desktopBridgeAvailable(),
      })
    ) {
      return;
    }
    if (options.isVisible?.() === false || options.isOnline?.() === false) {
      options.onRecovery?.("ignored");
      return;
    }
    if (!options.verifyStaleBuild) {
      recover(error);
      return;
    }
    if (verifying) {
      return;
    }
    verifying = true;
    void options
      .verifyStaleBuild()
      .then((stale) => {
        verifying = false;
        if (disposed) return;
        if (!stale || options.isVisible?.() === false || options.isOnline?.() === false) {
          options.onRecovery?.("ignored");
          return;
        }
        recover(error);
      })
      .catch(() => {
        verifying = false;
        if (!disposed) {
          options.onRecovery?.("ignored");
        }
      });
  };

  for (const name of RECOVERABLE_EVENTS) options.target.addEventListener(name, handle);
  return () => {
    disposed = true;
    for (const name of RECOVERABLE_EVENTS) options.target.removeEventListener(name, handle);
  };
}
