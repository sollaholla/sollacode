import { CHAT_ATTACHMENT_NAME_MAX_CHARS, MessageId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const DISPLAY_IMAGE_MAX_CAPTION_CHARS = 1_000;
/** The alt text is stored as the attachment's name. */
export const DISPLAY_IMAGE_MAX_ALT_CHARS = CHAT_ATTACHMENT_NAME_MAX_CHARS;
export const DISPLAY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const DisplayImageInput = Schema.Struct({
  path: Schema.String.annotate({
    description:
      "Path to a local PNG, JPEG, WebP, or GIF image file (absolute, or relative to the target chat's working directory). Must live inside the target chat's workspace, .solla-cache, scratch dir, or OS temp dir.",
  }),
  caption: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional short caption shown directly alongside the inline image bubble (max 1000 characters).",
    }),
  ),
  alt: Schema.optional(
    Schema.String.annotate({
      description: `Optional accessible description of the image (max ${DISPLAY_IMAGE_MAX_ALT_CHARS} characters; defaults to caption or a generic label without exposing host file paths).`,
    }),
  ),
  chatId: Schema.optional(
    Schema.String.annotate({
      description:
        "Shared-mode forwarding target chatId. Required when display_image is called natively from a shared host session; must be a chat actively hosted by that shared session. Omit in normal per-chat sessions.",
    }),
  ),
});
export type DisplayImageInput = typeof DisplayImageInput.Type;

export const DisplayImageResult = Schema.Struct({
  status: Schema.Literal("displayed"),
  detail: Schema.String,
  chatId: ThreadId,
  messageId: MessageId,
  attachmentId: Schema.String,
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  sizeBytes: Schema.Number,
});
export type DisplayImageResult = typeof DisplayImageResult.Type;

export class DisplayImageError extends Schema.TaggedErrorClass<DisplayImageError>()(
  "DisplayImageError",
  {
    code: Schema.Literals([
      "invalid_chat_target",
      "cross_chat_forbidden",
      "thread_not_found",
      "invalid_path",
      "path_outside_allowed_roots",
      "file_not_found",
      "file_too_large",
      "unsupported_format",
      "storage_failed",
      "dispatch_failed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
