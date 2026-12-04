import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  claimForAgent,
  controlDisplayChanged,
  isHeldByUser,
  lapseIdleControl,
  lapseUserHold,
  notePageInput,
  releaseAgentControl,
  requestControl,
} from "./previewControl.ts";

const T0 = Date.parse("2026-11-18T10:00:00.000Z");
const WINDOW = 30 * 60 * 1000;
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const tab = (fields: Partial<PreviewSessionSnapshot> = {}): PreviewSessionSnapshot => ({
  threadId: "thread",
  tabId: "tab",
  navStatus: { _tag: "Success", url: "https://example.test/", title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: at(T0),
  ...fields,
});

describe("explicit preview tab control", () => {
  it("leaves a tab no agent has touched to the person", () => {
    const own = tab();
    expect(requestControl(own, T0, "user")).toBe(own);
    expect(notePageInput(own, T0)).toBe(own);
    expect(lapseUserHold(own, T0, WINDOW)).toBe(own);
  });

  it("gives the tab to an agent on its first page action, and only then", () => {
    const observed = claimForAgent(tab(), T0, false);
    expect(observed.refused).toBe(false);
    expect(observed.snapshot.controller).toBeUndefined();
    expect(observed.snapshot.lastAgentActivityAt).toBe(at(T0));
    const claimed = claimForAgent(tab(), T0, true);
    expect(claimed.snapshot.controller).toBe("agent");
  });

  it("hands the tab to the person on take-over, at once", () => {
    const agent = claimForAgent(tab(), T0, true).snapshot;
    const user = requestControl(agent, T0 + 1_000, "user");
    expect(user.controller).toBe("user");
    expect(user.userControlUntil).toBe(at(T0 + 31_000));
    expect(controlDisplayChanged(agent, user)).toBe(true);
  });

  it("refuses agent page actions while the person holds the tab, but records the agent", () => {
    const user = requestControl(claimForAgent(tab(), T0, true).snapshot, T0, "user");
    const refused = claimForAgent(user, T0 + 10_000, true);
    expect(refused).toMatchObject({ refused: true, userControlUntil: at(T0 + 30_000) });
    expect(refused.snapshot.controller).toBe("user");
    expect(refused.snapshot.lastAgentActivityAt).toBe(at(T0 + 10_000));
    // Reading the page is not acting on it.
    expect(claimForAgent(user, T0 + 10_000, false).refused).toBe(false);
  });

  it("extends the hold on page input without telling clients", () => {
    const user = requestControl(claimForAgent(tab(), T0, true).snapshot, T0, "user");
    const extended = notePageInput(user, T0 + 20_000);
    expect(extended.userControlUntil).toBe(at(T0 + 50_000));
    expect(controlDisplayChanged(user, extended)).toBe(false);
    expect(isHeldByUser(extended, T0 + 45_000)).toBe(true);
  });

  it("does not let input that leaks past the cover take an agent's tab", () => {
    const agent = claimForAgent(tab(), T0, true).snapshot;
    expect(notePageInput(agent, T0 + 1_000)).toBe(agent);
  });

  it("returns the tab to a live agent 30 seconds after the person's last input", () => {
    const user = requestControl(claimForAgent(tab(), T0, true).snapshot, T0, "user");
    expect(lapseUserHold(user, T0 + 29_999, WINDOW)).toBe(user);
    const back = lapseUserHold(user, T0 + 30_000, WINDOW);
    expect(back.controller).toBe("agent");
    expect(back.userControlUntil).toBeUndefined();
    // And the agent may act again straight away.
    expect(claimForAgent(user, T0 + 30_000, true).refused).toBe(false);
  });

  it("keeps an abandoned agent's tab with the person instead of re-covering it", () => {
    const agent = claimForAgent(tab(), T0, true).snapshot;
    const user = notePageInput(requestControl(agent, T0 + 25 * 60_000, "user"), T0 + WINDOW);
    const lapsed = lapseUserHold(user, T0 + WINDOW + 30_000, WINDOW);
    expect(lapsed.controller).toBe("user");
    expect(lapsed.userControlUntil).toBeUndefined();
    expect(controlDisplayChanged(user, lapsed)).toBe(true);
    // Nothing more to lapse, and a returning agent may take it back.
    expect(lapseUserHold(lapsed, T0 + 2 * WINDOW, WINDOW)).toBe(lapsed);
    expect(claimForAgent(lapsed, T0 + 2 * WINDOW, true).snapshot.controller).toBe("agent");
  });

  it("gives the tab back on request whether or not the hold has run out", () => {
    const user = requestControl(claimForAgent(tab(), T0, true).snapshot, T0, "user");
    const given = requestControl(user, T0 + 1_000, "agent");
    expect(given.controller).toBe("agent");
    expect(given.userControlUntil).toBeUndefined();
  });

  it("gives an explicitly returned tab a fresh control window", () => {
    const driven = claimForAgent(tab(), T0, true, "driving-chat").snapshot;
    const held = requestControl(driven, T0 + 1_000, "user");
    const handedBackAt = T0 + 2 * WINDOW;
    const returned = requestControl(held, handedBackAt, "agent");
    expect(lapseIdleControl(returned, handedBackAt + WINDOW - 1, WINDOW)).toBe(returned);
    expect(lapseIdleControl(returned, handedBackAt + WINDOW, WINDOW).controller).toBeUndefined();
  });

  it("keeps the person's hold while the agent is waiting on them in the page", () => {
    const user = requestControl(claimForAgent(tab(), T0, true).snapshot, T0, "user");
    const waiting = { ...user, attentionRequired: true };
    expect(lapseIdleControl(waiting, T0 + WINDOW + 60_000, WINDOW)).toBe(waiting);
    // And agents stay off it past the 30 seconds, until it is given back.
    expect(claimForAgent(waiting, T0 + 60_000, true)).toMatchObject({
      refused: true,
      userControlUntil: undefined,
    });
    expect(
      claimForAgent(requestControl(waiting, T0 + 61_000, "agent"), T0 + 61_000, true).refused,
    ).toBe(false);
  });

  it("hands every tab of a stopped chat to the person, with nothing to give back", () => {
    const driven = claimForAgent(tab(), T0, true).snapshot;
    const held = requestControl(driven, T0, "user");
    for (const before of [driven, held, { ...held, attentionRequired: true }]) {
      const after = releaseAgentControl(before);
      expect(after.controller).toBeUndefined();
      expect(after.userControlUntil).toBeUndefined();
      // Uncovered and not held, so no lapse hands it back to the agent later.
      expect(isHeldByUser(after, T0 + 1_000)).toBe(false);
      expect(lapseUserHold(after, T0 + 60_000, WINDOW)).toBe(after);
    }
    const untouched = tab();
    expect(releaseAgentControl(untouched)).toBe(untouched);
    // An agent that comes back claims it as usual.
    expect(claimForAgent(releaseAgentControl(held), T0 + 2_000, true).snapshot.controller).toBe(
      "agent",
    );
  });

  it("remembers which chat took the tab until control is let go", () => {
    const bySide = claimForAgent(tab(), T0, true, "side-chat").snapshot;
    expect(bySide.controllerThreadId).toBe("side-chat");
    expect(bySide.agentControlStartedAt).toBe(at(T0));
    const sameOwner = claimForAgent(bySide, T0 + 1, true, "side-chat").snapshot;
    expect(sameOwner.agentControlStartedAt).toBe(at(T0));
    expect(controlDisplayChanged(bySide, sameOwner)).toBe(false);
    // The person taking it over keeps the chat it would go back to.
    const held = requestControl(bySide, T0 + 5, "user");
    expect(held.controllerThreadId).toBe("side-chat");
    expect(held.agentControlStartedAt).toBeUndefined();
    expect(requestControl(held, T0 + 20, "agent").agentControlStartedAt).toBe(at(T0 + 20));
    expect(lapseUserHold(held, T0 + 30_005, WINDOW).agentControlStartedAt).toBe(at(T0 + 30_005));
    // The newest chat to act takes it over.
    const byMain = claimForAgent(bySide, T0 + 1, true, "main").snapshot;
    expect(byMain.controllerThreadId).toBe("main");
    expect(byMain.agentControlStartedAt).toBe(at(T0 + 1));
    expect(controlDisplayChanged(bySide, byMain)).toBe(true);
    // Looking without acting claims nothing.
    expect(
      claimForAgent(tab(), T0, false, "side-chat").snapshot.controllerThreadId,
    ).toBeUndefined();
    expect(releaseAgentControl(bySide).controllerThreadId).toBeUndefined();
    expect(releaseAgentControl(bySide).agentControlStartedAt).toBeUndefined();
  });

  it("never lets an unreadable hold time pin the tab", () => {
    const user = { ...tab(), controller: "user" as const, userControlUntil: "not-a-date" };
    expect(isHeldByUser(user, T0)).toBe(false);
    expect(claimForAgent(user, T0, true).refused).toBe(false);
  });
});
