import {
  ProjectId,
  ThreadId,
  VibeItemId,
  VibeReleaseId,
  VibeResourceLeaseId,
} from "@t3tools/contracts";
import {
  compareVibeAllocationRank,
  vibeAllocationRank,
  vibeGoesFirst,
  vibePlaceInLine,
} from "@t3tools/shared/vibe";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { type VibeItemRecord, VibeStore } from "../Services/VibeStore.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";
import { VibeStoreLive } from "./VibeStore.ts";

const at = "2026-12-28T12:00:00.000Z";
const recovery: NonNullable<VibeItemRecord["deployRecovery"]> = {
  releaseId: VibeReleaseId.make("release"),
  targetBranch: "main",
  deployThreadId: null,
  failedAt: at,
  manual: false,
};
const resolution: NonNullable<VibeItemRecord["mergeResolution"]> = {
  source: "release-kickback",
  targetBranch: "main",
  conflictFiles: [],
  reviewedCommit: null,
  detail: null,
  since: at,
};
const blocker = { mergePriority: true, mergeResolution: resolution };
const deployBlocker = { mergePriority: true, deployRecovery: recovery };

/** Every way a ticket can be ranked, with the place it should get. */
const TICKETS: Readonly<Record<string, readonly [place: number, patch: Partial<VibeItemRecord>]>> =
  {
    "ordinary-low": [9, { priority: "low" }],
    "ordinary-blocker": [6, { priority: "blocker" }],
    ordinary: [8, {}],
    "allocated-blocker": [1, { priorityResourceAllocation: true, priority: "blocker" }],
    "allocated-low": [4, { priorityResourceAllocation: true, priority: "low" }],
    "allocated-none": [5, { priorityResourceAllocation: true }],
    "priority-schedule": [
      2,
      { priority: "high", schedule: { kind: "interval", everyMinutes: 60, priority: true } },
    ],
    // The merge blocker has no recovery at all, which must not read as "no Git target".
    "merge-blocker": [0, { ...blocker, priority: "low" }],
    "merge-blocker-without-resolution": [0, { mergePriority: true }],
    "deploy-blocker": [0, { ...deployBlocker, priorityResourceAllocation: true }],
    "recovery-without-target": [
      8,
      { ...deployBlocker, deployRecovery: { ...recovery, targetBranch: null } },
    ],
    "recovery-capacity-hold": [
      8,
      { ...deployBlocker, deployRecovery: { ...recovery, capacityHold: true } },
    ],
    "recovery-without-capacity-hold": [
      0,
      { ...deployBlocker, deployRecovery: { ...recovery, capacityHold: false } },
    ],
    "stopped-merge": [8, { ...blocker, mergeResolution: { ...resolution, holdStoppedAt: at } }],
    "stopped-recovery": [
      1,
      {
        ...deployBlocker,
        deployRecovery: { ...recovery, holdStoppedAt: at },
        priorityResourceAllocation: true,
        priority: "blocker",
      },
    ],
    "vetoed-merge": [8, { ...blocker, mergeResolution: { ...resolution, holdVetoedAt: at } }],
    "vetoed-recovery": [8, { ...deployBlocker, deployRecovery: { ...recovery, holdVetoedAt: at } }],
    cancelled: [8, { ...blocker, mergePriority: false }],
    "merge-held-on-purpose": [
      8,
      {
        ...blocker,
        mergeAfter: { condition: { kind: "time", at }, mergeWhenMet: false, setAt: at },
      },
    ],
    "merge-hold-over": [
      0,
      {
        ...blocker,
        mergeAfter: { condition: { kind: "time", at }, mergeWhenMet: false, setAt: at, metAt: at },
      },
    ],
  };

it.layer(VibeStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)))("place in line", (it) => {
  it.effect("SQL and TypeScript give the same mixed tickets the same places", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* VibeStore;
      const projectId = ProjectId.make("project");
      const names = Object.keys(TICKETS);
      const boardOf = (name: string) => ProjectId.make(`project-${name}`);
      for (const board of [projectId, ...names.map(boardOf)]) {
        yield* sql`INSERT INTO vibe_boards (project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES (${board},'running',1,'A',6,${at},${at})`;
      }
      for (const [index, name] of names.entries()) {
        yield* sql`INSERT INTO vibe_items (item_id,project_id,title,description,status,position,review_round_limit,created_at,updated_at)
          VALUES (${name},${projectId},'Icons','','queued',${index},4,${at},${at})`;
        const item = Option.getOrThrow(yield* store.getItem(VibeItemId.make(name)));
        const patch = TICKETS[name]![1];
        yield* store.saveItem({ ...item, ...patch });
        if (patch.mergeAfter) yield* store.setMergeAfter(item.itemId, patch.mergeAfter);
      }
      const read = Effect.forEach(names, (name) =>
        Effect.map(store.getItem(VibeItemId.make(name)), Option.getOrThrow),
      );
      const setStatus = (status: VibeItemRecord["status"]) =>
        sql`UPDATE vibe_items SET status = ${status}`;

      const queued = yield* read;
      assert.deepStrictEqual(
        Object.fromEntries(
          queued.map((item) => [item.itemId, vibePlaceInLine(vibeAllocationRank(item))]),
        ),
        Object.fromEntries(names.map((name) => [name, TICKETS[name]![0]])),
      );

      // The device line: every ticket holds a grant, all asked for in the same second.
      yield* setStatus("waiting-resource");
      for (const [index, name] of names.entries()) {
        yield* store.insertResourceLease({
          leaseId: VibeResourceLeaseId.make(`lease-${name}`),
          resourceKey: "cpu",
          resourceName: "CPU",
          projectId,
          itemId: VibeItemId.make(name),
          threadId: ThreadId.make(`vibe-worker:${name}`),
          state: "granted",
          origin: "reserved",
          amount: 1,
          unit: "percent",
          processToken: null,
          holderEpoch: null,
          processObserved: false,
          requestedAt: at,
          grantedAt: at,
        });
        yield* store.upsertMergeWait({
          projectId,
          itemId: VibeItemId.make(name),
          targetItemId: VibeItemId.make("target"),
          targetItemTitle: "Target",
          reason: "Needs its schema",
          requestedAt: at,
        });
        yield* sql`UPDATE vibe_merge_waits SET state = 'ready', ready_at = ${`2026-12-28T12:${10 + index}:00.000Z`}
          WHERE item_id = ${name}`;
      }
      const sorted = (items: ReadonlyArray<VibeItemRecord>) =>
        items
          .toSorted((a, b) =>
            compareVibeAllocationRank(vibeAllocationRank(a), vibeAllocationRank(b)),
          )
          .map((item) => item.itemId);
      assert.deepStrictEqual(
        (yield* store.listGrantedResourceWaiters(projectId)).map((row) => row.itemId),
        sorted(yield* read),
      );

      // The merge line keeps ordinary tickets in the order they became ready. No blocker waits
      // there: a merge priority cannot wait on work its own hold stops.
      yield* setStatus("waiting-merge");
      const ready = yield* read;
      assert.isTrue(ready.every((item) => vibeAllocationRank(item).blocker === null));
      const first = ready.filter((item) => vibeGoesFirst(vibeAllocationRank(item)));
      assert.isNotEmpty(first);
      assert.deepStrictEqual(
        (yield* store.listReadyMergeWaiters(projectId)).map((row) => row.itemId),
        [
          ...sorted(first),
          ...ready.filter((item) => !first.includes(item)).map((item) => item.itemId),
        ],
      );

      // A board counts as going first exactly when its waiting ticket does.
      yield* setStatus("queued");
      for (const name of names) {
        yield* sql`UPDATE vibe_items SET project_id = ${boardOf(name)} WHERE item_id = ${name}`;
      }
      const boards = new Map(
        (yield* store.listProjectsWithWaitingItems()).map((row) => [row.projectId, row.goesFirst]),
      );
      for (const item of queued) {
        assert.strictEqual(
          boards.get(boardOf(item.itemId)),
          vibeGoesFirst(vibeAllocationRank(item)),
          item.itemId,
        );
      }
    }),
  );
});
