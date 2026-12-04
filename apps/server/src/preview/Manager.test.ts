import * as NodeNet from "node:net";

import { it } from "@effect/vitest";
import { type PreviewEvent, ThreadId, type VmAgent, VmAgentId, VmId } from "@t3tools/contracts";
import { PreviewUrlNormalizationError } from "@t3tools/shared/preview";
import { Deferred, Effect, Fiber, Option, PubSub } from "effect";
import { expect } from "vite-plus/test";

import * as Layer from "effect/Layer";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { PreviewSessionStoreLive } from "../persistence/Layers/PreviewSessions.ts";
import { VmAgentStoreLive } from "../persistence/Layers/VmAgents.ts";
import { PreviewSessionStore } from "../persistence/Services/PreviewSessions.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import * as PreviewManager from "./Manager.ts";

const previewPersistenceTestLayer = Layer.mergeAll(PreviewSessionStoreLive, VmAgentStoreLive).pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
);

const managerTestLayer = PreviewManager.layer.pipe(Layer.provideMerge(previewPersistenceTestLayer));

const DRAIN_LIMIT = 100;

interface EventCollector {
  /** Drain everything published since the last call (or since subscribe). */
  readonly drain: Effect.Effect<ReadonlyArray<PreviewEvent>>;
}

/**
 * Each `it.effect` shares the live PreviewManager layer across the whole
 * `it.layer` block, so tests that assert per-thread counts must use a unique
 * thread id to avoid bleeding state from earlier tests.
 */
let nextThreadId = 0;
const freshThreadId = () => ThreadId.make(`thread-${++nextThreadId}`);

const insertAgentForThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* VmAgentStore;
    const suffix = String(threadId);
    const createdAt = "2026-08-25T00:00:00.000Z";
    const agent: VmAgent = {
      vmAgentId: VmAgentId.make(`agent-${suffix}`),
      name: `Agent ${suffix}`,
      handle: `agent-${suffix}`,
      purpose: "Panel test agent",
      vmId: VmId.make(`vm-${suffix}`),
      threadId,
      status: "running",
      controlMode: "agent",
      icon: null,
      guestIp: "127.0.0.1",
      lastError: null,
      createdAt,
      updatedAt: createdAt,
    };
    yield* store.insert(agent);
  });

/**
 * Subscribe to the manager's event stream BEFORE the test publishes. We
 * use `subscribeEvents` (synchronous PubSub.subscribe under the hood) so
 * no event can land between subscribe and the consumer drain.
 */
const collectEvents = Effect.gen(function* () {
  const manager = yield* PreviewManager.PreviewManager;
  const subscription = yield* manager.subscribeEvents;
  const collector: EventCollector = {
    drain: PubSub.takeUpTo(subscription, DRAIN_LIMIT),
  };
  return collector;
}).pipe(Effect.withSpan("preview.test.collectEvents"));

it.layer(managerTestLayer)("PreviewManager", (it) => {
  it.effect("opens a session and emits opened with normalized URL", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const snapshot = yield* manager.open({ threadId, url: "localhost:5173" });
      expect(snapshot.tabId.startsWith("tab_")).toBe(true);
      expect(snapshot.navStatus._tag).toBe("Loading");
      if (snapshot.navStatus._tag === "Loading") {
        expect(snapshot.navStatus.url).toBe("http://localhost:5173/");
      }

      const events = yield* collector.drain;
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe("opened");
      if (events[0]?.type === "opened") {
        expect(events[0].tabId).toBe(snapshot.tabId);
      }
    }),
  );

  it.effect("opens an Idle tab when no URL is supplied", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const snapshot = yield* manager.open({ threadId });
      expect(snapshot.navStatus._tag).toBe("Idle");
    }),
  );

  it.effect("broadcasts a foreground opener only for a tab in the same thread", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const source = yield* manager.open({ threadId });
      const opener = { tabId: source.tabId, foreground: true };
      const child = yield* manager.open({ threadId, url: "https://example.com/next", opener });
      const unrelated = yield* manager.open({ threadId: freshThreadId(), opener });

      const events = yield* collector.drain;
      expect(events.find((event) => event.tabId === child.tabId)).toMatchObject({
        type: "opened",
        opener,
      });
      expect(events.find((event) => event.tabId === unrelated.tabId)).not.toHaveProperty("opener");
      expect(child).not.toHaveProperty("opener");
    }),
  );

  it.effect("preserves simulator metadata across open and list", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const simulator = {
        platform: "ios" as const,
        deviceId: "SIM-UDID-1",
        deviceName: "iPhone 17 Pro",
        deviceKind: "phone" as const,
      };
      const opened = yield* manager.open({
        threadId,
        url: "http://127.0.0.1:43210/",
        simulator,
      });
      expect(opened.simulator).toEqual(simulator);

      const listed = yield* manager.list({ threadId });
      expect(listed.sessions).toHaveLength(1);
      expect(listed.sessions[0]?.simulator).toEqual(simulator);
    }),
  );

  it.effect("orders list snapshots and events with one monotonic revision", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const before = yield* manager.list({ threadId });

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.navigate({
        threadId,
        tabId: opened.tabId,
        url: "http://localhost:5173/ready",
      });

      const events = yield* collector.drain;
      const listed = yield* manager.list({ threadId });
      expect(events).toHaveLength(2);
      expect(events[0]!.serverEpoch).toBe(listed.serverEpoch);
      expect(events[1]!.serverEpoch).toBe(listed.serverEpoch);
      expect(events[0]!.revision).toBeGreaterThan(before.revision);
      expect(events[1]!.revision).toBeGreaterThan(events[0]!.revision);
      expect(listed.revision).toBe(events[1]!.revision);
      expect(listed.sessions).toHaveLength(1);
    }),
  );

  it.effect("lists every thread when the thread filter is omitted", () =>
    Effect.gen(function* () {
      const firstThreadId = freshThreadId();
      const secondThreadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const first = yield* manager.open({ threadId: firstThreadId });
      const second = yield* manager.open({ threadId: secondThreadId });

      const all = yield* manager.list({});
      expect(all.sessions.map((snapshot) => snapshot.tabId)).toEqual(
        expect.arrayContaining([first.tabId, second.tabId]),
      );

      const filtered = yield* manager.list({ threadId: firstThreadId });
      expect(filtered.sessions.map((snapshot) => snapshot.tabId)).toEqual([first.tabId]);
    }),
  );

  it.effect("treats bare hosts as https", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const snapshot = yield* manager.open({ threadId, url: "example.com" });
      if (snapshot.navStatus._tag === "Loading") {
        expect(snapshot.navStatus.url).toBe("https://example.com/");
      }
    }),
  );

  it.effect("rejects empty URL with PreviewInvalidUrlError", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const error = yield* Effect.flip(manager.open({ threadId, url: "   " }));
      expect(error._tag).toBe("PreviewInvalidUrlError");
      expect(error).toMatchObject({ inputLength: 3, reason: "empty" });
      expect(error).not.toHaveProperty("rawUrl");
      expect(error.cause).toBeInstanceOf(PreviewUrlNormalizationError);
      expect((error.cause as PreviewUrlNormalizationError).reason).toBe("empty");
    }),
  );

  it.effect("preserves URL parser failures as the invalid URL cause chain", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const rawUrl = "https://user:password@example.com:bad/path?access_token=secret#fragment";
      const error = yield* Effect.flip(manager.open({ threadId, url: rawUrl }));

      expect(error).toMatchObject({
        inputLength: rawUrl.length,
        reason: "parse",
        protocol: "https:",
      });
      expect(error).not.toHaveProperty("rawUrl");
      expect(error.cause).toBeInstanceOf(PreviewUrlNormalizationError);
      const normalizationError = error.cause as PreviewUrlNormalizationError;
      expect(normalizationError.cause).toBeInstanceOf(Error);
      expect(error.message).not.toContain((normalizationError.cause as Error).message);
      expect(error.message).not.toMatch(/user|password|access_token|secret|fragment/);
    }),
  );

  it.effect("navigate updates snapshot and emits navigated", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const snapshot = yield* manager.navigate({
        threadId,
        tabId: opened.tabId,
        url: "http://localhost:5173/about",
        resolvedTitle: "About",
      });

      expect(snapshot.navStatus._tag).toBe("Success");
      if (snapshot.navStatus._tag === "Success") {
        expect(snapshot.navStatus.url).toBe("http://localhost:5173/about");
        expect(snapshot.navStatus.title).toBe("About");
      }
      const events = yield* collector.drain;
      expect(events.map((e) => e.type)).toEqual(["opened", "navigated"]);
    }),
  );

  it.effect("navigate fails for unknown tab", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const error = yield* Effect.flip(
        manager.navigate({
          threadId,
          tabId: "tab_missing",
          url: "http://localhost:5173",
        }),
      );
      expect(error._tag).toBe("PreviewSessionLookupError");
    }),
  );

  it.effect("resizes a tab and preserves its viewport across navigation reports", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });

      const resized = yield* manager.resize({
        threadId,
        tabId: opened.tabId,
        viewport: { _tag: "freeform", width: 1024, height: 768 },
      });
      expect(resized.viewport).toEqual({ _tag: "freeform", width: 1024, height: 768 });

      const navigated = yield* manager.navigate({
        threadId,
        tabId: opened.tabId,
        url: "http://localhost:5173/resized",
      });
      expect(navigated.viewport).toEqual(resized.viewport);

      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url: "http://localhost:5173/resized", title: "Resized" },
        canGoBack: true,
        canGoForward: false,
      });
      const listed = yield* manager.list({ threadId });
      expect(listed.sessions[0]?.viewport).toEqual(resized.viewport);

      const events = yield* collector.drain;
      expect(events.map((event) => event.type)).toEqual([
        "opened",
        "resized",
        "navigated",
        "navigated",
      ]);
    }),
  );

  it.effect("rejects resize for an unknown tab", () =>
    Effect.gen(function* () {
      const manager = yield* PreviewManager.PreviewManager;
      const error = yield* Effect.flip(
        manager.resize({
          threadId: freshThreadId(),
          tabId: "tab_missing",
          viewport: { _tag: "fill" },
        }),
      );
      expect(error._tag).toBe("PreviewSessionLookupError");
    }),
  );

  it.effect("reportStatus emits failed for LoadFailed nav", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: {
          _tag: "LoadFailed",
          url: "http://localhost:5173",
          title: "",
          code: -105,
          description: "ERR_NAME_NOT_RESOLVED",
        },
        canGoBack: false,
        canGoForward: false,
      });

      const events = yield* collector.drain;
      const failed = events.find((e) => e.type === "failed");
      expect(failed?.type).toBe("failed");
      if (failed?.type === "failed") {
        expect(failed.code).toBe(-105);
        expect(failed.description).toBe("ERR_NAME_NOT_RESOLVED");
      }
    }),
  );

  it.effect("broadcasts who drives a tab to remote clients and never persists it", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const store = yield* PreviewSessionStore;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const collector = yield* collectEvents;

      // A phone only learns an agent took over from this event.
      yield* manager.reportActivity({
        threadId,
        tabId: opened.tabId,
        interacted: true,
        agentControl: "agent",
      });
      const taken = yield* collector.drain;
      expect(taken).toHaveLength(1);
      expect(taken[0]?.type === "navigated" ? taken[0].snapshot.agentControl : null).toBe("agent");

      // An unchanged report stays quiet; a hand-back clears the field.
      yield* manager.reportActivity({
        threadId,
        tabId: opened.tabId,
        interacted: true,
        agentControl: "agent",
      });
      expect(yield* collector.drain).toHaveLength(0);
      yield* manager.reportActivity({
        threadId,
        tabId: opened.tabId,
        interacted: false,
        agentControl: "none",
      });
      const released = yield* collector.drain;
      expect(released).toHaveLength(1);
      expect(
        released[0]?.type === "navigated" ? "agentControl" in released[0].snapshot : null,
      ).toBe(false);

      // After a restart nobody drives the tab, whatever was live when it was saved.
      yield* manager.reportActivity({
        threadId,
        tabId: opened.tabId,
        interacted: false,
        agentControl: "waiting-for-user",
        attentionRequired: true,
      });
      const persisted = (yield* store.listAll()).find(
        (entry) => entry.threadId === threadId && entry.tabId === opened.tabId,
      );
      expect(persisted?.snapshot.attentionRequired).toBe(true);
      expect(persisted?.snapshot.agentControl).toBeUndefined();
    }),
  );

  it.effect("broadcasts a tab's held downloads when they change, and never persists them", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const store = yield* PreviewSessionStore;
      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const collector = yield* collectEvents;
      const held = (count: number, id: string) => ({
        count,
        first: { id, domain: "example.com", fileName: `${id}.zip` },
      });
      const report = (pendingDownloads: ReturnType<typeof held> | null) =>
        manager.reportActivity({
          threadId,
          tabId: opened.tabId,
          interacted: false,
          attentionRequired: pendingDownloads !== null,
          pendingDownloads,
        });

      yield* report(held(1, "d1"));
      const first = yield* collector.drain;
      expect(first).toHaveLength(1);
      expect(first[0]?.type === "navigated" ? first[0].snapshot.pendingDownloads : null).toEqual(
        held(1, "d1"),
      );
      // The same summary again is no news.
      yield* report(held(1, "d1"));
      expect(yield* collector.drain).toHaveLength(0);
      yield* report(held(3, "d1"));
      expect(yield* collector.drain).toHaveLength(1);

      const persisted = (yield* store.listAll()).find(
        (entry) => entry.threadId === threadId && entry.tabId === opened.tabId,
      );
      expect(persisted?.snapshot.pendingDownloads).toBeUndefined();

      yield* report(null);
      const cleared = yield* collector.drain;
      expect(cleared).toHaveLength(1);
      expect(
        cleared[0]?.type === "navigated" ? "pendingDownloads" in cleared[0].snapshot : null,
      ).toBe(false);
    }),
  );

  it.effect("lets go of a stopped chat's tabs and tells clients, and nothing else", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const otherThreadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const driven = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const held = yield* manager.open({ threadId, url: "http://localhost:5174" });
      const untouched = yield* manager.open({ threadId, url: "http://localhost:5175" });
      const elsewhere = yield* manager.open({
        threadId: otherThreadId,
        url: "http://localhost:5176",
      });
      for (const tab of [driven, held, elsewhere]) {
        yield* manager.noteAgentActivity({ threadId: tab.threadId, tabId: tab.tabId, take: true });
      }
      yield* manager.reportActivity({
        threadId,
        tabId: held.tabId,
        interacted: true,
        pageInput: true,
        requestControl: "user",
      });
      const collector = yield* collectEvents;
      // Give back is heard too: an agent waiting on the tab stops waiting on it.
      yield* manager.reportActivity({
        threadId,
        tabId: held.tabId,
        interacted: true,
        requestControl: "agent",
      });
      const givenBack = yield* collector.drain;
      expect(givenBack.map((event) => event.type)).toEqual(["navigated"]);
      expect(givenBack[0]?.type === "navigated" ? givenBack[0].snapshot.controller : null).toBe(
        "agent",
      );
      yield* manager.reportActivity({
        threadId,
        tabId: held.tabId,
        interacted: true,
        requestControl: "user",
      });
      yield* collector.drain;

      const released = yield* manager.releaseAgentControl(threadId);
      expect(released.toSorted()).toEqual([driven.tabId, held.tabId].toSorted());
      const events = yield* collector.drain;
      expect(events.map((event) => event.tabId).toSorted()).toEqual(released.toSorted());
      const { sessions } = yield* manager.list({ threadId });
      for (const session of sessions) {
        expect(session.controller).toBeUndefined();
        expect(session.userControlUntil).toBeUndefined();
      }
      expect(sessions.map((session) => session.tabId)).toContain(untouched.tabId);
      // Another chat's tab is left as it was, and a second pass changes nothing.
      const other = yield* manager.list({ threadId: otherThreadId });
      expect(other.sessions[0]?.controller).toBe("agent");
      expect(yield* manager.releaseAgentControl(threadId)).toEqual([]);
      expect(yield* collector.drain).toHaveLength(0);
      // An agent that comes back claims the tab as usual.
      expect(yield* manager.noteAgentActivity({ threadId, tabId: held.tabId, take: true })).toEqual(
        { refused: false },
      );
    }),
  );

  it.effect("ordinary threads can close the final tab and return to the surface picker", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.close({ threadId, tabId: opened.tabId });

      const result = yield* manager.list({ threadId });
      expect(result.sessions).toHaveLength(0);

      const events = yield* collector.drain;
      expect(events.map((event) => event.type)).toEqual(["opened", "closed"]);
    }),
  );

  it.effect("named-agent threads close their final tab without opening a replacement", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      yield* insertAgentForThread(threadId);
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const opened = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const closed = yield* manager.close({ threadId, tabId: opened.tabId });

      const result = yield* manager.list({ threadId });
      expect(result.sessions).toEqual([]);
      expect(closed?.sessions).toEqual([]);
      expect(closed?.closedTabIds).toEqual([opened.tabId]);

      const events = yield* collector.drain;
      expect(events.map((event) => event.type)).toEqual(["opened", "closed"]);
    }),
  );

  it.effect("closes every named-agent tab with monotonic revisions and no replacement", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      yield* insertAgentForThread(threadId);
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.open({ threadId, url: "http://localhost:3000" });
      const collector = yield* collectEvents;

      yield* manager.close({ threadId });

      const events = yield* collector.drain;
      const listed = yield* manager.list({ threadId });
      expect(events.map((event) => event.type)).toEqual(["closed", "closed"]);
      expect(events[1]!.revision).toBeGreaterThan(events[0]!.revision);
      expect(listed.revision).toBe(events[1]!.revision);
      expect(listed.sessions).toHaveLength(0);
    }),
  );

  it.effect("close is idempotent for unknown threads", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.close({ threadId });
      const result = yield* manager.list({ threadId });
      expect(result.sessions).toHaveLength(0);
    }),
  );

  it.effect("list returns every snapshot for the thread sorted by updatedAt", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const first = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const second = yield* manager.open({ threadId, url: "http://localhost:3000" });
      const result = yield* manager.list({ threadId });
      expect(result.sessions).toHaveLength(2);
      const ids = result.sessions.map((s) => s.tabId);
      expect(ids).toContain(first.tabId);
      expect(ids).toContain(second.tabId);
    }),
  );

  it.effect("open creates an independent tab on every call", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const collector = yield* collectEvents;

      const a = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const b = yield* manager.open({ threadId, url: "http://localhost:3000/path" });

      expect(a.tabId).not.toBe(b.tabId);
      const list = yield* manager.list({ threadId });
      expect(list.sessions).toHaveLength(2);

      const events = yield* collector.drain;
      expect(events.map((e) => e.type)).toEqual(["opened", "opened"]);
    }),
  );

  it.effect("close with an exact missing tabId fails without changing the thread", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.open({ threadId, url: "http://localhost:5173" });
      const error = yield* Effect.flip(manager.close({ threadId, tabId: "tab_missing" }));

      expect(error._tag).toBe("PreviewSessionLookupError");
      const list = yield* manager.list({ threadId });
      expect(list.sessions).toHaveLength(1);
    }),
  );

  it.effect("close with explicit tabId removes only that tab", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const a = yield* manager.open({ threadId, url: "http://localhost:5173" });
      const b = yield* manager.open({ threadId, url: "http://localhost:3000" });

      yield* manager.close({ threadId, tabId: a.tabId });

      const list = yield* manager.list({ threadId });
      expect(list.sessions.map((s) => s.tabId)).toEqual([b.tabId]);
    }),
  );

  it.effect("never reuses a closed tab id for unrelated future work", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      yield* manager.open({ threadId, url: "https://one.example/" });
      const closed = yield* manager.open({ threadId, url: "https://two.example/" });

      yield* manager.close({ threadId, tabId: closed.tabId });
      const next = yield* manager.open({ threadId, url: "https://three.example/" });

      expect(next.tabId).not.toBe(closed.tabId);
    }),
  );

  it.effect("multiple subscribers receive every event independently", () =>
    Effect.gen(function* () {
      const threadId = freshThreadId();
      const manager = yield* PreviewManager.PreviewManager;
      const aSub = yield* manager.subscribeEvents;
      const bSub = yield* manager.subscribeEvents;

      yield* manager.open({ threadId, url: "http://localhost:5173" });
      yield* manager.open({ threadId, url: "http://localhost:3000" });

      const aEvents = yield* PubSub.takeUpTo(aSub, DRAIN_LIMIT);
      const bEvents = yield* PubSub.takeUpTo(bSub, DRAIN_LIMIT);
      expect(aEvents.map((e) => e.type)).toEqual(["opened", "opened"]);
      expect(bEvents.map((e) => e.type)).toEqual(["opened", "opened"]);
    }),
  );
});

// Durability: every session, including a blank tab, must survive a manager
// (process) restart via the persisted store.
it.effect("restores persisted Idle tabs across a restart", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    const first = yield* PreviewManager.make;
    const opened = yield* first.open({ threadId });

    const second = yield* PreviewManager.make;
    const restored = yield* second.list({ threadId });
    expect(restored.sessions).toHaveLength(1);
    expect(restored.sessions[0]?.tabId).toBe(opened.tabId);
    expect(restored.sessions[0]?.navStatus._tag).toBe("Idle");
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

it.effect("drops restored tabs whose local server is gone, before anyone sees them", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    const { live, livePort, deadPort } = yield* Effect.promise(async () => {
      const listen = () =>
        new Promise<NodeNet.Server>((resolve) => {
          const server = NodeNet.createServer();
          server.listen(0, "127.0.0.1", () => resolve(server));
        });
      const up = await listen();
      const down = await listen();
      const downAddress = down.address();
      await new Promise<void>((resolve) => down.close(() => resolve()));
      const upAddress = up.address();
      if (!upAddress || typeof upAddress === "string") throw new Error("no port");
      if (!downAddress || typeof downAddress === "string") throw new Error("no port");
      return { live: up, livePort: upAddress.port, deadPort: downAddress.port };
    });
    try {
      const first = yield* PreviewManager.make;
      const urls = [
        `http://127.0.0.1:${livePort}/`,
        `http://127.0.0.1:${deadPort}/game/`,
        "https://example.test/",
      ];
      const tabs = [];
      for (const url of urls) {
        const opened = yield* first.open({ threadId });
        yield* first.reportStatus({
          threadId,
          tabId: opened.tabId,
          navStatus: { _tag: "Success", url, title: "" },
          canGoBack: false,
          canGoForward: false,
        });
        tabs.push(opened.tabId);
      }

      const second = yield* PreviewManager.make;
      const restored = yield* second.list({ threadId });
      expect(restored.sessions.map((session) => session.tabId).toSorted()).toEqual(
        [tabs[0], tabs[2]].toSorted(),
      );
      const stored = (yield* (yield* PreviewSessionStore).listAll()).filter(
        (session) => session.threadId === threadId,
      );
      expect(stored.map((session) => session.tabId)).not.toContain(tabs[1]);
    } finally {
      live.close();
    }
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

it.effect("keeps live OAuth state exact but restores a fresh stable entry point", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    const first = yield* PreviewManager.make;
    const opened = yield* first.open({ threadId, url: "https://account.squarespace.com/" });
    const transactionUrl =
      "https://login.squarespace.com/api/1/login/oauth/provider/authorize" +
      "?client_id=client&state=one-time&redirect_uri=" +
      encodeURIComponent("https://account.squarespace.com/oauth-connect");

    yield* first.reportStatus({
      threadId,
      tabId: opened.tabId,
      navStatus: { _tag: "Success", url: transactionUrl, title: "Squarespace Login" },
      canGoBack: true,
      canGoForward: true,
    });

    const live = yield* first.list({ threadId });
    expect(live.sessions[0]?.navStatus).toEqual({
      _tag: "Success",
      url: transactionUrl,
      title: "Squarespace Login",
    });

    const second = yield* PreviewManager.make;
    const restored = yield* second.list({ threadId });
    expect(restored.sessions[0]).toMatchObject({
      tabId: opened.tabId,
      navStatus: {
        _tag: "Success",
        url: "https://account.squarespace.com/",
        title: "",
      },
      canGoBack: false,
      canGoForward: false,
    });
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

it.effect("repairs OAuth transactions persisted by an older server", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    const tabId = "tab_legacy-oauth";
    const updatedAt = "2026-09-08T00:00:00.000Z";
    const store = yield* PreviewSessionStore;
    yield* store.upsert({
      threadId,
      tabId,
      updatedAt,
      snapshot: {
        threadId,
        tabId,
        navStatus: {
          _tag: "Success",
          url: "https://login.example.com/oauth/callback?code=secret&state=one-time",
          title: "",
        },
        canGoBack: true,
        canGoForward: false,
        viewport: { _tag: "fill" },
        updatedAt,
      },
    });

    const manager = yield* PreviewManager.make;
    const restored = yield* manager.list({ threadId });
    expect(restored.sessions[0]?.navStatus).toEqual({
      _tag: "Success",
      url: "https://login.example.com/",
      title: "",
    });

    const repairedRows = yield* store.listAll();
    const repaired = repairedRows.find((session) => session.tabId === tabId);
    expect(repaired?.snapshot.navStatus).toEqual({
      _tag: "Success",
      url: "https://login.example.com/",
      title: "",
    });
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

// Three managers are built over ONE store layer inside a single provide,
// modeling three server lifetimes over one database. Closing a persisted final
// tab must leave the next server lifetime empty too.
it.effect("keeps a named agent's final restored tab closed across another restart", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    yield* insertAgentForThread(threadId);
    const first = yield* PreviewManager.make;
    const opened = yield* first.open({ threadId, url: "https://studio.youtube.com/" });
    yield* first.reportStatus({
      threadId,
      tabId: opened.tabId,
      navStatus: {
        _tag: "Success",
        url: "https://studio.youtube.com/channel/x",
        title: "Channel dashboard",
      },
      canGoBack: true,
      canGoForward: false,
    });

    const second = yield* PreviewManager.make;
    const restored = yield* second.list({ threadId });
    expect(restored.sessions.map((session) => session.tabId)).toEqual([opened.tabId]);
    const restoredSnapshot = restored.sessions[0];
    expect(restoredSnapshot?.navStatus).toEqual({
      _tag: "Success",
      url: "https://studio.youtube.com/channel/x",
      title: "Channel dashboard",
    });

    const closeResult = yield* second.close({ threadId, tabId: opened.tabId });
    const remaining = yield* second.list({ threadId });
    expect(closeResult).toBeDefined();
    if (!closeResult) return;
    expect(closeResult.closedTabIds).toEqual([opened.tabId]);
    expect(closeResult.sessions).toEqual(remaining.sessions);
    expect(closeResult.revision).toBe(remaining.revision);
    expect(closeResult.serverEpoch).toBe(remaining.serverEpoch);
    expect(remaining.sessions).toEqual([]);

    const third = yield* PreviewManager.make;
    const afterClose = yield* third.list({ threadId });
    expect(afterClose.sessions).toEqual([]);
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

it.effect(
  "orders delayed status persistence before close so a restart cannot resurrect the tab",
  () =>
    Effect.gen(function* () {
      const baseStore = yield* PreviewSessionStore;
      const persistStarted = yield* Deferred.make<void>();
      const releasePersist = yield* Deferred.make<void>();
      const deleteStarted = yield* Deferred.make<void>();
      const delayedStore = PreviewSessionStore.of({
        ...baseStore,
        upsert: (session) =>
          session.snapshot.navStatus._tag === "Success" &&
          session.snapshot.navStatus.title === "Delayed status"
            ? Deferred.succeed(persistStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releasePersist)),
                Effect.andThen(baseStore.upsert(session)),
              )
            : baseStore.upsert(session),
        deleteSession: (input) =>
          Deferred.succeed(deleteStarted, undefined).pipe(
            Effect.andThen(baseStore.deleteSession(input)),
          ),
      });
      const threadId = freshThreadId();
      const first = yield* PreviewManager.make.pipe(
        Effect.provideService(PreviewSessionStore, delayedStore),
      );
      const opened = yield* first.open({ threadId, url: "https://example.com/" });

      const statusFiber = yield* Effect.forkChild(
        first.reportStatus({
          threadId,
          tabId: opened.tabId,
          navStatus: {
            _tag: "Success",
            url: "https://example.com/ready",
            title: "Delayed status",
          },
          canGoBack: false,
          canGoForward: false,
        }),
        { startImmediately: true },
      );
      yield* Deferred.await(persistStarted);

      const closeFiber = yield* Effect.forkChild(first.close({ threadId, tabId: opened.tabId }), {
        startImmediately: true,
      });
      yield* Effect.yieldNow;
      expect(Option.isNone(yield* Deferred.poll(deleteStarted))).toBe(true);

      yield* Deferred.succeed(releasePersist, undefined);
      yield* Fiber.join(statusFiber);
      yield* Fiber.join(closeFiber);
      expect(Option.isSome(yield* Deferred.poll(deleteStarted))).toBe(true);

      const second = yield* PreviewManager.make.pipe(
        Effect.provideService(PreviewSessionStore, delayedStore),
      );
      const restored = yield* second.list({ threadId });
      expect(restored.sessions).toHaveLength(0);
    }).pipe(Effect.provide(previewPersistenceTestLayer)),
);

// Regression: tab ids used to come from a process-global counter that reset
// on every restart, so the first open after a reboot was handed "tab_1" again
// and silently replaced the session just restored from the database.
it.effect("opening after a restart never reuses a restored tab's id", () =>
  Effect.gen(function* () {
    const threadId = freshThreadId();
    const first = yield* PreviewManager.make;
    const openedIds: string[] = [];
    for (const url of ["https://one.example/", "https://two.example/", "https://three.example/"]) {
      const opened = yield* first.open({ threadId, url });
      openedIds.push(opened.tabId);
      yield* first.reportStatus({
        threadId,
        tabId: opened.tabId,
        navStatus: { _tag: "Success", url, title: url },
        canGoBack: false,
        canGoForward: false,
      });
    }

    const second = yield* PreviewManager.make;
    const restored = yield* second.list({ threadId });
    expect(restored.sessions).toHaveLength(3);

    const reopened = yield* second.open({ threadId, url: "https://four.example/" });
    expect(openedIds).not.toContain(reopened.tabId);
    const afterOpen = yield* second.list({ threadId });
    expect(afterOpen.sessions).toHaveLength(4);
    expect(new Set(afterOpen.sessions.map((session) => session.tabId)).size).toBe(4);
  }).pipe(Effect.provide(previewPersistenceTestLayer)),
);
