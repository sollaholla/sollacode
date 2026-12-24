// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off - This Promise is an abort-aware HTTP retry delay outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";

import type { ChatAttachment, ThreadId, TurnId } from "@t3tools/contracts";
import {
  createProxy,
  setAllowedModelBases,
  type ProxyEvent,
  type PxpipeTransformInfo,
} from "pxpipe-proxy";

import { attachmentRelativePath, createAttachmentId } from "../../attachmentStore.ts";
import { isClaudeMessagesRequest, pinClaudeRequestEffort } from "../claudeAutoEffort.ts";
import { isRetryableUpstreamStatus } from "../providerOverloadRetry.ts";
import { fetchInTurn, withUploadTurn } from "./claudeUploadBody.ts";
import {
  CLAUDE_UPLOAD_QUEUE_MAX_TOTAL_WAIT_MS,
  defaultClaudeUploadGovernor,
  type ClaudeUploadGovernor,
} from "./claudeUploadGovernor.ts";

const FABLE_MODEL_ID = "claude-fable-5";
/**
 * Rendered-page glyph font. pxpipe's Claude profile default is the 5×8
 * `spleen-5x8` bitmap atlas, which puts ~5 px glyphs in front of the vision
 * encoder. Production Fable kept flagging those pages as "too dense" and fell
 * back to re-reading the raw image even after the 312→280 column reduction, so
 * raise the effective DPI instead of shaving more columns: `jetbrains-mono-10`
 * is a 6×11 cell (+65% glyph area) rasterized from a real typeface with a
 * grayscale-antialiased atlas, not a 1-bit frame-buffer font.
 *
 * Installed through pxpipe's documented `PXPIPE_GPT_PROFILES` override channel
 * (see installFableRenderProfile below) rather than by patching the package:
 * the resolved profile is the single source that feeds rendering
 * (`renderTextToPngs`), pagination, the profitability gate, and patch-grid
 * pricing (`denseGateGeometry` → `renderCellWidth`/`renderCellHeight`), so
 * every token estimate tracks the new cell geometry automatically.
 */
export const FABLE_RENDER_FONT = "jetbrains-mono-12";
/**
 * Rendered-page wrap width in monospace cells, overriding pxpipe's Claude
 * profile default (312 cols ≈ 28,080 chars/page). With the 6 px-wide
 * FABLE_RENDER_FONT cells, 240 cols caps the page at 240 × 6 px + 8 px pad =
 * 1448 px — inside the measured no-resample envelope (long edge ≤ 1568 px AND
 * ≤ ~1.15 MP; 1448 × 728 = 1.054 MP), so pages stay WYSIWYG for the encoder.
 * We deliberately do NOT stretch into the high-res tier's documented
 * 2576 px / 4784-token bounds: the no-resample envelope was measured at the
 * standard tier (/tmp/pxexp/LEVER1-findings.md) and an unmeasured 2576 px page
 * that DID get resampled would blur every glyph — the exact failure mode this
 * change exists to fix.
 *
 * Economics: a full page is 240 cols × 65 rows = 15,600 chars for
 * ⌈1448/28⌉ × ⌈728/28⌉ = 1352 patch tokens ≈ 11.5 chars/token — less headroom
 * than the old 5×8 geometry (~19 chars/token) but still ~2.9× denser than
 * ~4 chars/token text, and the profitability gate re-evaluates against the
 * real geometry, so unprofitable blocks simply stay text.
 *
 * No other budget math needs touching: pxpipe threads an explicit `cols`
 * through the slab, tool_result, reminder, and history-collapse paths AND
 * through the profitability gate + image-cost pricing (`denseGateGeometry`,
 * `maxCharsPerImage`), so paging and break-even economics follow this single
 * knob automatically.
 */
/**
 * Raised again 2026-08-15: production Fable was still refusing these pages
 * ("the image render is too compressed", then re-reading in small chunks — a
 * net loss, since the render is paid for and then worked around). The 6×11
 * `jetbrains-mono-10` cell was the third density tried and the second to fail,
 * so this moves the lever the comment above already identifies as the right
 * one — glyph DPI, not column count. `jetbrains-mono-12` is an 8×13 cell:
 * 104 px² against 66 px², +58% glyph area.
 *
 * 160 cols, not 192, because the page-height derivation lives inside pxpipe
 * and is not visible from here. At 192 cols the page is safe only if pxpipe
 * re-derives rows from a pixel budget (1544×723 = 1.116 MP) and busts the
 * envelope if it keeps ~65 rows (1544×853 = 1.317 MP > ~1.15 MP) — which would
 * resample and blur every glyph, the precise failure this code exists to
 * prevent. 160 cols holds under both readings (1.099 MP worst case, long edge
 * 1288 px), so the change cannot regress into resampling on an assumption I
 * could not verify.
 *
 * Economics: ~10,400 chars/page for ~1426 patch tokens ≈ 7.3 chars/token, down
 * from ~11.5 but still ~1.8× plain text, and the profitability gate re-prices
 * against the real geometry so blocks that stop paying simply stay text.
 */
export const FABLE_RENDER_COLS = 160;
const MAX_RENDERED_PAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CLAUDE_PROXY_REQUEST_BYTES = 64 * 1024 * 1024;
export const MAX_REPORTED_TOKEN_OPTIMIZER_REQUESTS = 512;
// Keep ordinary (non-streaming) Claude responses replayable until the upstream
// body closes. This prevents a mid-response ECONNRESET from committing a
// truncated response to the CLI. The cap bounds aggregate memory when many side
// chats are active; responses beyond it fall back to streaming once the buffer
// is full. Event streams are never held — see writeFetchResponse for why.
const MAX_RETRYABLE_RESPONSE_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 1_000;
export const CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS = 15_000;
// Large-context requests can need more than five minutes before upstream
// headers. Keep the CLI's first-byte deadline outside this upstream budget,
// plus the proxy's own pre-upload work: an upload-governor queue wait happens
// before the upstream headers timer starts, and a request that survived
// upstream must not die to the CLI's clock.
export const CLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60_000;
export const CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS =
  CLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS + CLAUDE_UPLOAD_QUEUE_MAX_TOTAL_WAIT_MS + 60_000;
export const CLAUDE_PROXY_API_TIMEOUT_MS = CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS + 60_000;

/**
 * Point the Fable profile at FABLE_RENDER_FONT via pxpipe's documented
 * `PXPIPE_GPT_PROFILES` env override. pxpipe re-parses the variable lazily
 * whenever the raw string changes, so install order versus module load does
 * not matter. An operator-provided entry for the same model id wins field by
 * field (their object is spread last); unrelated model entries are preserved
 * verbatim. Unset fields inherit from the built-in Claude profile, so this
 * only changes the glyph atlas — geometry, pricing, and history behavior stay
 * on the shipped defaults.
 */
function installFableRenderProfile(): void {
  let profiles: Record<string, unknown> = {};
  const raw = process.env["PXPIPE_GPT_PROFILES"];
  if (raw !== undefined && raw !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        profiles = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed JSON is ignored by pxpipe as well; replace it wholesale.
    }
  }
  const operatorEntry = profiles[FABLE_MODEL_ID];
  profiles[FABLE_MODEL_ID] = {
    style: { font: FABLE_RENDER_FONT },
    ...(operatorEntry !== null && typeof operatorEntry === "object" ? operatorEntry : {}),
  };
  process.env["PXPIPE_GPT_PROFILES"] = JSON.stringify(profiles);
}
let activeFableRenderProfileLeases = 0;
let savedPxpipeProfilesEnv: string | undefined;

/**
 * Installs the Fable render profile for the lifetime of an active proxy lease
 * and restores `process.env["PXPIPE_GPT_PROFILES"]` once the last proxy closes
 * so global process environment state does not linger across teardowns or tests.
 */
function acquireFableRenderProfile(): () => void {
  if (activeFableRenderProfileLeases === 0) {
    savedPxpipeProfilesEnv = process.env["PXPIPE_GPT_PROFILES"];
    installFableRenderProfile();
    // pxpipe has profiles for other providers/models, but Solla's beta deliberately
    // starts with the reader that was measured for this transport.
    setAllowedModelBases([FABLE_MODEL_ID]);
  }
  activeFableRenderProfileLeases += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeFableRenderProfileLeases = Math.max(0, activeFableRenderProfileLeases - 1);
    if (activeFableRenderProfileLeases === 0) {
      if (savedPxpipeProfilesEnv === undefined) {
        delete process.env["PXPIPE_GPT_PROFILES"];
      } else {
        process.env["PXPIPE_GPT_PROFILES"] = savedPxpipeProfilesEnv;
      }
      savedPxpipeProfilesEnv = undefined;
    }
  };
}

/**
 * Lazily installs the Fable render profile and model allowlist when called
 * directly. Prefer `startClaudeTokenOptimizerProxy`, which acquires and
 * releases the profile lease automatically on `close()`.
 */
export function ensureFableRenderProfileInstalled(): void {
  if (activeFableRenderProfileLeases > 0) return;
  installFableRenderProfile();
  setAllowedModelBases([FABLE_MODEL_ID]);
}

/**
 * Tracks deduplicated optimizer request keys in bounded FIFO order so long-lived
 * sessions never accumulate an unbounded Set in memory.
 */
export function rememberReportedRequest(
  reportedRequests: Set<string>,
  requestKey: string,
  maxEntries = MAX_REPORTED_TOKEN_OPTIMIZER_REQUESTS,
): boolean {
  if (reportedRequests.has(requestKey)) return false;
  while (reportedRequests.size >= maxEntries) {
    const oldestKey = reportedRequests.values().next().value;
    if (oldestKey === undefined) break;
    reportedRequests.delete(oldestKey);
  }
  reportedRequests.add(requestKey);
  return true;
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Claude proxy request body exceeded maximum size of ${maxBytes} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

export interface ClaudeTokenOptimizerState {
  enabled: boolean;
  activeTurnId: TurnId | undefined;
  /**
   * Set for a session on Auto effort: the request-level effort its Messages
   * requests are held at. See `pinClaudeRequestEffort`.
   */
  pinnedEffort?: string | undefined;
  /** Written by the relay once a request shows effort carried inside the conversation. */
  perMessageEffort?: boolean | undefined;
}

export interface ClaudeTokenOptimizerApplied {
  readonly turnId: TurnId | undefined;
  readonly model: string | undefined;
  readonly compressedChars: number;
  readonly pageCount: number;
  readonly estimatedTextTokens: number | undefined;
  readonly estimatedImageTokens: number | undefined;
  readonly estimatedNativeTokens: number | undefined;
  readonly estimatedTokensSaved: number | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}

export interface ClaudeTokenOptimizerProxy {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

export interface ClaudeUpstreamRetryEvent {
  readonly attempt: number;
  readonly delayMs: number;
  readonly status: number | null;
  readonly cause?: unknown;
}

export interface ClaudeUpstreamFailureEvent {
  readonly status: number;
  readonly path: string;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly requestBodySha8?: string | undefined;
}

/**
 * Fired once per upstream attempt of a large request, after its upload slot
 * was granted. Sizes and timings only — request contents are never reported.
 */
export interface ClaudeUploadAdmittedEvent {
  readonly path: string;
  readonly requestBytes: number;
  readonly queuedMs: number;
  readonly attempt: number;
}

/**
 * Solla owns Claude's upstream retry schedule. It is deliberately unbounded;
 * aborting the pending HTTP request (Stop, session shutdown, or disconnect)
 * is the only retry-loop terminator for a retryable transport failure.
 */
export function claudeUpstreamRetryDelayMs(
  attempt: number,
  options?: {
    readonly initialDelayMs?: number;
    readonly capMs?: number;
  },
): number {
  const initialDelayMs = Math.max(0, options?.initialDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS);
  const capMs = Math.max(0, options?.capMs ?? CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS);
  const exponent = Math.max(0, Math.min(30, Math.trunc(attempt) - 1));
  return Math.min(capMs, initialDelayMs * 2 ** exponent);
}

/**
 * Whether an optimizer result is worth putting in the work log.
 *
 * The optimizer runs on every upstream request, and its totals are cumulative
 * for the session — so an unchanged result repeats the identical
 * "Optimized N pages · saved ~X tokens" line after every tool call, burying the
 * actual work. Reporting only on change keeps the signal and drops the repeats.
 */
export function shouldReportTokenOptimizerSummary(
  lastReported: string | undefined,
  next: string,
): boolean {
  return lastReported !== next;
}

function normalizeUpstream(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\/+$/u, "");
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function requestHeaders(req: NodeHttp.IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, rawValue] of Object.entries(req.headers)) {
    if (Array.isArray(rawValue)) {
      for (const value of rawValue) headers.append(name, value);
    } else if (rawValue !== undefined) {
      headers.set(name, rawValue);
    }
  }
  return headers;
}

async function requestBody(
  req: NodeHttp.IncomingMessage,
  maxBytes = MAX_CLAUDE_PROXY_REQUEST_BYTES,
): Promise<Buffer | null> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.byteLength;
    if (totalBytes > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, totalBytes);
}

/**
 * pxpipe does not watch the request's abort signal before upstream headers, so
 * an aborted turn would otherwise pin its upload slot until the headers or
 * stall timers fire. Racing the attempt against the signal frees the slot and
 * ends the handler at once; pxpipe's own timers reap the orphaned fetch.
 */
function abortableAttempt<T>(attempt: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    attempt.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("Claude upstream attempt aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      attempt.catch(() => undefined);
      reject(signal.reason ?? new Error("Claude upstream attempt aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    attempt.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timeout = NodeTimers.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      NodeTimers.clearTimeout(timeout);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function reportRetry(
  input: Pick<Parameters<typeof startClaudeTokenOptimizerProxy>[0], "onRetry" | "onError">,
  event: ClaudeUpstreamRetryEvent,
): Promise<void> {
  try {
    await input.onRetry?.(event);
  } catch (cause) {
    try {
      await input.onError?.(cause);
    } catch {
      // Retry telemetry must never alter the transport retry loop.
    }
  }
}

async function reportUploadAdmitted(
  input: Pick<Parameters<typeof startClaudeTokenOptimizerProxy>[0], "onUploadAdmitted" | "onError">,
  event: ClaudeUploadAdmittedEvent,
): Promise<void> {
  try {
    await input.onUploadAdmitted?.(event);
  } catch (cause) {
    try {
      await input.onError?.(cause);
    } catch {
      // Upload telemetry must never alter the transport forwarding path.
    }
  }
}

function writeFetchResponseHead(response: Response, res: NodeHttp.ServerResponse): void {
  res.statusCode = response.status;
  res.statusMessage = response.statusText;
  response.headers.forEach((value, name) => res.setHeader(name, value));
}

async function writeResponseChunk(res: NodeHttp.ServerResponse, chunk: Uint8Array): Promise<void> {
  if (res.destroyed) throw new Error("Claude response connection closed");
  if (res.write(Buffer.from(chunk))) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off("error", onError);
      res.off("close", onClose);
      res.off("drain", onDrain);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (cause: Error) => {
      cleanup();
      reject(cause);
    };
    const onClose = () => onError(new Error("Claude response connection closed"));
    res.once("drain", onDrain);
    res.once("error", onError);
    res.once("close", onClose);
    if (res.destroyed) onClose();
  });
}

function isEventStreamResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
}

async function writeFetchResponse(response: Response, res: NodeHttp.ServerResponse): Promise<void> {
  const body = response.body;

  if (!body) {
    writeFetchResponseHead(response, res);
    res.end();
    return;
  }

  // An event stream is the one response the CLI must see *while* it is being
  // produced. Claude Code arms a first-byte deadline the moment it sends a
  // streaming request — 5 minutes against anything that is not
  // api.anthropic.com itself (CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS, floored at
  // 300000) — and aborts with "Request timed out" when no response headers
  // arrive inside it. Holding the stream for replay meant every response that
  // took longer than that to generate (a max-effort turn over a 300k-token
  // context, routinely 5–6 minutes) was thrown away at minute five, and with
  // CLAUDE_CODE_MAX_RETRIES=0 that abort was the turn's final word. Commit the
  // head at once and pass bytes through as they arrive; a reset mid-stream then
  // reaches the CLI as the same connection drop it would see talking to the API
  // directly, instead of a silently discarded five-minute generation.
  const streamThrough = isEventStreamResponse(response);
  const reader = body.getReader();
  const bufferedChunks: Uint8Array[] = [];
  let bufferedBytes = 0;
  let streaming = false;
  const beginStreaming = async () => {
    writeFetchResponseHead(response, res);
    res.flushHeaders();
    streaming = true;
    for (const bufferedChunk of bufferedChunks) {
      await writeResponseChunk(res, bufferedChunk);
    }
    bufferedChunks.length = 0;
  };
  try {
    if (streamThrough) {
      await beginStreaming();
    }
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;

      if (
        !streaming &&
        bufferedBytes + chunk.value.byteLength <= MAX_RETRYABLE_RESPONSE_BUFFER_BYTES
      ) {
        bufferedChunks.push(chunk.value);
        bufferedBytes += chunk.value.byteLength;
        continue;
      }

      if (!streaming) {
        await beginStreaming();
      }
      await writeResponseChunk(res, chunk.value);
    }

    if (!streaming) {
      // Do not commit response headers or bytes until the upstream body has
      // ended cleanly. A reset anywhere in the normal-size response therefore
      // throws back into the retry loop with the downstream request untouched.
      writeFetchResponseHead(response, res);
      res.end(
        Buffer.concat(
          bufferedChunks.map((chunk) => Buffer.from(chunk)),
          bufferedBytes,
        ),
      );
      return;
    }
    res.end();
  } finally {
    reader.releaseLock();
  }
}

async function persistRenderedPages(input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly info: PxpipeTransformInfo;
}): Promise<ReadonlyArray<ChatAttachment>> {
  const pages = input.info.imagePngs ?? [];
  if (pages.length === 0) return [];

  await NodeFSP.mkdir(input.attachmentsDir, { recursive: true });
  const attachments: ChatAttachment[] = [];
  for (const [index, bytes] of pages.entries()) {
    if (bytes.byteLength <= 0 || bytes.byteLength > MAX_RENDERED_PAGE_BYTES) continue;
    const id = createAttachmentId(input.threadId);
    if (!id) continue;
    const attachment = {
      type: "image" as const,
      id,
      name: `token-optimizer-page-${index + 1}.png`,
      mimeType: "image/png",
      sizeBytes: bytes.byteLength,
    };
    await NodeFSP.writeFile(
      NodePath.join(input.attachmentsDir, attachmentRelativePath(attachment)),
      bytes,
      {
        flag: "wx",
      },
    );
    attachments.push(attachment);
  }
  return attachments;
}

function optimizerResult(input: {
  readonly event: ProxyEvent;
  readonly info: PxpipeTransformInfo;
  readonly turnId: TurnId | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}): ClaudeTokenOptimizerApplied {
  const estimatedTextTokens = input.info.baselineImagedTokens ?? input.info.gateEval?.textTokens;
  const estimatedImageTokens = input.info.imageTokens ?? input.info.gateEval?.imageTokens;
  const estimatedNativeTokens = input.info.nativeInjectedTokens;
  const estimatedTokensSaved =
    estimatedTextTokens !== undefined && estimatedImageTokens !== undefined
      ? Math.max(0, estimatedTextTokens - estimatedImageTokens - (estimatedNativeTokens ?? 0))
      : undefined;
  return {
    turnId: input.turnId,
    model: input.event.model,
    compressedChars: input.info.compressedChars,
    pageCount: input.info.imageCount,
    estimatedTextTokens,
    estimatedImageTokens,
    estimatedNativeTokens,
    estimatedTokensSaved,
    attachments: input.attachments,
  };
}

type ClaudeRequestHandler = (
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  path: string,
) => Promise<void>;

/**
 * One listener per adapter. The opaque route selects a session before reading
 * the body. No prompt, tool, retry or optimizer state lives on the listener.
 */
export function makeClaudeTransport() {
  const routes = new Map<string, ClaudeRequestHandler>();
  let listening: Promise<{ server: NodeHttp.Server; origin: string }> | undefined;

  function listen() {
    const server = NodeHttp.createServer((req, res) => {
      const url = req.url ?? "";
      const match = /^\/s\/([0-9a-f]{32})(?=[/?]|$)/u.exec(url);
      const handler = match?.[1] && routes.get(match[1]);
      if (!match || !handler) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { type: "forbidden", message: "Unauthorized local Claude proxy request." },
          }),
        );
        req.resume();
        return;
      }
      const path = url.slice(match[0].length);
      void handler(req, res, path.startsWith("/") ? path : `/${path}`).catch(() => res.destroy());
    });
    return new Promise<{ server: NodeHttp.Server; origin: string }>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          reject(new Error("Claude transport did not bind to a TCP port."));
          return;
        }
        server.unref();
        resolve({ server, origin: `http://127.0.0.1:${address.port}` });
      });
    });
  }

  return async (handle: ClaudeRequestHandler): Promise<ClaudeTokenOptimizerProxy> => {
    const key = NodeCrypto.randomBytes(16).toString("hex");
    const requests = new Set<NodeHttp.ServerResponse>();
    routes.set(key, async (req, res, path) => {
      requests.add(res);
      try {
        await handle(req, res, path);
      } finally {
        requests.delete(res);
      }
    });
    const start = (listening ??= listen());
    const { server, origin } = await start.catch((error: unknown) => {
      routes.delete(key);
      if (listening === start) listening = undefined;
      throw error;
    });
    return {
      baseUrl: `${origin}/s/${key}`,
      close: async () => {
        if (!routes.delete(key)) return;
        for (const response of requests) response.destroy();
        if (routes.size > 0) return;
        listening = undefined;
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      },
    };
  };
}

export async function startClaudeTokenOptimizerProxy(input: {
  readonly transport?: ReturnType<typeof makeClaudeTransport> | undefined;
  readonly threadId: ThreadId;
  readonly attachmentsDir: string;
  readonly upstream?: string | undefined;
  readonly state: ClaudeTokenOptimizerState;
  readonly onApplied: (event: ClaudeTokenOptimizerApplied) => void | Promise<void>;
  readonly onError?: ((cause: unknown) => void | Promise<void>) | undefined;
  readonly onUpstreamFailure?:
    | ((event: ClaudeUpstreamFailureEvent) => void | Promise<void>)
    | undefined;
  readonly onRetry?: ((event: ClaudeUpstreamRetryEvent) => void | Promise<void>) | undefined;
  readonly onUploadAdmitted?:
    | ((event: ClaudeUploadAdmittedEvent) => void | Promise<void>)
    | undefined;
  readonly initialRetryDelayMs?: number | undefined;
  readonly maxRetryDelayMs?: number | undefined;
  readonly upstreamHeadersTimeoutMs?: number | undefined;
  readonly maxRequestBodyBytes?: number | undefined;
  readonly uploadGovernor?: ClaudeUploadGovernor | undefined;
}): Promise<ClaudeTokenOptimizerProxy> {
  const maxRequestBodyBytes = input.maxRequestBodyBytes ?? MAX_CLAUDE_PROXY_REQUEST_BYTES;
  const reportedRequests = new Set<string>();
  const upstream = normalizeUpstream(input.upstream);
  const proxy = createProxy({
    upstreamHeadersTimeoutMs: input.upstreamHeadersTimeoutMs ?? CLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS,
    // The probes re-upload the full pre-compression body (images included) to
    // /v1/messages/count_tokens twice per request, purely for pxpipe's own
    // dashboard baselines. On an image-heavy session that tripled upstream
    // bytes and saturated the uplink; Solla's savings summary reads the
    // transform's local estimates and never needed them. Patched into
    // pxpipe-proxy via patches/pxpipe-proxy@0.11.1.patch.
    disableBaselineProbes: true,
    fetch: fetchInTurn,
    ...(upstream !== undefined ? { upstream } : {}),
    transform: () => ({
      compress: input.state.enabled,
      compressTools: true,
      compressToolResults: true,
      emitRecoverable: true,
      // See FABLE_RENDER_COLS/FABLE_RENDER_FONT: larger 6×11 glyphs wrapped
      // at 240 cols instead of the profile's 5×8 glyphs at 312 cols.
      cols: FABLE_RENDER_COLS,
      // Judge a stable prefix over several turns instead of claiming savings
      // from a single cold request that may destroy a warm text cache.
      historyAmortizationHorizon: 5,
    }),
    onRequest: async (event) => {
      try {
        if (isRetryableUpstreamStatus(event.status)) {
          await input.onUpstreamFailure?.({
            status: event.status,
            path: event.path,
            durationMs: event.durationMs,
            ...(event.error !== undefined ? { error: event.error } : {}),
            ...(event.reqBodySha8 !== undefined ? { requestBodySha8: event.reqBodySha8 } : {}),
          });
        }
        const info = event.info;
        if (!info?.compressed || !input.state.enabled) return;
        const requestKey =
          event.reqBodySha8 ??
          `${input.state.activeTurnId ?? "no-turn"}:${info.systemSha8 ?? "no-system"}:${info.compressedChars}:${info.imageCount}`;
        if (!rememberReportedRequest(reportedRequests, requestKey)) return;

        const attachments = await persistRenderedPages({
          attachmentsDir: input.attachmentsDir,
          threadId: input.threadId,
          info,
        });
        await input.onApplied(
          optimizerResult({
            event,
            info,
            turnId: input.state.activeTurnId,
            attachments,
          }),
        );
      } catch (cause) {
        try {
          await input.onError?.(cause);
        } catch {
          // Telemetry and preview persistence are strictly best-effort. Neither
          // may turn a successful provider response into a failed user turn.
        }
      }
    },
  });

  const transport = input.transport ?? makeClaudeTransport();
  const releaseFableRenderProfile = acquireFableRenderProfile();
  try {
    const channel = await transport(async (req, res, forwardedPath) => {
      try {
        const controller = new AbortController();
        req.once("aborted", () => controller.abort());
        res.once("close", () => {
          if (!res.writableEnded) controller.abort();
        });
        const origin = `http://${req.headers.host ?? "127.0.0.1"}`;
        const headers = requestHeaders(req);
        const init: RequestInit & { duplex?: "half" } = {
          method: req.method ?? "GET",
          headers,
          signal: controller.signal,
        };
        const received = await requestBody(req, maxRequestBodyBytes);
        const pinnedEffort = input.state.pinnedEffort;
        const pinned =
          received !== null &&
          pinnedEffort !== undefined &&
          isClaudeMessagesRequest(req.method, forwardedPath)
            ? pinClaudeRequestEffort(received, pinnedEffort)
            : undefined;
        if (pinned?.perMessageEffort === true) input.state.perMessageEffort = true;
        const body = pinned?.body ?? received;
        if (body !== null) {
          init.body = body;
          if (body !== received) headers.set("content-length", String(body.byteLength));
        }
        const url = new URL(forwardedPath, origin).toString();
        const uploadGovernor = input.uploadGovernor ?? defaultClaudeUploadGovernor;
        const requestBytes = body?.byteLength ?? 0;
        let attempt = 0;
        while (!controller.signal.aborted) {
          try {
            // One slot per attempt, so a retry backoff never pins the uplink.
            // Queue time counts against the CLI's own first-byte deadline, so
            // the governor only ever delays an attempt; it cannot reject one.
            const uploadSlot = await uploadGovernor.acquire(requestBytes, controller.signal);
            let response: Response;
            try {
              if (uploadSlot.large) {
                await reportUploadAdmitted(input, {
                  path: forwardedPath,
                  requestBytes,
                  queuedMs: uploadSlot.queuedMs,
                  attempt: attempt + 1,
                });
              }
              response = await abortableAttempt(
                withUploadTurn({ onSent: uploadSlot.release }, () => proxy(new Request(url, init))),
                controller.signal,
              );
            } finally {
              // Normally released already, when the body was sent. This covers
              // a failed attempt and a body that never went upstream.
              uploadSlot.release();
            }
            if (!isRetryableUpstreamStatus(response.status)) {
              await writeFetchResponse(response, res);
              return;
            }
            await response.body?.cancel().catch(() => undefined);
            attempt += 1;
            const delayMs = claudeUpstreamRetryDelayMs(attempt, {
              ...(input.initialRetryDelayMs !== undefined
                ? { initialDelayMs: input.initialRetryDelayMs }
                : {}),
              ...(input.maxRetryDelayMs !== undefined ? { capMs: input.maxRetryDelayMs } : {}),
            });
            await reportRetry(input, { attempt, delayMs, status: response.status });
            await waitForRetry(delayMs, controller.signal);
          } catch (cause) {
            if (controller.signal.aborted) throw cause;
            if (res.headersSent) {
              // Event streams and oversized responses have been committed. Once
              // bytes have reached the CLI they cannot be safely replayed.
              // Terminate instead of appending a second response to the first.
              res.destroy(cause instanceof Error ? cause : undefined);
              return;
            }
            attempt += 1;
            const delayMs = claudeUpstreamRetryDelayMs(attempt, {
              ...(input.initialRetryDelayMs !== undefined
                ? { initialDelayMs: input.initialRetryDelayMs }
                : {}),
              ...(input.maxRetryDelayMs !== undefined ? { capMs: input.maxRetryDelayMs } : {}),
            });
            await reportRetry(input, { attempt, delayMs, status: null, cause });
            await waitForRetry(delayMs, controller.signal);
          }
        }
      } catch (cause) {
        if (req.aborted || res.destroyed) return;
        if (cause instanceof PayloadTooLargeError) {
          if (!res.headersSent) {
            res.statusCode = 413;
            res.setHeader("content-type", "application/json");
            res.setHeader("connection", "close");
          }
          if (!res.writableEnded) {
            res.end(
              JSON.stringify({
                error: {
                  type: "request_too_large",
                  message: cause.message,
                },
              }),
            );
          }
          req.resume();
          return;
        }
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader("content-type", "application/json");
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: {
                type: "solla_claude_transport_proxy_error",
                message: cause instanceof Error ? cause.message : "Local Claude transport failed.",
              },
            }),
          );
        }
      }
    });
    return {
      baseUrl: channel.baseUrl,
      close: () => channel.close().finally(releaseFableRenderProfile),
    };
  } catch (error) {
    releaseFableRenderProfile();
    throw error;
  }
}
