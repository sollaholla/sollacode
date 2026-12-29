import {
  DEFAULT_VM_AGENT_DELEGATION_LIMITS,
  VM_AGENT_COLLABORATION_LIST_LIMIT,
  VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH,
  VM_AGENT_DELEGATION_TASK_PREVIEW_MAX_LENGTH,
  type VmAgentCollaborationAgentSummary,
  type VmAgentDelegation,
  type VmAgentLegacyDelegationSummary,
  VmAgent,
  VmAgentDelegationId,
  VmAgentDelegationListItem,
  VmAgentId,
  VmAgentTaskId,
  VmAgentTaskRunId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeBuffer from "node:buffer";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import {
  QUEUED_MESSAGE_REMOVED_REASON,
  type ThreadWorkObligation,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../persistence/Services/ThreadWorkObligations.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { VmAgentCollaborationStore } from "../persistence/Services/VmAgentCollaborations.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";

import {
  VmAgentCollaboration,
  VmAgentCollaborationLive,
  boundedCollaborationSnapshot,
  boundedDelegationPreview,
  boundedLegacyCollaborationSnapshot,
  collaborationSubscriptionMode,
  collaborationSnapshotPage,
  delegationDetailMessageLimit,
  delegationListItem,
  delegationSummary,
  VM_AGENT_COLLABORATION_SNAPSHOT_MAX_BYTES,
  VM_AGENT_MANAGE_AGENTS_CAPABILITY,
} from "./VmAgentCollaboration.ts";

const iso = "2026-08-24T16:00:00.000Z";
const agentId = VmAgentId.make("compact-summary-agent");
const decodeDelegationListItem = Schema.decodeUnknownSync(VmAgentDelegationListItem);

const makeDelegation = (): VmAgentDelegation => {
  const delegationId = VmAgentDelegationId.make("compact-summary-delegation");
  const identity = {
    vmAgentId: agentId,
    name: "Compact summary agent",
    handle: "compact-summary-agent",
    purpose: `Purpose must not be repeated in every list row ${"P".repeat(1_900)}`,
  };
  return {
    delegationId,
    rootVmAgentId: agentId,
    sourceVmAgentId: agentId,
    rootDelegationId: null,
    parentDelegationId: null,
    depth: 1,
    target: { kind: "ephemeral", label: "One-off helper" },
    targetVmAgentId: null,
    workerThreadId: null,
    rootAgentSnapshot: identity,
    sourceAgentSnapshot: identity,
    targetAgentSnapshot: null,
    taskId: VmAgentTaskId.make(`delegation-task:${delegationId}`),
    runId: null,
    title: "Audit a large request",
    task: "T".repeat(50_000),
    completionCriteria: ["Return a focused result"],
    requestedCapabilities: ["workspace.consult"],
    status: "completed",
    followupCount: 2,
    messageCount: 5,
    effectiveLimits: DEFAULT_VM_AGENT_DELEGATION_LIMITS,
    revision: 3,
    createdAt: iso,
    startedAt: iso,
    completedAt: iso,
    expiresAt: iso,
    updatedAt: iso,
    result: {
      summary: "R".repeat(20_000),
      completedBy: "ephemeral-worker",
      completedAt: iso,
    },
    error: "E".repeat(4_000),
  };
};

const makeAgentSummary = (delegation: VmAgentDelegation): VmAgentCollaborationAgentSummary => ({
  vmAgentId: agentId,
  name: delegation.sourceAgentSnapshot.name,
  handle: delegation.sourceAgentSnapshot.handle,
  purpose: delegation.sourceAgentSnapshot.purpose,
  status: "running",
  controlMode: "agent",
  availability: "available",
  capabilities: ["workspace.consult", "browser.preview"],
  providerInstanceId: null,
  model: "large-model-name",
  activeDelegations: 1,
  canReceiveDelegation: true,
});

for (const status of ["queued", "pending-approval"] as const) {
  it.effect(`handles a correction to ${status} work without bypassing approval`, () => {
    let delegation: VmAgentDelegation = {
      ...makeDelegation(),
      status,
      followupCount: 0,
      completedAt: null,
    };
    const messages: string[] = [];
    const dependencies = Layer.mergeAll(
      Layer.mock(VmAgentStore)({}),
      Layer.mock(ProjectionSnapshotQuery)({}),
      Layer.mock(OrchestrationEngineService)({}),
      Layer.mock(ThreadWorkObligationRepository)({}),
      Layer.mock(VmAgentCollaborationStore)({
        getById: () => Effect.succeed(Option.some(delegation)),
        appendMessage: (input) =>
          Effect.sync(() => {
            messages.push(input.text);
            assert.strictEqual(input.delivery, "pending");
            assert.strictEqual(input.nextStatus, "queued");
            delegation = {
              ...delegation,
              status: "queued",
              followupCount: delegation.followupCount + 1,
              revision: delegation.revision + 1,
            };
            return { ...input, sequence: delegation.revision };
          }),
      }),
    );
    return Effect.gen(function* () {
      const service = yield* VmAgentCollaboration;
      const result = yield* service
        .sendMessage(
          { kind: "user" },
          {
            delegationId: delegation.delegationId,
            message: "Thursday, not Friday",
          },
        )
        .pipe(Effect.result);
      assert.strictEqual(result._tag, status === "queued" ? "Success" : "Failure");
      assert.deepStrictEqual(messages, status === "queued" ? ["Thursday, not Friday"] : []);
      assert.strictEqual(delegation.status, status);
    }).pipe(Effect.provide(VmAgentCollaborationLive.pipe(Layer.provide(dependencies))));
  });
}

const decodeVmAgent = Schema.decodeUnknownSync(VmAgent);

it.effect("grants agent management only when the server asks for it", () => {
  const source = decodeVmAgent({
    vmAgentId: "voice-backend",
    name: "Personal Assistant",
    handle: "personal-assistant",
    purpose: "Personal administration",
    icon: null,
    vmId: "vm-host",
    threadId: null,
    status: "running",
    controlMode: "agent",
    guestIp: null,
    lastError: null,
    createdAt: iso,
    updatedAt: iso,
  });
  const created: VmAgentDelegation[] = [];
  const dependencies = Layer.mergeAll(
    Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(source)) }),
    Layer.mock(ProjectionSnapshotQuery)({}),
    Layer.mock(OrchestrationEngineService)({}),
    Layer.mock(ThreadWorkObligationRepository)({}),
    Layer.mock(VmAgentCollaborationStore)({
      getByIdempotencyKey: () => Effect.succeed(Option.none()),
      countActiveForRoot: () =>
        Effect.succeed({ pendingApproval: 0, queued: 0, running: 0, waitingInput: 0 }),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.delegation);
          return input.delegation;
        }),
    }),
  );
  const request = (overrides: { manageAgents?: boolean; requestedCapabilities?: string[] }) => ({
    target: { kind: "ephemeral" as const, label: "GPT-Live assistant" },
    title: "GPT-Live voice request",
    task: "Make me an agent",
    idempotencyKey: `voice:${created.length}`,
    ...overrides,
  });
  return Effect.gen(function* () {
    const service = yield* VmAgentCollaboration;
    yield* service.delegate(source.vmAgentId, request({ manageAgents: true }));
    yield* service.delegate(source.vmAgentId, request({}));
    assert.deepStrictEqual(
      created.map((delegation) => delegation.requestedCapabilities),
      [[VM_AGENT_MANAGE_AGENTS_CAPABILITY], []],
    );
    // An agent asking through agent_collaboration is refused.
    const asked = yield* service
      .delegate(
        source.vmAgentId,
        request({ requestedCapabilities: [VM_AGENT_MANAGE_AGENTS_CAPABILITY] }),
      )
      .pipe(Effect.result);
    assert.strictEqual(asked._tag, "Failure");
    assert.strictEqual(created.length, 2);
  }).pipe(Effect.provide(VmAgentCollaborationLive.pipe(Layer.provide(dependencies))));
});

it.effect("lifts the children ceiling only for an explicit, bounded request", () => {
  const source = decodeVmAgent({
    vmAgentId: "ceiling-root",
    name: "Ceiling Root",
    handle: "ceiling-root",
    purpose: "Parallel work",
    icon: null,
    vmId: "vm-host",
    threadId: null,
    status: "running",
    controlMode: "agent",
    guestIp: null,
    lastError: null,
    createdAt: iso,
    updatedAt: iso,
  });
  const created: VmAgentDelegation[] = [];
  let activeCounts = { pendingApproval: 0, queued: 1, running: 2, waitingInput: 0 };
  const dependencies = Layer.mergeAll(
    Layer.mock(VmAgentStore)({ getById: () => Effect.succeed(Option.some(source)) }),
    Layer.mock(ProjectionSnapshotQuery)({}),
    Layer.mock(OrchestrationEngineService)({}),
    Layer.mock(ThreadWorkObligationRepository)({}),
    Layer.mock(VmAgentCollaborationStore)({
      getByIdempotencyKey: () => Effect.succeed(Option.none()),
      countActiveForRoot: () => Effect.succeed(activeCounts),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.delegation);
          return input.delegation;
        }),
    }),
  );
  const request = (requestedMaxActiveChildren?: number) => ({
    target: { kind: "ephemeral" as const, label: "parallel worker" },
    title: "Parallel pass",
    task: "Work one slice.",
    idempotencyKey: `ceiling:${created.length}:${requestedMaxActiveChildren ?? "default"}`,
    ...(requestedMaxActiveChildren === undefined ? {} : { requestedMaxActiveChildren }),
  });
  return Effect.gen(function* () {
    const service = yield* VmAgentCollaboration;

    // Three active children refuse a plain call, with the slots spelled out.
    const refused = yield* Effect.flip(service.delegate(source.vmAgentId, request()));
    if (refused._tag !== "VmAgentDelegationLimitError") {
      return assert.fail(`expected a limit error, got ${refused._tag}`);
    }
    assert.strictEqual(refused.limit, "active-children");
    assert.strictEqual(refused.maximum, DEFAULT_VM_AGENT_DELEGATION_LIMITS.maxChildDelegations);
    assert.deepStrictEqual(refused.activeCounts, activeCounts);
    assert.strictEqual(refused.raisableTo, 12);
    assert.include(refused.message, "requestedMaxActiveChildren");

    // The person's explicit request admits the same call and is recorded.
    yield* service.delegate(source.vmAgentId, request(6));
    assert.strictEqual(created[0]?.effectiveLimits.maxChildDelegations, 6);

    // An outsized request clamps to the hard ceiling instead of erroring.
    activeCounts = { pendingApproval: 1, queued: 5, running: 6, waitingInput: 0 };
    const clamped = yield* Effect.flip(service.delegate(source.vmAgentId, request(50)));
    if (clamped._tag !== "VmAgentDelegationLimitError") {
      return assert.fail(`expected a limit error, got ${clamped._tag}`);
    }
    assert.strictEqual(clamped.maximum, 12);

    // An under-default request never lowers the ceiling for ordinary work.
    activeCounts = { pendingApproval: 0, queued: 0, running: 2, waitingInput: 0 };
    yield* service.delegate(source.vmAgentId, request(1));
    assert.strictEqual(
      created[1]?.effectiveLimits.maxChildDelegations,
      DEFAULT_VM_AGENT_DELEGATION_LIMITS.maxChildDelegations,
    );
  }).pipe(Effect.provide(VmAgentCollaborationLive.pipe(Layer.provide(dependencies))));
});

it("bounds delegation snapshot fields and omits full work payloads", () => {
  const delegation = makeDelegation();
  const item = delegationListItem(delegation);
  const liveAgent = makeAgentSummary(delegation);
  const summary = delegationSummary(delegation, new Map([[agentId, liveAgent]]));

  assert.lengthOf(item.taskPreview.text, VM_AGENT_DELEGATION_TASK_PREVIEW_MAX_LENGTH);
  assert.isTrue(item.taskPreview.truncated);
  assert.lengthOf(item.resultPreview?.text ?? "", VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH);
  assert.isTrue(item.resultPreview?.truncated);
  assert.lengthOf(item.errorPreview?.text ?? "", VM_AGENT_DELEGATION_OUTPUT_PREVIEW_MAX_LENGTH);
  assert.isTrue(item.errorPreview?.truncated);
  assert.notProperty(item, "task");
  assert.notProperty(item, "completionCriteria");
  assert.notProperty(item, "requestedCapabilities");
  assert.notProperty(item, "effectiveLimits");
  assert.notProperty(item, "result");
  assert.notProperty(item, "error");
  assert.notProperty(item.rootAgentSnapshot, "purpose");
  assert.notProperty(summary.sourceAgent ?? {}, "purpose");
  assert.notProperty(summary.sourceAgent ?? {}, "capabilities");
  assert.notProperty(summary.sourceAgent ?? {}, "model");
  assert.isBelow(JSON.stringify(item).length, 5_000);
  assert.deepStrictEqual(decodeDelegationListItem(item), item);
});

it("leaves short previews intact and does not split a surrogate pair", () => {
  assert.deepStrictEqual(boundedDelegationPreview("short", 10), {
    text: "short",
    truncated: false,
  });
  assert.deepStrictEqual(boundedDelegationPreview("aaaa😀tail", 6), {
    text: "aaaa…",
    truncated: true,
  });
});

it("keeps compact and legacy snapshot items below the WebSocket byte cap", () => {
  const delegation = makeDelegation();
  const liveAgent = makeAgentSummary(delegation);
  const compactSummary = delegationSummary(delegation, new Map([[agentId, liveAgent]]));
  const legacySummary: VmAgentLegacyDelegationSummary = {
    delegation,
    rootAgent: liveAgent,
    sourceAgent: liveAgent,
    targetAgent: null,
    latestMessage: null,
  };
  const compact = boundedCollaborationSnapshot(
    Array.from({ length: 1_200 }, () => liveAgent),
    Array.from({ length: 1_200 }, () => compactSummary),
  );
  const legacy = boundedLegacyCollaborationSnapshot(
    [],
    Array.from({ length: 40 }, () => legacySummary),
  );

  assert.isAtMost(
    NodeBuffer.Buffer.byteLength(JSON.stringify(compact), "utf8") + 512,
    VM_AGENT_COLLABORATION_SNAPSHOT_MAX_BYTES + 512,
  );
  assert.isAtMost(
    NodeBuffer.Buffer.byteLength(JSON.stringify(legacy), "utf8") + 512,
    VM_AGENT_COLLABORATION_SNAPSHOT_MAX_BYTES + 512,
  );
  assert.isTrue(compact.hasMoreAgents);
  assert.isTrue(compact.hasMoreDelegations);
  assert.isAbove(compact.delegations.length, 0);
  assert.isTrue(legacy.hasMoreDelegations);
  assert.isAbove(legacy.delegations.length, 0);
});

it("preserves legacy subscribe and 200-message detail defaults until a client opts in", () => {
  assert.strictEqual(collaborationSubscriptionMode(undefined), "legacy");
  assert.strictEqual(collaborationSubscriptionMode(true), "compact");
  assert.strictEqual(delegationDetailMessageLimit(undefined), 200);
  assert.strictEqual(delegationDetailMessageLimit(true), 40);
});

it("uses the 501st prioritized row as a truncation sentinel", () => {
  const rows = Array.from({ length: VM_AGENT_COLLABORATION_LIST_LIMIT + 1 }, (_, index) => index);
  const page = collaborationSnapshotPage(rows);

  assert.lengthOf(page.rows, VM_AGENT_COLLABORATION_LIST_LIMIT);
  assert.isTrue(page.hasMore);
  assert.strictEqual(page.rows[0], 0);
  assert.strictEqual(page.rows.at(-1), VM_AGENT_COLLABORATION_LIST_LIMIT - 1);
});

for (const ownership of ["worker", "legacy-owned", "legacy-unrelated"] as const) {
  it.effect(
    `cancels ${ownership} delegation without taking ownership of unrelated main-chat work`,
    () => {
      const mainThreadId = ThreadId.make("target-main");
      const workerThreadId = ThreadId.make("isolated-worker");
      const turnId = TurnId.make("target-active-turn");
      let delegation: VmAgentDelegation = {
        ...makeDelegation(),
        status: "running",
        completedAt: null,
        target: { kind: "agent", vmAgentId: agentId },
        targetVmAgentId: agentId,
        workerThreadId: ownership === "worker" ? workerThreadId : null,
      };
      const commands: OrchestrationCommand[] = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(VmAgentStore)({
          getById: () => Effect.succeed(Option.some({ threadId: mainThreadId } as never)),
        }),
        Layer.mock(VmAgentCollaborationStore)({
          getById: () => Effect.succeed(Option.some(delegation)),
          getByWorkerThreadId: (id) =>
            Effect.succeed(
              id === delegation.workerThreadId ? Option.some(delegation) : Option.none(),
            ),
          cancel: () =>
            Effect.sync(() => {
              delegation = { ...delegation, status: "cancelled" };
            }),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(
              Option.some({
                session: { activeTurnId: turnId },
                latestTurn: { state: "running", turnId },
              } as never),
            ),
          getActiveTurnDelegation: () =>
            Effect.succeed(
              ownership === "legacy-owned"
                ? Option.some({ delegationId: delegation.delegationId })
                : Option.none(),
            ),
        }),
        Layer.mock(ThreadWorkObligationRepository)({}),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return { sequence: 1 };
            }),
        }),
      );
      return Effect.gen(function* () {
        const service = yield* VmAgentCollaboration;
        assert.strictEqual(
          Option.isSome(yield* service.activeDelegationForThread(mainThreadId)),
          ownership === "legacy-owned",
        );
        if (ownership === "worker") {
          assert.isTrue(Option.isSome(yield* service.activeDelegationForThread(workerThreadId)));
        }
        yield* service.cancel({ kind: "user" }, delegation.delegationId);
        assert.strictEqual(delegation.status, "cancelled");
        assert.strictEqual(commands.length, ownership === "legacy-unrelated" ? 0 : 1);
        if (ownership !== "legacy-unrelated") {
          const command = commands[0];
          assert.strictEqual(command?.type, "thread.turn.interrupt");
          if (command?.type === "thread.turn.interrupt") {
            assert.strictEqual(
              command.threadId,
              ownership === "worker" ? workerThreadId : mainThreadId,
            );
          }
        }
      }).pipe(Effect.provide(VmAgentCollaborationLive.pipe(Layer.provide(dependencies))));
    },
  );
}

/**
 * Delegated work whose prompt was already posted, with the work row that
 * delivers it. `order` is what cancelling it did.
 */
const makePostedDelegation = (input: {
  readonly chat: "worker" | "legacy-main";
  readonly row: Pick<ThreadWorkObligation, "state" | "blockedReason"> | null;
  /** The scheduler claims the run and posts its prompt just before the cancel is stored. */
  readonly postedMeanwhile?: boolean;
  readonly activeTurn?: boolean;
  readonly withdrawalFails?: boolean;
  /** Refused because the prompt is already being handed to the provider. */
  readonly withdrawalRefused?: boolean;
}) => {
  const runId = VmAgentTaskRunId.make("run-posted-delegation");
  const threadId = ThreadId.make(`${input.chat}-chat`);
  const order: string[] = [];
  const state = {
    row: input.row,
    delegation: {
      ...makeDelegation(),
      status: "running",
      completedAt: null,
      runId: input.postedMeanwhile ? null : runId,
      target: { kind: "agent", vmAgentId: agentId },
      targetVmAgentId: agentId,
      workerThreadId: input.chat === "worker" ? threadId : null,
    } as VmAgentDelegation,
  };
  const layer = VmAgentCollaborationLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(VmAgentStore)({
          getById: () => Effect.succeed(Option.some({ threadId } as never)),
        }),
        Layer.mock(VmAgentCollaborationStore)({
          getById: () => Effect.sync(() => Option.some(state.delegation)),
          cancel: () =>
            Effect.sync(() => {
              order.push("cancel");
              if (input.postedMeanwhile) state.row = HELD;
              state.delegation = { ...state.delegation, runId, status: "cancelled" };
            }),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(
              Option.some({
                session: { activeTurnId: input.activeTurn ? "turn-active" : null },
                latestTurn: null,
              } as never),
            ),
          getActiveTurnDelegation: () => Effect.succeed(Option.none()),
        }),
        Layer.mock(ThreadWorkObligationRepository)({
          getByKey: (key) =>
            Effect.sync(() => {
              assert.strictEqual(key.threadId, threadId);
              return Option.fromNullOr(state.row as ThreadWorkObligation | null);
            }),
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.suspend(() => {
              order.push(command.type);
              if (command.type === "thread.queued-message.remove") {
                assert.strictEqual(command.threadId, threadId);
                assert.strictEqual(command.messageId, `vm-task:${runId}`);
                if (input.withdrawalFails || input.withdrawalRefused) {
                  return Effect.fail(
                    input.withdrawalFails
                      ? new PersistenceSqlError({ operation: "test", detail: "busy" })
                      : new OrchestrationCommandInvariantError({
                          commandType: command.type,
                          detail: "This message is already being sent or has been delivered.",
                        }),
                  );
                }
                state.row = { state: "cancelled", blockedReason: QUEUED_MESSAGE_REMOVED_REASON };
              }
              return Effect.succeed({ sequence: order.length });
            }),
        }),
      ),
    ),
  );
  const cancel = Effect.flatMap(VmAgentCollaboration, (service) =>
    service.cancel({ kind: "user" }, state.delegation.delegationId),
  );
  return { layer, order, state, cancel };
};

const HELD = { state: "pending", blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON } as const;

it.effect("withdraws the held prompt of delegated work before cancelling it", () => {
  const { layer, order, state, cancel } = makePostedDelegation({ chat: "worker", row: HELD });
  return Effect.gen(function* () {
    const receipt = yield* cancel;
    assert.strictEqual(receipt.status, "cancelled");
    assert.deepStrictEqual(order, ["thread.queued-message.remove", "cancel"]);
    assert.strictEqual(state.row?.blockedReason, QUEUED_MESSAGE_REMOVED_REASON);
  }).pipe(Effect.provide(layer));
});

it.effect("withdraws a prompt that was posted while its delegated work was being cancelled", () => {
  const { layer, order, cancel } = makePostedDelegation({
    chat: "worker",
    row: null,
    postedMeanwhile: true,
  });
  return Effect.gen(function* () {
    yield* cancel;
    assert.deepStrictEqual(order, ["cancel", "thread.queued-message.remove"]);
  }).pipe(Effect.provide(layer));
});

it.effect("only interrupts cancelled work whose prompt the provider already has", () => {
  const { layer, order, cancel } = makePostedDelegation({
    chat: "worker",
    row: { state: "completed", blockedReason: null },
    activeTurn: true,
  });
  return Effect.gen(function* () {
    yield* cancel;
    assert.deepStrictEqual(order, ["cancel", "thread.turn.interrupt"]);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "cancels work whose prompt is being sent without interrupting a turn it cannot name",
  () => {
    const { layer, order, state, cancel } = makePostedDelegation({
      chat: "worker",
      row: { state: "executing", blockedReason: null },
      withdrawalRefused: true,
    });
    return Effect.gen(function* () {
      const receipt = yield* cancel;
      assert.strictEqual(receipt.status, "cancelled");
      // The scheduler interrupts it once its turn is known.
      assert.deepStrictEqual(order, [
        "thread.queued-message.remove",
        "cancel",
        "thread.queued-message.remove",
      ]);
      assert.strictEqual(state.row?.state, "executing");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("withdraws a held prompt from a main chat without interrupting its own turn", () => {
  const { layer, order, cancel } = makePostedDelegation({
    chat: "legacy-main",
    row: HELD,
    activeTurn: true,
  });
  return Effect.gen(function* () {
    yield* cancel;
    assert.deepStrictEqual(order, ["thread.queued-message.remove", "cancel"]);
  }).pipe(Effect.provide(layer));
});

it.effect("keeps delegated work cancellable when its prompt could not be withdrawn", () => {
  const { layer, order, state, cancel } = makePostedDelegation({
    chat: "worker",
    row: HELD,
    withdrawalFails: true,
  });
  return Effect.gen(function* () {
    const error = yield* Effect.flip(cancel);
    assert.strictEqual(error._tag, "VmAgentCollaborationOperationError");
    assert.include(error.message, "withdrawing the queued prompt");
    assert.deepStrictEqual(order, ["thread.queued-message.remove"]);
    assert.strictEqual(state.delegation.status, "running");
  }).pipe(Effect.provide(layer));
});
