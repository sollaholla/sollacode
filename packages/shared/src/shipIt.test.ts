import { describe, expect, it } from "vite-plus/test";

import {
  backgroundHeldMessageId,
  HELD_MESSAGE_PREFIX,
  HELD_MESSAGE_REMOVED,
} from "./heldMessages.ts";
import {
  DEFAULT_SHIP_IT_LABEL,
  DEFAULT_SHIP_IT_PROMPT,
  SHIP_IT_CTA_ACTIVITY_KIND,
  advanceAutoShipCelebrationTracker,
  createAutoShipCelebrationTracker,
  deriveActiveShipItCta,
  extractShipItCtaIdFromMessageId,
  findLatestAutoShippedCta,
  findLatestEligibleUserMessageId,
  isShipItMessageId,
  makeShipItMessageId,
  parseShipItMessage,
} from "./shipIt.ts";

describe("shipIt shared helpers", () => {
  it("encodes and parses Ship it message ids including held prefixes and double underscores", () => {
    const id = makeShipItMessageId("cta__42", "abc123");
    expect(id).toBe("msg-ship-it-cta__42__abc123");
    expect(isShipItMessageId(id)).toBe(true);
    expect(isShipItMessageId(`${HELD_MESSAGE_PREFIX}${id}`)).toBe(true);
    expect(extractShipItCtaIdFromMessageId(id)).toBe("cta__42");
    expect(extractShipItCtaIdFromMessageId(`${HELD_MESSAGE_PREFIX}${id}`)).toBe("cta__42");
    expect(extractShipItCtaIdFromMessageId(backgroundHeldMessageId(id, "interrupt-turn"))).toBe(
      "cta__42",
    );

    expect(parseShipItMessage({ id, text: "Ship it" })).toEqual({
      ctaId: "cta__42",
      label: DEFAULT_SHIP_IT_LABEL,
      prompt: DEFAULT_SHIP_IT_PROMPT,
    });
    expect(parseShipItMessage({ id: `${HELD_MESSAGE_PREFIX}${id}`, text: "Ship it" })).toEqual({
      ctaId: "cta__42",
      label: DEFAULT_SHIP_IT_LABEL,
      prompt: DEFAULT_SHIP_IT_PROMPT,
    });
    expect(parseShipItMessage({ id: "msg-normal-1", text: "Ship it" })).toBeNull();
  });

  it("derives the latest active CTA and hides dismissed, launched, or superseded ones", () => {
    const activities = [
      {
        id: "act-1",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        payload: {
          ctaId: "cta-old",
          label: "Ship it",
          summary: "Deploy staging",
          prompt: "Ship it",
        },
        createdAt: "2026-11-21T10:00:00.000Z",
        sequence: 1,
      },
      {
        id: "act-2",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        payload: {
          ctaId: "cta-new",
          label: "Ship it",
          summary: "Deploy v2.0 to production",
          prompt: "Ship it",
        },
        createdAt: "2026-11-21T10:05:00.000Z",
        sequence: 2,
      },
    ];

    const active = deriveActiveShipItCta({ activities, messages: [] });
    expect(active).toMatchObject({
      ctaId: "cta-new",
      label: "Ship it",
      summary: "Deploy v2.0 to production",
      prompt: "Ship it",
    });

    // Dismissed hides it
    expect(
      deriveActiveShipItCta({
        activities,
        messages: [],
        dismissedCtaIds: new Set(["cta-new"]),
      }),
    ).toBeNull();

    // Matching launched message (even held) hides it even with equal timestamp
    expect(
      deriveActiveShipItCta({
        activities,
        messages: [
          {
            id: `${HELD_MESSAGE_PREFIX}${makeShipItMessageId("cta-new", "u1")}`,
            role: "user",
            createdAt: "2026-11-21T10:05:00.000Z",
          },
        ],
      }),
    ).toBeNull();

    // Newer user message supersedes it (timestamp fallback when no baseline)
    expect(
      deriveActiveShipItCta({
        activities,
        messages: [
          {
            id: "msg-later",
            role: "user",
            createdAt: "2026-11-21T10:06:00.000Z",
          },
        ],
      }),
    ).toBeNull();

    // Earlier user message does NOT hide it
    expect(
      deriveActiveShipItCta({
        activities,
        messages: [
          {
            id: "msg-earlier",
            role: "user",
            createdAt: "2026-11-21T10:04:00.000Z",
          },
        ],
      })?.ctaId,
    ).toBe("cta-new");
  });

  it("uses baselineUserMessageId order immune to client-vs-server clock skew and ignores synthetic/cancelled messages", () => {
    const baselineActivities = [
      {
        id: "act-1",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        payload: {
          ctaId: "cta-skew",
          label: "Ship it",
          summary: "Deploy release",
          prompt: "Ship it",
          baselineUserMessageId: "msg-u1",
        },
        createdAt: "2026-11-21T10:05:00.000Z",
        sequence: 10,
      },
      {
        id: "act-removed",
        kind: HELD_MESSAGE_REMOVED,
        payload: {
          messageId: `${HELD_MESSAGE_PREFIX}msg-cancelled`,
        },
        createdAt: "2026-11-21T10:06:00.000Z",
        sequence: 11,
      },
    ];

    // Even if client's clock was 5 minutes ahead on msg-u1, CTA stays active because
    // msg-u1 is the baseline and settings-update / cancelled held messages don't supersede it.
    expect(
      deriveActiveShipItCta({
        activities: baselineActivities,
        messages: [
          {
            id: "msg-u1",
            role: "user",
            text: "Please prepare the release",
            createdAt: "2026-11-21T10:10:00.000Z",
          },
          {
            id: "msg-settings",
            role: "user",
            text: "Settings updated: fast mode on",
            createdAt: "2026-11-21T10:11:00.000Z",
          },
          {
            id: `${HELD_MESSAGE_PREFIX}msg-cancelled`,
            role: "user",
            text: "Never mind",
            createdAt: "2026-11-21T10:12:00.000Z",
          },
        ],
      })?.ctaId,
    ).toBe("cta-skew");

    // A real follow-up message after msg-u1 supersedes the CTA even if client clock is behind server clock!
    expect(
      deriveActiveShipItCta({
        activities: baselineActivities,
        messages: [
          {
            id: "msg-u1",
            role: "user",
            text: "Please prepare the release",
            createdAt: "2026-11-21T10:00:00.000Z",
          },
          {
            id: "msg-u2",
            role: "user",
            text: "Wait, hold off on shipping",
            createdAt: "2026-11-21T10:01:00.000Z",
          },
        ],
      }),
    ).toBeNull();

    // findLatestEligibleUserMessageId ignores settings updates and cancelled held messages.
    expect(
      findLatestEligibleUserMessageId(
        [
          { id: "msg-u1", role: "user", text: "Hello", createdAt: "2026-11-21T10:00:00.000Z" },
          {
            id: "msg-settings",
            role: "user",
            text: "Settings updated: model changed",
            createdAt: "2026-11-21T10:01:00.000Z",
          },
          {
            id: `${HELD_MESSAGE_PREFIX}msg-cancelled`,
            role: "user",
            text: "Cancelled",
            createdAt: "2026-11-21T10:02:00.000Z",
          },
        ],
        baselineActivities,
      ),
    ).toBe("msg-u1");
  });

  it("hides pending CTAs once superseded by an auto-shipped CTA and exposes findLatestAutoShippedCta", () => {
    const activities = [
      {
        id: "act-1",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        payload: { ctaId: "cta-pending", label: "Ship it", prompt: "Ship it" },
        createdAt: "2026-11-21T10:00:00.000Z",
        sequence: 1,
      },
      {
        id: "act-2",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        payload: {
          ctaId: "cta-auto",
          label: "Ship it",
          summary: "Auto-deploy release",
          prompt: "Ship it",
          autoShipped: true,
        },
        createdAt: "2026-11-21T10:05:00.000Z",
        sequence: 2,
      },
    ];

    expect(deriveActiveShipItCta({ activities, messages: [] })).toBeNull();
    expect(findLatestAutoShippedCta(activities)).toMatchObject({
      ctaId: "cta-auto",
      summary: "Auto-deploy release",
      autoShipped: true,
    });
  });

  it("triggers live auto-ship celebration without client clock checks and blocks cached sync, thread switch, and pagination replays", () => {
    const initialActivities = [
      {
        id: "act-10",
        kind: "tool.completed",
        createdAt: "2026-01-01T00:05:00.000Z",
        sequence: 10,
      },
    ];

    // While syncing/loading, tracker stays unseeded and never triggers.
    let state = advanceAutoShipCelebrationTracker(createAutoShipCelebrationTracker("env:t1"), {
      threadKey: "env:t1",
      ready: false,
      activities: initialActivities,
    });
    expect(state.triggerCta).toBeNull();
    expect(state.tracker.seeded).toBe(false);

    // Seed once ready (records highWater sequence=10).
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: true,
      activities: initialActivities,
    });
    expect(state.triggerCta).toBeNull();
    expect(state.tracker.seeded).toBe(true);

    // Loading older history page with an old auto-shipped CTA (sequence=3) must NOT trigger.
    const olderHistoryAutoShip = {
      id: "act-3",
      kind: SHIP_IT_CTA_ACTIVITY_KIND,
      payload: { ctaId: "cta-old-page", autoShipped: true },
      createdAt: "2026-01-01T00:01:00.000Z",
      sequence: 3,
    };
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: true,
      activities: [olderHistoryAutoShip, ...initialActivities],
    });
    expect(state.triggerCta).toBeNull();

    // Live auto-ship arrives (sequence=11) — even with server timestamp far from client clock, triggers ONCE.
    const liveAutoShip = {
      id: "act-11",
      kind: SHIP_IT_CTA_ACTIVITY_KIND,
      payload: { ctaId: "cta-live", summary: "Deploy v3", autoShipped: true },
      createdAt: "2026-01-01T00:06:00.000Z",
      sequence: 11,
    };
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: true,
      activities: [olderHistoryAutoShip, ...initialActivities, liveAutoShip],
    });
    expect(state.triggerCta?.ctaId).toBe("cta-live");

    // Re-rendering with same activities never replays.
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: true,
      activities: [olderHistoryAutoShip, ...initialActivities, liveAutoShip],
    });
    expect(state.triggerCta).toBeNull();

    // Re-entering syncing (reconnect catch-up) resets seeded; an auto-ship that occurred while disconnected must NOT replay on catch-up.
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: false,
      activities: [olderHistoryAutoShip, ...initialActivities, liveAutoShip],
    });
    const missedWhileOffline = {
      id: "act-12",
      kind: SHIP_IT_CTA_ACTIVITY_KIND,
      payload: { ctaId: "cta-offline", autoShipped: true },
      createdAt: "2026-01-01T00:07:00.000Z",
      sequence: 12,
    };
    state = advanceAutoShipCelebrationTracker(state.tracker, {
      threadKey: "env:t1",
      ready: true,
      activities: [olderHistoryAutoShip, ...initialActivities, liveAutoShip, missedWhileOffline],
    });
    expect(state.triggerCta).toBeNull();

    // Empty thread seeded with 0 activities triggers on its first live auto-ship.
    let emptyState = advanceAutoShipCelebrationTracker(createAutoShipCelebrationTracker("env:t2"), {
      threadKey: "env:t2",
      ready: true,
      activities: [],
    });
    expect(emptyState.triggerCta).toBeNull();
    emptyState = advanceAutoShipCelebrationTracker(emptyState.tracker, {
      threadKey: "env:t2",
      ready: true,
      activities: [
        {
          id: "act-first",
          kind: SHIP_IT_CTA_ACTIVITY_KIND,
          payload: { ctaId: "cta-first", autoShipped: true },
          createdAt: "2026-01-01T00:00:01.000Z",
          sequence: 1,
        },
      ],
    });
    expect(emptyState.triggerCta?.ctaId).toBe("cta-first");
  });
});
