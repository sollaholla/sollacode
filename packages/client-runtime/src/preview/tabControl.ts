import type { PreviewSessionSnapshot } from "@t3tools/contracts";

type ControlFields = Pick<
  PreviewSessionSnapshot,
  "controller" | "userControlUntil" | "attentionRequired"
>;

/**
 * What a client shows for a preview tab's controller (the server owns the
 * state; see apps/server/src/preview/previewControl.ts):
 *
 * - "agent": cover the page so the person's input cannot reach it, and offer
 *   "click to take over".
 * - "user": the person took it over; show that they are in control and offer
 *   to give it back.
 * - "none": a tab no agent has driven. Nothing is shown or blocked.
 */
export type PreviewTabControlView = "agent" | "user" | "none";

export function previewTabControlView(
  snapshot: ControlFields | null | undefined,
): PreviewTabControlView {
  return snapshot?.controller ?? "none";
}

/**
 * True while agents must keep off a tab the person took over: inside their
 * hold, or while the page waits on them. Mirrors the server's rule.
 */
export function isPreviewTabHeldByUser(
  snapshot: ControlFields | null | undefined,
  nowMs: number,
): boolean {
  if (snapshot?.controller !== "user") return false;
  if (snapshot.attentionRequired === true) return true;
  if (snapshot.userControlUntil === undefined) return false;
  const until = Date.parse(snapshot.userControlUntil);
  return Number.isFinite(until) && until > nowMs;
}

export const PREVIEW_AGENT_CONTROL_LABEL = "Agent controlling";

/** Elapsed time since the current agent took the tab. Older servers may omit it. */
export function formatPreviewControlAge(
  startedAt: string | undefined,
  nowMs: number,
): string | null {
  if (startedAt === undefined) return null;
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return null;
  const minutes = Math.floor((nowMs - startedMs) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

export const PREVIEW_TAKE_OVER_LABEL = "Click to take over";
/** The question a tap on an agent's page is answered with before the tab changes hands. */
export const PREVIEW_TAKE_OVER_CONFIRM_TITLE = "Take over this tab?";
export const PREVIEW_TAKE_OVER_CONFIRM_DETAIL =
  "An agent is working in it. It waits while you have the tab and carries on when you give it back.";
export const PREVIEW_TAKE_OVER_CONFIRM_ACTION = "Take over";
export const PREVIEW_USER_CONTROL_LABEL = "You're in control";
export const PREVIEW_GIVE_BACK_LABEL = "Give back";
export const PREVIEW_HAND_BACK_TAB_LABEL = "Hand back tab";

export function formatPreviewHandBackActionLabel(count: number): string {
  return count <= 1 ? PREVIEW_HAND_BACK_TAB_LABEL : `Hand back ${count} tabs`;
}

const SENSITIVE_HOST_OR_EMAIL_RE =
  /(?:\b\d{1,3}(?:\.\d{1,3}){3}\b|\[?[0-9a-fA-F:]{2,}:[0-9a-fA-F:]+\]?|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i;

/**
 * Privacy-safe display label for a taken-over preview tab. Prefers simulator
 * device name, then page title, then non-IP hostname, falling back to
 * "Browser tab".
 */
export function formatPreviewTabLabel(
  snapshot: Pick<PreviewSessionSnapshot, "navStatus" | "simulator">,
): string {
  const deviceName = snapshot.simulator?.deviceName?.trim();
  if (deviceName) return deviceName;

  if (snapshot.navStatus._tag !== "Idle") {
    const title = snapshot.navStatus.title.trim();
    if (title.length > 0 && !SENSITIVE_HOST_OR_EMAIL_RE.test(title)) {
      return title;
    }
    try {
      const hostname = new URL(snapshot.navStatus.url).hostname.trim();
      if (hostname.length > 0 && !SENSITIVE_HOST_OR_EMAIL_RE.test(hostname)) {
        return hostname;
      }
    } catch {
      // Malformed or internal URL — fall through to generic label.
    }
  }

  return "Browser tab";
}

/**
 * Preview tabs currently taken over by the user (`controller === "user"`),
 * ordered most recently updated first.
 */
export function takenOverPreviewTabs(
  sessions: Iterable<PreviewSessionSnapshot>,
): PreviewSessionSnapshot[] {
  const held: PreviewSessionSnapshot[] = [];
  for (const session of sessions) {
    if (previewTabControlView(session) === "user") {
      held.push(session);
    }
  }
  held.sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.tabId.localeCompare(right.tabId),
  );
  return held;
}
