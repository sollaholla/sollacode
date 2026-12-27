import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const PROVIDER_SEND_TURN_MAX_INPUT_CHARS = 120_000;
/**
 * Providers accept far more images per request than this (Anthropic 100,
 * OpenAI ~50); the ceiling only bounds upload volume. 8 was low enough that a
 * screenshot-heavy turn — e.g. the post-update auto-resume aggregating several
 * queued messages' images — failed sendTurn validation outright.
 */
export const PROVIDER_SEND_TURN_MAX_ATTACHMENTS = 20;
/** Maximum accepted upload bytes. One byte below 2 MiB keeps the ceiling exclusive. */
export const PROVIDER_SEND_TURN_MAX_IMAGE_BYTES = 2 * 1024 * 1024 - 1;
/** Historical persisted attachments may predate the stricter send-time ceiling. */
const PERSISTED_CHAT_ATTACHMENT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS = 14_000_000;
const CHAT_ATTACHMENT_ID_MAX_CHARS = 128;
export const CHAT_ATTACHMENT_NAME_MAX_CHARS = 255;

const ChatAttachmentId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_ID_MAX_CHARS),
  Schema.isPattern(/^[a-z0-9_-]+$/i),
);
export type ChatAttachmentId = typeof ChatAttachmentId.Type;

export const ChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  id: ChatAttachmentId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_ATTACHMENT_NAME_MAX_CHARS)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PERSISTED_CHAT_ATTACHMENT_MAX_IMAGE_BYTES),
  ),
});
export type ChatImageAttachment = typeof ChatImageAttachment.Type;

export const UploadChatImageAttachment = Schema.Struct({
  type: Schema.Literal("image"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_ATTACHMENT_NAME_MAX_CHARS)),
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100), Schema.isPattern(/^image\//i)),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES)),
  dataUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_IMAGE_DATA_URL_CHARS),
  ),
});
export type UploadChatImageAttachment = typeof UploadChatImageAttachment.Type;

export const PROVIDER_SEND_TURN_MAX_AUDIO_BYTES = 4 * 1024 * 1024;

const VoiceNoteFields = {
  type: Schema.Literal("audio"),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(CHAT_ATTACHMENT_NAME_MAX_CHARS)),
  mimeType: Schema.Literal("audio/wav"),
  sizeBytes: NonNegativeInt.check(Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_AUDIO_BYTES)),
  durationMs: NonNegativeInt.check(Schema.isLessThanOrEqualTo(120_000)),
};

export const ChatAudioAttachment = Schema.Struct({
  ...VoiceNoteFields,
  id: ChatAttachmentId,
  /** Produced on the environment host from the recording, never supplied by the client. */
  transcript: Schema.optional(Schema.String.check(Schema.isMaxLength(32_000))),
});
export type ChatAudioAttachment = typeof ChatAudioAttachment.Type;

const UploadChatAudioAttachment = Schema.Struct({
  ...VoiceNoteFields,
  dataUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(6_000_000)),
});

export const ChatAttachment = Schema.Union([ChatImageAttachment, ChatAudioAttachment]);
export type ChatAttachment = typeof ChatAttachment.Type;

export const UploadChatAttachmentSchema = Schema.Union([
  UploadChatImageAttachment,
  UploadChatAudioAttachment,
]);
export type UploadChatAttachment = typeof UploadChatAttachmentSchema.Type;

export const OrchestrationProposedPlanId = TrimmedNonEmptyString;
export type OrchestrationProposedPlanId = typeof OrchestrationProposedPlanId.Type;

export const SourceProposedPlanReference = Schema.Struct({
  threadId: ThreadId,
  planId: OrchestrationProposedPlanId,
});
