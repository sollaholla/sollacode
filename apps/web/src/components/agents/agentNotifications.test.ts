import type { ThreadNotification } from "@t3tools/client-runtime/state/thread-notifications";
import {
  EnvironmentId,
  ThreadId,
  VmAgentBlockerId,
  VmAgentId,
  VmAgentNotificationId,
  type VmAgentBlocker,
  type VmAgentNotification,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_INLINE_AGENT_ATTENTION_CARDS,
  resolveAgentChatAttention,
  resolveInlineAgentAttention,
  resolveInlineAgentNotification,
  shouldSendAgentDesktopNotification,
  summarizeAgentAlerts,
} from "./agentNotifications";

const notification = (
  id: string,
  createdAt: string,
  overrides: Partial<VmAgentNotification> = {},
): VmAgentNotification => ({
  notificationId: VmAgentNotificationId.make(id),
  vmAgentId: VmAgentId.make("scout"),
  taskId: null,
  runId: null,
  kind: "agent-message",
  title: `Alert ${id}`,
  body: "Details",
  deepLink: "/agents/local/scout",
  readAt: null,
  archivedAt: null,
  createdAt,
  ...overrides,
});

const blocker = (id: string, updatedAt: string): VmAgentBlocker => ({
  blockerId: VmAgentBlockerId.make(id),
  vmAgentId: VmAgentId.make("scout"),
  title: `Blocker ${id}`,
  detail: "Needs the user.",
  url: null,
  createdAt: updatedAt,
  updatedAt,
  resolvedAt: null,
  resolvedBy: null,
});

describe("resolveInlineAgentNotification", () => {
  it("shows the newest unread alert without cascading through older alerts after marking it read", () => {
    const older = notification("older", "2026-08-25T12:00:00.000Z");
    const newest = notification("newest", "2026-08-25T13:00:00.000Z");

    expect(resolveInlineAgentNotification([older, newest], null)?.notificationId).toBe(
      newest.notificationId,
    );
    expect(
      resolveInlineAgentNotification(
        [older, { ...newest, readAt: "2026-08-25T13:01:00.000Z" }],
        newest.notificationId,
      )?.notificationId,
    ).toBe(newest.notificationId);
  });

  it("replaces the visible card when a genuinely newer unread alert arrives", () => {
    const current = notification("current", "2026-08-25T13:00:00.000Z", {
      readAt: "2026-08-25T13:01:00.000Z",
    });
    const later = notification("later", "2026-08-25T14:00:00.000Z");
    expect(
      resolveInlineAgentNotification([current, later], current.notificationId)?.notificationId,
    ).toBe(later.notificationId);
  });

  it("removes a dismissed alert after its archive update arrives", () => {
    const current = notification("current", "2026-08-25T13:00:00.000Z", {
      readAt: "2026-08-25T13:01:00.000Z",
      archivedAt: "2026-08-25T13:02:00.000Z",
    });
    expect(resolveInlineAgentNotification([current], current.notificationId)).toBeNull();
  });

  it("ignores legacy notifications derived from waiting-on-you blockers", () => {
    const legacy = notification("legacy", "2026-08-25T13:00:00.000Z", {
      kind: "task-blocked",
      title: "Waiting on you: Sign in",
    });
    expect(resolveInlineAgentNotification([legacy], null)).toBeNull();
  });
});

describe("resolveInlineAgentAttention", () => {
  it("puts waiting-on-you first, then caps the stack at two cards", () => {
    const alert = notification("alert", "2026-08-25T14:00:00.000Z");
    const result = resolveInlineAgentAttention(
      [blocker("old", "2026-08-25T12:00:00.000Z"), blocker("new", "2026-08-25T15:00:00.000Z")],
      alert,
    );

    expect(result.items).toHaveLength(MAX_INLINE_AGENT_ATTENTION_CARDS);
    expect(result.items.map((item) => item.id)).toEqual(["blocker:new", "blocker:old"]);
    expect(result.hiddenCount).toBe(1);
  });

  it("keeps an older unresolved blocker ahead of a newer ordinary alert", () => {
    const alert = notification("new-alert", "2026-08-25T16:00:00.000Z");
    const result = resolveInlineAgentAttention(
      [blocker("older-blocker", "2026-08-25T12:00:00.000Z")],
      alert,
    );
    expect(result.items.map((item) => item.id)).toEqual([
      "blocker:older-blocker",
      "notification:new-alert",
    ]);
  });

  it("drops resolved blockers from the inline stack", () => {
    const resolved = {
      ...blocker("done", "2026-08-25T15:00:00.000Z"),
      resolvedAt: "2026-08-25T15:01:00.000Z",
      resolvedBy: "user" as const,
    };
    expect(resolveInlineAgentAttention([resolved], null)).toEqual({ items: [], hiddenCount: 0 });
  });
});

describe("resolveAgentChatAttention", () => {
  const date = "2026-08-25T13:00:00.000Z";
  const base = {
    key: "selection",
    environmentId: EnvironmentId.make("local"),
    threadId: ThreadId.make("chat"),
    chatTitle: "Scout",
    title: "Inbox item",
    preview: "Details",
    occurredAt: date,
  };
  const olderAlert = notification("older", "2026-08-25T12:00:00.000Z");
  const newAlert = notification("new", date);
  const request = blocker("open", date);

  const selectAttention = (kind: "agent-alert" | "blocker", id: string): ThreadNotification => ({
    ...base,
    kind,
    attention: {
      kind,
      id,
      threadId: base.threadId,
      vmAgentId: newAlert.vmAgentId,
      title: base.title,
      preview: base.preview,
      occurredAt: date,
    },
  });

  it("uses the single slot for the selected alert even when a different alert is automatic", () => {
    const result = resolveAgentChatAttention(
      [request],
      [olderAlert, newAlert],
      newAlert,
      selectAttention("agent-alert", olderAlert.notificationId),
    );
    expect(result).toMatchObject({
      attention: {
        items: [{ id: "notification:older", notification: olderAlert }],
        hiddenCount: 0,
      },
      highlighted: true,
    });
  });

  it("shows a selected waiting-on-you request with its controls in the same slot", () => {
    const result = resolveAgentChatAttention(
      [request],
      [newAlert],
      newAlert,
      selectAttention("blocker", request.blockerId),
    );
    expect(result?.highlighted).toBe(true);
    expect(result?.attention.items.map((item) => item.id)).toEqual(["blocker:open"]);
  });

  it("returns to automatic attention when the selected alert is archived", () => {
    const archived = { ...olderAlert, archivedAt: date };
    const result = resolveAgentChatAttention(
      [request],
      [archived, newAlert],
      newAlert,
      selectAttention("agent-alert", archived.notificationId),
    );
    expect(result?.highlighted).toBe(false);
    expect(result?.attention.items.map((item) => item.id)).toEqual([
      "blocker:open",
      "notification:new",
    ]);
  });

  it("uses only the shared preview for an input or an alert outside the agent snapshot", () => {
    expect(
      resolveAgentChatAttention([request], [newAlert], newAlert, { ...base, kind: "input" }),
    ).toBeNull();
    expect(
      resolveAgentChatAttention(
        [request],
        [newAlert],
        newAlert,
        selectAttention("agent-alert", olderAlert.notificationId),
      ),
    ).toBeNull();
  });

  it("shows available attention in the header without selecting anything in the bell", () => {
    const result = resolveAgentChatAttention([request], [newAlert], newAlert, null);
    expect(result?.highlighted).toBe(false);
    expect(result?.attention.items.map((item) => item.id)).toEqual([
      "blocker:open",
      "notification:new",
    ]);
  });
});

describe("shouldSendAgentDesktopNotification", () => {
  it("requires explicit app opt-in, granted host permission, an unfocused agent, and a new alert", () => {
    const base = {
      enabled: true,
      permission: "granted" as const,
      previousUnreadCount: 1,
      unreadCount: 2,
      isAgentFocused: false,
    };
    expect(shouldSendAgentDesktopNotification(base)).toBe(true);
    expect(shouldSendAgentDesktopNotification({ ...base, enabled: false })).toBe(false);
    expect(shouldSendAgentDesktopNotification({ ...base, permission: "default" })).toBe(false);
    expect(shouldSendAgentDesktopNotification({ ...base, permission: "denied" })).toBe(false);
    expect(shouldSendAgentDesktopNotification({ ...base, permission: "unsupported" })).toBe(false);
    expect(shouldSendAgentDesktopNotification({ ...base, isAgentFocused: true })).toBe(false);
    expect(shouldSendAgentDesktopNotification({ ...base, unreadCount: 1 })).toBe(false);
  });
});

describe("summarizeAgentAlerts", () => {
  it("counts unread alerts plus the one on screen, and dismisses through the newest", () => {
    const shown = notification("shown", "2026-08-25T12:00:00.000Z", {
      readAt: "2026-08-25T12:05:00.000Z",
    });
    const unread = notification("unread", "2026-08-25T13:00:00.000Z");
    const alreadyRead = notification("read", "2026-08-25T14:00:00.000Z", {
      readAt: "2026-08-25T14:01:00.000Z",
    });
    const archived = notification("archived", "2026-08-25T15:00:00.000Z", {
      archivedAt: "2026-08-25T15:01:00.000Z",
    });
    expect(
      summarizeAgentAlerts([shown, unread, alreadyRead, archived], shown.notificationId),
    ).toEqual({ count: 2, capped: false, through: "2026-08-25T13:00:00.000Z" });
  });

  it("leaves out legacy blocker rows and says when the snapshot was full", () => {
    const legacy = notification("legacy", "2026-08-25T12:00:00.000Z", {
      kind: "task-blocked",
      title: "Waiting on you: sign in",
    });
    expect(summarizeAgentAlerts([legacy], null)).toEqual({
      count: 0,
      capped: false,
      through: null,
    });
    const many = Array.from({ length: 200 }, (_, index) =>
      notification(`n-${index}`, `2026-08-25T12:${String(index % 60).padStart(2, "0")}:00.000Z`),
    );
    expect(summarizeAgentAlerts(many, null).capped).toBe(true);
  });
});
