import type { DesktopMenuBarChat } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_MENU_BAR_STATS,
  menuBarChatLines,
  menuBarResources,
  parseProcessMemoryBytes,
  processMemoryCommand,
  menuBarSummary,
  menuBarTitle,
  openThreadMenuAction,
} from "./DesktopMenuBar.logic.ts";
import { drawNotificationBadge, NOTIFICATION_BADGE_ICON_SIZE } from "./DesktopNotificationBadge.ts";

function chat(title: string, status: DesktopMenuBarChat["status"] = "working") {
  return { environmentId: "env", threadId: title, title, status } satisfies DesktopMenuBarChat;
}

describe("menu bar stats", () => {
  it("says what is going on, leaving out what isn't", () => {
    expect(menuBarSummary(EMPTY_MENU_BAR_STATS)).toBe("Nothing running");
    expect(menuBarSummary({ ...EMPTY_MENU_BAR_STATS, working: 3, paused: 1 })).toBe(
      "3 working · 1 paused",
    );
  });

  it("keeps the working count for renderers without a notification count", () => {
    expect(menuBarTitle({ ...EMPTY_MENU_BAR_STATS, paused: 2 })).toBe("");
    expect(menuBarTitle({ ...EMPTY_MENU_BAR_STATS, working: 2 })).toBe("2");
  });

  it("shows the inbox count beside the icon and clears it at zero", () => {
    const stats = { ...EMPTY_MENU_BAR_STATS, working: 2, notificationCount: 6 };
    expect(menuBarTitle(stats)).toBe("6");
    expect(menuBarSummary(stats)).toBe("6 notifications · 2 working");
    expect(menuBarTitle({ ...stats, notificationCount: 0 })).toBe("");
  });

  it("renders a Windows badge on a copy of the tray icon or on a transparent overlay", () => {
    const icon = Buffer.alloc(NOTIFICATION_BADGE_ICON_SIZE ** 2 * 4, 0x55);
    const cleared = drawNotificationBadge(0, icon);
    const marked = drawNotificationBadge(123, icon);
    expect(cleared).toEqual(icon);
    expect(marked).not.toEqual(icon);
    expect(icon.every((byte) => byte === 0x55)).toBe(true);
    expect(marked.readUInt32LE(0)).toBe(0x55555555);
    const overlay = drawNotificationBadge(1);
    expect(overlay.readUInt32LE(0)).toBe(0);
    expect(overlay.some((byte) => byte === 0xff)).toBe(true);
  });

  it("names a bounded number of chats and shortens long titles", () => {
    const chats = Array.from({ length: 10 }, (_, index) => chat(`Chat ${index}`));
    const lines = menuBarChatLines({ ...EMPTY_MENU_BAR_STATS, chats });
    expect(lines).toHaveLength(9);
    expect(lines.at(-1)).toEqual({ label: "and 2 more" });

    const [long] = menuBarChatLines({
      ...EMPTY_MENU_BAR_STATS,
      chats: [chat("x".repeat(80), "paused")],
    });
    expect(long?.label.endsWith("…")).toBe(true);
    expect(long?.label.length).toBeLessThan(56);
  });

  it("reports the app's own footprint", () => {
    expect(
      menuBarResources({ memoryBytes: 1.5 * 1024 ** 3, cpuPercent: 12.4, uptimeSeconds: 3_900 }),
    ).toBe("1.5 GB memory · 12% CPU · up 1h 5m");
  });

  it("reads the server's memory from each platform's process list", () => {
    expect(processMemoryCommand("darwin", 42)).toEqual({
      command: "/bin/ps",
      args: ["-o", "rss=", "-p", "42"],
    });
    expect(parseProcessMemoryBytes("darwin", " 3655680\n")).toBe(3655680 * 1024);
    expect(processMemoryCommand("win32", 42).args).toContain("PID eq 42");
    expect(
      parseProcessMemoryBytes("win32", '"Solla Code.exe","42","Console","1","1,818,032 K"\r\n'),
    ).toBe(1818032 * 1024);
  });

  it("counts a server it can't find as nothing", () => {
    expect(parseProcessMemoryBytes("darwin", "")).toBe(0);
    expect(parseProcessMemoryBytes("win32", "INFO: No tasks are running.")).toBe(0);
  });

  it("opens the chat a row names", () => {
    expect(openThreadMenuAction(chat("thread-1"))).toBe("open-thread:env/thread-1");
  });
});
