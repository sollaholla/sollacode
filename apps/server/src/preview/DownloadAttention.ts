/**
 * A download waiting for the person's answer gets their attention like any
 * other approval: the chat's agent rings them (when agents may call), and a
 * push reaches their devices. Both stop as soon as nothing is held any more.
 *
 * The rendering desktop reports each tab's held downloads as a bounded
 * summary (a count and the oldest file) on the tab's snapshot. They are summed
 * per chat here, so a page that starts thirty downloads is one episode: one
 * ring, one push, replaced in place, never one per file.
 */
import {
  ORCHESTRATOR_THREAD_ID,
  ThreadId,
  type PreviewEvent,
  type PreviewPendingDownloads,
} from "@t3tools/contracts";
import { ORCHESTRATOR_CALLER_ID } from "@t3tools/shared/orchestratorCaller";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { WebPush } from "../notifications/WebPush.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { AgentCalls } from "../vm/AgentCalls.ts";
import { resolveOwningVmAgent } from "../vm/owningAgent.ts";
import { PreviewManager } from "./Manager.ts";

/** One chat's held downloads, summed over its tabs. */
export interface HeldDownloads {
  readonly count: number;
  readonly first: PreviewPendingDownloads["first"];
}

export type DownloadAttentionChange =
  | {
      readonly _tag: "Started";
      readonly threadId: string;
      readonly key: string;
      readonly held: HeldDownloads;
    }
  | {
      readonly _tag: "Updated";
      readonly threadId: string;
      readonly key: string;
      readonly held: HeldDownloads;
    }
  | { readonly _tag: "Cleared"; readonly threadId: string; readonly key: string };

/**
 * Held downloads by chat and tab, and the episode each chat is in. An episode
 * runs from the first held download to the last one answered; its key is the
 * chat and the first download, so the next episode rings afresh instead of
 * being taken for a repeat.
 */
export function makeDownloadAttentionTracker() {
  const byThread = new Map<string, Map<string, PreviewPendingDownloads>>();
  const episodes = new Map<string, { readonly key: string; count: number }>();

  const summary = (threadId: string): HeldDownloads | null => {
    const tabs = byThread.get(threadId);
    if (tabs === undefined || tabs.size === 0) return null;
    let count = 0;
    let first: PreviewPendingDownloads["first"] | null = null;
    for (const held of tabs.values()) {
      count += held.count;
      first ??= held.first;
    }
    return first === null ? null : { count, first };
  };

  /** Applies one tab's report and says what the chat's episode did. */
  const apply = (
    threadId: string,
    tabId: string,
    pending: PreviewPendingDownloads | null,
  ): DownloadAttentionChange | null => {
    const tabs = byThread.get(threadId) ?? new Map<string, PreviewPendingDownloads>();
    if (pending === null) tabs.delete(tabId);
    else tabs.set(tabId, pending);
    if (tabs.size === 0) byThread.delete(threadId);
    else byThread.set(threadId, tabs);

    const held = summary(threadId);
    const episode = episodes.get(threadId);
    if (held === null) {
      if (episode === undefined) return null;
      episodes.delete(threadId);
      return { _tag: "Cleared", threadId, key: episode.key };
    }
    if (episode === undefined) {
      const key = `download:${threadId}:${held.first.id}`;
      episodes.set(threadId, { key, count: held.count });
      return { _tag: "Started", threadId, key, held };
    }
    if (episode.count === held.count) return null;
    episode.count = held.count;
    return { _tag: "Updated", threadId, key: episode.key, held };
  };

  return { apply };
}

/** What the person is told: the file when there is one, else how many wait. */
export function heldDownloadsText(held: HeldDownloads): {
  readonly title: string;
  readonly body: string;
} {
  const from = held.first.domain.length > 0 ? held.first.domain : "A page";
  return held.count === 1
    ? {
        title: "Download needs approval",
        body: `${from} wants to save ${held.first.fileName}. Allow or deny it in the browser tab.`,
      }
    : {
        title: `${held.count} downloads need approval`,
        body: `Starting with ${held.first.fileName} from ${from}. Allow or deny them in the browser tab.`,
      };
}

/** The tab report a preview event carries, or null when the tab went away. */
const reportOf = (
  event: PreviewEvent,
): { readonly pending: PreviewPendingDownloads | null } | null => {
  switch (event.type) {
    case "opened":
    case "navigated":
    case "resized":
      return { pending: event.snapshot.pendingDownloads ?? null };
    case "closed":
      return { pending: null };
    default:
      return null;
  }
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const manager = yield* PreviewManager;
    const calls = yield* AgentCalls;
    const push = yield* WebPush;
    const agents = yield* VmAgentStore;
    const projections = yield* ProjectionSnapshotQuery;
    const environmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
    const tracker = makeDownloadAttentionTracker();

    const announce = Effect.fn("DownloadAttention.announce")(
      function* (threadId: string, key: string, held: HeldDownloads, ring: boolean) {
        const text = heldDownloadsText(held);
        yield* push.publish({
          key,
          tag: key,
          kind: "request",
          ...text,
          path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        });
        if (!ring) return;
        // The orchestrator's chat rings as the orchestrator; any other chat
        // rings the agent it belongs to, when it belongs to one.
        const vmAgentId =
          threadId === ORCHESTRATOR_THREAD_ID
            ? Option.some(ORCHESTRATOR_CALLER_ID)
            : (yield* resolveOwningVmAgent({
                threadId: ThreadId.make(threadId),
                getAgentByThreadId: (id) => agents.getByThreadId(id),
                getThreadShellById: (id) => projections.getThreadShellById(id),
              })).pipe(Option.map((agent) => agent.vmAgentId));
        if (Option.isNone(vmAgentId)) return;
        yield* calls.ring({
          vmAgentId: vmAgentId.value,
          threadId: ThreadId.make(threadId),
          reason: "approval",
          topic: text.body,
          key,
        });
      },
      Effect.ignoreCause({ log: true }),
    );

    yield* manager.events.pipe(
      Stream.runForEach((event) => {
        const report = reportOf(event);
        if (report === null) return Effect.void;
        const change = tracker.apply(event.threadId, event.tabId, report.pending);
        if (change === null) return Effect.void;
        switch (change._tag) {
          case "Started":
            return announce(change.threadId, change.key, change.held, true);
          case "Updated":
            // The same notification, recounted in place; one ring is enough.
            return announce(change.threadId, change.key, change.held, false);
          case "Cleared":
            return Effect.all([calls.cancelByKey(change.key), push.cancel(change.key)], {
              discard: true,
            });
        }
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
);
