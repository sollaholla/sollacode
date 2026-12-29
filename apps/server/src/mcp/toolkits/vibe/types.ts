import { InspectionAction } from "../../../vibe/inspection.ts";
import {
  DurableJobControl,
  DurableJobSnapshot,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VIBE_DEFAULT_TAGS,
  VIBE_DEPLOY_PROMPT_MAX_LENGTH,
  VibeDeployFailureCategory,
  VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH,
  VIBE_DEPLOY_SUMMARY_MAX_LENGTH,
  VIBE_HOST_RESOURCE_NAME_MAX_LENGTH,
  VIBE_ITEM_DESCRIPTION_MAX_LENGTH,
  VIBE_ITEM_TITLE_MAX_LENGTH,
  VIBE_MAX_ALLOWED_TAGS,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  VIBE_MAX_DEPLOY_WORKFLOW_FILES,
  VIBE_MAX_HOST_RESOURCES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_REVIEW_CHECKS,
  VIBE_MAX_REVIEW_DISCIPLINES,
  VIBE_MAX_REVIEW_ROUNDS_LIMIT,
  VIBE_MAX_TAGS_PER_ITEM,
  VIBE_MERGE_AFTER_MAX_TARGETS,
  VIBE_MERGE_GROUP_MAX_ITEMS,
  VIBE_MERGE_WAIT_REASON_MAX_LENGTH,
  VIBE_NOTE_MAX_LENGTH,
  VIBE_REVIEW_SUMMARY_MAX_LENGTH,
  VIBE_WAIT_MAX_CRITERIA,
  VibeBoard,
  VibeGitRepoPath,
  VibeBoardStatus,
  VibeSchedulerStall,
  VibeDeployMode,
  VibeDeployQueuePolicy,
  VibeAutoDeploySettleMinutes,
  VIBE_MAX_DEPLOY_COMPUTERS,
  VibeDeployComputerId,
  VibePreInstallDrainMinutes,
  VibeDeployWorkflowFile,
  VibeDisciplineGrade,
  VibeFinishedWorktrees,
  VibeGrade,
  VibeHostResourceConfig,
  VibeHostResourceMode,
  VibeHostResourceName,
  VibeItem,
  VibeItemDetailResult,
  VibeItemId,
  VibeHoldDecision,
  VibeItemPriority,
  VibeItemSchedule,
  VibeItemStatus,
  VibeItemType,
  VibeItemWait,
  VibeOverview,
  VibeReleaseApprovalMode,
  VibeReleaseHistoryCursor,
  VibeReleaseHistoryEntry,
  VibeReleaseHistoryPage,
  VibeReleaseId,
  VibeReleasePreviewResult,
  VibeReleaseShipResult,
  VibeRequiredResourceInput,
  VibeResourceEstimate,
  VibeResourceLeaseId,
  VibeResourceLeaseState,
  VibeResourceUnit,
  VibeReviewId,
  VibeReviewSubmission,
  VibeStorageCleanupResult,
  VibeTag,
  VibeTagColor,
  VibeCriterionId,
  VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";
import { graphicsSources, reviewChoices, reviewShape } from "../../../vibe/reviewSubmission.ts";

import { ProviderUsageSummary } from "../workspace/types.ts";

const NonBlank = (maxLength: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxLength));

export const VibeReportProgressInput = Schema.Struct({
  inspection: Schema.optionalKey(InspectionAction),
  note: NonBlank(VIBE_NOTE_MAX_LENGTH).annotate({
    description: "One short line on the step you just finished or are starting.",
  }),
});
export type VibeReportProgressInput = typeof VibeReportProgressInput.Type;

export const VibeSubmitWorkInput = Schema.Struct({
  inspectionRevision: Schema.optionalKey(NonBlank(64)),
  summary: NonBlank(VIBE_REVIEW_SUMMARY_MAX_LENGTH).annotate({
    description:
      "What you changed and how you verified it. The reviewer sees this after independent inspection.",
  }),
  waitSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 240 })).annotate({
      description:
        "Seconds to wait for Solla's typecheck of the touched packages (default 40). Raise it only if your tool-call limit is longer.",
    }),
  ),
});
export type VibeSubmitWorkInput = typeof VibeSubmitWorkInput.Type;

export const CiLookup = Schema.Struct({
  criterion: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^C[1-9][0-9]{0,2}$/u))),
});
export type CiLookup = typeof CiLookup.Type;
export const CiLookupResult = Schema.Struct({ detail: Schema.String });

const reviewFieldValues = new Map([
  ...Object.entries(reviewChoices),
  ["criterion", "a listed criterion ID such as C1"],
]);

// MCP returns the decoder message verbatim. Keep the first field path without
// rendering the submitted value, which may contain an entire artifact or log.
function reviewFormatError(issue: SchemaIssue.Issue) {
  const path: PropertyKey[] = [];
  while (issue._tag === "Composite" || issue._tag === "Pointer" || issue._tag === "Encoding") {
    if (issue._tag === "Pointer") path.push(...issue.path);
    issue = issue._tag === "Composite" ? issue.issues[0] : issue.issue;
  }
  const field = path.at(-1);
  const location =
    path
      .map((key) => (typeof key === "number" ? `[${key}]` : `.${String(key)}`))
      .join("")
      .replace(/^\./, "") || "arguments";
  let expected =
    field === "source" && path.includes("views")
      ? graphicsSources
      : field === "kind" && path.includes("checks")
        ? reviewChoices.checkKind
        : reviewFieldValues.get(String(field));
  if (issue._tag === "Filter") expected = issue.filter.annotations?.expected;
  if (!expected && issue._tag === "MissingKey") expected = "a required field";
  if (!expected && issue._tag === "InvalidType") {
    const type = issue.ast._tag;
    expected = type === "Objects" ? "object" : type === "Arrays" ? "array" : type.toLowerCase();
  }
  return new SchemaIssue.InvalidValue(Option.none(), {
    message:
      `Invalid ${location}${expected ? `: expected ${expected}` : ""}. Use ${reviewShape}. Nothing recorded. Correct and resubmit in the same turn.`.slice(
        0,
        600,
      ),
  });
}

export const VibeSubmitReviewInput = Schema.Struct({
  evidence: Schema.optionalKey(VibeReviewSubmission).annotate({
    description:
      "Required to pass. Use the current revision token and one independent check per criterion. Use kind inspection for reading files or artifacts. Execution requires kind execution with a Solla-proven receipt: source runner citing receipt:<id> from vibe_verification for a criterion its command is bound to, or source attested-ci with the digest from vibe_ci_receipts. Graphics require reviewer captures.",
  }),
  grades: Schema.Array(VibeDisciplineGrade)
    .check(Schema.isMinLength(1), Schema.isMaxLength(VIBE_MAX_REVIEW_DISCIPLINES))
    .annotate({
      description:
        "One entry per discipline you reviewed: its name, a grade from A+ down to F, and concrete findings naming exactly where each flaw is. Leave findings empty only when there is nothing to fix.",
    }),
  summary: NonBlank(VIBE_REVIEW_SUMMARY_MAX_LENGTH).annotate({
    description: "A short overall verdict.",
  }),
}).pipe(Schema.middlewareDecoding(Effect.mapError(reviewFormatError)));
export type VibeSubmitReviewInput = typeof VibeSubmitReviewInput.Type;

export const VibeSubmitReleaseDecisionInput = Schema.Struct({
  verdict: Schema.Literals(["approve", "request_changes"]).annotate({
    description:
      "'approve' when the final candidate merge commit is clean and safe to land on the target branch, or 'request_changes' when conflicts, regressions, or unresolved issues require the Builder to fix the ticket first.",
  }),
  summary: NonBlank(VIBE_REVIEW_SUMMARY_MAX_LENGTH).annotate({
    description: "Concise merge audit verdict summarizing what you checked.",
  }),
  issues: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.String.check(Schema.isMaxLength(VIBE_REVIEW_SUMMARY_MAX_LENGTH)),
        Schema.Array(Schema.String.check(Schema.isMaxLength(VIBE_REVIEW_SUMMARY_MAX_LENGTH))).check(
          Schema.isMaxLength(64),
        ),
      ]),
    ),
  ).annotate({
    description:
      "Concrete actionable issues, conflict resolutions, or regressions the Builder must fix when verdict='request_changes'. Accepts a single string or an array of issue strings.",
  }),
  itemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "Only for a merge group with verdict='request_changes': the id of the one ticket that caused the problem. It goes back to its Builder and the others keep their passed reviews. Omit it when you cannot tell, and the owner decides.",
  }),
  blocker: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "Set true when verdict='request_changes' due to a real merge blocker so Solla pauses other in-progress board items and prioritizes fixing this ticket first.",
  }),
  releaseVersion: Schema.optional(Schema.NullOr(NonBlank(64))).annotate({
    description:
      "Version badge label (e.g. 'v1.2.4' or '0.1.1014') inferred from the repo's versioning workflow when verdict='approve'. Must advance past any prior merged Vibe version on the target branch unless explicitly requested.",
  }),
});
export type VibeSubmitReleaseDecisionInput = typeof VibeSubmitReleaseDecisionInput.Type;

export const VibeSubmitDeployResultInput = Schema.Struct({
  status: Schema.Literals(["succeeded", "failed"]).annotate({
    description:
      "'succeeded' when the deployment succeeded and passed verification, or 'failed' when deployment failed.",
  }),
  summary: NonBlank(VIBE_DEPLOY_SUMMARY_MAX_LENGTH).annotate({
    description: "Concise summary of what was deployed and how it was verified (or what failed).",
  }),
  failureCategory: Schema.optionalKey(VibeDeployFailureCategory).annotate({
    description: "When the deploy fails, select the stage that failed for the recovery brief.",
  }),
  error: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_SUMMARY_MAX_LENGTH))),
  ).annotate({
    description: "Actionable error details when status='failed'.",
  }),
  attempt: Schema.optional(Schema.NullOr(NonBlank(200))).annotate({
    description:
      "The deploy attempt named in your newest deploy prompt, exactly as written. Always pass it: this chat is reused, so it tells Solla which deploy the result is for. If Solla marked that attempt failed in the meantime, status='succeeded' with it still corrects the record.",
  }),
});
export type VibeSubmitDeployResultInput = typeof VibeSubmitDeployResultInput.Type;

export const VibeReportDeployEtaInput = Schema.Struct({
  estimatedCompletionAt: NonBlank(64).annotate({
    description:
      "Estimated completion date and time as an ISO-8601 timestamp with timezone offset or 'Z' (for example '2026-12-19T18:30:00Z' or '2026-12-19T13:30:00-05:00'). Must be in the future and after deployment start.",
  }),
});
export type VibeReportDeployEtaInput = typeof VibeReportDeployEtaInput.Type;

export const VibeVerificationInput = Schema.Struct({
  action: Schema.Literals(["list", "get", "run"]).annotate({
    description:
      "list: available commands, ad-hoc support, this review's commit and receipts. get: one receipt with its result files. run: start a listed command by commandId OR execute an ad-hoc command via argv on this review's exact commit inside Solla's isolated sandbox OR, with the receiptId of Solla's own hand-in typecheck, bind that passed result to criteria without running it again.",
  }),
  commandId: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(64)).annotate({
      description: "For run: a command id from list.",
    }),
  ),
  argv: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4096)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(64))
      .annotate({
        description:
          "For run (when adHocSupported is true): command and arguments to run in Solla's isolated sandbox on this exact commit (e.g. ['pnpm','exec','vp','test','run','path/to/test.ts'] or ['node','--test','path/to/test.ts']), with criteria naming the criteria it proves. Shells like sh/bash/cmd are refused.",
      }),
  ),
  criteria: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^C[1-9][0-9]{0,2}$/u)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS))
      .annotate({
        description:
          "Required for an argv or receiptId run: the criterion IDs (e.g. ['C1']) this command proves. Its receipt can be cited only for these, and a run for other criteria is a separate run. Listed commands carry the owner's binding in list.",
      }),
  ),
  includeRoots: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(512)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(64))
      .annotate({
        description: "Optional repo-relative paths for a partial snapshot during an ad-hoc run.",
      }),
  ),
  watchPaths: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(512)))
      .check(Schema.isMinLength(1), Schema.isMaxLength(64))
      .annotate({
        description:
          "Optional additional repo-relative paths (fixtures, harnesses, configs) whose blob changes invalidate carried-forward receipts for this ad-hoc run.",
      }),
  ),
  cwd: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(512)).annotate({
      description:
        "Optional repo-relative working subdirectory inside the snapshot for an ad-hoc run.",
    }),
  ),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 1800 })).annotate({
      description: "Optional command timeout in seconds for an ad-hoc run (default 300).",
    }),
  ),
  waitSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 })).annotate({
      description:
        "For run or get: seconds to wait for the run to finish (up to 240), so its result comes back in this call instead of polling. Default 120 for an argv run, otherwise 0. If your own tool-call limit is shorter, ask for less than it.",
    }),
  ),
  receiptId: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(64)).annotate({
      description:
        "For get: a receipt id. For run: the hand-in typecheck's receipt id, to cite it for criteria.",
    }),
  ),
});
export type VibeVerificationInput = typeof VibeVerificationInput.Type;

export const VibeVerificationResult = Schema.Struct({
  action: Schema.String,
  result: Schema.Unknown,
});
export type VibeVerificationResult = typeof VibeVerificationResult.Type;

export const VibeResourceLeaseInput = Schema.Struct({
  action: Schema.Literals(["request", "release", "status", "revise"]).annotate({
    description:
      "request: acquire a lease for an owner-configured host resource for an active Builder or Reviewer (or enter waiting-resource and free your concurrency slot if busy; end your turn with AGENT_STOP on status='waiting'). release: release a held lease or cancel a pending wait. status: inspect configured host resources, live budgets/excess, and your lease state. revise: assigned Builder or Reviewer updates this item's requiredResources estimates live (immediately recalculating admission and queue state).",
  }),
  resource: Schema.optionalKey(
    NonBlank(VIBE_HOST_RESOURCE_NAME_MAX_LENGTH).annotate({
      description:
        "Name of an owner-configured host resource (required for request; optional for release or status).",
    }),
  ),
  amount: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)).annotate({
      description:
        "Optional requested amount for action='request' (1-90 for percentage resources; 1-capacity for count resources). Defaults to 90% for percentage or 1 slot for count.",
    }),
  ),
  unit: Schema.optionalKey(
    VibeResourceUnit.annotate({
      description:
        "Optional unit ('percent' or 'count') matching the resource mode for action='request'.",
    }),
  ),
  requiredResources: Schema.optionalKey(
    Schema.Array(VibeRequiredResourceInput)
      .check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES))
      .annotate({
        description:
          "Required for action='revise': replacement list of resource estimates ({ resource, amount, unit }) for this item. Pass [] to release all pre-reserved estimates.",
      }),
  ),
});
export type VibeResourceLeaseInput = typeof VibeResourceLeaseInput.Type;

export const VibeResourceLeaseResult = Schema.Struct({
  action: Schema.Literals(["request", "release", "status", "revise"]),
  status: Schema.Literals(["granted", "waiting", "released", "idle", "ok", "updated"]),
  resource: Schema.optionalKey(VibeHostResourceName),
  leaseId: Schema.optionalKey(VibeResourceLeaseId),
  amount: Schema.optionalKey(NonNegativeInt),
  unit: Schema.optionalKey(VibeResourceUnit),
  position: Schema.optionalKey(NonNegativeInt),
  detail: Schema.String,
  requiredResources: Schema.optionalKey(Schema.Array(VibeResourceEstimate)),
  resources: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: VibeHostResourceName,
        mode: VibeHostResourceMode,
        capacity: NonNegativeInt,
        budgetCap: NonNegativeInt,
        used: NonNegativeInt,
        excess: NonNegativeInt,
        overBudget: Schema.Boolean,
        heldCount: NonNegativeInt,
        queueLength: NonNegativeInt,
        myState: Schema.NullOr(VibeResourceLeaseState),
        myAmount: Schema.NullOr(NonNegativeInt),
        myUnit: Schema.NullOr(VibeResourceUnit),
        myPosition: Schema.NullOr(NonNegativeInt),
      }),
    ),
  ),
});
export type VibeResourceLeaseResult = typeof VibeResourceLeaseResult.Type;

const WaitCriteria = Schema.Array(NonBlank(32)).check(Schema.isMaxLength(VIBE_WAIT_MAX_CRITERIA));

export const VibeMergeWaitInput = Schema.Struct({
  action: Schema.Literals(["wait", "clear", "status"]).annotate({
    description:
      "wait: put this item into a wait that no person has to end (frees your board slot and device leases; end your turn with AGENT_STOP if status='waiting'). Pass exactly one of itemId, chatThreadId or until. clear: end your current wait. status: inspect it.",
  }),
  itemId: Schema.optionalKey(VibeItemId).annotate({
    description:
      "To wait for another item to merge: its Vibe item ID on this same board (find it with vibe_board action='get_board' and query).",
  }),
  chatThreadId: Schema.optionalKey(ThreadId).annotate({
    description:
      "To wait for a message from another chat: its thread id (find it with workspace_consult list_threads). Only a message that chat sends to this one ends the wait.",
  }),
  environmentId: Schema.optionalKey(EnvironmentId).annotate({
    description: "With chatThreadId on a connected computer: that computer's environmentId.",
  }),
  until: Schema.optionalKey(NonBlank(64)).annotate({
    description:
      "To wait for a time: a future ISO date and time with its UTC offset, at most 30 days ahead.",
  }),
  reason: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH)).annotate({
      description:
        "What is missing, in one plain sentence the owner understands without context: it is shown on the card. Required with chatThreadId or until, optional with itemId.",
    }),
  ),
  latest: Schema.optionalKey(NonBlank(64)).annotate({
    description:
      "With chatThreadId or itemId: ISO time after which the owner is asked instead. A wait for a chat lasts 24 hours when omitted.",
  }),
  criteria: Schema.optionalKey(WaitCriteria).annotate({
    description:
      "Ids of the acceptance criteria that cannot be checked before the wait ends, such as ['C2'].",
  }),
});
export type VibeMergeWaitInput = typeof VibeMergeWaitInput.Type;

export const VibeMergeWaitResult = Schema.Struct({
  action: Schema.Literals(["wait", "clear", "status"]),
  status: Schema.Literals(["waiting", "already_merged", "ready", "cleared", "idle"]),
  targetItemId: Schema.optionalKey(VibeItemId),
  targetItemTitle: Schema.optionalKey(Schema.String),
  targetItemStatus: Schema.optionalKey(Schema.NullOr(VibeItemStatus)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wait: Schema.optionalKey(VibeItemWait),
  mergedCommit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mergedBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  detail: Schema.String,
});
export type VibeMergeWaitResult = typeof VibeMergeWaitResult.Type;

export const VibeToolResult = Schema.Struct({
  status: Schema.Literal("recorded"),
  detail: Schema.String,
});
export type VibeToolResult = typeof VibeToolResult.Type;

export class VibeToolError extends Schema.TaggedErrorClass<VibeToolError>()("VibeToolError", {
  threadId: ThreadId,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const VibeBoardRoleModelInput = Schema.Struct({
  instanceId: NonBlank(128).annotate({
    description:
      "Provider instance id from action=provider_usage (e.g. 'antigravity', 'claudeAgent', 'codex').",
  }),
  model: NonBlank(200).annotate({
    description: "Model slug offered by that provider instance (from action=provider_usage).",
  }),
  effort: Schema.optional(Schema.NullOr(NonBlank(64))).annotate({
    description:
      "Optional reasoning effort supported by that model (e.g. 'medium', 'high', 'xhigh', 'max'). Omit to use the model's default.",
  }),
});
export type VibeBoardRoleModelInput = typeof VibeBoardRoleModelInput.Type;

export const VibeBoardToolAction = Schema.Literals([
  "get_board",
  "get_item_detail",
  "durable_jobs",
  "list_boards",
  "provider_usage",
  "create_item",
  "update_item",
  "move_item",
  "delete_item",
  "cancel_merge",
  "clear_done",
  "cleanup_storage",
  "retry_item",
  "requeue_item",
  "start_item",
  "accept_item",
  "attest_criterion",
  "decide_hold",
  "update_board",
  "preview_release",
  "ship_release",
  "reject_release",
  "deploy_release",
  "mark_release_deployed",
  "acknowledge_deploy_failure",
  "release_history",
  "rename_tag",
  "revoke_resource_lease",
  "clear_merge_wait",
  "set_wait",
  "set_merge_after",
  "lift_merge_after",
  "set_contained_in",
  "clear_contained_in",
  "set_merge_group",
  "clear_merge_group",
  "merge_anyway",
  "check_verification_config",
]);
export type VibeBoardToolAction = typeof VibeBoardToolAction.Type;

export const VibeBoardToolInput = Schema.Struct({
  durableJobs: Schema.optionalKey(DurableJobControl),
  action: VibeBoardToolAction.annotate({
    description:
      "Operation on the Vibe board. Read: get_board (settings plus one short row per item: open items, then the latest finished ones; pass query to search titles or offset for more), get_item_detail (one item in full: brief, notes, reviews, chats), list_boards, provider_usage (live account headroom, reset times, and models/efforts), preview_release (inspect staged ready-to-release items, commits, and diffs), release_history (page through merges or current deploy failures). Items: create_item, update_item, move_item (reorder queued or pull active back to queue), delete_item (pass abandonDeploy true for a deploy-recovery item that still holds a failed deploy), cancel_merge (stop a merging item before it lands and return it to Needs you; nothing on the target branch changes), set_wait (put a queued item, or one its Builder is on, into a wait that no person has to end: pass waitSentence and one of waitForItemId, waitForThreadId or waitUntil; it holds no agent slot, goes on by itself, and a new wait replaces the old one), clear_merge_wait (end any such wait now without skipping a check; only the owner can continue without the blocked checks, in the Solla UI), set_merge_after (hold an item's merge on purpose, in any state before it lands: pass one of mergeAfterItemIds, mergeNotBefore or mergeUntilReleased, with an optional mergeHoldReason; its build and review carry on, it then waits in Staged without an agent slot and merges by itself when the hold ends, and a new hold replaces the old one), lift_merge_after (end that hold now, without approving anything), merge_anyway (only when the owner asks for it: end the hold of a Staged item and merge it now without waiting; it counts as the owner's merge approval, the merge check still runs, and expectedHoldSetAt is required; not for an item in a merge group or a contained one), set_merge_group (make itemId and mergeWithItemIds merge together, with an optional mergeGroupReason: each is built and reviewed as usual and waits in Staged until all have passed; then they are checked as one combined state and land in one step, or none lands; a new group replaces the one itemId is in), clear_merge_group (undo that group, so each merges on its own again), set_contained_in (mark a queued, staged or stopped item whose work another item brings along, with containedInItemId: it waits without an agent slot, and once the other item lands with all its commits it becomes Done by itself; if part is missing it goes to Needs you and nothing is closed; not for an item in a merge group), clear_contained_in (take that mark off; the item goes on as usual), clear_done (remove finished Done items and free storage), retry_item, requeue_item, start_item (manually start a queued item when autoDequeue is off), accept_item (accept a reviewed state as-is, resetting worktree to that reviewed commit), attest_criterion (only when the owner tells you they verified an [owner] criterion themselves: relay their note on what they ran and the result; recorded as relayed by this chat), decide_hold (only when the owner asks: Escalate, Cancel blocker, Veto hold or Reinstate on a deploy-recovery or merge-priority item holding the board; pass holdDecision and expectedFailedAt), rename_tag. Maintenance: cleanup_storage (safely remove kept/orphaned clean Vibe worktrees and branches). Board & merges (use only when asked to manage the board/merges externally): update_board (run/pause, concurrency, targetGrade, maxReviewRounds, autoDequeue, autoDequeueResumesAt, releaseApproval 'auto'|'manual', fastMode/fastRelease/fastDeploy, builderModel/advisorModel/reviewerModel), ship_release (approve & land staged items), reject_release (send a staged item back with feedback), deploy_release (deploy or retry), mark_release_deployed (only when the owner says the release is live: record its current failed deploy as deployed without deploying anything, which releases the board hold and finishes its recovery item; pass releaseId, deployCompletedAt and deployThreadId from release_history, with an optional deployNote), acknowledge_deploy_failure (clear the alert for the current failed attempt). Owner: check_verification_config (validate vibe-verification.json: located schema errors, repositoryRoot, pinned codex and git, each command's program and include roots, and whether this host can run commands; runs no command). Vibe worker threads may call list_boards, get_board, get_item_detail, provider_usage, preview_release, release_history, durable_jobs (own jobs only; request asks a person to launch one), or create_item (for separate follow-up bugs). Vibe reviewer, advisor, merge, and deploy threads may call read-only inspection actions (list_boards, get_board, get_item_detail, provider_usage, preview_release, release_history).",
  }),
  projectId: Schema.optional(Schema.NullOr(ProjectId)).annotate({
    description: "Target project id. Omit to use the calling chat's current project.",
  }),
  instanceId: Schema.optional(Schema.NullOr(NonBlank(128))).annotate({
    description:
      "For provider_usage: filter to one provider instance id and return its full model list.",
  }),
  itemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "Target item id for update_item, move_item, delete_item, cancel_merge, retry_item, requeue_item, accept_item, decide_hold, reject_release, set_wait, clear_merge_wait, set_merge_after, lift_merge_after, merge_anyway, set_merge_group, clear_merge_group, set_contained_in, or clear_contained_in.",
  }),
  itemIds: Schema.optional(Schema.NullOr(Schema.Array(VibeItemId))).annotate({
    description:
      "For ship_release: optional subset of staged ready-to-release item ids to ship. Omit to ship all staged items. Items that merge together ship as a whole group or not at all.",
  }),
  waitForItemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description: "For set_wait: id of the item on the same board that must merge first.",
  }),
  waitForThreadId: Schema.optional(Schema.NullOr(ThreadId)).annotate({
    description:
      "For set_wait: thread id of the chat whose message to the item's Builder ends the wait.",
  }),
  waitForEnvironmentId: Schema.optional(Schema.NullOr(EnvironmentId)).annotate({
    description:
      "For set_wait with waitForThreadId on a connected computer: that computer's environmentId.",
  }),
  waitUntil: Schema.optional(Schema.NullOr(NonBlank(64))).annotate({
    description:
      "For set_wait: a future ISO time with its UTC offset, at most 30 days ahead, at which the item goes on.",
  }),
  waitSentence: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH))),
  ).annotate({
    description:
      "For set_wait: what is missing, in one plain sentence shown on the card, such as 'ten scans are still running'.",
  }),
  waitLatest: Schema.optional(Schema.NullOr(NonBlank(64))).annotate({
    description:
      "For set_wait with an item or a chat: ISO time after which the item goes to Needs you. 24 hours for a chat when omitted.",
  }),
  waitCriteria: Schema.optional(Schema.NullOr(WaitCriteria)).annotate({
    description:
      "For set_wait: ids of the item's criteria that cannot be checked before the wait ends.",
  }),
  mergeAfterItemIds: Schema.optional(
    Schema.NullOr(Schema.Array(VibeItemId).check(Schema.isMaxLength(VIBE_MERGE_AFTER_MAX_TARGETS))),
  ).annotate({
    description:
      "For set_merge_after: ids of items on the same board that must all land before this one merges.",
  }),
  containedInItemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "For set_contained_in: id of the item on the same board whose branch has all of this item's commits.",
  }),
  mergeNotBefore: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "For set_merge_after: a future time, with its UTC offset (such as 2026-12-28T09:00:00-05:00), before which the item does not merge. A time that passes while Solla is closed still counts.",
  }),
  mergeUntilReleased: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description: "For set_merge_after: true to hold the merge until someone lifts the hold.",
  }),
  mergeHoldReason: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH))),
  ).annotate({
    description:
      "For set_merge_after: short reason shown on the card, such as 'needs the new field'.",
  }),
  mergeWhenHoldEnds: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For set_merge_after on a board with releaseApproval 'manual': true also approves the merge, like ship_release, so the item merges when the hold ends. Only pass true when the owner asked for that. Omitted or false: an item that is not approved yet waits in Staged for approval after the hold. Boards on 'auto' and items already approved merge either way.",
  }),
  mergeWithItemIds: Schema.optional(
    Schema.NullOr(Schema.Array(VibeItemId).check(Schema.isMaxLength(VIBE_MERGE_GROUP_MAX_ITEMS))),
  ).annotate({
    description:
      "For set_merge_group: ids of the other items, on the same board, repository and target branch, that merge together with itemId.",
  }),
  mergeGroupReason: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH))),
  ).annotate({
    description:
      "For set_merge_group: short reason shown on the cards, such as 'the page needs the new field'.",
  }),
  expectedHoldSetAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "For merge_anyway: mergeAfter.setAt of the hold you told the owner about, from get_item_detail. A hold that changed since is refused, so the owner decides on the current one.",
  }),
  releaseId: Schema.optional(Schema.NullOr(VibeReleaseId)).annotate({
    description:
      "Target release id for deploy_release, mark_release_deployed or acknowledge_deploy_failure.",
  }),
  query: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_ITEM_TITLE_MAX_LENGTH))),
  ).annotate({
    description:
      "For get_board: list only items whose title has all of these words, in any order or case, open and finished alike. Use it to check for duplicates before create_item.",
  }),
  offset: Schema.optional(Schema.NullOr(NonNegativeInt)).annotate({
    description:
      "For get_board: skip this many items. Pass nextOffset from the previous reply, with the same query, to get the next page.",
  }),
  before: Schema.optionalKey(VibeReleaseHistoryCursor).annotate({
    description: "For release_history: pass the next cursor from the previous page.",
  }),
  failuresOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description: "For release_history: return only current, unacknowledged deploy failures.",
  }),
  deployCompletedAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "For mark_release_deployed and acknowledge_deploy_failure: deployCompletedAt from the failed merge in release_history. Pass null if the merge has no completion time.",
  }),
  deployThreadId: Schema.optional(Schema.NullOr(ThreadId)).annotate({
    description:
      "For mark_release_deployed and acknowledge_deploy_failure: deployThreadId from the failed merge in release_history, if any.",
  }),
  deployNote: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH))),
  ).annotate({
    description:
      "For mark_release_deployed: the owner's own short note on why the release counts as deployed, kept in Merge History. Never invent it.",
  }),
  beforeItemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "For move_item: place itemId just before this queued item id, or null/omit to move to the end of the queue.",
  }),
  pauseAutoDequeue: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For move_item when returning an active item to the queue: pass true to switch autoDequeue to false (Manual) so Auto does not immediately launch the next queued item.",
  }),
  replaceItemId: Schema.optional(Schema.NullOr(VibeItemId)).annotate({
    description:
      "For start_item, or decide_hold escalate, when concurrency slots are full: optional active (working/reviewing) item id on the same board to stop and return to the front of the queue atomically so itemId can take its slot.",
  }),
  holdDecision: Schema.optional(Schema.NullOr(VibeHoldDecision)).annotate({
    description:
      "For decide_hold on a deploy-recovery or merge-priority item that holds the board (queued or needs you): 'escalate' starts the recovery, or resumes the merge, now at the front, taking a slot (pass replaceItemId when slots are full) and retrying past a review limit; 'cancel' (Cancel blocker) turns it into an ordinary item at the end of the queue (a deploy recovery leaves the failed deploy in Merge History; a capacity hold is removed); 'veto' (Veto hold) keeps it visible but lets other work start, accept and merge; 'reinstate' restores a vetoed hold.",
  }),
  expectedFailedAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "For decide_hold: the item's deployRecovery.failedAt, or mergeResolution.since for a merge-priority item, from get_item_detail. A newer failure refuses the decision so it is reviewed first.",
  }),
  reviewId: Schema.optional(Schema.NullOr(VibeReviewId)).annotate({
    description:
      "For accept_item: optional specific graded review round id to accept and roll back to (reviews before or at a merge conflict, deployment error, or failed merge check cannot be accepted). Omit to accept the latest eligible graded review or current work.",
  }),
  attestCriterion: Schema.optional(Schema.NullOr(VibeCriterionId)).annotate({
    description:
      "For attest_criterion: the [owner] criterion id (for example C3) of an item waiting on owner attestation.",
  }),
  attestNote: Schema.optional(
    Schema.NullOr(NonBlank(VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH)),
  ).annotate({
    description:
      "For attest_criterion: the owner's own account of what they ran and the result. Never invent it.",
  }),
  shipImmediately: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For accept_item: pass true to merge immediately even when releaseApproval is 'manual'.",
  }),
  abandonDeploy: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For delete_item on a deploy-recovery item that still holds a failed deploy: pass true only when the owner chose to abandon that deploy. Records it as abandoned in Merge History and releases the board hold. Nothing is redeployed.",
  }),
  stashTargetChanges: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For retry_item on a merge-blocked item: pass true to safely stash overlapping uncommitted local changes in the target checkout (via git stash push --include-untracked) before retrying the merge.",
  }),
  feedback: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_NOTE_MAX_LENGTH))),
  ).annotate({
    description: "For reject_release: concrete feedback explaining what the Builder should revise.",
  }),
  title: Schema.optional(Schema.NullOr(NonBlank(VIBE_ITEM_TITLE_MAX_LENGTH))).annotate({
    description: "Short item title for create_item (required) or update_item.",
  }),
  description: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_ITEM_DESCRIPTION_MAX_LENGTH))),
  ).annotate({
    description:
      'Self-contained task brief, context, acceptance criteria, and constraints for create_item or update_item. Scope acceptance criteria to what the item actually changes and its real dependencies: include a conditional project instruction ("when touching X, do Y") only when the item actually touches X, and never paste project-wide checklists or unrelated suite requirements into criteria.',
  }),
  itemType: Schema.optional(Schema.NullOr(VibeItemType)).annotate({
    description:
      "Optional item category tag for create_item or update_item: 'bug', 'feature', 'chore', 'refactor', 'docs', or 'perf'.",
  }),
  priority: Schema.optional(Schema.NullOr(VibeItemPriority)).annotate({
    description:
      "Optional priority tag for create_item or update_item: 'blocker', 'high', 'medium', or 'low'.",
  }),
  tags: Schema.optional(
    Schema.NullOr(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_TAGS_PER_ITEM))),
  ).annotate({
    description: `Optional list of curated tags for create_item or update_item. Must be chosen strictly from the board's curated allowedTags list (defaults to: ${VIBE_DEFAULT_TAGS.join(", ")}; call get_board to inspect custom board tags). On create_item, omitting or passing an empty tags list automatically derives appropriate tags from the board's allowed set (or leaves tags empty if the board has no usable tags). Do NOT invent free-form tags or repeat itemType/priority labels (such as 'perf'/'performance', 'bug', 'feature', 'high', 'blocker') as tags.`,
  }),
  allowedTags: Schema.optional(
    Schema.NullOr(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_ALLOWED_TAGS))),
  ).annotate({
    description: `For update_board: set a board-specific curated list of allowed tags enforced for agent tagging (1-${VIBE_MAX_ALLOWED_TAGS} tags; cannot duplicate itemType or priority labels). Pass null to reset to the default canonical tags (${VIBE_DEFAULT_TAGS.join(", ")}).`,
  }),
  hostResources: Schema.optional(
    Schema.NullOr(
      Schema.Array(VibeHostResourceConfig).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
    ),
  ).annotate({
    description: `For update_board: opt-in named heavy host resources for device-wide scheduling (each { name, mode?: 'percentage' | 'count', capacity }; percentage resources cap at 90% device-wide, count resources allow 1-32 slots; CPU/GPU/Memory default to percentage; up to ${VIBE_MAX_HOST_RESOURCES} resources). Pass [] to disable.`,
  }),
  leaseId: Schema.optional(Schema.NullOr(VibeResourceLeaseId)).annotate({
    description:
      "For revoke_resource_lease: active or waiting host resource lease id to revoke, from resourceLeases in get_board.",
  }),
  attachmentIds: Schema.optional(
    Schema.NullOr(Schema.Array(NonBlank(128)).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS))),
  ).annotate({
    description:
      "Optional persisted image attachment IDs (for example from a Vibe Auto intake prompt) to attach on create_item or add on update_item.",
  }),
  requiredResources: Schema.optional(
    Schema.NullOr(
      Schema.Array(VibeRequiredResourceInput).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
    ),
  ).annotate({
    description:
      "Optional device-wide resource estimates for heavy work on create_item or update_item (e.g. [{ resource: 'GPU', amount: 50, unit: 'percent' }, { resource: 'Unity Editor', amount: 1, unit: 'count' }]). Legacy resource-name strings are also accepted and converted with explicit fallback defaults. Omit for routine/lightweight work.",
  }),
  schedule: Schema.optional(Schema.NullOr(VibeItemSchedule)).annotate({
    description:
      "Optional one-time or recurring schedule for create_item or update_item (pass null on update_item to clear/unschedule). Supports { kind: 'once', runAt, timezone?, enabled? }, { kind: 'interval', everyMinutes, startAt?, timezone?, enabled? }, { kind: 'daily', hour, minute, timezone, enabled? }, { kind: 'weekly', weekdays: [0..6], hour, minute, timezone, enabled? }, or { kind: 'cron', expression: '<min> <hour> <dom> <mon> <dow>', timezone, enabled? }. Scheduled items run in place and never duplicate in the queue. Every kind also takes priority?: true gives each run priority resource allocation from when it is due until it finishes: it goes ahead of ordinary work for agent slots, device resources and merges, and if they are busy, Vibe pauses the lowest-priority, newest active item that is safe to pause and resumes it later. It changes who goes first, not the review or merge rules, and is separate from the item's own priority. Set it only when the owner asks. update_item replaces the whole schedule, so send priority: true again to keep it. Omit for ordinary queue items: auto-dequeue starts them. enabled: false holds the item as Schedule paused, so set it only when the owner asks for a pause.",
  }),
  fromTag: Schema.optional(Schema.NullOr(VibeTag)).annotate({
    description: "For rename_tag: existing custom tag name to rename.",
  }),
  toTag: Schema.optional(Schema.NullOr(VibeTag)).annotate({
    description:
      "For rename_tag: target tag name, which must be in the board's curated allowedTags list.",
  }),
  color: Schema.optional(Schema.NullOr(VibeTagColor)).annotate({
    description: "For rename_tag: optional badge color (or null to reset to default color).",
  }),
  status: Schema.optional(Schema.NullOr(VibeBoardStatus)).annotate({
    description: "For update_board: 'running' or 'paused'.",
  }),
  maxConcurrentAgents: Schema.optional(
    Schema.NullOr(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD),
      ),
    ),
  ).annotate({
    description: `For update_board: maximum concurrent agents for this project (1-${VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}).`,
  }),
  targetGrade: Schema.optional(Schema.NullOr(VibeGrade)).annotate({
    description:
      "For update_board: minimum grade every review discipline must meet to reach Done (e.g. 'A', 'A-', 'B+').",
  }),
  maxReviewRounds: Schema.optional(
    Schema.NullOr(
      Schema.Number.check(
        Schema.isInt(),
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(VIBE_MAX_REVIEW_ROUNDS_LIMIT),
      ),
    ),
  ).annotate({
    description: `For update_board: review rounds per item before pausing in Needs you (1-${VIBE_MAX_REVIEW_ROUNDS_LIMIT}). Applies to items created afterwards and to each Retry from the limit.`,
  }),
  releaseApproval: Schema.optional(Schema.NullOr(VibeReleaseApprovalMode)).annotate({
    description:
      "For update_board: 'auto' (default; auto-approve and run Merge immediately when worktree items pass) or 'manual' (passed worktree items stay in Done on their worktree until Merge lands them).",
  }),
  gitRepoPath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)).annotate({
    description:
      "For update_board: select an absolute, project-relative, or ~/ Git directory. Pass null to restore project detection.",
  }),
  deployWorkspacePath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)).annotate({
    description:
      "For update_board: select a deployment directory, which may be outside Git. Pass null to follow the Merge repository or project folder.",
  }),
  expectedGitRepoPath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)).annotate({
    description:
      "Previously saved gitRepoPath for update_board, including null for project detection.",
  }),
  cancelPending: Schema.optionalKey(Schema.Literal(true)).annotate({
    description:
      "For deploy_release with releaseId: cancel the automatic deploy while the merge is still running.",
  }),
  expectedRepositoryRoot: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)).annotate({
    description:
      "Repository from your latest preview for ship_release or a repository settings update.",
  }),
  expectedWorkspaceRoot: Schema.optionalKey(VibeGitRepoPath).annotate({
    description:
      "Deploy workspace from your latest preview for deploy_release without releaseId or a deploy settings update.",
  }),
  targetBranch: Schema.optional(Schema.NullOr(NonBlank(120))).annotate({
    description:
      "For update_board or ship_release: target git branch that Merge lands Done items into (e.g. 'dev' or 'main'). Pass null in update_board to use the repository's current branch.",
  }),
  autoReleaseReview: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true (default) to run the Merge Agent final audit before landing merges (zero-drift auto-approved fast-forwards that match the exact passed review commit on the same branch land directly without an extra Merge Agent pass), or false to always merge directly. Every landing that changes build files gets the next version label in its branch; docs-only landings record that they skipped one.",
  }),
  releaseVersion: Schema.optional(Schema.NullOr(NonBlank(64))).annotate({
    description:
      "For ship_release: optional explicit version badge label (e.g. 'v1.2.4'). Omit to let the Merge Agent infer the version from the repository workflow.",
  }),
  autoDequeue: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true (default) to start queued items automatically as agent slots open, or false to hold queued items until started manually via start_item.",
  }),
  autoDequeueResumesAt: Schema.optional(Schema.NullOr(IsoDateTime)).annotate({
    description:
      "For update_board: a future time, with its UTC offset (such as 2026-12-25T09:00:00-05:00), when a board on manual dequeue turns autoDequeue back on by itself. Saved with the board, so it survives restarts. Pass it together with autoDequeue false, or on a board that is already on manual. Null clears it; switching autoDequeue on clears it too. A paused board stays paused.",
  }),
  useBackupWorktrees: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true (default) to let this board's new worktrees go to the backup worktrees folder set in Settings, or false to keep them on the default drive and wait when it is full. Worktrees that already exist stay where they are. Null leaves it unchanged. Only set this when the owner asks for it.",
  }),
  reuseChats: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true (default, cache-friendly) to reuse 1 main Builder chat + up to 2 side chats (Reviewer & Advisor) per ticket and settle once on Done, or false to create fresh separate chats per round (busts prompt cache and increases usage).",
  }),
  fastMode: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "Fast (expedited) build and review: the Builder skips test runs and visual checks and delivers a direct one-shot change, and the Reviewer grades it statically on every normal discipline. For update_board: the board default, true or false (null leaves it unchanged). For create_item or update_item: true or false to override the board for that item, or null to inherit the board default. Only set this when the owner asks for it.",
  }),
  priorityResourceAllocation: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For create_item or update_item: true gives the ticket permanent priority resource allocation, false turns it off (null leaves it unchanged). Until it finishes, the ticket takes agent slots, device resources and merge steps ahead of every ordinary ticket, and Vibe may pause a lower ticket that is safe to pause to make room. Several such tickets go by ticket priority. Only a board's merge or deploy blocker goes before them. A schedule with priority: true grants the same by itself. Only set this when the owner asks for it; Vibe worker chats cannot.",
  }),
  skipReview: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For create_item or update_item: true bypasses the Reviewer stage on Builder hand-in and moves the ticket straight to Staged (ready-to-release on worktree boards, done on folder-mode boards) without auto-merging; false turns it off (null leaves it unchanged). Only set this when the owner asks for it; Vibe worker chats cannot.",
  }),
  fastRelease: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true to have the Merge Agent audit candidate merges statically without running tests, or false (default) for standard audits. Null leaves it unchanged. Only set this when the owner asks for it.",
  }),
  fastDeploy: Schema.optional(Schema.NullOr(Schema.Boolean)).annotate({
    description:
      "For update_board: true to have the Deploy Agent for the board's deploy directory skip optional test, smoke and verification steps, or false (default) for standard deploys. Null leaves it unchanged. Only set this when the owner asks for it.",
  }),
  builderModel: Schema.optional(Schema.NullOr(VibeBoardRoleModelInput)).annotate({
    description:
      "For update_board, create_item, or update_item: set Builder model ({ instanceId, model, effort? }), or pass null to reset (board: project default; item: inherit board default). Check action=provider_usage first to pick an account with headroom.",
  }),
  advisorModel: Schema.optional(Schema.NullOr(VibeBoardRoleModelInput)).annotate({
    description:
      "For update_board, create_item, or update_item: set Advisor model ({ instanceId, model, effort? }), or pass null to reset (board: turn Advisor off; item: inherit board default).",
  }),
  reviewerModel: Schema.optional(Schema.NullOr(VibeBoardRoleModelInput)).annotate({
    description:
      "For update_board, create_item, or update_item: set Reviewer model ({ instanceId, model, effort? }), or pass null to reset (board: match Builder model; item: inherit board default).",
  }),
  releaseModel: Schema.optional(Schema.NullOr(VibeBoardRoleModelInput)).annotate({
    description:
      "For update_board: set Merge Agent model ({ instanceId, model, effort? }), or pass null to match the Reviewer model.",
  }),
  deployQueuePolicy: Schema.optional(Schema.NullOr(VibeDeployQueuePolicy)).annotate({
    description:
      "For update_board: every (default) or newest (pin the target commit and hold older queued deploys on failure).",
  }),
  autoDeploySettleMinutes: Schema.optional(Schema.NullOr(VibeAutoDeploySettleMinutes)).annotate({
    description:
      "For update_board: wait 0 to 240 minutes after merging before auto-deploying with newest.",
  }),
  preInstallDrainMinutes: Schema.optional(Schema.NullOr(VibePreInstallDrainMinutes)).annotate({
    description:
      "For update_board: before starting a deploy, wait up to 0 to 120 minutes for running Vibe background tasks and detached worker processes on this host, and on the computers in deployAlsoInstallsOn, to finish. 0 (default) starts deploys at once.",
  }),
  deployAlsoInstallsOn: Schema.optional(
    Schema.NullOr(
      Schema.Array(VibeDeployComputerId).check(Schema.isMaxLength(VIBE_MAX_DEPLOY_COMPUTERS)),
    ),
  ).annotate({
    description:
      "For update_board: environment ids of the connected computers this deploy directory's deploy also installs on, so preInstallDrainMinutes covers their running Vibe work too. preview_release lists connectedComputers. Pass [] to clear.",
  }),
  deployMode: Schema.optional(Schema.NullOr(VibeDeployMode)).annotate({
    description:
      "For update_board: 'manual' (default; wait for explicit trigger) or 'auto' (launch Deploy Agent automatically once a merge lands cleanly).",
  }),
  deployWorkflowFiles: Schema.optional(
    Schema.NullOr(
      Schema.Array(VibeDeployWorkflowFile).check(
        Schema.isMaxLength(VIBE_MAX_DEPLOY_WORKFLOW_FILES),
      ),
    ),
  ).annotate({
    description:
      "For update_board: repo-relative workflow file paths the Deploy Agent reads and executes in order. Pass [] to clear.",
  }),
  deployPrompt: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_PROMPT_MAX_LENGTH))),
  ).annotate({
    description:
      "For update_board: optional custom instructions prompt for the Deploy Agent. Pass null or empty string to clear.",
  }),
  deployModel: Schema.optional(Schema.NullOr(VibeBoardRoleModelInput)).annotate({
    description:
      "For update_board: set Deploy Agent model ({ instanceId, model, effort? }), or pass null to fall back to the Merge/Reviewer model.",
  }),
  olderThanDays: Schema.optional(Schema.NullOr(NonNegativeInt)).annotate({
    description:
      "For clear_done: only delete Done items completed more than this many days ago. Omit to clear all Done items.",
  }),
});
export type VibeBoardToolInput = typeof VibeBoardToolInput.Type;

const VerificationConfigCheck = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["ok", "problem", "skipped"]),
  detail: Schema.String,
});

export const VibeVerificationConfigReport = Schema.Struct({
  file: Schema.Literals(["absent", "invalid", "ok", "error"]),
  reason: Schema.optionalKey(Schema.String),
  host: VerificationConfigCheck,
  projects: Schema.Array(
    Schema.Struct({
      repositoryRoot: Schema.String,
      checks: Schema.Array(VerificationConfigCheck),
    }),
  ),
  problems: NonNegativeInt,
  /** Checks the time limit cut off. Absent when every check ran. */
  notChecked: Schema.optionalKey(Schema.Array(Schema.String)),
});

/** The board's settings. Very long ones are cut and say so. */
export const VibeBoardSettings = VibeBoard.mapFields(Struct.omit(["tagStyles"]));
export type VibeBoardSettings = typeof VibeBoardSettings.Type;

/** One item in a `get_board` list. Its brief, reviews and notes are in `get_item_detail`. */
export const VibeBoardToolRow = Schema.Struct({
  ...Struct.pick(VibeItem.fields, [
    "itemId",
    "title",
    "status",
    "itemType",
    "priority",
    "tags",
    "position",
    "priorityResourceAllocation",
    "skipReview",
  ]),
  /** A priority schedule gives the open item priority resource allocation. */
  prioritySchedule: Schema.optionalKey(Schema.Boolean),
  /** What holds an open item, in one short line. Absent when nothing does. */
  waitingOn: Schema.optionalKey(Schema.String),
});
export type VibeBoardToolRow = typeof VibeBoardToolRow.Type;

/** A board as chats read it: short enough to show whole, unlike `VibeBoardSnapshot`. */
export const VibeBoardToolBoard = Schema.Struct({
  board: VibeBoardSettings,
  usesWorktrees: Schema.Boolean,
  baseBranch: Schema.NullOr(Schema.String),
  openCount: NonNegativeInt,
  finishedCount: NonNegativeInt,
  /** The priority item every other start on this board waits for. */
  heldBy: Schema.optionalKey(Schema.Struct({ itemId: VibeItemId, title: Schema.String })),
  failedDeployCount: Schema.optionalKey(NonNegativeInt),
  activeDeployCount: Schema.optionalKey(NonNegativeInt),
  keptWorktreeCount: Schema.optionalKey(NonNegativeInt),
  /** Set while space is short and finished tickets still have worktrees on that drive. */
  finishedWorktrees: Schema.optionalKey(VibeFinishedWorktrees),
  schedulerStall: Schema.optionalKey(VibeSchedulerStall),
  /** Leases held, then waited for, on this board's host resources, for `revoke_resource_lease`. */
  resourceLeases: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        leaseId: VibeResourceLeaseId,
        resource: VibeHostResourceName,
        state: VibeResourceLeaseState,
        itemId: Schema.NullOr(VibeItemId),
      }),
    ),
  ),
  /** Every lease, including those past the end of `resourceLeases`. */
  resourceLeaseCount: Schema.optionalKey(NonNegativeInt),
  /** `get_board` only. */
  items: Schema.optionalKey(Schema.Array(VibeBoardToolRow)),
  /** Pass as `offset` for the next page. Absent on the last one. */
  nextOffset: Schema.optionalKey(NonNegativeInt),
});
export type VibeBoardToolBoard = typeof VibeBoardToolBoard.Type;

export const VibeBoardToolResult = Schema.Struct({
  action: VibeBoardToolAction,
  durableJobs: Schema.optionalKey(DurableJobSnapshot),
  detail: Schema.String,
  board: Schema.optional(VibeBoardToolBoard),
  overview: Schema.optional(VibeOverview),
  item: Schema.optional(VibeItem),
  itemDetail: Schema.optional(VibeItemDetailResult),
  deletedCount: Schema.optional(NonNegativeInt),
  storageCleanup: Schema.optional(VibeStorageCleanupResult),
  providers: Schema.optional(Schema.Array(ProviderUsageSummary)),
  releasePreview: Schema.optional(VibeReleasePreviewResult),
  releaseShip: Schema.optional(VibeReleaseShipResult),
  releaseHistory: Schema.optionalKey(VibeReleaseHistoryPage),
  verificationConfig: Schema.optionalKey(VibeVerificationConfigReport),
  release: Schema.optional(VibeReleaseHistoryEntry),
});
export type VibeBoardToolResult = typeof VibeBoardToolResult.Type;
