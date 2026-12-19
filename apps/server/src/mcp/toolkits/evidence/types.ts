import * as Schema from "effect/Schema";

const TrimmedNonEmptyString = Schema.Trim.check(Schema.isMinLength(1));

export const ReadSharedEvidenceMode = Schema.Literals(["page", "lines", "search", "image"]);
export type ReadSharedEvidenceMode = typeof ReadSharedEvidenceMode.Type;

export const ReadSharedEvidenceInput = Schema.Struct({
  evidenceId: TrimmedNonEmptyString.annotate({
    description: "Opaque evidenceId handle returned in a bounded shared tool result.",
  }),
  mode: Schema.optionalKey(ReadSharedEvidenceMode).annotate({
    description:
      "Retrieval mode: 'page' (UTF-8 safe byte pagination, default for text/json/binary), 'lines' (1-based line slice), 'search' (case-insensitive substring matches), or 'image' (exact original image bytes).",
  }),
  page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "1-based page number when mode is 'page' (ignored if byteOffset is provided).",
  }),
  byteOffset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Exact byte offset for lossless page-by-page reconstruction in 'page' mode.",
  }),
  maxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(256), Schema.isLessThanOrEqualTo(65_536)),
  ).annotate({
    description: "Maximum bytes to return for this page or slice (256..65536, default 16384).",
  }),
  startLine: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "1-based starting line number when mode is 'lines'.",
  }),
  endLine: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
    description: "1-based inclusive ending line number when mode is 'lines'.",
  }),
  query: Schema.optionalKey(TrimmedNonEmptyString).annotate({
    description: "Substring query when mode is 'search'.",
  }),
  chatId: Schema.optionalKey(TrimmedNonEmptyString).annotate({
    description:
      "Required only when called natively from a shared-mode host session (solla-shared:*); must match the chat that owns the evidence.",
  }),
});
export type ReadSharedEvidenceInput = typeof ReadSharedEvidenceInput.Type;

export const ReadSharedEvidenceMatch = Schema.Struct({
  line: Schema.Int,
  text: Schema.String,
});

export const ReadSharedEvidenceResult = Schema.Struct({
  evidenceId: Schema.String,
  kind: Schema.Literals(["text", "json", "binary", "image"]),
  mimeType: Schema.String,
  sha256: Schema.String,
  totalBytes: Schema.Int,
  totalLines: Schema.Int,
  byteOffset: Schema.Int,
  nextByteOffset: Schema.Int,
  page: Schema.Int,
  totalPages: Schema.Int,
  hasMore: Schema.Boolean,
  content: Schema.String,
  imageBase64: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  matches: Schema.optionalKey(Schema.Array(ReadSharedEvidenceMatch)),
});
export type ReadSharedEvidenceResult = typeof ReadSharedEvidenceResult.Type;

export class ReadSharedEvidenceError extends Schema.TaggedErrorClass<ReadSharedEvidenceError>()(
  "ReadSharedEvidenceError",
  {
    code: Schema.Literals([
      "not_found",
      "cross_chat_forbidden",
      "access_revoked",
      "evidence_expired",
      "invalid_request",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
