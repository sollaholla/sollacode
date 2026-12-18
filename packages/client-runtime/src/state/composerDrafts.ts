import {
  ModelSelection as ModelSelectionSchema,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ProviderInteractionMode as ProviderInteractionModeSchema,
  RuntimeMode as RuntimeModeSchema,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const COMPOSER_DRAFTS_SCHEMA_VERSION = 1;

export interface ComposerDraftAttachmentLike {
  readonly id: string;
}

export const ComposerDraftImageAttachmentSchema = Schema.Struct({
  id: Schema.String,
  previewUri: Schema.String,
  type: Schema.Literal("image"),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  dataUrl: Schema.String,
});
export type ComposerDraftImageAttachment = typeof ComposerDraftImageAttachmentSchema.Type;

export const ComposerDraftWorkspaceSelectionSchema = Schema.Struct({
  mode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
});

export interface ComposerDraftWorkspaceSelection {
  readonly mode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean | undefined;
}

export interface ComposerDraft<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
> {
  readonly text: string;
  readonly attachments: ReadonlyArray<TAttachment>;
  readonly importedShareIds?: ReadonlyArray<string> | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly workspaceSelection?: ComposerDraftWorkspaceSelection | undefined;
}

export interface ComposerDraftContent<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
> {
  readonly text: string;
  readonly attachments: ReadonlyArray<TAttachment>;
  readonly sourceShareId?: string | undefined;
}

export type ComposerDraftSettingsUpdate = Pick<
  ComposerDraft,
  "modelSelection" | "runtimeMode" | "interactionMode" | "workspaceSelection"
>;

export const ComposerDraftSchema = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(ComposerDraftImageAttachmentSchema),
  importedShareIds: Schema.optional(Schema.Array(Schema.String)),
  modelSelection: Schema.optional(ModelSelectionSchema),
  runtimeMode: Schema.optional(RuntimeModeSchema),
  interactionMode: Schema.optional(ProviderInteractionModeSchema),
  workspaceSelection: Schema.optional(ComposerDraftWorkspaceSelectionSchema),
});

export const PersistedComposerDraftsSchema = Schema.Struct({
  schemaVersion: Schema.Literal(COMPOSER_DRAFTS_SCHEMA_VERSION),
  drafts: Schema.Record(Schema.String, ComposerDraftSchema),
});

const decodePersistedComposerDraftsDocument = Schema.decodeUnknownSync(
  PersistedComposerDraftsSchema,
);

export const EMPTY_COMPOSER_DRAFT: ComposerDraft<never> = Object.freeze({
  text: "",
  attachments: [],
});

export function normalizeComposerDraft<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(draft: ComposerDraft<TAttachment> | undefined): ComposerDraft<TAttachment> {
  if (!draft) {
    return EMPTY_COMPOSER_DRAFT as ComposerDraft<TAttachment>;
  }
  return {
    ...draft,
    text: draft.text,
    attachments: draft.attachments,
  };
}

export function isComposerDraftEmpty<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(draft: ComposerDraft<TAttachment>): boolean {
  return (
    draft.text.length === 0 &&
    draft.attachments.length === 0 &&
    draft.modelSelection === undefined &&
    draft.runtimeMode === undefined &&
    draft.interactionMode === undefined &&
    draft.workspaceSelection === undefined
  );
}

/** Strips empty drafts so persisted payloads stay compact. */
export function compactComposerDrafts<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  drafts: Readonly<Record<string, ComposerDraft<TAttachment>>>,
): Record<string, ComposerDraft<TAttachment>> {
  return Object.fromEntries(
    Object.entries(drafts).filter(([, draft]) => !isComposerDraftEmpty(draft)),
  );
}

export function decodePersistedComposerDrafts(value: unknown): Record<string, ComposerDraft> {
  const parsed = decodePersistedComposerDraftsDocument(value);
  return compactComposerDrafts(parsed.drafts);
}

export function createPersistedComposerDraftsDocument(
  drafts: Readonly<Record<string, ComposerDraft>>,
): {
  readonly schemaVersion: typeof COMPOSER_DRAFTS_SCHEMA_VERSION;
  readonly drafts: Record<string, ComposerDraft>;
} {
  return {
    schemaVersion: COMPOSER_DRAFTS_SCHEMA_VERSION,
    drafts: compactComposerDrafts(drafts),
  };
}

/** Merges cold-start persisted drafts underneath any fresher in-memory edits. */
export function hydrateComposerDraftsState<
  TPersisted extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
  TCurrent extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  persistedDrafts: Readonly<Record<string, ComposerDraft<TPersisted>>>,
  currentDrafts: Readonly<Record<string, ComposerDraft<TCurrent>>>,
): Record<string, ComposerDraft<TPersisted | TCurrent>> {
  if (Object.keys(persistedDrafts).length === 0) {
    return currentDrafts as Record<string, ComposerDraft<TPersisted | TCurrent>>;
  }
  return {
    ...persistedDrafts,
    ...currentDrafts,
  };
}

function writeDraftOrDeleteIfEmpty<TAttachment extends ComposerDraftAttachmentLike>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  draft: ComposerDraft<TAttachment>,
): Record<string, ComposerDraft<TAttachment>> {
  if (isComposerDraftEmpty(draft)) {
    if (current[draftKey] === undefined) {
      return current as Record<string, ComposerDraft<TAttachment>>;
    }
    const next = { ...current };
    delete next[draftKey];
    return next;
  }
  return {
    ...current,
    [draftKey]: draft,
  };
}

export function setComposerDraftTextState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  value: string,
): Record<string, ComposerDraft<TAttachment>> {
  const draft: ComposerDraft<TAttachment> = {
    ...normalizeComposerDraft(current[draftKey]),
    text: value,
  };
  return writeDraftOrDeleteIfEmpty(current, draftKey, draft);
}

export function appendComposerDraftTextState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  value: string,
): Record<string, ComposerDraft<TAttachment>> {
  const existing = normalizeComposerDraft(current[draftKey]);
  return {
    ...current,
    [draftKey]: {
      ...existing,
      text: `${existing.text}${value}`,
    },
  };
}

/** Appends a block of text (such as a review comment) separated by a blank line when needed. */
export function appendComposerDraftParagraphText(existing: string, incoming: string): string {
  const separator = existing.trim().length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
  return `${existing}${separator}${incoming}`;
}

/**
 * Merges incoming shared text onto existing draft text idempotently so retry
 * after an interrupted native handoff does not duplicate the shared note.
 */
export function mergeComposerDraftText(existing: string, incoming: string): string {
  if (incoming.length === 0) {
    return existing;
  }
  if (existing.length === 0) {
    return incoming;
  }
  if (existing === incoming || existing.endsWith(`\n\n${incoming}`)) {
    return existing;
  }
  return `${existing}\n\n${incoming}`;
}

export function appendComposerDraftAttachmentsState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  attachments: ReadonlyArray<NoInfer<TAttachment>>,
): Record<string, ComposerDraft<TAttachment>> {
  if (attachments.length === 0) {
    return current as Record<string, ComposerDraft<TAttachment>>;
  }
  const existing = normalizeComposerDraft(current[draftKey]);
  return {
    ...current,
    [draftKey]: {
      ...existing,
      attachments: [...existing.attachments, ...attachments],
    },
  };
}

export function replaceComposerDraftAttachmentsState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  attachments: ReadonlyArray<NoInfer<TAttachment>>,
): Record<string, ComposerDraft<TAttachment>> {
  const draft: ComposerDraft<TAttachment> = {
    ...normalizeComposerDraft(current[draftKey]),
    attachments,
  };
  return writeDraftOrDeleteIfEmpty(current, draftKey, draft);
}

export function removeComposerDraftAttachmentState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  attachmentId: string,
): Record<string, ComposerDraft<TAttachment>> {
  const existing = normalizeComposerDraft(current[draftKey]);
  const draft: ComposerDraft<TAttachment> = {
    ...existing,
    attachments: existing.attachments.filter((image) => image.id !== attachmentId),
  };
  return writeDraftOrDeleteIfEmpty(current, draftKey, draft);
}

export function updateComposerDraftSettingsState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  settings: Partial<ComposerDraftSettingsUpdate>,
): Record<string, ComposerDraft<TAttachment>> {
  const draft: ComposerDraft<TAttachment> = {
    ...normalizeComposerDraft(current[draftKey]),
    ...settings,
  };
  return writeDraftOrDeleteIfEmpty(current, draftKey, draft);
}

export function clearComposerDraftContentState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
): Record<string, ComposerDraft<TAttachment>> {
  const existing = current[draftKey];
  if (!existing) {
    return current as Record<string, ComposerDraft<TAttachment>>;
  }
  const { importedShareIds: _importedShareIds, ...retained } = existing;
  const draft: ComposerDraft<TAttachment> = {
    ...retained,
    text: "",
    attachments: [],
  };
  return writeDraftOrDeleteIfEmpty(current, draftKey, draft);
}

export function clearComposerDraftState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
): Record<string, ComposerDraft<TAttachment>> {
  if (!current[draftKey]) {
    return current as Record<string, ComposerDraft<TAttachment>>;
  }
  const next = { ...current };
  delete next[draftKey];
  return next;
}

export function restoreComposerDraftSnapshotState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  snapshot: ComposerDraft<NoInfer<TAttachment>>,
): Record<string, ComposerDraft<TAttachment>> {
  const next = { ...current };
  if (isComposerDraftEmpty(snapshot)) {
    delete next[draftKey];
  } else {
    next[draftKey] = snapshot;
  }
  return next;
}

export function mergeComposerDraftContentState<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  current: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  draftKey: string,
  content: ComposerDraftContent<NoInfer<TAttachment>>,
  maxAttachments: number = PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
): Record<string, ComposerDraft<TAttachment>> {
  const existing = normalizeComposerDraft(current[draftKey]);
  if (content.sourceShareId && existing.importedShareIds?.includes(content.sourceShareId)) {
    return current as Record<string, ComposerDraft<TAttachment>>;
  }
  const attachmentIds = new Set(existing.attachments.map((attachment) => attachment.id));
  const incomingAttachments = content.attachments.filter((attachment) => {
    if (attachmentIds.has(attachment.id)) {
      return false;
    }
    attachmentIds.add(attachment.id);
    return true;
  });
  const attachments = [...existing.attachments, ...incomingAttachments].slice(0, maxAttachments);
  const text = mergeComposerDraftText(existing.text, content.text);
  const importedShareIds = content.sourceShareId
    ? [...(existing.importedShareIds ?? []), content.sourceShareId]
    : existing.importedShareIds;
  if (
    text === existing.text &&
    attachments.length === existing.attachments.length &&
    importedShareIds === existing.importedShareIds
  ) {
    return current as Record<string, ComposerDraft<TAttachment>>;
  }
  return {
    ...current,
    [draftKey]: {
      ...existing,
      text,
      attachments,
      ...(importedShareIds ? { importedShareIds } : {}),
    },
  };
}

/** Counts incoming attachments dropped because the draft reached the attachment limit. */
export function countSkippedComposerDraftAttachments<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  before: ComposerDraft<TAttachment> | undefined,
  after: ComposerDraft<TAttachment> | undefined,
  incoming: ReadonlyArray<TAttachment>,
): number {
  const beforeIds = new Set(normalizeComposerDraft(before).attachments.map((item) => item.id));
  const afterIds = new Set(normalizeComposerDraft(after).attachments.map((item) => item.id));
  return incoming.filter((item) => !beforeIds.has(item.id) && !afterIds.has(item.id)).length;
}

export function removeComposerDraftsForEnvironment<
  TAttachment extends ComposerDraftAttachmentLike = ComposerDraftImageAttachment,
>(
  drafts: Readonly<Record<string, ComposerDraft<TAttachment>>>,
  environmentId: EnvironmentId,
): Record<string, ComposerDraft<TAttachment>> {
  const environmentPrefix = `${environmentId}:`;
  const newTaskPrefix = `new-task:${environmentId}:`;
  return Object.fromEntries(
    Object.entries(drafts).filter(
      ([draftKey]) =>
        !draftKey.startsWith(environmentPrefix) && !draftKey.startsWith(newTaskPrefix),
    ),
  );
}

/**
 * Stable content-based deduplication key for composer image attachments across
 * live paste/pick and persisted hydration (independent of File.lastModified).
 */
export function composerImageDedupKey(image: {
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly name: string;
}): string {
  return `${image.mimeType}\u0000${image.sizeBytes}\u0000${image.name}`;
}

/**
 * Whether switching to `nextModelSelection` changes the thread's effective
 * provider instance or model compared to both its thread metadata and active
 * session instance.
 */
export function hasThreadModelSelectionChanged(input: {
  readonly threadModelSelection: Pick<ModelSelection, "instanceId" | "model">;
  readonly sessionProviderInstanceId?: string | null | undefined;
  readonly nextModelSelection: Pick<ModelSelection, "instanceId" | "model">;
}): boolean {
  return (
    input.threadModelSelection.instanceId !== input.nextModelSelection.instanceId ||
    input.threadModelSelection.model !== input.nextModelSelection.model ||
    (input.sessionProviderInstanceId != null &&
      input.sessionProviderInstanceId !== input.nextModelSelection.instanceId)
  );
}

/**
 * Normalizes a user message edit, returning null when the edit is empty or
 * unchanged from the original message text.
 */
export function normalizeEditedUserMessageText(input: {
  readonly originalText: string;
  readonly editedText: string;
}): string | null {
  const trimmed = input.editedText.trim();
  if (trimmed.length === 0 || trimmed === input.originalText.trim()) {
    return null;
  }
  return trimmed;
}

/**
 * Mode used when implementing a waiting proposed plan: Agent mode stays Agent;
 * Plan and Build modes execute in Build (`default`) mode.
 */
export function resolvePlanImplementationInteractionMode(
  currentMode: ProviderInteractionMode | null | undefined,
): "agent" | "default" {
  return currentMode === "agent" ? "agent" : "default";
}
