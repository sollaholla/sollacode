import {
  type OrchestrationThreadSlotWait,
  ProviderInstanceId,
  SLOT_WAIT_MAX_HOLDERS,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { VM_AGENT_TASK_MESSAGE_ID_PREFIX } from "@t3tools/shared/automaticMessages";
import { isBrowserTabCleanupMessageId } from "@t3tools/shared/browserTabCleanup";
import { isResponseRequestNudgeMessageId } from "@t3tools/shared/responseApprovalPrompt";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type {
  ThreadWorkKind,
  ThreadWorkObligation,
  ThreadWorkObligationRepositoryShape,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import type {
  RuntimeLeaseRegistryShape,
  ThreadRuntimePhase,
} from "../../../provider/Services/RuntimeLeaseRegistry.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  isSyntheticAgentLoopUserMessage,
} from "../../agentModeContinuation.ts";
import type {
  ThreadWorkExecutionOutcome,
  ThreadWorkSchedulerShape,
} from "../../Services/ThreadWorkScheduler.ts";

// Sized for the real workflow: several long-running agent threads plus their
// side chats, concurrently, on one provider.
export const DEFAULT_MAX_GLOBAL = 12;
export const DEFAULT_MAX_PER_PROVIDER = 6;
export const DEFAULT_MAX_RECOVERY_PER_PROVIDER = 2;
export const DEFAULT_WINDOW_SIZE = 256;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_CLAIM_LEASE_MS = 60_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_METRICS_INTERVAL_MS = 5_000;
export const PROVIDER_RETRY_BACKOFF_CAP_MS = 15_000;
export const TERMINAL_RETENTION_DAYS = 7;
export const THREAD_WORK_KINDS: ReadonlyArray<ThreadWorkKind> = [
  "agent-continuation",
  "startup-resume",
  "authentication-resume",
  "provider-retry",
  "active-turn-recovery",
];

export interface ThreadWorkSchedulerLiveOptions {
  readonly maxGlobal?: number;
  readonly maxPerProvider?: number;
  readonly maxRecoveryPerProvider?: number;
  readonly windowSize?: number;
  readonly pollIntervalMs?: number;
  readonly claimLeaseMs?: number;
  readonly heartbeatIntervalMs?: number;
}

export interface ParkedAdmission {
  readonly obligationId: string;
  readonly reservationAttempt: number;
  readonly providerKey: string;
  readonly recovery: boolean;
  /** Whether it takes up a place under the concurrency caps. See {@link isCapacityExempt}. */
  readonly capped: boolean;
}

export interface AdmissionState {
  readonly activeGlobal: number;
  readonly activeByProvider: ReadonlyMap<string, number>;
  readonly activeRecoveryByProvider: ReadonlyMap<string, number>;
  readonly activeThreads: ReadonlySet<ThreadId>;
  /**
   * Threads whose obligation is still executing but is blocked on a human —
   * an unanswered question or approval. Their concurrency counts are given
   * back while they wait; they stay in {@link activeThreads} so a second
   * obligation for the same thread still cannot start behind their back.
   */
  readonly parkedThreads: ReadonlyMap<string, ParkedAdmission>;
  /** Provider/recovery shape of each admitted thread, so parking can give
   *  back exactly what was taken without the caller restating it. */
  readonly activeAdmissions: ReadonlyMap<string, ParkedAdmission>;
}

export interface Admission {
  readonly obligationId: string;
  readonly reservationAttempt: number;
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly recovery: boolean;
}

export interface ActiveRuntimeObservation {
  readonly obligationId: string;
  readonly attempt: number;
  readonly activeTurnId: TurnId | null;
  readonly phase: ThreadRuntimePhase;
  /**
   * When runtime ingestion last reported ANY provider event for this thread.
   * Long tool calls emit only 30s progress heartbeats that never touch the
   * projected shell, so this in-memory stamp is the only liveness signal the
   * silence watchdog can consult before declaring the feed dead.
   */
  readonly lastObservedAtMs: number;
}

export const emptyAdmissionState = (): AdmissionState => ({
  activeGlobal: 0,
  activeByProvider: new Map(),
  activeRecoveryByProvider: new Map(),
  activeThreads: new Set(),
  parkedThreads: new Map(),
  activeAdmissions: new Map(),
});

// The narrow recovery throttle exists for authentication retries, which can
// storm without doing useful work. Startup resumes are full agent turns: if
// they occupy this two-slot throttle for their whole lifetime, every later
// thread remains stuck on "Auto-resuming thread..." until one long task ends.
// Work that was already running before the restart is not capped either: see
// `isCapacityExempt`.
export const recoveryKind = (kind: ThreadWorkKind): boolean => kind === "authentication-resume";

// Explicit sends, Vibe board prompts, and immediate post-turn follow-ups
// (user-card nudges and browser-tab cleanup) must not wait for unrelated,
// potentially hours-long turns. They still own a per-thread lease.
//
// Vibe prompts (`vibe:`) have their own bound: Builder, Reviewer, Advisor and
// Release chats only run while their item holds one of its board's Max
// concurrent agents slots, and deploy, intake, tag and steer chats are one-off
// board work. Capping them here as well held every new Vibe chat on a bare
// "Queued" whenever six long Vibe turns ran on one provider, however much
// usage it had left (2026-12-16: waits of 2–6 minutes per chat, and a typed
// message queued behind one of them waited 16 minutes). Scheduled VM-agent
// task runs (`vm-task:`) fire unattended on timers and keep the cap.
export const isUserDelivery = (obligation: ThreadWorkObligation): boolean => {
  if (obligation.kind !== "active-turn-recovery") return false;
  const messageId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
  return (
    messageId !== null &&
    !messageId.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX) &&
    (isResponseRequestNudgeMessageId(messageId) ||
      isBrowserTabCleanupMessageId(messageId) ||
      !isSyntheticAgentLoopUserMessage({ role: "user", id: messageId }))
  );
};

interface AdmissionCaps {
  readonly maxGlobal: number;
  readonly maxPerProvider: number;
}

/**
 * Work the concurrency caps never hold back. Besides explicit deliveries, that
 * is every turn a restart cut off: they all ran side by side before it, and
 * held to the caps the last ones waited behind hours-long turns (2026-12-22: a
 * chat resumed more than two hours after an update).
 *
 * It takes up no place under the caps either. When it did, a few long Vibe and
 * resumed turns filled every place, and scheduled tasks waited for a "slot" on
 * an account that had plenty of room.
 */
export const isCapacityExempt = (obligation: ThreadWorkObligation): boolean =>
  obligation.kind === "startup-resume" || isUserDelivery(obligation);

/** The admissions taking up a place under the caps. Chats parked on a question gave theirs back. */
function* cappedAdmissions(state: AdmissionState) {
  for (const entry of state.activeAdmissions) {
    if (entry[1].capped && !state.parkedThreads.has(entry[0])) yield entry;
  }
}

/**
 * The concurrency cap that keeps this obligation from being admitted, or null
 * when neither does. With both reached it is the provider's: a slot freed on
 * another provider would not help.
 */
const reachedCap = (
  state: AdmissionState,
  obligation: ThreadWorkObligation,
  caps: AdmissionCaps,
): "provider" | "global" | null => {
  if (isCapacityExempt(obligation)) return null;
  const holders = [...cappedAdmissions(state)];
  const providerKey = String(obligation.providerInstanceId);
  const heldOnProvider = holders.filter(([, admission]) => admission.providerKey === providerKey);
  if (heldOnProvider.length >= caps.maxPerProvider) return "provider";
  return holders.length >= caps.maxGlobal ? "global" : null;
};

/**
 * Which cap refuses this obligation and the chats filling it, for the person
 * to read; null when neither does. Admission asks the same {@link reachedCap}, so
 * the two cannot disagree. Chats parked on a question gave their slot back, so
 * they are not among the holders.
 */
export const describeSlotWait = (
  state: AdmissionState,
  obligation: ThreadWorkObligation,
  caps: AdmissionCaps,
): OrchestrationThreadSlotWait | null => {
  const scope = reachedCap(state, obligation, caps);
  if (scope === null) return null;
  const providerKey = String(obligation.providerInstanceId);
  const holders: Array<ThreadId> = [];
  for (const [threadKey, admission] of cappedAdmissions(state)) {
    if (threadKey === String(obligation.threadId)) continue;
    if (scope === "provider" && admission.providerKey !== providerKey) continue;
    holders.push(ThreadId.make(threadKey));
  }
  return {
    scope,
    limit: scope === "provider" ? caps.maxPerProvider : caps.maxGlobal,
    holderCount: holders.length,
    providerInstanceId: scope === "provider" ? obligation.providerInstanceId : null,
    holderThreadIds: holders.slice(0, SLOT_WAIT_MAX_HOLDERS),
  };
};

export const runtimePhase = (kind: ThreadWorkKind) =>
  kind === "provider-retry" ? ("provider-retrying" as const) : ("provider-running" as const);

export const schedulerPriority = (kind: ThreadWorkKind): number => {
  switch (kind) {
    case "active-turn-recovery":
      return 1;
    case "authentication-resume":
    case "provider-retry":
      return 2;
    case "agent-continuation":
      return 3;
    case "startup-resume":
      return 4;
  }
};

export const outcomeTransition = (outcome: ThreadWorkExecutionOutcome) => {
  switch (outcome.state) {
    case "completed":
      return {
        state: "completed" as const,
        nextAttemptAt: null,
        blockedReason: null,
      };
    case "cancelled":
      return {
        state: "cancelled" as const,
        nextAttemptAt: null,
        blockedReason: outcome.reason,
      };
    case "sleeping":
      return {
        state: "sleeping" as const,
        nextAttemptAt: outcome.nextAttemptAt,
        blockedReason: outcome.reason,
      };
    case "blocked-authentication":
      return {
        state: "blocked-authentication" as const,
        nextAttemptAt: null,
        blockedReason: outcome.reason,
      };
    case "waiting-approval":
    case "waiting-user-input":
      return {
        state: outcome.state,
        nextAttemptAt: null,
        blockedReason: outcome.reason,
      };
  }
};

export function makeAdmissionController(deps: {
  readonly admissions: Ref.Ref<AdmissionState>;
  readonly runtimeObservations: Ref.Ref<ReadonlyMap<ThreadId, ActiveRuntimeObservation>>;
  readonly obligations: ThreadWorkObligationRepositoryShape;
  readonly runtimeLeases: RuntimeLeaseRegistryShape;
  readonly maxGlobal: number;
  readonly maxPerProvider: number;
  readonly maxRecoveryPerProvider: number;
  readonly wake: ThreadWorkSchedulerShape["wake"];
}) {
  const {
    admissions,
    runtimeObservations,
    obligations,
    runtimeLeases,
    maxGlobal,
    maxPerProvider,
    maxRecoveryPerProvider,
    wake,
  } = deps;

  const tryReserve = (obligation: ThreadWorkObligation) =>
    Ref.modify(admissions, (current) => {
      const providerKey = String(obligation.providerInstanceId);
      const activeForProvider = current.activeByProvider.get(providerKey) ?? 0;
      const activeRecoveryForProvider = current.activeRecoveryByProvider.get(providerKey) ?? 0;
      const recovery = recoveryKind(obligation.kind);
      if (
        reachedCap(current, obligation, { maxGlobal, maxPerProvider }) !== null ||
        (recovery && activeRecoveryForProvider >= maxRecoveryPerProvider) ||
        current.activeThreads.has(obligation.threadId)
      ) {
        return [Option.none<Admission>(), current] as const;
      }

      const activeByProvider = new Map(current.activeByProvider);
      activeByProvider.set(providerKey, activeForProvider + 1);
      const activeRecoveryByProvider = new Map(current.activeRecoveryByProvider);
      if (recovery) {
        activeRecoveryByProvider.set(providerKey, activeRecoveryForProvider + 1);
      }
      const activeThreads = new Set(current.activeThreads);
      activeThreads.add(obligation.threadId);
      const activeAdmissions = new Map(current.activeAdmissions);
      activeAdmissions.set(String(obligation.threadId), {
        obligationId: obligation.obligationId,
        reservationAttempt: obligation.attempt,
        providerKey,
        recovery,
        capped: !isCapacityExempt(obligation),
      });
      return [
        Option.some({
          obligationId: obligation.obligationId,
          reservationAttempt: obligation.attempt,
          threadId: obligation.threadId,
          providerInstanceId: obligation.providerInstanceId,
          recovery,
        }),
        {
          activeGlobal: current.activeGlobal + 1,
          activeByProvider,
          activeRecoveryByProvider,
          activeThreads,
          parkedThreads: current.parkedThreads,
          activeAdmissions,
        },
      ] as const;
    });

  const releaseAdmission = (admission: Admission) =>
    Ref.update(admissions, (current) => {
      const threadKey = String(admission.threadId);
      const ownedAdmission = current.activeAdmissions.get(threadKey);
      // Reconciliation can release an orphan while its old supervisor fiber
      // is still unwinding. Fence that stale finalizer from decrementing the
      // counters of a replacement admission for the same thread.
      if (
        ownedAdmission?.obligationId !== admission.obligationId ||
        ownedAdmission.reservationAttempt !== admission.reservationAttempt
      ) {
        return current;
      }
      const providerKey = String(admission.providerInstanceId);
      // A parked admission already gave its counts back. Decrementing again
      // here would drift them below the real number of running obligations
      // and silently raise the effective concurrency cap.
      const parkedThreads = new Map(current.parkedThreads);
      const activeAdmissions = new Map(current.activeAdmissions);
      activeAdmissions.delete(threadKey);
      if (parkedThreads.delete(threadKey)) {
        const activeThreads = new Set(current.activeThreads);
        activeThreads.delete(admission.threadId);
        return { ...current, activeThreads, parkedThreads, activeAdmissions };
      }
      const activeByProvider = new Map(current.activeByProvider);
      const nextProviderCount = Math.max(0, (activeByProvider.get(providerKey) ?? 1) - 1);
      if (nextProviderCount === 0) activeByProvider.delete(providerKey);
      else activeByProvider.set(providerKey, nextProviderCount);

      const activeRecoveryByProvider = new Map(current.activeRecoveryByProvider);
      if (admission.recovery) {
        const nextRecoveryCount = Math.max(0, (activeRecoveryByProvider.get(providerKey) ?? 1) - 1);
        if (nextRecoveryCount === 0) activeRecoveryByProvider.delete(providerKey);
        else activeRecoveryByProvider.set(providerKey, nextRecoveryCount);
      }

      const activeThreads = new Set(current.activeThreads);
      activeThreads.delete(admission.threadId);
      return {
        activeGlobal: Math.max(0, current.activeGlobal - 1),
        activeByProvider,
        activeRecoveryByProvider,
        activeThreads,
        parkedThreads,
        activeAdmissions,
      };
    });

  /**
   * Give a thread's concurrency slot back while it waits on a human, and
   * take it again when the answer lands.
   *
   * A turn blocked on an unanswered question is not using a provider — but
   * its obligation stays `executing` for as long as the person takes to
   * answer, because the durable `waiting-user-input` state is only
   * available to adapters that can rehydrate the callback (Claude cannot:
   * its `canUseTool` promise dies with the process). Holding the slot meant
   * a handful of unanswered questions consumed the whole per-provider
   * budget and every other thread on that provider starved in `pending`
   * with no error anywhere — reported as "the app is broken, new messages
   * time out too, but other threads are fine".
   *
   * Unparking does NOT re-check the caps: this is work that is already
   * running and must keep being supervised. The overshoot is bounded by the
   * number of questions actually on screen.
   */
  const setAdmissionParked: ThreadWorkSchedulerShape["setAdmissionParked"] = (input) =>
    Ref.update(admissions, (current) => {
      const threadKey = String(input.threadId);
      const parked = current.parkedThreads.get(threadKey);
      if (input.parked === (parked !== undefined)) return current;
      // Only a thread the scheduler currently owns has a slot to give back.
      const admission = parked ?? current.activeAdmissions.get(threadKey);
      if (admission === undefined) return current;

      const { providerKey, recovery } = admission;
      const delta = input.parked ? -1 : 1;

      const activeByProvider = new Map(current.activeByProvider);
      const nextProviderCount = Math.max(0, (activeByProvider.get(providerKey) ?? 0) + delta);
      if (nextProviderCount === 0) activeByProvider.delete(providerKey);
      else activeByProvider.set(providerKey, nextProviderCount);

      const activeRecoveryByProvider = new Map(current.activeRecoveryByProvider);
      if (recovery) {
        const nextRecovery = Math.max(0, (activeRecoveryByProvider.get(providerKey) ?? 0) + delta);
        if (nextRecovery === 0) activeRecoveryByProvider.delete(providerKey);
        else activeRecoveryByProvider.set(providerKey, nextRecovery);
      }

      const parkedThreads = new Map(current.parkedThreads);
      if (input.parked) parkedThreads.set(threadKey, admission);
      else parkedThreads.delete(threadKey);

      return {
        ...current,
        activeGlobal: Math.max(0, current.activeGlobal + delta),
        activeByProvider,
        activeRecoveryByProvider,
        parkedThreads,
      };
    }).pipe(
      // Freeing a slot is only useful if someone tries to claim it.
      Effect.andThen(input.parked ? wake() : Effect.void),
    );

  const reconcileOrphanedAdmissions = (nowMs: number) =>
    Effect.gen(function* () {
      const activeAdmissions = Array.from((yield* Ref.get(admissions)).activeAdmissions);
      yield* Effect.forEach(
        activeAdmissions,
        ([threadKey, admission]) =>
          Effect.gen(function* () {
            const threadId = ThreadId.make(threadKey);
            const liveRuntime = yield* runtimeLeases.getLive(threadId);
            if (Option.isSome(liveRuntime)) return;

            const owner = yield* obligations.getById(admission.obligationId);
            const durableLeaseExpiresAt = Option.isSome(owner)
              ? Date.parse(owner.value.leaseExpiresAt ?? "")
              : Number.NaN;
            const durableOwnerIsLive =
              Option.isSome(owner) &&
              (owner.value.state === "claimed" || owner.value.state === "executing") &&
              Number.isFinite(durableLeaseExpiresAt) &&
              durableLeaseExpiresAt > nowMs;
            if (durableOwnerIsLive) return;

            // The durable row is authoritative. A supervisor can be stranded
            // after another transaction terminalizes its obligation (for
            // example, when a completed resume turn is projected). Once its
            // runtime lease is also gone, keeping the in-memory admission can
            // only starve later user work on this thread.
            yield* releaseAdmission({
              obligationId: admission.obligationId,
              reservationAttempt: admission.reservationAttempt,
              threadId,
              providerInstanceId: ProviderInstanceId.make(admission.providerKey),
              recovery: admission.recovery,
            });
            yield* Ref.update(runtimeObservations, (current) => {
              const observation = current.get(threadId);
              if (
                observation?.obligationId !== admission.obligationId ||
                observation.attempt !== admission.reservationAttempt + 1
              ) {
                return current;
              }
              const next = new Map(current);
              next.delete(threadId);
              return next;
            });
          }),
        { concurrency: 1, discard: true },
      );
    });

  return {
    tryReserve,
    releaseAdmission,
    setAdmissionParked,
    reconcileOrphanedAdmissions,
  };
}
