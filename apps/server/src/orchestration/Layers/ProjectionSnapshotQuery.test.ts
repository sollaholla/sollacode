import {
  CheckpointRef,
  EventId,
  MessageId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ThreadId,
  TurnId,
  ProviderInstanceId,
  VmAgentDelegationId,
  type OrchestrationMessage,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX } from "@t3tools/shared/actionApproval";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { ProjectionCheckpointRepositoryLive } from "../../persistence/Layers/ProjectionCheckpoints.ts";
import { ProjectionCheckpointRepository } from "../../persistence/Services/ProjectionCheckpoints.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON } from "../../persistence/Services/ThreadWorkObligations.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import {
  OrchestrationProjectionSnapshotQueryLive,
  THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
  THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
  THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT,
} from "./ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.UnknownFromJsonString);

const projectionSnapshotLayer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provideMerge(RepositoryIdentityResolver.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  ),
);

projectionSnapshotLayer("ProjectionSnapshotQuery", (it) => {
  it.effect("keeps unresolved input answerable beyond the activity history window", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("input-window-thread");
      yield* sql`INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('input-window-project', 'Input', '/tmp/input', '[]',
        '2026-09-15T20:00:00.000Z', '2026-09-15T20:00:00.000Z')`;
      yield* sql`INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        created_at, updated_at, pending_user_input_count
      ) VALUES (${threadId}, 'input-window-project', 'Input',
        '{"instanceId":"codex","model":"gpt-5-codex"}', 'full-access', 'agent',
        '2026-09-15T20:00:00.000Z', '2026-09-15T20:00:00.000Z', 2)`;
      for (const [id, kind, requestId, detail] of [
        ["01", "user-input.requested", "signin", null],
        ["02", "user-input.requested", "resolved", null],
        ["03", "user-input.resolved", "resolved", null],
        ["04", "user-input.requested", "stale", null],
        [
          "05",
          "provider.user-input.respond.failed",
          "stale",
          "No active provider session is bound",
        ],
        ["06", "user-input.requested", "retryable", null],
        ["07", "provider.user-input.respond.failed", "retryable", "Timed out"],
      ] as const) {
        yield* sql`INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, created_at
        ) VALUES (${`input-window-${id}`}, ${threadId}, 'info', ${kind}, 'Input',
          ${encodeUnknownJson({ requestId, detail })}, ${`2026-09-15T20:00:${id}.000Z`})`;
      }
      yield* sql`WITH RECURSIVE numbers(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 205
      ) INSERT INTO projection_thread_activities (
        activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
      ) SELECT printf('input-window-noise-%04d', value), ${threadId}, 'info',
        'runtime.note', 'Activity', '{}', value, '2026-09-15T20:01:00.000Z' FROM numbers`;

      const snapshot = yield* query.getThreadDetailSnapshot(threadId);
      assert.isTrue(Option.isSome(snapshot));
      if (Option.isSome(snapshot)) {
        assert.deepEqual(
          snapshot.value.thread.activities
            .filter((activity) => activity.kind === "user-input.requested")
            .map((activity) => activity.id),
          ["input-window-01", "input-window-06"],
        );
        assert.equal(snapshot.value.history?.activityCursor?.activityId, "input-window-noise-0006");
      }

      const forReply = yield* query.getThreadDetailById(threadId, { activityLimit: 1 });
      assert.isTrue(Option.isSome(forReply));
      if (Option.isSome(forReply)) {
        assert.deepEqual(
          forReply.value.activities.map((activity) => activity.id),
          ["input-window-01", "input-window-06", "input-window-noise-0205"],
        );
      }
    }),
  );

  it.effect("keeps task lifecycles outside the activity window without skipping history", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("task-window-thread");
      yield* sql`INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('task-window-project', 'Tasks', '/tmp/tasks', '[]',
        '2026-09-15T20:00:00.000Z', '2026-09-15T20:00:00.000Z')`;
      yield* sql`INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        created_at, updated_at
      ) VALUES (${threadId}, 'task-window-project', 'Tasks',
        '{"instanceId":"claudeAgent","model":"claude-sonnet-4-6"}', 'full-access', 'agent',
        '2026-09-15T20:00:00.000Z', '2026-09-15T20:00:00.000Z')`;
      for (const [index, taskId, kind] of [
        [1, "capture", "task.started"],
        [2, "capture", "task.progress"],
        [3, "apply", "task.started"],
        [4, "apply", "task.completed"],
      ] as const) {
        yield* sql`INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (${`task-window-${index}`}, ${threadId}, 'info', ${kind}, ${taskId},
          ${encodeUnknownJson({
            taskId,
            taskType: "local_bash",
            detail: taskId,
            ...(kind === "task.completed" ? { status: "completed" } : {}),
          })},
          ${index}, ${`2026-09-15T20:00:0${index}.000Z`})`;
      }
      yield* sql`WITH RECURSIVE numbers(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 205
      ) INSERT INTO projection_thread_activities (
        activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
      ) SELECT printf('task-window-noise-%04d', value), ${threadId}, 'info',
        'runtime.note', 'Activity', '{}', value + 10, '2026-09-15T20:01:00.000Z' FROM numbers`;
      const snapshot = yield* query.getThreadDetailSnapshot(threadId);
      assert.isTrue(Option.isSome(snapshot));
      if (Option.isNone(snapshot)) return;
      const tasks = snapshot.value.thread.activities.filter((activity) =>
        activity.kind.startsWith("task."),
      );
      assert.deepEqual(
        tasks.map((activity) => activity.id),
        [1, 2, 3, 4].map((n) => `task-window-${n}`),
      );
      assert.equal(
        snapshot.value.thread.activities.length,
        THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 4,
      );
      assert.equal(snapshot.value.history?.activityCursor?.activityId, "task-window-noise-0006");
    }),
  );

  it.effect(
    "prioritizes open tasks and newest timestamps when sequence is NULL on busy threads",
    () =>
      Effect.gen(function* () {
        const query = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("busy-null-seq-tasks-thread");
        yield* sql`INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('busy-null-seq-project', 'Busy Tasks', '/tmp/busy-tasks', '[]',
          '2026-09-16T00:00:00.000Z', '2026-09-16T00:00:00.000Z')`;
        yield* sql`INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          created_at, updated_at
        ) VALUES (${threadId}, 'busy-null-seq-project', 'Busy Tasks',
          '{"instanceId":"claudeAgent","model":"claude-sonnet-4-6"}', 'full-access', 'agent',
          '2026-09-16T00:00:00.000Z', '2026-09-16T00:00:00.000Z')`;
        // An older open Monitor (`z-monitor-open`) plus 240 completed `a-task-*`
        // rows and a newer completed Monitor (`z-monitor-done`), all with NULL
        // sequence — the real shape of Claude and Antigravity task rows.
        yield* sql`INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          'open-monitor-start', ${threadId}, 'info', 'task.started', 'local_monitor task started',
          ${encodeUnknownJson({ taskId: "z-monitor-open", taskType: "local_monitor", detail: "Watch build" })},
          NULL, '2026-09-16T00:01:00.000Z'
        )`;
        for (let index = 0; index < 240; index += 1) {
          const taskId = `a-task-${String(index).padStart(3, "0")}`;
          const totalSeconds = index * 2;
          const startMin = 2 + Math.floor(totalSeconds / 60);
          const startSec = totalSeconds % 60;
          const endMin = 2 + Math.floor((totalSeconds + 1) / 60);
          const endSec = (totalSeconds + 1) % 60;
          const startIso = `2026-09-16T00:${String(startMin).padStart(2, "0")}:${String(startSec).padStart(2, "0")}.000Z`;
          const endIso = `2026-09-16T00:${String(endMin).padStart(2, "0")}:${String(endSec).padStart(2, "0")}.000Z`;
          yield* sql`INSERT INTO projection_thread_activities (
            activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES
            (${`busy-start-${index}`}, ${threadId}, 'info', 'task.started', 'started',
              ${encodeUnknownJson({ taskId, taskType: "local_bash" })}, NULL, ${startIso}),
            (${`busy-end-${index}`}, ${threadId}, 'info', 'task.completed', 'completed',
              ${encodeUnknownJson({ taskId, status: "completed" })}, NULL, ${endIso})`;
        }
        yield* sql`INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES
          ('done-monitor-start', ${threadId}, 'info', 'task.started', 'local_monitor task started',
            ${encodeUnknownJson({ taskId: "z-monitor-done", taskType: "local_monitor" })},
            NULL, '2026-09-16T00:15:00.000Z'),
          ('done-monitor-end', ${threadId}, 'info', 'task.completed', 'Task stopped',
            ${encodeUnknownJson({ taskId: "z-monitor-done", status: "stopped" })},
            NULL, '2026-09-16T00:16:00.000Z')`;
        yield* sql`WITH RECURSIVE numbers(value) AS (
          SELECT 1 UNION ALL SELECT value + 1 FROM numbers WHERE value < 210
        ) INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
        ) SELECT printf('busy-noise-%04d', value), ${threadId}, 'info',
          'runtime.note', 'Activity', '{}', NULL, '2026-09-16T00:20:00.000Z' FROM numbers`;

        const snapshot = yield* query.getThreadDetailSnapshot(threadId);
        assert.isTrue(Option.isSome(snapshot));
        if (Option.isNone(snapshot)) return;
        const taskActivities = snapshot.value.thread.activities.filter((activity) =>
          activity.kind.startsWith("task."),
        );
        const byTaskId = new Map<string, Set<string>>();
        for (const activity of taskActivities) {
          const taskId = (activity.payload as { taskId?: string } | null)?.taskId;
          if (!taskId) continue;
          const kinds = byTaskId.get(taskId) ?? new Set<string>();
          kinds.add(activity.kind);
          byTaskId.set(taskId, kinds);
        }
        assert.isTrue(byTaskId.get("z-monitor-open")?.has("task.started"));
        assert.isTrue(byTaskId.get("z-monitor-done")?.has("task.completed"));
        assert.equal(byTaskId.size, 200);
      }),
  );

  it.effect(
    "finds durable explicit selections behind later server writes and unrelated metadata",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;
        const lookup = snapshotQuery.getLatestClientModelSelection;
        if (!lookup) return yield* Effect.die("missing client selection query");
        const threadId = ThreadId.make("explicit-selection-history");
        const modelSelection = { instanceId: "antigravity", model: "gemini-3.8-flash" };
        const rows = [
          { actor: "client", payload: { modelSelection } },
          { actor: "client", payload: { modelSelection } },
          { actor: "server", payload: { modelSelection } },
          { actor: "provider", payload: { modelSelection } },
          { actor: "client", payload: { title: "New title" } },
        ];
        let expectedSequence = 0;
        for (const [index, row] of rows.entries()) {
          const result = yield* sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`explicit-selection-${index}`}, 'thread', ${threadId}, ${index + 1},
            'thread.meta-updated', '2026-09-13T14:54:03.129Z', NULL, NULL, NULL,
            ${row.actor}, ${encodeUnknownJson(row.payload)}, '{}'
          ) RETURNING sequence
        `;
          if (index === 1) expectedSequence = result[0]!.sequence;
        }
        assert.deepEqual(Option.getOrNull(yield* lookup(threadId)), {
          sequence: expectedSequence,
          createdAt: "2026-09-13T14:54:03.129Z",
        });
        assert.isTrue(Option.isNone(yield* lookup(ThreadId.make("no-explicit-selection"))));
      }),
  );

  it.effect("reads durable question history in order for only the requested thread", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const thread = ThreadId.make("vibe-item:sample:worker");
      const history = query.getThreadQuestionHistory;
      assert.ok(history);
      for (const [index, kind] of [
        "user-input.requested",
        "user-input.resolved",
        "message.delivered",
        "user-input.requested",
      ].entries()) {
        yield* sql`INSERT INTO projection_thread_activities
          (activity_id,thread_id,turn_id,tone,kind,summary,payload_json,sequence,created_at)
          VALUES (${"card-" + index}, ${thread}, NULL, 'info', ${kind}, 'sample',
          ${encodeUnknownJson({ requestId: index === 3 ? "action-approval:example" : "user-question:example" })},
          ${index + 1}, '2026-09-11T00:00:00.000Z')`;
      }
      assert.deepEqual(
        (yield* history(thread)).map((row) => row.kind),
        ["user-input.requested", "user-input.resolved"],
      );
      assert.deepEqual(yield* history(ThreadId.make("vibe-item:other:worker")), []);
    }),
  );

  it.effect("tells a chat the person stopped from one that is only idle", () =>
    Effect.gen(function* () {
      const { isThreadStoppedByPerson } = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      if (isThreadStoppedByPerson === undefined)
        return yield* Effect.die("isThreadStoppedByPerson is not configured");
      const threadId = ThreadId.make("thread-stop");
      let version = 0;
      const append = (type: string, actor: string, payload: object = {}) => {
        version += 1;
        return sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`event-stop-${version}`}, 'thread', ${threadId}, ${version}, ${type},
            '2026-12-23T10:00:00.000Z', NULL, NULL, NULL, ${actor},
            ${encodeUnknownJson({ threadId, ...payload })}, '{}'
          )
        `;
      };
      const stopped = isThreadStoppedByPerson(threadId);
      assert.isFalse(yield* stopped);
      yield* append("thread.turn-start-requested", "client");
      assert.isFalse(yield* stopped);
      // The server ends a turn to show a question card.
      yield* append("thread.turn-interrupt-requested", "server");
      assert.isFalse(yield* stopped);
      yield* append("thread.turn-interrupt-requested", "client", { keepQueuedMessages: true });
      assert.isFalse(yield* stopped);
      yield* append("thread.turn-interrupt-requested", "client");
      yield* append("thread.session-set", "server");
      assert.isTrue(yield* stopped);
      assert.isFalse(yield* isThreadStoppedByPerson(ThreadId.make("thread-other")));
      // The next message puts it to work again.
      yield* append("thread.turn-start-requested", "client");
      assert.isFalse(yield* stopped);
    }),
  );

  /**
   * The duplicate-message defect: a message steered into an already-running
   * turn starts no provider turn of its own, so a `message.delivered` activity
   * is its ONLY proof of delivery. The carry walk used to read that proof from
   * the thread snapshot, which is bounded to the newest
   * THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT rows — on a tool-heavy thread that is
   * minutes against a 45-minute carry window. Once the receipt scrolled out the
   * message looked undelivered again and was re-folded into every later turn,
   * so the same text reached the provider two, three, N times.
   *
   * This asserts the property that fixes it: the receipt is still found when it
   * sits far outside the snapshot bound.
   */
  it.effect("finds delivery receipts buried beyond the thread snapshot bound", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const getDelivered = snapshotQuery.getThreadDeliveredMessageIds;
      if (getDelivered === undefined) {
        return yield* Effect.die("getThreadDeliveredMessageIds is not configured");
      }

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          'project-carry', 'Carry', '/tmp/carry', NULL, '[]',
          '2026-09-11T00:00:00.000Z', '2026-09-11T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
          pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
        ) VALUES (
          'thread-carry', 'project-carry', 'Carry Thread',
          '{"provider":"claudeAgent","model":"claude-opus-5"}', 'full-access', 'agent',
          NULL, NULL, NULL, NULL, 0, 0, 0,
          '2026-09-11T00:00:00.000Z', '2026-09-11T00:00:00.000Z', NULL
        )
      `;

      // The receipt for the steered message, written first so every later
      // activity buries it deeper than the snapshot would ever hydrate.
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          'activity-receipt', 'thread-carry', NULL, 'info', 'message.delivered',
          'delivered', '{"messageId":"message-steered"}', 1, '2026-09-11T00:10:00.000Z'
        )
      `;
      // A promotion receipt covers a batch, so it carries an id ARRAY.
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          'activity-promoted', 'thread-carry', NULL, 'info', 'provider.queue.promoted',
          'promoted', '{"messageIds":["message-held"]}', 2, '2026-09-11T00:10:01.000Z'
        )
      `;
      // Tool-call noise: more than a full snapshot window of later activities.
      yield* sql`
        WITH RECURSIVE activity_numbers(value) AS (
          SELECT 1
          UNION ALL
          SELECT value + 1
          FROM activity_numbers
          WHERE value < ${THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 50}
        )
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        )
        SELECT
          printf('activity-noise-%04d', value),
          'thread-carry', NULL, 'info', 'runtime.note',
          printf('noise %d', value), '{}', value + 10, '2026-09-11T00:20:00.000Z'
        FROM activity_numbers
      `;

      const delivered = yield* getDelivered(
        ThreadId.make("thread-carry"),
        "2026-09-11T00:00:00.000Z",
      );

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          'activity-failure', 'thread-carry', NULL, 'error', 'provider.turn.start.failed',
          'failed', '{"messageId":"failed"}', 3, '2026-09-11T00:10:02.000Z'
        )
      `;
      const receipt = (id: string, since = "2026-09-11T00:00:00.000Z") =>
        snapshotQuery.getMessageDeliveryReceipt!(
          ThreadId.make("thread-carry"),
          MessageId.make(id),
          since,
        );
      assert.deepEqual(yield* receipt("failed"), { failed: true, turnId: null });
      assert.isNull(yield* receipt("failed", "2026-09-11T00:15:00.000Z"));
      assert.isNull(yield* receipt("other"));
      for (const id of ["message-steered", "message-held"]) {
        assert.deepEqual(yield* receipt(id), { failed: false, turnId: null });
      }
      // Both receipt shapes survive, however deeply buried.
      assert.isTrue(
        delivered.has("message-steered"),
        "a steered message's receipt must outlive the snapshot bound",
      );
      assert.isTrue(delivered.has("message-held"), "promotion receipts cover their id array");
      assert.isFalse(delivered.has("message-never-sent"), "only real receipts count");

      // Receipts older than the carry window are irrelevant and must not be
      // read: the window start is the whole point of the query being cheap.
      const narrow = yield* getDelivered(ThreadId.make("thread-carry"), "2026-09-11T00:15:00.000Z");
      assert.isFalse(
        narrow.has("message-steered"),
        "a receipt before the window start is outside the carry window",
      );

      // The defect itself: the bounded thread snapshot — the source the carry
      // walk used to trust — no longer contains that receipt at all. If this
      // ever starts finding it, the snapshot got big enough to hide the bug
      // rather than the bug being fixed, and the durable query above is what
      // must keep the guarantee.
      const detail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-carry"), {
        activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
      });
      assert.isTrue(Option.isSome(detail), "seeded thread must hydrate");
      const snapshotKinds = Option.isSome(detail)
        ? detail.value.activities.map((activity) => activity.kind)
        : [];
      assert.isFalse(
        snapshotKinds.includes("message.delivered"),
        "the bounded snapshot loses the receipt — this is the defect the durable query fixes",
      );
    }),
  );

  it.effect(
    "bounds delivery receipts by orchestration order rather than provider activity cursors",
    () =>
      Effect.gen(function* () {
        const query = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;
        const getDelivered = query.getThreadDeliveredMessageIds;
        if (!getDelivered) return yield* Effect.die("missing delivery query");
        const threadId = ThreadId.make("delivery-sequence-window");
        const sequences: number[] = [];
        for (const [index, activity] of [
          { kind: "message.delivered", payload: { messageId: "before-burst" }, sequence: 9000 },
          { kind: "message.delivered", payload: { messageId: "burst-delivery" }, sequence: 8000 },
          {
            kind: "provider.queue.promoted",
            payload: { messageIds: ["promoted"] },
            sequence: 7000,
          },
          { kind: "message.delivered", payload: { messageId: "after-press" }, sequence: 6000 },
        ].entries()) {
          const rows = yield* sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`delivery-sequence-${index}`}, 'thread', ${threadId}, ${index + 1},
            'thread.activity-appended', '2026-09-13T14:54:03.129Z', NULL, NULL, NULL,
            'provider', ${encodeUnknownJson({ threadId, activity })}, '{}'
          ) RETURNING sequence
        `;
          sequences.push(rows[0]!.sequence);
        }
        const delivered = yield* getDelivered(threadId, "1970-01-01T00:00:00.000Z", {
          after: sequences[0]!,
          before: sequences[3]!,
        });
        assert.deepEqual([...delivered].sort(), ["burst-delivery", "promoted"]);
        assert.deepEqual(
          [
            ...(yield* getDelivered(threadId, "1970-01-01T00:00:00.000Z", {
              after: sequences[0]!,
              before: sequences[1]!,
            })),
          ],
          [],
        );
        assert.deepEqual(
          [
            ...(yield* getDelivered(ThreadId.make("another-thread"), "1970-01-01T00:00:00.000Z", {
              after: sequences[0]!,
              before: sequences[3]!,
            })),
          ],
          [],
        );
      }),
  );

  it.effect("bounds activity hydration for transport thread snapshots", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          'project-large-snapshot',
          'Large Snapshot Project',
          '/tmp/large-snapshot',
          NULL,
          '[]',
          '2026-08-02T00:00:00.000Z',
          '2026-08-02T00:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          'thread-large-snapshot',
          'project-large-snapshot',
          'Large Snapshot Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-08-02T00:00:00.000Z',
          '2026-08-02T00:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        WITH RECURSIVE activity_numbers(value) AS (
          SELECT 1
          UNION ALL
          SELECT value + 1
          FROM activity_numbers
          WHERE value < ${THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 5}
        )
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        SELECT
          printf('activity-%04d', value),
          'thread-large-snapshot',
          NULL,
          'info',
          'runtime.note',
          printf('activity %d', value),
          '{}',
          value,
          '2026-08-02T00:00:01.000Z'
        FROM activity_numbers
      `;
      yield* sql`
        WITH RECURSIVE message_numbers(value) AS (
          SELECT 1
          UNION ALL
          SELECT value + 1
          FROM message_numbers
          WHERE value < ${THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT + 5}
        )
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        SELECT
          printf('message-large-snapshot-%04d', value),
          'thread-large-snapshot',
          NULL,
          CASE WHEN value % 2 = 1 THEN 'user' ELSE 'assistant' END,
          printf('conversation message %d', value),
          0,
          '2026-08-02T00:00:00.000Z',
          '2026-08-02T00:00:00.000Z'
        FROM message_numbers
      `;
      yield* sql`
        WITH RECURSIVE checkpoint_numbers(value) AS (
          SELECT 1
          UNION ALL
          SELECT value + 1
          FROM checkpoint_numbers
          WHERE value < ${THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT + 5}
        )
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          state,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          requested_at,
          completed_at
        )
        SELECT
          'thread-large-snapshot',
          printf('turn-large-snapshot-%04d', value),
          'completed',
          value,
          printf('refs/t3/checkpoints/%04d', value),
          'ready',
          '[]',
          '2026-08-02T00:00:02.000Z',
          '2026-08-02T00:00:02.000Z'
        FROM checkpoint_numbers
      `;

      const full = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-large-snapshot"));
      const bounded = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-large-snapshot"),
        { activityLimit: 3 },
      );
      const withoutActivities = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-large-snapshot"),
        { activityLimit: 0 },
      );
      const snapshot = yield* snapshotQuery.getThreadDetailSnapshot(
        ThreadId.make("thread-large-snapshot"),
      );

      assert.equal(full._tag, "Some");
      assert.equal(bounded._tag, "Some");
      assert.equal(withoutActivities._tag, "Some");
      assert.equal(snapshot._tag, "Some");
      if (
        full._tag === "Some" &&
        bounded._tag === "Some" &&
        withoutActivities._tag === "Some" &&
        snapshot._tag === "Some"
      ) {
        assert.equal(full.value.activities.length, THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 5);
        assert.deepEqual(
          bounded.value.activities.map((activity) => activity.sequence),
          [
            THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 3,
            THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 4,
            THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 5,
          ],
        );
        assert.equal(withoutActivities.value.activities.length, 0);
        assert.equal(
          snapshot.value.thread.activities.length,
          THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
        );
        assert.equal(snapshot.value.thread.activities[0]?.sequence, 6);
        assert.equal(
          snapshot.value.thread.activities.at(-1)?.sequence,
          THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 5,
        );
        assert.equal(full.value.messages.length, THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT + 5);
        assert.equal(snapshot.value.thread.messages.length, THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT);
        assert.equal(snapshot.value.thread.messages[0]?.text, "conversation message 6");
        assert.equal(
          snapshot.value.thread.checkpoints.length,
          THREAD_DETAIL_SNAPSHOT_CHECKPOINT_LIMIT,
        );
        assert.equal(snapshot.value.thread.checkpoints[0]?.checkpointTurnCount, 6);
        assert.deepEqual(snapshot.value.history, {
          totalMessages: THREAD_DETAIL_SNAPSHOT_MESSAGE_LIMIT + 5,
          totalActivities: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT + 5,
          messageCursor: {
            createdAt: "2026-08-02T00:00:00.000Z",
            messageId: asMessageId("message-large-snapshot-0006"),
          },
          activityCursor: {
            createdAt: "2026-08-02T00:00:01.000Z",
            activityId: asEventId("activity-0006"),
          },
        });
        const getThreadHistoryPage = snapshotQuery.getThreadHistoryPage;
        if (getThreadHistoryPage === undefined) {
          return yield* Effect.die("Thread history paging is unavailable");
        }
        const historyPage = yield* getThreadHistoryPage(ThreadId.make("thread-large-snapshot"), {
          beforeMessageCreatedAt: snapshot.value.history!.messageCursor!.createdAt,
          beforeMessageId: snapshot.value.history!.messageCursor!.messageId,
          beforeActivityCreatedAt: snapshot.value.history!.activityCursor!.createdAt,
          beforeActivityId: snapshot.value.history!.activityCursor!.activityId,
          limit: 3,
        });
        assert.equal(historyPage._tag, "Some");
        if (historyPage._tag === "Some") {
          assert.deepEqual(
            historyPage.value.messages.map((message) => message.text),
            ["conversation message 3", "conversation message 4", "conversation message 5"],
          );
          assert.deepEqual(
            historyPage.value.activities.map((activity) => activity.sequence),
            [3, 4, 5],
          );
          assert.equal(
            historyPage.value.history.messageCursor?.messageId,
            "message-large-snapshot-0003",
          );
          assert.equal(historyPage.value.history.activityCursor?.activityId, "activity-0003");
        }
      }

      yield* sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = 'thread-large-snapshot'
      `;
      yield* sql`
        DELETE FROM projection_thread_activities
        WHERE thread_id = 'thread-large-snapshot'
      `;
      yield* sql`
        DELETE FROM projection_turns
        WHERE thread_id = 'thread-large-snapshot'
      `;
      yield* sql`
        DELETE FROM projection_threads
        WHERE thread_id = 'thread-large-snapshot'
      `;
      yield* sql`
        DELETE FROM projection_projects
        WHERE project_id = 'project-large-snapshot'
      `;
    }),
  );

  it.effect("hydrates read model from projection tables and computes snapshot sequence", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_state`;
      yield* sql`DELETE FROM projection_thread_proposed_plans`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[{"id":"script-1","name":"Build","command":"bun run build","icon":"build","runOnWorktreeCreate":false}]',
          '2026-02-24T00:00:00.000Z',
          '2026-02-24T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-1',
          '2026-02-24T00:00:04.000Z',
          1,
          0,
          0,
          '2026-02-24T00:00:02.000Z',
          '2026-02-24T00:00:03.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'message-1',
          'thread-1',
          'turn-1',
          'assistant',
          'hello from projection',
          0,
          '2026-02-24T00:00:04.000Z',
          '2026-02-24T00:00:05.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          implemented_at,
          implementation_thread_id,
          created_at,
          updated_at
        )
        VALUES (
          'plan-1',
          'thread-1',
          'turn-1',
          '# Ship it',
          '2026-02-24T00:00:05.500Z',
          'thread-2',
          '2026-02-24T00:00:05.000Z',
          '2026-02-24T00:00:05.500Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          created_at
        )
        VALUES (
          'activity-1',
          'thread-1',
          'turn-1',
          'info',
          'runtime.note',
          'provider started',
          '{"stage":"start"}',
          '2026-02-24T00:00:06.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_session_id,
          provider_thread_id,
          runtime_mode,
          active_turn_id,
          last_error,
          updated_at
        )
        VALUES (
          'thread-1',
          'running',
          'codex',
          'provider-session-1',
          'provider-thread-1',
          'approval-required',
          'turn-1',
          NULL,
          '2026-02-24T00:00:07.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          'thread-1',
          'turn-1',
          NULL,
          'thread-1',
          'plan-1',
          'message-1',
          'completed',
          '2026-02-24T00:00:08.000Z',
          '2026-02-24T00:00:08.000Z',
          '2026-02-24T00:00:08.000Z',
          1,
          'checkpoint-1',
          'ready',
          '[{"path":"README.md","kind":"modified","additions":2,"deletions":1}]'
        )
      `;

      let sequence = 5;
      for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        yield* sql`
          INSERT INTO projection_state (
            projector,
            last_applied_sequence,
            updated_at
          )
          VALUES (
            ${projector},
            ${sequence},
            '2026-02-24T00:00:09.000Z'
          )
        `;
        sequence += 1;
      }

      const snapshot = yield* snapshotQuery.getSnapshot();

      assert.equal(snapshot.snapshotSequence, 5);
      assert.equal(snapshot.updatedAt, "2026-02-24T00:00:09.000Z");
      assert.deepEqual(snapshot.projects, [
        {
          id: asProjectId("project-1"),
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
          repositoryIdentity: null,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [
            {
              id: "script-1",
              name: "Build",
              command: "bun run build",
              icon: "build",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: "2026-02-24T00:00:00.000Z",
          updatedAt: "2026-02-24T00:00:01.000Z",
          deletedAt: null,
        },
      ]);
      assert.deepEqual(snapshot.threads, [
        {
          id: ThreadId.make("thread-1"),
          projectId: asProjectId("project-1"),
          title: "Thread 1",
          isSideChat: false,
          sideChatParentThreadId: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          latestTurn: {
            turnId: asTurnId("turn-1"),
            state: "completed",
            requestedAt: "2026-02-24T00:00:08.000Z",
            startedAt: "2026-02-24T00:00:08.000Z",
            completedAt: "2026-02-24T00:00:08.000Z",
            assistantMessageId: asMessageId("message-1"),
            sourceProposedPlan: {
              threadId: ThreadId.make("thread-1"),
              planId: "plan-1",
            },
          },
          createdAt: "2026-02-24T00:00:02.000Z",
          updatedAt: "2026-02-24T00:00:03.000Z",
          archivedAt: null,
          pinnedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pendingWork: null,
          deletedAt: null,
          messages: [
            {
              id: asMessageId("message-1"),
              role: "assistant",
              text: "hello from projection",
              turnId: asTurnId("turn-1"),
              streaming: false,
              createdAt: "2026-02-24T00:00:04.000Z",
              updatedAt: "2026-02-24T00:00:05.000Z",
            },
          ],
          proposedPlans: [
            {
              id: "plan-1",
              turnId: asTurnId("turn-1"),
              planMarkdown: "# Ship it",
              implementedAt: "2026-02-24T00:00:05.500Z",
              implementationThreadId: ThreadId.make("thread-2"),
              closedAt: null,
              createdAt: "2026-02-24T00:00:05.000Z",
              updatedAt: "2026-02-24T00:00:05.500Z",
            },
          ],
          activities: [
            {
              id: asEventId("activity-1"),
              tone: "info",
              kind: "runtime.note",
              summary: "provider started",
              payload: { stage: "start" },
              turnId: asTurnId("turn-1"),
              createdAt: "2026-02-24T00:00:06.000Z",
            },
          ],
          checkpoints: [
            {
              turnId: asTurnId("turn-1"),
              checkpointTurnCount: 1,
              checkpointRef: asCheckpointRef("checkpoint-1"),
              status: "ready",
              files: [{ path: "README.md", kind: "modified", additions: 2, deletions: 1 }],
              assistantMessageId: asMessageId("message-1"),
              completedAt: "2026-02-24T00:00:08.000Z",
            },
          ],
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: "2026-02-24T00:00:07.000Z",
          },
        },
      ]);

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.snapshotSequence, 5);
      assert.deepEqual(shellSnapshot.projects, [
        {
          id: asProjectId("project-1"),
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
          repositoryIdentity: null,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [
            {
              id: "script-1",
              name: "Build",
              command: "bun run build",
              icon: "build",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: "2026-02-24T00:00:00.000Z",
          updatedAt: "2026-02-24T00:00:01.000Z",
        },
      ]);
      assert.deepEqual(shellSnapshot.threads, [
        {
          id: ThreadId.make("thread-1"),
          projectId: asProjectId("project-1"),
          title: "Thread 1",
          isSideChat: false,
          sideChatParentThreadId: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          latestTurn: {
            turnId: asTurnId("turn-1"),
            state: "completed",
            requestedAt: "2026-02-24T00:00:08.000Z",
            startedAt: "2026-02-24T00:00:08.000Z",
            completedAt: "2026-02-24T00:00:08.000Z",
            assistantMessageId: asMessageId("message-1"),
            sourceProposedPlan: {
              threadId: ThreadId.make("thread-1"),
              planId: "plan-1",
            },
          },
          createdAt: "2026-02-24T00:00:02.000Z",
          updatedAt: "2026-02-24T00:00:03.000Z",
          archivedAt: null,
          pinnedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          pendingWork: null,
          backgroundTasks: null,
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-1"),
            lastError: null,
            updatedAt: "2026-02-24T00:00:07.000Z",
          },
          latestUserMessageAt: "2026-02-24T00:00:04.000Z",
          latestToolSummary: null,
          hasPendingApprovals: true,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        },
      ]);

      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));
      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.deepEqual(threadDetail.value, snapshot.threads[0]);
      }
    }),
  );

  it.effect("reads bounded provider-ingestion context without hydrating activity history", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_proposed_plans`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-ingestion-context',
          'Ingestion Context Project',
          '/tmp/project-ingestion-context',
          NULL,
          '[]',
          '2026-07-30T12:00:00.000Z',
          '2026-07-30T12:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-ingestion-context',
          'project-ingestion-context',
          'Ingestion Context Thread',
          '{"instanceId":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-ingestion-context',
          NULL,
          0,
          0,
          1,
          '2026-07-30T12:00:01.000Z',
          '2026-07-30T12:00:01.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'message-ingestion-context',
          'thread-ingestion-context',
          'turn-ingestion-context',
          'assistant',
          'bounded message',
          0,
          '2026-07-30T12:00:02.000Z',
          '2026-07-30T12:00:02.000Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          implemented_at,
          implementation_thread_id,
          created_at,
          updated_at
        )
        VALUES (
          'plan-ingestion-context',
          'thread-ingestion-context',
          'turn-ingestion-context',
          '# Bounded plan',
          NULL,
          NULL,
          '2026-07-30T12:00:03.000Z',
          '2026-07-30T12:00:03.000Z'
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'activity-ingestion-context-malformed',
            'thread-ingestion-context',
            'turn-ingestion-context',
            'info',
            'tool.completed',
            'Large historical tool payload',
            '{malformed historical payload',
            1,
            '2026-07-30T12:00:04.000Z'
          ),
          (
            'activity-ingestion-context-task',
            'thread-ingestion-context',
            'turn-ingestion-context',
            'info',
            'task.started',
            'Task started',
            '{"taskId":"task-ingestion-context","detail":"Recovered task title"}',
            2,
            '2026-07-30T12:00:05.000Z'
          )
      `;

      const context = yield* snapshotQuery.getThreadIngestionContext(
        ThreadId.make("thread-ingestion-context"),
        "task-ingestion-context",
      );

      assert.equal(context._tag, "Some");
      if (context._tag === "Some") {
        assert.equal(context.value.messages.length, 1);
        assert.equal(context.value.messages[0]?.text, "bounded message");
        assert.equal(context.value.proposedPlans.length, 1);
        assert.equal(context.value.proposedPlans[0]?.planMarkdown, "# Bounded plan");
        assert.equal(context.value.taskTitle, "Recovered task title");
        assert.notProperty(context.value, "activities");
      }
    }),
  );

  it.effect("reads only the exact activity and message used to authorize an asset", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const getThreadAssetSource = snapshotQuery.getThreadAssetSource;
      assert.isDefined(getThreadAssetSource);

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          created_at
        )
        VALUES
          (
            'asset-source-activity',
            'asset-source-thread',
            NULL,
            'tool',
            'tool.completed',
            'Read image',
            '{"detail":"Read: {\\"file_path\\":\\"/tmp/sig_b.png\\"}"}',
            '2026-07-30T20:00:00.000Z'
          ),
          (
            'unrelated-poison-activity',
            'asset-source-thread',
            NULL,
            'tool',
            'tool.completed',
            'Unrelated',
            '{"unrelated":true}',
            '2026-07-30T20:00:01.000Z'
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          attachments_json,
          created_at,
          updated_at
        )
        VALUES
          (
            'asset-source-message',
            'asset-source-thread',
            NULL,
            'assistant',
            '[sig_b.png](/tmp/sig_b.png)',
            0,
            NULL,
            '2026-07-30T20:00:02.000Z',
            '2026-07-30T20:00:02.000Z'
          ),
          (
            'unrelated-poison-message',
            'asset-source-thread',
            NULL,
            'assistant',
            'unrelated',
            0,
            NULL,
            '2026-07-30T20:00:03.000Z',
            '2026-07-30T20:00:03.000Z'
          )
      `;

      const source = yield* getThreadAssetSource(ThreadId.make("asset-source-thread"), {
        activityId: EventId.make("asset-source-activity"),
        messageId: MessageId.make("asset-source-message"),
      });

      assert.equal(source.activity?.id, EventId.make("asset-source-activity"));
      assert.equal(source.message?.id, MessageId.make("asset-source-message"));
      yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = 'asset-source-thread'`;
      yield* sql`DELETE FROM projection_thread_messages WHERE thread_id = 'asset-source-thread'`;
    }),
  );

  it.effect("finds the assistant messages on one thread that mention a term", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const listMentioning = snapshotQuery.listThreadAssistantMessagesMentioning;
      assert.isDefined(listMentioning);

      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, role, text, is_streaming, created_at, updated_at
        )
        VALUES
          ('named', 'mention-thread', 'assistant', 'Wrote /tmp/Report.PDF', 0,
            '2026-07-30T20:00:00.000Z', '2026-07-30T20:00:00.000Z'),
          ('encoded', 'mention-thread', 'assistant', '[a](/tmp/my%20notes.txt)', 0,
            '2026-07-30T20:00:01.000Z', '2026-07-30T20:00:01.000Z'),
          ('unrelated', 'mention-thread', 'assistant', 'Nothing here', 0,
            '2026-07-30T20:00:02.000Z', '2026-07-30T20:00:02.000Z'),
          ('from-person', 'mention-thread', 'user', 'See /tmp/report.pdf', 0,
            '2026-07-30T20:00:03.000Z', '2026-07-30T20:00:03.000Z'),
          ('other-thread', 'mention-other', 'assistant', 'Wrote /tmp/report.pdf', 0,
            '2026-07-30T20:00:04.000Z', '2026-07-30T20:00:04.000Z')
      `;

      const found = yield* listMentioning(ThreadId.make("mention-thread"), [
        "report.pdf",
        "my%20notes.txt",
      ]);

      assert.deepEqual(
        found.map((message) => message.id),
        [MessageId.make("encoded"), MessageId.make("named")],
      );
      yield* sql`DELETE FROM projection_thread_messages`;
    }),
  );

  it.effect("keeps archived threads out of the main shell snapshot", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-archive-test',
          'Archive Test',
          '/tmp/archive-test',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-06T00:00:00.000Z',
          '2026-04-06T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-active',
            'project-archive-test',
            'Active Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-04-06T00:00:02.000Z',
            '2026-04-06T00:00:03.000Z',
            NULL,
            NULL
          ),
          (
            'thread-archived',
            'project-archive-test',
            'Archived Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-04-06T00:00:04.000Z',
            '2026-04-06T00:00:05.000Z',
            '2026-04-06T00:00:06.000Z',
            NULL
          )
      `;

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES
          (${ORCHESTRATION_PROJECTOR_NAMES.projects}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threads}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadActivities}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadSessions}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.checkpoints}, 4, '2026-04-06T00:00:07.000Z')
      `;

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepEqual(
        shellSnapshot.threads.map((thread) => thread.id),
        [ThreadId.make("thread-active")],
      );

      const archivedShellSnapshot = yield* snapshotQuery.getArchivedShellSnapshot();
      assert.deepEqual(
        archivedShellSnapshot.threads.map((thread) => thread.id),
        [ThreadId.make("thread-archived")],
      );
      assert.equal(archivedShellSnapshot.threads[0]?.archivedAt, "2026-04-06T00:00:06.000Z");
    }),
  );

  it.effect("keeps settled threads in the shell snapshot with non-null settlement fields", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-settled-test',
          'Settled Test',
          '/tmp/settled-test',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-06T00:00:00.000Z',
          '2026-04-06T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        )
        VALUES (
          'thread-settled',
          'project-settled-test',
          'Settled Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-04-06T00:00:02.000Z',
          '2026-04-06T00:00:05.000Z',
          NULL,
          'settled',
          '2026-04-06T00:00:04.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES
          (${ORCHESTRATION_PROJECTOR_NAMES.projects}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threads}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadActivities}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadSessions}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.checkpoints}, 4, '2026-04-06T00:00:07.000Z')
      `;

      // Settled ≠ archived: the thread must appear in the LIVE shell
      // snapshot, carrying its settlement fields through the row aliases.
      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepEqual(
        shellSnapshot.threads.map((thread) => thread.id),
        [ThreadId.make("thread-settled")],
      );
      assert.equal(shellSnapshot.threads[0]?.settledOverride, "settled");
      assert.equal(shellSnapshot.threads[0]?.settledAt, "2026-04-06T00:00:04.000Z");

      // And the full command read model carries them too.
      const readModel = yield* snapshotQuery.getCommandReadModel();
      const thread = readModel.threads.find(
        (candidate) => candidate.id === ThreadId.make("thread-settled"),
      );
      assert.equal(thread?.settledOverride, "settled");
      assert.equal(thread?.settledAt, "2026-04-06T00:00:04.000Z");
    }),
  );

  it.effect(
    "reads targeted project, thread, and count queries without hydrating the full snapshot",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`DELETE FROM projection_projects`;
        yield* sql`DELETE FROM projection_threads`;
        yield* sql`DELETE FROM projection_turns`;

        yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            'project-active',
            'Active Project',
            '/tmp/workspace',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-03-01T00:00:00.000Z',
            '2026-03-01T00:00:01.000Z',
            NULL
          ),
          (
            'project-deleted',
            'Deleted Project',
            '/tmp/deleted',
            NULL,
            '[]',
            '2026-03-01T00:00:02.000Z',
            '2026-03-01T00:00:03.000Z',
            '2026-03-01T00:00:04.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-first',
            'project-active',
            'First Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:05.000Z',
            '2026-03-01T00:00:06.000Z',
            NULL,
            NULL
          ),
          (
            'thread-second',
            'project-active',
            'Second Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:07.000Z',
            '2026-03-01T00:00:08.000Z',
            NULL,
            NULL
          ),
          (
            'thread-deleted',
            'project-active',
            'Deleted Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:09.000Z',
            '2026-03-01T00:00:10.000Z',
            NULL,
            '2026-03-01T00:00:11.000Z'
          )
      `;

        const counts = yield* snapshotQuery.getCounts();
        assert.deepEqual(counts, {
          projectCount: 2,
          threadCount: 3,
        });

        const project = yield* snapshotQuery.getActiveProjectByWorkspaceRoot("/tmp/workspace");
        assert.equal(project._tag, "Some");
        if (project._tag === "Some") {
          assert.equal(project.value.id, asProjectId("project-active"));
        }

        const missingProject = yield* snapshotQuery.getActiveProjectByWorkspaceRoot("/tmp/missing");
        assert.equal(missingProject._tag, "None");

        const firstThreadId = yield* snapshotQuery.getFirstActiveThreadIdByProjectId(
          asProjectId("project-active"),
        );
        assert.equal(firstThreadId._tag, "Some");
        if (firstThreadId._tag === "Some") {
          assert.equal(firstThreadId.value, ThreadId.make("thread-first"));
        }
      }),
  );

  it.effect("reads single-thread checkpoint context without hydrating unrelated threads", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-context',
          'Context Project',
          '/tmp/context-workspace',
          NULL,
          '[]',
          '2026-03-02T00:00:00.000Z',
          '2026-03-02T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-context',
          'project-context',
          'Context Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          'feature/perf',
          '/tmp/context-worktree',
          NULL,
          '2026-03-02T00:00:02.000Z',
          '2026-03-02T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES
          (
            'thread-context',
            'turn-1',
            NULL,
            NULL,
            NULL,
            NULL,
            'completed',
            '2026-03-02T00:00:04.000Z',
            '2026-03-02T00:00:04.000Z',
            '2026-03-02T00:00:04.000Z',
            1,
            'checkpoint-a',
            'ready',
            '[]'
          ),
          (
            'thread-context',
            'turn-2',
            NULL,
            NULL,
            NULL,
            NULL,
            'completed',
            '2026-03-02T00:00:05.000Z',
            '2026-03-02T00:00:05.000Z',
            '2026-03-02T00:00:05.000Z',
            2,
            'checkpoint-b',
            'ready',
            '[]'
          )
      `;

      const context = yield* snapshotQuery.getThreadCheckpointContext(
        ThreadId.make("thread-context"),
      );
      assert.equal(context._tag, "Some");
      if (context._tag === "Some") {
        assert.deepEqual(context.value, {
          threadId: ThreadId.make("thread-context"),
          projectId: asProjectId("project-context"),
          workspaceRoot: "/tmp/context-workspace",
          worktreePath: "/tmp/context-worktree",
          checkpoints: [
            {
              turnId: asTurnId("turn-1"),
              checkpointTurnCount: 1,
              checkpointRef: asCheckpointRef("checkpoint-a"),
              status: "ready",
              files: [],
              assistantMessageId: null,
              completedAt: "2026-03-02T00:00:04.000Z",
            },
            {
              turnId: asTurnId("turn-2"),
              checkpointTurnCount: 2,
              checkpointRef: asCheckpointRef("checkpoint-b"),
              status: "ready",
              files: [],
              assistantMessageId: null,
              completedAt: "2026-03-02T00:00:05.000Z",
            },
          ],
        });
      }
    }),
  );

  it.effect("keeps thread detail activity ordering consistent with shell snapshot ordering", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-01T00:00:00.000Z',
          '2026-04-01T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-04-01T00:00:02.000Z',
          '2026-04-01T00:00:03.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'activity-unsequenced',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'unsequenced first',
            '{"source":"unsequenced"}',
            NULL,
            '2026-04-01T00:00:06.000Z'
          ),
          (
            'activity-sequence-2',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'sequence two',
            '{"source":"sequence-2"}',
            2,
            '2026-04-01T00:00:04.000Z'
          ),
          (
            'activity-sequence-1',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'sequence one',
            '{"source":"sequence-1"}',
            1,
            '2026-04-01T00:00:05.000Z'
          )
      `;

      const snapshot = yield* snapshotQuery.getSnapshot();
      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));

      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.deepEqual(threadDetail.value.activities, snapshot.threads[0]?.activities ?? []);
      }

      assert.deepEqual(snapshot.threads[0]?.activities ?? [], [
        {
          id: asEventId("activity-unsequenced"),
          tone: "info",
          kind: "runtime.note",
          summary: "unsequenced first",
          payload: { source: "unsequenced" },
          turnId: null,
          createdAt: "2026-04-01T00:00:06.000Z",
        },
        {
          id: asEventId("activity-sequence-1"),
          tone: "info",
          kind: "runtime.note",
          summary: "sequence one",
          payload: { source: "sequence-1" },
          turnId: null,
          sequence: 1,
          createdAt: "2026-04-01T00:00:05.000Z",
        },
        {
          id: asEventId("activity-sequence-2"),
          tone: "info",
          kind: "runtime.note",
          summary: "sequence two",
          payload: { source: "sequence-2" },
          turnId: null,
          sequence: 2,
          createdAt: "2026-04-01T00:00:04.000Z",
        },
      ]);
    }),
  );

  it.effect("uses projection_threads.latest_turn_id for targeted thread latest turn queries", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-02T00:00:00.000Z',
          '2026-04-02T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-running',
          '2026-04-02T00:00:04.000Z',
          0,
          0,
          0,
          '2026-04-02T00:00:02.000Z',
          '2026-04-02T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES
          (
            'thread-1',
            'turn-completed',
            'message-user-1',
            NULL,
            NULL,
            'message-assistant-1',
            'completed',
            '2026-04-02T00:00:05.000Z',
            '2026-04-02T00:00:06.000Z',
            '2026-04-02T00:00:20.000Z',
            5,
            'checkpoint-5',
            'ready',
            '[]'
          ),
          (
            'thread-1',
            'turn-running',
            'message-user-2',
            NULL,
            NULL,
            NULL,
            'running',
            '2026-04-02T00:00:30.000Z',
            '2026-04-02T00:00:30.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      const threadShell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-1"));
      assert.equal(threadShell._tag, "Some");
      if (threadShell._tag === "Some") {
        assert.equal(threadShell.value.latestTurn?.turnId, asTurnId("turn-running"));
        assert.equal(threadShell.value.latestTurn?.state, "running");
        assert.equal(threadShell.value.latestTurn?.startedAt, "2026-04-02T00:00:30.000Z");
        assert.equal(threadShell.value.backgroundTasks, null);
      }

      // The projected task summary is how every client learns of background work.
      yield* sql`
        UPDATE projection_threads
        SET
          background_task_count = 2,
          background_tasks_started_at = '2026-04-02T00:00:10.000Z',
          background_tasks_activity_at = '2026-04-02T00:00:40.000Z'
        WHERE thread_id = 'thread-1'
      `;
      const expectedBackgroundTasks = {
        count: 2,
        startedAt: "2026-04-02T00:00:10.000Z",
        lastActivityAt: "2026-04-02T00:00:40.000Z",
      };
      const shellWithTasks = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-1"));
      assert.deepEqual(
        Option.getOrUndefined(shellWithTasks)?.backgroundTasks,
        expectedBackgroundTasks,
      );
      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepEqual(
        shellSnapshot.threads.find((thread) => thread.id === ThreadId.make("thread-1"))
          ?.backgroundTasks,
        expectedBackgroundTasks,
      );

      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));
      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.equal(threadDetail.value.latestTurn?.turnId, asTurnId("turn-running"));
        assert.equal(threadDetail.value.latestTurn?.state, "running");
        assert.equal(threadDetail.value.latestTurn?.startedAt, "2026-04-02T00:00:30.000Z");
      }
    }),
  );

  it.effect("uses projection_threads.latest_turn_id for bulk command and shell snapshots", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-03T00:00:00.000Z',
          '2026-04-03T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-running',
          '2026-04-03T00:00:04.000Z',
          0,
          0,
          0,
          '2026-04-03T00:00:02.000Z',
          '2026-04-03T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES
          (
            'thread-1',
            'turn-running',
            'message-user-2',
            NULL,
            NULL,
            NULL,
            'running',
            '2026-04-03T00:00:30.000Z',
            '2026-04-03T00:00:30.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-1',
            'turn-completed',
            'message-user-1',
            NULL,
            NULL,
            'message-assistant-1',
            'completed',
            '2026-04-03T00:00:05.000Z',
            '2026-04-03T00:00:06.000Z',
            '2026-04-03T00:00:20.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES
          (${ORCHESTRATION_PROJECTOR_NAMES.projects}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threads}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadActivities}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadSessions}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.checkpoints}, 3, '2026-04-03T00:00:40.000Z')
      `;

      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      assert.equal(commandReadModel.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(commandReadModel.threads[0]?.latestTurn?.state, "running");

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(shellSnapshot.threads[0]?.latestTurn?.state, "running");

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.state, "running");
    }),
  );

  it.effect("keeps deleted project and thread tombstones in the command read model", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-deleted',
          'Deleted Project',
          '/tmp/deleted-project',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-05T00:00:00.000Z',
          '2026-04-05T00:00:01.000Z',
          '2026-04-05T00:00:02.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-deleted',
          'project-deleted',
          'Deleted Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-deleted',
          NULL,
          0,
          0,
          0,
          '2026-04-05T00:00:03.000Z',
          '2026-04-05T00:00:04.000Z',
          NULL,
          '2026-04-05T00:00:05.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          'thread-deleted',
          'turn-deleted',
          'message-deleted-user',
          NULL,
          NULL,
          'message-deleted-assistant',
          'completed',
          '2026-04-05T00:00:04.100Z',
          '2026-04-05T00:00:04.200Z',
          '2026-04-05T00:00:04.300Z',
          NULL,
          NULL,
          NULL,
          '[]'
        )
      `;

      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      assert.equal(commandReadModel.projects[0]?.id, asProjectId("project-deleted"));
      assert.equal(commandReadModel.projects[0]?.deletedAt, "2026-04-05T00:00:02.000Z");
      assert.equal(commandReadModel.threads[0]?.id, ThreadId.make("thread-deleted"));
      assert.equal(commandReadModel.threads[0]?.deletedAt, "2026-04-05T00:00:05.000Z");
      assert.equal(commandReadModel.threads[0]?.latestTurn?.turnId, asTurnId("turn-deleted"));
      assert.equal(commandReadModel.threads[0]?.latestTurn?.state, "completed");

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.equal(fullSnapshot.threads[0]?.id, ThreadId.make("thread-deleted"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-deleted"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.state, "completed");

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.projects.length, 0);
      assert.equal(shellSnapshot.threads.length, 0);
    }),
  );

  it.effect("searches user messages and canonical assistant outputs, archived chats last", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-search',
          'Project Needle',
          '/tmp/project-search',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-05-01T00:00:00.000Z',
          '2026-05-01T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-active',
            'project-search',
            'Literal 100% fix',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            'search-branch',
            NULL,
            'turn-active',
            '2026-05-01T00:00:02.000Z',
            0,
            0,
            0,
            '2026-05-01T00:00:02.000Z',
            '2026-05-01T00:00:03.000Z',
            NULL,
            NULL
          ),
          (
            'thread-percent-decoy',
            'project-search',
            'Literal 100x fix',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-05-01T00:00:04.000Z',
            '2026-05-01T00:00:05.000Z',
            NULL,
            NULL
          ),
          (
            'thread-hidden',
            'project-search',
            'Archived search',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-05-01T00:00:06.000Z',
            '2026-05-01T00:00:07.000Z',
            '2026-05-01T00:00:08.000Z',
            NULL
          )
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES
          (
            'message-user',
            'thread-active',
            'turn-active',
            'user',
            'Please find this USER needle in an old prompt.',
            0,
            '2026-05-01T00:00:12.000Z',
            '2026-05-01T00:00:12.000Z'
          ),
          (
            'message-percent',
            'thread-active',
            NULL,
            'user',
            'Literal 100% fix in a prompt.',
            0,
            '2026-05-01T00:00:11.000Z',
            '2026-05-01T00:00:11.000Z'
          ),
          (
            'message-percent-decoy',
            'thread-percent-decoy',
            NULL,
            'user',
            'Literal 100x fix in a prompt.',
            0,
            '2026-05-01T00:00:11.000Z',
            '2026-05-01T00:00:11.000Z'
          ),
          (
            'message-final',
            'thread-active',
            'turn-active',
            'assistant',
            'The canonical final needle appears in this completed answer.',
            0,
            '2026-05-01T00:00:13.000Z',
            '2026-05-01T00:00:13.000Z'
          ),
          (
            'message-interim',
            'thread-active',
            'turn-active',
            'assistant',
            'Interim needle must not be searchable.',
            0,
            '2026-05-01T00:00:14.000Z',
            '2026-05-01T00:00:14.000Z'
          ),
          (
            'message-system',
            'thread-active',
            NULL,
            'system',
            'System needle must not be searchable.',
            0,
            '2026-05-01T00:00:15.000Z',
            '2026-05-01T00:00:15.000Z'
          ),
          (
            'message-hidden',
            'thread-hidden',
            NULL,
            'user',
            'Hidden needle in archive.',
            0,
            '2026-05-01T00:00:16.000Z',
            '2026-05-01T00:00:16.000Z'
          )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_files_json
        )
        VALUES (
          'thread-active',
          'turn-active',
          'message-user',
          'message-final',
          'completed',
          '2026-05-01T00:00:12.000Z',
          '2026-05-01T00:00:12.000Z',
          '2026-05-01T00:00:13.000Z',
          '[]'
        )
      `;

      const literalPercent = yield* snapshotQuery.searchThreads({ query: "100%" });
      assert.deepStrictEqual(
        literalPercent.matches.map((match) => [match.threadId, match.source]),
        [[ThreadId.make("thread-active"), "user"]],
      );

      const user = yield* snapshotQuery.searchThreads({ query: "user needle" });
      assert.equal(user.matches[0]?.source, "user");
      assert.match(user.matches[0]?.snippet ?? "", /USER needle/);

      const assistant = yield* snapshotQuery.searchThreads({ query: "FINAL NEEDLE" });
      assert.equal(assistant.matches[0]?.source, "assistant");

      const deduped = yield* snapshotQuery.searchThreads({ query: "needle" });
      assert.deepStrictEqual(
        deduped.matches.map((match) => [match.threadId, match.source]),
        [
          [ThreadId.make("thread-active"), "user"],
          [ThreadId.make("thread-hidden"), "user"],
        ],
      );
      assert.equal(deduped.matches[0]?.archived, false);
      // Archived chats are still previous conversations: searchable, listed last,
      // and named by the match because they are not in the client's sidebar.
      assert.equal(deduped.matches[1]?.archived, true);
      assert.equal(deduped.matches[1]?.threadTitle, "Archived search");

      assert.deepStrictEqual(
        (yield* snapshotQuery.searchThreads({ query: "interim needle" })).matches,
        [],
      );
      assert.deepStrictEqual(
        (yield* snapshotQuery.searchThreads({ query: "system needle" })).matches,
        [],
      );
      assert.deepStrictEqual(
        (yield* snapshotQuery.searchThreads({ query: "hidden needle" })).matches.map(
          (match) => match.threadId,
        ),
        [ThreadId.make("thread-hidden")],
      );
      yield* sql`
        UPDATE projection_threads
        SET deleted_at = '2026-05-01T00:00:20.000Z'
        WHERE thread_id = 'thread-active'
      `;
      assert.deepStrictEqual(
        (yield* snapshotQuery.searchThreads({ query: "user needle" })).matches,
        [],
      );
    }),
  );

  it.effect("resolves delegation provenance from only the exact active turn message", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_sessions`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`INSERT INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json, scripts_json,
        created_at, updated_at, deleted_at
      ) VALUES (
        'project-delegation-provenance', 'Delegation', '/tmp/delegation',
        '{"provider":"codex","model":"gpt-5"}', '[]',
        '2026-08-21T20:00:00.000Z', '2026-08-21T20:00:00.000Z', NULL
      )`;
      yield* sql`INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, branch, worktree_path, latest_turn_id, latest_user_message_at,
        pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
        created_at, updated_at, deleted_at
      ) VALUES (
        'thread-delegation-provenance', 'project-delegation-provenance', 'Target Agent',
        '{"provider":"codex","model":"gpt-5"}', 'full-access', 'agent', NULL, NULL,
        'turn-ordinary', '2026-08-21T20:00:02.000Z', 0, 0, 0,
        '2026-08-21T20:00:00.000Z', '2026-08-21T20:00:02.000Z', NULL
      )`;
      yield* sql`INSERT INTO projection_thread_messages (
        message_id, thread_id, turn_id, role, text, is_streaming,
        created_at, updated_at, delegation_id
      ) VALUES
        ('message-delegated', 'thread-delegation-provenance', 'turn-delegated', 'user',
         'Delegated request', 0, '2026-08-21T20:00:01.000Z',
         '2026-08-21T20:00:01.000Z', 'delegation-provenance'),
        ('message-ordinary', 'thread-delegation-provenance', 'turn-ordinary', 'user',
         'Ordinary request', 0, '2026-08-21T20:00:02.000Z',
         '2026-08-21T20:00:02.000Z', NULL)
      `;
      yield* sql`INSERT INTO projection_turns (
        thread_id, turn_id, pending_message_id, assistant_message_id, state,
        requested_at, started_at, completed_at, checkpoint_files_json
      ) VALUES
        ('thread-delegation-provenance', 'turn-delegated', 'message-delegated', NULL,
         'running', '2026-08-21T20:00:01.000Z', '2026-08-21T20:00:01.000Z', NULL, '[]'),
        ('thread-delegation-provenance', 'turn-ordinary', 'message-ordinary', NULL,
         'running', '2026-08-21T20:00:02.000Z', '2026-08-21T20:00:02.000Z', NULL, '[]')
      `;
      yield* sql`INSERT INTO projection_thread_sessions (
        thread_id, status, provider_name, provider_session_id, provider_thread_id,
        runtime_mode, active_turn_id, last_error, updated_at
      ) VALUES (
        'thread-delegation-provenance', 'running', 'codex', 'session-provenance',
        'provider-thread-provenance', 'full-access', 'turn-delegated', NULL,
        '2026-08-21T20:00:02.000Z'
      )`;

      const getActiveTurnDelegation = snapshotQuery.getActiveTurnDelegation;
      if (getActiveTurnDelegation === undefined) {
        return yield* Effect.die("getActiveTurnDelegation is not configured");
      }
      const delegated = yield* getActiveTurnDelegation(
        ThreadId.make("thread-delegation-provenance"),
      );
      assert.deepStrictEqual(Option.getOrNull(delegated), {
        delegationId: VmAgentDelegationId.make("delegation-provenance"),
      });

      yield* sql`UPDATE projection_thread_sessions SET active_turn_id = 'turn-ordinary'
        WHERE thread_id = 'thread-delegation-provenance'`;
      const ordinary = yield* getActiveTurnDelegation(
        ThreadId.make("thread-delegation-provenance"),
      );
      assert.isTrue(Option.isNone(ordinary));
    }),
  );

  /** The seeded time `second` seconds into the turn-provenance fixtures. */
  const provenanceAt = (second: number) => {
    const minutes = String(Math.floor(second / 60)).padStart(2, "0");
    const seconds = String(second % 60).padStart(2, "0");
    return `2026-08-21T20:${minutes}:${seconds}.000Z`;
  };

  /** Seeds threads, turns and input messages for turn-provenance reads. */
  const seedTurnProvenance = (input: {
    readonly threads: ReadonlyArray<{
      readonly id: string;
      readonly parent?: string;
      readonly activeTurnId: string | null;
      readonly latestTurnId: string;
    }>;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly threadId: string;
      readonly at: number;
      /** The turn this message started; omitted for a message steered into a running turn. */
      readonly startsTurn?: string;
      /** When that turn ended; null while it runs. Defaults to when it was requested. */
      readonly turnCompletedAt?: number | null;
      readonly text?: string;
      readonly inputOrigin?: string;
      readonly sender?: string;
      readonly delegationId?: string;
    }>;
    /** User-input requests raised, by request id. */
    readonly requests?: ReadonlyArray<{
      readonly threadId: string;
      readonly requestId: string;
      readonly at: number;
    }>;
  }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const at = provenanceAt;
      yield* sql`DELETE FROM projection_thread_activities`;
      for (const request of input.requests ?? []) {
        yield* sql`INSERT INTO projection_thread_activities (
          activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES (
          ${`request-${request.requestId}`}, ${request.threadId}, 'approval',
          'user-input.requested', 'Approval requested',
          ${encodeUnknownJson({ requestId: request.requestId, questions: [] })}, 1, ${at(request.at)}
        )`;
      }
      yield* sql`DELETE FROM projection_thread_sessions`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`INSERT INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json, scripts_json,
        created_at, updated_at, deleted_at
      ) VALUES (
        'project-turn-trigger', 'Trigger', '/tmp/trigger',
        '{"provider":"codex","model":"gpt-5"}', '[]', ${at(0)}, ${at(0)}, NULL
      )`;
      for (const thread of input.threads) {
        yield* sql`INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode,
          interaction_mode, branch, worktree_path, latest_turn_id, latest_user_message_at,
          pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
          created_at, updated_at, deleted_at, is_side_chat, side_chat_parent_thread_id
        ) VALUES (
          ${thread.id}, 'project-turn-trigger', ${thread.id},
          '{"provider":"codex","model":"gpt-5"}', 'full-access', 'agent', NULL, NULL,
          ${thread.latestTurnId}, ${at(0)}, 0, 0, 0, ${at(0)}, ${at(0)}, NULL,
          ${thread.parent === undefined ? 0 : 1}, ${thread.parent ?? null}
        )`;
        if (thread.activeTurnId !== null) {
          yield* sql`INSERT INTO projection_thread_sessions (
            thread_id, status, provider_name, provider_session_id, provider_thread_id,
            runtime_mode, active_turn_id, last_error, updated_at
          ) VALUES (
            ${thread.id}, 'running', 'codex', ${`session-${thread.id}`},
            ${`provider-${thread.id}`}, 'full-access', ${thread.activeTurnId}, NULL, ${at(0)}
          )`;
        }
      }
      for (const message of input.messages) {
        yield* sql`INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at,
          input_origin, sender_thread_id, delegation_id
        ) VALUES (
          ${message.id}, ${message.threadId}, ${message.startsTurn ?? null}, 'user',
          ${message.text ?? "Do the thing"}, 0, ${at(message.at)}, ${at(message.at)},
          ${message.inputOrigin ?? null}, ${message.sender ?? null}, ${message.delegationId ?? null}
        )`;
        if (message.startsTurn !== undefined) {
          yield* sql`INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES (
            ${message.threadId}, ${message.startsTurn}, ${message.id}, NULL,
            ${message.turnCompletedAt === null ? "running" : "completed"},
            ${at(message.at)}, ${at(message.at)},
            ${message.turnCompletedAt === null ? null : at(message.turnCompletedAt ?? message.at)},
            '[]'
          )`;
        }
      }
    });

  const readTurnTrigger = (threadId: string) =>
    Effect.gen(function* () {
      const getTurnTrigger = (yield* ProjectionSnapshotQuery).getTurnTrigger;
      if (getTurnTrigger === undefined) {
        return yield* Effect.die("getTurnTrigger is not configured");
      }
      return Option.getOrNull(yield* getTurnTrigger(ThreadId.make(threadId)));
    });

  it.effect("reads who the active turn's work answers to, else the latest turn's", () =>
    Effect.gen(function* () {
      yield* seedTurnProvenance({
        threads: [
          {
            id: "thread-turn-trigger",
            activeTurnId: "turn-from-chat",
            latestTurnId: "turn-from-person",
          },
        ],
        messages: [
          {
            id: "message-from-chat",
            threadId: "thread-turn-trigger",
            at: 1,
            startsTurn: "turn-from-chat",
            sender: "thread-asking-chat",
          },
          {
            id: "message-from-person",
            threadId: "thread-turn-trigger",
            at: 2,
            startsTurn: "turn-from-person",
          },
        ],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-turn-trigger"), {
        senderThreadId: ThreadId.make("thread-asking-chat"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asking-chat")],
        workStartedAt: provenanceAt(1),
      });

      // With no active turn the latest one answers, settled or not.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE projection_thread_sessions SET active_turn_id = NULL
        WHERE thread_id = 'thread-turn-trigger'`;
      assert.deepStrictEqual(yield* readTurnTrigger("thread-turn-trigger"), {
        senderThreadId: null,
        delegationId: null,
        senderThreadIds: [],
        workStartedAt: provenanceAt(2),
      });
      assert.isNull(yield* readTurnTrigger("thread-missing"));
    }),
  );

  it.effect("counts a message another chat steered into the person's running turn", () =>
    Effect.gen(function* () {
      yield* seedTurnProvenance({
        threads: [{ id: "thread-busy", activeTurnId: "turn-person", latestTurnId: "turn-person" }],
        messages: [
          { id: "message-person", threadId: "thread-busy", at: 1, startsTurn: "turn-person" },
          // Both joined the running turn instead of starting turns of their own.
          {
            id: "message-orchestrator",
            threadId: "thread-busy",
            at: 2,
            sender: ORCHESTRATOR_THREAD_ID,
          },
          { id: "message-steered", threadId: "thread-busy", at: 3, sender: "thread-other" },
        ],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-busy"), {
        senderThreadId: ThreadId.make("thread-other"),
        delegationId: null,
        senderThreadIds: [ORCHESTRATOR_THREAD_ID, ThreadId.make("thread-other")],
        workStartedAt: provenanceAt(1),
      });
    }),
  );

  it.effect("carries continuations and resumes back to the work they continue", () =>
    Effect.gen(function* () {
      const seed = (activeTurnId: string) =>
        seedTurnProvenance({
          threads: [{ id: "thread-loop", activeTurnId, latestTurnId: activeTurnId }],
          messages: [
            { id: "message-person", threadId: "thread-loop", at: 1, startsTurn: "turn-person" },
            {
              id: "message-asked",
              threadId: "thread-loop",
              at: 2,
              startsTurn: "turn-asked",
              sender: "thread-asker",
            },
            {
              id: "message-continue",
              threadId: "thread-loop",
              at: 3,
              startsTurn: "turn-continue",
              inputOrigin: "agent-loop",
            },
            {
              id: "startup-auto-resume-message:thread-loop:turn-continue",
              threadId: "thread-loop",
              at: 4,
              startsTurn: "turn-resume",
              text: RESUME_PROMPT,
              inputOrigin: "agent-loop",
            },
            {
              id: "vm-task:run-1",
              threadId: "thread-loop",
              at: 5,
              startsTurn: "turn-task",
              inputOrigin: "agent-loop",
            },
          ],
        });

      for (const turnId of ["turn-asked", "turn-continue", "turn-resume"]) {
        yield* seed(turnId);
        assert.strictEqual(
          (yield* readTurnTrigger("thread-loop"))?.senderThreadId,
          ThreadId.make("thread-asker"),
          turnId,
        );
      }
      // A scheduled task run is new work the person set up.
      yield* seed("turn-task");
      assert.isNull((yield* readTurnTrigger("thread-loop"))?.senderThreadId);
    }),
  );

  it.effect("lets a side chat stand for its own family's work", () =>
    Effect.gen(function* () {
      const seed = (parentSender: string | undefined) =>
        seedTurnProvenance({
          threads: [
            { id: "thread-parent", activeTurnId: "turn-parent", latestTurnId: "turn-parent" },
            {
              id: "thread-side",
              parent: "thread-parent",
              activeTurnId: "turn-side",
              latestTurnId: "turn-side",
            },
            {
              id: "thread-worker",
              parent: "thread-parent",
              activeTurnId: "turn-worker",
              latestTurnId: "turn-worker",
            },
          ],
          messages: [
            {
              id: "message-parent",
              threadId: "thread-parent",
              at: 1,
              startsTurn: "turn-parent",
              ...(parentSender === undefined ? {} : { sender: parentSender }),
            },
            {
              id: "message-side",
              threadId: "thread-side",
              at: 2,
              startsTurn: "turn-side",
              sender: "thread-parent",
            },
            {
              id: "message-worker",
              threadId: "thread-worker",
              at: 2,
              startsTurn: "turn-worker",
              sender: "thread-parent",
              delegationId: "delegation-worker",
            },
          ],
        });

      // The person's chat opened the side chat: it acts for the person.
      yield* seed(undefined);
      assert.deepStrictEqual(yield* readTurnTrigger("thread-side"), {
        senderThreadId: null,
        delegationId: null,
        senderThreadIds: [],
        workStartedAt: provenanceAt(2),
      });
      // Delegated work stays delegated whoever forked it.
      assert.strictEqual(
        (yield* readTurnTrigger("thread-worker"))?.delegationId,
        VmAgentDelegationId.make("delegation-worker"),
      );

      // Another chat asked the parent: the side chat answers to that chat too.
      yield* seed("thread-asker");
      assert.deepStrictEqual(yield* readTurnTrigger("thread-side"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(2),
      });
    }),
  );

  it.effect("keeps a side chat on the parent's work from when the parent wrote to it", () =>
    Effect.gen(function* () {
      yield* seedTurnProvenance({
        threads: [
          { id: "thread-parent", activeTurnId: "turn-later", latestTurnId: "turn-later" },
          {
            id: "thread-side",
            parent: "thread-parent",
            activeTurnId: "turn-side",
            latestTurnId: "turn-side",
          },
        ],
        messages: [
          {
            id: "message-asked",
            threadId: "thread-parent",
            at: 1,
            startsTurn: "turn-asked",
            sender: "thread-asker",
          },
          {
            id: "message-side",
            threadId: "thread-side",
            at: 2,
            startsTurn: "turn-side",
            sender: "thread-parent",
          },
          // After the parent wrote to the side chat: another chat joins the
          // parent's work, then the person starts new work there.
          { id: "message-late", threadId: "thread-parent", at: 3, sender: "thread-late" },
          { id: "message-person", threadId: "thread-parent", at: 4, startsTurn: "turn-later" },
        ],
      });

      assert.strictEqual((yield* readTurnTrigger("thread-parent"))?.senderThreadId, null);
      assert.deepStrictEqual(yield* readTurnTrigger("thread-side"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(2),
      });
    }),
  );

  it.effect("reads the parent's work as the turn running when it wrote, not one queued then", () =>
    Effect.gen(function* () {
      yield* seedTurnProvenance({
        threads: [
          { id: "thread-parent", activeTurnId: "turn-person", latestTurnId: "turn-person" },
          {
            id: "thread-side",
            parent: "thread-parent",
            activeTurnId: "turn-side",
            latestTurnId: "turn-side",
          },
        ],
        messages: [
          // Another chat's work runs from 1 to 10.
          {
            id: "message-asked",
            threadId: "thread-parent",
            at: 1,
            startsTurn: "turn-asked",
            turnCompletedAt: 10,
            sender: "thread-asker",
          },
          // The person's message, queued at 2, starts its turn only after that.
          {
            id: "message-person",
            threadId: "thread-parent",
            at: 2,
            startsTurn: "turn-person",
            turnCompletedAt: null,
          },
          // Still inside the other chat's work, the parent writes to its side chat.
          {
            id: "message-side",
            threadId: "thread-side",
            at: 3,
            startsTurn: "turn-side",
            sender: "thread-parent",
          },
        ],
      });

      assert.strictEqual((yield* readTurnTrigger("thread-parent"))?.senderThreadId, null);
      assert.deepStrictEqual(yield* readTurnTrigger("thread-side"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(3),
      });
    }),
  );

  it.effect("reads the person's approval answer as the work that asked for it", () =>
    Effect.gen(function* () {
      yield* seedTurnProvenance({
        threads: [
          { id: "thread-approval", activeTurnId: "turn-answer", latestTurnId: "turn-answer" },
        ],
        messages: [
          { id: "message-person", threadId: "thread-approval", at: 1, startsTurn: "turn-person" },
          {
            id: "message-consult",
            threadId: "thread-approval",
            at: 2,
            startsTurn: "turn-consult",
            sender: "thread-asker",
          },
          {
            id: `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}action-approval:request-1`,
            threadId: "thread-approval",
            at: 3,
            startsTurn: "turn-answer",
            text: "The user approved the action. Proceed with exactly that action now.",
          },
        ],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-approval"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(2),
      });
    }),
  );

  it.effect("reads an approval answer as the work that asked, even after other work began", () =>
    Effect.gen(function* () {
      const requestId = "action-approval:request-1";
      yield* seedTurnProvenance({
        threads: [
          { id: "thread-approval", activeTurnId: "turn-answer", latestTurnId: "turn-answer" },
        ],
        messages: [
          // Another chat's request, whose turn raised the card at 2 and stopped at 3.
          {
            id: "message-consult",
            threadId: "thread-approval",
            at: 1,
            startsTurn: "turn-consult",
            turnCompletedAt: 3,
            sender: "thread-asker",
          },
          // The person (or a scheduled task) started other work before answering.
          { id: "message-person", threadId: "thread-approval", at: 4, startsTurn: "turn-person" },
          {
            id: `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${requestId}`,
            threadId: "thread-approval",
            at: 5,
            startsTurn: "turn-answer",
          },
        ],
        requests: [{ threadId: "thread-approval", requestId, at: 2 }],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-approval"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(1),
      });
    }),
  );

  it.effect("reads long work that never shows its beginning from as far back as it looked", () =>
    Effect.gen(function* () {
      const continuations = Array.from({ length: 70 }, (_, index) => ({
        id: `message-continue-${index}`,
        threadId: "thread-long-closed",
        at: 2 + index,
        startsTurn: `turn-continue-${index}`,
        inputOrigin: "agent-loop",
      }));
      yield* seedTurnProvenance({
        threads: [
          {
            id: "thread-long-closed",
            activeTurnId: "turn-continue-69",
            latestTurnId: "turn-continue-69",
          },
        ],
        messages: [
          {
            id: "message-first",
            threadId: "thread-long-closed",
            at: 0,
            startsTurn: "turn-first",
            inputOrigin: "agent-loop",
          },
          // Another chat steered into the work: it never began a turn of its own.
          {
            id: "message-steered",
            threadId: "thread-long-closed",
            at: 1,
            sender: "thread-asker",
          },
          ...continuations,
        ],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-long-closed"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(0),
      });
    }),
  );

  it.effect("finds where long work began past the turn look-back", () =>
    Effect.gen(function* () {
      const continuations = Array.from({ length: 70 }, (_, index) => ({
        id: `message-continue-${index}`,
        threadId: "thread-long",
        at: 4 + index,
        startsTurn: `turn-continue-${index}`,
        inputOrigin: "agent-loop",
      }));
      yield* seedTurnProvenance({
        threads: [
          { id: "thread-long", activeTurnId: "turn-continue-69", latestTurnId: "turn-continue-69" },
        ],
        messages: [
          { id: "message-person", threadId: "thread-long", at: 1, startsTurn: "turn-person" },
          {
            id: "message-asked",
            threadId: "thread-long",
            at: 2,
            startsTurn: "turn-asked",
            sender: "thread-asker",
          },
          // Not an Agent-loop prompt, but it still carries on the work before it.
          {
            id: `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}action-approval:request-1`,
            threadId: "thread-long",
            at: 3,
            startsTurn: "turn-answer",
          },
          // The person steered into a running turn: it joined the work, never began it.
          { id: "message-steered", threadId: "thread-long", at: 6, text: "keep going" },
          ...continuations,
        ],
      });
      assert.deepStrictEqual(yield* readTurnTrigger("thread-long"), {
        senderThreadId: ThreadId.make("thread-asker"),
        delegationId: null,
        senderThreadIds: [ThreadId.make("thread-asker")],
        workStartedAt: provenanceAt(2),
      });
    }),
  );

  it.effect("states each held message's queue status from its work obligation", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-held-queue-state");
      const stillQueued = asMessageId("held-user-message:still-queued");
      const delivered = asMessageId("held-user-message:already-delivered");
      const cancelled = asMessageId("held-user-message:cancelled");
      const pruned = asMessageId("held-user-message:obligation-pruned");
      const prunedDelivered = asMessageId("held-user-message:pruned-delivered");
      const prunedPromoted = asMessageId("held-user-message:pruned-promoted");
      const prunedRemoved = asMessageId("held-user-message:pruned-removed");
      const startedTurn = asMessageId("held-user-message:started-the-turn");
      const ordinary = asMessageId("message-ordinary");

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM thread_work_obligations`;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json,
          scripts_json, created_at, updated_at, deleted_at
        ) VALUES (
          'project-held-queue-state', 'Held Queue State', '/tmp/held-queue-state', NULL, '[]',
          '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
          pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
        ) VALUES (
          ${threadId}, 'project-held-queue-state', 'Held Queue State',
          '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
          NULL, NULL, NULL, NULL, 0, 0, 0,
          '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
        )
      `;
      for (const [index, messageId] of [
        stillQueued,
        delivered,
        cancelled,
        pruned,
        prunedDelivered,
        prunedPromoted,
        prunedRemoved,
        startedTurn,
        ordinary,
      ].entries()) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, NULL, 'user', ${`text ${index}`}, 0,
            ${`2026-08-02T00:00:0${index}.000Z`}, ${`2026-08-02T00:00:0${index}.000Z`}
          )
        `;
      }
      // Only the first still owes a delivery. The receipt activities for the
      // next two are long past the snapshot's activity window — the case that
      // used to resurrect them in the queue panel forever, and hide the
      // delivered one from the timeline. The fourth has no obligation left at
      // all, as happens once terminal rows pass their retention.
      // The last one started the running turn and stays executing until that
      // turn ends, long after its receipts left the window; the engine refuses
      // to cancel it.
      for (const [messageId, state, blockedReason] of [
        [stillQueued, "pending", null],
        [delivered, "completed", null],
        [cancelled, "cancelled", null],
        [startedTurn, "executing", null],
      ] as const) {
        yield* sql`
          INSERT INTO thread_work_obligations (
            obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
            attempt, next_attempt_at, claimed_at, lease_expires_at, blocked_reason,
            created_at, updated_at
          ) VALUES (
            ${`obligation-${messageId}`}, ${threadId}, ${`turn-start:${messageId}`},
            'active-turn-recovery', ${state}, 'codex', 0, NULL,
            ${state === "executing" ? "2026-08-02T00:00:00.000Z" : null},
            ${state === "executing" ? "2026-08-02T00:15:00.000Z" : null}, ${blockedReason},
            '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z'
          )
        `;
      }

      // The last three lost their obligations to retention too, but their
      // receipts are still on record — which the client cannot see once a
      // "load older" page brings the messages without those activities.
      for (const [index, kind, payload] of [
        [1, "message.delivered", { messageId: prunedDelivered }],
        [2, "provider.queue.promoted", { messageIds: [prunedPromoted] }],
        [3, "queue.message-removed", { messageId: prunedRemoved }],
      ] as const) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${`activity-held-receipt-${index}`}, ${threadId}, NULL, 'info', ${kind}, ${kind},
            ${encodeUnknownJson(payload)}, ${index}, ${`2026-08-02T00:01:0${index}.000Z`}
          )
        `;
      }

      const assertQueueStates = (messages: ReadonlyArray<OrchestrationMessage>) => {
        const byId = new Map(messages.map((message) => [message.id, message]));
        assert.equal(byId.get(stillQueued)?.queueState, "queued");
        assert.equal(byId.get(delivered)?.queueState, "delivered");
        // Cancelled and delivered are both "done queueing" but belong in
        // different places, so they cannot collapse into one flag.
        assert.equal(byId.get(cancelled)?.queueState, "removed");
        assert.equal(byId.get(prunedDelivered)?.queueState, "delivered");
        assert.equal(byId.get(prunedPromoted)?.queueState, "delivered");
        assert.equal(byId.get(prunedRemoved)?.queueState, "removed");
        // Clients see exactly what the engine will let them act on.
        assert.equal(byId.get(startedTurn)?.queueState, "delivered");
        // Nothing known, so nothing claimed: the client keeps its receipt-based
        // fallback rather than being told a guess.
        assert.equal(byId.get(pruned)?.queueState, undefined);
        assert.equal(byId.get(ordinary)?.queueState, undefined);
      };

      const snapshot = yield* snapshotQuery.getThreadDetailSnapshot(threadId);
      assert.isTrue(Option.isSome(snapshot));
      if (Option.isNone(snapshot)) return;
      assertQueueStates(snapshot.value.thread.messages);

      // The reactor's own read keeps the executing row queued: its release
      // loop is what drives it.
      const reactorView = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
      assert.equal(
        reactorView.messages.find((message) => message.id === startedTurn)?.queueState,
        "queued",
      );

      // Executing only to wait behind the running turn: still cancellable, so
      // still queued for clients too.
      yield* sql`
        UPDATE thread_work_obligations
        SET blocked_reason = ${ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON}
        WHERE obligation_id = ${`obligation-${startedTurn}`}
      `;
      const waiting = Option.getOrThrow(yield* snapshotQuery.getThreadDetailSnapshot(threadId));
      assert.equal(
        waiting.thread.messages.find((message) => message.id === startedTurn)?.queueState,
        "queued",
      );
      yield* sql`
        UPDATE thread_work_obligations SET blocked_reason = NULL
        WHERE obligation_id = ${`obligation-${startedTurn}`}
      `;

      const getThreadHistoryPage = snapshotQuery.getThreadHistoryPage;
      if (getThreadHistoryPage === undefined) {
        return yield* Effect.die("Thread history paging is unavailable");
      }
      // Messages only, no activities: the page shape that resurrected them.
      const page = yield* getThreadHistoryPage(threadId, {
        beforeMessageCreatedAt: "2026-08-03T00:00:00.000Z",
        beforeMessageId: asMessageId("message-zzz"),
      });
      assert.isTrue(Option.isSome(page));
      if (Option.isNone(page)) return;
      assert.equal(page.value.activities.length, 0);
      assertQueueStates(page.value.messages);
    }),
  );

  it.effect("states a withdrawn scheduled prompt after its removal left the activity window", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-withdrawn-prompt");
      const withdrawn = asMessageId("vm-task:withdrawn");
      const waiting = asMessageId("vm-task:waiting");
      const ordinary = asMessageId("message-ordinary");
      const held = asMessageId("held-user-message:delivered");

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM thread_work_obligations`;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json,
          scripts_json, created_at, updated_at, deleted_at
        ) VALUES (
          'project-withdrawn-prompt', 'Withdrawn', '/tmp/withdrawn-prompt', NULL, '[]',
          '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
        )
      `;
      for (const id of [threadId, "thread-other"]) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
            pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
          ) VALUES (
            ${id}, 'project-withdrawn-prompt', 'Withdrawn',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, NULL, 0, 0, 0,
            '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
          )
        `;
      }
      for (const [index, messageId] of [withdrawn, waiting, ordinary, held].entries()) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, NULL, 'user', ${`text ${index}`}, 0,
            ${`2026-08-02T00:00:0${index}.000Z`}, ${`2026-08-02T00:00:0${index}.000Z`}
          )
        `;
      }
      const insertActivity = (
        id: string,
        thread: string,
        kind: string,
        payload: unknown,
        at: string,
      ) =>
        sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${id}, ${thread}, NULL, 'info', ${kind}, ${kind}, ${encodeUnknownJson(payload)}, NULL, ${at}
          )
        `;
      yield* insertActivity(
        "removal",
        threadId,
        "queue.message-removed",
        { messageId: withdrawn },
        "2026-08-02T00:01:00.000Z",
      );
      // Only a held message is read from its delivery receipt.
      for (const messageId of [waiting, ordinary, held]) {
        yield* insertActivity(
          `delivered-${messageId}`,
          threadId,
          "message.delivered",
          { messageId },
          "2026-08-02T00:01:00.000Z",
        );
      }
      // Another chat's removal says nothing about this one.
      yield* insertActivity(
        "removal-elsewhere",
        "thread-other",
        "queue.message-removed",
        { messageId: waiting },
        "2026-08-02T00:01:00.000Z",
      );
      for (let index = 0; index < 210; index += 1) {
        yield* insertActivity(
          `later-${index}`,
          threadId,
          "tool.completed",
          { toolCallId: `call-${index}` },
          `2026-08-02T00:02:00.${String(index).padStart(3, "0")}Z`,
        );
      }

      const queueStates = (messages: ReadonlyArray<OrchestrationMessage>) =>
        messages.map(({ id, queueState }) => ({ id, queueState }));
      const expected: ReturnType<typeof queueStates> = [
        { id: withdrawn, queueState: "removed" },
        { id: waiting, queueState: undefined },
        { id: ordinary, queueState: undefined },
        { id: held, queueState: "delivered" },
      ];

      const snapshot = Option.getOrThrow(yield* snapshotQuery.getThreadDetailSnapshot(threadId));
      assert.isFalse(
        snapshot.thread.activities.some((activity) => activity.kind === "queue.message-removed"),
      );
      assert.deepEqual(queueStates(snapshot.thread.messages), expected);

      const getThreadHistoryPage = snapshotQuery.getThreadHistoryPage;
      if (getThreadHistoryPage === undefined) {
        return yield* Effect.die("Thread history paging is unavailable");
      }
      const page = Option.getOrThrow(
        yield* getThreadHistoryPage(threadId, {
          beforeMessageCreatedAt: "2026-08-03T00:00:00.000Z",
          beforeMessageId: asMessageId("message-zzz"),
        }),
      );
      assert.equal(page.activities.length, 0);
      assert.deepEqual(queueStates(page.messages), expected);

      // The release logic never sees scheduled prompts as queued messages.
      const reactorView = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
      assert.deepEqual(
        reactorView.messages.map(({ queueState }) => queueState),
        [undefined, undefined, undefined, undefined],
      );
    }),
  );

  it.effect("a bounded detail read still returns every held message that is queued", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-bounded-held");
      const oldQueued = asMessageId("held-user-message:old-queued");
      const oldDelivered = asMessageId("held-user-message:old-delivered");

      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM thread_work_obligations`;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json,
          scripts_json, created_at, updated_at, deleted_at
        ) VALUES (
          'project-bounded-held', 'Bounded', '/tmp/bounded-held', NULL, '[]',
          '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
          pending_user_input_count, has_actionable_proposed_plan, created_at, updated_at, deleted_at
        ) VALUES (
          ${threadId}, 'project-bounded-held', 'Bounded',
          '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
          NULL, NULL, NULL, NULL, 0, 0, 0,
          '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z', NULL
        )
      `;
      const ids = [oldQueued, oldDelivered, ...[1, 2, 3].map((n) => asMessageId(`message-${n}`))];
      for (const [index, messageId] of ids.entries()) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, NULL, 'user', ${`text ${index}`}, 0,
            ${`2026-08-02T00:00:0${index}.000Z`}, ${`2026-08-02T00:00:0${index}.000Z`}
          )
        `;
      }
      for (const [messageId, state] of [
        [oldQueued, "pending"],
        [oldDelivered, "completed"],
      ] as const) {
        yield* sql`
          INSERT INTO thread_work_obligations (
            obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
            attempt, next_attempt_at, claimed_at, lease_expires_at, blocked_reason,
            created_at, updated_at
          ) VALUES (
            ${`obligation-${messageId}`}, ${threadId}, ${`turn-start:${messageId}`},
            'active-turn-recovery', ${state}, 'codex', 0, NULL, NULL, NULL, NULL,
            '2026-08-02T00:00:00.000Z', '2026-08-02T00:00:00.000Z'
          )
        `;
      }

      const windowOnly = yield* snapshotQuery.getThreadDetailById(threadId, { messageLimit: 2 });
      assert.deepEqual(
        Option.getOrThrow(windowOnly).messages.map((message) => message.id),
        [asMessageId("message-2"), asMessageId("message-3")],
      );

      const withQueued = yield* snapshotQuery.getThreadDetailById(threadId, {
        messageLimit: 2,
        includeQueuedHeldMessages: true,
      });
      const messages = Option.getOrThrow(withQueued).messages;
      // The old queued message rides along in send order; the delivered one,
      // equally old, does not.
      assert.deepEqual(
        messages.map((message) => message.id),
        [oldQueued, asMessageId("message-2"), asMessageId("message-3")],
      );
      assert.equal(messages[0]?.queueState, "queued");

      // What was said on a call never takes the place of what the chat wrote.
      yield* sql`
        UPDATE projection_thread_messages SET voice_transcript = 1
        WHERE message_id = ${asMessageId("message-3")}
      `;
      const written = yield* snapshotQuery.getThreadDetailById(threadId, {
        messageLimit: 2,
        excludeVoiceTranscripts: true,
      });
      assert.deepEqual(
        Option.getOrThrow(written).messages.map((message) => message.id),
        [asMessageId("message-1"), asMessageId("message-2")],
      );
    }),
  );

  it.effect("preserves source-turn identity and ignores only synthetic resume intent", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-turn-start-user-intent");
      const sourceTurnId = TurnId.make("turn-start-user-intent");
      const sourceMessageId = MessageId.make("message-turn-start-user-intent");
      const startupMessageId = MessageId.make(
        `startup-auto-resume-message:${threadId}:turn-interrupted`,
      );

      yield* sql`DELETE FROM orchestration_events`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES (
          ${threadId}, ${sourceTurnId}, ${sourceMessageId}, NULL, 'incomplete',
          '2026-08-25T23:32:41.000Z', '2026-08-25T23:32:41.000Z',
          '2026-08-25T23:32:50.000Z', '[]'
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES
          (${sourceMessageId}, ${threadId}, NULL, 'user', 'Meet the deadline', NULL,
           0, '2026-08-25T23:32:41.000Z', '2026-08-25T23:32:41.000Z'),
          (${startupMessageId}, ${threadId}, NULL, 'user', 'Resume', NULL,
           0, '2026-08-25T23:33:07.000Z', '2026-08-25T23:33:07.000Z')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          (
            'event-turn-start-user-intent', 'thread', ${threadId}, 1,
            'thread.turn-start-requested', '2026-08-25T23:32:41.000Z',
            NULL, NULL, NULL, 'user',
            ${encodeUnknownJson({
              threadId,
              messageId: sourceMessageId,
              runtimeMode: "full-access",
              createdAt: "2026-08-25T23:32:41.000Z",
            })},
            '{}'
          ),
          (
            'event-turn-start-startup-resume', 'thread', ${threadId}, 2,
            'thread.turn-start-requested', '2026-08-25T23:33:07.000Z',
            NULL, NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId,
              messageId: startupMessageId,
              runtimeMode: "full-access",
              createdAt: "2026-08-25T23:33:07.000Z",
            })},
            '{}'
          )
      `;

      const getThreadTurnStartContext = snapshotQuery.getThreadTurnStartContext;
      if (getThreadTurnStartContext === undefined) {
        return yield* Effect.die("getThreadTurnStartContext is not configured");
      }
      const getThreadProviderTurnById = snapshotQuery.getThreadProviderTurnById;
      const getThreadProviderTurnForMessage = snapshotQuery.getThreadProviderTurnForMessage;
      if (
        getThreadProviderTurnById === undefined ||
        getThreadProviderTurnForMessage === undefined
      ) {
        return yield* Effect.die("provider turn identity queries are not configured");
      }
      assert.deepStrictEqual(
        Option.getOrNull(yield* getThreadProviderTurnById(threadId, sourceTurnId)),
        {
          turnId: sourceTurnId,
          state: "incomplete",
          sourceMessageId,
        },
      );
      assert.deepStrictEqual(
        Option.getOrNull(yield* getThreadProviderTurnForMessage(threadId, sourceMessageId)),
        {
          turnId: sourceTurnId,
          state: "incomplete",
          sourceMessageId,
        },
      );
      const beforeRealUser = yield* getThreadTurnStartContext(threadId, sourceMessageId);
      assert.isTrue(Option.isSome(beforeRealUser));
      if (Option.isSome(beforeRealUser)) {
        assert.isFalse(beforeRealUser.value.hasLaterRealUserTurn);
      }

      // Being told its texting was turned on or off gives the agent nothing new to do.
      for (const [index, change] of ["texting-enabled", "texting-disabled"].entries()) {
        const nudgeId = `${change}:agent-1:flip-1`;
        const createdAt = "2026-08-25T23:33:30.000Z";
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, input_origin,
            is_streaming, created_at, updated_at
          ) VALUES (
            ${nudgeId}, ${threadId}, NULL, 'user', 'The user changed texting for you.',
            'agent-loop', 0, ${createdAt}, ${createdAt}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`event-turn-start-${change}`}, 'thread', ${threadId}, ${101 + index},
            'thread.turn-start-requested', ${createdAt},
            NULL, NULL, NULL, 'system',
            ${encodeUnknownJson({
              threadId,
              messageId: nudgeId,
              runtimeMode: "full-access",
              createdAt,
            })},
            '{}'
          )
        `;
      }
      const afterNudges = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId),
      );
      assert.isFalse(afterNudges.hasLaterRealUserTurn);

      const laterUserMessageId = MessageId.make("vm-task:later-scheduled-user-intent");
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES (
          ${laterUserMessageId}, ${threadId}, NULL, 'user', 'Run the scheduled task', 'agent-loop',
          0, '2026-08-25T23:34:00.000Z', '2026-08-25T23:34:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'event-turn-start-later-user-intent', 'thread', ${threadId}, 3,
          'thread.turn-start-requested', '2026-08-25T23:34:00.000Z',
          NULL, NULL, NULL, 'user',
          ${encodeUnknownJson({
            threadId,
            messageId: laterUserMessageId,
            runtimeMode: "full-access",
            createdAt: "2026-08-25T23:34:00.000Z",
          })},
          '{}'
        )
      `;
      const afterRealUser = yield* getThreadTurnStartContext(threadId, sourceMessageId);
      assert.isTrue(Option.isSome(afterRealUser));
      if (Option.isSome(afterRealUser)) {
        assert.isTrue(afterRealUser.value.hasLaterRealUserTurn);
      }

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'removed-later-user-intent', ${threadId}, NULL, 'info',
          'queue.message-removed', 'Queued message removed',
          ${encodeUnknownJson({ messageId: laterUserMessageId })},
          '2026-08-25T23:34:01.000Z'
        )
      `;
      const afterRemoval = yield* getThreadTurnStartContext(threadId, sourceMessageId);
      assert.isTrue(Option.isSome(afterRemoval));
      if (Option.isSome(afterRemoval)) {
        assert.isFalse(afterRemoval.value.hasLaterRealUserTurn);
      }

      // A later message the provider absorbed into the source turn is not
      // newer intent. Its receipt is read from the activity projection, not
      // the raw event stream, so it must be found there.
      yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = ${threadId}`;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'activity-delivered-later-user-intent', ${threadId}, ${sourceTurnId}, 'info',
          'message.delivered', 'Message delivered to the provider',
          ${encodeUnknownJson({ messageId: laterUserMessageId })},
          '2026-08-25T23:34:01.000Z'
        )
      `;
      const absorbedIntoSourceTurn = yield* getThreadTurnStartContext(threadId, sourceMessageId);
      assert.isTrue(Option.isSome(absorbedIntoSourceTurn));
      if (Option.isSome(absorbedIntoSourceTurn)) {
        assert.isFalse(absorbedIntoSourceTurn.value.hasLaterRealUserTurn);
      }

      // Recovery can start another native turn from the same source message.
      // The older turn's delivery receipts must not decide the new turn's
      // supersession: a follow-up may have joined only the recovered turn.
      const recoveredTurnId = TurnId.make("turn-recovered-from-same-message");
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES (
          ${threadId}, ${recoveredTurnId}, ${sourceMessageId}, NULL, 'incomplete',
          '2026-08-25T23:35:00.000Z', '2026-08-25T23:35:00.000Z',
          '2026-08-25T23:36:00.000Z', '[]'
        )
      `;
      const deliveredOnlyToOldTurn = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId),
      );
      assert.equal(deliveredOnlyToOldTurn.providerTurnId, recoveredTurnId);
      assert.isTrue(deliveredOnlyToOldTurn.hasLaterRealUserTurn);

      // Reusing the same message id alone is insufficient. A matching recovery
      // receipt on the second turn proves the first attempt's steer was handled.
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'confirmed-recovery', ${threadId}, ${recoveredTurnId}, 'info',
          'message.delivered', 'Recovery delivered',
          ${encodeUnknownJson({ messageId: `active-turn-recovery-delivery:${threadId}:${sourceMessageId}` })},
          '2026-08-25T23:35:00.000Z'
        )
      `;
      assert.isFalse(
        Option.getOrThrow(yield* getThreadTurnStartContext(threadId, sourceMessageId))
          .hasLaterRealUserTurn,
      );
      yield* sql`DELETE FROM projection_thread_activities WHERE activity_id = 'confirmed-recovery'`;

      yield* sql`
        UPDATE projection_thread_activities SET turn_id = ${recoveredTurnId}
        WHERE activity_id = 'activity-delivered-later-user-intent'
      `;
      const deliveredToRecoveredTurn = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId),
      );
      assert.equal(deliveredToRecoveredTurn.providerTurnId, recoveredTurnId);
      assert.isFalse(deliveredToRecoveredTurn.hasLaterRealUserTurn);

      yield* sql`
        DELETE FROM projection_thread_activities
        WHERE activity_id = 'activity-delivered-later-user-intent'
      `;
      const unhandledFollowup = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId),
      );
      assert.isTrue(unhandledFollowup.hasLaterRealUserTurn);

      // Equal timestamps still select the later durable attempt consistently.
      yield* sql`
        UPDATE projection_turns
        SET requested_at = '2026-08-25T23:32:41.000Z',
          started_at = '2026-08-25T23:32:41.000Z'
        WHERE thread_id = ${threadId} AND turn_id = ${recoveredTurnId}
      `;
      const tiedAttempts = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId),
      );
      assert.equal(tiedAttempts.providerTurnId, recoveredTurnId);
      assert.deepStrictEqual(
        Option.getOrThrow(yield* getThreadProviderTurnForMessage(threadId, sourceMessageId)),
        {
          turnId: recoveredTurnId,
          state: "incomplete",
          sourceMessageId,
        },
      );
    }),
  );

  it.effect("resolves inherited causal source and lineage steers for reactive turns", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const getThreadTurnStartContext = snapshotQuery.getThreadTurnStartContext;
      const getThreadProviderTurnById = snapshotQuery.getThreadProviderTurnById;
      if (getThreadTurnStartContext === undefined || getThreadProviderTurnById === undefined) {
        return yield* Effect.die("turn context queries are not configured");
      }

      const projectId = ProjectId.make("project-reactive-lineage");
      const threadId = ThreadId.make("thread-reactive-lineage");
      const sourceMessageId = MessageId.make("user-reactive-lineage-source");
      const steerMessageId = MessageId.make("user-reactive-lineage-steer");
      const newerMessageId = MessageId.make("user-reactive-lineage-newer");
      const boundTurnId = TurnId.make("turn-reactive-lineage-bound");
      const reactiveTurnId = TurnId.make("turn-reactive-lineage-wakeup");
      const orphanThreadId = ThreadId.make("thread-reactive-lineage-orphan");
      const orphanTurnId = TurnId.make("turn-reactive-lineage-orphan");

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, 'Reactive Lineage', '/tmp/reactive-lineage', NULL, '[]',
          '2026-08-25T23:00:00.000Z', '2026-08-25T23:00:00.000Z', NULL
        )
      `;
      for (const id of [threadId, orphanThreadId]) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, branch, worktree_path, latest_turn_id,
            created_at, updated_at, deleted_at
          ) VALUES (
            ${id}, ${projectId}, 'Reactive Lineage',
            '{"instanceId":"codex","model":"gpt-5.6-sol"}', 'full-access', 'agent',
            NULL, NULL, ${id === threadId ? reactiveTurnId : orphanTurnId},
            '2026-08-25T23:00:00.000Z', '2026-08-25T23:00:00.000Z', NULL
          )
        `;
      }
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES
          (${sourceMessageId}, ${threadId}, NULL, 'user', 'Run task', 'user', 0,
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z'),
          (${steerMessageId}, ${threadId}, NULL, 'user', 'Steer into reactive turn', 'user', 0,
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z'),
          (${newerMessageId}, ${threadId}, NULL, 'user', 'Newer user request', 'user', 0,
           '2026-08-25T23:03:00.000Z', '2026-08-25T23:03:00.000Z')
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (${threadId}, ${boundTurnId}, ${sourceMessageId}, NULL, 'completed',
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:30.000Z', '[]'),
          (${threadId}, ${reactiveTurnId}, NULL, NULL, 'completed',
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:30.000Z', '[]'),
          (${orphanThreadId}, ${orphanTurnId}, NULL, NULL, 'completed',
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:30.000Z', '[]')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          ('evt-reactive-lineage-source', 'thread', ${threadId}, 1, 'thread.turn-start-requested',
           '2026-08-25T23:01:00.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({
             threadId,
             messageId: sourceMessageId,
             runtimeMode: "full-access",
             interactionMode: "agent",
             createdAt: "2026-08-25T23:01:00.000Z",
           })}, '{}'),
          ('evt-reactive-lineage-steer', 'thread', ${threadId}, 2, 'thread.turn-start-requested',
           '2026-08-25T23:02:00.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({
             threadId,
             messageId: steerMessageId,
             runtimeMode: "full-access",
             interactionMode: "agent",
             createdAt: "2026-08-25T23:02:00.000Z",
           })}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'act-reactive-lineage-steer', ${threadId}, ${reactiveTurnId}, 'info',
          'message.delivered', 'Delivered into reactive turn',
          ${encodeUnknownJson({ messageId: steerMessageId })}, '2026-08-25T23:02:10.000Z'
        )
      `;

      assert.deepStrictEqual(
        Option.getOrNull(yield* getThreadProviderTurnById(threadId, reactiveTurnId)),
        {
          turnId: reactiveTurnId,
          state: "completed",
          sourceMessageId: null,
          inheritedSourceMessageId: sourceMessageId,
        },
      );
      assert.deepStrictEqual(
        Option.getOrNull(yield* getThreadProviderTurnById(orphanThreadId, orphanTurnId)),
        {
          turnId: orphanTurnId,
          state: "completed",
          sourceMessageId: null,
        },
      );

      const withReactiveSteer = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId, reactiveTurnId),
      );
      assert.isFalse(withReactiveSteer.hasLaterRealUserTurn);

      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES (
          'evt-reactive-lineage-newer', 'thread', ${threadId}, 3, 'thread.turn-start-requested',
          '2026-08-25T23:03:00.000Z', NULL, NULL, NULL, 'user',
          ${encodeUnknownJson({
            threadId,
            messageId: newerMessageId,
            runtimeMode: "full-access",
            interactionMode: "agent",
            createdAt: "2026-08-25T23:03:00.000Z",
          })}, '{}'
        )
      `;
      const withUnabsorbedNewer = Option.getOrThrow(
        yield* getThreadTurnStartContext(threadId, sourceMessageId, reactiveTurnId),
      );
      assert.isTrue(withUnabsorbedNewer.hasLaterRealUserTurn);

      // Multi-hop reactive lineage (Turn 1 -> reactive Turn 2 -> reactive Turn 3)
      // absorbs steers on all three turns; an intervening bound turn breaks lineage,
      // and a clock-skewed earlier retry on Turn 1a does not leak into Turn 2.
      const multiThreadId = ThreadId.make("thread-reactive-multi-hop");
      const brokenThreadId = ThreadId.make("thread-reactive-broken-lineage");
      const skewedThreadId = ThreadId.make("thread-reactive-skewed-retry");
      for (const candidateThreadId of [multiThreadId, brokenThreadId, skewedThreadId]) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode,
            interaction_mode, branch, worktree_path, latest_turn_id,
            created_at, updated_at, deleted_at
          ) VALUES (
            ${candidateThreadId}, 'project-reactive-lineage', 'Lineage Check',
            '{"instanceId":"codex","model":"gpt-5.6-sol"}', 'full-access',
            'agent', NULL, NULL, NULL,
            '2026-08-25T23:00:00.000Z', '2026-08-25T23:00:00.000Z', NULL
          )
        `;
      }

      const multiSrc = MessageId.make("msg-multi-src");
      const multiTurn1 = TurnId.make("turn-multi-1");
      const multiTurn2 = TurnId.make("turn-multi-2");
      const multiTurn3 = TurnId.make("turn-multi-3");
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES
          (${multiSrc}, ${multiThreadId}, NULL, 'user', 'Run task', 'user', 0,
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z'),
          ('msg-mh-s1', ${multiThreadId}, NULL, 'user', 'Steer 1', 'user', 0,
           '2026-08-25T23:01:05.000Z', '2026-08-25T23:01:05.000Z'),
          ('msg-mh-s2', ${multiThreadId}, NULL, 'user', 'Steer 2', 'user', 0,
           '2026-08-25T23:02:05.000Z', '2026-08-25T23:02:05.000Z'),
          ('msg-mh-s3', ${multiThreadId}, NULL, 'user', 'Steer 3', 'user', 0,
           '2026-08-25T23:03:05.000Z', '2026-08-25T23:03:05.000Z')
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (${multiThreadId}, ${multiTurn1}, ${multiSrc}, NULL, 'completed',
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:10.000Z', '[]'),
          (${multiThreadId}, ${multiTurn2}, NULL, NULL, 'completed',
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:10.000Z', '[]'),
          (${multiThreadId}, ${multiTurn3}, NULL, NULL, 'completed',
           '2026-08-25T23:03:00.000Z', '2026-08-25T23:03:00.000Z', '2026-08-25T23:03:10.000Z', '[]')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          ('evt-mh-src', 'thread', ${multiThreadId}, 1, 'thread.turn-start-requested',
           '2026-08-25T23:01:00.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: multiThreadId, messageId: multiSrc, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:00.000Z" })}, '{}'),
          ('evt-mh-s1', 'thread', ${multiThreadId}, 2, 'thread.turn-start-requested',
           '2026-08-25T23:01:05.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: multiThreadId, messageId: "msg-mh-s1", runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:05.000Z" })}, '{}'),
          ('evt-mh-s2', 'thread', ${multiThreadId}, 3, 'thread.turn-start-requested',
           '2026-08-25T23:02:05.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: multiThreadId, messageId: "msg-mh-s2", runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:02:05.000Z" })}, '{}'),
          ('evt-mh-s3', 'thread', ${multiThreadId}, 4, 'thread.turn-start-requested',
           '2026-08-25T23:03:05.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: multiThreadId, messageId: "msg-mh-s3", runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:03:05.000Z" })}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES
          ('act-mh-s1', ${multiThreadId}, ${multiTurn1}, 'info', 'message.delivered', 'Delivered',
           ${encodeUnknownJson({ messageId: "msg-mh-s1" })}, '2026-08-25T23:01:06.000Z'),
          ('act-mh-s2', ${multiThreadId}, ${multiTurn2}, 'info', 'message.delivered', 'Delivered',
           ${encodeUnknownJson({ messageId: "msg-mh-s2" })}, '2026-08-25T23:02:06.000Z'),
          ('act-mh-s3', ${multiThreadId}, ${multiTurn3}, 'info', 'message.delivered', 'Delivered',
           ${encodeUnknownJson({ messageId: "msg-mh-s3" })}, '2026-08-25T23:03:06.000Z')
      `;
      assert.isFalse(
        Option.getOrThrow(yield* getThreadTurnStartContext(multiThreadId, multiSrc, multiTurn3))
          .hasLaterRealUserTurn,
      );

      // Broken lineage: Turn 1 -> intervening bound Turn X -> reactive Turn 3.
      // Even a steer delivered onto Turn 1 must NOT be absorbed for Turn 3.
      const brokenSrc = MessageId.make("msg-broken-src");
      const brokenTurn1 = TurnId.make("turn-broken-1");
      const brokenTurnX = TurnId.make("turn-broken-x");
      const brokenTurn3 = TurnId.make("turn-broken-3");
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES
          (${brokenSrc}, ${brokenThreadId}, NULL, 'user', 'Run task', 'user', 0,
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z'),
          ('msg-br-s1', ${brokenThreadId}, NULL, 'user', 'Steer on broken turn 1', 'user', 0,
           '2026-08-25T23:01:05.000Z', '2026-08-25T23:01:05.000Z')
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (${brokenThreadId}, ${brokenTurn1}, ${brokenSrc}, NULL, 'completed',
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:10.000Z', '[]'),
          (${brokenThreadId}, ${brokenTurnX}, 'msg-broken-intervening', NULL, 'completed',
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:10.000Z', '[]'),
          (${brokenThreadId}, ${brokenTurn3}, NULL, NULL, 'completed',
           '2026-08-25T23:03:00.000Z', '2026-08-25T23:03:00.000Z', '2026-08-25T23:03:10.000Z', '[]')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          ('evt-br-src', 'thread', ${brokenThreadId}, 1, 'thread.turn-start-requested',
           '2026-08-25T23:01:00.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: brokenThreadId, messageId: brokenSrc, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:00.000Z" })}, '{}'),
          ('evt-br-s1', 'thread', ${brokenThreadId}, 2, 'thread.turn-start-requested',
           '2026-08-25T23:01:05.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: brokenThreadId, messageId: "msg-br-s1", runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:05.000Z" })}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'act-br-s1', ${brokenThreadId}, ${brokenTurn1}, 'info', 'message.delivered', 'Delivered',
          ${encodeUnknownJson({ messageId: "msg-br-s1" })}, '2026-08-25T23:01:06.000Z'
        )
      `;
      assert.isTrue(
        Option.getOrThrow(yield* getThreadTurnStartContext(brokenThreadId, brokenSrc, brokenTurn3))
          .hasLaterRealUserTurn,
      );

      // Clock-skewed retry: Turn 1a has newer started_at than later row Turn 1b,
      // followed by reactive Turn 2. A steer on superseded Turn 1a must NOT be
      // absorbed into Turn 2's lineage (which anchors on Turn 1b by row_id).
      const skewSrc = MessageId.make("msg-skew-src");
      const skewTurn1a = TurnId.make("turn-skew-1a");
      const skewTurn1b = TurnId.make("turn-skew-1b");
      const skewTurn2 = TurnId.make("turn-skew-2");
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, input_origin,
          is_streaming, created_at, updated_at
        ) VALUES
          (${skewSrc}, ${skewedThreadId}, NULL, 'user', 'Run task', 'user', 0,
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z'),
          ('msg-sk-s1a', ${skewedThreadId}, NULL, 'user', 'Steer on superseded retry', 'user', 0,
           '2026-08-25T23:01:05.000Z', '2026-08-25T23:01:05.000Z')
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at, checkpoint_files_json
        ) VALUES
          (${skewedThreadId}, ${skewTurn1a}, ${skewSrc}, NULL, 'error',
           '2026-08-25T23:05:00.000Z', '2026-08-25T23:05:00.000Z', '2026-08-25T23:05:10.000Z', '[]'),
          (${skewedThreadId}, ${skewTurn1b}, ${skewSrc}, NULL, 'completed',
           '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:00.000Z', '2026-08-25T23:01:10.000Z', '[]'),
          (${skewedThreadId}, ${skewTurn2}, NULL, NULL, 'completed',
           '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:00.000Z', '2026-08-25T23:02:10.000Z', '[]')
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        ) VALUES
          ('evt-sk-src', 'thread', ${skewedThreadId}, 1, 'thread.turn-start-requested',
           '2026-08-25T23:01:00.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: skewedThreadId, messageId: skewSrc, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:00.000Z" })}, '{}'),
          ('evt-sk-s1a', 'thread', ${skewedThreadId}, 2, 'thread.turn-start-requested',
           '2026-08-25T23:01:05.000Z', NULL, NULL, NULL, 'user',
           ${encodeUnknownJson({ threadId: skewedThreadId, messageId: "msg-sk-s1a", runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-08-25T23:01:05.000Z" })}, '{}')
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (
          'act-sk-s1a', ${skewedThreadId}, ${skewTurn1a}, 'info', 'message.delivered', 'Delivered',
          ${encodeUnknownJson({ messageId: "msg-sk-s1a" })}, '2026-08-25T23:01:06.000Z'
        )
      `;
      assert.isTrue(
        Option.getOrThrow(yield* getThreadTurnStartContext(skewedThreadId, skewSrc, skewTurn2))
          .hasLaterRealUserTurn,
      );
    }),
  );

  it.effect(
    "ignores out-of-order messages already consumed by a distinct earlier turn before the source turn started",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;
        const getThreadTurnStartContext = snapshotQuery.getThreadTurnStartContext;
        if (getThreadTurnStartContext === undefined) {
          return yield* Effect.die("getThreadTurnStartContext is not configured");
        }
        const projectId = ProjectId.make("project-out-of-order-turn-context");
        const threadId = ThreadId.make("thread-out-of-order-turn-context");
        const earlierTurnId = TurnId.make("turn-ooo-earlier");
        const promotedTurnId = TurnId.make("turn-ooo-promoted");
        const targetTurnId = TurnId.make("turn-ooo-target");
        const earlierMsg = MessageId.make("msg-ooo-earlier");
        const sourceMsg = MessageId.make("msg-ooo-source");
        const steeredLaterMsg = MessageId.make("msg-ooo-steered-into-earlier");
        const promotedLaterMsg = MessageId.make("msg-ooo-promoted-before-source");
        const pendingAfterMsg = MessageId.make("msg-ooo-pending-after");

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES (
            ${projectId}, 'Out of order', '/tmp/out-of-order', '[]',
            '2026-12-19T14:47:00.000Z', '2026-12-19T14:47:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, branch, worktree_path, latest_turn_id,
            created_at, updated_at, deleted_at, interaction_mode
          ) VALUES (
            ${threadId}, ${projectId}, 'Out of order thread', NULL, NULL, ${targetTurnId},
            '2026-12-19T14:47:00.000Z', '2026-12-19T15:31:00.000Z', NULL, 'agent'
          )
        `;
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, input_origin,
            is_streaming, created_at, updated_at
          ) VALUES
            (${earlierMsg}, ${threadId}, NULL, 'user', 'Earlier nudge', 'user', 0,
             '2026-12-19T14:47:38.000Z', '2026-12-19T14:47:38.000Z'),
            (${sourceMsg}, ${threadId}, NULL, 'user', 'Queued first', 'user', 0,
             '2026-12-19T14:49:16.000Z', '2026-12-19T14:49:16.000Z'),
            (${steeredLaterMsg}, ${threadId}, NULL, 'user', 'Steered into earlier turn', 'user', 0,
             '2026-12-19T14:49:42.000Z', '2026-12-19T14:49:42.000Z'),
            (${promotedLaterMsg}, ${threadId}, NULL, 'user', 'Promoted to front', 'user', 0,
             '2026-12-19T14:50:10.000Z', '2026-12-19T14:50:10.000Z')
        `;
        // Execution order by row_id: earlierTurn (absorbed steeredLaterMsg) ->
        // promotedTurn (ran promotedLaterMsg) -> targetTurn (ran sourceMsg).
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, assistant_message_id, state,
            requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES
            (${threadId}, ${earlierTurnId}, ${earlierMsg}, NULL, 'incomplete',
             '2026-12-19T14:47:38.000Z', '2026-12-19T14:49:17.000Z', '2026-12-19T14:51:00.000Z', '[]'),
            (${threadId}, ${promotedTurnId}, ${promotedLaterMsg}, NULL, 'completed',
             '2026-12-19T14:50:10.000Z', '2026-12-19T14:51:05.000Z', '2026-12-19T14:53:00.000Z', '[]'),
            (${threadId}, ${targetTurnId}, ${sourceMsg}, NULL, 'incomplete',
             '2026-12-19T14:49:16.000Z', '2026-12-19T14:53:59.000Z', '2026-12-19T15:31:15.000Z', '[]')
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES
            ('evt-ooo-1', 'thread', ${threadId}, 1, 'thread.turn-start-requested',
             '2026-12-19T14:47:38.000Z', NULL, NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: earlierMsg, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-12-19T14:47:38.000Z" })}, '{}'),
            ('evt-ooo-2', 'thread', ${threadId}, 2, 'thread.turn-start-requested',
             '2026-12-19T14:49:16.000Z', NULL, NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: sourceMsg, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-12-19T14:49:16.000Z" })}, '{}'),
            ('evt-ooo-3', 'thread', ${threadId}, 3, 'thread.turn-start-requested',
             '2026-12-19T14:49:42.000Z', NULL, NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: steeredLaterMsg, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-12-19T14:49:42.000Z" })}, '{}'),
            ('evt-ooo-4', 'thread', ${threadId}, 4, 'thread.turn-start-requested',
             '2026-12-19T14:50:10.000Z', NULL, NULL, NULL, 'user',
             ${encodeUnknownJson({ threadId, messageId: promotedLaterMsg, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-12-19T14:50:10.000Z" })}, '{}')
        `;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          ) VALUES (
            'act-ooo-steered', ${threadId}, ${earlierTurnId}, 'info',
            'message.delivered', 'Delivered to earlier turn',
            ${encodeUnknownJson({ messageId: steeredLaterMsg })},
            '2026-12-19T14:49:43.000Z'
          )
        `;

        // Neither the steer absorbed into the earlier turn nor the promoted turn
        // that already ran before targetTurn counts as a later superseding turn.
        assert.isFalse(
          Option.getOrThrow(yield* getThreadTurnStartContext(threadId, sourceMsg))
            .hasLaterRealUserTurn,
        );
        assert.isFalse(
          Option.getOrThrow(yield* getThreadTurnStartContext(threadId, sourceMsg, targetTurnId))
            .hasLaterRealUserTurn,
        );

        // A genuine newer undelivered user message still supersedes targetTurn.
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, input_origin,
            is_streaming, created_at, updated_at
          ) VALUES (
            ${pendingAfterMsg}, ${threadId}, NULL, 'user', 'Brand new message', 'user', 0,
            '2026-12-19T15:32:00.000Z', '2026-12-19T15:32:00.000Z'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          ) VALUES (
            'evt-ooo-5', 'thread', ${threadId}, 5, 'thread.turn-start-requested',
            '2026-12-19T15:32:00.000Z', NULL, NULL, NULL, 'user',
            ${encodeUnknownJson({ threadId, messageId: pendingAfterMsg, runtimeMode: "full-access", interactionMode: "agent", createdAt: "2026-12-19T15:32:00.000Z" })}, '{}')
        `;
        assert.isTrue(
          Option.getOrThrow(yield* getThreadTurnStartContext(threadId, sourceMsg, targetTurnId))
            .hasLaterRealUserTurn,
        );
      }),
  );

  it.effect("reads project statistics from counters, turns, artifacts, and turn usage", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-11T04:00:00.000Z";
      yield* sql`INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('stats-project', 'Stats', '/tmp/stats', '[]', ${now}, ${now})`;
      yield* sql`INSERT INTO projection_threads (
        thread_id, project_id, title, worktree_path, created_at, updated_at, deleted_at
      ) VALUES
        ('stats-thread', 'stats-project', 'Measured', '/tmp/stats-worktree', ${now}, ${now}, NULL),
        ('stats-deleted', 'stats-project', 'Deleted', NULL, ${now}, ${now}, ${now})`;
      yield* sql`INSERT INTO projection_thread_messages (
        message_id, thread_id, role, text, is_streaming, created_at, updated_at
      ) VALUES ('stats-message', 'stats-thread', 'user', 'hello', 0, ${now}, ${now})`;
      yield* sql`INSERT INTO projection_turns (
        thread_id, turn_id, state, requested_at, checkpoint_files_json
      ) VALUES
        ('stats-thread', 'stats-turn-1', 'completed', ${now}, '[]'),
        ('stats-thread', NULL, 'pending', ${now}, '[]')`;
      yield* sql`INSERT INTO thread_artifacts (
        artifact_id, thread_id, artifact_key, title, kind, current_revision, created_at, updated_at
      ) VALUES ('stats-artifact', 'stats-thread', 'report', 'Report', 'markdown', 2, ${now}, ${now})`;
      yield* sql`INSERT INTO thread_artifact_revisions (
        artifact_id, revision, entry_path, content_type, byte_length, file_count, icon_source,
        created_at
      ) VALUES
        ('stats-artifact', 1, 'index.md', 'text/markdown', 100, 1, 'generated', ${now}),
        ('stats-artifact', 2, 'index.md', 'text/markdown', 250, 1, 'generated', ${now})`;
      const usage = (id: string, threadId: string, createdAt: string, payload: string) => sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
        ) VALUES (${id}, ${threadId}, 'stats-turn-1', 'info', 'turn.usage', 'Turn usage',
          ${payload}, ${createdAt})
      `;
      yield* usage(
        "stats-usage-1",
        "stats-thread",
        "2026-10-10T09:00:00.000Z",
        '{"provider":"claudeAgent","providerInstanceId":"claude-work","inputTokens":10,"cachedInputTokens":90,"cacheWriteTokens":5,"outputTokens":20,"costUsd":0.5}',
      );
      yield* usage(
        "stats-usage-2",
        "stats-thread",
        "2026-10-10T18:00:00.000Z",
        '{"provider":"claudeAgent","providerInstanceId":"claude-work","inputTokens":1,"cachedInputTokens":0,"cacheWriteTokens":0,"outputTokens":2,"costUsd":0.25}',
      );
      // No instance id: grouped under the driver.
      yield* usage(
        "stats-usage-3",
        "stats-thread",
        "2026-10-11T01:00:00.000Z",
        '{"provider":"codex","inputTokens":300,"cachedInputTokens":0,"cacheWriteTokens":0,"outputTokens":30,"reasoningTokens":7}',
      );
      // Unreadable or provider-less records, and a deleted thread's, are ignored.
      yield* usage("stats-usage-bad", "stats-thread", now, "not json");
      yield* usage("stats-usage-anon", "stats-thread", now, '{"inputTokens":5}');
      yield* usage(
        "stats-usage-deleted",
        "stats-deleted",
        now,
        '{"provider":"codex","inputTokens":9999,"outputTokens":1}',
      );

      const rows = yield* query.getProjectStatisticsRows!();
      assert.include(rows.projectIds, "stats-project");

      const stored = yield* sql<{ readonly bytes: number }>`
        SELECT
          (SELECT SUM(octet_length(payload_json) + octet_length(summary))
            FROM projection_thread_activities WHERE thread_id = 'stats-thread')
          + (SELECT SUM(octet_length(text) + COALESCE(octet_length(attachments_json), 0))
            FROM projection_thread_messages WHERE thread_id = 'stats-thread')
          AS bytes
      `;
      assert.deepStrictEqual(
        rows.threads.filter((thread) => thread.projectId === "stats-project"),
        [
          {
            threadId: "stats-thread",
            projectId: "stats-project",
            title: "Measured",
            archivedAt: null,
            updatedAt: now,
            sideChatParentThreadId: null,
            worktreePath: "/tmp/stats-worktree",
            historyBytes: stored[0]!.bytes,
            messages: 1,
            turns: 1,
            artifactBytes: 350,
          },
        ],
      );
      assert.deepStrictEqual(
        rows.usage
          .filter((row) => row.threadId === "stats-thread")
          .toSorted((left, right) => left.day.localeCompare(right.day)),
        [
          {
            threadId: "stats-thread",
            providerInstanceId: "claude-work",
            provider: "claudeAgent",
            day: "2026-10-10",
            isAutomated: 0,
            turns: 2,
            inputTokens: 11,
            cachedInputTokens: 90,
            cacheWriteTokens: 5,
            outputTokens: 22,
            reasoningTokens: 0,
            costUsd: 0.75,
            adeMeasuredTurns: 0,
            adeSessionPolicies: 0,
            adeAgentContext: 0,
            adeHostTools: 0,
            adeAutomatedPrompts: 0,
            unmeasuredAutomatedChars: 0,
          },
          {
            threadId: "stats-thread",
            providerInstanceId: "codex",
            provider: "codex",
            day: "2026-10-11",
            isAutomated: 0,
            turns: 1,
            inputTokens: 300,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 30,
            reasoningTokens: 7,
            costUsd: 0,
            adeMeasuredTurns: 0,
            adeSessionPolicies: 0,
            adeAgentContext: 0,
            adeHostTools: 0,
            adeAutomatedPrompts: 0,
            unmeasuredAutomatedChars: 0,
          },
        ],
      );
      assert.isFalse(rows.usage.some((row) => row.threadId === "stats-deleted"));
    }),
  );
});

it.effect(
  "ProjectionSnapshotQuery dedupes repository identity resolution by workspace root and skips deleted projects for shell snapshots",
  () => {
    const resolveCalls: string[] = [];
    const layer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provideMerge(
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: (cwd: string) =>
            Effect.sync(() => {
              resolveCalls.push(cwd);
              return {
                canonicalKey: `github.com/acme${cwd}`,
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: `https://github.com/acme${cwd}.git`,
                },
                rootPath: cwd,
              };
            }),
        }),
      ),
      Layer.provideMerge(SqlitePersistenceMemory),
    );

    return Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            'project-1',
            'Shared Project 1',
            '/tmp/shared-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:00.000Z',
            '2026-04-04T00:00:01.000Z',
            NULL
          ),
          (
            'project-2',
            'Shared Project 2',
            '/tmp/shared-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:02.000Z',
            '2026-04-04T00:00:03.000Z',
            NULL
          ),
          (
            'project-3',
            'Deleted Project',
            '/tmp/deleted-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:04.000Z',
            '2026-04-04T00:00:05.000Z',
            '2026-04-04T00:00:06.000Z'
          )
      `;

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepStrictEqual(resolveCalls.toSorted(), ["/tmp/shared-root"]);
      assert.equal(shellSnapshot.projects.length, 2);
      assert.equal(shellSnapshot.projects[0]?.repositoryIdentity?.rootPath, "/tmp/shared-root");
      assert.equal(shellSnapshot.projects[1]?.repositoryIdentity?.rootPath, "/tmp/shared-root");

      // Callers that only need the stored row do not make Git look at the folder.
      resolveCalls.length = 0;
      const projectId = ProjectId.make("project-1");
      const light = Option.getOrThrow(
        yield* snapshotQuery.getProjectShellById(projectId, { repositoryIdentity: false }),
      );
      assert.deepStrictEqual(resolveCalls, []);
      assert.isFalse("repositoryIdentity" in light);
      const full = Option.getOrThrow(yield* snapshotQuery.getProjectShellById(projectId));
      assert.deepStrictEqual(resolveCalls, ["/tmp/shared-root"]);
      const { repositoryIdentity, ...stored } = full;
      assert.equal(repositoryIdentity?.rootPath, "/tmp/shared-root");
      assert.deepStrictEqual(light, stored);

      resolveCalls.length = 0;

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.deepStrictEqual(resolveCalls.toSorted(), ["/tmp/deleted-root", "/tmp/shared-root"]);
      assert.equal(fullSnapshot.projects.length, 3);
      assert.equal(fullSnapshot.projects[2]?.repositoryIdentity?.rootPath, "/tmp/deleted-root");
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "uses FTS5 trigram index for message search and expression indexes for turn-start lookups without full table scans",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const snapshotQuery = yield* ProjectionSnapshotQuery;

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          'project-fts', 'FTS Project', '/tmp/fts-root',
          '{"provider":"codex","model":"gpt-5-codex"}', '[]',
          '2026-04-04T00:00:00.000Z', '2026-04-04T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          'thread-fts', 'project-fts', 'Indexed thread',
          '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
          'main', '/tmp/fts-root', NULL,
          '2026-04-04T00:00:00.000Z', '2026-04-04T00:00:00.000Z', NULL, NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        ) VALUES (
          'msg-fts-1', 'thread-fts', NULL, 'user',
          'Investigate quantum_telemetry_pipeline regression on remote relay',
          0, '2026-04-04T00:00:01.000Z', '2026-04-04T00:00:01.000Z'
        )
      `;

      const result = yield* snapshotQuery.searchThreads({ query: "quantum_telemetry", limit: 10 });
      assert.equal(result.matches.length, 1);
      assert.equal(result.matches[0]?.threadId, "thread-fts");

      const ftsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT messages.message_id
        FROM projection_thread_messages AS messages
        WHERE messages.rowid IN (
          SELECT rowid
          FROM projection_thread_messages_fts
          WHERE projection_thread_messages_fts MATCH '"quantum_telemetry"'
        )
      `;
      const ftsDetails = ftsPlan.map((row) => row.detail).join(" | ");
      assert.include(ftsDetails, "projection_thread_messages_fts");
      assert.notInclude(ftsDetails, "SCAN messages");

      const eventPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT later.sequence
        FROM orchestration_events AS later
        WHERE later.aggregate_kind = 'thread'
          AND later.stream_id = 'thread-fts'
          AND later.event_type = 'thread.turn-start-requested'
          AND later.sequence > 0
      `;
      const eventDetails = eventPlan.map((row) => row.detail).join(" | ");
      assert.include(eventDetails, "idx_orchestration_events_turn_start_message_seq");
    }).pipe(
      Effect.provide(
        OrchestrationProjectionSnapshotQueryLive.pipe(
          Layer.provideMerge(RepositoryIdentityResolver.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "decodes checkpoint rows whose completed_at is null by falling back to started_at or requested_at",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const checkpointRepo = yield* ProjectionCheckpointRepository;
      const threadId = ThreadId.make("thread-null-completed-checkpoint");

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          'project-null-cp', 'Null Checkpoint Project', '/tmp/null-cp-root',
          '{"provider":"codex","model":"gpt-5-codex"}', '[]',
          '2026-04-04T00:00:00.000Z', '2026-04-04T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, deleted_at
        ) VALUES (
          ${threadId}, 'project-null-cp', 'Reopened checkpointed turn',
          '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
          'main', '/tmp/null-cp-root', 'turn-null-cp-1',
          '2026-04-04T00:00:00.000Z', '2026-04-04T00:00:00.000Z', NULL, NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, assistant_message_id, state,
          requested_at, started_at, completed_at,
          checkpoint_turn_count, checkpoint_ref, checkpoint_status, checkpoint_files_json
        ) VALUES (
          ${threadId}, 'turn-null-cp-1', NULL, NULL, 'running',
          '2026-04-04T00:00:01.000Z', '2026-04-04T00:00:02.000Z', NULL,
          1, 'refs/t3/checkpoints/test/turn/1', 'ready', '[]'
        )
      `;

      const detail = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(threadId));
      assert.equal(detail.checkpoints.length, 1);
      assert.equal(detail.checkpoints[0]?.completedAt, "2026-04-04T00:00:02.000Z");

      const detailSnapshot = Option.getOrThrow(
        yield* snapshotQuery.getThreadDetailSnapshot(threadId),
      );
      assert.equal(detailSnapshot.thread.checkpoints[0]?.completedAt, "2026-04-04T00:00:02.000Z");

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      const snapshotThread = fullSnapshot.threads.find((thread) => thread.id === threadId);
      assert.equal(snapshotThread?.checkpoints[0]?.completedAt, "2026-04-04T00:00:02.000Z");

      const checkpointContext = Option.getOrThrow(
        yield* snapshotQuery.getThreadCheckpointContext(threadId),
      );
      assert.equal(checkpointContext.checkpoints[0]?.completedAt, "2026-04-04T00:00:02.000Z");

      const repoCheckpoints = yield* checkpointRepo.listByThreadId({ threadId });
      assert.equal(repoCheckpoints[0]?.completedAt, "2026-04-04T00:00:02.000Z");

      const singleCheckpoint = Option.getOrThrow(
        yield* checkpointRepo.getByThreadAndTurnCount({
          threadId,
          checkpointTurnCount: 1,
        }),
      );
      assert.equal(singleCheckpoint.completedAt, "2026-04-04T00:00:02.000Z");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          OrchestrationProjectionSnapshotQueryLive,
          ProjectionCheckpointRepositoryLive,
        ).pipe(
          Layer.provideMerge(RepositoryIdentityResolver.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
