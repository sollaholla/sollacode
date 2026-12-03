/**
 * Tells an agent's chat when the person takes over the browser tab it was
 * working in, and again when the tab is handed back.
 *
 * Only the chat that was driving the tab hears about it (the tab's controlling
 * chat, which may be a side chat), and only if it was working when the person
 * took over: a finished agent is never woken by a tab it no longer cares
 * about. The hand-back notice is what lets an agent that waited, or that
 * ended its turn, carry on in the same tab instead of opening a new one.
 *
 * Both notices land in the chat as messages Solla wrote, which clients fold
 * into chips. While a notice is waiting for its hand-back, ControlRelease
 * keeps the tab held even if that chat stops, so Give back still reaches it.
 */
import {
  CommandId,
  MessageId,
  ThreadId,
  type PreviewEvent,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import {
  TAB_CONTROL_RETURNED_MESSAGE_ID_PREFIX,
  TAB_CONTROL_TAKEN_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PreviewManager } from "./Manager.ts";

export type TabControlChange =
  | { readonly _tag: "Taken"; readonly tabId: string; readonly threadId: string }
  | { readonly _tag: "Returned"; readonly tabId: string; readonly threadId: string };

/**
 * Follows each tab's controller and says when the person took a tab an agent
 * chat controlled, and when a tab whose takeover was announced came back.
 * `announce` records that the takeover notice went out; a takeover nobody was
 * told about is never followed by a hand-back notice.
 */
export function makeTabControlTracker() {
  const controllers = new Map<string, PreviewSessionSnapshot["controller"]>();
  const awaiting = new Map<string, string>();

  const apply = (
    tabId: string,
    snapshot: Pick<PreviewSessionSnapshot, "controller" | "controllerThreadId"> | null,
  ): TabControlChange | null => {
    if (snapshot === null) {
      controllers.delete(tabId);
      awaiting.delete(tabId);
      return null;
    }
    const previous = controllers.get(tabId);
    controllers.set(tabId, snapshot.controller);
    if (previous === snapshot.controller) return null;
    if (snapshot.controller === "user") {
      const threadId = snapshot.controllerThreadId;
      return previous === "agent" && threadId !== undefined
        ? { _tag: "Taken", tabId, threadId }
        : null;
    }
    if (previous !== "user") return null;
    const threadId = awaiting.get(tabId);
    awaiting.delete(tabId);
    // Released to nobody (the chat stopped and nothing was pending): no one to tell.
    if (threadId === undefined || snapshot.controller === undefined) return null;
    return { _tag: "Returned", tabId, threadId };
  };

  return {
    apply,
    announce: (tabId: string, threadId: string) => {
      awaiting.set(tabId, threadId);
    },
    awaitingReturn: (tabId: string) => awaiting.has(tabId),
  };
}

/** The tab as an agent knows it: its title, or its address when it has none. */
const tabLabel = (snapshot: PreviewSessionSnapshot | undefined, tabId: string) => {
  const status = snapshot?.navStatus;
  const name =
    status === undefined || status._tag === "Idle"
      ? "an empty tab"
      : status.title.trim() || String(status.url);
  return `"${name}" (tabId ${tabId})`;
};

export function tabControlNoticeText(
  change: TabControlChange,
  snapshot: PreviewSessionSnapshot | undefined,
): string {
  const tab = tabLabel(snapshot, change.tabId);
  return change._tag === "Taken"
    ? `The person took over the browser tab ${tab} you were working in. Wait for it: don't open a new tab to redo this work there, and don't end the turn or reply AGENT_STOP because of it. You will get a message here when they hand it back.`
    : `The person handed the browser tab ${tab} back to you. Carry on in that same tab. Check the page first, since they may have changed it.`;
}

/** The snapshot a preview event carries, or null when the tab went away. */
const snapshotOf = (event: PreviewEvent): PreviewSessionSnapshot | null | undefined => {
  switch (event.type) {
    case "opened":
    case "navigated":
    case "resized":
      return event.snapshot;
    case "closed":
      return null;
    default:
      return undefined;
  }
};

export class TabControlNotices extends Context.Service<
  TabControlNotices,
  { readonly awaitingReturn: (tabId: string) => boolean }
>()("t3/preview/ControlNotices/TabControlNotices") {}

export const layer = Layer.effect(
  TabControlNotices,
  Effect.gen(function* () {
    const manager = yield* PreviewManager;
    const engine = yield* OrchestrationEngineService;
    const projections = yield* ProjectionSnapshotQuery;
    const tracker = makeTabControlTracker();

    const notify = Effect.fn("TabControlNotices.notify")(
      function* (change: TabControlChange, snapshot: PreviewSessionSnapshot | undefined) {
        const shell = yield* projections.getThreadShellById(ThreadId.make(change.threadId));
        if (Option.isNone(shell)) return;
        const nowMs = yield* Clock.currentTimeMillis;
        if (change._tag === "Taken") {
          // An agent that was not working is not waiting on this tab.
          if (!isThreadWorking(shell.value, nowMs)) return;
          tracker.announce(change.tabId, change.threadId);
        }
        const prefix =
          change._tag === "Taken"
            ? TAB_CONTROL_TAKEN_MESSAGE_ID_PREFIX
            : TAB_CONTROL_RETURNED_MESSAGE_ID_PREFIX;
        yield* engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(NodeCrypto.randomUUID()),
          threadId: shell.value.id,
          message: {
            messageId: MessageId.make(`${prefix}${change.tabId}:${NodeCrypto.randomUUID()}`),
            role: "user",
            text: tabControlNoticeText(change, snapshot),
            attachments: [],
          },
          runtimeMode: shell.value.runtimeMode,
          interactionMode: shell.value.interactionMode,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        });
      },
      Effect.ignoreCause({ log: true }),
    );

    yield* manager.events.pipe(
      Stream.runForEach((event) => {
        const snapshot = snapshotOf(event);
        if (snapshot === undefined) return Effect.void;
        const change = tracker.apply(event.tabId, snapshot);
        return change === null ? Effect.void : notify(change, snapshot ?? undefined);
      }),
      Effect.forkScoped({ startImmediately: true }),
    );

    return { awaitingReturn: tracker.awaitingReturn };
  }),
);
