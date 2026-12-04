/**
 * Who may act on a preview tab: the rules, without clocks or storage.
 *
 * A tab no agent has touched has no controller and is simply the person's.
 * An agent's page action makes the agent its controller, and every client
 * then covers the page with a "click to take over" layer. Clicking it hands
 * the tab to the person ("user"), who keeps it while they keep touching the
 * page. Thirty seconds after their last input the hold lapses: the agent gets
 * the tab back if it is still active on it, and otherwise the tab stays the
 * person's until the ordinary idle expiry closes it. Agent control also
 * expires after the tab goes unused by agents for the idle window.
 *
 * The PreviewManager applies these under its mutation lock and supplies the
 * time; the automation broker decides which calls are agent page actions.
 */
import { PREVIEW_USER_CONTROL_IDLE_MS, type PreviewSessionSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const isoAt = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** Unparseable times count as already passed, so a bad value can never pin a hold. */
const timeOf = (value: string | undefined): number => {
  if (value === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

const withoutUserHold = (snapshot: PreviewSessionSnapshot): PreviewSessionSnapshot => {
  const { userControlUntil: _until, ...rest } = snapshot;
  return rest;
};

/** A tab nobody controls has no controlling chat either. */
const withoutController = (snapshot: PreviewSessionSnapshot): PreviewSessionSnapshot => {
  const {
    controller: _controller,
    controllerThreadId: _thread,
    agentControlStartedAt: _started,
    ...rest
  } = snapshot;
  return rest;
};

function startAgentControl(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  threadId = snapshot.controllerThreadId,
): PreviewSessionSnapshot {
  const sameOwner = snapshot.controller === "agent" && snapshot.controllerThreadId === threadId;
  return {
    ...withoutUserHold(snapshot),
    controller: "agent",
    ...(threadId === undefined ? {} : { controllerThreadId: threadId }),
    agentControlStartedAt: (sameOwner ? snapshot.agentControlStartedAt : undefined) ?? isoAt(nowMs),
  };
}

/**
 * Whether an agent still counts as working in this tab: it acted on it within
 * `activeWindowMs`, the same window after which an untouched tab expires.
 */
export function isAgentActiveOnTab(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  activeWindowMs: number,
): boolean {
  return nowMs - timeOf(snapshot.lastAgentActivityAt) < activeWindowMs;
}

/**
 * True while the person holds the tab and an agent action must be refused:
 * inside the 30-second hold, or for as long as the page is waiting on them
 * (a sign-in, verification or download answer), which never lapses by itself.
 */
export function isHeldByUser(snapshot: PreviewSessionSnapshot, nowMs: number): boolean {
  return (
    snapshot.controller === "user" &&
    (timeOf(snapshot.userControlUntil) > nowMs || snapshot.attentionRequired === true)
  );
}

export type AgentClaim =
  | { readonly refused: false; readonly snapshot: PreviewSessionSnapshot }
  | {
      readonly refused: true;
      readonly snapshot: PreviewSessionSnapshot;
      readonly userControlUntil: string | undefined;
    };

/**
 * Records an agent call on the tab. With `take`, the call acts on the page, so
 * the agent becomes the controller unless the person is holding the tab, in
 * which case the call is refused. Either way the agent is now known to be
 * active here, which is what lets a lapsed hold return to it. `agentThreadId`
 * is the chat that called, remembered as the one in control.
 */
export function claimForAgent(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  take: boolean,
  agentThreadId?: string,
): AgentClaim {
  const stamped = { ...snapshot, lastAgentActivityAt: isoAt(nowMs) };
  if (!take) return { refused: false, snapshot: stamped };
  if (isHeldByUser(snapshot, nowMs)) {
    const holding = timeOf(snapshot.userControlUntil) > nowMs;
    return {
      refused: true,
      snapshot: stamped,
      userControlUntil: holding ? snapshot.userControlUntil : undefined,
    };
  }
  return { refused: false, snapshot: startAgentControl(stamped, nowMs, agentThreadId) };
}

/**
 * The person asked for the tab ("user") or gave it back ("agent"). Taking a tab
 * no agent has touched changes nothing: it is already theirs.
 */
export function requestControl(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  requested: "agent" | "user",
): PreviewSessionSnapshot {
  if (snapshot.controller === undefined) return snapshot;
  if (requested === "agent") {
    return snapshot.controller === "agent" ? snapshot : startAgentControl(snapshot, nowMs);
  }
  const { agentControlStartedAt: _started, ...held } = snapshot;
  return {
    ...held,
    controller: "user",
    userControlUntil: isoAt(nowMs + PREVIEW_USER_CONTROL_IDLE_MS),
  };
}

/**
 * The person touched the page of a tab they hold, which restarts the
 * 30-second hold. Input on a tab an agent controls changes nothing here: the
 * clients cover such a page, and input that leaks past the cover (a desktop
 * key in a still-focused page) must not hand the tab over by itself.
 */
export function notePageInput(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
): PreviewSessionSnapshot {
  if (snapshot.controller !== "user") return snapshot;
  const until = isoAt(nowMs + PREVIEW_USER_CONTROL_IDLE_MS);
  return snapshot.userControlUntil === until ? snapshot : { ...snapshot, userControlUntil: until };
}

/**
 * Ends a person's hold that has gone 30 seconds without input. An agent still
 * active on the tab gets it back; an abandoned tab stays the person's, with no
 * hold, so nothing re-covers it and the idle expiry closes it in due course.
 * A tab waiting on the person (a sign-in or download answer the agent asked
 * for) keeps their hold, so the page is not covered while they work on it.
 */
export function lapseUserHold(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  activeWindowMs: number,
): PreviewSessionSnapshot {
  if (snapshot.controller !== "user" || snapshot.userControlUntil === undefined) return snapshot;
  if (timeOf(snapshot.userControlUntil) > nowMs) return snapshot;
  if (snapshot.attentionRequired) return snapshot;
  return isAgentActiveOnTab(snapshot, nowMs, activeWindowMs)
    ? startAgentControl(snapshot, nowMs)
    : withoutUserHold(snapshot);
}

/** Clear the cover and hold when the controlling chat stops or its control expires. */
export function releaseAgentControl(snapshot: PreviewSessionSnapshot): PreviewSessionSnapshot {
  if (snapshot.controller === undefined) return snapshot;
  return withoutController(withoutUserHold(snapshot));
}

/** Expire an inactive agent's control or return a lapsed user hold. */
export function lapseIdleControl(
  snapshot: PreviewSessionSnapshot,
  nowMs: number,
  activeWindowMs: number,
): PreviewSessionSnapshot {
  if (snapshot.controller !== "agent") return lapseUserHold(snapshot, nowMs, activeWindowMs);
  // An explicit Give back starts a fresh period of control before the agent acts again.
  const lastUse = Math.max(
    timeOf(snapshot.lastAgentActivityAt),
    timeOf(snapshot.agentControlStartedAt),
  );
  return nowMs - lastUse >= activeWindowMs ? releaseAgentControl(snapshot) : snapshot;
}

/**
 * Whether clients must hear about a control change. A hold being extended by
 * more input is not one: it changes nothing anyone renders.
 */
export function controlDisplayChanged(
  previous: PreviewSessionSnapshot,
  next: PreviewSessionSnapshot,
): boolean {
  return (
    previous.controller !== next.controller ||
    previous.controllerThreadId !== next.controllerThreadId ||
    previous.agentControlStartedAt !== next.agentControlStartedAt ||
    (previous.userControlUntil === undefined) !== (next.userControlUntil === undefined)
  );
}
