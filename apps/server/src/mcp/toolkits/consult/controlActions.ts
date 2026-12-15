import {
  ApprovalRequestId,
  CommandId,
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  type OrchestrationThreadActivity,
  type OrchestrationThreadShell,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type ThreadId,
} from "@t3tools/contracts";
import { parseContactChangeRequest } from "@t3tools/shared/contactChangeRequest";
import { parseCredentialRequest } from "@t3tools/shared/credentialRequest";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { isAgentBuilderThreadId } from "@t3tools/shared/vmAgents";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  type ConsultActor,
  consultResult,
  DELEGATION_WORKER_THREAD_PREFIX,
  failed,
  readConsultShell,
} from "./context.ts";
import {
  type ConsultPendingApproval,
  type ConsultPendingUserInput,
  type ConsultPendingUserInputQuestion,
  WorkspaceConsultInvalidInputError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultRefusedError,
  type WorkspaceConsultInput,
} from "./types.ts";

const isVibeBackgroundThreadId = (threadId: string): boolean =>
  isVibeWorkerThreadId(threadId) ||
  isVibeReviewThreadId(threadId) ||
  isVibeAdvisorThreadId(threadId) ||
  isVibeReleaseThreadId(threadId) ||
  isVibeDeployThreadId(threadId);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export interface PendingUserInputWithPayload {
  readonly summary: ConsultPendingUserInput;
  readonly payload: Record<string, unknown>;
}

/**
 * Derives currently open approval requests from a thread's projected activities,
 * oldest first.
 */
export function pendingApprovalsFromActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity> = [],
): ReadonlyArray<ConsultPendingApproval> {
  const resolved = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "approval.resolved") continue;
    const payload = asRecord(activity.payload);
    if (typeof payload?.requestId === "string") {
      resolved.add(payload.requestId);
    }
  }
  const seen = new Set<string>();
  const pending: Array<ConsultPendingApproval> = [];
  for (const activity of activities) {
    if (activity.kind !== "approval.requested") continue;
    const payload = asRecord(activity.payload);
    const requestId = payload?.requestId;
    if (typeof requestId !== "string" || resolved.has(requestId) || seen.has(requestId)) {
      continue;
    }
    seen.add(requestId);
    const requestKind = typeof payload?.requestKind === "string" ? payload.requestKind : undefined;
    const detail = typeof payload?.detail === "string" ? payload.detail : undefined;
    pending.push({
      requestId: ApprovalRequestId.make(requestId),
      ...(requestKind ? { requestKind } : {}),
      ...(detail ? { detail } : {}),
      createdAt: activity.createdAt,
    });
  }
  return pending;
}

/**
 * Derives currently open user-input requests from a thread's projected activities,
 * oldest first, along with their raw payload for safety checks.
 */
export function pendingUserInputsFromActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity> = [],
): ReadonlyArray<PendingUserInputWithPayload> {
  const resolved = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "user-input.resolved") continue;
    const payload = asRecord(activity.payload);
    if (typeof payload?.requestId === "string") {
      resolved.add(payload.requestId);
    }
  }
  const seen = new Set<string>();
  const pending: Array<PendingUserInputWithPayload> = [];
  for (const activity of activities) {
    if (activity.kind !== "user-input.requested") continue;
    const payload = asRecord(activity.payload);
    const requestId = payload?.requestId;
    if (
      payload === null ||
      typeof requestId !== "string" ||
      resolved.has(requestId) ||
      seen.has(requestId)
    ) {
      continue;
    }
    seen.add(requestId);
    const rawQuestions = Array.isArray(payload.questions) ? payload.questions : [];
    const questions: Array<ConsultPendingUserInputQuestion> = [];
    for (const raw of rawQuestions) {
      const record = asRecord(raw);
      if (!record || typeof record.id !== "string") continue;
      const question =
        typeof record.question === "string" && record.question.trim()
          ? record.question.trim()
          : typeof record.header === "string"
            ? record.header.trim()
            : "";
      const options = Array.isArray(record.options)
        ? record.options.flatMap((opt) => {
            const optRecord = asRecord(opt);
            return typeof optRecord?.label === "string" ? [optRecord.label] : [];
          })
        : [];
      questions.push({
        id: record.id,
        question,
        ...(options.length > 0 ? { options } : {}),
      });
    }
    pending.push({
      summary: {
        requestId: ApprovalRequestId.make(requestId),
        questions,
        createdAt: activity.createdAt,
      },
      payload,
    });
  }
  return pending;
}

const assertFullAccessOwnerCaller = (
  actor: ConsultActor,
  threads: ReadonlyArray<OrchestrationThreadShell>,
): Effect.Effect<void, WorkspaceConsultRefusedError> => {
  const rawCallerThreadId =
    actor.kind === "remote"
      ? (parseRemoteThreadId(actor.threadId)?.threadId ?? actor.threadId)
      : actor.threadId;
  if (
    isVibeBackgroundThreadId(rawCallerThreadId) ||
    rawCallerThreadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX) ||
    (actor.kind === "remote" && actor.upstream.delegated)
  ) {
    return Effect.fail(
      new WorkspaceConsultRefusedError({
        reason:
          "Vibe background threads and delegated workers cannot change another thread's access mode or answer approvals/questions.",
      }),
    );
  }
  const callerRuntimeMode =
    actor.kind === "remote"
      ? actor.runtimeMode
      : threads.find((thread) => thread.id === actor.threadId)?.runtimeMode;
  if (callerRuntimeMode !== "full-access") {
    return Effect.fail(
      new WorkspaceConsultRefusedError({
        reason:
          "Only a Full Access chat may change another thread's access mode or respond to its pending approvals/questions.",
      }),
    );
  }
  return Effect.void;
};

const requireControlTarget = (
  threads: ReadonlyArray<OrchestrationThreadShell>,
  threadId: ThreadId,
): Effect.Effect<
  OrchestrationThreadShell,
  WorkspaceConsultNotFoundError | WorkspaceConsultRefusedError
> => {
  const target = threads.find((thread) => thread.id === threadId);
  if (!target || target.archivedAt !== null) {
    return Effect.fail(new WorkspaceConsultNotFoundError({ kind: "conversation", id: threadId }));
  }
  if (
    isOrchestratorThreadId(target.id) ||
    isAgentBuilderThreadId(target.id) ||
    target.id.startsWith(DELEGATION_WORKER_THREAD_PREFIX)
  ) {
    return Effect.fail(
      new WorkspaceConsultRefusedError({
        reason:
          "Internal orchestrator, Agent Builder, and delegated worker threads cannot be modified here.",
      }),
    );
  }
  return Effect.succeed(target);
};

const approvePendingOnThread = Effect.fn("WorkspaceConsult.approvePendingOnThread")(function* (
  threadId: ThreadId,
  decision: ProviderApprovalDecision,
  onlyRequestId?: ApprovalRequestId,
) {
  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const detail = yield* projection
    .getThreadDetailById(threadId, { messageLimit: 0, activityLimit: 200 })
    .pipe(Effect.mapError(failed("reading pending approvals")));
  if (Option.isNone(detail)) return [] as ReadonlyArray<ApprovalRequestId>;
  const pending = pendingApprovalsFromActivities(detail.value.activities).filter((entry) =>
    onlyRequestId === undefined ? true : entry.requestId === onlyRequestId,
  );
  const resolvedIds: Array<ApprovalRequestId> = [];
  for (const entry of pending) {
    const commandId = CommandId.make(
      `consult-approval:${yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed("generating a command id")))}`,
    );
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* engine
      .dispatch({
        type: "thread.approval.respond",
        commandId,
        threadId,
        requestId: entry.requestId,
        decision,
        createdAt,
      })
      .pipe(Effect.mapError(failed("responding to approval request")));
    resolvedIds.push(entry.requestId);
  }
  return resolvedIds;
});

export const handleSetRuntimeMode = Effect.fn("WorkspaceConsult.setRuntimeMode")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  if (input.threadId === undefined) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "threadId",
    });
  }
  if (input.runtimeMode === undefined) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "runtimeMode",
    });
  }
  const shell = yield* readConsultShell;
  yield* assertFullAccessOwnerCaller(actor, shell.threads);
  const target = yield* requireControlTarget(shell.threads, input.threadId);
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;

  const resolvedApprovals =
    input.runtimeMode === "full-access"
      ? yield* approvePendingOnThread(target.id, "acceptForSession")
      : [];

  if (target.runtimeMode !== input.runtimeMode) {
    yield* engine
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(
          `consult-runtime-mode:${yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed("generating a command id")))}`,
        ),
        threadId: target.id,
        runtimeMode: input.runtimeMode,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      })
      .pipe(Effect.mapError(failed("updating thread access mode")));
  }

  return consultResult({
    action: "set_runtime_mode",
    threadId: target.id,
    runtimeMode: input.runtimeMode,
    ...(resolvedApprovals.length > 0 ? { resolvedRequestIds: resolvedApprovals } : {}),
    status:
      resolvedApprovals.length > 0
        ? `Set "${target.title}" to ${input.runtimeMode} and approved ${resolvedApprovals.length} pending request(s).`
        : target.runtimeMode === input.runtimeMode
          ? `"${target.title}" is already in ${input.runtimeMode}.`
          : `Set "${target.title}" from ${target.runtimeMode} to ${input.runtimeMode}.`,
  });
});

export const handleRespondApproval = Effect.fn("WorkspaceConsult.respondApproval")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  if (input.threadId === undefined) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "threadId",
    });
  }
  const shell = yield* readConsultShell;
  yield* assertFullAccessOwnerCaller(actor, shell.threads);
  const target = yield* requireControlTarget(shell.threads, input.threadId);
  const decision: ProviderApprovalDecision = input.decision ?? "acceptForSession";
  const resolvedIds = yield* approvePendingOnThread(target.id, decision, input.requestId);
  if (resolvedIds.length === 0) {
    return consultResult({
      action: "respond_approval",
      threadId: target.id,
      status:
        input.requestId !== undefined
          ? `No open approval request matching ${input.requestId} on "${target.title}".`
          : `No open approval requests on "${target.title}".`,
    });
  }
  return consultResult({
    action: "respond_approval",
    threadId: target.id,
    resolvedRequestIds: resolvedIds,
    status: `Sent "${decision}" for ${resolvedIds.length} pending approval request(s) on "${target.title}".`,
  });
});

export const handleRespondUserInput = Effect.fn("WorkspaceConsult.respondUserInput")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
) {
  if (input.threadId === undefined) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "threadId",
    });
  }
  if (
    input.answers === undefined &&
    input.answerText === undefined &&
    input.optionIndex === undefined
  ) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "answers, answerText, or optionIndex",
    });
  }
  const shell = yield* readConsultShell;
  yield* assertFullAccessOwnerCaller(actor, shell.threads);
  const target = yield* requireControlTarget(shell.threads, input.threadId);
  const projection = yield* ProjectionSnapshotQuery;
  const detail = yield* projection
    .getThreadDetailById(target.id, { messageLimit: 0, activityLimit: 200 })
    .pipe(Effect.mapError(failed("reading pending user input requests")));
  if (Option.isNone(detail)) {
    return yield* new WorkspaceConsultNotFoundError({ kind: "conversation", id: target.id });
  }
  const open = pendingUserInputsFromActivities(detail.value.activities);
  const chosen =
    input.requestId !== undefined
      ? open.find((entry) => entry.summary.requestId === input.requestId)
      : open.length === 1
        ? open[0]
        : undefined;
  if (!chosen) {
    if (open.length === 0) {
      return consultResult({
        action: "respond_user_input",
        threadId: target.id,
        status: `No open question cards on "${target.title}".`,
      });
    }
    return yield* new WorkspaceConsultRefusedError({
      reason:
        input.requestId !== undefined
          ? `No open question matching requestId "${input.requestId}". Open requests: ${open.map((entry) => entry.summary.requestId).join(", ")}.`
          : `Multiple open question cards exist on "${target.title}"; pass requestId (${open.map((entry) => entry.summary.requestId).join(", ")}).`,
    });
  }
  if (
    parseCredentialRequest(chosen.payload) !== null ||
    parseContactChangeRequest(chosen.payload) !== null ||
    chosen.payload.credentialRequest != null ||
    chosen.payload.contactChangeRequest != null
  ) {
    return yield* new WorkspaceConsultRefusedError({
      reason:
        "Credential and Contacts confirmation cards can only be answered directly by the person in the UI.",
    });
  }
  let answers: ProviderUserInputAnswers;
  if (input.answers !== undefined) {
    answers = input.answers;
  } else {
    const questions = chosen.summary.questions;
    if (questions.length !== 1) {
      return yield* new WorkspaceConsultRefusedError({
        reason: `This card has ${questions.length} questions; pass explicit "answers" keyed by question id (${questions.map((q) => q.id).join(", ")}).`,
      });
    }
    const question = questions[0]!;
    if (input.optionIndex !== undefined) {
      const idx = Math.trunc(input.optionIndex) - 1;
      const options = question.options ?? [];
      if (idx < 0 || idx >= options.length) {
        return yield* new WorkspaceConsultRefusedError({
          reason: `optionIndex ${input.optionIndex} is out of range (1..${options.length}).`,
        });
      }
      answers = { [question.id]: options[idx]! };
    } else {
      answers = { [question.id]: input.answerText! };
    }
  }
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  yield* engine
    .dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make(
        `consult-user-input:${yield* crypto.randomUUIDv4.pipe(Effect.mapError(failed("generating a command id")))}`,
      ),
      threadId: target.id,
      requestId: chosen.summary.requestId,
      answers,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    })
    .pipe(Effect.mapError(failed("responding to user input request")));

  return consultResult({
    action: "respond_user_input",
    threadId: target.id,
    resolvedRequestIds: [chosen.summary.requestId],
    status: `Answered pending question card ${chosen.summary.requestId} on "${target.title}".`,
  });
});
