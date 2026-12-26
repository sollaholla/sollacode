import * as TestClock from "effect/testing/TestClock";
import { it } from "@effect/vitest";
import { expect, describe } from "vite-plus/test";
import { Effect, Layer, PubSub, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  ThreadId,
  ProjectId,
  ProviderInstanceId,
  type PreviewSessionSnapshot,
} from "@t3tools/contracts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { PreviewSessionStoreLive } from "../persistence/Layers/PreviewSessions.ts";
import { PreviewSessionStore } from "../persistence/Services/PreviewSessions.ts";
import { ProjectionThreadRepositoryLive } from "../persistence/Layers/ProjectionThreads.ts";
import { ProjectionThreadRepository } from "../persistence/Services/ProjectionThreads.ts";
import { recordServerTrace } from "../observability/serverTrace.test-fixture.ts";
import * as Manager from "./Manager.ts";
import { findOrphanedCredentialRequests } from "./CredentialRequests.ts";
import { makeSweep, protectedPreviewTabIds, layer as expiryLayer } from "./Expiry.ts";

const persistence = Layer.mergeAll(PreviewSessionStoreLive, ProjectionThreadRepositoryLive).pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
);
const testLayer = Manager.layer.pipe(Layer.provideMerge(persistence));
const none = new Set<string>();
const threadId = ThreadId.make("expiry-thread");
const encodeFixture = Schema.encodeSync(Schema.UnknownFromJsonString);

const insertThread = (id: string, parent: string | null = null, pendingApprovalCount = 0) =>
  Effect.gen(function* () {
    const repo = yield* ProjectionThreadRepository;
    yield* repo.upsert({
      threadId: ThreadId.make(id),
      projectId: ProjectId.make("expiry-project"),
      title: id,
      isSideChat: parent !== null,
      sideChatParentThreadId: parent === null ? null : ThreadId.make(parent),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurnId: null,
      createdAt: "2026-09-22T00:00:00.000Z",
      updatedAt: "2026-09-22T00:00:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      latestUserMessageAt: null,
      pendingApprovalCount,
      pendingUserInputCount: 0,
      hasActionableProposedPlan: 0,
      deletedAt: null,
    });
  });

it.effect("only clears open sign-in requests whose preview tab is gone", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const sql = yield* SqlClient.SqlClient;
    const side = "preview-side-chat";
    yield* insertThread(threadId);
    yield* insertThread(side, threadId);
    yield* sql`UPDATE projection_threads SET pending_user_input_count = 4 WHERE thread_id = ${side}`;
    const target = yield* manager.open({ threadId, url: "https://login.example.test" });
    const unrelated = yield* manager.open({ threadId, url: "https://other.example.test" });
    for (const [id, credentialRequest] of [
      ["linked", { origin: "https://login.example.test", tabId: target.tabId }],
      ["legacy", { origin: "https://login.example.test" }],
      ["manual", { origin: null }],
      ["answered", { origin: "https://login.example.test", tabId: target.tabId }],
    ] as const) {
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
        VALUES (${id}, ${side}, 'approval', 'user-input.requested', 'Sign-in needed',
          ${encodeFixture({ requestId: id, credentialRequest })},
          '2026-09-22T00:00:00.000Z')`;
    }
    yield* sql`INSERT INTO projection_thread_activities
      (activity_id, thread_id, tone, kind, summary, payload_json, created_at)
      VALUES ('resolved', ${side}, 'info', 'user-input.resolved', 'Answered',
        '{"requestId":"answered"}', '2026-09-22T01:00:00.000Z')`;
    expect(yield* findOrphanedCredentialRequests()).toEqual([]);

    yield* manager.close({ threadId, tabId: target.tabId });
    expect(
      yield* findOrphanedCredentialRequests({
        kind: "closed",
        threadId,
        tabId: target.tabId,
      }),
    ).toEqual([{ threadId: side, requestId: "linked" }]);
    yield* manager.close({ threadId, tabId: unrelated.tabId });
    expect(
      yield* findOrphanedCredentialRequests({
        kind: "closed",
        threadId,
        tabId: unrelated.tabId,
      }),
    ).toEqual([{ threadId: side, requestId: "legacy" }]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("closes at 30 minutes, persists removal, and emits ordered close events", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const store = yield* PreviewSessionStore;
    const events = yield* manager.subscribeEvents;
    const tab = yield* manager.open({ threadId, url: "https://example.test" });
    yield* TestClock.adjust("29 minutes");
    expect(yield* manager.expireIdle(none)).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* manager.expireIdle(none)).toEqual([tab.tabId]);
    expect(yield* store.listAll()).toHaveLength(0);
    expect((yield* manager.list({})).sessions).toHaveLength(0);
    const received = yield* PubSub.takeUpTo(events, 10);
    expect(received.map((event) => event.type)).toEqual(["opened", "closed"]);
    expect(received[1]!.revision).toBeGreaterThan(received[0]!.revision);
    const reopened = yield* manager.open({ threadId, url: "https://example.test" });
    expect(reopened.tabId).not.toBe(tab.tabId);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("page updates do not reset activity, but new user input wins before expiry", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const idle = yield* manager.open({ threadId });
    const active = yield* manager.open({ threadId });
    yield* TestClock.adjust("29 minutes");
    yield* manager.reportStatus({
      threadId,
      tabId: idle.tabId,
      navStatus: {
        _tag: "Success",
        url: "https://example.test/refresh",
        title: "Background refresh",
      },
      canGoBack: false,
      canGoForward: false,
    });
    yield* manager.reportActivity({ threadId, tabId: active.tabId, interacted: true });
    yield* TestClock.adjust("1 minute");
    expect(yield* manager.expireIdle(none)).toEqual([idle.tabId]);
    yield* TestClock.adjust("28 minutes");
    expect(yield* manager.expireIdle(none)).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* manager.expireIdle(none)).toEqual([active.tabId]);
    expect(
      (yield* Effect.result(
        manager.reportActivity({ threadId, tabId: idle.tabId, interacted: true }),
      ))._tag,
    ).toBe("Failure");
    expect((yield* manager.list({})).sessions).toHaveLength(0);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("browser gates persist through restart and resolution starts a fresh window", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const tab = yield* manager.open({ threadId });
    yield* manager.reportActivity({
      threadId,
      tabId: tab.tabId,
      interacted: false,
      attentionRequired: true,
    });
    yield* TestClock.adjust("1 hour");
    const restarted = yield* Manager.make;
    expect(yield* restarted.expireIdle(none)).toEqual([]);
    yield* restarted.reportActivity({
      threadId,
      tabId: tab.tabId,
      interacted: false,
      attentionRequired: false,
    });
    yield* TestClock.adjust("29 minutes");
    expect(yield* restarted.expireIdle(none)).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* restarted.expireIdle(none)).toEqual([tab.tabId]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a connected side-chat approval protects its parent's tabs until resolved", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const sql = yield* SqlClient.SqlClient;
    yield* insertThread("parent");
    yield* insertThread("side", "parent", 1);
    const parent = yield* manager.open({ threadId: ThreadId.make("parent") });
    const unrelated = yield* manager.open({ threadId: ThreadId.make("unrelated") });
    const sweep = yield* makeSweep;
    yield* TestClock.adjust("31 minutes");
    expect(yield* sweep()).toEqual([unrelated.tabId]);
    yield* sql`UPDATE projection_threads SET pending_approval_count = 0, pending_user_input_count = 1 WHERE thread_id = 'side'`;
    yield* TestClock.adjust("30 minutes");
    expect(yield* sweep()).toEqual([]);
    yield* sql`UPDATE projection_threads SET pending_user_input_count = 0 WHERE thread_id = 'side'`;
    yield* TestClock.adjust("29 minutes");
    expect(yield* sweep()).toEqual([]);
    yield* TestClock.adjust("1 minute");
    expect(yield* sweep()).toEqual([parent.tabId]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("scheduled sweep runs without a connected renderer", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const events = yield* manager.subscribeEvents;
    yield* manager.open({ threadId });
    yield* Layer.build(expiryLayer);
    yield* TestClock.adjust("30 minutes");
    // The event receipt proves the scheduled worker completed, without wall-clock sleeps.
    expect((yield* PubSub.take(events)).type).toBe("opened");
    expect((yield* PubSub.take(events)).type).toBe("closed");
  }).pipe(Effect.provide(testLayer)),
);

const tab = (id: string, url: string): PreviewSessionSnapshot => ({
  threadId: "owner",
  tabId: id,
  navStatus: { _tag: "Success", url, title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-09-22T00:00:00.000Z",
});
describe("card page association", () => {
  const tabs = [
    tab("login", "https://account.test/sign-in/step2"),
    tab("other", "https://other.test/"),
  ];
  it("protects the linked site's tab across path changes, not unrelated sites", () => {
    expect([
      ...protectedPreviewTabIds(tabs, [{ threadId: "owner", url: "https://account.test/start" }]),
    ]).toEqual(["login"]);
  });
  it("does not protect another chat's tabs for the same URL", () => {
    expect([
      ...protectedPreviewTabIds(tabs, [{ threadId: "other", url: "https://account.test/" }]),
    ]).toEqual([]);
  });
  it("keeps a redirected sign-in staged when the card URL no longer matches", () => {
    expect(
      protectedPreviewTabIds(tabs, [{ threadId: "owner", url: "https://identity.test/authorize" }])
        .size,
    ).toBe(2);
  });
  it("preserves legacy cards with no page association conservatively", () => {
    expect(protectedPreviewTabIds(tabs, [{ threadId: "owner", url: null }]).size).toBe(2);
  });
});

it.effect(
  "persisted Waiting on you cards protect only their linked site and release it on resolution",
  () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const sql = yield* SqlClient.SqlClient;
      yield* insertThread("owner");
      yield* sql`INSERT INTO vm_agents (vm_agent_id, name, name_lower, handle, purpose, vm_id, thread_id, status, created_at, updated_at)
    VALUES ('expiry-agent', 'Expiry', 'expiry', 'expiry', 'QA', 'expiry-vm', 'owner', 'stopped', '2026-09-22T00:00:00.000Z', '2026-09-22T00:00:00.000Z')`;
      yield* sql`INSERT INTO vm_agent_blockers (blocker_id, vm_agent_id, title, detail, url, created_at, updated_at)
    VALUES ('expiry-blocker', 'expiry-agent', 'Sign in', 'Waiting on you', 'https://account.test/start', '2026-09-22T00:00:00.000Z', '2026-09-22T00:00:00.000Z')`;
      const linked = yield* manager.open({
        threadId: ThreadId.make("owner"),
        url: "https://account.test/step2",
      });
      const unrelated = yield* manager.open({
        threadId: ThreadId.make("owner"),
        url: "https://other.test",
      });
      const sweep = yield* makeSweep;
      yield* TestClock.adjust("31 minutes");
      expect(yield* sweep()).toEqual([unrelated.tabId]);
      yield* sql`UPDATE vm_agent_blockers SET resolved_at = '2026-09-22T01:00:00.000Z' WHERE blocker_id = 'expiry-blocker'`;
      yield* TestClock.adjust("30 minutes");
      expect(yield* sweep()).toEqual([linked.tabId]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a protection-query failure keeps expired tabs open", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const sql = yield* SqlClient.SqlClient;
    const tab = yield* manager.open({ threadId });
    const sweep = yield* makeSweep;
    yield* TestClock.adjust("31 minutes");
    yield* sql`DROP TABLE vm_agent_blockers`;
    expect((yield* Effect.result(sweep()))._tag).toBe("Failure");
    expect((yield* manager.list({})).sessions.map((session) => session.tabId)).toEqual([tab.tabId]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "legacy and invalid timestamps get bounded expiry rather than refreshing on page status",
  () =>
    Effect.gen(function* () {
      const store = yield* PreviewSessionStore;
      const legacy = tab("legacy", "https://legacy.test");
      const invalid = { ...tab("invalid", "https://invalid.test"), updatedAt: "bad-date" };
      yield* store.upsert({
        threadId: legacy.threadId,
        tabId: legacy.tabId,
        snapshot: legacy,
        updatedAt: legacy.updatedAt,
      });
      yield* store.upsert({
        threadId: invalid.threadId,
        tabId: invalid.tabId,
        snapshot: invalid,
        updatedAt: "2026-09-22T00:00:00.000Z",
      });
      yield* TestClock.setTime(Date.parse("2026-09-22T01:00:00.000Z"));
      const manager = yield* Manager.make;
      yield* manager.reportStatus({
        threadId: ThreadId.make("owner"),
        tabId: legacy.tabId,
        navStatus: legacy.navStatus,
        canGoBack: false,
        canGoForward: false,
      });
      expect(yield* manager.expireIdle(none)).toEqual(["legacy"]);
      yield* TestClock.adjust("30 minutes");
      expect(yield* manager.expireIdle(none)).toEqual(["invalid"]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("continuous input persists periodically without publishing layout events", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const store = yield* PreviewSessionStore;
    const tab = yield* manager.open({ threadId });
    const events = yield* manager.subscribeEvents;
    for (let second = 0; second < 20; second++) {
      yield* TestClock.adjust("1 second");
      yield* manager.reportActivity({ threadId, tabId: tab.tabId, interacted: true });
    }
    const stored = (yield* store.listAll())[0]!;
    expect(Date.parse(stored.snapshot.lastActivityAt!) - Date.parse(tab.lastActivityAt!)).toBe(
      15_000,
    );
    expect(yield* PubSub.takeUpTo(events, 10)).toEqual([]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a failed durable delete leaves the tab open and a later sweep retries", () =>
  Effect.gen(function* () {
    const manager = yield* Manager.PreviewManager;
    const sql = yield* SqlClient.SqlClient;
    const tab = yield* manager.open({ threadId });
    yield* sql`CREATE TEMP TRIGGER deny_preview_expiry BEFORE DELETE ON preview_sessions BEGIN SELECT RAISE(ABORT, 'database is locked'); END`;
    yield* TestClock.adjust("30 minutes");
    expect(yield* manager.expireIdle(none)).toEqual([]);
    expect((yield* manager.list({})).sessions).toHaveLength(1);
    yield* sql`DROP TRIGGER deny_preview_expiry`;
    expect(yield* manager.expireIdle(none)).toEqual([tab.tabId]);
  }).pipe(Effect.provide(testLayer)),
);

describe("explicit tab control and expiry", () => {
  const controlThread = ThreadId.make("control-thread");

  it.effect("a live agent gets its tab back 30s after the person's last input", () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
      yield* Layer.build(expiryLayer);
      const events = yield* manager.subscribeEvents;
      expect(
        yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true }),
      ).toEqual({ refused: false });
      yield* manager.reportActivity({
        threadId: controlThread,
        tabId: tab.tabId,
        interacted: true,
        requestControl: "user",
      });
      expect(
        yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true }),
      ).toMatchObject({ refused: true });
      yield* TestClock.adjust("20 seconds");
      yield* manager.reportActivity({
        threadId: controlThread,
        tabId: tab.tabId,
        interacted: true,
        pageInput: true,
      });
      yield* TestClock.adjust("29 seconds");
      expect((yield* manager.list({ threadId: controlThread })).sessions[0]?.controller).toBe(
        "user",
      );
      yield* TestClock.adjust("1 second");
      const controllers = (yield* PubSub.takeUpTo(events, 10)).flatMap((event) =>
        event.type === "navigated" ? [event.snapshot.controller] : [],
      );
      // agent claim, takeover, hand-back; the hold's extension published nothing.
      expect(controllers).toEqual(["agent", "user", "agent"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an abandoned agent tab stays the person's and closes at expiry", () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
      yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true });
      yield* TestClock.adjust("25 minutes");
      yield* manager.reportActivity({
        threadId: controlThread,
        tabId: tab.tabId,
        interacted: true,
        requestControl: "user",
      });
      yield* TestClock.adjust("5 minutes");
      yield* manager.reportActivity({
        threadId: controlThread,
        tabId: tab.tabId,
        interacted: true,
        pageInput: true,
      });
      yield* TestClock.adjust("30 seconds");
      // The agent last acted 30.5 minutes ago: no hand-back, no cover.
      expect(yield* manager.lapseIdleControl()).toEqual([tab.tabId]);
      const [lapsed] = (yield* manager.list({ threadId: controlThread })).sessions;
      expect(lapsed?.controller).toBe("user");
      expect(lapsed?.userControlUntil).toBeUndefined();
      expect(yield* manager.lapseIdleControl()).toEqual([]);
      // Expiry counts from the person's last input, 30 minutes on.
      yield* TestClock.adjust("29 minutes");
      expect(yield* manager.expireIdle(none)).toEqual([]);
      yield* TestClock.adjust("30 seconds");
      expect(yield* manager.expireIdle(none)).toEqual([tab.tabId]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "releases only the agent cover when its renewed control expires on a protected tab",
    () =>
      Effect.gen(function* () {
        const manager = yield* Manager.PreviewManager;
        const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
        const target = { threadId: controlThread, tabId: tab.tabId };
        const claim = { ...target, take: true, agentThreadId: "driving-chat" };
        yield* manager.noteAgentActivity(claim);
        yield* TestClock.adjust("25 minutes");
        yield* manager.noteAgentActivity(claim);
        yield* TestClock.adjust("5 minutes");
        expect(yield* manager.lapseIdleControl()).toEqual([]);
        yield* manager.reportActivity({ ...target, interacted: false, attentionRequired: true });

        yield* TestClock.adjust("24 minutes");
        yield* TestClock.adjust("59 seconds");
        expect(yield* manager.lapseIdleControl()).toEqual([]);
        const [before] = (yield* manager.list({ threadId: controlThread })).sessions;
        expect(before?.controller).toBe("agent");

        const events = yield* manager.subscribeEvents;
        yield* Layer.build(expiryLayer);
        yield* TestClock.adjust("1 second");
        const [after] = (yield* manager.list({ threadId: controlThread })).sessions;
        expect(after).toMatchObject({
          tabId: tab.tabId,
          navStatus: tab.navStatus,
          attentionRequired: true,
          lastActivityAt: before?.lastActivityAt,
        });
        expect(after?.controller).toBeUndefined();
        expect(after?.controllerThreadId).toBeUndefined();
        expect(after?.agentControlStartedAt).toBeUndefined();
        expect(yield* PubSub.takeUpTo(events, 10)).toMatchObject([
          { type: "navigated", snapshot: after },
        ]);
        expect(yield* manager.lapseIdleControl()).toEqual([]);
        expect(yield* manager.expireIdle(none)).toEqual([]);

        yield* manager.noteAgentActivity({ ...claim, take: false });
        expect(
          (yield* manager.list({ threadId: controlThread })).sessions[0]?.controller,
        ).toBeUndefined();
        yield* manager.noteAgentActivity(claim);
        expect((yield* manager.list({ threadId: controlThread })).sessions[0]?.controller).toBe(
          "agent",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("the trace log gets a control lapse, not the ticks that find nothing", () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const { records, traced } = yield* recordServerTrace;
      const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
      yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true });
      expect(yield* traced(manager.lapseIdleControl())).toEqual([]);
      expect(records).toEqual([]);
      yield* TestClock.adjust("30 minutes");
      expect(yield* traced(manager.lapseIdleControl())).toEqual([tab.tabId]);
      expect(records.map((record) => record.name)).toEqual(["PreviewManager.lapseDueControl"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an agent tab nobody touches closes on the ordinary schedule", () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
      yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true });
      // Status-style observation and the control tick do not keep it alive.
      for (let minute = 0; minute < 29; minute++) {
        yield* TestClock.adjust("1 minute");
        yield* manager.lapseIdleControl();
      }
      expect(yield* manager.expireIdle(none)).toEqual([]);
      yield* TestClock.adjust("1 minute");
      expect(yield* manager.expireIdle(none)).toEqual([tab.tabId]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("control is live state: a restart never restores a cover or a hold", () =>
    Effect.gen(function* () {
      const manager = yield* Manager.PreviewManager;
      const tab = yield* manager.open({ threadId: controlThread, url: "https://example.test" });
      yield* TestClock.adjust("20 seconds");
      yield* manager.noteAgentActivity({ threadId: controlThread, tabId: tab.tabId, take: true });
      yield* manager.reportActivity({
        threadId: controlThread,
        tabId: tab.tabId,
        interacted: true,
        requestControl: "user",
        attentionRequired: true,
      });
      const restarted = yield* Manager.make;
      const [restored] = (yield* restarted.list({ threadId: controlThread })).sessions;
      expect(restored?.controller).toBeUndefined();
      expect(restored?.userControlUntil).toBeUndefined();
      expect(restored?.lastAgentActivityAt).toBeDefined();
    }).pipe(Effect.provide(testLayer)),
  );
});
