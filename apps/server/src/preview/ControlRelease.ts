/**
 * Lets go of a chat's browser tabs once its agents stop working.
 *
 * An agent's page action makes it a tab's controller, and the person can take
 * the tab and later give it back. A chat that finished, or that the person
 * stopped, has nobody left to give it back to: the cover would stay on a page
 * no agent is driving, and Give back would hand the tab to a finished agent.
 * So when the chat that took a tab stops working for a few seconds, the tab
 * becomes the person's again, uncovered. That chat may be a side chat browsing
 * in its main chat's tabs; a busy side chat that never touched a tab does not
 * keep it covered. A tab claimed before the server recorded who took it falls
 * back to waiting for the main chat and all its side chats. An agent that
 * later acts on a tab claims it as usual.
 *
 * "Working" is the sidebar's rule (isThreadWorking): a turn in flight, queued
 * or scheduled work such as Agent mode's next turn, or background tasks still
 * running. The settle time bridges the moment between one turn ending and the
 * next being queued. A main chat this cannot read counts as working: wrongly
 * taking a tab from a person mid-task is worse than a cover left on a page.
 */
import { ThreadId } from "@t3tools/contracts";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { SqlClient } from "effect/unstable/sql";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { TabControlNotices } from "./ControlNotices.ts";
import { PreviewManager } from "./Manager.ts";

/** How often controlled tabs are checked. Nothing is read while no tab has a controller. */
const CHECK_INTERVAL = "2 seconds";
/** How long a chat must stay stopped before its tabs are released. */
export const CONTROL_RELEASE_SETTLE_MS = 4_000;

export const makeControlRelease = Effect.gen(function* () {
  const manager = yield* PreviewManager;
  const projections = yield* ProjectionSnapshotQuery;
  const sql = yield* SqlClient.SqlClient;
  // A tab whose agent was told the person took it over stays held until they
  // hand it back, even if that chat stops meanwhile: the hand-back notice is
  // what lets it carry on there.
  const notices = yield* Effect.serviceOption(TabControlNotices);
  const awaitingReturn = (tabId: string) =>
    Option.isSome(notices) && notices.value.awaitingReturn(tabId);
  /** When each controlling chat (per tab owner) was first seen stopped. */
  const stoppedSince = new Map<string, number>();

  // Tabs belong to a main chat; its side chats browse in them too.
  const anyAgentWorking = Effect.fn("PreviewControlRelease.anyAgentWorking")(function* (
    threadId: string,
    nowMs: number,
  ) {
    const main = yield* projections.getThreadShellById(ThreadId.make(threadId));
    if (Option.isNone(main) || isThreadWorking(main.value, nowMs)) return true;
    // Closed and deleted side chats no longer browse here.
    const sideChats = yield* sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM projection_threads
      WHERE side_chat_parent_thread_id = ${threadId}
        AND deleted_at IS NULL AND archived_at IS NULL`;
    for (const { threadId: sideChatId } of sideChats) {
      const shell = yield* projections.getThreadShellById(ThreadId.make(sideChatId));
      if (Option.isSome(shell) && isThreadWorking(shell.value, nowMs)) return true;
    }
    return false;
  });

  /**
   * Whether the chat that took the tabs still works. Unknown (a tab claimed
   * before this was recorded, or a controlling chat that is gone) falls back
   * to the owning chat and every side chat browsing with it.
   */
  const controllerWorking = Effect.fn("PreviewControlRelease.controllerWorking")(function* (
    ownerThreadId: string,
    controllerThreadId: string | null,
    nowMs: number,
  ) {
    if (controllerThreadId !== null) {
      const shell = yield* projections.getThreadShellById(ThreadId.make(controllerThreadId));
      if (Option.isSome(shell)) return isThreadWorking(shell.value, nowMs);
    }
    return yield* anyAgentWorking(ownerThreadId, nowMs);
  });

  /** One pass; returns the tabs it released. */
  return Effect.fn("PreviewControlRelease.check")(function* () {
    const { sessions } = yield* manager.list({});
    // Controlled tabs, grouped by owning chat and the chat that took them.
    const groups = new Map<
      string,
      { ownerThreadId: string; controllerThreadId: string | null; tabIds: Set<string> }
    >();
    for (const session of sessions) {
      if (session.controller === undefined) continue;
      if (session.controller === "user" && awaitingReturn(session.tabId)) continue;
      const controllerThreadId = session.controllerThreadId ?? null;
      const key = `${session.threadId}\u0000${controllerThreadId ?? ""}`;
      const group = groups.get(key) ?? {
        ownerThreadId: session.threadId,
        controllerThreadId,
        tabIds: new Set<string>(),
      };
      group.tabIds.add(session.tabId);
      groups.set(key, group);
    }
    for (const key of stoppedSince.keys()) {
      if (!groups.has(key)) stoppedSince.delete(key);
    }
    const released: string[] = [];
    for (const [key, group] of groups) {
      const nowMs = yield* Clock.currentTimeMillis;
      if (yield* controllerWorking(group.ownerThreadId, group.controllerThreadId, nowMs)) {
        stoppedSince.delete(key);
        continue;
      }
      const since = stoppedSince.get(key);
      if (since === undefined) {
        stoppedSince.set(key, nowMs);
        continue;
      }
      if (nowMs - since < CONTROL_RELEASE_SETTLE_MS) continue;
      stoppedSince.delete(key);
      released.push(...(yield* manager.releaseAgentControl(group.ownerThreadId, group.tabIds)));
    }
    return released;
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const check = yield* makeControlRelease;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(CHECK_INTERVAL).pipe(
          Effect.andThen(check()),
          Effect.catchCause((cause) =>
            Effect.logWarning("preview.control-release-failed", { cause }),
          ),
        ),
      ),
    );
  }),
);
