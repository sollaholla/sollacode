// @effect-diagnostics nodeBuiltinImport:off globalDate:off preferSchemaOverJson:off - Bounded scratch spill files for shared tool evidence.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  DEFAULT_PAGE_MAX_BYTES,
  DEFAULT_SHARED_RESULT_MAX_BYTES,
  NON_DEDUP_SIDE_EFFECT_TOOLS,
  boundStructuredObjectFields,
  formatBoundedSharedText,
  redactSharedToolText,
  sha256Hex,
  sliceUtf8BufferPage,
} from "./sharedToolResultFormatter.ts";

export interface SharedEvidenceStoreOptions {
  /** Base scratch directory for spilling large evidence payloads to disk. */
  readonly baseDir?: string | undefined;
  /** Maximum in-memory payload bytes across all retained entries (default 8 MiB). */
  readonly maxMemoryBytes?: number | undefined;
  /** Maximum on-disk scratch bytes across all retained entries (default 64 MiB). */
  readonly maxDiskBytes?: number | undefined;
  /** Maximum evidence entries kept concurrently (default 256). */
  readonly maxEntries?: number | undefined;
  /** Retention TTL in milliseconds (default 60 minutes). */
  readonly ttlMs?: number | undefined;
  /** Model-facing bounding threshold in bytes (default 8 KiB). */
  readonly boundThresholdBytes?: number | undefined;
  /** Clock provider for deterministic expiry tests. */
  readonly now?: (() => number) | undefined;
}

export type SharedEvidencePayloadKind = "text" | "json" | "binary" | "image";

export interface SharedEvidenceMetadata {
  readonly evidenceId: string;
  readonly ownerThreadId: ThreadId;
  readonly providerSessionId: string;
  readonly environmentId: EnvironmentId;
  readonly toolName: string;
  readonly kind: SharedEvidencePayloadKind;
  readonly mimeType: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

interface StoredEvidenceEntry {
  readonly meta: SharedEvidenceMetadata;
  lastAccessedAt: number;
  inMemoryBytes: Uint8Array | null;
  diskPath: string | null;
}

export type SharedEvidenceReadErrorCode =
  | "not_found"
  | "cross_chat_forbidden"
  | "access_revoked"
  | "evidence_expired"
  | "invalid_request";

export class SharedEvidenceReadError extends Error {
  readonly code: SharedEvidenceReadErrorCode;
  readonly detail: string;
  constructor(code: SharedEvidenceReadErrorCode, detail: string) {
    super(detail);
    this.name = "SharedEvidenceReadError";
    this.code = code;
    this.detail = detail;
  }
}

export interface SharedEvidenceReadRequest {
  readonly evidenceId: string;
  readonly callerThreadId: ThreadId;
  readonly callerSessionId?: string | undefined;
  readonly mode?: "page" | "lines" | "search" | "image" | undefined;
  readonly page?: number | undefined;
  readonly byteOffset?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
  readonly query?: string | undefined;
}

export interface SharedEvidencePageResult {
  readonly evidenceId: string;
  readonly kind: SharedEvidencePayloadKind;
  readonly mimeType: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly byteOffset: number;
  readonly nextByteOffset: number;
  readonly page: number;
  readonly totalPages: number;
  readonly hasMore: boolean;
  readonly content: string;
  readonly imageBase64?: string | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly matches?: ReadonlyArray<{ readonly line: number; readonly text: string }> | undefined;
}

const DEFAULT_MAX_MEMORY_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_DISK_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_TTL_MS = 60 * 60 * 1_000;
/** Spill entries larger than 256 KiB to scratch disk to keep heap lean. */
const SPILL_TO_DISK_THRESHOLD_BYTES = 256 * 1024;

function safeThreadDirName(threadId: string): string {
  const cleaned = threadId.replaceAll(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 12);
  return `${cleaned || "chat"}-${hash}`;
}

export class SharedToolResultStore {
  private readonly baseDir: string;
  private readonly maxMemoryBytes: number;
  private readonly maxDiskBytes: number;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  readonly boundThresholdBytes: number;
  private readonly now: () => number;

  private readonly entries = new Map<string, StoredEvidenceEntry>();
  /** Scoped dedup index: `${ownerThreadId}\0${kind}\0${sha256}` -> evidenceId. NEVER crosses threads! */
  private readonly dedupByThreadAndHash = new Map<string, string>();
  /** Tombstones for honest expiry/eviction reporting (bounded to 1024 recent IDs). */
  private readonly expiredTombstones = new Map<
    string,
    { readonly ownerThreadId: ThreadId; readonly reason: string; readonly at: number }
  >();
  private readonly revokedSessionIds = new Set<string>();
  private readonly revokedThreadIds = new Set<ThreadId>();
  private memoryBytesUsed = 0;
  private diskBytesUsed = 0;

  constructor(options?: SharedEvidenceStoreOptions) {
    this.baseDir =
      options?.baseDir ??
      NodePath.join(NodeOS.tmpdir(), "solla-shared-evidence", String(process.pid));
    this.maxMemoryBytes = Math.max(4096, options?.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES);
    this.maxDiskBytes = Math.max(16_384, options?.maxDiskBytes ?? DEFAULT_MAX_DISK_BYTES);
    this.maxEntries = Math.max(4, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(1_000, options?.ttlMs ?? DEFAULT_TTL_MS);
    this.boundThresholdBytes = Math.max(
      512,
      options?.boundThresholdBytes ?? DEFAULT_SHARED_RESULT_MAX_BYTES,
    );
    this.now = options?.now ?? (() => Date.now());
  }

  stats(): {
    readonly entryCount: number;
    readonly memoryBytesUsed: number;
    readonly diskBytesUsed: number;
  } {
    return {
      entryCount: this.entries.size,
      memoryBytesUsed: this.memoryBytesUsed,
      diskBytesUsed: this.diskBytesUsed,
    };
  }

  /**
   * Stores redacted evidence scoped strictly to `ownerThreadId`.
   * Deduplicates identical content ONLY within the same authorized `ownerThreadId`
   * and NEVER for side-effect / submission tools.
   */
  storeEvidence(input: {
    readonly ownerThreadId: ThreadId;
    readonly providerSessionId: string;
    readonly environmentId: EnvironmentId;
    readonly toolName: string;
    readonly kind: SharedEvidencePayloadKind;
    readonly mimeType: string;
    readonly payload: string | Uint8Array;
    readonly allowDeduplicate?: boolean | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly extraSensitiveValues?: ReadonlyArray<string> | undefined;
  }): { readonly meta: SharedEvidenceMetadata; readonly deduplicated: boolean } {
    const timestamp = this.now();
    this.pruneExpired(timestamp);
    // Re-activating a thread (e.g. after reconnect) clears thread-level revocation for new writes.
    this.revokedThreadIds.delete(input.ownerThreadId);

    const bytes =
      typeof input.payload === "string"
        ? Buffer.from(redactSharedToolText(input.payload, input.extraSensitiveValues), "utf8")
        : input.payload;
    const digest = sha256Hex(bytes);
    const totalBytes = bytes.byteLength;
    const totalLines =
      input.kind === "text" || input.kind === "json"
        ? totalBytes === 0
          ? 0
          : Buffer.from(bytes).toString("utf8").split(/\r?\n/).length
        : 0;

    const canDedup =
      input.allowDeduplicate !== false && !NON_DEDUP_SIDE_EFFECT_TOOLS.has(input.toolName);
    const dedupKey = `${input.ownerThreadId}\u0000${input.kind}\u0000${digest}`;

    if (canDedup) {
      const existingId = this.dedupByThreadAndHash.get(dedupKey);
      if (existingId) {
        const existing = this.entries.get(existingId);
        if (existing && existing.meta.expiresAt > timestamp) {
          existing.lastAccessedAt = timestamp;
          return { meta: existing.meta, deduplicated: true };
        }
        this.dedupByThreadAndHash.delete(dedupKey);
      }
    }

    const evidenceId = `ev_${NodeCrypto.randomBytes(8).toString("hex")}`;
    const meta: SharedEvidenceMetadata = {
      evidenceId,
      ownerThreadId: input.ownerThreadId,
      providerSessionId: input.providerSessionId,
      environmentId: input.environmentId,
      toolName: input.toolName,
      kind: input.kind,
      mimeType: input.mimeType,
      sha256: digest,
      totalBytes,
      totalLines,
      createdAt: timestamp,
      expiresAt: timestamp + this.ttlMs,
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
    };

    const spillToDisk =
      totalBytes > SPILL_TO_DISK_THRESHOLD_BYTES ||
      this.memoryBytesUsed + totalBytes > this.maxMemoryBytes;

    let inMemoryBytes: Uint8Array | null = null;
    let diskPath: string | null = null;

    if (spillToDisk) {
      this.evictDiskUntilFits(totalBytes, timestamp);
      diskPath = this.writeSpillFile(input.ownerThreadId, evidenceId, bytes);
      this.diskBytesUsed += totalBytes;
    } else {
      this.evictMemoryUntilFits(totalBytes, timestamp);
      inMemoryBytes = new Uint8Array(bytes);
      this.memoryBytesUsed += totalBytes;
    }

    while (this.entries.size >= this.maxEntries) {
      this.evictOldestEntry("LRU capacity limit reached", timestamp);
    }

    this.entries.set(evidenceId, {
      meta,
      lastAccessedAt: timestamp,
      inMemoryBytes,
      diskPath,
    });
    if (canDedup) {
      this.dedupByThreadAndHash.set(dedupKey, evidenceId);
    }

    return { meta, deduplicated: false };
  }

  /**
   * Reads a scoped page, line range, search match set, or original image from
   * stored evidence. Enforces strict ownerThreadId isolation, session revocation,
   * and honest expiry reporting.
   */
  readEvidence(request: SharedEvidenceReadRequest): SharedEvidencePageResult {
    const timestamp = this.now();
    this.pruneExpired(timestamp);

    if (request.callerSessionId && this.revokedSessionIds.has(request.callerSessionId)) {
      throw new SharedEvidenceReadError(
        "access_revoked",
        "Evidence access was revoked because this session credential is no longer active.",
      );
    }
    if (this.revokedThreadIds.has(request.callerThreadId)) {
      throw new SharedEvidenceReadError(
        "access_revoked",
        "Evidence access for this chat was revoked.",
      );
    }

    const entry = this.entries.get(request.evidenceId);
    if (!entry) {
      const tombstone = this.expiredTombstones.get(request.evidenceId);
      if (tombstone) {
        if (tombstone.ownerThreadId !== request.callerThreadId) {
          throw new SharedEvidenceReadError(
            "cross_chat_forbidden",
            "Refused cross-chat evidence retrieval: this evidence belongs to another chat.",
          );
        }
        throw new SharedEvidenceReadError(
          "evidence_expired",
          `Evidence "${request.evidenceId}" is no longer available (${tombstone.reason}). Re-run the command or tool if you still need the raw output.`,
        );
      }
      throw new SharedEvidenceReadError(
        "not_found",
        `Unknown evidence handle "${request.evidenceId}".`,
      );
    }

    if (entry.meta.ownerThreadId !== request.callerThreadId) {
      throw new SharedEvidenceReadError(
        "cross_chat_forbidden",
        "Refused cross-chat evidence retrieval: this evidence belongs to another chat.",
      );
    }

    if (entry.meta.expiresAt <= timestamp) {
      this.removeEntry(request.evidenceId, "retention TTL expired", timestamp);
      throw new SharedEvidenceReadError(
        "evidence_expired",
        `Evidence "${request.evidenceId}" expired under retention policy. Re-run the command or tool if you still need the raw output.`,
      );
    }

    entry.lastAccessedAt = timestamp;
    const rawBytes = this.loadEntryBytes(entry, timestamp);
    const mode = request.mode ?? (entry.meta.kind === "image" ? "image" : "page");
    const maxBytes = Math.max(256, Math.min(64 * 1024, request.maxBytes ?? DEFAULT_PAGE_MAX_BYTES));
    const totalPages = Math.max(1, Math.ceil(rawBytes.byteLength / maxBytes));

    if (mode === "image") {
      if (entry.meta.kind !== "image") {
        throw new SharedEvidenceReadError(
          "invalid_request",
          `Evidence "${request.evidenceId}" is ${entry.meta.kind}, not an image.`,
        );
      }
      return {
        evidenceId: entry.meta.evidenceId,
        kind: "image",
        mimeType: entry.meta.mimeType,
        sha256: entry.meta.sha256,
        totalBytes: rawBytes.byteLength,
        totalLines: 0,
        byteOffset: 0,
        nextByteOffset: rawBytes.byteLength,
        page: 1,
        totalPages: 1,
        hasMore: false,
        content: `[Original image ${entry.meta.mimeType}, ${rawBytes.byteLength} bytes, sha256=${entry.meta.sha256}]`,
        imageBase64: Buffer.from(rawBytes).toString("base64"),
        ...(entry.meta.width !== undefined ? { width: entry.meta.width } : {}),
        ...(entry.meta.height !== undefined ? { height: entry.meta.height } : {}),
      };
    }

    if (mode === "lines") {
      const fullText = Buffer.from(rawBytes).toString("utf8");
      const allLines = fullText.length === 0 ? [] : fullText.split(/\r?\n/);
      const startLine = Math.max(1, Math.trunc(request.startLine ?? 1));
      const endLine = Math.max(
        startLine,
        Math.min(allLines.length, Math.trunc(request.endLine ?? startLine + 199)),
      );
      const selected = allLines.slice(startLine - 1, endLine);
      let joined = selected.join("\n");
      let truncatedByBudget = false;
      if (Buffer.byteLength(joined, "utf8") > maxBytes) {
        const sliced = sliceUtf8BufferPage(Buffer.from(joined, "utf8"), 0, maxBytes);
        joined = sliced.text;
        truncatedByBudget = sliced.hasMore;
      }
      return {
        evidenceId: entry.meta.evidenceId,
        kind: entry.meta.kind,
        mimeType: entry.meta.mimeType,
        sha256: entry.meta.sha256,
        totalBytes: rawBytes.byteLength,
        totalLines: allLines.length,
        byteOffset: 0,
        nextByteOffset: rawBytes.byteLength,
        page: 1,
        totalPages,
        hasMore: endLine < allLines.length || truncatedByBudget,
        content: joined,
      };
    }

    if (mode === "search") {
      const needle = request.query?.trim() ?? "";
      if (!needle) {
        throw new SharedEvidenceReadError(
          "invalid_request",
          "Provide a non-empty query string for search mode.",
        );
      }
      const fullText = Buffer.from(rawBytes).toString("utf8");
      const allLines = fullText.split(/\r?\n/);
      const lowerNeedle = needle.toLowerCase();
      const matches: Array<{ line: number; text: string }> = [];
      let bytesAcc = 0;
      for (let i = 0; i < allLines.length; i++) {
        const line = allLines[i]!;
        if (line.toLowerCase().includes(lowerNeedle)) {
          const clipped = line.length > 400 ? `${line.slice(0, 400)}...` : line;
          bytesAcc += Buffer.byteLength(clipped, "utf8");
          if (bytesAcc > maxBytes || matches.length >= 100) break;
          matches.push({ line: i + 1, text: clipped });
        }
      }
      return {
        evidenceId: entry.meta.evidenceId,
        kind: entry.meta.kind,
        mimeType: entry.meta.mimeType,
        sha256: entry.meta.sha256,
        totalBytes: rawBytes.byteLength,
        totalLines: allLines.length,
        byteOffset: 0,
        nextByteOffset: rawBytes.byteLength,
        page: 1,
        totalPages,
        hasMore: false,
        content: matches.map((m) => `L${m.line}: ${m.text}`).join("\n"),
        matches,
      };
    }

    // Default `page` mode: lossless byte-offset pagination on valid UTF-8 boundaries.
    const pageNumber = Math.max(1, Math.trunc(request.page ?? 1));
    const offset =
      request.byteOffset !== undefined
        ? Math.max(0, Math.trunc(request.byteOffset))
        : (pageNumber - 1) * maxBytes;

    if (entry.meta.kind === "binary") {
      const sliceEnd = Math.min(rawBytes.byteLength, offset + maxBytes);
      const chunk = rawBytes.subarray(offset, sliceEnd);
      return {
        evidenceId: entry.meta.evidenceId,
        kind: "binary",
        mimeType: entry.meta.mimeType,
        sha256: entry.meta.sha256,
        totalBytes: rawBytes.byteLength,
        totalLines: 0,
        byteOffset: offset,
        nextByteOffset: sliceEnd,
        page: Math.floor(offset / maxBytes) + 1,
        totalPages,
        hasMore: sliceEnd < rawBytes.byteLength,
        content: Buffer.from(chunk).toString("base64"),
      };
    }

    const sliced = sliceUtf8BufferPage(rawBytes, offset, maxBytes);
    return {
      evidenceId: entry.meta.evidenceId,
      kind: entry.meta.kind,
      mimeType: entry.meta.mimeType,
      sha256: entry.meta.sha256,
      totalBytes: rawBytes.byteLength,
      totalLines: entry.meta.totalLines,
      byteOffset: sliced.startByte,
      nextByteOffset: sliced.endByte,
      page: Math.floor(sliced.startByte / maxBytes) + 1,
      totalPages,
      hasMore: sliced.hasMore,
      content: sliced.text,
    };
  }

  /**
   * Bounds a raw MCP `tools/call` `result` object at the common shared boundary,
   * storing full redacted evidence on demand and preserving contracts, receipts,
   * errors, and small results intact.
   */
  boundMcpToolResult(input: {
    readonly ownerThreadId: ThreadId;
    readonly providerSessionId: string;
    readonly environmentId: EnvironmentId;
    readonly toolName: string;
    readonly result: Record<string, unknown>;
    readonly extraSensitiveValues?: ReadonlyArray<string> | undefined;
  }): {
    readonly result: Record<string, unknown>;
    readonly bounded: boolean;
    readonly evidenceIds: ReadonlyArray<string>;
  } {
    if (input.toolName === "read_shared_evidence") {
      return { result: input.result, bounded: false, evidenceIds: [] };
    }

    const isError = input.result.isError === true;
    const allowDeduplicate = !NON_DEDUP_SIDE_EFFECT_TOOLS.has(input.toolName) && !isError;
    const evidenceIds: string[] = [];
    let mutated = false;

    const nextResult: Record<string, unknown> = { ...input.result };

    // 1. Bound structuredContent if oversized while preserving top-level contract keys.
    if (
      typeof nextResult.structuredContent === "object" &&
      nextResult.structuredContent !== null &&
      !Array.isArray(nextResult.structuredContent)
    ) {
      const serialized = JSON.stringify(nextResult.structuredContent);
      const serializedRedacted = redactSharedToolText(serialized, input.extraSensitiveValues);
      const serializedBytes = Buffer.byteLength(serializedRedacted, "utf8");
      if (serializedBytes > this.boundThresholdBytes || serializedRedacted !== serialized) {
        const stored = this.storeEvidence({
          ownerThreadId: input.ownerThreadId,
          providerSessionId: input.providerSessionId,
          environmentId: input.environmentId,
          toolName: input.toolName,
          kind: "json",
          mimeType: "application/json",
          payload: serializedRedacted,
          allowDeduplicate,
          extraSensitiveValues: input.extraSensitiveValues,
        });
        evidenceIds.push(stored.meta.evidenceId);
        const boundedObj = boundStructuredObjectFields(nextResult.structuredContent, {
          maxFieldBytes: Math.min(this.boundThresholdBytes, 4096),
          evidenceId: stored.meta.evidenceId,
          extraSensitiveValues: input.extraSensitiveValues,
        });
        if (
          boundedObj.mutated &&
          typeof boundedObj.value === "object" &&
          boundedObj.value !== null
        ) {
          nextResult.structuredContent = {
            ...(boundedObj.value as Record<string, unknown>),
            evidenceId: stored.meta.evidenceId,
            ...(stored.deduplicated ? { deduplicated: true } : {}),
          };
          mutated = true;
        }
      }
    }

    // 2. Bound content blocks (text + repeated identical images).
    if (Array.isArray(nextResult.content)) {
      const nextContent: Array<unknown> = [];
      for (const rawBlock of nextResult.content) {
        if (typeof rawBlock !== "object" || rawBlock === null || Array.isArray(rawBlock)) {
          nextContent.push(rawBlock);
          continue;
        }
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "text" && typeof block.text === "string") {
          const rawText = block.text;
          const redacted = redactSharedToolText(rawText, input.extraSensitiveValues);
          const rawBytes = Buffer.byteLength(redacted, "utf8");

          // If text is JSON, preserve top-level machine-readable contract fields!
          const trimmed = redacted.trim();
          const looksJsonObject = trimmed.startsWith("{") && trimmed.endsWith("}");
          if (looksJsonObject && rawBytes > this.boundThresholdBytes) {
            try {
              const parsed = JSON.parse(trimmed) as unknown;
              if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                const stored = this.storeEvidence({
                  ownerThreadId: input.ownerThreadId,
                  providerSessionId: input.providerSessionId,
                  environmentId: input.environmentId,
                  toolName: input.toolName,
                  kind: "json",
                  mimeType: "application/json",
                  payload: redacted,
                  allowDeduplicate,
                  extraSensitiveValues: input.extraSensitiveValues,
                });
                evidenceIds.push(stored.meta.evidenceId);
                const boundedObj = boundStructuredObjectFields(parsed, {
                  maxFieldBytes: Math.min(this.boundThresholdBytes, 4096),
                  evidenceId: stored.meta.evidenceId,
                  extraSensitiveValues: input.extraSensitiveValues,
                });
                if (
                  boundedObj.mutated &&
                  typeof boundedObj.value === "object" &&
                  boundedObj.value !== null
                ) {
                  nextContent.push({
                    ...block,
                    text: JSON.stringify({
                      ...(boundedObj.value as Record<string, unknown>),
                      evidenceId: stored.meta.evidenceId,
                      ...(stored.deduplicated ? { deduplicated: true } : {}),
                    }),
                  });
                  mutated = true;
                  continue;
                }
              }
            } catch {
              // Fall through to plain-text bounding.
            }
          }

          // Check whether plain text needs bounding or same-chat dedup.
          const previewCheck = formatBoundedSharedText(redacted, {
            maxBytes: this.boundThresholdBytes,
            extraSensitiveValues: input.extraSensitiveValues,
          });
          if (previewCheck.bounded || previewCheck.kind === "binary") {
            const stored = this.storeEvidence({
              ownerThreadId: input.ownerThreadId,
              providerSessionId: input.providerSessionId,
              environmentId: input.environmentId,
              toolName: input.toolName,
              kind: previewCheck.kind === "binary" ? "binary" : "text",
              mimeType: previewCheck.kind === "binary" ? "application/octet-stream" : "text/plain",
              payload: redacted,
              allowDeduplicate,
              extraSensitiveValues: input.extraSensitiveValues,
            });
            evidenceIds.push(stored.meta.evidenceId);
            const finalFormatted = formatBoundedSharedText(redacted, {
              maxBytes: this.boundThresholdBytes,
              evidenceId: stored.meta.evidenceId,
              deduplicated: stored.deduplicated,
              extraSensitiveValues: input.extraSensitiveValues,
            });
            nextContent.push({ ...block, text: finalFormatted.summary });
            mutated = true;
            continue;
          }

          // Small text: preserve verbatim (only applying secret redaction if a secret was present).
          if (redacted !== rawText) {
            nextContent.push({ ...block, text: redacted });
            mutated = true;
          } else {
            nextContent.push(block);
          }
          continue;
        }

        if (block.type === "image" && typeof block.mimeType === "string") {
          const imageBytes =
            block.data instanceof Uint8Array
              ? block.data
              : typeof block.data === "string"
                ? Buffer.from(block.data, "base64")
                : null;
          if (imageBytes && imageBytes.byteLength > 0) {
            const stored = this.storeEvidence({
              ownerThreadId: input.ownerThreadId,
              providerSessionId: input.providerSessionId,
              environmentId: input.environmentId,
              toolName: input.toolName,
              kind: "image",
              mimeType: block.mimeType,
              payload: imageBytes,
              allowDeduplicate,
            });
            evidenceIds.push(stored.meta.evidenceId);
            if (stored.deduplicated) {
              // Identical image already shown in this chat: replace duplicate inline bytes
              // with a compact handle pointing to the lossless original image.
              nextContent.push({
                type: "text",
                text: `[Deduplicated identical image (${block.mimeType}, ${imageBytes.byteLength} bytes, sha256=${stored.meta.sha256.slice(0, 16)}). Retrieve original via read_shared_evidence { evidenceId: "${stored.meta.evidenceId}", mode: "image" }]`,
              });
              mutated = true;
              continue;
            }
            // First time seeing this image in this chat: keep original image intact and attach handle note!
            nextContent.push(block);
            nextContent.push({
              type: "text",
              text: `[Image stored for on-demand retrieval: evidenceId="${stored.meta.evidenceId}", sha256=${stored.meta.sha256.slice(0, 16)}]`,
            });
            mutated = true;
            continue;
          }
        }

        nextContent.push(block);
      }
      if (mutated) {
        nextResult.content = nextContent;
      }
    }

    return { result: mutated ? nextResult : input.result, bounded: mutated, evidenceIds };
  }

  revokeProviderSession(providerSessionId: string): void {
    this.revokedSessionIds.add(providerSessionId);
    const ts = this.now();
    for (const [id, entry] of Array.from(this.entries)) {
      if (entry.meta.providerSessionId === providerSessionId) {
        this.removeEntry(id, "session credential revoked", ts);
      }
    }
  }

  revokeThread(threadId: ThreadId): void {
    this.revokedThreadIds.add(threadId);
    const ts = this.now();
    for (const [id, entry] of Array.from(this.entries)) {
      if (entry.meta.ownerThreadId === threadId) {
        this.removeEntry(id, "chat session revoked", ts);
      }
    }
  }

  revokeAll(): void {
    const ts = this.now();
    for (const id of Array.from(this.entries.keys())) {
      this.removeEntry(id, "all sessions revoked", ts);
    }
    this.revokedSessionIds.clear();
    this.revokedThreadIds.clear();
  }

  dispose(): void {
    this.revokeAll();
    try {
      NodeFS.rmSync(this.baseDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  private pruneExpired(nowMs: number): void {
    for (const [id, entry] of Array.from(this.entries)) {
      if (entry.meta.expiresAt <= nowMs) {
        this.removeEntry(id, "retention TTL expired", nowMs);
      }
    }
  }

  private loadEntryBytes(entry: StoredEvidenceEntry, nowMs: number): Uint8Array {
    if (entry.inMemoryBytes !== null) return entry.inMemoryBytes;
    if (entry.diskPath !== null) {
      try {
        const stat = NodeFS.lstatSync(entry.diskPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error("unsafe evidence file");
        }
        return NodeFS.readFileSync(entry.diskPath);
      } catch {
        this.removeEntry(entry.meta.evidenceId, "scratch file no longer present", nowMs);
        throw new SharedEvidenceReadError(
          "evidence_expired",
          `Evidence "${entry.meta.evidenceId}" is no longer on disk. Re-run the command or tool to capture it again.`,
        );
      }
    }
    throw new SharedEvidenceReadError(
      "evidence_expired",
      `Evidence "${entry.meta.evidenceId}" has no backing payload.`,
    );
  }

  private writeSpillFile(threadId: ThreadId, evidenceId: string, bytes: Uint8Array): string {
    const dir = NodePath.join(this.baseDir, safeThreadDirName(threadId));
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = NodePath.join(dir, `${evidenceId}.bin`);
    NodeFS.writeFileSync(filePath, bytes, { mode: 0o600 });
    return filePath;
  }

  private evictMemoryUntilFits(incomingBytes: number, nowMs: number): void {
    while (this.memoryBytesUsed + incomingBytes > this.maxMemoryBytes) {
      const oldest = this.findOldest((entry) => entry.inMemoryBytes !== null);
      if (!oldest) break;
      this.removeEntry(oldest, "memory cache LRU eviction", nowMs);
    }
  }

  private evictDiskUntilFits(incomingBytes: number, nowMs: number): void {
    while (this.diskBytesUsed + incomingBytes > this.maxDiskBytes) {
      const oldest = this.findOldest((entry) => entry.diskPath !== null);
      if (!oldest) break;
      this.removeEntry(oldest, "scratch disk LRU eviction", nowMs);
    }
  }

  private evictOldestEntry(reason: string, nowMs: number): void {
    const oldest = this.findOldest(() => true);
    if (oldest) this.removeEntry(oldest, reason, nowMs);
  }

  private findOldest(predicate: (entry: StoredEvidenceEntry) => boolean): string | null {
    let oldestId: string | null = null;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [id, entry] of this.entries) {
      if (!predicate(entry)) continue;
      if (entry.lastAccessedAt < oldestAt) {
        oldestAt = entry.lastAccessedAt;
        oldestId = id;
      }
    }
    return oldestId;
  }

  private removeEntry(evidenceId: string, reason: string, nowMs: number): void {
    const entry = this.entries.get(evidenceId);
    if (!entry) return;
    this.entries.delete(evidenceId);
    const dedupKey = `${entry.meta.ownerThreadId}\u0000${entry.meta.kind}\u0000${entry.meta.sha256}`;
    if (this.dedupByThreadAndHash.get(dedupKey) === evidenceId) {
      this.dedupByThreadAndHash.delete(dedupKey);
    }
    if (entry.inMemoryBytes !== null) {
      this.memoryBytesUsed = Math.max(0, this.memoryBytesUsed - entry.meta.totalBytes);
    }
    if (entry.diskPath !== null) {
      this.diskBytesUsed = Math.max(0, this.diskBytesUsed - entry.meta.totalBytes);
      try {
        NodeFS.rmSync(entry.diskPath, { force: true });
      } catch {
        // ignore
      }
    }
    this.expiredTombstones.set(evidenceId, {
      ownerThreadId: entry.meta.ownerThreadId,
      reason,
      at: nowMs,
    });
    if (this.expiredTombstones.size > 1024) {
      const firstKey = this.expiredTombstones.keys().next().value;
      if (firstKey !== undefined) this.expiredTombstones.delete(firstKey);
    }
  }
}

let activeSharedToolResultStore: SharedToolResultStore | undefined;

export function getActiveSharedToolResultStore(): SharedToolResultStore {
  if (!activeSharedToolResultStore) {
    activeSharedToolResultStore = new SharedToolResultStore();
  }
  return activeSharedToolResultStore;
}

export function setActiveSharedToolResultStore(store: SharedToolResultStore | undefined): void {
  activeSharedToolResultStore = store;
}
