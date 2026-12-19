// @effect-diagnostics nodeBuiltinImport:off - Deterministic hashing and UTF-8 sizing.
import * as NodeCrypto from "node:crypto";
import { maskSecrets } from "../preview/localServerDetails.ts";

export const DEFAULT_SHARED_RESULT_MAX_BYTES = 8 * 1024;
export const DEFAULT_MAX_LINE_CODEPOINTS = 360;
export const DEFAULT_PAGE_MAX_BYTES = 16 * 1024;

const MAX_HEAD_LINES = 12;
const MAX_TAIL_LINES = 24;
const MAX_ERROR_LINES = 28;
const MAX_DIFF_LINES = 24;

/**
 * Tools whose side effects, durable receipts, or user-approval responses must
 * never be collapsed by deduplication or stripped of contract fields.
 */
export const NON_DEDUP_SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  "vibe_submit_work",
  "vibe_submit_review",
  "vibe_submit_release_decision",
  "vibe_submit_deploy_result",
  "vibe_report_deploy_eta",
  "vibe_report_progress",
  "vibe_verification",
  "ask_user_question",
  "request_action_approval",
  "preview_request_credentials",
  "present_ship_it",
  "agent_workspace",
  "vibe_board",
  "vibe_resource_lease",
  "vibe_merge_wait",
  "display_image",
  "read_shared_evidence",
]);

/** Structured keys preserved verbatim at top level when bounding large JSON tool results. */
const PRESERVED_CONTRACT_KEYS: ReadonlySet<string> = new Set([
  "status",
  "ok",
  "action",
  "result",
  "receipt",
  "receiptId",
  "commandId",
  "criteria",
  "provesCommit",
  "reused",
  "requestId",
  "approvalMode",
  "code",
  "error",
  "isError",
  "exitCode",
  "signal",
  "timedOut",
  "partial",
  "truncated",
  "evidenceId",
  "evidenceRef",
  "attachmentId",
  "artifactId",
  "revision",
  "threadId",
  "itemId",
  "releaseId",
  "projectId",
  "url",
  "title",
  "width",
  "height",
  "mimeType",
  "sha256",
]);

/** Patterns for common secrets that should never enter shared context or scratch evidence files. */
const SECRET_PATTERNS: ReadonlyArray<{ readonly regex: RegExp; readonly replacement: string }> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    regex: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    regex:
      /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    regex:
      /((?:api[_-]?key|secret|password|passwd|token|authorization|cookie)\s*[:=]\s*["']?)([^\s"',;}{]{8,})/gi,
    replacement: "$1[REDACTED]",
  },
];

/**
 * Redacts secrets and optional registered sensitive token strings before any
 * content enters shared model context or on-disk evidence storage.
 */
export function redactSharedToolText(
  text: string,
  extraSensitiveValues?: ReadonlyArray<string>,
): string {
  if (!text) return text;
  let redacted = text;
  for (const { regex, replacement } of SECRET_PATTERNS) {
    redacted = redacted.replace(regex, replacement);
  }
  // Reuse localServerDetails maskSecrets for inline CLI flag secrets when command lines appear.
  if (
    /(?:--?(?:token|password|secret|api[-_]?key|auth)\b|https?:\/\/[^/\s]+:[^@\s]+@)/i.test(
      redacted,
    )
  ) {
    redacted = redacted
      .split("\n")
      .map((line) => {
        if (
          !/(?:--?(?:token|password|secret|api[-_]?key|auth)\b|https?:\/\/[^/\s]+:[^@\s]+@)/i.test(
            line,
          )
        ) {
          return line;
        }
        return maskSecrets(line.split(/(\s+)/)).join("");
      })
      .join("\n");
  }
  if (extraSensitiveValues && extraSensitiveValues.length > 0) {
    for (const secret of extraSensitiveValues) {
      if (secret.length >= 6) {
        redacted = redacted.replaceAll(secret, "[REDACTED_SECRET]");
      }
    }
  }
  return redacted;
}

/**
 * Slices a string cleanly on Unicode code-point boundaries so multi-byte emoji
 * or CJK surrogate pairs are never bisected into invalid UTF-16/UTF-8.
 */
export function sliceUnicodeSafe(
  text: string,
  maxCodePoints: number,
): { readonly text: string; readonly omittedCodePoints: number } {
  if (maxCodePoints <= 0) {
    return { text: "", omittedCodePoints: Array.from(text).length };
  }
  let codePoints = 0;
  let index = 0;
  while (index < text.length && codePoints < maxCodePoints) {
    const code = text.codePointAt(index);
    if (code === undefined) break;
    index += code > 0xffff ? 2 : 1;
    codePoints += 1;
  }
  if (index >= text.length) {
    return { text, omittedCodePoints: 0 };
  }
  let remaining = 0;
  let restIdx = index;
  while (restIdx < text.length) {
    const code = text.codePointAt(restIdx);
    if (code === undefined) break;
    restIdx += code > 0xffff ? 2 : 1;
    remaining += 1;
  }
  return { text: text.slice(0, index), omittedCodePoints: remaining };
}

/**
 * Slices a UTF-8 Buffer cleanly at valid character boundaries for lossless
 * page-by-page reconstruction.
 */
export function sliceUtf8BufferPage(
  buffer: Uint8Array,
  byteOffset: number,
  maxBytes: number,
): {
  readonly text: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly hasMore: boolean;
} {
  const total = buffer.byteLength;
  const start = Math.max(0, Math.min(byteOffset, total));
  if (start >= total || maxBytes <= 0) {
    return { text: "", startByte: start, endByte: start, hasMore: start < total };
  }
  let end = Math.min(total, start + maxBytes);
  // Walk back at most 3 bytes if `end` landed inside a multi-byte UTF-8 continuation sequence (10xxxxxx).
  if (end < total) {
    let probe = end;
    while (probe > start && (buffer[probe]! & 0xc0) === 0x80) {
      probe -= 1;
    }
    if (probe > start) {
      const lead = buffer[probe]!;
      const expectedLen =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1;
      if (probe + expectedLen > end) {
        end = probe;
      }
    }
  }
  if (end === start) {
    // Always advance at least one valid UTF-8 character even if maxBytes < 4.
    const lead = buffer[start]!;
    const charLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
    end = Math.min(total, start + charLen);
  }
  const text = Buffer.from(buffer.subarray(start, end)).toString("utf8");
  return { text, startByte: start, endByte: end, hasMore: end < total };
}

export function isBinaryPayload(input: string | Uint8Array): boolean {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (bytes.byteLength === 0) return false;
  const sampleLen = Math.min(bytes.byteLength, 4096);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    // Control chars outside tab/LF/CR/FF/ESC
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x1b) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.12;
}

export function sha256Hex(data: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function capGiantLine(line: string, maxCodePoints = DEFAULT_MAX_LINE_CODEPOINTS): string {
  const sliced = sliceUnicodeSafe(line, maxCodePoints);
  if (sliced.omittedCodePoints === 0) return sliced.text;
  return `${sliced.text} ...[+${sliced.omittedCodePoints} chars omitted on line]`;
}

const ERROR_LINE_RE =
  /(?:^|\b)(?:error(?:\[[^\]]+\]|\s*TS\d+)?|fail(?:ed|ure)?|exception|panic|fatal|assertionerror|traceback|stderr:|exit\s+code\s+[1-9]\d*|timed\s+out|timeout|ENOENT|EACCES|ERR_[A-Z0-9_]+|×|✗)(?:\b|:|\s)/i;
const DIFF_LINE_RE = /^(?:diff --git |--- |(?:\+\+\+ )|@@ .* @@|[+-][^+-])/;

export interface BoundedTextSummaryOptions {
  readonly maxBytes?: number | undefined;
  readonly maxLineCodePoints?: number | undefined;
  readonly exitCode?: number | null | undefined;
  readonly signal?: string | null | undefined;
  readonly timedOut?: boolean | undefined;
  readonly partial?: boolean | undefined;
  readonly stderrText?: string | undefined;
  readonly evidenceId?: string | undefined;
  readonly pageMaxBytes?: number | undefined;
  readonly deduplicated?: boolean | undefined;
  readonly extraSensitiveValues?: ReadonlyArray<string> | undefined;
}

export interface BoundedTextSummaryResult {
  readonly bounded: boolean;
  readonly kind: "empty" | "small" | "binary" | "text";
  readonly summary: string;
  readonly redactedFullText: string;
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly omittedBytes: number;
  readonly omittedLines: number;
  readonly totalPages: number;
  readonly sha256: string;
}

/**
 * Produces a concise, deterministic, model-facing summary for large, binary,
 * giant-line, mixed-stderr, timed-out, or partial outputs while preserving full
 * redacted content for on-demand paged retrieval.
 */
export function formatBoundedSharedText(
  rawText: string,
  options?: BoundedTextSummaryOptions,
): BoundedTextSummaryResult {
  const maxBytes = options?.maxBytes ?? DEFAULT_SHARED_RESULT_MAX_BYTES;
  const maxLineCodePoints = options?.maxLineCodePoints ?? DEFAULT_MAX_LINE_CODEPOINTS;
  const pageMaxBytes = options?.pageMaxBytes ?? DEFAULT_PAGE_MAX_BYTES;

  const combinedRaw =
    options?.stderrText && options.stderrText.length > 0
      ? rawText.length > 0
        ? `${rawText}\n--- stderr ---\n${options.stderrText}`
        : `--- stderr ---\n${options.stderrText}`
      : rawText;

  const redacted = redactSharedToolText(combinedRaw, options?.extraSensitiveValues);
  const fullBytes = Buffer.byteLength(redacted, "utf8");
  const digest = sha256Hex(redacted);

  if (fullBytes === 0) {
    const statusBits = formatStatusHeader(options);
    return {
      bounded: false,
      kind: "empty",
      summary: statusBits ? `${statusBits} (empty output)` : "",
      redactedFullText: "",
      totalBytes: 0,
      totalLines: 0,
      omittedBytes: 0,
      omittedLines: 0,
      totalPages: 0,
      sha256: digest,
    };
  }

  if (isBinaryPayload(redacted)) {
    const buf = Buffer.from(redacted, "utf8");
    const hexPreview = buf.subarray(0, 32).toString("hex");
    const statusBits = formatStatusHeader(options);
    const lines = [
      `[Binary output bounded: ${fullBytes} bytes, sha256=${digest.slice(0, 16)}${statusBits ? `, ${statusBits}` : ""}]`,
      `Header hex (first 32B): ${hexPreview}`,
      ...(options?.evidenceId
        ? [
            `Retrieve scoped bytes via read_shared_evidence { evidenceId: "${options.evidenceId}", mode: "page", byteOffset: 0 }`,
          ]
        : []),
    ];
    const summary = lines.join("\n");
    return {
      bounded: true,
      kind: "binary",
      summary,
      redactedFullText: redacted,
      totalBytes: fullBytes,
      totalLines: 0,
      omittedBytes: fullBytes,
      omittedLines: 0,
      totalPages: Math.max(1, Math.ceil(fullBytes / pageMaxBytes)),
      sha256: digest,
    };
  }

  const allLines = redacted.split(/\r?\n/);
  const totalLines = allLines.length;
  const hasGiantLine = allLines.some((line) => line.length > maxLineCodePoints * 2);

  if (fullBytes <= maxBytes && !hasGiantLine && !options?.deduplicated) {
    return {
      bounded: false,
      kind: "small",
      summary: redacted,
      redactedFullText: redacted,
      totalBytes: fullBytes,
      totalLines,
      omittedBytes: 0,
      omittedLines: 0,
      totalPages: 1,
      sha256: digest,
    };
  }

  const totalPages = Math.max(1, Math.ceil(fullBytes / pageMaxBytes));
  const statusBits = formatStatusHeader(options);

  if (options?.deduplicated && options.evidenceId) {
    const summary = [
      `[Deduplicated identical output (${totalLines} lines, ${fullBytes} bytes, sha256=${digest.slice(0, 16)}${statusBits ? `, ${statusBits}` : ""})]`,
      `Same content was already captured in this chat. Read exact pages on demand via read_shared_evidence { evidenceId: "${options.evidenceId}", mode: "page", page: 1 } (${totalPages} page${totalPages === 1 ? "" : "s"}).`,
    ].join("\n");
    return {
      bounded: true,
      kind: "text",
      summary,
      redactedFullText: redacted,
      totalBytes: fullBytes,
      totalLines,
      omittedBytes: fullBytes,
      omittedLines: totalLines,
      totalPages,
      sha256: digest,
    };
  }

  // Deterministically collect key sections without duplicating line indices.
  const included = new Set<number>();
  const pickIndices = (indices: ReadonlyArray<number>, limit: number): number[] => {
    const out: number[] = [];
    for (const idx of indices) {
      if (out.length >= limit) break;
      if (idx >= 0 && idx < totalLines && !included.has(idx)) {
        included.add(idx);
        out.push(idx);
      }
    }
    return out;
  };

  const headCandidates = Array.from({ length: Math.min(MAX_HEAD_LINES, totalLines) }, (_, i) => i);
  const errorCandidates: number[] = [];
  const diffCandidates: number[] = [];
  for (let i = 0; i < totalLines; i++) {
    const line = allLines[i]!;
    if (ERROR_LINE_RE.test(line)) {
      if (i > 0) errorCandidates.push(i - 1);
      errorCandidates.push(i);
      if (i + 1 < totalLines) errorCandidates.push(i + 1);
    } else if (DIFF_LINE_RE.test(line)) {
      diffCandidates.push(i);
    }
  }
  const tailStart = Math.max(0, totalLines - MAX_TAIL_LINES);
  const tailCandidates = Array.from({ length: totalLines - tailStart }, (_, i) => tailStart + i);

  const headIndices = pickIndices(headCandidates, MAX_HEAD_LINES);
  const errorIndices = pickIndices(errorCandidates, MAX_ERROR_LINES);
  const diffIndices = pickIndices(diffCandidates, MAX_DIFF_LINES);
  const tailIndices = pickIndices(tailCandidates, MAX_TAIL_LINES);

  const sections: string[] = [];
  const headerParts = [
    `${totalLines} lines`,
    `${fullBytes} bytes`,
    `sha256=${digest.slice(0, 16)}`,
  ];
  if (statusBits) headerParts.unshift(statusBits);
  sections.push(`[Shared output bounded: ${headerParts.join(" · ")}]`);

  const formatLineBlock = (indices: ReadonlyArray<number>) =>
    indices.map((idx) => `L${idx + 1}: ${capGiantLine(allLines[idx]!, maxLineCodePoints)}`);

  if (headIndices.length > 0) {
    sections.push("--- Head ---", ...formatLineBlock(headIndices));
  }
  if (errorIndices.length > 0) {
    sections.push("--- Error / failure context ---", ...formatLineBlock(errorIndices));
  }
  if (diffIndices.length > 0) {
    sections.push("--- Changed lines ---", ...formatLineBlock(diffIndices));
  }
  if (tailIndices.length > 0) {
    sections.push("--- Tail ---", ...formatLineBlock(tailIndices));
  }

  const shownCount = included.size;
  const omittedLines = Math.max(0, totalLines - shownCount);
  const bodyWithoutFooter = sections.join("\n");
  const shownBytes = Buffer.byteLength(bodyWithoutFooter, "utf8");
  const omittedBytes = Math.max(0, fullBytes - Math.min(fullBytes, shownBytes));

  const footerParts = [
    `Omitted ${omittedLines} lines (~${omittedBytes} bytes) of ${totalLines} lines (${totalPages} pages).`,
  ];
  if (options?.evidenceId) {
    footerParts.push(
      `Retrieve exact slices via read_shared_evidence { evidenceId: "${options.evidenceId}", mode: "page", page: 1 } or { evidenceId: "${options.evidenceId}", mode: "lines", startLine: 1, endLine: 200 }.`,
    );
  }
  sections.push(`--- ${footerParts.join(" ")} ---`);

  let summary = sections.join("\n");
  // Hard guard so even pathological error/diff dense outputs stay strictly bounded.
  const hardBudget = Math.max(maxBytes, 4096);
  if (Buffer.byteLength(summary, "utf8") > hardBudget) {
    const trimmed = sliceUnicodeSafe(summary, Math.floor(hardBudget * 0.85));
    summary = `${trimmed.text}\n...[summary capped; omitted ${omittedLines} lines / ${omittedBytes} bytes${options?.evidenceId ? `; evidenceId: ${options.evidenceId}` : ""}]`;
  }

  return {
    bounded: true,
    kind: "text",
    summary,
    redactedFullText: redacted,
    totalBytes: fullBytes,
    totalLines,
    omittedBytes,
    omittedLines,
    totalPages,
    sha256: digest,
  };
}

function formatStatusHeader(options?: BoundedTextSummaryOptions): string {
  if (!options) return "";
  const parts: string[] = [];
  if (options.exitCode !== undefined && options.exitCode !== null) {
    parts.push(`exit=${options.exitCode}`);
  }
  if (options.signal) {
    parts.push(`signal=${options.signal}`);
  }
  if (options.timedOut) {
    parts.push("timedOut=true");
  }
  if (options.partial) {
    parts.push("partial=true");
  }
  return parts.join(" ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively bounds oversized string fields inside a structured JSON tool
 * result while preserving all machine-readable contract keys (`status`,
 * `receiptId`, `requestId`, `exitCode`, `error`, `criteria`, etc.) verbatim.
 */
export function boundStructuredObjectFields(
  value: unknown,
  options: {
    readonly maxFieldBytes: number;
    readonly evidenceId: string;
    readonly extraSensitiveValues?: ReadonlyArray<string> | undefined;
  },
  depth = 0,
): { readonly value: unknown; readonly mutated: boolean } {
  if (depth > 8) return { value, mutated: false };
  if (typeof value === "string") {
    const redacted = redactSharedToolText(value, options.extraSensitiveValues);
    const bytes = Buffer.byteLength(redacted, "utf8");
    if (bytes <= options.maxFieldBytes && redacted === value) {
      return { value, mutated: false };
    }
    if (bytes <= options.maxFieldBytes) {
      return { value: redacted, mutated: true };
    }
    const formatted = formatBoundedSharedText(redacted, {
      maxBytes: options.maxFieldBytes,
      evidenceId: options.evidenceId,
    });
    return { value: formatted.summary, mutated: true };
  }
  if (Array.isArray(value)) {
    let mutated = false;
    const next = value.map((entry) => {
      const res = boundStructuredObjectFields(entry, options, depth + 1);
      if (res.mutated) mutated = true;
      return res.value;
    });
    return { value: mutated ? next : value, mutated };
  }
  if (isRecord(value)) {
    let mutated = false;
    const out: Record<string, unknown> = {};
    for (const [key, fieldVal] of Object.entries(value)) {
      if (PRESERVED_CONTRACT_KEYS.has(key) && typeof fieldVal !== "object") {
        out[key] =
          typeof fieldVal === "string"
            ? redactSharedToolText(fieldVal, options.extraSensitiveValues)
            : fieldVal;
        if (out[key] !== fieldVal) mutated = true;
        continue;
      }
      const res = boundStructuredObjectFields(fieldVal, options, depth + 1);
      if (res.mutated) mutated = true;
      out[key] = res.value;
    }
    return { value: mutated ? out : value, mutated };
  }
  return { value, mutated: false };
}
