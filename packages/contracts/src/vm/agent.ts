import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { OPENAI_LIVE_VOICES } from "../orchestratorLive.ts";
import { XAI_REALTIME_VOICES } from "../orchestratorVoice.ts";

/**
 * Reserved project that owns every agent's dedicated chat thread. Like the
 * orchestrator's reserved project, it is hidden from the normal project/thread
 * lists — agents surface only in their own sidebar section.
 */
export const AGENTS_PROJECT_ID = ProjectId.make("solla-agents");
export const AGENTS_PROJECT_NAME = "Agents";

/**
 * Reserved id prefix for Agent Builder chats.
 *
 * A builder chat is an ordinary thread in the hidden agents project whose id
 * carries this prefix. The prefix is what grants the thread the agent_builder
 * tool — identity in the id, like delegation-worker threads — so no schema or
 * table changes are needed to mark one.
 */
export const AGENT_BUILDER_THREAD_PREFIX = "agent-builder:";

/**
 * The singleton Agent Builder chat.
 *
 * One persistent thread — like the orchestrator — that the Agents section's
 * build button opens. It carries the builder prefix, so the capability grant
 * needs no extra rule, and its fixed id is what the decider's delete/archive
 * guards protect (a soft-deleted row would burn the reserved id forever).
 */
export const AGENT_BUILDER_THREAD_ID = ThreadId.make("agent-builder:primary");
export const AGENT_BUILDER_THREAD_TITLE = "Agent Builder";

/**
 * The Agent Stack: named autonomous agents that each own a persistent local
 * virtual machine (full desktop + browser) they control with full permissions.
 *
 * Agents are a first-class feature, deliberately NOT modeled as threads. An
 * agent's identity is its unique {@link VmAgentName}; a normalized
 * {@link VmAgentHandle} is what `@mentions` in chat resolve against.
 */

/** Branded stable id. Server-allocated, opaque to clients. */
export const VmAgentId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("VmAgentId"),
);
export type VmAgentId = typeof VmAgentId.Type;

/** Branded id of the underlying VM in the hypervisor. */
export const VmId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(Schema.brand("VmId"));
export type VmId = typeof VmId.Type;

/**
 * Display name. Unique (case-insensitively) across agents. This is the agent's
 * identity the user types and reads.
 */
export const VmAgentName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type VmAgentName = typeof VmAgentName.Type;

/**
 * Mention handle: derived from the initial name and stable across display-name
 * changes. Routes `@handle` deliveries in chat threads. Letters, digits, hyphen only.
 */
export const VmAgentHandle = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/),
);
export type VmAgentHandle = typeof VmAgentHandle.Type;

export const VmAgentStatus = Schema.Literals([
  "provisioning",
  "stopped",
  "starting",
  "running",
  "stopping",
  "failed",
]);
export type VmAgentStatus = typeof VmAgentStatus.Type;

/**
 * Historical takeover flag from the VM era, retained for row compatibility.
 * Always "agent" for new rows; nothing flips it any more.
 */
export const VmControlMode = Schema.Literals(["agent", "user"]);
export type VmControlMode = typeof VmControlMode.Type;

/**
 * Outlined, uncoloured glyphs an agent can wear in the sidebar and header —
 * the monochrome equivalent of an emoji. Names are lucide icon ids; the web
 * client maps them onto components statically, so the set is closed here and
 * the AI that creates or first runs an agent picks from it.
 */
export const VM_AGENT_ICONS = [
  "anchor",
  "atom",
  "bike",
  "book-open",
  "bot",
  "brain",
  "briefcase",
  "bug",
  "calculator",
  "calendar",
  "camera",
  "car",
  "chart-line",
  "clapperboard",
  "cloud",
  "code",
  "coffee",
  "compass",
  "cpu",
  "database",
  "dna",
  "dumbbell",
  "eye",
  "feather",
  "film",
  "flame",
  "flask-conical",
  "gamepad-2",
  "gem",
  "globe",
  "graduation-cap",
  "hammer",
  "headphones",
  "heart-pulse",
  "house",
  "image",
  "key-round",
  "landmark",
  "languages",
  "leaf",
  "lightbulb",
  "mail",
  "map",
  "megaphone",
  "mic",
  "monitor",
  "music",
  "newspaper",
  "package",
  "palette",
  "paw-print",
  "pencil-ruler",
  "phone",
  "piggy-bank",
  "plane",
  "radio",
  "rocket",
  "scale",
  "scissors",
  "search",
  "shield",
  "shopping-cart",
  "sparkles",
  "stethoscope",
  "sun",
  "telescope",
  "terminal",
  "trophy",
  "truck",
  "umbrella",
  "user-round",
  "wand-2",
  "wrench",
  "zap",
] as const;
export const VmAgentIcon = Schema.Literals(VM_AGENT_ICONS);
export type VmAgentIcon = typeof VmAgentIcon.Type;

export const VmAgent = Schema.Struct({
  vmAgentId: VmAgentId,
  name: VmAgentName,
  handle: VmAgentHandle,
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  /** Legacy glyph selection, retained for older clients. */
  icon: Schema.NullOr(VmAgentIcon),
  /** Stable automatic character color. Optional for older environments. */
  avatarColor: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  /**
   * The GPT-Live voice chosen for the agent's calls; null (or absent, from
   * older environments) gives it one from its character. A plain string, so a
   * voice this client does not know never fails the agent list.
   */
  voice: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
  vmId: VmId,
  /** The agent's dedicated single chat thread (null only if creation failed). */
  threadId: Schema.NullOr(ThreadId),
  status: VmAgentStatus,
  controlMode: VmControlMode,
  /** vmnet-assigned guest IP once the VM is up; null while down/booting. */
  guestIp: Schema.NullOr(TrimmedNonEmptyString),
  /** Last failure message when `status === "failed"`. */
  lastError: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type VmAgent = typeof VmAgent.Type;

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export const VmAgentCreateInput = Schema.Struct({
  name: VmAgentName,
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
  /** Optional at creation; the agent's first run picks one when absent. */
  icon: Schema.optional(VmAgentIcon),
  /**
   * The character to wear, as an `avatarColor` index. Taken when no other
   * agent wears it; otherwise the server assigns the next free one.
   */
  avatarColor: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(9_999)),
  ),
});
export type VmAgentCreateInput = Schema.Codec.Encoded<typeof VmAgentCreateInput>;

export const VmAgentRef = Schema.Struct({
  vmAgentId: VmAgentId,
});
export type VmAgentRef = Schema.Codec.Encoded<typeof VmAgentRef>;

/** Changes the display name while retaining the agent's stable mention handle. */
export const VmAgentRenameInput = Schema.Struct({
  vmAgentId: VmAgentId,
  name: VmAgentName,
});
export type VmAgentRenameInput = Schema.Codec.Encoded<typeof VmAgentRenameInput>;

/**
 * Chooses the voice an agent speaks with on calls; null goes back to
 * automatic. A Grok voice puts its calls on Grok Voice.
 */
export const VmAgentVoiceSetInput = Schema.Struct({
  vmAgentId: VmAgentId,
  voice: Schema.NullOr(Schema.Literals([...OPENAI_LIVE_VOICES, ...XAI_REALTIME_VOICES])),
});
export type VmAgentVoiceSetInput = Schema.Codec.Encoded<typeof VmAgentVoiceSetInput>;

/** The editable root instructions for one agent; CLAUDE.md imports this file. */
export const VmAgentRules = Schema.Struct({
  vmAgentId: VmAgentId,
  fileName: Schema.Literal("AGENTS.md"),
  content: Schema.String.check(Schema.isMaxLength(100_000)),
  exists: Schema.Boolean,
});
export type VmAgentRules = typeof VmAgentRules.Type;

export const VmAgentRulesUpdateInput = Schema.Struct({
  vmAgentId: VmAgentId,
  content: Schema.String.check(Schema.isMaxLength(100_000)),
});
export type VmAgentRulesUpdateInput = Schema.Codec.Encoded<typeof VmAgentRulesUpdateInput>;

export const VmAgentListResult = Schema.Struct({
  agents: Schema.Array(VmAgent),
});
export type VmAgentListResult = typeof VmAgentListResult.Type;

// ---------------------------------------------------------------------------
// Registry stream (list view stays live without polling)
// ---------------------------------------------------------------------------

const VmAgentSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  agents: Schema.Array(VmAgent),
});

const VmAgentUpsertEvent = Schema.Struct({
  type: Schema.Literal("upsert"),
  agent: VmAgent,
});

const VmAgentRemoveEvent = Schema.Struct({
  type: Schema.Literal("remove"),
  vmAgentId: VmAgentId,
});

export const VmAgentResyncRequiredEvent = Schema.Struct({
  type: Schema.Literal("resync-required"),
  reason: Schema.Literal("slow-consumer"),
});
export type VmAgentResyncRequiredEvent = typeof VmAgentResyncRequiredEvent.Type;

export const VmAgentStreamEvent = Schema.Union([
  VmAgentSnapshotEvent,
  VmAgentUpsertEvent,
  VmAgentRemoveEvent,
]);
export type VmAgentStreamEvent = typeof VmAgentStreamEvent.Type;

export const VmAgentStreamItem = Schema.Union([VmAgentStreamEvent, VmAgentResyncRequiredEvent]);
export type VmAgentStreamItem = typeof VmAgentStreamItem.Type;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class VmAgentNameConflictError extends Schema.TaggedErrorClass<VmAgentNameConflictError>()(
  "VmAgentNameConflictError",
  {
    name: Schema.String,
    handle: Schema.String,
  },
) {
  override get message() {
    return `Agent name "${this.name}" or mention handle @${this.handle} is already in use`;
  }
}

export class VmAgentInvalidNameError extends Schema.TaggedErrorClass<VmAgentInvalidNameError>()(
  "VmAgentInvalidNameError",
  { name: Schema.String },
) {
  override get message() {
    return "Agent names must contain 1–64 characters after trimming spaces.";
  }
}

export class VmAgentNotFoundError extends Schema.TaggedErrorClass<VmAgentNotFoundError>()(
  "VmAgentNotFoundError",
  {
    vmAgentId: Schema.String,
  },
) {
  override get message() {
    return `Unknown agent: ${this.vmAgentId}`;
  }
}

export const VmAgentError = Schema.Union([
  VmAgentNameConflictError,
  VmAgentInvalidNameError,
  VmAgentNotFoundError,
]);
export type VmAgentError = typeof VmAgentError.Type;
