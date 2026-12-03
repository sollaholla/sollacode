import type { DesktopMenuBarChat, DesktopMenuBarStats } from "@t3tools/contracts";

/** How many chats the menu names; the counts above them still cover the rest. */
const MAX_LISTED_CHATS = 8;
const MAX_TITLE_CHARS = 48;

export const EMPTY_MENU_BAR_STATS: DesktopMenuBarStats = {
  working: 0,
  waiting: 0,
  paused: 0,
  chats: [],
};

export interface MenuBarLine {
  readonly label: string;
  /** Set on a chat row, which opens that chat. */
  readonly chat?: DesktopMenuBarChat;
}

/** One line for the top of the menu. */
export function menuBarSummary(stats: DesktopMenuBarStats): string {
  const parts = [
    (stats.notificationCount ?? 0) > 0
      ? `${stats.notificationCount} ${stats.notificationCount === 1 ? "notification" : "notifications"}`
      : null,
    stats.working > 0 ? `${stats.working} working` : null,
    stats.waiting > 0 ? `${stats.waiting} waiting on you` : null,
    stats.paused > 0 ? `${stats.paused} paused` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "Nothing running" : parts.join(" · ");
}

function chatLabel(chat: DesktopMenuBarChat): string {
  const title =
    chat.title.length > MAX_TITLE_CHARS
      ? `${chat.title.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`
      : chat.title;
  switch (chat.status) {
    case "working":
      return `▶  ${title}`;
    case "waiting":
      return `●  ${title}`;
    case "paused":
      return `❙❙  ${title}`;
  }
}

export function menuBarChatLines(stats: DesktopMenuBarStats): ReadonlyArray<MenuBarLine> {
  const lines = stats.chats
    .slice(0, MAX_LISTED_CHATS)
    .map((chat) => ({ label: chatLabel(chat), chat }));
  const hidden = stats.chats.length - lines.length;
  return hidden > 0 ? [...lines, { label: `and ${hidden} more` }] : lines;
}

/** Older renderers still supply the working count without an inbox count. */
export function menuBarTitle(stats: DesktopMenuBarStats): string {
  const count = stats.notificationCount ?? stats.working;
  return count > 0 ? String(count) : "";
}

function formatMemory(bytes: number): string {
  const gigabytes = bytes / 1024 ** 3;
  return gigabytes >= 1 ? `${gigabytes.toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

function formatUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** How to ask the OS for a process's resident memory without a shell. */
export function processMemoryCommand(
  platform: NodeJS.Platform,
  pid: number,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  return platform === "win32"
    ? { command: "tasklist", args: ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"] }
    : { command: "/bin/ps", args: ["-o", "rss=", "-p", String(pid)] };
}

/** Bytes from `processMemoryCommand`'s output, or 0 when the process is gone. */
export function parseProcessMemoryBytes(platform: NodeJS.Platform, stdout: string): number {
  // tasklist's last CSV column is "1,818,032 K", with locale-specific separators.
  const kilobytes =
    platform === "win32"
      ? Number(/"([^"]*)"\s*$/u.exec(stdout.trim())?.[1]?.replace(/\D/gu, "") ?? 0)
      : Number(stdout.trim());
  return Number.isFinite(kilobytes) ? kilobytes * 1024 : 0;
}

/** The app's own footprint, read each time the menu opens. */
export function menuBarResources(input: {
  readonly memoryBytes: number;
  readonly cpuPercent: number;
  readonly uptimeSeconds: number;
}): string {
  return [
    `${formatMemory(input.memoryBytes)} memory`,
    `${Math.round(input.cpuPercent)}% CPU`,
    `up ${formatUptime(input.uptimeSeconds)}`,
  ].join(" · ");
}

/** The menu action a chat row sends to the app window. */
export function openThreadMenuAction(chat: DesktopMenuBarChat): string {
  return `open-thread:${chat.environmentId}/${chat.threadId}`;
}
