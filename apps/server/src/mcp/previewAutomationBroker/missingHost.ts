import type { DesktopMainWindowStatus, PreviewAutomationOperation } from "@t3tools/contracts";

const LOSS_REASONS: Record<NonNullable<DesktopMainWindowStatus["reason"]>, string> = {
  crashed: "its page crashed",
  "out-of-memory": "its page ran out of memory",
  "load-failed": "its page failed to load",
  "not-connected": "its page didn't reconnect to the server",
};

function timeAgo(sinceMs: number, nowMs: number): string {
  const minutes = Math.floor((nowMs - sinceMs) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 120) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} hours ago` : `${Math.floor(hours / 24)} days ago`;
}

/**
 * Says why no browser can take a tool call, from what this server knows: the
 * window's own report when the desktop app sends one, else when a browser was
 * last connected. An agent reads it, so it names the next step, never guesses
 * at a cause, and carries no names, addresses, ids or paths.
 */
export function describeMissingBrowserHost(input: {
  readonly operation: PreviewAutomationOperation;
  /** A browser is connected to this environment, but can't take this operation. */
  readonly hostConnected: boolean;
  readonly mainWindow: DesktopMainWindowStatus | undefined;
  readonly hostLostAtMs: number | null;
  readonly serverStartedAtMs: number;
  readonly nowMs: number;
}): string {
  const { mainWindow, nowMs } = input;
  if (input.hostConnected) {
    return `The connected browser doesn't support ${input.operation}. The desktop app that runs it may need an update.`;
  }
  if (mainWindow === undefined) {
    const since =
      input.hostLostAtMs === null
        ? `none has connected since the server started ${timeAgo(input.serverStartedAtMs, nowMs)}`
        : `the last one disconnected ${timeAgo(input.hostLostAtMs, nowMs)}`;
    return `It runs in the Solla Code desktop window, and ${since}. The reason isn't known. Check that the desktop app is open on that computer, then try again.`;
  }
  const ago = timeAgo(mainWindow.sinceUnixMs, nowMs);
  const because =
    mainWindow.reason === undefined
      ? "The reason isn't known."
      : `The reason: ${LOSS_REASONS[mainWindow.reason]}.`;
  switch (mainWindow.state) {
    case "connected":
      return "The desktop window is open and connected, but its browser isn't ready yet. Try again in a few seconds. If this goes on, someone needs to restart Solla Code on that computer.";
    case "reloading":
      return `The desktop window was lost ${ago}. ${because} It is being reloaded automatically, so try again in about 30 seconds.`;
    case "failed":
      return `The desktop window was lost ${ago}. ${because} Reloading it automatically didn't work, so someone needs to open or restart Solla Code on that computer.`;
    case "disconnected":
      return `The desktop window hasn't been connected to the server since ${ago}. ${because} Try again in about 30 seconds. If this goes on, someone needs to check Solla Code on that computer.`;
  }
}
