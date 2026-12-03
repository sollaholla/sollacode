import {
  type VmAgentArtifact,
  type VmAgentArtifactDefinition,
  VmAgentArtifactId,
  type VmAgentAttentionSnapshot,
  type VmAgentAttentionItem,
  type VmAgentInboxCursor,
  type VmAgentBlocker,
  VmAgentBlockerId,
  type VmAgentId,
  type VmAgentNotification,
  VmAgentNotificationId,
  type VmAgentNotificationKind,
  type VmAgentNotificationPreferences,
  type VmAgentTask,
  VmAgentTaskApprovalRequiredError,
  VmAgentTaskId,
  VmAgentTaskNotFoundError,
  type VmAgentTaskNotificationPolicy,
  type VmAgentTaskSchedule,
  type VmAgentTaskStatus,
  type VmAgentWorkspaceError,
  VmAgentWorkspaceOperationError,
  type VmAgentWorkspaceSnapshot,
} from "@t3tools/contracts";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmAgentWorkspaceStore } from "../persistence/Services/VmAgentWorkspaces.ts";
import { ARCHIVED_NOTIFICATION_RETENTION_HOURS } from "../persistence/Layers/VmAgentWorkspaces.ts";
import { MISSED_CALL_NOTIFICATION_PREFIX } from "./AgentCalls.ts";

type WorkspaceListener = (snapshot: VmAgentWorkspaceSnapshot) => Effect.Effect<void>;
type AttentionListener = (snapshot: VmAgentAttentionSnapshot) => Effect.Effect<void>;
/**
 * A blocker was raised or resolved. `created` is false when a same-title
 * report refreshed a blocker that was already open.
 */
export type VmAgentBlockerEvent =
  | { readonly type: "raised"; readonly blocker: VmAgentBlocker; readonly created: boolean }
  | { readonly type: "resolved"; readonly blocker: VmAgentBlocker };
type BlockerListener = (event: VmAgentBlockerEvent) => Effect.Effect<void>;

export interface CreateWorkspaceTaskInput {
  readonly vmAgentId: VmAgentId;
  readonly title: string;
  readonly prompt: string;
  readonly completionCriteria: ReadonlyArray<string>;
  readonly status?: VmAgentTaskStatus | undefined;
  readonly schedule: VmAgentTaskSchedule | null;
  readonly notificationPolicy?: VmAgentTaskNotificationPolicy | undefined;
  readonly createdBy: "user" | "agent";
  /** Agents can activate a one-off task, but recurring work always requires approval. */
  readonly activate?: boolean | undefined;
}

export interface UpdateWorkspaceTaskInput {
  readonly vmAgentId: VmAgentId;
  readonly taskId: VmAgentTaskId;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly completionCriteria?: ReadonlyArray<string> | undefined;
  readonly status?: VmAgentTaskStatus | undefined;
  readonly schedule?: VmAgentTaskSchedule | null | undefined;
  readonly approvalState?: VmAgentTask["approvalState"] | undefined;
  readonly notificationPolicy?: VmAgentTaskNotificationPolicy | undefined;
}

export interface VmAgentWorkspaceShape {
  readonly prepareResume: (
    vmAgentId: VmAgentId,
    policy?: "combine" | "skip",
  ) => Effect.Effect<number, VmAgentWorkspaceError>;

  readonly ensure: (vmAgentId: VmAgentId) => Effect.Effect<void, VmAgentWorkspaceError>;
  readonly snapshot: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<VmAgentWorkspaceSnapshot, VmAgentWorkspaceError>;
  readonly subscribe: (
    vmAgentId: VmAgentId,
    listener: WorkspaceListener,
  ) => Effect.Effect<() => void, VmAgentWorkspaceError>;
  readonly subscribeAttention: (
    listener: AttentionListener,
  ) => Effect.Effect<() => void, VmAgentWorkspaceError>;
  readonly inboxPage: (
    before: VmAgentInboxCursor,
  ) => Effect.Effect<ReadonlyArray<VmAgentAttentionItem>, VmAgentWorkspaceError>;
  /** Blocker raises and resolutions as they happen; agent calls ring on new ones. */
  readonly subscribeBlockers: (listener: BlockerListener) => Effect.Effect<() => void>;
  readonly createTask: (
    input: CreateWorkspaceTaskInput,
  ) => Effect.Effect<VmAgentTask, VmAgentWorkspaceError>;
  /**
   * Whether a task this agent creates for itself right now activates without
   * user approval: the per-agent auto-approval preference is on (the default).
   * Independent of the chat's interaction mode.
   */
  readonly autoApprovesTasks: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<boolean, VmAgentWorkspaceError>;
  readonly updateTask: (
    input: UpdateWorkspaceTaskInput,
  ) => Effect.Effect<VmAgentTask, VmAgentWorkspaceError>;
  readonly deleteTask: (
    vmAgentId: VmAgentId,
    taskId: VmAgentTaskId,
  ) => Effect.Effect<void, VmAgentWorkspaceError>;
  readonly runTaskNow: (
    vmAgentId: VmAgentId,
    taskId: VmAgentTaskId,
  ) => Effect.Effect<VmAgentTask, VmAgentWorkspaceError>;
  readonly notify: (input: {
    readonly vmAgentId: VmAgentId;
    readonly notificationId?: VmAgentNotificationId;
    readonly taskId?: VmAgentTaskId | null;
    readonly runId?: VmAgentNotification["runId"];
    readonly kind: VmAgentNotificationKind;
    readonly title: string;
    readonly body: string;
    readonly dedupeKey?: string;
  }) => Effect.Effect<boolean, VmAgentWorkspaceError>;
  readonly markNotificationRead: (
    vmAgentId: VmAgentId,
    notificationId: VmAgentNotificationId,
  ) => Effect.Effect<void, VmAgentWorkspaceError>;
  readonly updateNotification: (input: {
    readonly vmAgentId: VmAgentId;
    readonly notificationId: VmAgentNotificationId;
    readonly read?: boolean | undefined;
    readonly archived?: boolean | undefined;
  }) => Effect.Effect<void, VmAgentWorkspaceError>;
  /** Dismisses every alert up to `through` in one write; see the RPC input's docs. */
  readonly dismissAllNotifications: (input: {
    readonly vmAgentId: VmAgentId;
    readonly through: string;
  }) => Effect.Effect<void, VmAgentWorkspaceError>;
  readonly updateNotificationPreferences: (
    input: Omit<VmAgentNotificationPreferences, "updatedAt">,
  ) => Effect.Effect<VmAgentNotificationPreferences, VmAgentWorkspaceError>;
  readonly upsertArtifact: (input: {
    readonly vmAgentId: VmAgentId;
    readonly title: string;
    readonly definition: VmAgentArtifactDefinition;
  }) => Effect.Effect<VmAgentArtifact, VmAgentWorkspaceError>;
  /**
   * Raise (or refresh, keyed on title) a standing "waiting on you" request —
   * work blocked on something only the user can do. Persists until resolved.
   */
  readonly raiseBlocker: (input: {
    readonly vmAgentId: VmAgentId;
    readonly title: string;
    readonly detail: string;
    readonly url?: string | null;
  }) => Effect.Effect<VmAgentBlocker, VmAgentWorkspaceError>;
  /** None when the blocker is unknown or already resolved. */
  readonly resolveBlocker: (input: {
    readonly vmAgentId: VmAgentId;
    readonly blockerId: VmAgentBlockerId;
    readonly resolvedBy: "user" | "agent" | "dismissed";
  }) => Effect.Effect<Option.Option<VmAgentBlocker>, VmAgentWorkspaceError>;
  /** Publish a fresh snapshot after scheduler-owned persistence changes. */
  readonly refresh: (vmAgentId: VmAgentId) => Effect.Effect<void>;
}

export class VmAgentWorkspace extends Context.Service<VmAgentWorkspace, VmAgentWorkspaceShape>()(
  "t3/vm/VmAgentWorkspace",
) {}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const operationError = (operation: string) => (error: unknown) =>
  new VmAgentWorkspaceOperationError({
    operation,
    detail: error instanceof Error ? error.message : String(error),
  });

const nextRunAt = (
  status: VmAgentTaskStatus,
  approvalState: "pending" | "approved" | "rejected",
  schedule: VmAgentTaskSchedule | null,
  now: string,
): string | null => {
  if (status !== "active" || approvalState !== "approved" || schedule === null) return null;
  if (schedule.kind === "once") {
    // Normalize to UTC ISO: the due check is a lexicographic SQL comparison
    // against a Z-suffixed now, so an offset form like "12:00:00-04:00"
    // compares by its LOCAL digits and fires hours off (a real agent-written
    // noon-ET task fired at 08:00 ET this way). An unparseable value schedules
    // nothing rather than something wrong.
    try {
      return DateTime.formatIso(DateTime.makeUnsafe(schedule.runAt));
    } catch {
      return null;
    }
  }
  return DateTime.formatIso(
    DateTime.add(DateTime.makeUnsafe(now), { minutes: schedule.everyMinutes }),
  );
};

export const make = Effect.gen(function* () {
  const agents = yield* VmAgentStore;
  const store = yield* VmAgentWorkspaceStore;
  const listeners = new Map<string, Set<WorkspaceListener>>();
  const attentionListeners = new Set<AttentionListener>();
  const blockerListeners = new Set<BlockerListener>();

  const requireAgent = Effect.fn("VmAgentWorkspace.requireAgent")(function* (vmAgentId: VmAgentId) {
    const agent = yield* agents
      .getById(vmAgentId)
      .pipe(Effect.mapError(operationError("resolving agent")));
    if (Option.isNone(agent)) {
      return yield* new VmAgentWorkspaceOperationError({
        operation: "resolving agent",
        detail: `Unknown agent: ${vmAgentId}`,
      });
    }
    return agent.value;
  });

  const ensure: VmAgentWorkspaceShape["ensure"] = Effect.fn("VmAgentWorkspace.ensure")(
    function* (vmAgentId) {
      yield* requireAgent(vmAgentId);
      const now = yield* nowIso;
      yield* store
        .ensureDefaults({
          vmAgentId,
          artifactId: VmAgentArtifactId.make(`schedule:${vmAgentId}`),
          now,
        })
        .pipe(Effect.mapError(operationError("initializing agent workspace")));
    },
  );

  const snapshot: VmAgentWorkspaceShape["snapshot"] = Effect.fn("VmAgentWorkspace.snapshot")(
    function* (vmAgentId) {
      yield* ensure(vmAgentId);
      // Expiry is age-based, so unlike run-count pruning it cannot ride on run
      // completion alone: an idle agent's archive must still drain. Reading the
      // workspace is the only moment the archive is observable, so the sweep
      // rides on it, the same way ensure() does.
      const cutoff = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, {
          hours: ARCHIVED_NOTIFICATION_RETENTION_HOURS,
        }),
      );
      yield* store
        .purgeExpiredArchivedNotifications({ vmAgentId, cutoff })
        .pipe(Effect.mapError(operationError("expiring archived notifications")));
      return yield* store
        .snapshot(vmAgentId)
        .pipe(Effect.mapError(operationError("reading agent workspace")));
    },
  );

  const publish = Effect.fn("VmAgentWorkspace.publish")(function* (vmAgentId: VmAgentId) {
    const agentListeners = listeners.get(vmAgentId);
    if (!agentListeners || agentListeners.size === 0) return;
    const next = yield* snapshot(vmAgentId).pipe(Effect.orElseSucceed(() => null));
    if (next === null) return;
    for (const listener of agentListeners) {
      yield* listener(next).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const publishAttention = Effect.fn("VmAgentWorkspace.publishAttention")(function* () {
    if (attentionListeners.size === 0) return;
    const next = yield* store.attentionSnapshot().pipe(Effect.orElseSucceed(() => null));
    if (next === null) return;
    for (const listener of attentionListeners) {
      yield* listener(next).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const publishBlocker = Effect.fnUntraced(function* (event: VmAgentBlockerEvent) {
    for (const listener of blockerListeners) {
      yield* listener(event).pipe(Effect.ignoreCause({ log: true }));
    }
  });

  const subscribeBlockers: VmAgentWorkspaceShape["subscribeBlockers"] = (listener) =>
    Effect.sync(() => {
      blockerListeners.add(listener);
      return () => {
        blockerListeners.delete(listener);
      };
    });

  const refresh: VmAgentWorkspaceShape["refresh"] = (vmAgentId) =>
    publish(vmAgentId).pipe(Effect.ignoreCause({ log: true }));

  const subscribe: VmAgentWorkspaceShape["subscribe"] = (vmAgentId, listener) => {
    let unsubscribe: (() => void) | null = null;
    return Effect.gen(function* () {
      yield* ensure(vmAgentId);
      let agentListeners = listeners.get(vmAgentId);
      if (!agentListeners) {
        agentListeners = new Set();
        listeners.set(vmAgentId, agentListeners);
      }
      agentListeners.add(listener);
      unsubscribe = () => {
        agentListeners?.delete(listener);
        if (agentListeners?.size === 0) listeners.delete(vmAgentId);
      };
      const initial = yield* snapshot(vmAgentId);
      yield* listener(initial);
      return unsubscribe as () => void;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => unsubscribe?.()).pipe(Effect.flatMap(() => Effect.failCause(cause))),
      ),
    );
  };

  const subscribeAttention: VmAgentWorkspaceShape["subscribeAttention"] = (listener) => {
    let subscribed = false;
    return Effect.gen(function* () {
      attentionListeners.add(listener);
      subscribed = true;
      yield* listener(
        yield* store
          .attentionSnapshot()
          .pipe(Effect.mapError(operationError("reading agent attention"))),
      );
      return () => {
        attentionListeners.delete(listener);
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (subscribed) attentionListeners.delete(listener);
        }).pipe(Effect.flatMap(() => Effect.failCause(cause))),
      ),
    );
  };

  const autoApprovesTasks: VmAgentWorkspaceShape["autoApprovesTasks"] = Effect.fn(
    "VmAgentWorkspace.autoApprovesTasks",
  )(function* (vmAgentId) {
    yield* requireAgent(vmAgentId);
    yield* ensure(vmAgentId);
    const preferences = (yield* store
      .snapshot(vmAgentId)
      .pipe(Effect.mapError(operationError("reading task auto-approval preference"))))
      .notificationPreferences;
    return preferences.autoApproveTasks !== false;
  });

  const prepareResume: VmAgentWorkspaceShape["prepareResume"] = Effect.fn(
    "VmAgentWorkspace.prepareResume",
  )(function* (vmAgentId, policy) {
    yield* ensure(vmAgentId);
    const count = yield* store
      .prepareResume({
        vmAgentId,
        now: yield* nowIso,
        catchUpTaskId: VmAgentTaskId.make(NodeCrypto.randomUUID()),
        ...(policy ? { policy } : {}),
      })
      .pipe(Effect.mapError(operationError("preparing scheduled catch-up")));
    if (policy) yield* publish(vmAgentId);
    return count;
  });

  const createTask: VmAgentWorkspaceShape["createTask"] = Effect.fn("VmAgentWorkspace.createTask")(
    function* (input) {
      yield* ensure(input.vmAgentId);
      const now = yield* nowIso;
      const artifact = (yield* store
        .snapshot(input.vmAgentId)
        .pipe(Effect.mapError(operationError("reading agent artifact")))).artifact;
      const autoApproved =
        input.createdBy === "agent" && (yield* autoApprovesTasks(input.vmAgentId));
      const agentMayActivate =
        input.createdBy === "agent" &&
        (autoApproved || (input.activate === true && input.schedule?.kind !== "interval"));
      const approvalState =
        input.createdBy === "user" || agentMayActivate
          ? ("approved" as const)
          : ("pending" as const);
      const status =
        input.createdBy === "agent" && !agentMayActivate
          ? ("draft" as const)
          : (input.status ?? "active");
      const task = yield* store
        .createTask({
          taskId: VmAgentTaskId.make(NodeCrypto.randomUUID()),
          vmAgentId: input.vmAgentId,
          title: input.title,
          prompt: input.prompt,
          completionCriteria: input.completionCriteria,
          status,
          schedule: input.schedule,
          nextRunAt: nextRunAt(status, approvalState, input.schedule, now),
          createdBy: input.createdBy,
          approvalState,
          notificationPolicy: input.notificationPolicy ?? "always",
          artifactId: artifact?.artifactId ?? null,
          createdAt: now,
        })
        .pipe(Effect.mapError(operationError("creating agent task")));
      yield* publish(input.vmAgentId);
      return task;
    },
  );

  const requireTask = Effect.fn("VmAgentWorkspace.requireTask")(function* (
    vmAgentId: VmAgentId,
    taskId: VmAgentTaskId,
  ) {
    const task = yield* store
      .getTask(vmAgentId, taskId)
      .pipe(Effect.mapError(operationError("reading agent task")));
    if (Option.isNone(task)) return yield* new VmAgentTaskNotFoundError({ taskId });
    return task.value;
  });

  const updateTask: VmAgentWorkspaceShape["updateTask"] = Effect.fn("VmAgentWorkspace.updateTask")(
    function* (input) {
      const current = yield* requireTask(input.vmAgentId, input.taskId);
      const now = yield* nowIso;
      const status = input.status ?? current.status;
      const schedule = input.schedule === undefined ? current.schedule : input.schedule;
      const approvalState = input.approvalState ?? current.approvalState;
      const updated = yield* store
        .updateTask({
          taskId: current.taskId,
          vmAgentId: current.vmAgentId,
          title: input.title ?? current.title,
          prompt: input.prompt ?? current.prompt,
          completionCriteria: input.completionCriteria ?? current.completionCriteria,
          status,
          schedule,
          nextRunAt: nextRunAt(status, approvalState, schedule, now),
          approvalState,
          notificationPolicy: input.notificationPolicy ?? current.notificationPolicy,
          updatedAt: now,
        })
        .pipe(Effect.mapError(operationError("updating agent task")));
      yield* publish(input.vmAgentId);
      return updated;
    },
  );

  const deleteTask: VmAgentWorkspaceShape["deleteTask"] = Effect.fn("VmAgentWorkspace.deleteTask")(
    function* (vmAgentId, taskId) {
      yield* requireTask(vmAgentId, taskId);
      yield* store
        .deleteTask(vmAgentId, taskId)
        .pipe(Effect.mapError(operationError("deleting agent task")));
      yield* publish(vmAgentId);
    },
  );

  const runTaskNow: VmAgentWorkspaceShape["runTaskNow"] = Effect.fn("VmAgentWorkspace.runTaskNow")(
    function* (vmAgentId, taskId) {
      const current = yield* requireTask(vmAgentId, taskId);
      if (current.approvalState !== "approved") {
        return yield* new VmAgentTaskApprovalRequiredError({ taskId });
      }
      const agent = yield* agents
        .getById(vmAgentId)
        .pipe(Effect.mapError(operationError("queueing agent task")));
      if (Option.isSome(agent) && agent.value.status !== "running") {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "queueing agent task",
          detail: "The agent is stopped. Start it before running tasks.",
        });
      }
      const now = yield* nowIso;
      const updated = yield* store
        .runTaskNow({ vmAgentId, taskId, now })
        .pipe(Effect.mapError(operationError("queueing agent task")));
      yield* publish(vmAgentId);
      return updated;
    },
  );

  const notify: VmAgentWorkspaceShape["notify"] = Effect.fn("VmAgentWorkspace.notify")(
    function* (input) {
      yield* ensure(input.vmAgentId);
      const now = yield* nowIso;
      const current = yield* store
        .snapshot(input.vmAgentId)
        .pipe(Effect.mapError(operationError("checking notification preferences")));
      const preferences = current.notificationPreferences;
      const permitted =
        preferences.enabled &&
        (input.kind === "agent-message"
          ? preferences.agentMessages
          : input.kind === "task-completed"
            ? preferences.taskCompletions
            : preferences.taskFailures);
      if (!permitted) return false;
      // Missed calls land as agent messages, but the agent's hourly budget is
      // for what it chose to say: they neither spend it nor wait on it.
      const isMissedCall = (id: string | undefined) =>
        id?.startsWith(MISSED_CALL_NOTIFICATION_PREFIX) === true;
      if (input.kind === "agent-message" && !isMissedCall(input.notificationId)) {
        const oneHourAgo = DateTime.toEpochMillis(DateTime.makeUnsafe(now)) - 60 * 60 * 1_000;
        const recentAgentMessages = current.notifications.filter(
          (notification) =>
            notification.kind === "agent-message" &&
            !isMissedCall(notification.notificationId) &&
            DateTime.toEpochMillis(DateTime.makeUnsafe(notification.createdAt)) >= oneHourAgo,
        ).length;
        if (recentAgentMessages >= 10) {
          return yield* new VmAgentWorkspaceOperationError({
            operation: "creating agent notification",
            detail: "Notification rate limit reached (10 agent messages per hour).",
          });
        }
      }
      const notificationId =
        input.notificationId ?? VmAgentNotificationId.make(NodeCrypto.randomUUID());
      const cleanTitle = stripAgentStopToken(input.title);
      const cleanBody = stripAgentStopToken(input.body);
      yield* store
        .createNotification({
          notificationId,
          vmAgentId: input.vmAgentId,
          taskId: input.taskId ?? null,
          runId: input.runId ?? null,
          kind: input.kind,
          title: cleanTitle.length > 0 ? cleanTitle : "Agent update",
          body: cleanBody,
          deepLink: `/agents/${input.vmAgentId}`,
          dedupeKey: input.dedupeKey ?? `agent-message:${notificationId}`,
          createdAt: now,
        })
        .pipe(Effect.mapError(operationError("creating agent notification")));
      yield* publish(input.vmAgentId);
      yield* publishAttention();
      return true;
    },
  );

  const markNotificationRead: VmAgentWorkspaceShape["markNotificationRead"] = Effect.fn(
    "VmAgentWorkspace.markNotificationRead",
  )(function* (vmAgentId, notificationId) {
    yield* ensure(vmAgentId);
    yield* store
      .markNotificationRead({ vmAgentId, notificationId, readAt: yield* nowIso })
      .pipe(Effect.mapError(operationError("marking agent notification read")));
    yield* publish(vmAgentId);
    yield* publishAttention();
  });

  const updateNotification: VmAgentWorkspaceShape["updateNotification"] = Effect.fn(
    "VmAgentWorkspace.updateNotification",
  )(function* (input) {
    yield* ensure(input.vmAgentId);
    const now = yield* nowIso;
    yield* store
      .updateNotification({
        vmAgentId: input.vmAgentId,
        notificationId: input.notificationId,
        ...(input.read === undefined ? {} : { readAt: input.read ? now : null }),
        ...(input.archived === undefined ? {} : { archivedAt: input.archived ? now : null }),
      })
      .pipe(Effect.mapError(operationError("updating agent notification")));
    yield* publish(input.vmAgentId);
    yield* publishAttention();
  });

  const dismissAllNotifications: VmAgentWorkspaceShape["dismissAllNotifications"] = Effect.fn(
    "VmAgentWorkspace.dismissAllNotifications",
  )(function* (input) {
    yield* ensure(input.vmAgentId);
    // Stored times are canonical ISO strings compared as text, so the cutoff
    // is parsed and re-formatted the same way; text that is not a date is refused.
    const through = DateTime.make(input.through);
    if (Option.isNone(through)) {
      return yield* new VmAgentWorkspaceOperationError({
        operation: "dismissing agent notifications",
        detail: "The cutoff time is not a valid date.",
      });
    }
    yield* store
      .archiveNotificationsThrough({
        vmAgentId: input.vmAgentId,
        through: DateTime.formatIso(through.value),
        archivedAt: yield* nowIso,
      })
      .pipe(Effect.mapError(operationError("dismissing agent notifications")));
    yield* publish(input.vmAgentId);
    yield* publishAttention();
  });

  const updateNotificationPreferences: VmAgentWorkspaceShape["updateNotificationPreferences"] =
    Effect.fn("VmAgentWorkspace.updateNotificationPreferences")(function* (input) {
      yield* ensure(input.vmAgentId);
      // Older clients omit autoApproveTasks entirely; preserve the stored
      // value instead of resetting it on every unrelated toggle.
      const current = (yield* store
        .snapshot(input.vmAgentId)
        .pipe(Effect.mapError(operationError("reading agent notification preferences"))))
        .notificationPreferences;
      const preferences = yield* store
        .updateNotificationPreferences({
          ...input,
          autoApproveTasks: input.autoApproveTasks ?? current.autoApproveTasks ?? true,
          updatedAt: yield* nowIso,
        })
        .pipe(Effect.mapError(operationError("updating agent notification preferences")));
      yield* publish(input.vmAgentId);
      return preferences;
    });

  const upsertArtifact: VmAgentWorkspaceShape["upsertArtifact"] = Effect.fn(
    "VmAgentWorkspace.upsertArtifact",
  )(function* (input) {
    yield* ensure(input.vmAgentId);
    const artifact = yield* store
      .upsertArtifact({
        artifactId: VmAgentArtifactId.make(NodeCrypto.randomUUID()),
        vmAgentId: input.vmAgentId,
        title: input.title,
        definition: input.definition,
        updatedAt: yield* nowIso,
      })
      .pipe(Effect.mapError(operationError("updating agent artifact")));
    yield* publish(input.vmAgentId);
    return artifact;
  });

  const raiseBlocker: VmAgentWorkspaceShape["raiseBlocker"] = Effect.fn(
    "VmAgentWorkspace.raiseBlocker",
  )(function* (input) {
    yield* ensure(input.vmAgentId);
    const now = yield* nowIso;
    const blockerId = VmAgentBlockerId.make(NodeCrypto.randomUUID());
    const cleanTitle = stripAgentStopToken(input.title);
    const cleanDetail = stripAgentStopToken(input.detail);
    const blocker = yield* store
      .raiseBlocker({
        blockerId,
        vmAgentId: input.vmAgentId,
        title: cleanTitle.length > 0 ? cleanTitle : "Waiting on you",
        detail: cleanDetail,
        url: input.url ?? null,
        now,
      })
      .pipe(Effect.mapError(operationError("raising a blocker")));
    // A blocker is already durable, visible attention. It must not also enter
    // the notification inbox: that produced two cards and two sidebar badges
    // for one request, and could deliver a second desktop alert for it.
    yield* publish(input.vmAgentId);
    yield* publishAttention();
    // A same-title report refreshes the open row and keeps its original id.
    yield* publishBlocker({ type: "raised", blocker, created: blocker.blockerId === blockerId });
    return blocker;
  });

  const resolveBlocker: VmAgentWorkspaceShape["resolveBlocker"] = Effect.fn(
    "VmAgentWorkspace.resolveBlocker",
  )(function* (input) {
    yield* ensure(input.vmAgentId);
    const resolved = yield* store
      .resolveBlocker({
        vmAgentId: input.vmAgentId,
        blockerId: input.blockerId,
        resolvedBy: input.resolvedBy,
        now: yield* nowIso,
      })
      .pipe(Effect.mapError(operationError("resolving a blocker")));
    yield* publish(input.vmAgentId);
    yield* publishAttention();
    if (Option.isSome(resolved))
      yield* publishBlocker({ type: "resolved", blocker: resolved.value });
    return resolved;
  });

  return {
    ensure,
    snapshot,
    subscribe,
    subscribeAttention,
    inboxPage: (before) =>
      store.inboxPage(before).pipe(Effect.mapError(operationError("reading older notifications"))),
    subscribeBlockers,
    prepareResume,
    createTask,
    autoApprovesTasks,
    updateTask,
    deleteTask,
    runTaskNow,
    notify,
    markNotificationRead,
    updateNotification,
    dismissAllNotifications,
    updateNotificationPreferences,
    upsertArtifact,
    raiseBlocker,
    resolveBlocker,
    refresh,
  } satisfies VmAgentWorkspaceShape;
});

export const VmAgentWorkspaceLive = Layer.effect(VmAgentWorkspace, make);
