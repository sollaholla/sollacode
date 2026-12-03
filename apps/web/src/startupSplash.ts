import { recordWebPageLifecycleEvent } from "./browser/webPageLifecycle";

/**
 * The startup splash is drawn by `index.html` before any app code loads, and
 * stays up until the app has a real screen to show. It is one surface with one
 * rule: it covers the app while the app itself is starting — its code, the
 * sign-in check, the workspace, and the first screen's code — and never
 * returns afterwards. Later loads show their own in-place loading states.
 *
 * The app tells it which step it is on so a slow start says what it is waiting
 * for, and dismisses it once the first screen is ready.
 */
export type StartupStage = "loading" | "signing-in" | "connecting" | "opening";

interface StartupSplashController {
  readonly setStage: (stage: StartupStage) => void;
  readonly done: () => void;
}

declare global {
  interface Window {
    __sollaSplash?: StartupSplashController;
  }
}

export function setStartupStage(stage: StartupStage): void {
  if (typeof window === "undefined") return;
  window.__sollaSplash?.setStage(stage);
}

let startupChatMounted = false;
let startupChatMountWaiters: Array<{
  readonly resolve: () => void;
  readonly cancelTimer: () => void;
}> = [];

/** Removes the splash. Safe to call more than once. */
export function finishStartup(): void {
  if (typeof window === "undefined") return;
  recordWebPageLifecycleEvent("splash-dismissed");
  window.__sollaSplash?.done();
}

/** Signals that the first chat-layout screen has committed to the DOM. */
export function markStartupChatMounted(): void {
  if (startupChatMounted) return;
  startupChatMounted = true;
  const waiters = startupChatMountWaiters;
  startupChatMountWaiters = [];
  for (const waiter of waiters) {
    waiter.cancelTimer();
    waiter.resolve();
  }
}

/**
 * Waits until the first chat-layout screen commits (or `timeoutMs` elapses) so
 * the startup splash does not dismiss onto a transient Suspense fallback.
 */
export function waitForStartupChatMount(timeoutMs = 800): Promise<void> {
  if (startupChatMounted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const cancelTimer = () => globalThis.clearTimeout(timer);
    const finish = () => {
      if (settled) return;
      settled = true;
      cancelTimer();
      startupChatMountWaiters = startupChatMountWaiters.filter((entry) => entry !== waiter);
      resolve();
    };
    const waiter = { resolve: finish, cancelTimer };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    startupChatMountWaiters.push(waiter);
  });
}

/** Resets startup mount coordination for isolated unit tests. */
export function resetStartupChatMountForTest(): void {
  startupChatMounted = false;
  const waiters = startupChatMountWaiters;
  startupChatMountWaiters = [];
  for (const waiter of waiters) {
    waiter.cancelTimer();
  }
}

/**
 * Whether the first screen at this path is the chat view, whose code the
 * splash waits for (and starts downloading early). Everything else under the
 * chat layout — the landing page included — ends up in it.
 */
export function startupRouteShowsChatView(pathname: string): boolean {
  return !/^\/(?:settings|agents|orchestrator|pair|connect)(?:\/|$)/u.test(pathname);
}
