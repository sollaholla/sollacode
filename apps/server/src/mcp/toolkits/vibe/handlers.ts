import {
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeSteerThreadId,
  isVibeWorkerThreadId,
  type EnvironmentId,
  NonNegativeInt,
  VIBE_REVIEW_SUMMARY_MAX_LENGTH,
  VIBE_STEER_THREAD_ID_PREFIX,
  type ModelSelection,
  ProjectId,
  type ServerProvider,
  type ThreadId,
  type VibeItem,
  type VibeItemId,
  type VibeMergeGroupedItem,
  type VibeMergeHeldItem,
} from "@t3tools/contracts";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  describeVibeMergeGroup,
  formatVibeQueuedBehindBlocker,
  isVibeItemWaiting,
  resolveVibeAllowedTags,
  validateVibeAgentTags,
  vibeActivationBlocker,
  vibeCanActivate,
  vibeItemHoldsAgentSlot,
  vibeItemIdForThread,
  vibeHostResourceBudgetCap,
  vibeHostResourceEffectiveMode,
} from "@t3tools/shared/vibe";
import { formatVibeDeviceHardwareSummary } from "../../../vibe/hostHardware.ts";
import { hasVibePriorityAllocation, isVibeSchedulePriority } from "@t3tools/shared/vibeSchedule";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HttpClient } from "effect/unstable/http";

import type { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import type { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import { describeMergeAfter } from "../../../vibe/mergeWaits.ts";
import { VibeBoards, vibeItemTargetBranch } from "../../../vibe/VibeBoards.ts";
import type { WaitTargetRequest } from "../../../vibe/waits.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { capToolCallWait, submitWorkWaitSeconds } from "../../toolWaits.ts";
import { findChat } from "../consult/findChat.ts";
import { resolveModelSwitch, summarizeProviderUsage } from "../workspace/providerUsage.ts";
import { vibeBoardOverviewReply, vibeBoardSettingsReply } from "./boardOverview.ts";
import { VibeBoardToolkit, VibeToolkit } from "./tools.ts";
import {
  type CiLookup,
  VibeToolError,
  type VibeBoardRoleModelInput,
  type VibeBoardToolAction,
  type VibeBoardToolInput,
  type VibeMergeWaitInput,
  type VibeReportDeployEtaInput,
  type VibeReportProgressInput,
  type VibeResourceLeaseInput,
  type VibeSubmitDeployResultInput,
  type VibeSubmitReleaseDecisionInput,
  type VibeSubmitReviewInput,
  type VibeSubmitWorkInput,
  type VibeVerificationInput,
} from "./types.ts";
import {
  VibeVerification,
  type VibeVerificationError,
} from "../../../vibe/verification/VibeVerification.ts";

/** Read-only Vibe board inspection actions available to Vibe role threads. */
const VIBE_ROLE_READONLY_BOARD_ACTIONS: ReadonlySet<VibeBoardToolAction> = new Set([
  "list_boards",
  "get_board",
  "get_item_detail",
  "provider_usage",
  "preview_release",
  "release_history",
]);

/** Read-only Vibe board actions that never mutate board state. */
const VIBE_READONLY_BOARD_ACTIONS: ReadonlySet<VibeBoardToolAction> = new Set([
  ...VIBE_ROLE_READONLY_BOARD_ACTIONS,
  "check_verification_config",
]);

function readOptionalMethod<T extends object, K extends keyof T>(
  target: T | null | undefined,
  key: K,
): NonNullable<T[K]> | undefined {
  if (!target) return undefined;
  try {
    const value = target[key];
    return typeof value === "function" && !Effect.isEffect(value)
      ? (value as NonNullable<T[K]>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseVibeSteerProjectIdFromThreadId(threadId: ThreadId): ProjectId | null {
  if (!isVibeSteerThreadId(threadId)) return null;
  const remainder = threadId.slice(VIBE_STEER_THREAD_ID_PREFIX.length);
  if (remainder.length === 0) return null;
  const separator = remainder.indexOf(":");
  const candidate = separator === -1 ? remainder : remainder.slice(0, separator);
  return candidate.length > 0 ? ProjectId.make(candidate) : null;
}

/** Actions a Vibe worker thread is allowed to call (read-only inspection, own durable jobs, or filing a separate follow-up bug). */
const VIBE_WORKER_ALLOWED_BOARD_ACTIONS: ReadonlySet<VibeBoardToolAction> = new Set([
  ...VIBE_ROLE_READONLY_BOARD_ACTIONS,
  "durable_jobs",
  "create_item",
]);

/**
 * The chat is the identity: every call acts only on the item bound to the
 * calling thread, and the board service refuses chats that are not that
 * item's worker or open reviewer.
 */
const invokingVibeChat = Effect.gen(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("vibe")) {
    return yield* new VibeToolError({
      threadId: invocation.threadId,
      detail: "This chat is not running a Vibe board item.",
    });
  }
  return { threadId: invocation.threadId, boards: yield* VibeBoards };
});

const toToolError =
  (threadId: VibeToolError["threadId"]) => (error: { readonly message: string }) =>
    new VibeToolError({ threadId, detail: error.message });

export const handleVibeReportProgress = Effect.fn("VibeToolkit.reportProgress")(function* (
  input: VibeReportProgressInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  const detail = yield* boards
    .reportProgress({
      threadId,
      text: input.note,
      ...(input.inspection ? { inspection: input.inspection } : {}),
    })
    .pipe(Effect.mapError(toToolError(threadId)));
  return { status: "recorded" as const, detail: detail ?? "Noted on the board." };
});

export const handleVibeSubmitWork = Effect.fn("VibeToolkit.submitWork")(function* (
  requested: VibeSubmitWorkInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  const { toolCallLimitMs } = yield* McpInvocationContext.McpInvocationContext;
  const input = capToolCallWait("vibe_submit_work", requested, toolCallLimitMs);
  const typecheck = yield* boards
    .submitWork({ ...input, waitSeconds: submitWorkWaitSeconds(input.waitSeconds), threadId })
    .pipe(Effect.mapError(toToolError(threadId)));
  yield* boards.wake;
  return {
    status: "recorded" as const,
    detail: `Handed in. ${typecheck ? `${typecheck} ` : ""}An independent reviewer grades it next; end your turn with AGENT_STOP.`,
  };
});

export const handleVibeSubmitReview = Effect.fn("VibeToolkit.submitReview")(function* (
  input: VibeSubmitReviewInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  yield* boards.submitReview({ ...input, threadId }).pipe(Effect.mapError(toToolError(threadId)));
  yield* boards.wake;
  return {
    status: "recorded" as const,
    detail: "Grades recorded. End your turn with AGENT_STOP.",
  };
});

function normalizeReleaseDecisionIssues(
  issues: VibeSubmitReleaseDecisionInput["issues"],
): string | undefined {
  if (typeof issues === "string") {
    return issues;
  }
  if (!Array.isArray(issues)) {
    return undefined;
  }
  const formatted = issues
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => (entry.startsWith("- ") ? entry : `- ${entry}`))
    .join("\n")
    .slice(0, VIBE_REVIEW_SUMMARY_MAX_LENGTH);
  return formatted.length > 0 ? formatted : undefined;
}

export const handleVibeSubmitReleaseDecision = Effect.fn("VibeToolkit.submitReleaseDecision")(
  function* (input: VibeSubmitReleaseDecisionInput) {
    const { threadId, boards } = yield* invokingVibeChat;
    yield* boards
      .submitReleaseDecision({
        threadId,
        verdict: input.verdict,
        summary: input.summary,
        issues: normalizeReleaseDecisionIssues(input.issues),
        itemId: input.itemId ?? undefined,
        blocker: input.blocker ?? undefined,
        releaseVersion: input.releaseVersion ?? undefined,
      })
      .pipe(Effect.mapError(toToolError(threadId)));
    yield* boards.wake;
    return {
      status: "recorded" as const,
      detail:
        input.verdict === "approve"
          ? "Merge approved. Solla will finish merging; end your turn with AGENT_STOP."
          : "Changes requested. Solla sent the work back, or asks the owner when a merge group's problem has no ticket named; end your turn with AGENT_STOP.",
    };
  },
);

export const handleVibeSubmitDeployResult = Effect.fn("VibeToolkit.submitDeployResult")(function* (
  input: VibeSubmitDeployResultInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  yield* boards
    .submitDeployResult({
      threadId,
      status: input.status,
      summary: input.summary,
      error: input.error ?? undefined,
      failureCategory: input.failureCategory,
      attempt: input.attempt?.trim(),
    })
    .pipe(Effect.mapError(toToolError(threadId)));
  yield* boards.wake;
  return {
    status: "recorded" as const,
    detail:
      input.status === "succeeded"
        ? "Deployment marked succeeded. End your turn with AGENT_STOP."
        : "Deployment failure recorded. End your turn with AGENT_STOP.",
  };
});

export const handleVibeReportDeployEta = Effect.fn("VibeToolkit.reportDeployEta")(function* (
  input: VibeReportDeployEtaInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  const recorded = yield* boards
    .reportDeployEta({
      threadId,
      estimatedCompletionAt: input.estimatedCompletionAt,
    })
    .pipe(Effect.mapError(toToolError(threadId)));
  return {
    status: "recorded" as const,
    detail: `Estimated deployment completion updated to ${recorded.estimatedCompletionAt}.`,
  };
});

export const handleVibeVerification = Effect.fn("VibeToolkit.verification")(function* (
  requested: VibeVerificationInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const threadId = invocation.threadId;
  const input = capToolCallWait("vibe_verification", requested, invocation.toolCallLimitMs);
  const isReviewer = isVibeReviewThreadId(threadId);
  const isMerge = isVibeReleaseThreadId(threadId);
  const isDeploy = isVibeDeployThreadId(threadId);
  if (!isReviewer && !isMerge && !isDeploy)
    return yield* new VibeToolError({
      threadId,
      detail: "Only Vibe Reviewer, Merge, or Deploy chats can use the verification runner.",
    });
  if (isMerge && input.action === "run")
    return yield* new VibeToolError({
      threadId,
      detail: "Merge Agent chats have read-only access to vibe_verification (list and get only).",
    });
  if (
    isDeploy &&
    input.action === "run" &&
    ((input.argv && input.argv.length > 0) || input.receiptId)
  )
    return yield* new VibeToolError({
      threadId,
      detail:
        "Deploy Agent chats can run only owner-configured verification commands by commandId (argv and hand-in receipt binding are reviewer-only).",
    });
  const service = yield* Effect.serviceOption(VibeVerification);
  if (Option.isNone(service))
    return {
      action: input.action,
      result: { enabled: false, reason: "The runner is not available." },
    };
  const toToolError = (error: VibeVerificationError) =>
    new VibeToolError({ threadId, detail: error.detail });
  switch (input.action) {
    case "list":
      return {
        action: "list",
        result: yield* service.value.list(threadId).pipe(Effect.mapError(toToolError)),
      };
    case "get":
      if (!input.receiptId)
        return yield* new VibeToolError({ threadId, detail: "receiptId is required for get." });
      return {
        action: "get",
        result: yield* service.value
          .get(threadId, input.receiptId, input.waitSeconds)
          .pipe(Effect.mapError(toToolError)),
      };
    case "run":
      if (input.argv && input.argv.length > 0) {
        if (!input.criteria?.length)
          return yield* new VibeToolError({
            threadId,
            detail:
              "criteria is required for an argv run: list the criterion IDs (such as C1) it proves. Its receipt counts for those only.",
          });
        if (input.receiptId)
          return yield* new VibeToolError({
            threadId,
            detail:
              "Pass argv to run a command, or receiptId to cite the hand-in typecheck, not both.",
          });
        return {
          action: "run",
          result: yield* service.value
            .runAdHoc(threadId, {
              argv: input.argv,
              criteria: input.criteria,
              ...(input.includeRoots ? { includeRoots: input.includeRoots } : {}),
              ...(input.watchPaths ? { watchPaths: input.watchPaths } : {}),
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(input.timeoutSeconds !== undefined
                ? { timeoutSeconds: input.timeoutSeconds }
                : {}),
              ...(input.waitSeconds !== undefined ? { waitSeconds: input.waitSeconds } : {}),
            })
            .pipe(Effect.mapError(toToolError)),
        };
      }
      if (input.receiptId && !input.commandId)
        return {
          action: "run",
          result: {
            receipt: yield* service.value
              .citeHandIn(threadId, input.receiptId, input.criteria ?? [])
              .pipe(Effect.mapError(toToolError)),
            reused: true,
          },
        };
      if (!input.commandId)
        return yield* new VibeToolError({
          threadId,
          detail: "commandId or argv is required for run.",
        });
      return {
        action: "run",
        result: yield* service.value
          .run(threadId, input.commandId, input.waitSeconds)
          .pipe(Effect.mapError(toToolError)),
      };
  }
});

export const handleVibeResourceLease = Effect.fn("VibeToolkit.resourceLease")(function* (
  input: VibeResourceLeaseInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  const isWorker = isVibeWorkerThreadId(threadId);
  const isReviewer = isVibeReviewThreadId(threadId);
  if (!isWorker && !isReviewer) {
    return yield* new VibeToolError({
      threadId,
      detail:
        "Only an active Vibe Builder or Reviewer can inspect or manage host resource leases and live estimates.",
    });
  }
  const mapErr = toToolError(threadId);
  switch (input.action) {
    case "request": {
      if (!input.resource || input.resource.trim().length === 0) {
        return yield* new VibeToolError({
          threadId,
          detail: "resource is required for action='request'.",
        });
      }
      const res = yield* boards
        .requestResourceLease({
          threadId,
          resource: input.resource,
          ...(input.amount !== undefined ? { amount: input.amount } : {}),
          ...(input.unit !== undefined ? { unit: input.unit } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: "request" as const,
        status: res.status,
        resource: res.resource,
        leaseId: res.leaseId,
        amount: NonNegativeInt.make(res.amount),
        unit: res.unit,
        ...(res.position !== undefined ? { position: NonNegativeInt.make(res.position) } : {}),
        detail: res.detail,
      };
    }
    case "release": {
      const res = yield* boards
        .releaseResourceLease({
          threadId,
          ...(input.resource !== undefined ? { resource: input.resource } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: "release" as const,
        status: res.released.length > 0 ? ("released" as const) : ("idle" as const),
        ...(res.released[0] ? { resource: res.released[0] } : {}),
        detail: res.detail,
      };
    }
    case "status": {
      const res = yield* boards
        .resourceLeaseStatus({
          threadId,
          ...(input.resource !== undefined ? { resource: input.resource } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: "status" as const,
        status: "ok" as const,
        detail: res.detail,
        resources: res.resources,
      };
    }
    case "revise": {
      if (input.requiredResources === undefined) {
        return yield* new VibeToolError({
          threadId,
          detail: "requiredResources is required for action='revise'.",
        });
      }
      const res = yield* boards
        .reviseItemResourceEstimates({
          threadId,
          requiredResources: input.requiredResources,
        })
        .pipe(Effect.mapError(mapErr));
      const status = yield* boards
        .resourceLeaseStatus({ threadId })
        .pipe(Effect.orElseSucceed(() => ({ detail: res.detail, resources: [] })));
      return {
        action: "revise" as const,
        status: "updated" as const,
        detail: res.detail,
        requiredResources: res.item.requiredResources ?? [],
        resources: status.resources,
      };
    }
  }
});

/** What a wait was asked to end with. A named chat is looked up, so a wrong id is refused at once. */
const readWaitTarget = Effect.fn("VibeToolkit.readWaitTarget")(function* (
  threadId: ThreadId,
  input: {
    readonly itemId: VibeItemId | null | undefined;
    readonly chatThreadId: ThreadId | null | undefined;
    readonly environmentId: EnvironmentId | null | undefined;
    readonly until: string | null | undefined;
    /** The names of the three choices in the calling tool. */
    readonly names: string;
  },
): Effect.fn.Return<
  WaitTargetRequest,
  VibeToolError,
  ProjectionSnapshotQuery | RelayedEnvironments | ServerEnvironment | HttpClient.HttpClient
> {
  const { itemId, chatThreadId, environmentId, until, names } = input;
  const refuse = (detail: string) => new VibeToolError({ threadId, detail });
  if ([itemId, chatThreadId, until].filter((choice) => choice != null).length !== 1) {
    return yield* refuse(`Pass exactly one of ${names}.`);
  }
  if (environmentId != null && chatThreadId == null) {
    return yield* refuse("An environmentId only goes with a chat to wait for.");
  }
  if (itemId != null) return { kind: "item", itemId };
  if (until != null) return { kind: "time", at: until };
  const chat = yield* findChat({
    callerThreadId: threadId,
    threadId: chatThreadId!,
    environmentId,
  }).pipe(
    Effect.mapError((error) =>
      refuse(
        error._tag === "WorkspaceConsultNotFoundError"
          ? `${error.message} Find the chat with workspace_consult list_threads and pass its threadId, with its environmentId when it is on a connected computer.`
          : error.message,
      ),
    ),
  );
  return { kind: "chat", chat };
});

export const handleVibeMergeWait = Effect.fn("VibeToolkit.mergeWait")(function* (
  input: VibeMergeWaitInput,
) {
  const { threadId, boards } = yield* invokingVibeChat;
  if (!isVibeWorkerThreadId(threadId)) {
    return yield* new VibeToolError({
      threadId,
      detail: "Only an active Vibe Builder worker can declare or clear merge waits.",
    });
  }
  const mapErr = toToolError(threadId);
  switch (input.action) {
    case "wait": {
      const target = yield* readWaitTarget(threadId, {
        itemId: input.itemId,
        chatThreadId: input.chatThreadId,
        environmentId: input.environmentId,
        until: input.until,
        names: "itemId, chatThreadId or until",
      });
      const limits = { latestAt: input.latest, criteria: input.criteria };
      if (target.kind !== "item") {
        const waiting = yield* boards
          .requestWait({ threadId, request: { target, sentence: input.reason, ...limits } })
          .pipe(Effect.mapError(mapErr));
        return {
          action: "wait" as const,
          status: waiting.status,
          reason: waiting.wait.sentence,
          wait: waiting.wait,
          detail: waiting.detail,
        };
      }
      const res = yield* boards
        .requestMergeWait({
          threadId,
          targetItemId: target.itemId,
          reason: input.reason,
          ...limits,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: "wait" as const,
        status: res.status,
        targetItemId: res.targetItemId,
        targetItemTitle: res.targetItemTitle,
        targetItemStatus: res.targetItemStatus,
        reason: res.reason,
        mergedCommit: res.mergedCommit,
        mergedBranch: res.mergedBranch,
        detail: res.detail,
      };
    }
    case "clear": {
      const res = yield* boards.clearWorkerMergeWait({ threadId }).pipe(Effect.mapError(mapErr));
      return {
        action: "clear" as const,
        status: res.status,
        ...(res.targetItemId ? { targetItemId: res.targetItemId } : {}),
        ...(res.targetItemTitle ? { targetItemTitle: res.targetItemTitle } : {}),
        detail: res.detail,
      };
    }
    case "status": {
      const res = yield* boards.mergeWaitStatus({ threadId }).pipe(Effect.mapError(mapErr));
      return {
        action: "status" as const,
        status: res.status,
        ...(res.targetItemId ? { targetItemId: res.targetItemId } : {}),
        ...(res.targetItemTitle ? { targetItemTitle: res.targetItemTitle } : {}),
        ...(res.targetItemStatus !== undefined ? { targetItemStatus: res.targetItemStatus } : {}),
        ...(res.reason !== undefined ? { reason: res.reason } : {}),
        ...(res.mergedCommit !== undefined ? { mergedCommit: res.mergedCommit } : {}),
        ...(res.mergedBranch !== undefined ? { mergedBranch: res.mergedBranch } : {}),
        detail: res.detail,
      };
    }
  }
});

export const VibeToolkitHandlersLive = VibeToolkit.toLayer({
  vibe_ci_receipts: Effect.fn("VibeToolkit.ciReceipts")(function* (input: CiLookup) {
    const { threadId, boards } = yield* invokingVibeChat;
    return {
      detail: yield* boards
        .ciReceipts(threadId, input.criterion)
        .pipe(Effect.mapError(toToolError(threadId))),
    };
  }),
  vibe_merge_wait: handleVibeMergeWait,
  vibe_report_progress: handleVibeReportProgress,
  vibe_resource_lease: handleVibeResourceLease,
  vibe_submit_work: handleVibeSubmitWork,
  vibe_submit_review: handleVibeSubmitReview,
  vibe_submit_release_decision: handleVibeSubmitReleaseDecision,
  vibe_submit_deploy_result: handleVibeSubmitDeployResult,
  vibe_report_deploy_eta: handleVibeReportDeployEta,
  vibe_verification: handleVibeVerification,
} satisfies Parameters<typeof VibeToolkit.toLayer>[0]);

const requireItemId = (
  threadId: VibeToolError["threadId"],
  itemId: VibeItemId | null | undefined,
  action: string,
) =>
  itemId != null
    ? Effect.succeed(itemId)
    : Effect.fail(new VibeToolError({ threadId, detail: `itemId is required for ${action}.` }));

const resolveBoardProjectId = Effect.fn("VibeBoardToolkit.resolveProjectId")(function* (
  threadId: VibeToolError["threadId"],
  explicitProjectId: ProjectId | null | undefined,
) {
  if (explicitProjectId != null) return explicitProjectId;
  const projection = yield* ProjectionSnapshotQuery;
  const shell = yield* projection
    .getThreadShellById(threadId)
    .pipe(Effect.mapError(toToolError(threadId)));
  if (Option.isSome(shell) && !isAgentsProjectId(shell.value.projectId)) {
    return shell.value.projectId;
  }
  return yield* new VibeToolError({
    threadId,
    detail:
      "This chat is not inside a project. Pass projectId explicitly (use action=list_boards or workspace_consult list_projects to find it).",
  });
});

function resolveRoleModelOrError(input: {
  readonly threadId: VibeToolError["threadId"];
  readonly roleLabel: string;
  readonly requested: VibeBoardRoleModelInput | null;
  readonly current: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
}): Effect.Effect<ModelSelection | null, VibeToolError> {
  if (input.requested === null) return Effect.succeed(null);
  const provider = input.providers.find(
    (candidate) => candidate.instanceId === input.requested?.instanceId,
  );
  const currentFallback: ModelSelection =
    input.current ??
    ({
      instanceId: input.requested.instanceId,
      model: "",
    } as ModelSelection);
  const resolved = resolveModelSwitch({
    provider,
    instanceId: input.requested.instanceId,
    model: input.requested.model,
    effort: input.requested.effort ?? undefined,
    current: currentFallback,
  });
  if ("refused" in resolved) {
    return Effect.fail(
      new VibeToolError({
        threadId: input.threadId,
        detail: `${input.roleLabel}: ${resolved.refused}`,
      }),
    );
  }
  return Effect.succeed(resolved);
}

/** Names what a time-limited runner settings check left out; the report holds the full list. */
const describeNotChecked = (notChecked: ReadonlyArray<string> = []) => {
  if (notChecked.length === 0) return "";
  const shown = notChecked.slice(0, 5).join("; ");
  const more = notChecked.length > 5 ? `; and ${notChecked.length - 5} more` : "";
  return ` Time ran out, so this is a partial result. Not checked: ${shown}${more}. Run the check again when the computer is quieter.`;
};

/** The calling chat, as the one who stopped or held a merge. */
const callingChat = Effect.fn("VibeBoardToolkit.callingChat")(function* (threadId: ThreadId) {
  const projection = yield* ProjectionSnapshotQuery;
  const shell = yield* projection
    .getThreadShellById(threadId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  return {
    kind: "chat" as const,
    threadId,
    title: Option.isSome(shell) ? shell.value.title : null,
  };
});

/** Names staged items left out of a release because their merge is held, and why. */
const describeHeldItems = (heldItems: ReadonlyArray<VibeMergeHeldItem> | undefined) =>
  heldItems === undefined || heldItems.length === 0
    ? ""
    : ` Left out, held on purpose: ${heldItems
        .map(
          ({ title, mergeAfter }) =>
            `"${title}" (${describeMergeAfter({ status: "ready-to-release" }, mergeAfter)})`,
        )
        .join("; ")}.`;

/** Names staged items left out of a release because the items they merge with are not ready. */
const describeGroupedItems = (groupedItems: ReadonlyArray<VibeMergeGroupedItem> | undefined) =>
  groupedItems === undefined || groupedItems.length === 0
    ? ""
    : ` Left out until their whole merge group is ready: ${groupedItems
        .map((item) => `"${item.title}" (${describeVibeMergeGroup(item)})`)
        .join("; ")}.`;

/** What a Staged item whose hold ended still waits for before its merge starts. */
const describeMergeStart = Effect.fn("VibeBoardToolkit.describeMergeStart")(function* (
  item: VibeItem,
) {
  const boards = yield* VibeBoards;
  const snapshot = yield* boards
    .snapshot(item.projectId)
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
  if (snapshot === null) return "It merges as soon as the board lets it.";
  if (snapshot.board.status === "paused") {
    return "The board is paused, so it merges when the board runs.";
  }
  const blocker = vibeActivationBlocker(snapshot.items);
  if (blocker === undefined || blocker.itemId === item.itemId) {
    return "It merges as soon as the board lets it.";
  }
  return formatVibeQueuedBehindBlocker(
    {
      itemId: blocker.itemId,
      title: blocker.title,
      isDeployRecovery: blocker.deployRecovery != null,
      isCapacityHold: blocker.deployRecovery?.capacityHold === true,
      isActive: vibeItemHoldsAgentSlot(blocker.status),
    },
    vibeItemTargetBranch(item, snapshot.board.targetBranch ?? null) ?? "base branch",
  );
});

export const handleVibeBoard = Effect.fn("VibeBoardToolkit.manage")(function* (
  input: VibeBoardToolInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const { threadId } = invocation;
  if (!isOrchestratorThreadId(threadId) && !invocation.capabilities.has("collaboration")) {
    return yield* new VibeToolError({
      threadId,
      detail: "This chat does not have access to manage Vibe boards.",
    });
  }
  const isResourceEstimateOnlyUpdate =
    input.action === "update_item" &&
    input.requiredResources !== undefined &&
    input.requiredResources !== null &&
    input.title === undefined &&
    input.description === undefined &&
    input.itemType === undefined &&
    input.priority === undefined &&
    input.tags === undefined &&
    input.attachmentIds === undefined &&
    input.builderModel === undefined &&
    input.advisorModel === undefined &&
    input.reviewerModel === undefined &&
    input.fastMode === undefined &&
    input.priorityResourceAllocation === undefined &&
    input.skipReview === undefined &&
    input.schedule === undefined;
  if (
    isVibeWorkerThreadId(threadId) &&
    !VIBE_WORKER_ALLOWED_BOARD_ACTIONS.has(input.action) &&
    !isResourceEstimateOnlyUpdate
  ) {
    return yield* new VibeToolError({
      threadId,
      detail:
        "Vibe worker chats cannot manage the board workflow, accept items, attest owner criteria, decide on board holds, change board settings, or merge items. Use vibe_report_progress, vibe_resource_lease, and vibe_submit_work for your assigned item, or create_item only to file a separate follow-up bug.",
    });
  }
  if (
    (isVibeReviewThreadId(threadId) ||
      isVibeAdvisorThreadId(threadId) ||
      isVibeReleaseThreadId(threadId) ||
      isVibeDeployThreadId(threadId)) &&
    !VIBE_ROLE_READONLY_BOARD_ACTIONS.has(input.action) &&
    !(isVibeReviewThreadId(threadId) && isResourceEstimateOnlyUpdate)
  ) {
    return yield* new VibeToolError({
      threadId,
      detail:
        "Vibe reviewer, advisor, merge, and deploy chats have read-only access to vibe_board (list_boards, get_board, get_item_detail, provider_usage, preview_release, release_history) and cannot mutate board settings, items, or merges.",
    });
  }

  const boards = yield* VibeBoards;
  const mapErr = toToolError(threadId);

  if (!VIBE_READONLY_BOARD_ACTIONS.has(input.action)) {
    const projection = yield* ProjectionSnapshotQuery;
    const getLifecycleState = readOptionalMethod(projection, "getThreadLifecycleState");
    const getStoreThreadState = readOptionalMethod(boards.store, "getThreadState");
    const getThreadShellById = readOptionalMethod(projection, "getThreadShellById");
    const getThreadDetailById = readOptionalMethod(projection, "getThreadDetailById");
    let callerLifecycle: "active" | "archived" | "deleted" | "absent" | null = null;
    let callerProjectId: ProjectId | null = null;

    if (getLifecycleState !== undefined) {
      callerLifecycle = yield* getLifecycleState(threadId).pipe(Effect.mapError(mapErr));
    } else if (getStoreThreadState !== undefined) {
      callerLifecycle = yield* getStoreThreadState(threadId).pipe(Effect.mapError(mapErr));
    } else if (getThreadShellById !== undefined) {
      const shell = yield* getThreadShellById(threadId).pipe(Effect.mapError(mapErr));
      if (Option.isSome(shell)) {
        callerProjectId = shell.value.projectId;
        callerLifecycle = shell.value.archivedAt != null ? "archived" : "active";
      } else if (getThreadDetailById !== undefined) {
        const detail = yield* getThreadDetailById(threadId, {
          activityLimit: 0,
          messageLimit: 0,
          includeArchived: true,
        }).pipe(Effect.mapError(mapErr));
        if (Option.isSome(detail)) {
          callerProjectId = detail.value.projectId;
          callerLifecycle = detail.value.archivedAt != null ? "archived" : "active";
        } else {
          callerLifecycle = "absent";
        }
      } else {
        callerLifecycle = "absent";
      }
    }

    if (callerLifecycle === "archived") {
      return yield* new VibeToolError({
        threadId,
        detail: "This chat has been archived and can no longer modify the Vibe board.",
      });
    }
    if (callerLifecycle === "deleted") {
      return yield* new VibeToolError({
        threadId,
        detail: "This chat has been deleted and can no longer modify the Vibe board.",
      });
    }
    if (
      callerLifecycle === "absent" &&
      !isOrchestratorThreadId(threadId) &&
      getLifecycleState === undefined &&
      getStoreThreadState === undefined
    ) {
      return yield* new VibeToolError({
        threadId,
        detail: "This chat is no longer active and can no longer modify the Vibe board.",
      });
    }

    if (isVibeSteerThreadId(threadId)) {
      if (callerProjectId === null && getThreadShellById !== undefined) {
        const shell = yield* getThreadShellById(threadId).pipe(
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isSome(shell)) {
          callerProjectId = shell.value.projectId;
        }
      }
      const steerProjectId =
        callerProjectId ?? parseVibeSteerProjectIdFromThreadId(threadId) ?? input.projectId ?? null;
      if (steerProjectId !== null) {
        let currentSteeringThreadId: ThreadId | null = null;
        const getStoredBoard = readOptionalMethod(boards.store, "getBoard");
        const getBoardSnapshot = readOptionalMethod(boards, "snapshot");
        if (getStoredBoard !== undefined) {
          const storedBoard = yield* getStoredBoard(steerProjectId).pipe(
            Effect.orElseSucceed(() => Option.none()),
          );
          if (Option.isSome(storedBoard)) {
            currentSteeringThreadId = storedBoard.value.steeringThreadId ?? null;
          }
        } else if (getBoardSnapshot !== undefined) {
          const snapshot = yield* getBoardSnapshot(steerProjectId).pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          );
          if (snapshot !== null) {
            currentSteeringThreadId = snapshot.steering?.threadId ?? null;
          }
        }
        if (currentSteeringThreadId !== null && currentSteeringThreadId !== threadId) {
          let replacementIsActive = false;
          if (getLifecycleState !== undefined) {
            replacementIsActive =
              (yield* getLifecycleState(currentSteeringThreadId).pipe(
                Effect.orElseSucceed(() => "absent" as const),
              )) === "active";
          } else if (getStoreThreadState !== undefined) {
            replacementIsActive =
              (yield* getStoreThreadState(currentSteeringThreadId).pipe(
                Effect.orElseSucceed(() => "absent" as const),
              )) === "active";
          } else if (getThreadShellById !== undefined) {
            const replacementShell = yield* getThreadShellById(currentSteeringThreadId).pipe(
              Effect.orElseSucceed(() => Option.none()),
            );
            replacementIsActive =
              Option.isSome(replacementShell) && replacementShell.value.archivedAt == null;
          }
          if (replacementIsActive) {
            return yield* new VibeToolError({
              threadId,
              detail:
                "This steering chat has been superseded by a newer active steering chat and can no longer modify the Vibe board.",
            });
          }
        }
      }
    }
  }

  switch (input.action) {
    case "check_verification_config": {
      const service = yield* Effect.serviceOption(VibeVerification);
      if (Option.isNone(service))
        return {
          action: input.action,
          detail: "The verification runner is not available on this server.",
        };
      const report = yield* service.value.check;
      return {
        action: input.action,
        detail:
          report.file === "absent"
            ? "No vibe-verification.json: the runner is off."
            : report.file === "invalid"
              ? `vibe-verification.json is invalid: ${report.reason}.`
              : report.file === "error"
                ? (report.reason ?? "The check could not complete.")
                : `Checked ${report.projects.length} runner ${report.projects.length === 1 ? "project" : "projects"}: ${report.problems} ${report.problems === 1 ? "problem" : "problems"}.${describeNotChecked(report.notChecked)}`,
        verificationConfig: report,
      };
    }
    case "list_boards": {
      const overview = yield* boards.overview.pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Found ${overview.boards.length} Vibe ${overview.boards.length === 1 ? "board" : "boards"}.`,
        overview,
      };
    }
    case "get_board": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const snapshot = yield* boards.snapshot(projectId).pipe(Effect.mapError(mapErr));
      const allowedTags = resolveVibeAllowedTags(snapshot.board.allowedTags);
      const deviceResourceNames = (snapshot.board.hostResources ?? []).map((entry) => {
        const mode = vibeHostResourceEffectiveMode(entry);
        return mode === "percentage"
          ? `${entry.name}(${vibeHostResourceBudgetCap(entry)}% cap)`
          : entry.capacity > 1
            ? `${entry.name}(${entry.capacity} slots)`
            : `${entry.name}(1 slot)`;
      });
      const hardwareText = snapshot.deviceHardware
        ? `, deviceHardware=${formatVibeDeviceHardwareSummary(snapshot.deviceHardware)}`
        : "";
      const overview = vibeBoardOverviewReply({
        snapshot,
        summary: `Loaded Vibe board (${snapshot.board.status}, ${snapshot.items.length} ${snapshot.items.length === 1 ? "item" : "items"}, releaseApproval=${snapshot.board.releaseApproval}, fastMode=${snapshot.board.fastMode ? "on" : "off"}, fastRelease=${snapshot.board.fastRelease ? "on" : "off"}, fastDeploy=${snapshot.board.fastDeploy ? "on" : "off"}, allowedTags=[${allowedTags.join(", ")}]${deviceResourceNames.length > 0 ? `, deviceResources=[${deviceResourceNames.join(", ")}]` : ""}${hardwareText}).`,
        query: input.query,
        offset: input.offset,
        nowMs: yield* Clock.currentTimeMillis,
      });
      return { action: input.action, detail: overview.detail, board: overview.board };
    }
    case "durable_jobs": {
      if (
        !isVibeWorkerThreadId(threadId) ||
        !invocation.capabilities.has("vibe") ||
        !input.durableJobs
      )
        return yield* new VibeToolError({
          threadId,
          detail: "Only the assigned builder can control its durable verification jobs.",
        });
      const durableJobs = yield* boards
        .workerDurableJobs(threadId, input.durableJobs)
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: "Current durable verification jobs for this item.",
        durableJobs,
      };
    }
    case "get_item_detail": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const detail = yield* boards.itemDetail(itemId).pipe(Effect.mapError(mapErr));
      const itemDetail =
        isVibeReviewThreadId(threadId) && vibeItemIdForThread(threadId) === itemId
          ? {
              ...detail,
              item: { ...detail.item, submittedSummary: null },
              notes: detail.notes.filter(
                (note) => note.kind === "system" && !note.text.startsWith("Builder summary:"),
              ),
            }
          : detail;
      // The board's default is in get_board; this names the item's own choice.
      const fastChoice =
        itemDetail.item.fastMode == null
          ? "inherit board default"
          : itemDetail.item.fastMode
            ? "fast"
            : "standard";
      return {
        action: input.action,
        detail: `Loaded full detail for "${itemDetail.item.title}" (${itemDetail.notes.length} notes, ${itemDetail.reviews.length} reviews, fastMode=${fastChoice}${
          hasVibePriorityAllocation(itemDetail.item)
            ? `, priorityResourceAllocation=${itemDetail.item.priorityResourceAllocation ? "on" : "on from its priority schedule"}`
            : ""
        }${itemDetail.item.skipReview ? ", skipReview=on" : ""}).`,
        item: itemDetail.item,
        itemDetail,
      };
    }
    case "provider_usage": {
      const providerRegistry = yield* ProviderRegistry;
      const providers = yield* providerRegistry.getProviders;
      const nowMs = yield* Clock.currentTimeMillis;
      const filterInstanceId = input.instanceId?.trim() || undefined;
      const filtered =
        filterInstanceId !== undefined
          ? providers.filter((provider) => provider.instanceId === filterInstanceId)
          : providers;
      if (filterInstanceId !== undefined && filtered.length === 0) {
        return yield* new VibeToolError({
          threadId,
          detail: `No provider instance '${filterInstanceId}'. Call vibe_board action=provider_usage without instanceId to list all instances.`,
        });
      }
      const summaries = filtered.map((provider) =>
        summarizeProviderUsage(provider, {
          nowMs,
          listAllModels: filterInstanceId !== undefined,
        }),
      );
      return {
        action: input.action,
        detail: `Loaded usage and models for ${summaries.length} provider ${summaries.length === 1 ? "instance" : "instances"}.`,
        providers: summaries,
      };
    }
    case "create_item": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const title = input.title?.trim();
      if (!title) {
        return yield* new VibeToolError({
          threadId,
          detail: "title is required for create_item.",
        });
      }
      if (input.fastMode != null && isVibeWorkerThreadId(threadId)) {
        // Fast mode lowers the verification bar, so only the owner's chats may choose it.
        return yield* new VibeToolError({
          threadId,
          detail:
            "Vibe worker chats cannot set fastMode. File the follow-up without it; the owner decides whether an item runs in fast mode.",
        });
      }
      if (isVibeSchedulePriority(input.schedule) && isVibeWorkerThreadId(threadId)) {
        // A priority schedule can pause other active items, so it is the owner's choice too.
        return yield* new VibeToolError({
          threadId,
          detail:
            "Vibe worker chats cannot set schedule.priority. File the follow-up without it; the owner decides which schedules go first.",
        });
      }
      if (input.priorityResourceAllocation && isVibeWorkerThreadId(threadId)) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "Vibe worker chats cannot set priorityResourceAllocation. File the follow-up without it; the owner decides which tickets go first.",
        });
      }
      if (input.skipReview && isVibeWorkerThreadId(threadId)) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "Vibe worker chats cannot set skipReview. File the follow-up without it; the owner decides whether a ticket skips review.",
        });
      }
      let builderModelSelection: ModelSelection | null | undefined;
      let advisorModelSelection: ModelSelection | null | undefined;
      let reviewerModelSelection: ModelSelection | null | undefined;
      if (
        input.builderModel !== undefined ||
        input.advisorModel !== undefined ||
        input.reviewerModel !== undefined
      ) {
        const [providers, currentBoard] = yield* Effect.all([
          (yield* ProviderRegistry).getProviders,
          boards.ensureBoard(projectId).pipe(Effect.mapError(mapErr)),
        ]);
        if (input.builderModel !== undefined) {
          builderModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "builderModel",
            requested: input.builderModel,
            current: currentBoard.modelSelection,
            providers,
          });
        }
        if (input.advisorModel !== undefined) {
          advisorModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "advisorModel",
            requested: input.advisorModel,
            current: currentBoard.advisorModelSelection ?? null,
            providers,
          });
        }
        if (input.reviewerModel !== undefined) {
          reviewerModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "reviewerModel",
            requested: input.reviewerModel,
            current: currentBoard.reviewerModelSelection ?? null,
            providers,
          });
        }
      }
      const item = yield* boards
        .createItem(
          {
            projectId,
            title,
            description: input.description ?? "",
            ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.tags != null ? { tags: input.tags } : {}),
            ...(input.attachmentIds != null ? { attachmentIds: input.attachmentIds } : {}),
            ...(input.requiredResources != null
              ? { requiredResources: input.requiredResources }
              : {}),
            ...(builderModelSelection !== undefined ? { builderModelSelection } : {}),
            ...(advisorModelSelection !== undefined ? { advisorModelSelection } : {}),
            ...(reviewerModelSelection !== undefined ? { reviewerModelSelection } : {}),
            ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
            ...(input.priorityResourceAllocation != null
              ? { priorityResourceAllocation: input.priorityResourceAllocation }
              : {}),
            ...(input.skipReview != null ? { skipReview: input.skipReview } : {}),
            ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
          },
          { enforceAllowedTags: true, intakeThreadId: threadId },
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail:
          item.nextRunAt != null
            ? `Scheduled "${item.title}" on the Vibe board (next run at ${item.nextRunAt}).`
            : item.schedule != null && item.schedule.enabled === false
              ? `Added "${item.title}" to the Vibe board with a paused schedule.`
              : `Queued "${item.title}" on the Vibe board.`,
        item,
      };
    }
    case "update_item": {
      if (
        (isVibeWorkerThreadId(threadId) || isVibeReviewThreadId(threadId)) &&
        isResourceEstimateOnlyUpdate
      ) {
        const revised = yield* boards
          .reviseItemResourceEstimates({
            threadId,
            ...(input.itemId != null ? { itemId: input.itemId } : {}),
            requiredResources: input.requiredResources!,
          })
          .pipe(Effect.mapError(mapErr));
        return {
          action: input.action,
          detail: revised.detail,
          item: revised.item,
        };
      }
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const title = input.title?.trim();
      let builderModelSelection: ModelSelection | null | undefined;
      let advisorModelSelection: ModelSelection | null | undefined;
      let reviewerModelSelection: ModelSelection | null | undefined;
      if (
        input.builderModel !== undefined ||
        input.advisorModel !== undefined ||
        input.reviewerModel !== undefined
      ) {
        const [providers, detail] = yield* Effect.all([
          (yield* ProviderRegistry).getProviders,
          boards.itemDetail(itemId).pipe(Effect.mapError(mapErr)),
        ]);
        const currentBoard = yield* boards
          .ensureBoard(detail.item.projectId)
          .pipe(Effect.mapError(mapErr));
        if (input.builderModel !== undefined) {
          builderModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "builderModel",
            requested: input.builderModel,
            current: detail.item.builderModelSelection ?? currentBoard.modelSelection,
            providers,
          });
        }
        if (input.advisorModel !== undefined) {
          advisorModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "advisorModel",
            requested: input.advisorModel,
            current:
              detail.item.advisorModelSelection ?? currentBoard.advisorModelSelection ?? null,
            providers,
          });
        }
        if (input.reviewerModel !== undefined) {
          reviewerModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "reviewerModel",
            requested: input.reviewerModel,
            current:
              detail.item.reviewerModelSelection ?? currentBoard.reviewerModelSelection ?? null,
            providers,
          });
        }
      }
      const item = yield* boards
        .updateItem(
          {
            itemId,
            ...(title ? { title } : {}),
            ...(input.description != null ? { description: input.description } : {}),
            ...(input.itemType !== undefined ? { itemType: input.itemType } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.tags != null ? { tags: input.tags } : {}),
            ...(input.attachmentIds != null ? { addAttachmentIds: input.attachmentIds } : {}),
            ...(input.requiredResources != null
              ? { requiredResources: input.requiredResources }
              : {}),
            ...(builderModelSelection !== undefined ? { builderModelSelection } : {}),
            ...(advisorModelSelection !== undefined ? { advisorModelSelection } : {}),
            ...(reviewerModelSelection !== undefined ? { reviewerModelSelection } : {}),
            ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
            ...(input.priorityResourceAllocation != null
              ? { priorityResourceAllocation: input.priorityResourceAllocation }
              : {}),
            ...(input.skipReview != null ? { skipReview: input.skipReview } : {}),
            ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
          },
          { enforceAllowedTags: true, intakeThreadId: threadId },
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail:
          input.schedule === null
            ? `Updated "${item.title}" (schedule cleared).`
            : input.schedule !== undefined && item.nextRunAt != null
              ? `Updated "${item.title}" (next run at ${item.nextRunAt}).`
              : input.schedule !== undefined && item.schedule?.enabled === false
                ? `Updated "${item.title}" (schedule paused).`
                : `Updated "${item.title}".`,
        item,
      };
    }
    case "move_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .moveItem({
          itemId,
          beforeItemId: input.beforeItemId ?? null,
          ...(input.pauseAutoDequeue === true ? { pauseAutoDequeue: true } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Moved "${item.title}" in the queue.`,
        item,
      };
    }
    case "delete_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const abandonDeploy = input.abandonDeploy === true;
      yield* boards
        .deleteItem(itemId, abandonDeploy ? { abandonDeploy } : undefined)
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: abandonDeploy
          ? "Deleted the Vibe board item. Any failed deploy it held is recorded as abandoned in Merge History; nothing was redeployed. Unless Keep worktree was on, its worktree and branch are removed, including commits that never merged."
          : "Deleted the Vibe board item.",
      };
    }
    case "cancel_merge": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const by = yield* callingChat(threadId);
      const item = yield* boards.cancelMerge(itemId, by).pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Cancelled the merge of "${item.title}". It is in Needs you: Retry merge to try again, or delete it.`,
        item,
      };
    }
    case "clear_done": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const result = yield* boards
        .clearDone({
          projectId,
          ...(input.olderThanDays != null ? { olderThanDays: input.olderThanDays } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Cleared ${result.deletedCount} finished Done ${result.deletedCount === 1 ? "item" : "items"} from the Vibe board.`,
        deletedCount: result.deletedCount,
      };
    }
    case "cleanup_storage": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const storageCleanup = yield* boards.cleanupStorage(projectId).pipe(Effect.mapError(mapErr));
      // The notes carry what else the cleanup did (verification sandbox
      // sweeps, stale lock pruning); without them "Removed 0 worktree(s)"
      // reads as if nothing happened.
      const notes = storageCleanup.notes.join(" ").slice(0, 800);
      return {
        action: input.action,
        detail:
          `Removed ${storageCleanup.removedWorktrees} worktree(s) and ${storageCleanup.removedBranches} branch(es); ${storageCleanup.keptWorktrees} worktree(s) kept.` +
          (notes ? ` ${notes}` : ""),
        storageCleanup,
      };
    }
    case "retry_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .retryItem(
          itemId,
          "front",
          input.stashTargetChanges === true ? { stashTargetChanges: true } : undefined,
        )
        .pipe(Effect.mapError(mapErr));
      // A landed recovery also deals with its failed release; the note Retry just wrote says how.
      const recoveryNote =
        item.status === "done" && item.deployRecovery
          ? (yield* boards.store.listItemNotes(itemId, 1).pipe(Effect.orElseSucceed(() => [])))[0]
          : undefined;
      return {
        action: input.action,
        detail: recoveryNote
          ? `"${item.title}" is done. ${recoveryNote.text}`
          : item.status === "done"
            ? `"${item.title}" had already landed${item.mergedCommit ? ` at ${item.mergedCommit.slice(0, 10)}` : ""}; recorded it as merged without merging again.`
            : item.status === "needs-you"
              ? `"${item.title}" still needs you: ${item.attention?.message ?? "the retry could not start."}`
              : input.stashTargetChanges === true
                ? `Stashed target local changes and scheduled "${item.title}" to retry merging.`
                : `Scheduled "${item.title}" to retry.`,
        item,
      };
    }
    case "requeue_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards.retryItem(itemId, "end").pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Moved "${item.title}" to the end of the queue.`,
        item,
      };
    }
    case "start_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .startItem(
          itemId,
          input.replaceItemId != null ? { replaceItemId: input.replaceItemId } : undefined,
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail:
          input.replaceItemId != null
            ? `Started "${item.title}" from the queue (swapped active slot).`
            : `Started "${item.title}" from the queue.`,
        item,
      };
    }
    case "decide_hold": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      if (input.holdDecision == null || input.expectedFailedAt == null) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "decide_hold needs holdDecision ('escalate', 'cancel', 'veto' or 'reinstate') and expectedFailedAt (deployRecovery.failedAt, or mergeResolution.since for a merge-priority item, from get_item_detail).",
        });
      }
      const result = yield* boards
        .decideHold(
          {
            itemId,
            decision: input.holdDecision,
            expectedFailedAt: input.expectedFailedAt,
            ...(input.replaceItemId != null ? { replaceItemId: input.replaceItemId } : {}),
          },
          `Owner via chat ${threadId}`,
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: result.detail,
        ...(result.item ? { item: result.item } : {}),
      };
    }
    case "accept_item": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .acceptItem({
          itemId,
          ...(input.reviewId != null ? { reviewId: input.reviewId } : {}),
          ...(input.shipImmediately != null ? { shipImmediately: input.shipImmediately } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      const holdNote =
        item.status === "merging"
          ? yield* boards.activationGate(item.projectId).pipe(
              Effect.flatMap((gate) => {
                if (vibeCanActivate(gate, item.itemId)) return Effect.succeed(null);
                const readTargetBranch =
                  typeof boards.store?.getItem === "function"
                    ? boards.store.getItem(item.itemId).pipe(
                        Effect.map((opt) => Option.getOrNull(opt)?.releaseTargetBranch ?? null),
                        Effect.catchCause(() => Effect.succeed(null)),
                      )
                    : Effect.succeed(null);
                return Effect.map(readTargetBranch, (releaseTargetBranch) =>
                  formatVibeQueuedBehindBlocker(
                    gate.blockerId !== null && gate.blockerTitle !== null
                      ? {
                          itemId: gate.blockerId,
                          title: gate.blockerTitle,
                          isDeployRecovery: gate.blockerIsDeployRecovery,
                          isCapacityHold: gate.blockerIsCapacityHold,
                          isActive: gate.blockerActive === true,
                        }
                      : null,
                    releaseTargetBranch ?? item.baseBranch ?? "base branch",
                  ),
                );
              }),
              Effect.catchCause(() => Effect.succeed(null)),
            )
          : null;
      return {
        action: input.action,
        detail: holdNote
          ? `Accepted "${item.title}" (${item.status}). ${holdNote}`
          : `Accepted "${item.title}" (${item.status}).`,
        item,
      };
    }
    case "attest_criterion": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      if (!input.attestCriterion || !input.attestNote) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "attest_criterion needs attestCriterion (for example C3) and the owner's attestNote.",
        });
      }
      const result = yield* boards
        .attestCriterion(
          { itemId, criterion: input.attestCriterion, note: input.attestNote },
          `Owner via chat ${threadId}`,
          threadId,
        )
        .pipe(Effect.mapError(mapErr));
      const waiting = result.ownerCriteria.filter((entry) => entry.attestation === null);
      return {
        action: input.action,
        detail: waiting.length
          ? `Attested ${input.attestCriterion} on "${result.item.title}". Still waiting on ${waiting.map((entry) => entry.criterion).join(", ")}.`
          : `Attested ${input.attestCriterion}. Every owner criterion on "${result.item.title}" is attested; it continues from its passed review.`,
        item: result.item,
      };
    }
    case "update_board": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      let modelSelection: ModelSelection | null | undefined;
      let advisorModelSelection: ModelSelection | null | undefined;
      let reviewerModelSelection: ModelSelection | null | undefined;
      let releaseModelSelection: ModelSelection | null | undefined;
      let deployModelSelection: ModelSelection | null | undefined;

      if (
        input.builderModel !== undefined ||
        input.advisorModel !== undefined ||
        input.reviewerModel !== undefined ||
        input.releaseModel !== undefined ||
        input.deployModel !== undefined
      ) {
        const [providers, currentBoard] = yield* Effect.all([
          (yield* ProviderRegistry).getProviders,
          boards.ensureBoard(projectId).pipe(Effect.mapError(mapErr)),
        ]);
        if (input.builderModel !== undefined) {
          modelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "builderModel",
            requested: input.builderModel,
            current: currentBoard.modelSelection,
            providers,
          });
        }
        if (input.advisorModel !== undefined) {
          advisorModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "advisorModel",
            requested: input.advisorModel,
            current: currentBoard.advisorModelSelection ?? null,
            providers,
          });
        }
        if (input.reviewerModel !== undefined) {
          reviewerModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "reviewerModel",
            requested: input.reviewerModel,
            current: currentBoard.reviewerModelSelection ?? null,
            providers,
          });
        }
        if (input.releaseModel !== undefined) {
          releaseModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "releaseModel",
            requested: input.releaseModel,
            current: currentBoard.releaseModelSelection ?? null,
            providers,
          });
        }
        if (input.deployModel !== undefined) {
          deployModelSelection = yield* resolveRoleModelOrError({
            threadId,
            roleLabel: "deployModel",
            requested: input.deployModel,
            current: currentBoard.deployModelSelection ?? null,
            providers,
          });
        }
      }

      const board = yield* boards
        .updateBoard({
          projectId,
          ...(input.status != null ? { status: input.status } : {}),
          ...(input.maxConcurrentAgents != null
            ? { maxConcurrentAgents: input.maxConcurrentAgents }
            : {}),
          ...(input.targetGrade != null ? { targetGrade: input.targetGrade } : {}),
          ...(input.maxReviewRounds != null ? { maxReviewRounds: input.maxReviewRounds } : {}),
          ...(input.releaseApproval != null ? { releaseApproval: input.releaseApproval } : {}),
          ...(input.targetBranch !== undefined ? { targetBranch: input.targetBranch } : {}),
          ...(input.autoReleaseReview != null
            ? { autoReleaseReview: input.autoReleaseReview }
            : {}),
          ...(input.deployQueuePolicy != null
            ? { deployQueuePolicy: input.deployQueuePolicy }
            : {}),
          ...(input.autoDeploySettleMinutes != null
            ? { autoDeploySettleMinutes: input.autoDeploySettleMinutes }
            : {}),
          ...(input.preInstallDrainMinutes != null
            ? { preInstallDrainMinutes: input.preInstallDrainMinutes }
            : {}),
          ...(input.deployAlsoInstallsOn != null
            ? { deployAlsoInstallsOn: input.deployAlsoInstallsOn }
            : {}),
          ...(input.deployMode != null ? { deployMode: input.deployMode } : {}),
          ...(input.gitRepoPath !== undefined ? { gitRepoPath: input.gitRepoPath } : {}),
          ...(input.deployWorkspacePath !== undefined
            ? { deployWorkspacePath: input.deployWorkspacePath }
            : {}),
          ...(input.expectedWorkspaceRoot !== undefined
            ? { expectedWorkspaceRoot: input.expectedWorkspaceRoot }
            : {}),
          ...(input.expectedGitRepoPath !== undefined
            ? { expectedGitRepoPath: input.expectedGitRepoPath }
            : {}),
          ...(input.expectedRepositoryRoot !== undefined
            ? { expectedRepositoryRoot: input.expectedRepositoryRoot }
            : {}),
          ...(input.deployWorkflowFiles != null
            ? { deployWorkflowFiles: input.deployWorkflowFiles }
            : {}),
          ...(input.deployPrompt !== undefined ? { deployPrompt: input.deployPrompt } : {}),
          ...(input.autoDequeue != null ? { autoDequeue: input.autoDequeue } : {}),
          // Null clears the saved time, so only a missing field leaves it alone.
          ...(input.autoDequeueResumesAt !== undefined
            ? { autoDequeueResumesAt: input.autoDequeueResumesAt }
            : {}),
          ...(input.reuseChats != null ? { reuseChats: input.reuseChats } : {}),
          ...(input.useBackupWorktrees != null
            ? { useBackupWorktrees: input.useBackupWorktrees }
            : {}),
          ...(input.fastMode != null ? { fastMode: input.fastMode } : {}),
          ...(input.fastRelease != null ? { fastRelease: input.fastRelease } : {}),
          ...(input.fastDeploy != null ? { fastDeploy: input.fastDeploy } : {}),
          ...(input.allowedTags !== undefined ? { allowedTags: input.allowedTags } : {}),
          ...(input.hostResources !== undefined
            ? { hostResources: input.hostResources ?? [] }
            : {}),
          ...(modelSelection !== undefined ? { modelSelection } : {}),
          ...(advisorModelSelection !== undefined ? { advisorModelSelection } : {}),
          ...(reviewerModelSelection !== undefined ? { reviewerModelSelection } : {}),
          ...(releaseModelSelection !== undefined ? { releaseModelSelection } : {}),
          ...(deployModelSelection !== undefined ? { deployModelSelection } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      const allowedTags = resolveVibeAllowedTags(board.board.allowedTags);
      return {
        action: input.action,
        detail: `Updated Vibe board (${board.board.status}, ${board.board.maxConcurrentAgents} agents, target ${board.board.targetGrade}, autoDequeue=${board.board.autoDequeue ? "on" : `off${board.board.autoDequeueResumesAt ? ` until ${board.board.autoDequeueResumesAt}` : ""}`}, reuseChats=${board.board.reuseChats ? "on" : "off"}, useBackupWorktrees=${board.board.useBackupWorktrees === false ? "off" : "on"}, fastMode=${board.board.fastMode ? "on" : "off"}, fastRelease=${board.board.fastRelease ? "on" : "off"}, fastDeploy=${board.board.fastDeploy ? "on" : "off"}, releaseApproval=${board.board.releaseApproval}, targetBranch=${board.board.targetBranch ?? board.baseBranch ?? "default"}, autoReleaseReview=${board.board.autoReleaseReview ? "on" : "off"}, deployMode=${board.board.deployMode ?? "manual"}, deployQueuePolicy=${board.board.deployQueuePolicy}, autoDeploySettleMinutes=${board.board.autoDeploySettleMinutes}, preInstallDrainMinutes=${board.board.preInstallDrainMinutes}, deployAlsoInstallsOn=[${(board.board.deployAlsoInstallsOn ?? []).map((computer) => computer.label).join(", ")}], allowedTags=[${allowedTags.join(", ")}]).`,
        board: vibeBoardSettingsReply(board),
      };
    }
    case "preview_release": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const releasePreview = yield* boards.releasePreview(projectId).pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Merge preview: ${releasePreview.stagedItems.length} staged ${releasePreview.stagedItems.length === 1 ? "item" : "items"}, ${releasePreview.shippingItems.length} merging (targetBranch=${releasePreview.targetBranch ?? "default"}, releaseApproval=${releasePreview.releaseApproval}).${describeHeldItems(releasePreview.heldItems)}${describeGroupedItems(releasePreview.groupedItems)}`,
        releasePreview,
      };
    }
    case "ship_release": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const repositoryRoot =
        input.expectedRepositoryRoot !== undefined
          ? input.expectedRepositoryRoot
          : Option.match(yield* boards.projectContext(projectId), {
              onNone: () => null,
              onSome: ({ detection }) =>
                detection.kind === "worktree" ? detection.repositoryRoot : null,
            });
      const releaseShip = yield* boards
        .shipRelease({
          projectId,
          repositoryRoot,
          ...(input.itemIds != null && input.itemIds.length > 0 ? { itemIds: input.itemIds } : {}),
          ...(input.targetBranch != null ? { targetBranch: input.targetBranch } : {}),
          ...(input.releaseVersion != null ? { releaseVersion: input.releaseVersion } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Started merging ${releaseShip.shippedCount} staged ${releaseShip.shippedCount === 1 ? "item" : "items"} (merge ${releaseShip.releaseId}).${describeHeldItems(releaseShip.heldItems)}${describeGroupedItems(releaseShip.groupedItems)}`,
        releaseShip,
      };
    }
    case "reject_release": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .rejectReleaseItem({
          itemId,
          feedback: input.feedback ?? "",
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Sent "${item.title}" back from Merge for revision.`,
        item,
      };
    }
    case "deploy_release": {
      const target = yield* Effect.gen(function* () {
        if (input.releaseId != null) {
          return {
            releaseId: input.releaseId,
            ...(input.cancelPending ? { cancelPending: true as const } : {}),
          };
        }
        if (input.cancelPending)
          return yield* new VibeToolError({
            threadId,
            detail: "Canceling a pending deploy requires releaseId.",
          });
        const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
        const expected =
          input.expectedWorkspaceRoot ??
          Option.getOrUndefined(yield* boards.projectContext(projectId))?.deployWorkspaceRoot;
        return { projectId, ...(expected ? { workspaceRoot: expected } : {}) };
      });
      const release = yield* boards.deployRelease(target).pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: input.cancelPending
          ? "Canceled pending automatic deploy."
          : `Queued Deploy Agent for ${release.releaseVersion ?? release.releaseId}.`,
        release,
      };
    }
    case "release_history": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const releaseHistory = yield* boards
        .releaseHistory({
          projectId,
          ...(input.before === undefined ? {} : { before: input.before }),
          ...(input.failuresOnly === undefined ? {} : { failuresOnly: input.failuresOnly }),
        })
        .pipe(Effect.mapError(mapErr));
      return { action: input.action, detail: "Loaded merge history.", releaseHistory };
    }
    case "mark_release_deployed": {
      if (input.releaseId == null || input.deployCompletedAt === undefined) {
        return yield* new VibeToolError({
          threadId,
          detail: "releaseId and deployCompletedAt are required for mark_release_deployed.",
        });
      }
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const release = yield* boards
        .markReleaseDeployed({
          projectId,
          releaseId: input.releaseId,
          deployCompletedAt: input.deployCompletedAt,
          deployThreadId: input.deployThreadId ?? null,
          ...(input.deployNote ? { note: input.deployNote } : {}),
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Recorded ${release.releaseVersion ?? release.releaseId} as deployed. Nothing was deployed.`,
        release,
      };
    }
    case "acknowledge_deploy_failure": {
      if (input.releaseId == null || input.deployCompletedAt === undefined) {
        return yield* new VibeToolError({
          threadId,
          detail: "releaseId and deployCompletedAt are required for acknowledge_deploy_failure.",
        });
      }
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const release = yield* boards
        .acknowledgeDeployFailure({
          projectId,
          releaseId: input.releaseId,
          deployCompletedAt: input.deployCompletedAt,
          deployThreadId: input.deployThreadId ?? null,
        })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Acknowledged the deploy failure for ${release.releaseVersion ?? release.releaseId}.`,
        release,
      };
    }
    case "rename_tag": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      const fromTag = input.fromTag?.trim();
      const toTag = input.toTag?.trim();
      if (!fromTag || !toTag) {
        return yield* new VibeToolError({
          threadId,
          detail: "fromTag and toTag are required for rename_tag.",
        });
      }
      const board = yield* boards
        .renameTag(
          {
            projectId,
            fromTag: fromTag as NonNullable<VibeBoardToolInput["fromTag"]>,
            toTag: toTag as NonNullable<VibeBoardToolInput["toTag"]>,
            ...(input.color !== undefined ? { color: input.color } : {}),
          },
          { enforceAllowedTags: true },
        )
        .pipe(Effect.mapError(mapErr));
      const canonicalToTag = (() => {
        const checked = validateVibeAgentTags([toTag], board.board.allowedTags);
        return checked.ok && checked.tags[0] ? checked.tags[0] : toTag;
      })();
      return {
        action: input.action,
        detail: `Updated tag "${fromTag}" -> "${canonicalToTag}".`,
        board: vibeBoardSettingsReply(board),
      };
    }
    case "revoke_resource_lease": {
      const projectId = yield* resolveBoardProjectId(threadId, input.projectId);
      if (input.leaseId == null) {
        return yield* new VibeToolError({
          threadId,
          detail: "leaseId is required for revoke_resource_lease.",
        });
      }
      const board = yield* boards
        .revokeResourceLease({ projectId, leaseId: input.leaseId })
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Revoked host resource lease ${input.leaseId}.`,
        board: vibeBoardSettingsReply(board),
      };
    }
    case "clear_merge_wait": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .clearMergeWait(itemId, yield* callingChat(threadId))
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Ended the wait of "${item.title}". ${
          item.status === "queued"
            ? "It is an ordinary queued item again, in the place it kept."
            : "It will resume on the next free slot."
        }`,
        item,
      };
    }
    case "set_wait": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const target = yield* readWaitTarget(threadId, {
        itemId: input.waitForItemId,
        chatThreadId: input.waitForThreadId,
        environmentId: input.waitForEnvironmentId,
        until: input.waitUntil,
        names: "waitForItemId, waitForThreadId or waitUntil",
      });
      const item = yield* boards
        .setWait(
          {
            itemId,
            request: {
              target,
              sentence: input.waitSentence,
              latestAt: input.waitLatest,
              criteria: input.waitCriteria,
            },
          },
          yield* callingChat(threadId),
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: isVibeItemWaiting(item)
          ? `"${item.title}" waits. It holds no agent slot, nobody is alerted, and it goes on by itself.${item.status === "queued" ? " It keeps its place in the queue, and items behind it start as usual." : ""}`
          : `Nothing to wait for: "${item.title}" goes on as usual.`,
        item,
      };
    }
    case "set_merge_after": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const conditions = [
        ...(input.mergeAfterItemIds?.length
          ? [{ kind: "items" as const, itemIds: input.mergeAfterItemIds }]
          : []),
        ...(input.mergeNotBefore != null
          ? [{ kind: "time" as const, at: input.mergeNotBefore }]
          : []),
        ...(input.mergeUntilReleased === true ? [{ kind: "release" as const }] : []),
      ];
      const [condition] = conditions;
      if (condition === undefined || conditions.length > 1) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "set_merge_after takes exactly one of mergeAfterItemIds, mergeNotBefore or mergeUntilReleased true.",
        });
      }
      const item = yield* boards
        .setMergeAfter(
          {
            itemId,
            condition,
            ...(input.mergeHoldReason != null ? { reason: input.mergeHoldReason } : {}),
            mergeWhenMet: input.mergeWhenHoldEnds === true,
          },
          yield* callingChat(threadId),
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: item.mergeAfter
          ? `"${item.title}" is held. ${describeMergeAfter(item, item.mergeAfter)}. Its work and review carry on, and nobody is alerted.`
          : `Nothing to wait for: the condition is already met, so "${item.title}" is not held.`,
        item,
      };
    }
    case "lift_merge_after": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .liftMergeAfter(itemId, yield* callingChat(threadId))
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Lifted the merge hold on "${item.title}". ${
          item.status === "merging"
            ? "It is merging now."
            : item.status === "ready-to-release"
              ? item.mergeAfter
                ? yield* describeMergeStart(item)
                : "It waits in Staged for merge approval."
              : "It carries on as usual."
        }`,
        item,
      };
    }
    case "set_contained_in": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const { containedInItemId } = input;
      if (containedInItemId == null) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "set_contained_in needs containedInItemId, the item that brings this one's work along. Use clear_contained_in to take the mark off.",
        });
      }
      const item = yield* boards
        .setContainedIn({ itemId, containedInItemId }, yield* callingChat(threadId))
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `"${item.title}" waits without an agent slot${item.mergeAfter ? `. ${describeMergeAfter(item, item.mergeAfter)}` : ""}. It becomes Done by itself if that item lands with all of its commits, and needs the owner otherwise.`,
        item,
      };
    }
    case "clear_contained_in": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .setContainedIn({ itemId, containedInItemId: null }, yield* callingChat(threadId))
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `"${item.title}" is no longer contained in another item and goes on as usual (${item.status}).`,
        item,
      };
    }
    case "set_merge_group": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      if (!input.mergeWithItemIds?.length) {
        return yield* new VibeToolError({
          threadId,
          detail: "set_merge_group needs mergeWithItemIds: the other items to merge together with.",
        });
      }
      const item = yield* boards
        .setMergeGroup(
          {
            itemId,
            itemIds: input.mergeWithItemIds,
            ...(input.mergeGroupReason != null ? { reason: input.mergeGroupReason } : {}),
          },
          yield* callingChat(threadId),
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `${item.mergeGroup ? `"${item.title}": ${describeVibeMergeGroup({ ...item, mergeGroup: item.mergeGroup })}. ` : ""}They are checked as one and land in one step once all have passed and are approved, or none lands. Nobody is alerted while they wait.`,
        item,
      };
    }
    case "clear_merge_group": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      const item = yield* boards
        .clearMergeGroup(itemId, yield* callingChat(threadId))
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail: `Undid the merge group of "${item.title}". Each of its items merges on its own again, under the board's normal approval.`,
        item,
      };
    }
    case "merge_anyway": {
      const itemId = yield* requireItemId(threadId, input.itemId, input.action);
      if (input.expectedHoldSetAt == null) {
        return yield* new VibeToolError({
          threadId,
          detail:
            "merge_anyway needs expectedHoldSetAt: mergeAfter.setAt from get_item_detail, for the hold you told the owner about. Use it only when the owner asked to merge without waiting.",
        });
      }
      const item = yield* boards
        .mergeAnyway(
          { itemId, expectedSetAt: input.expectedHoldSetAt },
          yield* callingChat(threadId),
        )
        .pipe(Effect.mapError(mapErr));
      return {
        action: input.action,
        detail:
          item.status === "done"
            ? `"${item.title}" is already merged.`
            : item.status === "merging"
              ? `Merging "${item.title}" without waiting. It still goes through the normal merge check.`
              : `Approved "${item.title}" to merge without waiting. ${yield* describeMergeStart(item)}`,
        item,
      };
    }
  }
});

export const VibeBoardToolkitHandlersLive = VibeBoardToolkit.toLayer({
  vibe_board: handleVibeBoard,
} satisfies Parameters<typeof VibeBoardToolkit.toLayer>[0]);
