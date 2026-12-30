import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TurnId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ModelSelection } from "./orchestration/model.ts";
import { ChatImageAttachment, UploadChatImageAttachment } from "./orchestration/shared.ts";
import { RelayedEnvironment } from "./relayedEnvironments.ts";

// ---------------------------------------------------------------------------
// Vibe: a project's agentic kanban board.
//
// The server owns the loop. Every item is worked in its own Solla chat and
// reaches Done only when a fresh, independent reviewer chat grades it at or
// above the board's target grade.
// ---------------------------------------------------------------------------

/** Grades from best to worst. The order is the contract: index 0 is the best. */
export const VIBE_GRADES = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D", "F"] as const;
export const VibeGrade = Schema.Literals(VIBE_GRADES);
export type VibeGrade = typeof VibeGrade.Type;

export const VIBE_DEFAULT_TARGET_GRADE: VibeGrade = "A";
/** Agents one board may run at once. */
export const VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD = 32;
/** Agents every board on one server may run at once, leaving the person's own chats room. */
export const VIBE_MAX_CONCURRENT_AGENTS_GLOBAL = 64;
export const VIBE_DEFAULT_MAX_REVIEW_ROUNDS = 10;
export const VIBE_MAX_REVIEW_ROUNDS_LIMIT = 20;
export const VIBE_ITEM_TITLE_MAX_LENGTH = 200;
export const VIBE_ITEM_DESCRIPTION_MAX_LENGTH = 20_000;
export const VIBE_NOTE_MAX_LENGTH = 2_000;
export const VIBE_STEER_MESSAGE_MAX_LENGTH = 8_000;
export const VIBE_FINDINGS_MAX_LENGTH = 6_000;
export const VIBE_MAX_TAGS_PER_ITEM = 12;
export const VIBE_TAG_MAX_LENGTH = 32;
export const VIBE_MAX_ALLOWED_TAGS = 24;
export const VIBE_HOST_RESOURCE_NAME_MAX_LENGTH = 64;
export const VIBE_MAX_HOST_RESOURCES = 16;
export const VIBE_MAX_HOST_RESOURCE_CAPACITY = 32;
export const VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP = 90;
export const VIBE_HOST_RESOURCE_MODES = ["percentage", "count"] as const;
export const VibeHostResourceMode = Schema.Literals(VIBE_HOST_RESOURCE_MODES);
export type VibeHostResourceMode = typeof VibeHostResourceMode.Type;
export const VIBE_RESOURCE_UNITS = ["percent", "count"] as const;
export const VibeResourceUnit = Schema.Literals(VIBE_RESOURCE_UNITS);
export type VibeResourceUnit = typeof VibeResourceUnit.Type;
export const VIBE_MERGE_WAIT_REASON_MAX_LENGTH = 500;
/** How many acceptance criteria one wait can name. */
export const VIBE_WAIT_MAX_CRITERIA = 50;
/** Most tickets one merge hold can wait for. */
export const VIBE_MERGE_AFTER_MAX_TARGETS = 20;
/** Most tickets that can merge together. */
export const VIBE_MERGE_GROUP_MAX_ITEMS = 8;
export const VIBE_SCHEDULE_TIMEZONE_MAX_LENGTH = 100;
export const VIBE_SCHEDULE_CRON_MAX_LENGTH = 128;
/** Maximum recurring schedule interval in minutes (1 year = 365 days). */
export const VIBE_SCHEDULE_MAX_INTERVAL_MINUTES = 525_600;
export const VIBE_MAX_ITEM_ATTACHMENTS = 10;
export const VIBE_MAX_DEPLOY_WORKFLOW_FILES = 16;
export const VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH = 512;
export const VIBE_DEPLOY_PROMPT_MAX_LENGTH = 16_000;
export const VIBE_DEPLOY_SUMMARY_MAX_LENGTH = 4_000;

export const VIBE_ITEM_TYPES = ["bug", "feature", "chore", "refactor", "docs", "perf"] as const;
export const VibeItemType = Schema.Literals(VIBE_ITEM_TYPES);
export type VibeItemType = typeof VibeItemType.Type;

export const VIBE_ITEM_PRIORITIES = ["blocker", "high", "medium", "low"] as const;
export const VibeItemPriority = Schema.Literals(VIBE_ITEM_PRIORITIES);
export type VibeItemPriority = typeof VibeItemPriority.Type;

export const VibeTag = TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_TAG_MAX_LENGTH));
export type VibeTag = typeof VibeTag.Type;

/** Default canonical area tags enforced for agent tagging (orthogonal to itemType and priority). */
export const VIBE_DEFAULT_TAGS = [
  "ui",
  "ux",
  "mobile",
  "backend",
  "api",
  "auth",
  "data",
  "infra",
  "testing",
  "security",
] as const;
export const VibeDefaultTag = Schema.Literals(VIBE_DEFAULT_TAGS);
export type VibeDefaultTag = typeof VibeDefaultTag.Type;

export const VIBE_TAG_COLORS = [
  "rose",
  "orange",
  "amber",
  "emerald",
  "teal",
  "sky",
  "blue",
  "indigo",
  "violet",
  "fuchsia",
  "slate",
] as const;
export const VibeTagColor = Schema.Literals(VIBE_TAG_COLORS);
export type VibeTagColor = typeof VibeTagColor.Type;

export const VibeTagStyle = Schema.Struct({
  label: Schema.optionalKey(VibeTag),
  color: Schema.optionalKey(VibeTagColor),
});
export type VibeTagStyle = typeof VibeTagStyle.Type;

export const VibeTagStylesMap = Schema.Record(Schema.String, VibeTagStyle);
export type VibeTagStylesMap = typeof VibeTagStylesMap.Type;
export const VIBE_MAX_REVIEW_CHECKS = 256;
export const VIBE_REVIEW_SUMMARY_MAX_LENGTH = 4_000;
export const VIBE_MAX_REVIEW_DISCIPLINES = 8;
/** Items one board holds, done ones included; keeps the board snapshot bounded. */
export const VIBE_MAX_ITEMS_PER_BOARD = 500;
/** Progress notes kept per item; older ones are pruned. */
export const VIBE_MAX_NOTES_PER_ITEM = 200;
/** Progress notes per item sent in a board snapshot. */
export const VIBE_SNAPSHOT_NOTES_PER_ITEM = 30;

export const VibeItemId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeItemId"),
);
export type VibeItemId = typeof VibeItemId.Type;

export const VibeAutoIntakeRunId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeAutoIntakeRunId"),
);
export type VibeAutoIntakeRunId = typeof VibeAutoIntakeRunId.Type;

export const VIBE_AUTO_INTAKE_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "cancelled",
  "failed",
  "dismissed",
] as const;
export const VibeAutoIntakeStatus = Schema.Literals(VIBE_AUTO_INTAKE_STATUSES);
export type VibeAutoIntakeStatus = typeof VibeAutoIntakeStatus.Type;

export const VIBE_AUTO_INTAKE_FAILURE_KINDS = [
  "start_failed",
  "turn_failed",
  "no_routing_result",
  "interrupted",
] as const;
export const VibeAutoIntakeFailureKind = Schema.Literals(VIBE_AUTO_INTAKE_FAILURE_KINDS);
export type VibeAutoIntakeFailureKind = typeof VibeAutoIntakeFailureKind.Type;

export const VIBE_AUTO_INTAKE_ROUTED_OUTCOMES = [
  "created_item",
  "updated_item",
  "notified_thread",
] as const;
export const VibeAutoIntakeRoutedOutcome = Schema.Literals(VIBE_AUTO_INTAKE_ROUTED_OUTCOMES);
export type VibeAutoIntakeRoutedOutcome = typeof VibeAutoIntakeRoutedOutcome.Type;

export const VibeHostResourceName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(VIBE_HOST_RESOURCE_NAME_MAX_LENGTH),
);
export type VibeHostResourceName = typeof VibeHostResourceName.Type;

export const VIBE_HOST_RESOURCE_KINDS = ["preset", "custom"] as const;
export const VibeHostResourceKind = Schema.Literals(VIBE_HOST_RESOURCE_KINDS);
export type VibeHostResourceKind = typeof VibeHostResourceKind.Type;

export const VIBE_HOST_RESOURCE_PRESET_IDS = ["cpu", "gpu", "memory"] as const;
export const VibeHostResourcePresetId = Schema.Literals(VIBE_HOST_RESOURCE_PRESET_IDS);
export type VibeHostResourcePresetId = typeof VibeHostResourcePresetId.Type;

/** Peak resource reservation estimate attached to a Vibe ticket. */
export const VibeResourceEstimate = Schema.Struct({
  resource: VibeHostResourceName,
  amount: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  unit: VibeResourceUnit,
  /** True when decoded or upgraded from a legacy unitless resource-name reservation. */
  legacyFallback: Schema.optionalKey(Schema.Boolean),
}).check(
  Schema.makeFilter((value) => {
    if (value.unit === "percent") {
      return (
        value.amount <= VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP ||
        `Percentage estimate cannot exceed ${VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP}%.`
      );
    }
    return (
      value.amount <= VIBE_MAX_HOST_RESOURCE_CAPACITY ||
      `Count estimate cannot exceed ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`
    );
  }),
);
export type VibeResourceEstimate = typeof VibeResourceEstimate.Type;

/** Wire/input shape accepting structured resource estimates or legacy resource names. */
export const VibeRequiredResourceInput = Schema.Union([VibeResourceEstimate, VibeHostResourceName]);
export type VibeRequiredResourceInput = typeof VibeRequiredResourceInput.Type;

const VibeLegacyResourceEstimate = VibeHostResourceName.pipe(
  Schema.decodeTo(
    VibeResourceEstimate,
    SchemaTransformation.transform({
      decode: (resource): VibeResourceEstimate => ({
        resource,
        amount: NonNegativeInt.make(1),
        unit: "count",
        legacyFallback: true,
      }),
      encode: (estimate) => estimate.resource,
    }),
  ),
);

/** Backward-compatible codec decoding both structured estimates and legacy string names. */
export const VibePersistedResourceEstimate = Schema.Union([
  VibeResourceEstimate,
  VibeLegacyResourceEstimate,
]);

export const VibeDeviceHardwareSummary = Schema.Struct({
  cpuModel: Schema.NullOr(Schema.String),
  cpuCores: Schema.NullOr(NonNegativeInt),
  memoryGiB: Schema.NullOr(Schema.Number),
  gpuSummary: Schema.NullOr(Schema.String),
  platform: Schema.String,
  arch: Schema.String,
  unavailableReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type VibeDeviceHardwareSummary = typeof VibeDeviceHardwareSummary.Type;

export const VibeAutoIntakeRun = Schema.Struct({
  intakeId: VibeAutoIntakeRunId,
  projectId: ProjectId,
  prompt: Schema.String,
  attachments: Schema.Array(ChatImageAttachment).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  keepWorktree: Schema.NullOr(Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  modelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  threadId: Schema.NullOr(ThreadId),
  /** Whether the linked intake chat still exists on the server (false when deleted or never created). */
  threadExists: Schema.optionalKey(Schema.Boolean),
  status: VibeAutoIntakeStatus,
  failureKind: Schema.NullOr(VibeAutoIntakeFailureKind),
  failureMessage: Schema.NullOr(Schema.String),
  routedOutcome: Schema.NullOr(VibeAutoIntakeRoutedOutcome),
  routedItemId: Schema.NullOr(VibeItemId),
  routedThreadId: Schema.NullOr(ThreadId),
  requiredResources: Schema.optionalKey(Schema.Array(VibePersistedResourceEstimate)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VibeAutoIntakeRun = typeof VibeAutoIntakeRun.Type;

export const VibeReviewId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeReviewId"),
);
export type VibeReviewId = typeof VibeReviewId.Type;

export const VibeNoteId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeNoteId"),
);
export type VibeNoteId = typeof VibeNoteId.Type;

export const VibeReleaseId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeReleaseId"),
);
export type VibeReleaseId = typeof VibeReleaseId.Type;
export const VibeMergeGroupId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeMergeGroupId"),
);
export type VibeMergeGroupId = typeof VibeMergeGroupId.Type;

export const VibeResourceLeaseId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VibeResourceLeaseId"),
);
export type VibeResourceLeaseId = typeof VibeResourceLeaseId.Type;

/** Owner-configured named heavy device resource for cross-project budget or slot leasing. */
export const VibeHostResourceConfig = Schema.Struct({
  name: VibeHostResourceName,
  mode: Schema.optionalKey(VibeHostResourceMode),
  capacity: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(
      Math.max(VIBE_MAX_HOST_RESOURCE_CAPACITY, VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP),
    ),
  ),
  kind: Schema.optionalKey(VibeHostResourceKind),
  presetId: Schema.optionalKey(Schema.NullOr(VibeHostResourcePresetId)),
}).check(
  Schema.makeFilter((value) => {
    if (value.mode === "percentage") {
      return (
        value.capacity <= VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP ||
        `Percentage resource capacity cannot exceed ${VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP}%.`
      );
    }
    if (value.mode === "count") {
      return (
        value.capacity <= VIBE_MAX_HOST_RESOURCE_CAPACITY ||
        `Count resource capacity cannot exceed ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`
      );
    }
    return true;
  }),
);
export type VibeHostResourceConfig = typeof VibeHostResourceConfig.Type;

export const VibeResourceLeaseState = Schema.Literals(["held", "granted", "waiting"]);
export type VibeResourceLeaseState = typeof VibeResourceLeaseState.Type;

/**
 * What a ticket that holds its board still has to finish: a merge, or the repair of a failed
 * deploy. While it can run it goes ahead of every other ticket.
 */
export const VibeBoardBlockerKind = Schema.Literals(["merge", "deploy"]);
export type VibeBoardBlockerKind = typeof VibeBoardBlockerKind.Type;

export const VibeItemResourceWait = Schema.Struct({
  resource: VibeHostResourceName,
  /** 1-based queue position while waiting; 0 once granted and awaiting the next free slot. */
  position: NonNegativeInt,
  state: Schema.Literals(["waiting", "granted"]),
  amount: Schema.optionalKey(NonNegativeInt),
  unit: Schema.optionalKey(VibeResourceUnit),
  priority: Schema.optionalKey(Schema.NullOr(VibeItemPriority)),
  /** The ticket has priority resource allocation. Omitted when it does not. */
  priorityAllocated: Schema.optionalKey(Schema.Boolean),
  /** The ticket holds its board, so it goes first. Omitted when it does not. */
  blocker: Schema.optionalKey(VibeBoardBlockerKind),
  /** Which stage owns the resource wait so the UI keeps Reviewer waits in review. */
  role: Schema.optionalKey(Schema.Literals(["builder", "reviewer"])),
  requestedAt: IsoDateTime,
  grantedAt: Schema.NullOr(IsoDateTime),
});
export type VibeItemResourceWait = typeof VibeItemResourceWait.Type;

export const VibeItemMergeWaitState = Schema.Literals(["waiting", "ready"]);
export type VibeItemMergeWaitState = typeof VibeItemMergeWaitState.Type;

export const VibeItemMergeWaitResolution = Schema.Literals([
  "merged",
  "done",
  "deleted",
  "cancelled",
  "cleared",
]);
export type VibeItemMergeWaitResolution = typeof VibeItemMergeWaitResolution.Type;

export const VibeItemMergeWait = Schema.Struct({
  /** Sibling item on the same board whose merge this item is waiting on. */
  targetItemId: VibeItemId,
  /** Current title of the target item (or snapshot title if the target was removed). */
  targetItemTitle: Schema.String.check(Schema.isMaxLength(VIBE_ITEM_TITLE_MAX_LENGTH)),
  /** Optional short explanation of why this item needs the target item merged first. */
  reason: Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH))),
  /** `waiting` until target merges/cancels/deletes or owner clears; `ready` while awaiting next free slot. */
  state: VibeItemMergeWaitState,
  /** How the wait became `ready`, or `null` while still waiting. */
  resolution: Schema.optionalKey(Schema.NullOr(VibeItemMergeWaitResolution)),
  /** Target item's landed commit SHA when unblocked by a merge. */
  mergedCommit: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  /** Target branch the dependency merged into, when known. */
  mergedBranch: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  requestedAt: IsoDateTime,
  readyAt: Schema.NullOr(IsoDateTime),
});
export type VibeItemMergeWait = typeof VibeItemMergeWait.Type;

/**
 * Lets an older client read a `kind` that a newer host added, so one unknown
 * value never costs it the whole board. Readers handle it in their default case.
 */
const orFutureKind = <Known extends Schema.Top>(known: Known, kinds: ReadonlyArray<string>) =>
  Schema.Union([
    known,
    Schema.Struct({
      kind: TrimmedNonEmptyString.check(Schema.makeFilter((kind) => !kinds.includes(kind))),
    }),
  ]) as unknown as Known;

const VibeKnownActor = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("owner") }),
  Schema.Struct({
    kind: Schema.Literal("chat"),
    threadId: ThreadId,
    /** The chat's title when it acted; `null` when it had none. */
    title: Schema.NullOr(Schema.String),
  }),
]);

/** Who did something to a ticket: the owner in the app, or a chat through `vibe_board`. */
export const VibeActor = orFutureKind(VibeKnownActor, ["owner", "chat"]);
export type VibeActor = typeof VibeActor.Type;

/** Who set a wait: the ticket's own Builder, the owner, or a chat that manages the board. */
export const VibeWaitActor = orFutureKind(
  Schema.Union([Schema.Struct({ kind: Schema.Literal("builder") }), ...VibeKnownActor.members]),
  ["builder", "owner", "chat"],
);
export type VibeWaitActor = typeof VibeWaitActor.Type;

/** What ends a wait: a message from a chat, a time, or another ticket on the board landing. */
export const VibeItemWaitTarget = orFutureKind(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("chat"),
      threadId: ThreadId,
      title: Schema.String,
      /** Present only for a chat on a connected computer. */
      environmentId: Schema.optionalKey(EnvironmentId),
      computer: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ kind: Schema.Literal("time"), at: IsoDateTime }),
    Schema.Struct({ kind: Schema.Literal("item"), itemId: VibeItemId, title: Schema.String }),
  ]),
  ["chat", "time", "item"],
);
export type VibeItemWaitTarget = typeof VibeItemWaitTarget.Type;

/** A check that cannot be done before the wait ends. */
export const VibeItemWaitCriterion = Schema.Struct({ id: Schema.String, text: Schema.String });
export type VibeItemWaitCriterion = typeof VibeItemWaitCriterion.Type;

/**
 * A ticket that waits for something no person has to do. It holds no agent slot and goes on by
 * itself. A queued ticket keeps its place and is passed over until the wait ends.
 */
export const VibeItemWait = Schema.Struct({
  target: VibeItemWaitTarget,
  /** What is missing, in one plain sentence. */
  sentence: Schema.NullOr(Schema.String),
  /** Absent for a wait saved before this was recorded. */
  setBy: Schema.optionalKey(VibeWaitActor),
  setAt: IsoDateTime,
  /** When the ticket goes to Needs you if nothing ended the wait before. */
  latestAt: Schema.optionalKey(IsoDateTime),
  criteria: Schema.Array(VibeItemWaitCriterion),
  /** `ready` once the wait ended and the ticket is next in line for a free slot. */
  state: VibeItemMergeWaitState,
});
export type VibeItemWait = typeof VibeItemWait.Type;

/**
 * A ticket a merge hold waits for. `landed` is final, even if its row is removed. `gone` means it
 * was deleted or given up; one that is retried before the held merge needs it is `waiting` again.
 */
export const VibeMergeAfterTarget = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.String,
  state: Schema.Literals(["waiting", "landed", "gone"]),
});
export type VibeMergeAfterTarget = typeof VibeMergeAfterTarget.Type;

const VibeKnownMergeAfterCondition = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("items"),
    targets: Schema.Array(VibeMergeAfterTarget),
  }),
  Schema.Struct({
    kind: Schema.Literal("time"),
    /** UTC ISO timestamp the merge must not happen before. */
    at: IsoDateTime,
  }),
  Schema.Struct({ kind: Schema.Literal("release") }),
  /**
   * The ticket's work is contained in another ticket. Nothing starts or merges it. Once the other
   * ticket lands, Git decides: with every commit on the target branch it closes by itself,
   * otherwise it needs the owner. It never gets `metAt`, which would merge it.
   */
  Schema.Struct({
    kind: Schema.Literal("contained"),
    target: VibeMergeAfterTarget,
    /** What the other ticket landed, kept so its row can be cleared before the check. */
    landed: Schema.optionalKey(
      Schema.Struct({ commit: TrimmedNonEmptyString, branch: TrimmedNonEmptyString }),
    ),
    /** Git could not answer. The check runs again, less often after every attempt. */
    checkFailed: Schema.optionalKey(Schema.Struct({ at: IsoDateTime, attempts: PositiveInt })),
  }),
]);
/**
 * What ends a merge hold: other tickets landing, a time, someone releasing it, or, for a ticket
 * contained in another one, that ticket landing with its work.
 */
export const VibeMergeAfterCondition = orFutureKind(VibeKnownMergeAfterCondition, [
  "items",
  "time",
  "release",
  "contained",
]);
export type VibeMergeAfterCondition = typeof VibeMergeAfterCondition.Type;

/**
 * A merge the owner, or a chat that manages the board, holds on purpose. The
 * build and its review carry on; only the merge waits, in Staged, without an
 * agent slot. The merge follows by itself once the condition is met, given the
 * release approval any staged ticket needs.
 */
export const VibeMergeAfter = Schema.Struct({
  condition: VibeMergeAfterCondition,
  reason: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH)),
  ),
  /** Counts as the release approval once the hold ends. */
  mergeWhenMet: Schema.Boolean,
  /** Absent only when the saved hold could not be read back in full. */
  setBy: Schema.optionalKey(VibeActor),
  setAt: IsoDateTime,
  /** When the condition was met, while the merge still waits for its review or for the board. */
  metAt: Schema.optionalKey(IsoDateTime),
  /**
   * When the ticket moved to Needs you over this hold: a ticket it waits for is gone, or landed
   * without all the work it was said to contain, or, with `metAt` set, the hold ended but the
   * merge could not start.
   */
  brokenAt: Schema.optionalKey(IsoDateTime),
  /**
   * Solla put this hold on a ticket whose merge group lost the ticket named in `condition`, so
   * it does not merge without that ticket until someone decides.
   */
  mergedTogether: Schema.optionalKey(Schema.Boolean),
});
export type VibeMergeAfter = typeof VibeMergeAfter.Type;

export const VibeMergeGroupMember = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.String,
  /** It passed its review and has no merge hold of its own, so it is ready to land. */
  ready: Schema.Boolean,
});
export type VibeMergeGroupMember = typeof VibeMergeGroupMember.Type;

/**
 * Tickets that merge together: once every one of them has passed, they are checked as one
 * combined state and land in one step, or none of them lands.
 */
export const VibeMergeGroup = Schema.Struct({
  groupId: VibeMergeGroupId,
  /** Every ticket in the group, this one included, oldest first. */
  members: Schema.Array(VibeMergeGroupMember),
  reason: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH)),
  ),
  setBy: Schema.optionalKey(VibeActor),
  setAt: IsoDateTime,
  /** The combined check, or the landing after it, is under way. */
  merging: Schema.optionalKey(Schema.Boolean),
});
export type VibeMergeGroup = typeof VibeMergeGroup.Type;

/** A held ticket left out of a release. */
export const VibeMergeHeldItem = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.String,
  mergeAfter: VibeMergeAfter,
  /** Set when it merges together with others, so it cannot be merged without them. */
  mergeGroup: Schema.optionalKey(VibeMergeGroup),
});
export type VibeMergeHeldItem = typeof VibeMergeHeldItem.Type;

/** A staged ticket left out of a release because its group is not ready. */
export const VibeMergeGroupedItem = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.String,
  mergeGroup: VibeMergeGroup,
});
export type VibeMergeGroupedItem = typeof VibeMergeGroupedItem.Type;

export const VibeScheduleTimezone = TrimmedNonEmptyString.check(
  Schema.isMaxLength(VIBE_SCHEDULE_TIMEZONE_MAX_LENGTH),
);
export type VibeScheduleTimezone = typeof VibeScheduleTimezone.Type;

export const VibeScheduleWeekday = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }));
export type VibeScheduleWeekday = typeof VibeScheduleWeekday.Type;

export const VibeScheduleHour = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 }));
export type VibeScheduleHour = typeof VibeScheduleHour.Type;

export const VibeScheduleMinute = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 59 }));
export type VibeScheduleMinute = typeof VibeScheduleMinute.Type;

/**
 * When true, a due run starts ahead of the rest of the queue. On a full board it may
 * pause the lowest-priority, newest active ticket. Absent means false. This is about
 * the scheduled run; the ticket's own `priority` label is separate.
 */
const VibeSchedulePriority = Schema.optionalKey(Schema.Boolean);

/**
 * One-time or recurring schedule controlling when a Vibe ticket becomes eligible
 * to run. A scheduled ticket stays a single item in place so overlapping triggers
 * and catch-up after downtime/pause never duplicate items in the queue.
 */
export const VibeItemSchedule = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("once"),
    /** Target start timestamp (normalized to canonical UTC ISO on save). */
    runAt: IsoDateTime,
    timezone: Schema.optionalKey(VibeScheduleTimezone),
    /** When false, holds the scheduled start without losing the configured time. */
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: VibeSchedulePriority,
  }),
  Schema.Struct({
    kind: Schema.Literal("interval"),
    /** Repeat cadence in whole minutes (1..525600). */
    everyMinutes: Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: VIBE_SCHEDULE_MAX_INTERVAL_MINUTES }),
    ),
    /** Optional anchor/first start timestamp (UTC ISO); defaults to `now + everyMinutes`. */
    startAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
    timezone: Schema.optionalKey(VibeScheduleTimezone),
    /** When false, disables recurrence and holds fresh queued runs until resumed or cleared. */
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: VibeSchedulePriority,
  }),
  Schema.Struct({
    kind: Schema.Literal("daily"),
    hour: VibeScheduleHour,
    minute: VibeScheduleMinute,
    timezone: VibeScheduleTimezone,
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: VibeSchedulePriority,
  }),
  Schema.Struct({
    kind: Schema.Literal("weekly"),
    /** Days of week (0 = Sunday .. 6 = Saturday), non-empty. */
    weekdays: Schema.Array(VibeScheduleWeekday).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
    hour: VibeScheduleHour,
    minute: VibeScheduleMinute,
    timezone: VibeScheduleTimezone,
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: VibeSchedulePriority,
  }),
  Schema.Struct({
    kind: Schema.Literal("cron"),
    /** Standard 5-field cron expression: `minute hour dayOfMonth month dayOfWeek`. */
    expression: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_SCHEDULE_CRON_MAX_LENGTH)),
    timezone: VibeScheduleTimezone,
    enabled: Schema.optionalKey(Schema.Boolean),
    priority: VibeSchedulePriority,
  }),
]);
export type VibeItemSchedule = typeof VibeItemSchedule.Type;

export const VibeResourceLeaseOrigin = Schema.Literals(["reserved", "on-demand"]);
export type VibeResourceLeaseOrigin = typeof VibeResourceLeaseOrigin.Type;

export const VibeResourceLeaseEntry = Schema.Struct({
  leaseId: VibeResourceLeaseId,
  resource: VibeHostResourceName,
  state: VibeResourceLeaseState,
  /** Whether this lease came from the item's saved `requiredResources` or an on-demand runtime request. */
  origin: Schema.optionalKey(VibeResourceLeaseOrigin),
  amount: Schema.optionalKey(NonNegativeInt),
  unit: Schema.optionalKey(VibeResourceUnit),
  priority: Schema.optionalKey(Schema.NullOr(VibeItemPriority)),
  /** The ticket has priority resource allocation. Omitted when it does not. */
  priorityAllocated: Schema.optionalKey(Schema.Boolean),
  /** The ticket holds its board, so it goes first. Omitted when it does not. */
  blocker: Schema.optionalKey(VibeBoardBlockerKind),
  projectId: ProjectId,
  projectName: Schema.optionalKey(Schema.String),
  releaseId: Schema.optionalKey(VibeReleaseId),
  itemId: Schema.NullOr(VibeItemId),
  itemTitle: Schema.String.check(Schema.isMaxLength(VIBE_ITEM_TITLE_MAX_LENGTH)),
  threadId: Schema.NullOr(ThreadId),
  /** 1-based priority queue position for waiters; `null` for active holders/granted reservations. */
  position: Schema.NullOr(NonNegativeInt),
  requestedAt: IsoDateTime,
  grantedAt: Schema.NullOr(IsoDateTime),
});
export type VibeResourceLeaseEntry = typeof VibeResourceLeaseEntry.Type;

/** Host-wide holder and queue view for one configured host resource. */
export const VibeHostResourceState = Schema.Struct({
  name: VibeHostResourceName,
  mode: Schema.optionalKey(VibeHostResourceMode),
  capacity: NonNegativeInt,
  budgetCap: Schema.optionalKey(NonNegativeInt),
  used: Schema.optionalKey(NonNegativeInt),
  excess: Schema.optionalKey(NonNegativeInt),
  overBudget: Schema.optionalKey(Schema.Boolean),
  kind: Schema.optionalKey(VibeHostResourceKind),
  presetId: Schema.optionalKey(Schema.NullOr(VibeHostResourcePresetId)),
  holders: Schema.Array(VibeResourceLeaseEntry),
  queue: Schema.Array(VibeResourceLeaseEntry),
});
export type VibeHostResourceState = typeof VibeHostResourceState.Type;

export const VibeBoardStatus = Schema.Literals(["running", "paused"]);
export type VibeBoardStatus = typeof VibeBoardStatus.Type;

/** Whether passed worktree items auto-merge on pass (default) or wait in Done/Release for manual approval. */
export const VibeReleaseApprovalMode = Schema.Literals(["manual", "auto"]);
export type VibeReleaseApprovalMode = typeof VibeReleaseApprovalMode.Type;
export const VIBE_DEFAULT_RELEASE_APPROVAL: VibeReleaseApprovalMode = "auto";

/** Whether a shipped release deploys only on manual trigger or automatically after landing. */
export const VibeDeployMode = Schema.Literals(["manual", "auto"]);
export type VibeDeployMode = typeof VibeDeployMode.Type;

export const VibeDeployQueuePolicy = Schema.Literals(["every", "newest"]);
export type VibeDeployQueuePolicy = typeof VibeDeployQueuePolicy.Type;
export const VibeAutoDeploySettleMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 240 }),
);
/**
 * Minutes a deploy waits for running Vibe work on this host before it starts
 * the Deploy Agent. `0` (the default) starts deploys at once.
 */
export const VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES = 120;
export const VibePreInstallDrainMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: VIBE_MAX_PRE_INSTALL_DRAIN_MINUTES }),
);
/** Most entries a restart-impact list or drain record carries. */
export const VIBE_MAX_RESTART_IMPACT_ENTRIES = 64;
/** Most connected computers one deploy directory can also install on. */
export const VIBE_MAX_DEPLOY_COMPUTERS = 8;
export const VIBE_DEPLOY_COMPUTER_LABEL_MAX_LENGTH = 80;
/** A connected computer's id, bounded because it is saved with every deploy. */
export const VibeDeployComputerId = EnvironmentId.check(Schema.isMaxLength(128));

/**
 * A connected computer a deploy directory's deploy also installs on. The label
 * is the one it had when it was chosen, so it can be named while disconnected.
 */
export const VibeDeployComputer = Schema.Struct({
  environmentId: VibeDeployComputerId,
  label: Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_COMPUTER_LABEL_MAX_LENGTH)),
});
export type VibeDeployComputer = typeof VibeDeployComputer.Type;
export const VibeDeployComputers = Schema.Array(VibeDeployComputer).check(
  Schema.isMaxLength(VIBE_MAX_DEPLOY_COMPUTERS),
);

/**
 * Running Vibe work tracked for pre-install drain: a background task the
 * provider reported, or a process left running in a worker's job after its
 * parent exited. `leftover` marks a detached process whose chat is no longer
 * the item's current Builder, Advisor or running Reviewer (a finished review
 * round, a replaced chat): it is listed for display as possibly orphaned and
 * never holds a pre-install wait. The key is absent otherwise, never `false`.
 */
export const VibeRestartImpactEntry = Schema.Struct({
  threadId: ThreadId,
  role: Schema.Literals(["Builder", "Advisor", "Reviewer"]),
  projectId: ProjectId,
  itemId: VibeItemId,
  itemTitle: Schema.String.check(Schema.isMaxLength(160)),
  kind: Schema.Literals(["background-task", "process"]),
  label: Schema.String.check(Schema.isMaxLength(120)),
  pid: Schema.optionalKey(Schema.Int),
  startedAt: Schema.NullOr(IsoDateTime),
  leftover: Schema.optionalKey(Schema.Literal(true)),
  /** The connected computer the work runs on. Absent for the computer that runs the deploy. */
  environmentId: Schema.optionalKey(VibeDeployComputerId),
});
export type VibeRestartImpactEntry = typeof VibeRestartImpactEntry.Type;

/**
 * The pre-install drain of one deploy. `waiting` is live (the deploy is held);
 * the rest record how it started: `off` (setting off, started at once),
 * `cleared` (nothing left running), `bound` (the wait ran out) or
 * `unavailable` (running work could not be read, so it started at once).
 * `entries` is what was still running while waiting or when the deploy started.
 * Leftover entries are listed there too but never hold the wait, so a
 * `cleared` drain can still list possibly orphaned processes.
 *
 * `computers` names the connected computers the deploy also installs on, and
 * is absent when none were chosen or the wait was off. `unavailable` marks one
 * whose work could not be read: entries kept for it are the last ones it sent.
 */
export const VibeDeployDrain = Schema.Struct({
  state: Schema.Literals(["off", "waiting", "cleared", "bound", "unavailable"]),
  minutes: VibePreInstallDrainMinutes,
  startedAt: IsoDateTime,
  until: Schema.NullOr(IsoDateTime),
  entries: Schema.Array(VibeRestartImpactEntry).check(
    Schema.isMaxLength(VIBE_MAX_RESTART_IMPACT_ENTRIES),
  ),
  notifiedThreadIds: Schema.Array(ThreadId).check(
    Schema.isMaxLength(VIBE_MAX_RESTART_IMPACT_ENTRIES),
  ),
  computers: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...VibeDeployComputer.fields,
        unavailable: Schema.optionalKey(Schema.Literal(true)),
      }),
    ).check(Schema.isMaxLength(VIBE_MAX_DEPLOY_COMPUTERS)),
  ),
});
export type VibeDeployDrain = typeof VibeDeployDrain.Type;
export const VibeDeployedCommit = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i),
);

/** Lifecycle state of a release's Deploy Agent run (`null` means not triggered / awaiting manual deploy). */
export const VibeReleaseDeployStatus = Schema.Literals([
  "queued",
  "running",
  "succeeded",
  "failed",
]);
export type VibeReleaseDeployStatus = typeof VibeReleaseDeployStatus.Type;

/** Repo-relative workflow file path executed by the Deploy Agent. */
export const VibeDeployWorkflowFile = TrimmedNonEmptyString.check(
  Schema.isMaxLength(VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH),
);
export type VibeDeployWorkflowFile = typeof VibeDeployWorkflowFile.Type;

export const VIBE_ITEM_STATUS_MAX_LENGTH = 128;

/** Item statuses natively understood by this build. */
export const VIBE_KNOWN_ITEM_STATUSES = [
  "queued",
  "working",
  "waiting-resource",
  "waiting-merge",
  "reviewing",
  "ready-to-release",
  "merging",
  "done",
  "needs-you",
] as const;

export const VibeKnownItemStatus = Schema.Literals(VIBE_KNOWN_ITEM_STATUSES);
export type VibeKnownItemStatus = typeof VibeKnownItemStatus.Type;

export type VibeItemStatus = VibeKnownItemStatus | (string & {});

const VibeFutureItemStatus = TrimmedNonEmptyString.check(
  Schema.isMaxLength(VIBE_ITEM_STATUS_MAX_LENGTH),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);

/**
 * Where an item stands.
 *
 * `ready-to-release` holds a passed worktree item staged for user release approval
 * (without occupying an agent slot). `merging` is the step while the item's branch
 * lands on its base branch; `needs-you` holds anything the loop cannot settle on its
 * own, with the reason in `attention`.
 *
 * Forward-compatible on the wire: accepts every status in `VIBE_KNOWN_ITEM_STATUSES`
 * as well as any printable non-empty future status string emitted by a newer host
 * so version-skewed clients can still decode and render the board.
 */
export const VibeItemStatus: Schema.Codec<VibeItemStatus, string> = Schema.Union([
  VibeKnownItemStatus,
  VibeFutureItemStatus,
]);

export const VibeAttentionKind = Schema.Literals([
  /** Creating the item's worktree or chat failed. */
  "setup-failed",
  /** Not enough free disk space to create a new git worktree. */
  "low-disk",
  /** The worker, advisor, or reviewer hit a provider usage limit. */
  "usage-limit",
  /** The worker, advisor, or reviewer's turn errored. */
  "turn-failed",
  /** Someone stopped the worker or reviewer in its chat. */
  "stopped",
  /** The worker stopped without handing the work in. */
  "no-submit",
  /** The reviewer stopped without submitting grades. */
  "review-not-submitted",
  /** The checkout changed during a review or audit, or could not be verified. */
  "reviewer-edited",
  "reviewer-edit-cancelled",
  /** The approved review checkout could not be committed. */
  "review-commit-blocked",
  /** The acknowledged release checkout could not be committed. */
  "release-commit-blocked",
  /** Every allowed review round failed, or review stalled on unattestable/unchanged verification criteria. */
  "review-cap",
  /** The review passed and only `[owner]` acceptance criteria wait for the owner's attestation. */
  "owner-attestation",
  /**
   * Legacy: a role's question once parked the item here. Questions now keep the
   * item in its lane (`VibeItem.openQuestions`); older rows are moved back.
   */
  "owner-question",
  /** A Vibe scheduler step exceeded its execution timeout. */
  "scheduler-timeout",
  /** The passed work could not land on its base branch. */
  "merge-blocked",
  /** The item's chat was deleted. */
  "chat-deleted",
  /** The prompt never started a turn after retries. */
  "dispatch-failed",
]);
export type VibeAttentionKind = typeof VibeAttentionKind.Type;

/** The chats of a ticket that can run out of usage. `release` is the Merge Agent. */
export const VibeModelRole = Schema.Literals(["builder", "advisor", "reviewer", "release"]);
export type VibeModelRole = typeof VibeModelRole.Type;

/** Which of a ticket's chats ran out of usage, and what it ran on. */
export const VibeUsagePause = Schema.Struct({
  role: VibeModelRole,
  /** The account the chat ran on; `null` when the server no longer knows. */
  instanceId: Schema.NullOr(ProviderInstanceId),
  model: Schema.NullOr(TrimmedNonEmptyString),
});
export type VibeUsagePause = typeof VibeUsagePause.Type;

export const VibeReviewerEditPause = Schema.Struct({
  id: TrimmedNonEmptyString,
  source: Schema.Literals(["review", "release"]),
  cancelling: Schema.optionalKey(Schema.Boolean),
  verificationFailed: Schema.optionalKey(Schema.Boolean),
});

export const VibeAttentionResumeStatus = Schema.Literals(["queued", "reviewing", "merging"]);
export type VibeAttentionResumeStatus = typeof VibeAttentionResumeStatus.Type;

export const VibeAttention = Schema.Struct({
  kind: VibeAttentionKind,
  message: TrimmedNonEmptyString,
  at: IsoDateTime,
  reviewerEditPause: Schema.optionalKey(VibeReviewerEditPause),
  /** Stage to restore automatically once a transient pause (such as low-disk) clears. */
  resumeStatus: Schema.optionalKey(VibeAttentionResumeStatus),
  /** Who stopped the merge, on a `merge-blocked` pause someone caused on purpose. */
  stoppedBy: Schema.optionalKey(VibeActor),
  /** The Builder's own plain sentence for the person, on a pause for a blocked check. */
  ask: Schema.optionalKey(TrimmedNonEmptyString),
});
export type VibeAttention = typeof VibeAttention.Type;

/** `worktree`: the item has its own git branch and checkout. `folder`: it works in the project folder. */
export const VibeWorkspaceKind = Schema.Literals(["worktree", "folder"]);
export type VibeWorkspaceKind = typeof VibeWorkspaceKind.Type;

export const VibeGitRepoPath = Schema.String.check(Schema.isMaxLength(4096));

/** Largest free-space reserve a board may ask for (16 TiB). */
export const VIBE_MAX_WORKTREE_RESERVE_BYTES = 16 * 1024 ** 4;
export const VibeWorktreeReserveBytes = NonNegativeInt.check(
  Schema.isLessThanOrEqualTo(VIBE_MAX_WORKTREE_RESERVE_BYTES),
);

const VibeRepositoryFields = {
  deployWorkspacePath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  deployWorkspaceRoot: Schema.optionalKey(Schema.String),
  gitRepoPath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  repositoryRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspaceRoot: Schema.optionalKey(Schema.String),
  gitDetectionReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
};

export const VibeBoard = Schema.Struct({
  keepWorktreeDefault: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  /**
   * Folder every new worktree of this project is created in; `null` uses the
   * app-wide folders. Never falls back to another folder while it is set.
   */
  worktreesDir: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  /** Free space new worktrees must leave; `null` or a lower value uses the host minimum. */
  worktreeReserveBytes: Schema.optionalKey(Schema.NullOr(VibeWorktreeReserveBytes)),
  /** Whether new worktrees may go to the app-wide backup folder. Absent on older servers. */
  useBackupWorktrees: Schema.optionalKey(Schema.Boolean),
  projectId: ProjectId,
  status: VibeBoardStatus,
  /**
   * Keeps the project off the main Vibe dashboard grid until this time. Only the
   * dashboard reads it: the board keeps working, and a time in the past means awake.
   */
  snoozedUntil: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  maxConcurrentAgents: NonNegativeInt,
  targetGrade: VibeGrade,
  /** Legacy persisted field; review rounds are unlimited. */
  maxReviewRounds: NonNegativeInt,
  /** Builder model for new item chats; `null` uses the project's default model. */
  modelSelection: Schema.NullOr(ModelSelection),
  /** Optional Advisor model for initial guidance and when grades stall; `null` disables Advisor. */
  advisorModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Optional Reviewer model for independent grading; `null` uses the Builder's model. */
  reviewerModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Optional Release Agent model for final merge/release review; `null` uses the Reviewer's model. */
  releaseModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Whether passed worktree items auto-merge on pass (default) or wait in Done/Release for approval. */
  releaseApproval: VibeReleaseApprovalMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(VIBE_DEFAULT_RELEASE_APPROVAL)),
  ),
  /** Explicit host path. Null uses project-folder detection. */
  gitRepoPath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  deployWorkspacePath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  /** Target branch that Release merges Done items into; `null` uses the repository's current base branch. */
  targetBranch: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Whether the Release Agent audits the candidate merge commit before landing (defaults to true). */
  autoReleaseReview: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  deployRequiredResources: Schema.optionalKey(
    Schema.Array(VibeResourceEstimate).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
  deployQueuePolicy: VibeDeployQueuePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("every" as const)),
  ),
  autoDeploySettleMinutes: VibeAutoDeploySettleMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** Pre-install drain bound in minutes; `0` (default) deploys without waiting. */
  preInstallDrainMinutes: VibePreInstallDrainMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** Connected computers this directory's deploy also installs on; the pre-install wait covers them. */
  deployAlsoInstallsOn: Schema.optionalKey(VibeDeployComputers),
  /** Whether a shipped release deploys only on manual trigger (default) or automatically. */
  deployMode: VibeDeployMode.pipe(Schema.withDecodingDefault(Effect.succeed("manual" as const))),
  /** Repo-relative workflow files the Deploy Agent reads and executes in order. */
  deployWorkflowFiles: Schema.Array(VibeDeployWorkflowFile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Optional custom instructions prompt for the Deploy Agent. */
  deployPrompt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Optional Deploy Agent model remembered per project; `null` falls back to Release/Reviewer/Builder. */
  deployModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Whether queued items start automatically as agent slots open (defaults to true). */
  autoDequeue: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * When a board on Manual dequeue returns to Auto-dequeue by itself; `null` while no time
   * is set, which is always the case on Auto. Absent from servers that cannot store one.
   */
  autoDequeueResumesAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /**
   * Whether Vibe reuses chats per ticket for prompt-cache efficiency (defaults to true):
   * 1 main Builder chat + up to 2 reusable side chats (Reviewer & Advisor), settling once on Done.
   * When false, spawns fresh separate top-level chats per round (busts prompt cache).
   */
  reuseChats: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Board default for fast (expedited) build and review (defaults to false). Fast items skip
   * test runs and visual checks: the Builder delivers a direct one-shot change and the Reviewer
   * grades it statically. Items override it with `VibeItem.fastMode`.
   */
  fastMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Whether the Release Agent audits candidate merges statically without running tests (defaults to false). */
  fastRelease: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Whether the Deploy Agent skips optional test and verification steps for this deploy directory (defaults to false). */
  fastDeploy: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Custom display labels and colors keyed by `priority:<p>`, `type:<t>`, or `tag:<lowercase>`. */
  tagStyles: Schema.optionalKey(VibeTagStylesMap),
  /** Board-level curated tag list enforced for agent tagging; `null` uses `VIBE_DEFAULT_TAGS`. */
  allowedTags: Schema.optionalKey(Schema.NullOr(Schema.Array(VibeTag))),
  /** Opt-in named heavy host resources for host-wide FIFO leasing (default empty). */
  hostResources: Schema.optionalKey(Schema.Array(VibeHostResourceConfig)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VibeBoard = typeof VibeBoard.Type;

export const VibeDeployStopIntent = Schema.Literals([
  "recoverable",
  "cancelled",
  "superseded",
  "unknown",
]);
export type VibeDeployStopIntent = typeof VibeDeployStopIntent.Type;

export const VibeDeployFailureCategory = Schema.Literals([
  "build",
  "tests",
  "configuration",
  "authentication",
  "artifact",
  "rollout",
  "verification",
  "other",
]);
export type VibeDeployFailureCategory = typeof VibeDeployFailureCategory.Type;

export const VIBE_DEPLOY_CARRIED_RELEASES_MAX = 20;
export const VIBE_DEPLOY_CARRIED_COMMITS_MAX = 8;
export const VIBE_DEPLOY_RECOVERY_LINKED_RELEASES_MAX = 64;
export const VIBE_DEPLOY_RECOVERY_SUPERSEDED_ITEMS_MAX = 32;

export const VibeCarriedReleaseRef = Schema.Struct({
  releaseId: VibeReleaseId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  releaseVersion: Schema.optionalKey(
    Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  ),
  landedCommits: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(
      Schema.isMaxLength(VIBE_DEPLOY_CARRIED_COMMITS_MAX),
    ),
  ),
});
export type VibeCarriedReleaseRef = typeof VibeCarriedReleaseRef.Type;

export const VibeDeployRecovery = Schema.Struct({
  releaseId: VibeReleaseId,
  targetBranch: Schema.NullOr(Schema.String),
  deployThreadId: Schema.NullOr(ThreadId),
  failedAt: IsoDateTime,
  reason: Schema.optionalKey(Schema.String),
  /** A person must decide whether to retry the recovery or handle the deploy separately. */
  manual: Schema.Boolean,
  capacityHold: Schema.optionalKey(Schema.Boolean),
  /** All failed/held release IDs attached to this single chain blocker (deduped, bounded). */
  linkedReleaseIds: Schema.optionalKey(
    Schema.Array(VibeReleaseId).check(Schema.isMaxLength(VIBE_DEPLOY_RECOVERY_LINKED_RELEASES_MAX)),
  ),
  /** Duplicate queued recovery item IDs retired and merged into this blocker. */
  supersededRecoveryItemIds: Schema.optionalKey(
    Schema.Array(VibeItemId).check(Schema.isMaxLength(VIBE_DEPLOY_RECOVERY_SUPERSEDED_ITEMS_MAX)),
  ),
  /**
   * Earlier uncertified releases carried into the failing deploy, ordered oldest-to-newest.
   * Optional for backwards compatibility with legacy persisted board records.
   */
  carriedReleases: Schema.optionalKey(
    Schema.Array(VibeCarriedReleaseRef).check(Schema.isMaxLength(VIBE_DEPLOY_CARRIED_RELEASES_MAX)),
  ),
  /** Oldest uncertified carried ancestor in the failing deploy chain. */
  earliestUncertifiedRelease: Schema.optionalKey(VibeCarriedReleaseRef),
  /** Oldest carried ancestor whose deploy already failed, when known. */
  earliestFailedRelease: Schema.optionalKey(VibeCarriedReleaseRef),
  /**
   * Set when the owner vetoed this recovery's board hold: the item stays visible
   * but no longer blocks other work (`mergePriority` is false) and nothing starts
   * it automatically. A newer deploy failure or Reinstate clears it.
   */
  holdVetoedAt: Schema.optionalKey(IsoDateTime),
  /**
   * Set when the owner explicitly stopped or returned this running recovery to Queue:
   * it keeps its board hold (`mergePriority` stays true) while staying parked in Queue
   * until the owner starts/escalates, retries, releases the hold, or a newer failure lands.
   */
  holdStoppedAt: Schema.optionalKey(IsoDateTime),
});
export type VibeDeployRecovery = typeof VibeDeployRecovery.Type;

/** Why a reviewed item went back to its Builder to finish its merge. */
export const VibeMergeResolutionSource = Schema.Literals([
  /** The Release Agent sent it back with issues or conflicts. */
  "release-kickback",
  /** Merging into the target conflicted. */
  "merge-conflict",
  /** The merge step failed and the owner sent it back to the queue. */
  "merge-failed",
]);
export type VibeMergeResolutionSource = typeof VibeMergeResolutionSource.Type;

export const VIBE_MERGE_RESOLUTION_MAX_FILES = 200;
export const VIBE_MERGE_RESOLUTION_DETAIL_MAX_LENGTH = 4_000;

/**
 * A reviewed item whose remaining work is only to land: every Builder turn it
 * gets is the narrow merge-resolution brief (resolve against `targetBranch`,
 * keep the reviewed intent), never a fresh build round. Cleared when it lands,
 * when the owner cancels the blocker, or when it is deleted.
 */
export const VibeMergeResolution = Schema.Struct({
  source: VibeMergeResolutionSource,
  targetBranch: Schema.String,
  conflictFiles: Schema.Array(Schema.String).check(
    Schema.isMaxLength(VIBE_MERGE_RESOLUTION_MAX_FILES),
  ),
  /**
   * The commit of the passed review this resolution builds on. A hand-in that is
   * this commit plus only merges of the target may skip its re-review; `null`
   * means the next hand-in needs a full review round.
   */
  reviewedCommit: Schema.NullOr(Schema.String),
  /** Release Agent summary and issues, or the failure message. */
  detail: Schema.NullOr(
    Schema.String.check(Schema.isMaxLength(VIBE_MERGE_RESOLUTION_DETAIL_MAX_LENGTH)),
  ),
  /** When this resolution started; hold decisions name it so a newer one is reviewed first. */
  since: IsoDateTime,
  /**
   * Set when the owner vetoed this item's merge-priority hold: it stays visible
   * but no longer blocks other work (`mergePriority` is false) and nothing starts
   * it automatically. A newer kickback or Reinstate clears it.
   */
  holdVetoedAt: Schema.optionalKey(IsoDateTime),
  /**
   * Set when the owner explicitly stopped or returned this running merge-priority
   * blocker to Queue: it keeps its board hold (`mergePriority` stays true) while
   * staying parked in Queue until the owner starts/escalates, retries, releases
   * the hold, or a newer kickback/conflict replaces it.
   */
  holdStoppedAt: Schema.optionalKey(IsoDateTime),
});
export type VibeMergeResolution = typeof VibeMergeResolution.Type;

export const VIBE_ITEM_QUESTIONS_MAX = 4;
// Worst case about 50 KB per card: 4 questions of 4 KB with 8 options each.
export const VIBE_ITEM_QUESTION_PROMPTS_MAX = 4;
export const VIBE_ITEM_QUESTION_OPTIONS_MAX = 8;
export const VIBE_ITEM_QUESTION_TEXT_MAX_LENGTH = 4_000;
export const VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH = 200;
export const VIBE_ITEM_QUESTION_OPTION_LABEL_MAX_LENGTH = 300;
export const VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH = 500;
export const VIBE_ITEM_QUESTION_REQUEST_ID_MAX_LENGTH = 512;

/** The Vibe role whose chat asked a question. */
export const VibeQuestionRole = Schema.Literals(["builder", "reviewer", "advisor"]);
export type VibeQuestionRole = typeof VibeQuestionRole.Type;

/**
 * Why a role's question waits for the owner instead of being answered
 * automatically. `auto-answer-off`: the Agent-mode answers setting is off.
 * `outside-brief`: the role did not mark it as settled by the brief.
 * The rest are the safety boundary's categories.
 */
export const VibeQuestionOwnerReason = Schema.Literals([
  "auto-answer-off",
  "no-recommendation",
  "outside-brief",
  "write-scope",
  "destructive",
  "external-action",
  "secrets",
  "owner-decision",
  "unsupported",
]);
export type VibeQuestionOwnerReason = typeof VibeQuestionOwnerReason.Type;

/** One question in a role's open question card, shaped like `UserInputQuestion`. */
export const VibeItemQuestionPrompt = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH)),
  header: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_ITEM_QUESTION_HEADER_MAX_LENGTH)),
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_ITEM_QUESTION_TEXT_MAX_LENGTH)),
  /** Empty when the card offers none, or a label was too long to answer by. */
  options: Schema.Array(
    Schema.Struct({
      label: TrimmedNonEmptyString.check(
        Schema.isMaxLength(VIBE_ITEM_QUESTION_OPTION_LABEL_MAX_LENGTH),
      ),
      description: Schema.String.check(
        Schema.isMaxLength(VIBE_ITEM_QUESTION_OPTION_DESCRIPTION_MAX_LENGTH),
      ),
    }),
  ).check(Schema.isMaxLength(VIBE_ITEM_QUESTION_OPTIONS_MAX)),
  multiSelect: Schema.Boolean,
});
export type VibeItemQuestionPrompt = typeof VibeItemQuestionPrompt.Type;

/**
 * A question card still open in one of the item's role chats. The item stays
 * in its lane while it waits, unless the Reviewer asked it after grading
 * (`askedAfterReviewRound`). Answering it resolves `requestId` in `threadId`
 * through `thread.user-input.respond`, the same path the chat uses.
 */
export const VibeItemQuestion = Schema.Struct({
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString.check(
    Schema.isMaxLength(VIBE_ITEM_QUESTION_REQUEST_ID_MAX_LENGTH),
  ),
  role: VibeQuestionRole,
  askedAt: IsoDateTime,
  questions: Schema.Array(VibeItemQuestionPrompt).check(
    Schema.isMaxLength(VIBE_ITEM_QUESTION_PROMPTS_MAX),
  ),
  /**
   * True when the board cannot answer this card whole (a sign-in or contact
   * card, or more questions than `questions` carries): answer it in the chat.
   */
  answerInChat: Schema.optionalKey(Schema.Boolean),
  /** `auto-answer`: Agent mode answers it after its countdown. `owner`: it waits for you. */
  waitingOn: Schema.Literals(["auto-answer", "owner"]),
  /** Set when `waitingOn` is `owner`. */
  ownerReason: Schema.optionalKey(VibeQuestionOwnerReason),
  /**
   * The review round whose grades were already saved when the Reviewer asked.
   * The item has moved on and is not waiting for the answer.
   */
  askedAfterReviewRound: Schema.optionalKey(NonNegativeInt),
});
export type VibeItemQuestion = typeof VibeItemQuestion.Type;

export const VibeWorkerActivityState = Schema.Literals([
  "running",
  "queued",
  "retrying",
  "stalled",
]);
export type VibeWorkerActivityState = typeof VibeWorkerActivityState.Type;

export const VIBE_NOTE_RECENT_TIMESTAMPS_MAX = 10;

/** Worktrees that finished tickets of one board still have on a drive that is short of space. */
export const VibeFinishedWorktrees = Schema.Struct({
  count: NonNegativeInt,
  /** Total of the sizes that are known. */
  bytes: NonNegativeInt,
  /** The least removing them gives back, see `VibeItem.worktreePrivateBytes`. */
  privateBytes: Schema.optionalKey(NonNegativeInt),
  /** How many of `count` have no known size, and so are missing from `bytes`. */
  unmeasured: NonNegativeInt,
});
export type VibeFinishedWorktrees = typeof VibeFinishedWorktrees.Type;

/**
 * Why an item's worktree has not been created yet. `null` numbers were not
 * measured, or do not apply because the folder itself is unavailable.
 */
export const VibeItemSpaceWait = Schema.Struct({
  message: Schema.String,
  neededBytes: Schema.NullOr(NonNegativeInt),
  freeBytes: Schema.NullOr(NonNegativeInt),
  /**
   * The part of `freeBytes` that other checkouts still have to write. Set only
   * when the worktree would fit without them.
   */
  promisedBytes: Schema.optionalKey(NonNegativeInt),
  /** Only on a wait for disk space, when finished tickets use some of it. */
  finishedWorktrees: Schema.optionalKey(VibeFinishedWorktrees),
});
export type VibeItemSpaceWait = typeof VibeItemSpaceWait.Type;

/**
 * An item whose check of its verification receipts this computer has been too
 * busy to answer. It stays in its lane, needs nothing from the owner and goes
 * on by itself.
 */
export const VibeItemComputerWait = Schema.Struct({
  /** When this wait began. It is not saved, so a restart of the server begins it again. */
  since: IsoDateTime,
  /** Set while one of the item's own chats still runs, which keeps its agent slot. */
  agentRunning: Schema.optionalKey(Schema.Boolean),
});
export type VibeItemComputerWait = typeof VibeItemComputerWait.Type;

export const VibeItem = Schema.Struct({
  keepWorktree: Schema.optionalKey(Schema.Boolean),
  repositoryRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  itemId: VibeItemId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  description: Schema.String,
  status: VibeItemStatus,
  /** Queue order: lower runs first. Only meaningful while queued. */
  position: Schema.Number,
  workerThreadId: Schema.NullOr(ThreadId),
  advisorThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  workspaceKind: Schema.NullOr(VibeWorkspaceKind),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  baseBranch: Schema.NullOr(TrimmedNonEmptyString),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
  reviewRound: NonNegativeInt,
  /** Legacy persisted field; review rounds are unlimited. */
  reviewRoundLimit: NonNegativeInt,
  /** Highest review round invalidated by a merge conflict, deploy failure or failed release check; rounds <= this cannot be accepted. */
  reviewInvalidatedThroughRound: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** What the worker said it did when it last handed the work in. */
  submittedSummary: Schema.NullOr(Schema.String),
  /** Live wait/grant status while `status === "waiting-resource"`. */
  resourceWait: Schema.optionalKey(Schema.NullOr(VibeItemResourceWait)),
  /** Device resource estimates selected for heavy work and reserved during execution. */
  requiredResources: Schema.optionalKey(Schema.Array(VibePersistedResourceEstimate)),
  /** Live wait/ready status while `status === "waiting-merge"`. */
  mergeWait: Schema.optionalKey(Schema.NullOr(VibeItemMergeWait)),
  /**
   * What the ticket waits for: every kind of wait, while `waiting-merge` or `queued`.
   * `mergeWait` repeats a wait for another ticket for clients that do not know this field.
   */
  wait: Schema.optionalKey(Schema.NullOr(VibeItemWait)),
  /** A merge held on purpose: after other tickets, until a time, or until released. */
  mergeAfter: Schema.optionalKey(Schema.NullOr(VibeMergeAfter)),
  /** The tickets this one merges together with. */
  mergeGroup: Schema.optionalKey(Schema.NullOr(VibeMergeGroup)),
  /** Set while a queued item, or its reviewer, waits for room for a checkout. */
  spaceWait: Schema.optionalKey(VibeItemSpaceWait),
  /** Set while the item waits for this computer to have time to check its work. */
  computerWait: Schema.optionalKey(VibeItemComputerWait),
  /** Last measured disk size of the item's parked worktree; omitted until measured. */
  worktreeBytes: Schema.optionalKey(NonNegativeInt),
  /**
   * The part of `worktreeBytes` no other copy shared when it was last measured: the least
   * that removing the worktree gives back. Omitted when the drive cannot tell.
   */
  worktreePrivateBytes: Schema.optionalKey(NonNegativeInt),
  /**
   * Question cards open in the item's Builder, Reviewer or Advisor chat, oldest
   * first, then those of earlier Reviewers the item no longer waits for.
   * Derived when the board is read; omitted when there are none.
   */
  openQuestions: Schema.optionalKey(
    Schema.Array(VibeItemQuestion).check(Schema.isMaxLength(VIBE_ITEM_QUESTIONS_MAX)),
  ),
  attention: Schema.NullOr(VibeAttention),
  mergedCommit: Schema.NullOr(TrimmedNonEmptyString),
  /** Set once the user approves the item for release (or auto-release approves it). */
  releaseApprovedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Active or last Release Agent review chat for this item. */
  releaseThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Latest Release Agent verdict (`approved` or `changes-requested`). */
  releaseDecision: Schema.NullOr(Schema.Literals(["approved", "changes-requested"])).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Latest Release Agent summary preserved even after its thread is settled/archived. */
  releaseSummary: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Version badge assigned when this item shipped in a release (e.g. `v1.2.4`). */
  releaseVersion: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The board hold: while true, no other item starts until this one lands, the
   * owner cancels or vetoes the hold, or deletes the item. Set when the Release
   * Agent sends an item back to finish its merge, and for deploy recoveries.
   */
  mergePriority: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Set while the item's remaining work is only to land (see `VibeMergeResolution`). */
  mergeResolution: Schema.optionalKey(Schema.NullOr(VibeMergeResolution)),
  /** True while an acknowledged reviewer-edit checkout is still awaiting scheduler handoff/commit. */
  pendingCheckoutHandoff: Schema.optionalKey(Schema.Boolean),
  /** Live: true while a merging item's Release Agent is running, so it uses an agent slot. */
  releaseAuditRunning: Schema.optionalKey(Schema.Boolean),
  /** True while a cancelled review resumes at the item's next pickup, without its Builder. */
  reviewNext: Schema.optionalKey(Schema.Boolean),
  deployRecovery: Schema.optionalKey(VibeDeployRecovery),
  itemType: Schema.optionalKey(Schema.NullOr(VibeItemType)),
  priority: Schema.optionalKey(Schema.NullOr(VibeItemPriority)),
  tags: Schema.optionalKey(Schema.Array(VibeTag)),
  attachments: Schema.optionalKey(Schema.Array(ChatImageAttachment)),
  /** Optional per-ticket Builder model override; `null` or omitted inherits the board default. */
  builderModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** Optional per-ticket Advisor model override; `null` or omitted inherits the board default. */
  advisorModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** Optional per-ticket Reviewer model override; `null` or omitted inherits the board default. */
  reviewerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /**
   * Optional per-ticket Merge Agent model override; `null` inherits the board default. Omitted by
   * servers that keep the Merge Agent's model on the board only.
   */
  releaseModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** Set only while the ticket needs the owner because one of its chats is out of usage. */
  usagePause: Schema.optionalKey(VibeUsagePause),
  /**
   * Live: the usage-paused ticket on this board that keeps this waiting one from starting, because
   * its next chats would use the same account and model. Sent by servers that send `usagePause`.
   */
  usageHeldBy: Schema.optionalKey(VibeItemId),
  /** Per-ticket fast (expedited) build and review override; `null` or omitted inherits `VibeBoard.fastMode`. */
  fastMode: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  /**
   * The owner gave this ticket permanent priority resource allocation: it takes agent slots,
   * device resources and merge steps ahead of ordinary tickets until it finishes. Omitted when
   * off. A priority schedule grants the same without it (see `hasVibePriorityAllocation`).
   */
  priorityResourceAllocation: Schema.optionalKey(Schema.Boolean),
  /**
   * When true, the ticket bypasses the Reviewer stage on Builder hand-in and moves straight to
   * Staged (`ready-to-release` on worktree boards, `done` on folder-mode boards) without
   * auto-merging. Omitted when off.
   */
  skipReview: Schema.optionalKey(Schema.Boolean),
  /** Optional one-time or recurring schedule controlling when this item triggers. */
  schedule: Schema.optionalKey(Schema.NullOr(VibeItemSchedule)),
  /** Next scheduled UTC ISO run time (`null` when unscheduled, paused, or one-time already started). */
  nextRunAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Most recent UTC ISO timestamp when this item started a scheduled run. */
  lastTriggeredAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Total number of runs started for this scheduled/recurring ticket. */
  scheduleRunCount: Schema.optionalKey(NonNegativeInt),
  /** Lightweight live worker telemetry (kept separate from lane-transition `updatedAt`). */
  workerActivityState: Schema.optionalKey(Schema.NullOr(VibeWorkerActivityState)),
  lastWorkerActivityAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  consecutiveInterruptCount: Schema.optionalKey(NonNegativeInt),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
});
export type VibeItem = typeof VibeItem.Type;

export const VibeNoteKind = Schema.Literals(["progress", "system"]);
export type VibeNoteKind = typeof VibeNoteKind.Type;

export const VibeNote = Schema.Struct({
  noteId: VibeNoteId,
  itemId: VibeItemId,
  kind: VibeNoteKind,
  text: Schema.String,
  createdAt: IsoDateTime,
  /** Number of consecutive identical system interrupt notices rolled into this row (omitted when 1). */
  repeatCount: Schema.optionalKey(NonNegativeInt),
  /** Earliest timestamp recorded in this interrupt rollup. */
  firstCreatedAt: Schema.optionalKey(IsoDateTime),
  /** Most recent timestamp recorded in this interrupt rollup. */
  lastOccurredAt: Schema.optionalKey(IsoDateTime),
  /** Bounded list of recent interrupt occurrence timestamps (oldest-to-newest, max 10). */
  recentTimestamps: Schema.optionalKey(
    Schema.Array(IsoDateTime).check(Schema.isMaxLength(VIBE_NOTE_RECENT_TIMESTAMPS_MAX)),
  ),
});
export type VibeNote = typeof VibeNote.Type;

export const VibeDisciplineGrade = Schema.Struct({
  discipline: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  grade: VibeGrade,
  findings: Schema.String.check(Schema.isMaxLength(VIBE_FINDINGS_MAX_LENGTH)),
});
export type VibeDisciplineGrade = typeof VibeDisciplineGrade.Type;

export const VibeReviewStatus = Schema.Literals([
  "running",
  "paused",
  "passed",
  "failed",
  "invalid",
]);
export type VibeReviewStatus = typeof VibeReviewStatus.Type;

const EvidenceText = TrimmedNonEmptyString.check(Schema.isMaxLength(1200));
const EvidenceLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
const EvidenceLabels = Schema.Array(EvidenceLabel).check(Schema.isMaxLength(128));
/** Who captured a graphics view. */
const EvidenceSource = Schema.Literals(["reviewer", "builder"]);
const EvidenceStatus = Schema.Literals(["passed", "failed", "skipped", "unavailable"]);
const CheckEvidenceStatus = Schema.Literals([...EvidenceStatus.literals, "waived"]);

const ReportedCheck = Schema.Struct({
  criterion: EvidenceLabel,
  // Legacy checks carry no kind. Neither value is an execution receipt.
  kind: Schema.optionalKey(Schema.Literals(["inspection", "execution"])),
  // `runner` checks name a verification runner receipt that Solla itself checks.
  source: Schema.Literals([...EvidenceSource.literals, "runner", "attested-ci"]),
  status: CheckEvidenceStatus,
});

export const VibeReviewSubmission = Schema.Struct({
  reconciliation: Schema.optionalKey(EvidenceText),
  resolution: Schema.optionalKey(
    Schema.Struct({
      criterion: EvidenceLabel,
      initialArtifact: EvidenceText,
      retestArtifact: EvidenceText,
      outcome: Schema.Literals(["resolved", "unresolved"]),
    }),
  ),
  revision: EvidenceLabel,
  checks: Schema.Array(
    Schema.Struct({
      ...ReportedCheck.fields,
      steps: EvidenceText,
      result: EvidenceText,
      artifact: EvidenceText,
    }),
  ).check(Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS)),
  graphics: Schema.optionalKey(
    Schema.Struct({
      inventory: EvidenceLabels,
      run: EvidenceText,
      improvement: Schema.Boolean,
      pieces: Schema.Array(
        Schema.Struct({
          asset: EvidenceLabel,
          kind: Schema.Literals(["2D", "3D"]),
          grade: VibeGrade,
          status: EvidenceStatus,
          findings: EvidenceText,
          states: Schema.optionalKey(EvidenceLabels),
          backgrounds: Schema.optionalKey(EvidenceLabels),
          views: Schema.Array(
            Schema.Struct({
              source: EvidenceSource,
              grade: VibeGrade,
              scale: Schema.Literals(["scene", "detail", "native", "intended"]),
              angle: Schema.optionalKey(EvidenceLabel),
              lighting: Schema.optionalKey(EvidenceLabel),
              state: Schema.optionalKey(EvidenceLabel),
              background: Schema.optionalKey(EvidenceLabel),
              capture: EvidenceText,
              before: Schema.optionalKey(EvidenceText),
            }),
          ).check(Schema.isMaxLength(128)),
        }),
      ).check(Schema.isMaxLength(128)),
    }),
  ),
});
/** An acceptance criterion's review ID, such as `C3`. */
export const VibeCriterionId = Schema.String.check(Schema.isPattern(/^C[1-9][0-9]{0,2}$/u));
const CiReceipt = Schema.Struct({
  criterion: VibeCriterionId,
  keySha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export const VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH = 1200;
export const VIBE_OWNER_CRITERION_TEXT_MAX_LENGTH = 2000;

/**
 * The owner's word that they verified an `[owner]` acceptance criterion
 * themselves. It is bound to the reviewed commit and the criterion's wording:
 * a new Builder commit or a reworded criterion needs a fresh attestation.
 * Only the owner's own client records one. Reviewer, runner and CI evidence
 * can never stand in for it.
 */
export const VibeOwnerAttestation = Schema.Struct({
  criterion: VibeCriterionId,
  /** SHA-256 of the criterion text that was attested. */
  textSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  /** The reviewed commit, or the checkout fingerprint for a folder item. */
  commit: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  attestedBy: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  attestedAt: IsoDateTime,
  /** What the owner ran and what they saw. */
  note: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH)),
});
export type VibeOwnerAttestation = typeof VibeOwnerAttestation.Type;

export const VibeReviewEvidence = Schema.Struct({
  ...VibeReviewSubmission.fields,
  ownerAttestations: Schema.optionalKey(
    Schema.Array(VibeOwnerAttestation).check(Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS)),
  ),
  attestations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...CiReceipt.fields,
        envelope: Schema.String.check(Schema.isMaxLength(8192)),
      }),
    ).check(Schema.isMaxLength(32)),
  ),
});
export type VibeReviewEvidence = typeof VibeReviewEvidence.Type;

export const VibeReview = Schema.Struct({
  /** Active board snapshots omit the full evidence payload. */
  reportedChecks: Schema.optionalKey(
    Schema.Array(ReportedCheck).check(Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS)),
  ),
  ciReceipts: Schema.optionalKey(Schema.Array(CiReceipt).check(Schema.isMaxLength(32))),
  evidence: Schema.optionalKey(Schema.NullOr(VibeReviewEvidence)),
  reviewId: VibeReviewId,
  itemId: VibeItemId,
  round: NonNegativeInt,
  reviewerThreadId: ThreadId,
  /**
   * Whether `reviewerThreadId` currently exists as an active (non-deleted) thread.
   * Omitted on legacy payloads (treated as true). Set to `false` while the reviewer
   * chat is pending creation or if it was never created / was deleted, so clients
   * never render a Review chat link pointing to a non-existent thread.
   */
  reviewerThreadExists: Schema.optionalKey(Schema.Boolean),
  status: VibeReviewStatus,
  targetGrade: VibeGrade,
  /** True when this round was started in fast (expedited) mode and is gated on static review. */
  fastMode: Schema.optionalKey(Schema.Boolean),
  grades: Schema.Array(VibeDisciplineGrade),
  summary: Schema.NullOr(Schema.String),
  /** Worktree commit SHA snapshotted when this review round started, enabling rollback on accept. */
  reviewedCommit: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  createdAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type VibeReview = typeof VibeReview.Type;

export const VibeReleaseStatus = Schema.Literals([
  "shipping",
  "changes-requested",
  "shipped",
  "cancelled",
]);
export type VibeReleaseStatus = typeof VibeReleaseStatus.Type;

export const VibeReleaseMemberOutcome = Schema.Union([
  Schema.Struct({ itemId: VibeItemId, status: Schema.Literal("landed"), commit: Schema.String }),
  Schema.Struct({ itemId: VibeItemId, status: Schema.Literals(["cancelled", "removed"]) }),
]);
export type VibeReleaseMemberOutcome = typeof VibeReleaseMemberOutcome.Type;

export const VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH = 500;

/** Why an active Deploy Agent run is paused in place instead of failing. */
export const VibeDeployPauseReason = Schema.Literals(["usage-limit"]);
export type VibeDeployPauseReason = typeof VibeDeployPauseReason.Type;

export const VibeDeployPause = Schema.Struct({
  reason: VibeDeployPauseReason,
  message: Schema.String,
  at: IsoDateTime,
});
export type VibeDeployPause = typeof VibeDeployPause.Type;

/** Who recorded that a deploy first marked failed had in fact succeeded. */
export const VibeDeployCorrectionSource = Schema.Literals(["owner", "deploy-agent"]);
export type VibeDeployCorrectionSource = typeof VibeDeployCorrectionSource.Type;

/**
 * Kept on a deploy that was marked failed and later recorded as deployed, so history
 * shows both.
 */
export const VibeDeployCorrection = Schema.Struct({
  /** When the attempt was marked failed (`null` when that failure had no recorded time). */
  failedAt: Schema.NullOr(IsoDateTime),
  /** The error it was marked failed with. */
  error: Schema.NullOr(Schema.String),
  recordedAt: IsoDateTime,
  recordedBy: VibeDeployCorrectionSource,
  note: Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH))),
});
export type VibeDeployCorrection = typeof VibeDeployCorrection.Type;

/** Why a shipped release deliberately carries no version label. */
export const VibeReleaseVersionSkip = Schema.Literal("no-build-changes");
export type VibeReleaseVersionSkip = typeof VibeReleaseVersionSkip.Type;

export const VibeReleaseHistoryEntry = Schema.Struct({
  deployedCommit: Schema.optionalKey(Schema.NullOr(VibeDeployedCommit)),
  deployNotBefore: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Pre-install drain of the current or last deploy attempt. */
  deployDrain: Schema.optionalKey(Schema.NullOr(VibeDeployDrain)),
  carriedBy: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(160)))),
  /**
   * Label of the newer release that was queued after this one, or whose started or
   * successful deploy already contains its commits. Set when a queued deploy was retired as
   * superseded and never ran.
   */
  deploySupersededBy: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(160))),
  ),
  pendingAutoDeploy: Schema.optionalKey(Schema.Boolean),
  deployApprovalRequired: Schema.optionalKey(Schema.Boolean),
  deployConfigured: Schema.optionalKey(Schema.Boolean),
  workspaceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  releaseId: VibeReleaseId,
  projectId: ProjectId,
  baseBranch: Schema.NullOr(Schema.String),
  /** Release version badge (e.g. `v1.2.4`) determined by the Release Agent or specified by the user. */
  releaseVersion: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Set when Vibe landed the release without a version on purpose. Absent on
   * releases recorded before Vibe versioned every landing.
   */
  releaseVersionSkip: Schema.optionalKey(Schema.NullOr(VibeReleaseVersionSkip)),
  status: VibeReleaseStatus,
  autoApproved: Schema.Boolean,
  itemIds: Schema.Array(VibeItemId),
  itemTitles: Schema.Array(Schema.String),
  memberOutcomes: Schema.optionalKey(Schema.Array(VibeReleaseMemberOutcome)),
  landedCommits: Schema.Array(Schema.String),
  createdAt: IsoDateTime,
  shippedAt: Schema.NullOr(IsoDateTime),
  /** Deploy lifecycle (`null` = not triggered / awaiting manual deploy). */
  deployStatus: Schema.NullOr(VibeReleaseDeployStatus).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Present while an active (`running`) Deploy Agent is paused in place (e.g. usage limit). */
  deployPaused: Schema.optionalKey(Schema.NullOr(VibeDeployPause)),
  /** Active or last Deploy Agent thread for this release. */
  deployThreadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Summary reported by the Deploy Agent upon completion or failure. */
  deploySummary: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Error message when deployment failed or could not start. */
  deployError: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deployStartedAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Optional estimated completion timestamp reported by the active Deploy Agent. */
  deployEstimatedCompletionAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** When the active Deploy Agent last set or revised `deployEstimatedCompletionAt`. */
  deployEtaUpdatedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  deployCompletedAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  hasPreviousDeployAttempts: Schema.optionalKey(Schema.Boolean),
  /** Latest archived attempt, used to refresh open deploy history. */
  latestArchivedDeployAttemptId: Schema.optionalKey(NonNegativeInt),
  /** A newer deployment has replaced this failure alert without acknowledging it. */
  deployFailureSuperseded: Schema.optionalKey(Schema.Boolean),
  /** When the current failed deploy was acknowledged, if it has been. */
  deployFailureAcknowledgedAt: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * When a merged deploy-recovery repair cleared this failed deploy alert without
   * marking it as acknowledged by a person.
   */
  deployFailureRepairedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /**
   * When the owner abandoned this failed deploy (deleting its recovery item with
   * "Abandon deploy"). The failure stays recorded; nothing was redeployed.
   */
  deployAbandonedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  /** Why the failed deploy was abandoned, as recorded at the time. */
  deployAbandonNote: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH))),
  ),
  /** Set on a succeeded deploy that was first marked failed. */
  deployCorrection: Schema.optionalKey(Schema.NullOr(VibeDeployCorrection)),
  /**
   * True when the server would record this failed deploy as deployed if the owner says it is
   * live. Absent on servers that cannot.
   */
  canMarkDeployed: Schema.optionalKey(Schema.Boolean),
  /** True when a strictly newer release in the same workspace and branch has already deployed successfully. */
  supersededByDeploy: Schema.optionalKey(Schema.Boolean),
  /** True when a strictly newer release in the same workspace and branch is currently queued or running a deploy. */
  blockedByNewerDeploy: Schema.optionalKey(Schema.Boolean),
});
export type VibeReleaseHistoryEntry = typeof VibeReleaseHistoryEntry.Type;

export const VibeReleaseHistoryCursor = Schema.Struct({
  createdAt: IsoDateTime,
  releaseId: VibeReleaseId,
});
export type VibeReleaseHistoryCursor = typeof VibeReleaseHistoryCursor.Type;

export const VibeReleaseHistoryInput = Schema.Struct({
  projectId: ProjectId,
  before: Schema.optionalKey(VibeReleaseHistoryCursor),
  failuresOnly: Schema.optionalKey(Schema.Boolean),
});
export type VibeReleaseHistoryInput = typeof VibeReleaseHistoryInput.Type;

export const VibeReleaseHistoryPage = Schema.Struct({
  releases: Schema.Array(VibeReleaseHistoryEntry),
  next: Schema.NullOr(VibeReleaseHistoryCursor),
});
export type VibeReleaseHistoryPage = typeof VibeReleaseHistoryPage.Type;

export const VibeDeployAttempt = Schema.Struct({
  attemptId: NonNegativeInt,
  deployStatus: Schema.Literals(["succeeded", "failed"]),
  deployedCommit: VibeReleaseHistoryEntry.fields.deployedCommit,
  deployDrain: VibeReleaseHistoryEntry.fields.deployDrain,
  deployThreadId: VibeReleaseHistoryEntry.fields.deployThreadId,
  deploySummary: VibeReleaseHistoryEntry.fields.deploySummary,
  deployError: VibeReleaseHistoryEntry.fields.deployError,
  deployStartedAt: VibeReleaseHistoryEntry.fields.deployStartedAt,
  deployCompletedAt: VibeReleaseHistoryEntry.fields.deployCompletedAt,
  deployFailureAcknowledgedAt: VibeReleaseHistoryEntry.fields.deployFailureAcknowledgedAt,
  deployAbandonedAt: VibeReleaseHistoryEntry.fields.deployAbandonedAt,
  deployAbandonNote: VibeReleaseHistoryEntry.fields.deployAbandonNote,
  deployCorrection: VibeReleaseHistoryEntry.fields.deployCorrection,
});
export type VibeDeployAttempt = typeof VibeDeployAttempt.Type;

export const VibeDeployAttemptsInput = Schema.Struct({
  projectId: ProjectId,
  releaseId: VibeReleaseId,
  beforeAttemptId: Schema.optionalKey(NonNegativeInt),
});
export type VibeDeployAttemptsInput = typeof VibeDeployAttemptsInput.Type;

export const VibeDeployAttemptsPage = Schema.Struct({
  attempts: Schema.Array(VibeDeployAttempt),
  nextBeforeAttemptId: Schema.NullOr(NonNegativeInt),
});
export type VibeDeployAttemptsPage = typeof VibeDeployAttemptsPage.Type;

/** The part of a scheduler pass that is running. */
export const VibeSchedulerPhase = Schema.Literals([
  "load",
  "deploy",
  "needs-you",
  "item",
  "claim",
  "settle",
]);
export type VibeSchedulerPhase = typeof VibeSchedulerPhase.Type;

/**
 * Host-wide: one scheduler pass steps every board in turn, so a step that
 * never finishes stops all of them. `itemId` or `releaseId` names what the
 * stuck step was working on; it may belong to another project's board.
 */
export const VibeSchedulerStall = Schema.Struct({
  since: IsoDateTime,
  phase: VibeSchedulerPhase,
  itemId: Schema.optionalKey(VibeItemId),
  itemStatus: Schema.optionalKey(VibeItemStatus),
  releaseId: Schema.optionalKey(VibeReleaseId),
});
export type VibeSchedulerStall = typeof VibeSchedulerStall.Type;

export const VIBE_BOARD_STEER_PROMPT_SUMMARY_MAX_LENGTH = 200;

export const VibeBoardSteeringState = Schema.Struct({
  /** True while the board-level steering chat is actively starting or running a turn. */
  active: Schema.Boolean,
  /** Steering chat thread ID for this board, kept reachable after completion for follow-ups. */
  threadId: ThreadId,
  /** When the latest board-level steering request was started. */
  startedAt: IsoDateTime,
  /** Short preview of the latest steering prompt submitted from the board. */
  promptSummary: Schema.optionalKey(
    Schema.NullOr(
      Schema.String.check(Schema.isMaxLength(VIBE_BOARD_STEER_PROMPT_SUMMARY_MAX_LENGTH)),
    ),
  ),
});
export type VibeBoardSteeringState = typeof VibeBoardSteeringState.Type;

const VIBE_BLOCKER_OBSTACLE_KINDS = [
  "deploy",
  "merge",
  "blocker",
  "needs-you",
  "stopping",
  "busy",
] as const;
/**
 * What keeps a board's blocker from a slot or a device although it goes first: a deploy or a
 * merge that is running, another board's blocker that asked earlier, a ticket that waits for
 * the owner, a chat that is still stopping, or a ticket that cannot be paused right now.
 */
export const VibeBlockerObstacle = orFutureKind(
  Schema.Struct({
    kind: Schema.Literals(VIBE_BLOCKER_OBSTACLE_KINDS),
    /** The ticket or deploy it is about, when there is one. */
    title: Schema.optionalKey(Schema.String),
  }),
  VIBE_BLOCKER_OBSTACLE_KINDS,
);
export type VibeBlockerObstacle = typeof VibeBlockerObstacle.Type;

/** What a board's blocker waits for, with what Vibe is doing about it or what is in the way. */
export const VibeBlockerWaitCause = orFutureKind(
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("resource"),
      /** The device resources that are short, not everything it asked for. */
      resources: Schema.Array(VibeHostResourceName),
      /** Tickets being paused for it whose jobs have not all stopped yet. */
      pausing: NonNegativeInt,
      inTheWay: Schema.optionalKey(VibeBlockerObstacle),
    }),
    Schema.Struct({
      kind: Schema.Literal("slot"),
      inTheWay: Schema.optionalKey(VibeBlockerObstacle),
    }),
    /** The computer is short of memory and no running ticket can give up its place. */
    Schema.Struct({
      kind: Schema.Literal("memory"),
      inTheWay: Schema.optionalKey(VibeBlockerObstacle),
    }),
    /** Its merge step waits for another one. `detail` says for which, without a full stop. */
    Schema.Struct({ kind: Schema.Literal("merge"), detail: Schema.String }),
    /** Its next chat needs the account that the ticket `title` ran out of usage on. */
    Schema.Struct({ kind: Schema.Literal("usage-limit"), title: Schema.String }),
    /** A chat it needs itself is still stopping, or its last turn is still ending. */
    Schema.Struct({ kind: Schema.Literal("own-chat") }),
  ]),
  ["resource", "slot", "memory", "merge", "usage-limit", "own-chat"],
);
export type VibeBlockerWaitCause = typeof VibeBlockerWaitCause.Type;

export const VibeBlockerWait = Schema.Struct({
  itemId: VibeItemId,
  cause: VibeBlockerWaitCause,
});
export type VibeBlockerWait = typeof VibeBlockerWait.Type;

export const VibeBoardSnapshot = Schema.Struct({
  board: VibeBoard,
  ...VibeRepositoryFields,
  /** Active or most recent board-level steering run and its steering chat thread. */
  steering: Schema.optionalKey(Schema.NullOr(VibeBoardSteeringState)),
  items: Schema.Array(VibeItem),
  /** Present while a scheduler step has run past the stall bound. */
  schedulerStall: Schema.optionalKey(VibeSchedulerStall),
  pendingInterrupts: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether one of the chats that are still stopping is needed by the board's blocker itself.
   * Sent with `pendingInterrupts`; without it, the blocker waits for all of them.
   */
  blockerInterrupts: Schema.optionalKey(Schema.Boolean),
  /** Omitted while the board has no blocker, or nothing keeps it. */
  blockerWait: Schema.optionalKey(VibeBlockerWait),
  interruptStopUnconfirmed: Schema.optionalKey(Schema.Boolean),
  unconfirmedInterruptThreadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  deployHolds: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        releaseId: VibeReleaseId,
        itemId: VibeItemId,
      }),
    ),
  ),
  /** The newest notes of each item, at most `VIBE_SNAPSHOT_NOTES_PER_ITEM` per item, oldest first. */
  notes: Schema.Array(VibeNote),
  reviews: Schema.Array(VibeReview),
  /** Recent releases for this board, newest first, so deploy status streams live without polling. */
  recentReleases: Schema.Array(VibeReleaseHistoryEntry).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Current deploy failures requiring attention across the whole board. */
  failedDeployCount: Schema.optionalKey(NonNegativeInt),
  /** Queued or running deploys across the whole board. */
  activeDeployCount: Schema.optionalKey(NonNegativeInt),
  /** Whether items get their own git worktree; `false` for a folder that is not a git repository. */
  usesWorktrees: Schema.Boolean,
  /** Repository's detected base branch, or `null` for non-worktree boards. */
  baseBranch: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Non-vibe local git branches available as merge targets. */
  availableBranches: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Done items on this board that still have a worktree path waiting on cleanup. */
  keptWorktreeCount: Schema.optionalKey(NonNegativeInt),
  /** Omitted while there is enough room, or nothing finished is using it. */
  finishedWorktrees: Schema.optionalKey(VibeFinishedWorktrees),
  /** Host-wide lease status for resources configured on this board (omitted when none configured). */
  hostResources: Schema.optionalKey(Schema.Array(VibeHostResourceState)),
  /** Read-only summary of the target execution device's hardware for peak usage estimation. */
  deviceHardware: Schema.optionalKey(VibeDeviceHardwareSummary),
  /** Durable Auto-route intake runs requiring attention (failed runs for this project, newest first). */
  autoIntakeRuns: Schema.optionalKey(Schema.Array(VibeAutoIntakeRun)),
  /** Currently running and queued Auto-route intake runs for this project, oldest first. */
  activeAutoIntakeRuns: Schema.optionalKey(Schema.Array(VibeAutoIntakeRun)),
  /**
   * Cancelled Auto-route runs whose turn is still stopping. Kept apart from
   * `activeAutoIntakeRuns` because clients built before the `cancelled` status
   * cannot decode it and would lose the whole board stream; they ignore this key.
   */
  cancelledAutoIntakeRuns: Schema.optionalKey(Schema.Array(VibeAutoIntakeRun)),
});
export type VibeBoardSnapshot = typeof VibeBoardSnapshot.Type;

export const VibeItemCounts = Schema.Struct({
  queued: NonNegativeInt,
  /** Subset of queued items currently held for a future or paused schedule. */
  scheduled: Schema.optionalKey(NonNegativeInt),
  /** In-flight Auto-route intake runs currently routing work for this board. */
  routing: Schema.optionalKey(NonNegativeInt),
  working: NonNegativeInt,
  waitingResource: Schema.optionalKey(NonNegativeInt),
  waitingMerge: Schema.optionalKey(NonNegativeInt),
  reviewing: NonNegativeInt,
  /** Items in Done that still hold an agent slot; merges parked behind the board hold do not. */
  merging: Schema.optionalKey(NonNegativeInt),
  /** Staged items that wait for release approval; merges held on purpose are left out. */
  readyToRelease: Schema.optionalKey(NonNegativeInt),
  /** Items in the Done column, including merging and ready-to-release items. */
  done: NonNegativeInt,
  needsYou: NonNegativeInt,
  /** Subset of `needsYou` that holds no agent slot: merged recoveries waiting for their deploy. */
  awaitingRedeploy: Schema.optionalKey(NonNegativeInt),
  /** `working` and `reviewing` items that only wait for this computer, which use no agent slot. */
  awaitingComputer: Schema.optionalKey(NonNegativeInt),
});
export type VibeItemCounts = typeof VibeItemCounts.Type;

export const VibeBoardAttentionItem = Schema.Struct({
  itemId: VibeItemId,
  title: TrimmedNonEmptyString,
  kind: VibeAttentionKind,
  message: TrimmedNonEmptyString,
  at: IsoDateTime,
});
export type VibeBoardAttentionItem = typeof VibeBoardAttentionItem.Type;

export const VibeBoardDeployFailure = Schema.Struct({
  releaseId: VibeReleaseId,
  releaseVersion: Schema.NullOr(Schema.String),
  error: Schema.String,
  at: IsoDateTime,
});
export type VibeBoardDeployFailure = typeof VibeBoardDeployFailure.Type;

export const VibeBoardPausedDeploy = Schema.Struct({
  releaseId: VibeReleaseId,
  releaseVersion: Schema.NullOr(Schema.String),
  deployThreadId: Schema.NullOr(ThreadId),
  reason: VibeDeployPauseReason,
  message: Schema.String,
  at: IsoDateTime,
});
export type VibeBoardPausedDeploy = typeof VibeBoardPausedDeploy.Type;

/** Stable links for lifecycle chats that can serve more than one item. */
export const VibeItemChatLink = Schema.Struct({
  itemId: VibeItemId,
  threadId: ThreadId,
});
export type VibeItemChatLink = typeof VibeItemChatLink.Type;

export const VibeBoardSummary = Schema.Struct({
  /** Active assignments use live thread models. An empty list means assignment is pending. */
  providerUsage: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ source: Schema.Literal("active"), threadIds: Schema.Array(ThreadId) }),
      Schema.Struct({
        source: Schema.Literal("selected"),
        instanceIds: Schema.Array(ProviderInstanceId),
        useProjectDefault: Schema.Boolean,
      }),
    ]),
  ),
  itemChatLinks: Schema.optionalKey(Schema.Array(VibeItemChatLink)),
  projectId: ProjectId,
  status: VibeBoardStatus,
  /** See `VibeBoard.snoozedUntil`. Absent from servers without `vibeBoardSnooze`. */
  snoozedUntil: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  maxConcurrentAgents: NonNegativeInt,
  targetGrade: VibeGrade,
  counts: VibeItemCounts,
  /** Review rounds that passed or failed, across the board's items. */
  reviewsPassed: NonNegativeInt,
  reviewsFailed: NonNegativeInt,
  /** Titles of the items being worked on or reviewed right now. */
  activeTitles: Schema.Array(Schema.String),
  /** Items currently waiting on user attention (usage limit, error, merge block, etc.). */
  attentionItems: Schema.optionalKey(Schema.Array(VibeBoardAttentionItem)),
  /** Queued and running deployments. */
  activeDeployCount: Schema.optionalKey(NonNegativeInt),
  /** Primary running deployment with an estimate, if available. */
  activeDeploy: Schema.optionalKey(
    Schema.Struct({
      releaseId: VibeReleaseId,
      deployStatus: Schema.Literal("running"),
      deployStartedAt: Schema.NullOr(IsoDateTime),
      deployEstimatedCompletionAt: IsoDateTime,
    }),
  ),
  /** Releases whose latest Deploy Agent run failed. */
  deployFailures: Schema.optionalKey(Schema.Array(VibeBoardDeployFailure)),
  /** Active Deploy Agent runs paused in place (for example on a provider usage limit). */
  pausedDeploys: Schema.optionalKey(Schema.Array(VibeBoardPausedDeploy)),
  /** Active or most recent board-level steering run and its steering chat thread. */
  steering: Schema.optionalKey(Schema.NullOr(VibeBoardSteeringState)),
  updatedAt: IsoDateTime,
});
export type VibeBoardSummary = typeof VibeBoardSummary.Type;

export const VibeOverview = Schema.Struct({
  boards: Schema.Array(VibeBoardSummary),
  /** Present while this computer's scheduler step has run past the stall bound. */
  schedulerStall: Schema.optionalKey(VibeSchedulerStall),
});
export type VibeOverview = typeof VibeOverview.Type;

/** The board's own fields: everything in a snapshot except its four growing lists. */
export const VibeBoardOverviewFields = VibeBoardSnapshot.mapFields(
  Struct.omit(["items", "notes", "reviews", "recentReleases"]),
);
export type VibeBoardOverviewFields = typeof VibeBoardOverviewFields.Type;

const vibeBoardListPatch = <S extends Schema.Top>(entry: S) =>
  Schema.Struct({
    /** New and changed entries, each with its place in the finished list, ascending. */
    upserts: Schema.Array(Schema.Struct({ index: NonNegativeInt, value: entry })),
    /** Ids no longer in the list. */
    removed: Schema.Array(Schema.String),
  });

/**
 * One piece of a board update. A whole board is megabytes, and nothing else,
 * not even a heartbeat reply, gets through the socket while a single message
 * is arriving, so an update is split into parts small enough for a slow link.
 * It takes effect once the part marked `last` arrives.
 */
export const VibeBoardPatchPart = Schema.Struct({
  kind: Schema.Literal("patch"),
  /** Identifies the server run that numbered `revision`. */
  epoch: Schema.String,
  /** The board's revision once every part is applied. */
  revision: NonNegativeInt,
  /** The revision this builds on, or `null` when it carries the whole board. */
  since: Schema.NullOr(NonNegativeInt),
  part: NonNegativeInt,
  last: Schema.Boolean,
  board: Schema.optionalKey(VibeBoardOverviewFields),
  items: Schema.optionalKey(vibeBoardListPatch(VibeItem)),
  notes: Schema.optionalKey(vibeBoardListPatch(VibeNote)),
  reviews: Schema.optionalKey(vibeBoardListPatch(VibeReview)),
  recentReleases: Schema.optionalKey(vibeBoardListPatch(VibeReleaseHistoryEntry)),
});
export type VibeBoardPatchPart = typeof VibeBoardPatchPart.Type;

export const VibeBoardSnapshotStreamItem = Schema.Struct({
  kind: Schema.Literal("snapshot"),
  snapshot: VibeBoardSnapshot,
});
export type VibeBoardSnapshotStreamItem = typeof VibeBoardSnapshotStreamItem.Type;

/** Patches go only to clients that ask for them; everyone else gets whole snapshots. */
export const VibeBoardStreamItem = Schema.Union([VibeBoardSnapshotStreamItem, VibeBoardPatchPart]);
export type VibeBoardStreamItem = typeof VibeBoardStreamItem.Type;

export const VibeOverviewStreamItem = Schema.Struct({
  kind: Schema.Literal("snapshot"),
  overview: VibeOverview,
});
export type VibeOverviewStreamItem = typeof VibeOverviewStreamItem.Type;

// ---------------------------------------------------------------------------
// RPC inputs
// ---------------------------------------------------------------------------

const VibeItemTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_ITEM_TITLE_MAX_LENGTH));
const VibeItemDescription = Schema.String.check(
  Schema.isMaxLength(VIBE_ITEM_DESCRIPTION_MAX_LENGTH),
);

export const VibeBoardRef = Schema.Struct({ projectId: ProjectId });
export type VibeBoardRef = typeof VibeBoardRef.Type;

export const VibeBoardSubscribeInput = Schema.Struct({
  projectId: ProjectId,
  /** Limits the board to one item and its reviews, for a chat that only follows that item. */
  itemId: Schema.optionalKey(VibeItemId),
  /**
   * Asks for patches instead of whole snapshots. `resume` names the revision
   * the client already holds, so a reconnect only downloads what it missed.
   */
  patches: Schema.optionalKey(
    Schema.Struct({
      resume: Schema.optionalKey(
        Schema.Struct({
          epoch: Schema.String.check(Schema.isMaxLength(64)),
          revision: NonNegativeInt,
        }),
      ),
    }),
  ),
});
export type VibeBoardSubscribeInput = typeof VibeBoardSubscribeInput.Type;

const DurableJobId = Schema.String.check(Schema.isMaxLength(64));
const DurableJobArgv = Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(
  Schema.isMaxLength(64),
);
/** What the item's builder may do: inspect and control its jobs, or ask a person to launch one. */
export const DurableJobControl = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["list", "cancel", "pause", "resume"]),
    jobId: Schema.optionalKey(DurableJobId),
  }),
  Schema.Struct({ action: Schema.Literal("request"), jobId: DurableJobId, argv: DurableJobArgv }),
]);
export type DurableJobControl = typeof DurableJobControl.Type;
export const DurableJobInput = Schema.Struct({
  itemId: VibeItemId,
  request: Schema.Union([
    DurableJobControl,
    Schema.Struct({ action: Schema.Literals(["enable", "disable"]) }),
    Schema.Struct({ action: Schema.Literal("dismiss"), jobId: DurableJobId }),
    /** Approves the waiting request only if its command is still exactly the one shown. */
    Schema.Struct({
      action: Schema.Literal("approve"),
      jobId: DurableJobId,
      command: Schema.String.check(Schema.isMaxLength(8192)),
    }),
    Schema.Struct({ action: Schema.Literal("launch"), jobId: DurableJobId, argv: DurableJobArgv }),
  ]),
});
export type DurableJobInput = typeof DurableJobInput.Type;
export const DurableJobSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  /** Launches the builder asked for, waiting for a person to approve the exact command. */
  requests: Schema.Array(
    Schema.Struct({ id: Schema.String, requested: Schema.String, command: Schema.String }),
  ),
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      started: Schema.String,
      command: Schema.String,
      status: Schema.Literals([
        "starting",
        "running",
        "paused",
        "cancelled",
        "lost",
        "failed",
        "passed",
      ]),
      pending: Schema.NullOr(Schema.String),
      exitCode: Schema.NullOr(Schema.Int),
      output: Schema.String,
    }),
  ),
});
export type DurableJobSnapshot = typeof DurableJobSnapshot.Type;

export const VibeItemRef = Schema.Struct({ itemId: VibeItemId });
export type VibeItemRef = typeof VibeItemRef.Type;

/** Holds a ticket's merge on purpose, replacing any hold it already has. */
export const VibeItemSetMergeAfterInput = Schema.Struct({
  itemId: VibeItemId,
  condition: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("items"),
      itemIds: Schema.Array(VibeItemId).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(VIBE_MERGE_AFTER_MAX_TARGETS),
      ),
    }),
    Schema.Struct({
      kind: Schema.Literal("time"),
      /** Future ISO timestamp with a time zone (`Z` or an offset such as `-05:00`). */
      at: IsoDateTime,
    }),
    Schema.Struct({ kind: Schema.Literal("release") }),
  ]),
  reason: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH)),
  ),
  /**
   * Approves the release too, so the ticket merges when the hold ends on a board
   * where the owner approves releases. Defaults to false.
   */
  mergeWhenMet: Schema.optionalKey(Schema.Boolean),
});
export type VibeItemSetMergeAfterInput = typeof VibeItemSetMergeAfterInput.Type;

/** Marks a ticket's work as contained in another ticket on its board, or takes the mark off. */
export const VibeItemSetContainedInInput = Schema.Struct({
  itemId: VibeItemId,
  /** Replaces an earlier mark. `null` takes it off. */
  containedInItemId: Schema.NullOr(VibeItemId),
});
export type VibeItemSetContainedInInput = typeof VibeItemSetContainedInInput.Type;

/** Makes tickets merge together, replacing the group `itemId` is already in. */
export const VibeItemSetMergeGroupInput = Schema.Struct({
  itemId: VibeItemId,
  /** The other tickets, on the same board, repository and target branch. */
  itemIds: Schema.Array(VibeItemId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(VIBE_MERGE_GROUP_MAX_ITEMS),
  ),
  reason: Schema.optionalKey(
    TrimmedString.check(Schema.isMaxLength(VIBE_MERGE_WAIT_REASON_MAX_LENGTH)),
  ),
});
export type VibeItemSetMergeGroupInput = typeof VibeItemSetMergeGroupInput.Type;

export const VibeItemMergeAnywayInput = Schema.Struct({
  itemId: VibeItemId,
  /** `setAt` of the hold the person was shown. Any other hold is refused, so they read it first. */
  expectedSetAt: IsoDateTime,
});
export type VibeItemMergeAnywayInput = typeof VibeItemMergeAnywayInput.Type;

/**
 * The owner goes on without what a ticket waits for. The checks the wait blocks are recorded as
 * waived by the owner, so the call names exactly what the dialog showed.
 */
export const VibeItemContinueAnywayInput = Schema.Struct({
  itemId: VibeItemId,
  /** `setAt` of the wait the person was shown. Any other wait is refused. */
  expectedSetAt: IsoDateTime,
  /** Checks the person was told will be skipped. Any other set is refused. */
  criteria: Schema.Array(Schema.String).check(Schema.isMaxLength(VIBE_WAIT_MAX_CRITERIA)),
});
export type VibeItemContinueAnywayInput = typeof VibeItemContinueAnywayInput.Type;

export const VibeItemDeleteInput = Schema.Struct({
  itemId: VibeItemId,
  /**
   * Deletes a deploy-recovery item that still holds failed deploys: marks each
   * held release's failure abandoned and acknowledged in Release History and
   * releases the hold. Nothing is redeployed. Without it, deleting such an item
   * is refused.
   */
  abandonDeploy: Schema.optionalKey(Schema.Boolean),
});
export type VibeItemDeleteInput = typeof VibeItemDeleteInput.Type;

/** What resetting a queued item would remove, for the owner's confirmation. */
export const VibeItemResetPreview = Schema.Struct({
  /** Why the item cannot be reset right now, or null when it can. */
  refusal: Schema.NullOr(Schema.String),
  /** Changed and new files that are not committed; null when refused before counting. */
  uncommittedFiles: Schema.NullOr(NonNegativeInt),
  /** Commits the target branch does not have; null when refused before counting. */
  unmergedCommits: Schema.NullOr(NonNegativeInt),
  /** Last measured size of the worktree; null when unknown. */
  worktreeBytes: Schema.NullOr(NonNegativeInt),
  /** See `VibeItem.worktreePrivateBytes`. */
  worktreePrivateBytes: Schema.optionalKey(NonNegativeInt),
  /** The owner marked this worktree as kept. */
  keepWorktree: Schema.Boolean,
  /**
   * Extra detail about unsaved work deleted alongside ordinary files, such as a nested
   * Git repository or an unresolved merge conflict; null when there is none.
   */
  unsavedWorkNote: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type VibeItemResetPreview = typeof VibeItemResetPreview.Type;

export const VibeItemResetResult = Schema.Struct({
  item: VibeItem,
  /** False when the old worktree is still on disk; Storage lists it and cleanup retries. */
  worktreeRemoved: Schema.Boolean,
  /** Always null: reset discards unsaved work without keeping a hidden Git copy. Kept for wire compatibility. */
  savedWorkRef: Schema.NullOr(Schema.String),
  /** Why the worktree or its branch is still there. */
  notes: Schema.Array(Schema.String),
  /** How much the drive's free space rose; omitted when the reading says nothing. */
  freedBytes: Schema.optionalKey(NonNegativeInt),
});
export type VibeItemResetResult = typeof VibeItemResetResult.Type;

export const VibeItemRetryInput = Schema.Struct({
  itemId: VibeItemId,
  /**
   * When true on a `merge-blocked` item whose target checkout has overlapping
   * uncommitted local changes or untracked files, safely runs
   * `git stash push --include-untracked` on the target checkout before retrying
   * the merge.
   */
  stashTargetChanges: Schema.optionalKey(Schema.Boolean),
});
export type VibeItemRetryInput = typeof VibeItemRetryInput.Type;

/**
 * Puts the chat that ran out of usage on another account or model, for this ticket only, and lets
 * the ticket go on. The server works out which chat paused.
 */
export const VibeItemSwitchPausedModelInput = Schema.Struct({
  itemId: VibeItemId,
  /** `attention.at` of the pause the owner saw; a ticket that went on since is left alone. */
  attentionAt: IsoDateTime,
  modelSelection: ModelSelection,
});
export type VibeItemSwitchPausedModelInput = typeof VibeItemSwitchPausedModelInput.Type;

export const VibeReviewerEditRef = Schema.Struct({
  itemId: VibeItemId,
  pauseId: TrimmedNonEmptyString,
});
export type VibeReviewerEditRef = typeof VibeReviewerEditRef.Type;

// Includes the HEAD, index tree and Git-visible working tree from one inspection.
const VibeCheckoutToken = Schema.String.check(
  Schema.isPattern(/^tree-v1:(?:(?:[0-9a-f]{40}|[0-9a-f]{64}):){2}(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
);

export const VibeReviewerEditDecisionInput = Schema.Union([
  Schema.Struct({
    ...VibeReviewerEditRef.fields,
    decision: Schema.Literal("resume"),
    checkoutToken: VibeCheckoutToken,
  }),
  Schema.Struct({ ...VibeReviewerEditRef.fields, decision: Schema.Literal("cancel") }),
]);
export type VibeReviewerEditDecisionInput = typeof VibeReviewerEditDecisionInput.Type;

export const VibeReviewerEditDiff = Schema.Struct({
  diff: Schema.String,
  truncated: Schema.Boolean,
  against: Schema.Literals(["check-start", "check-start-commit", "head"]),
  checkoutToken: VibeCheckoutToken,
  headChanged: Schema.optionalKey(Schema.Boolean),
  indexChanged: Schema.optionalKey(Schema.Boolean),
  baselineHead: Schema.optionalKey(Schema.String),
  currentHead: Schema.optionalKey(Schema.String),
});
export type VibeReviewerEditDiff = typeof VibeReviewerEditDiff.Type;

export const VibeItemAcceptInput = Schema.Struct({
  itemId: VibeItemId,
  /** Optional specific graded review round to accept; resets worktree back to its reviewedCommit. */
  reviewId: Schema.optional(VibeReviewId),
  /** When true on a worktree board, ships straight into the base branch instead of staging in Release. */
  shipImmediately: Schema.optional(Schema.Boolean),
});
export type VibeItemAcceptInput = typeof VibeItemAcceptInput.Type;

export const VibeBoardUpdateInput = Schema.Struct({
  keepWorktreeDefault: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  /** Requires `terminal:operate`, like the app-wide backup folder. */
  worktreesDir: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  /** Requires `terminal:operate`. */
  worktreeReserveBytes: Schema.optionalKey(Schema.NullOr(VibeWorktreeReserveBytes)),
  /** Requires `terminal:operate`. */
  useBackupWorktrees: Schema.optionalKey(Schema.Boolean),
  projectId: ProjectId,
  status: Schema.optional(VibeBoardStatus),
  /** A future time snoozes the project on the dashboard; `null` wakes it. */
  snoozedUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  maxConcurrentAgents: Schema.optional(
    NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD),
    ),
  ),
  targetGrade: Schema.optional(VibeGrade),
  maxReviewRounds: Schema.optional(
    NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(VIBE_MAX_REVIEW_ROUNDS_LIMIT),
    ),
  ),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  advisorModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  reviewerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  releaseModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  releaseApproval: Schema.optional(VibeReleaseApprovalMode),
  targetBranch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  gitRepoPath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  deployWorkspacePath: Schema.optionalKey(Schema.NullOr(VibeGitRepoPath)),
  expectedWorkspaceRoot: Schema.optionalKey(Schema.String),
  expectedGitRepoPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expectedRepositoryRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  autoReleaseReview: Schema.optional(Schema.Boolean),
  deployRequiredResources: Schema.optionalKey(
    Schema.Array(VibeResourceEstimate).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
  deployQueuePolicy: Schema.optional(VibeDeployQueuePolicy),
  autoDeploySettleMinutes: Schema.optional(VibeAutoDeploySettleMinutes),
  preInstallDrainMinutes: Schema.optional(VibePreInstallDrainMinutes),
  /** Ids only: the server names each computer. An empty list clears the choice. */
  deployAlsoInstallsOn: Schema.optionalKey(
    Schema.Array(VibeDeployComputerId).check(Schema.isMaxLength(VIBE_MAX_DEPLOY_COMPUTERS)),
  ),
  deployMode: Schema.optional(VibeDeployMode),
  deployWorkflowFiles: Schema.optional(
    Schema.Array(VibeDeployWorkflowFile).check(Schema.isMaxLength(VIBE_MAX_DEPLOY_WORKFLOW_FILES)),
  ),
  deployPrompt: Schema.optional(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_PROMPT_MAX_LENGTH))),
  ),
  deployModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  autoDequeue: Schema.optional(Schema.Boolean),
  /** A future time ends Manual dequeue by itself; `null` clears it. Refused while on Auto. */
  autoDequeueResumesAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  reuseChats: Schema.optional(Schema.Boolean),
  fastMode: Schema.optional(Schema.Boolean),
  fastRelease: Schema.optional(Schema.Boolean),
  fastDeploy: Schema.optional(Schema.Boolean),
  tagStyles: Schema.optional(VibeTagStylesMap),
  allowedTags: Schema.optional(
    Schema.NullOr(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_ALLOWED_TAGS))),
  ),
  hostResources: Schema.optional(
    Schema.Array(VibeHostResourceConfig).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
});
export type VibeBoardUpdateInput = typeof VibeBoardUpdateInput.Type;

export const VibeResourceLeaseRevokeInput = Schema.Struct({
  projectId: ProjectId,
  leaseId: VibeResourceLeaseId,
});
export type VibeResourceLeaseRevokeInput = typeof VibeResourceLeaseRevokeInput.Type;

export const VibeItemCreateInput = Schema.Struct({
  keepWorktree: Schema.optionalKey(Schema.Boolean),
  projectId: ProjectId,
  title: VibeItemTitle,
  description: VibeItemDescription,
  itemType: Schema.optional(Schema.NullOr(VibeItemType)),
  priority: Schema.optional(Schema.NullOr(VibeItemPriority)),
  tags: Schema.optional(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_TAGS_PER_ITEM))),
  attachments: Schema.optional(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
  attachmentIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
  builderModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  advisorModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  reviewerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  fastMode: Schema.optional(Schema.NullOr(Schema.Boolean)),
  priorityResourceAllocation: Schema.optional(Schema.Boolean),
  skipReview: Schema.optional(Schema.Boolean),
  schedule: Schema.optional(Schema.NullOr(VibeItemSchedule)),
  requiredResources: Schema.optional(
    Schema.Array(VibeRequiredResourceInput).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
});
export type VibeItemCreateInput = typeof VibeItemCreateInput.Type;

export const VibeItemUpdateInput = Schema.Struct({
  itemId: VibeItemId,
  title: Schema.optional(VibeItemTitle),
  description: Schema.optional(VibeItemDescription),
  itemType: Schema.optional(Schema.NullOr(VibeItemType)),
  priority: Schema.optional(Schema.NullOr(VibeItemPriority)),
  tags: Schema.optional(Schema.Array(VibeTag).check(Schema.isMaxLength(VIBE_MAX_TAGS_PER_ITEM))),
  addAttachments: Schema.optional(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
  addAttachmentIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
  removeAttachmentIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  builderModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  advisorModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  reviewerModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  releaseModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  fastMode: Schema.optional(Schema.NullOr(Schema.Boolean)),
  priorityResourceAllocation: Schema.optional(Schema.Boolean),
  skipReview: Schema.optional(Schema.Boolean),
  schedule: Schema.optional(Schema.NullOr(VibeItemSchedule)),
  requiredResources: Schema.optional(
    Schema.Array(VibeRequiredResourceInput).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
});
export type VibeItemUpdateInput = typeof VibeItemUpdateInput.Type;

export const VibeAutoIntakeInput = Schema.Struct({
  keepWorktree: Schema.optionalKey(Schema.Boolean),
  projectId: ProjectId,
  prompt: VibeItemDescription,
  /** Optional model/account override chosen in the Auto intake dialog; remembered per project. */
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  attachments: Schema.optional(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
});
export type VibeAutoIntakeInput = typeof VibeAutoIntakeInput.Type;

export const VibeAutoIntakeResult = Schema.Struct({
  threadId: ThreadId,
  intakeId: Schema.optionalKey(VibeAutoIntakeRunId),
});
export type VibeAutoIntakeResult = typeof VibeAutoIntakeResult.Type;

export const VibeAutoIntakeSteerInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  activeTurnId: TurnId,
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_STEER_MESSAGE_MAX_LENGTH)),
});
export type VibeAutoIntakeSteerInput = typeof VibeAutoIntakeSteerInput.Type;

export const VibeAutoIntakeRetryInput = Schema.Struct({
  projectId: ProjectId,
  intakeId: VibeAutoIntakeRunId,
  /** Optional updated request text when retrying after editing. */
  prompt: Schema.optional(VibeItemDescription),
  keepWorktree: Schema.optionalKey(Schema.Boolean),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  /** IDs of previously persisted attachments on this run to keep (omit to keep all). */
  keepAttachmentIds: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
  /** Newly added image uploads appended alongside kept attachments. */
  attachments: Schema.optional(
    Schema.Array(UploadChatImageAttachment).check(Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS)),
  ),
});
export type VibeAutoIntakeRetryInput = typeof VibeAutoIntakeRetryInput.Type;

export const VibeAutoIntakeRetryResult = Schema.Struct({
  status: Schema.Literals(["started", "reconciled"]),
  intakeId: VibeAutoIntakeRunId,
  threadId: Schema.NullOr(ThreadId),
  routedOutcome: Schema.NullOr(VibeAutoIntakeRoutedOutcome),
  routedItemId: Schema.NullOr(VibeItemId),
  routedThreadId: Schema.NullOr(ThreadId),
});
export type VibeAutoIntakeRetryResult = typeof VibeAutoIntakeRetryResult.Type;

export const VibeAutoIntakeDismissInput = Schema.Struct({
  projectId: ProjectId,
  intakeId: VibeAutoIntakeRunId,
});
export type VibeAutoIntakeDismissInput = typeof VibeAutoIntakeDismissInput.Type;

export const VibeTagRenameInput = Schema.Struct({
  projectId: ProjectId,
  fromTag: VibeTag,
  toTag: VibeTag,
  color: Schema.optional(Schema.NullOr(VibeTagColor)),
});
export type VibeTagRenameInput = typeof VibeTagRenameInput.Type;

/** Moves a queued item to just before `beforeItemId`, or to the end of the queue when `null`. */
export const VibeItemMoveInput = Schema.Struct({
  itemId: VibeItemId,
  beforeItemId: Schema.NullOr(VibeItemId),
  /**
   * When true while returning an active (`working` or `reviewing`) item to the queue,
   * switches the board's `autoDequeue` to `false` (Manual) instead of letting Auto
   * immediately start the next queued item or pausing the whole board.
   */
  pauseAutoDequeue: Schema.optional(Schema.Boolean),
});
export type VibeItemMoveInput = typeof VibeItemMoveInput.Type;

/**
 * Starts a queued item immediately. When slots are full it can swap out an active item
 * (`replaceItemId`) or add an agent slot (`addSlotFrom`), but not both.
 */
export const VibeItemStartInput = Schema.Struct({
  itemId: VibeItemId,
  /**
   * Optional active (`working` or `reviewing`) item on the same board to stop and return
   * to the front of the queue atomically so this item can take its agent slot.
   */
  replaceItemId: Schema.optional(VibeItemId),
  /**
   * Raises the board's agent count by one together with the start. Holds the count the
   * owner saw, so a repeated or outdated request is refused instead of raising it again.
   */
  addSlotFrom: Schema.optional(
    NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD),
    ),
  ),
});
export type VibeItemStartInput = typeof VibeItemStartInput.Type;

/**
 * Owner decisions on a deploy-recovery board hold:
 * - `escalate` starts the recovery now, ahead of everything else;
 * - `cancel` stops pursuing the recovery (an ordinary queued item, or removes a capacity hold);
 * - `veto` keeps the item visible but lets other work run;
 * - `reinstate` restores a vetoed hold.
 */
export const VibeHoldDecision = Schema.Literals(["escalate", "cancel", "veto", "reinstate"]);
export type VibeHoldDecision = typeof VibeHoldDecision.Type;

export const VibeItemHoldDecisionInput = Schema.Struct({
  itemId: VibeItemId,
  decision: VibeHoldDecision,
  /**
   * `deployRecovery.failedAt` (or `mergeResolution.since` for a merge hold) the
   * owner saw; a newer failure refuses the decision.
   */
  expectedFailedAt: IsoDateTime,
  /** For `escalate` when agent slots are full: an active item to return to the queue. */
  replaceItemId: Schema.optionalKey(VibeItemId),
});
export type VibeItemHoldDecisionInput = typeof VibeItemHoldDecisionInput.Type;

export const VibeItemHoldDecisionResult = Schema.Struct({
  /** The item after the decision, or `null` when cancelling removed a capacity hold. */
  item: Schema.NullOr(VibeItem),
  detail: Schema.String,
});
export type VibeItemHoldDecisionResult = typeof VibeItemHoldDecisionResult.Type;

const VibeSteerAttachments = Schema.Array(UploadChatImageAttachment).check(
  Schema.isMaxLength(VIBE_MAX_ITEM_ATTACHMENTS),
);

/** Sends an inline steering instruction to an existing Vibe ticket item from the board. */
export const VibeItemSteerInput = Schema.Struct({
  itemId: VibeItemId,
  message: TrimmedString.check(Schema.isMaxLength(VIBE_STEER_MESSAGE_MAX_LENGTH)),
  attachments: Schema.optional(VibeSteerAttachments),
}).check(
  Schema.makeFilter(
    (input) =>
      input.message.length > 0 ||
      (input.attachments !== undefined && input.attachments.length > 0) ||
      "Enter a steering instruction or attach an image before sending.",
  ),
);
export type VibeItemSteerInput = typeof VibeItemSteerInput.Type;

export const VibeItemSteerDelivery = Schema.Literals(["thread", "queued"]);
export type VibeItemSteerDelivery = typeof VibeItemSteerDelivery.Type;

export const VibeItemSteerResult = Schema.Struct({
  item: VibeItem,
  delivery: VibeItemSteerDelivery,
  threadId: Schema.NullOr(ThreadId),
});
export type VibeItemSteerResult = typeof VibeItemSteerResult.Type;

/** Launches a project-scoped board-level steering chat with `vibe_board` management capability. */
export const VibeBoardSteerInput = Schema.Struct({
  projectId: ProjectId,
  prompt: TrimmedString.check(Schema.isMaxLength(VIBE_STEER_MESSAGE_MAX_LENGTH)),
  /** Optional model/account override; defaults to board Builder / project default / Advisor / latest model. */
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  attachments: Schema.optional(VibeSteerAttachments),
}).check(
  Schema.makeFilter(
    (input) =>
      input.prompt.length > 0 ||
      (input.attachments !== undefined && input.attachments.length > 0) ||
      "Enter a board steering instruction or attach an image before submitting.",
  ),
);
export type VibeBoardSteerInput = typeof VibeBoardSteerInput.Type;

export const VibeBoardSteerResult = Schema.Struct({
  threadId: ThreadId,
  steering: VibeBoardSteeringState,
});
export type VibeBoardSteerResult = typeof VibeBoardSteerResult.Type;

export const VibeItemImagesInput = Schema.Struct({
  itemId: VibeItemId,
});
export type VibeItemImagesInput = typeof VibeItemImagesInput.Type;

export const VibeItemImage = Schema.Struct({
  /** Omitted for ordinary tool-result screenshots. */
  source: Schema.optional(Schema.Literal("display_image")),
  /** Thread the image was produced in: the worker chat or a reviewer chat. */
  threadId: ThreadId,
  attachmentId: TrimmedNonEmptyString,
  title: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type VibeItemImage = typeof VibeItemImage.Type;

export const VibeItemImagesResult = Schema.Struct({
  images: Schema.Array(VibeItemImage),
});
export type VibeItemImagesResult = typeof VibeItemImagesResult.Type;

/** An `[owner]` acceptance criterion and, once given, its attestation for the reviewed commit. */
export const VibeOwnerCriterion = Schema.Struct({
  criterion: VibeCriterionId,
  text: Schema.String.check(Schema.isMaxLength(VIBE_OWNER_CRITERION_TEXT_MAX_LENGTH)),
  attestation: Schema.NullOr(VibeOwnerAttestation),
});
export type VibeOwnerCriterion = typeof VibeOwnerCriterion.Type;

const VibeOwnerCriteria = Schema.Array(VibeOwnerCriterion).check(
  Schema.isMaxLength(VIBE_MAX_REVIEW_CHECKS),
);

export const VibeItemDetailResult = Schema.Struct({
  item: VibeItem,
  notes: Schema.Array(VibeNote),
  reviews: Schema.Array(VibeReview),
  /** The brief's `[owner]` criteria, with attestations that hold for the latest valid review. */
  ownerCriteria: Schema.optionalKey(VibeOwnerCriteria),
});
export type VibeItemDetailResult = typeof VibeItemDetailResult.Type;

/** The owner attests one `[owner]` criterion of an item waiting on owner attestation. */
export const VibeItemAttestInput = Schema.Struct({
  itemId: VibeItemId,
  criterion: VibeCriterionId,
  note: TrimmedNonEmptyString.check(Schema.isMaxLength(VIBE_OWNER_ATTESTATION_NOTE_MAX_LENGTH)),
});
export type VibeItemAttestInput = typeof VibeItemAttestInput.Type;

export const VibeItemAttestResult = Schema.Struct({
  item: VibeItem,
  ownerCriteria: VibeOwnerCriteria,
});
export type VibeItemAttestResult = typeof VibeItemAttestResult.Type;

export const VibeClearDoneInput = Schema.Struct({
  projectId: ProjectId,
  /** When set, only deletes done items completed more than this many days ago. */
  olderThanDays: Schema.optional(NonNegativeInt),
});
export type VibeClearDoneInput = typeof VibeClearDoneInput.Type;

export const VibeClearDoneResult = Schema.Struct({
  deletedCount: NonNegativeInt,
});
export type VibeClearDoneResult = typeof VibeClearDoneResult.Type;

export const VibeKeptWorktreeReason = Schema.Literals([
  "uncommitted-changes",
  "unmerged-commits",
  "unregistered",
  "remove-failed",
]);
export type VibeKeptWorktreeReason = typeof VibeKeptWorktreeReason.Type;

export const VIBE_KNOWN_KEPT_WORKTREE_CAUSES = [
  /** The owner switched Keep worktree on. */
  "keep-worktree",
  /** A sparse checkout or hidden index flags, whoever set them. */
  "git-flags",
  /** Submodules, an unfinished merge or rebase, or recovery data. */
  "git-state",
  "git-lock",
  "sensitive-files",
  /** Commits that are not on the target branch, such as ones added after landing. */
  "unlanded-commits",
  "local-changes",
  /** Git does not list the folder, or something else is checked out in it. */
  "unrecognized-folder",
  /** The drive or folder that held it is away. */
  "folder-unavailable",
  /** It moved or was busy while being checked. The next pass looks again. */
  "rechecking",
  /** A queued or running deploy. */
  "deploy",
  /** A failed deploy that has not been retried or abandoned. */
  "failed-deploy",
  "background-job",
  /** One of the ticket's own chats, which close by themselves. */
  "helper-chat",
  /** Any other chat that is open in the folder. */
  "chat",
  /** Finished without a recorded merge, so nothing shows that its work landed. */
  "no-merge-record",
  /** The server could not tell. */
  "unknown",
] as const;
export type VibeKnownKeptWorktreeCause = (typeof VIBE_KNOWN_KEPT_WORKTREE_CAUSES)[number];
export type VibeKeptWorktreeCause = VibeKnownKeptWorktreeCause | (string & {});

/**
 * What keeps a finished worktree on disk, in more detail than
 * `VibeKeptWorktreeReason`. Any string decodes, so a newer server can add one.
 */
export const VibeKeptWorktreeCause: Schema.Codec<VibeKeptWorktreeCause, string> = Schema.String;

export const VibeKeptWorktreeDetail = Schema.Struct({
  keepWorktree: Schema.optionalKey(Schema.Boolean),
  deletedCheckoutId: Schema.optionalKey(TrimmedNonEmptyString),
  /** Present only when the checkout still matches a recorded item deletion or reset. */
  deletedItemId: Schema.optionalKey(VibeItemId),
  /** Left over from a reset: `deletedItemId` names an item that still exists. */
  leftByReset: Schema.optionalKey(Schema.Boolean),
  /** False for incomplete metadata or an unsafe checkout. */
  discardable: Schema.optionalKey(Schema.Boolean),
  /** Fingerprint of the checkout and losses presented for confirmation. */
  discardToken: Schema.optionalKey(Schema.String),
  ignoredFileCount: Schema.optionalKey(NonNegativeInt),
  itemId: Schema.NullOr(VibeItemId),
  title: Schema.NullOr(Schema.String),
  worktreePath: Schema.String,
  branch: Schema.NullOr(Schema.String),
  mergedCommit: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(VibeKeptWorktreeReason),
  /** Omitted for a checkout that cleanup can remove, and by older servers. */
  cause: Schema.optionalKey(VibeKeptWorktreeCause),
  detail: Schema.String,
  /** Whether this worktree is clean and safe for automatic removal right now. */
  removableCleanly: Schema.Boolean,
  /** Bounded sample of modified/untracked relative paths for quick inspection. */
  dirtyFiles: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Total number of modified/untracked entries reported by Git status (may exceed `dirtyFiles.length`). */
  dirtyFileCount: Schema.optionalKey(NonNegativeInt),
});
export type VibeKeptWorktreeDetail = typeof VibeKeptWorktreeDetail.Type;

export const VibeWorktreeRetentionInput = Schema.Struct({
  projectId: ProjectId,
  itemId: VibeItemId,
  keep: Schema.Boolean,
  deletedCheckoutId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type VibeWorktreeRetentionInput = typeof VibeWorktreeRetentionInput.Type;

export const VibeCleanupStorageInput = Schema.Struct({
  measureUsage: Schema.optionalKey(Schema.Boolean),
  /** Narrow a clean removal to this inspected path. Never authorizes a discard. */
  onlyCleanPath: Schema.optionalKey(TrimmedNonEmptyString),
  projectId: ProjectId,
  /** When true, inspects kept worktrees without mutating disk or database state. */
  dryRun: Schema.optionalKey(Schema.Boolean),
  /**
   * Explicit Done item IDs whose kept worktrees the user has confirmed discarding
   * even if they contain uncommitted or unmerged changes. Active/in-flight or
   * deploy-held items are never eligible.
   */
  forceRemoveItemIds: Schema.optionalKey(Schema.Array(VibeItemId)),
  /** Each requested discard must still match a token from the inspected rows. */
  discardTokens: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Explicit orphaned Vibe worktree paths (under the repository's managed worktrees
   * directory) that the user has confirmed discarding. Active and deploy-held
   * worktrees are never eligible.
   */
  forceRemovePaths: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type VibeCleanupStorageInput = typeof VibeCleanupStorageInput.Type;

export const VibeStorageCleanupResult = Schema.Struct({
  usage: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        worktreePath: Schema.String,
        /** The item whose current checkout this is. */
        itemId: Schema.optionalKey(VibeItemId),
        title: Schema.NullOr(Schema.String),
        bytes: Schema.NullOr(NonNegativeInt),
        /** See `VibeItem.worktreePrivateBytes`. */
        privateBytes: Schema.optionalKey(NonNegativeInt),
        state: Schema.Literals(["protected", "clean", "review", "unverified"]),
        /** Set for finished tickets' checkouts that cleanup skips. */
        cause: Schema.optionalKey(VibeKeptWorktreeCause),
        /** The open chat that holds it, for the `chat` cause. */
        chatTitle: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  usageTruncated: Schema.optionalKey(Schema.Boolean),
  freeBytes: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  removedWorktrees: NonNegativeInt,
  removedBranches: NonNegativeInt,
  keptWorktrees: NonNegativeInt,
  notes: Schema.Array(Schema.String),
  /** Number of remaining kept Done worktrees that can be auto-removed safely. */
  cleanRemovableCount: Schema.optionalKey(NonNegativeInt),
  /** Structured inspection details for remaining kept Done worktrees. */
  keptDetails: Schema.optionalKey(Schema.Array(VibeKeptWorktreeDetail)),
});
export type VibeStorageCleanupResult = typeof VibeStorageCleanupResult.Type;

// ---------------------------------------------------------------------------
// Release inspection & shipping
// ---------------------------------------------------------------------------

export const VibeReleaseFileStatus = Schema.Literals([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "other",
]);
export type VibeReleaseFileStatus = typeof VibeReleaseFileStatus.Type;

export const VibeReleaseChangedFile = Schema.Struct({
  path: Schema.String,
  status: VibeReleaseFileStatus,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
});
export type VibeReleaseChangedFile = typeof VibeReleaseChangedFile.Type;

export const VibeReleaseCommit = Schema.Struct({
  hash: Schema.String,
  shortHash: Schema.String,
  subject: Schema.String,
  authoredAt: Schema.String,
});
export type VibeReleaseCommit = typeof VibeReleaseCommit.Type;

export const VibeReleaseMergeStatus = Schema.Literals(["clean", "conflict", "unknown"]);
export type VibeReleaseMergeStatus = typeof VibeReleaseMergeStatus.Type;

export const VibeReleasePreviewItem = Schema.Struct({
  repositoryRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  itemId: VibeItemId,
  title: TrimmedNonEmptyString,
  status: VibeItemStatus,
  itemType: Schema.NullOr(VibeItemType),
  priority: Schema.NullOr(VibeItemPriority),
  tags: Schema.Array(VibeTag),
  branch: Schema.NullOr(Schema.String),
  baseBranch: Schema.NullOr(Schema.String),
  lowestGrade: Schema.NullOr(VibeGrade),
  reviewSummary: Schema.NullOr(Schema.String),
  /** True when this ticket has per-ticket skip-review enabled. Omitted when off. */
  skipReview: Schema.optionalKey(Schema.Boolean),
  releaseApprovedAt: Schema.NullOr(IsoDateTime),
  commits: Schema.Array(VibeReleaseCommit),
  files: Schema.Array(VibeReleaseChangedFile),
  totalAdditions: NonNegativeInt,
  totalDeletions: NonNegativeInt,
  diff: Schema.String,
  diffTruncated: Schema.Boolean,
  mergeStatus: VibeReleaseMergeStatus,
  /** The tickets this one ships together with. */
  mergeGroup: Schema.optionalKey(VibeMergeGroup),
  conflictFiles: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type VibeReleasePreviewItem = typeof VibeReleasePreviewItem.Type;

export const VibeReleasePreviewInput = Schema.Struct({
  projectId: ProjectId,
  releaseId: Schema.optionalKey(VibeReleaseId),
});

export const VibeReleasePreviewResult = Schema.Struct({
  ...VibeRepositoryFields,
  boardUpdatedAt: Schema.optionalKey(IsoDateTime),
  repositorySuggestions: Schema.optionalKey(Schema.Array(Schema.String)),
  stagedInOtherRepositories: Schema.optionalKey(NonNegativeInt),
  projectId: ProjectId,
  usesWorktrees: Schema.Boolean,
  baseBranch: Schema.NullOr(Schema.String),
  /** Effective merge target branch (`board.targetBranch ?? baseBranch`). */
  targetBranch: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Non-vibe local branches available for target selection. */
  availableBranches: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  releaseApproval: VibeReleaseApprovalMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(VIBE_DEFAULT_RELEASE_APPROVAL)),
  ),
  autoReleaseReview: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  fastRelease: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deployRequiredResources: Schema.optionalKey(
    Schema.Array(VibeResourceEstimate).check(Schema.isMaxLength(VIBE_MAX_HOST_RESOURCES)),
  ),
  deployQueuePolicy: VibeDeployQueuePolicy.pipe(
    Schema.withDecodingDefault(Effect.succeed("every" as const)),
  ),
  autoDeploySettleMinutes: VibeAutoDeploySettleMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** Pre-install drain bound in minutes; `0` (default) deploys without waiting. */
  preInstallDrainMinutes: VibePreInstallDrainMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** Connected computers the deploy also installs on. Absent on older servers. */
  deployAlsoInstallsOn: Schema.optionalKey(VibeDeployComputers),
  /** Computers connected to this one right now, to choose from. Absent on older servers. */
  connectedComputers: Schema.optionalKey(Schema.Array(RelayedEnvironment)),
  /** Whether a shipped release deploys only on manual trigger (default) or automatically. */
  deployMode: VibeDeployMode.pipe(Schema.withDecodingDefault(Effect.succeed("manual" as const))),
  deployWorkflowFiles: Schema.Array(VibeDeployWorkflowFile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  deployPrompt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  deployModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  fastDeploy: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  stagedItems: Schema.Array(VibeReleasePreviewItem),
  shippingItems: Schema.Array(VibeReleasePreviewItem),
  /** Staged tickets whose merge is held on purpose, so they do not ship. Absent on older servers. */
  heldItems: Schema.optionalKey(Schema.Array(VibeMergeHeldItem)),
  /** Staged tickets that wait for the rest of their merge group. Absent on older servers. */
  groupedItems: Schema.optionalKey(Schema.Array(VibeMergeGroupedItem)),
  /** Files modified by more than one staged/shipping item (auto-conflict resolution handles overlaps). */
  overlappingFiles: Schema.Array(Schema.String),
  totalFiles: NonNegativeInt,
  totalAdditions: NonNegativeInt,
  totalDeletions: NonNegativeInt,
  recentReleases: Schema.Array(VibeReleaseHistoryEntry),
  focusedRelease: Schema.optionalKey(Schema.NullOr(VibeReleaseHistoryEntry)),
});
export type VibeReleasePreviewResult = typeof VibeReleasePreviewResult.Type;

export const VibeReleaseShipInput = Schema.Struct({
  projectId: ProjectId,
  repositoryRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * When omitted, approves and ships every item currently staged in `ready-to-release`.
   * Tickets whose merge is held are left out either way and reported in the result.
   * Naming only part of a merge group is refused.
   */
  itemIds: Schema.optional(Schema.Array(VibeItemId)),
  /** Optional explicit target branch override for this release. */
  targetBranch: Schema.optional(TrimmedNonEmptyString),
  /** Optional explicit release version badge (otherwise determined by the Release Agent). */
  releaseVersion: Schema.optional(TrimmedNonEmptyString),
});
export type VibeReleaseShipInput = typeof VibeReleaseShipInput.Type;

export const VibeReleaseShipResult = Schema.Struct({
  releaseId: VibeReleaseId,
  shippedCount: NonNegativeInt,
  /** Staged tickets left out because their merge is held. Absent when there were none. */
  heldItems: Schema.optionalKey(Schema.Array(VibeMergeHeldItem)),
  /** Staged tickets left out because their merge group is not ready. Absent when there were none. */
  groupedItems: Schema.optionalKey(Schema.Array(VibeMergeGroupedItem)),
});
export type VibeReleaseShipResult = typeof VibeReleaseShipResult.Type;

export const VibeReleaseRejectInput = Schema.Struct({
  itemId: VibeItemId,
  feedback: Schema.optional(Schema.String.check(Schema.isMaxLength(VIBE_FINDINGS_MAX_LENGTH))),
});
export type VibeReleaseRejectInput = typeof VibeReleaseRejectInput.Type;

export const VibeReleaseDeployInput = Schema.Union([
  Schema.Struct({
    releaseId: VibeReleaseId,
    cancelPending: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ projectId: ProjectId, workspaceRoot: Schema.optionalKey(Schema.String) }),
]);
export type VibeReleaseDeployInput = typeof VibeReleaseDeployInput.Type;

export const VibeReleaseAcknowledgeDeployFailureInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  releaseId: VibeReleaseId,
  /** Identify the failed attempt shown to the caller. */
  deployCompletedAt: Schema.NullOr(IsoDateTime),
  deployThreadId: Schema.NullOr(ThreadId),
});
export type VibeReleaseAcknowledgeDeployFailureInput =
  typeof VibeReleaseAcknowledgeDeployFailureInput.Type;

/** Records a deploy that was marked failed as deployed, because its release is live. */
export const VibeReleaseMarkDeployedInput = Schema.Struct({
  ...VibeReleaseAcknowledgeDeployFailureInput.fields,
  note: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH))),
  ),
});
export type VibeReleaseMarkDeployedInput = typeof VibeReleaseMarkDeployedInput.Type;

export const VibeResumePausedDeployInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  releaseId: VibeReleaseId,
  expectedPausedAt: Schema.optionalKey(IsoDateTime),
});
export type VibeResumePausedDeployInput = typeof VibeResumePausedDeployInput.Type;

export const VibeStopPausedDeployMode = Schema.Literals(["abandon", "fail"]);
export type VibeStopPausedDeployMode = typeof VibeStopPausedDeployMode.Type;

export const VibeStopPausedDeployInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  releaseId: VibeReleaseId,
  expectedPausedAt: Schema.optionalKey(IsoDateTime),
  mode: Schema.optionalKey(VibeStopPausedDeployMode),
  note: Schema.optionalKey(
    Schema.NullOr(Schema.String.check(Schema.isMaxLength(VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH))),
  ),
});
export type VibeStopPausedDeployInput = typeof VibeStopPausedDeployInput.Type;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class VibeNotFoundError extends Schema.TaggedErrorClass<VibeNotFoundError>()(
  "VibeNotFoundError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export class VibeInvalidRequestError extends Schema.TaggedErrorClass<VibeInvalidRequestError>()(
  "VibeInvalidRequestError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export class VibeOperationError extends Schema.TaggedErrorClass<VibeOperationError>()(
  "VibeOperationError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message() {
    return `${this.operation} failed: ${this.detail}`;
  }
}

export class VibeReviewerEditStaleError extends Schema.TaggedErrorClass<VibeReviewerEditStaleError>()(
  "VibeReviewerEditStaleError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export const VibeError = Schema.Union([
  VibeNotFoundError,
  VibeInvalidRequestError,
  VibeOperationError,
  VibeReviewerEditStaleError,
]);
export type VibeError = typeof VibeError.Type;

// ---------------------------------------------------------------------------
// Thread and message ids the loop mints
// ---------------------------------------------------------------------------

export const VIBE_WORKER_THREAD_ID_PREFIX = "vibe-item:";
export const VIBE_ADVISOR_THREAD_ID_PREFIX = "vibe-advisor:";
export const VIBE_REVIEW_THREAD_ID_PREFIX = "vibe-review:";
export const VIBE_RELEASE_THREAD_ID_PREFIX = "vibe-release:";
export const VIBE_DEPLOY_THREAD_ID_PREFIX = "vibe-deploy:";
export const VIBE_INTAKE_THREAD_ID_PREFIX = "vibe-intake:";
export const VIBE_TAG_THREAD_ID_PREFIX = "vibe-tag:";
export const VIBE_STEER_THREAD_ID_PREFIX = "vibe-steer:";
/** Canonical titles for reusable project-scoped Vibe auto chats. */
export const VIBE_STEER_THREAD_TITLE = "Steering chat";
export const VIBE_INTAKE_THREAD_TITLE = "Auto-route chat";
export const VIBE_DEPLOY_THREAD_TITLE = "Deploy chat";
/** Message-id prefix of every prompt the Vibe loop sends. */
export const VIBE_PROMPT_MESSAGE_ID_PREFIX = "vibe:";

export const isVibeWorkerThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_WORKER_THREAD_ID_PREFIX);
export const isVibeAdvisorThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_ADVISOR_THREAD_ID_PREFIX);
export const isVibeReviewThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_REVIEW_THREAD_ID_PREFIX);
export const isVibeReleaseThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_RELEASE_THREAD_ID_PREFIX);
export const isVibeDeployThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_DEPLOY_THREAD_ID_PREFIX);
export const isVibeIntakeThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_INTAKE_THREAD_ID_PREFIX);
export const isVibeTagThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_TAG_THREAD_ID_PREFIX);
export const isVibeSteerThreadId = (threadId: string): boolean =>
  threadId.startsWith(VIBE_STEER_THREAD_ID_PREFIX);
export const isVibeThreadId = (threadId: string): boolean =>
  isVibeWorkerThreadId(threadId) ||
  isVibeAdvisorThreadId(threadId) ||
  isVibeReviewThreadId(threadId) ||
  isVibeReleaseThreadId(threadId) ||
  isVibeDeployThreadId(threadId) ||
  isVibeIntakeThreadId(threadId) ||
  isVibeTagThreadId(threadId) ||
  isVibeSteerThreadId(threadId);
/** Chats the Vibe scheduler runs for an item or release, as opposed to steering, intake and tag chats. */
export const isVibeBackgroundThreadId = (threadId: string): boolean =>
  isVibeWorkerThreadId(threadId) ||
  isVibeAdvisorThreadId(threadId) ||
  isVibeReviewThreadId(threadId) ||
  isVibeReleaseThreadId(threadId) ||
  isVibeDeployThreadId(threadId);
export const isVibeReadOnlyThreadId = (threadId: string): boolean =>
  isVibeAdvisorThreadId(threadId) ||
  isVibeReviewThreadId(threadId) ||
  isVibeReleaseThreadId(threadId) ||
  isVibeIntakeThreadId(threadId) ||
  isVibeTagThreadId(threadId) ||
  isVibeSteerThreadId(threadId);
export const isVibePromptMessageId = (messageId: string): boolean =>
  messageId.startsWith(VIBE_PROMPT_MESSAGE_ID_PREFIX);
