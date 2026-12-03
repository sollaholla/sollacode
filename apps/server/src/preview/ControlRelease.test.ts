import { assert, it } from "@effect/vitest";
import { Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CONTROL_RELEASE_SETTLE_MS, makeControlRelease } from "./ControlRelease.ts";
import { PreviewManager } from "./Manager.ts";

const WORKING = { pendingWork: { state: "executing" } };
const STOPPED = {};

const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /** Tabs by chat, with whether anyone controls them. */
  const tabs: Array<{
    threadId: string;
    tabId: string;
    controller?: "agent" | "user";
    controllerThreadId?: string;
  }> = [];
  /** Each chat's working state, as its thread shell. */
  const shells = new Map<string, Record<string, unknown>>();
  const released: string[] = [];
  const shellReads: string[] = [];
  const sideChat = (threadId: string, parentId: string, closedAt: string | null = null) =>
    sql`INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, is_side_chat, side_chat_parent_thread_id, archived_at)
      VALUES (${threadId}, 'p', ${threadId}, '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z', 'full-access', 'default', 1, ${parentId}, ${closedAt})`;
  const check = yield* makeControlRelease.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(PreviewManager)({
          hasSession: () => false,
          events: Stream.empty,
          list: () => Effect.succeed({ sessions: tabs, serverEpoch: "e", revision: 0 } as never),
          releaseAgentControl: (threadId: string, tabIds?: ReadonlySet<string>) =>
            Effect.sync(() => {
              const changed = tabs.filter(
                (tab) =>
                  tab.threadId === threadId &&
                  tab.controller !== undefined &&
                  (tabIds === undefined || tabIds.has(tab.tabId)),
              );
              for (const tab of changed) {
                delete tab.controller;
                delete tab.controllerThreadId;
              }
              released.push(...changed.map((tab) => tab.tabId));
              return changed.map((tab) => tab.tabId);
            }),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: (threadId) =>
            Effect.sync(() => {
              shellReads.push(threadId);
              const shell = shells.get(threadId);
              return shell === undefined ? Option.none() : Option.some(shell as never);
            }),
        }),
      ),
    ),
  );
  return { check, tabs, shells, released, shellReads, sideChat };
});

const scenario = <E, R>(
  run: (value: Effect.Success<typeof fixture>) => Effect.Effect<void, E, R>,
) => Effect.flatMap(fixture, run).pipe(Effect.provide(SqlitePersistenceMemory));

describe("releasing a stopped chat's browser tabs", () => {
  it.effect("keeps a working chat's tabs, and lets go once it has stayed stopped", () =>
    scenario(({ check, tabs, shells, released }) =>
      Effect.gen(function* () {
        tabs.push(
          { threadId: "main", tabId: "driven", controller: "agent" },
          { threadId: "main", tabId: "held", controller: "user" },
          { threadId: "other", tabId: "theirs", controller: "agent" },
        );
        shells.set("main", WORKING);
        shells.set("other", WORKING);
        yield* check();
        assert.deepStrictEqual(released, []);

        // A stop is only acted on once it has lasted, so the moment between
        // one Agent-mode turn and the next does not count.
        shells.set("main", STOPPED);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS - 1);
        yield* check();
        assert.deepStrictEqual(released, []);
        yield* TestClock.adjust(1);
        yield* check();
        assert.deepStrictEqual(released, ["driven", "held"]);
      }),
    ),
  );

  it.effect("restarts the wait when the chat works again before it settles", () =>
    scenario(({ check, tabs, shells, released }) =>
      Effect.gen(function* () {
        tabs.push({ threadId: "main", tabId: "driven", controller: "agent" });
        shells.set("main", STOPPED);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS - 1);
        shells.set("main", WORKING);
        yield* check();
        shells.set("main", STOPPED);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS - 1);
        yield* check();
        assert.deepStrictEqual(released, []);
      }),
    ),
  );

  it.effect("keeps the tabs while a side chat browsing in them still works", () =>
    scenario(({ check, tabs, shells, released, sideChat }) =>
      Effect.gen(function* () {
        yield* sideChat("side", "main");
        tabs.push({ threadId: "main", tabId: "shared", controller: "agent" });
        shells.set("main", STOPPED);
        shells.set("side", WORKING);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS);
        yield* check();
        assert.deepStrictEqual(released, []);

        // A closed side chat, or one with no shell, does not hold the tabs.
        shells.set("side", STOPPED);
        yield* sideChat("closed", "main", "2026-01-02T00:00:00.000Z");
        shells.set("closed", WORKING);
        yield* sideChat("unreadable", "main");
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS);
        yield* check();
        assert.deepStrictEqual(released, ["shared"]);
      }),
    ),
  );

  it.effect("lets go of a tab once the chat that took it stops, whatever its side chats do", () =>
    scenario(({ check, tabs, shells, released, sideChat }) =>
      Effect.gen(function* () {
        // The main chat drove one tab and stopped; a side chat drives another
        // and is still at work, and a second side chat is busy elsewhere.
        yield* sideChat("browsing", "main");
        yield* sideChat("modelling", "main");
        tabs.push(
          { threadId: "main", tabId: "mains", controller: "agent", controllerThreadId: "main" },
          {
            threadId: "main",
            tabId: "sides",
            controller: "agent",
            controllerThreadId: "browsing",
          },
        );
        shells.set("main", STOPPED);
        shells.set("browsing", WORKING);
        shells.set("modelling", WORKING);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS);
        yield* check();
        assert.deepStrictEqual(released, ["mains"]);

        shells.set("browsing", STOPPED);
        yield* check();
        yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS);
        yield* check();
        assert.deepStrictEqual(released, ["mains", "sides"]);
      }),
    ),
  );

  it.effect(
    "leaves a chat it cannot read alone, and reads nothing while no tab is controlled",
    () =>
      scenario(({ check, tabs, released, shellReads }) =>
        Effect.gen(function* () {
          tabs.push({ threadId: "plain", tabId: "uncovered" });
          yield* check();
          assert.deepStrictEqual(shellReads, []);

          tabs.push({ threadId: "unknown", tabId: "kept", controller: "user" });
          yield* check();
          yield* TestClock.adjust(CONTROL_RELEASE_SETTLE_MS);
          yield* check();
          assert.deepStrictEqual(released, []);
        }),
      ),
  );
});
