// @effect-diagnostics nodeBuiltinImport:off - Persists lightweight dedup state under the server stateDir.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  CodexResetTweetAlert,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
  normalizeCodexResetFeedHandle,
  type CodexResetFeedStatus,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";

/**
 * Watches the configured Codex-only X handle for new posts mentioning `reset`,
 * `resets`, or `resetting`, persists bounded dedup + recent alert state, and
 * streams alerts and feed health updates to subscribed web/desktop clients.
 *
 * Strictly scoped to Codex (`providers.codex` or Codex-driver provider
 * instances): never watches handles for other providers.
 */
export interface CodexResetFeedTweet {
  readonly tweetId: string;
  readonly handle: string;
  readonly authorName?: string | undefined;
  readonly text: string;
  readonly url: string;
  readonly publishedAt?: string | undefined;
}

export interface CodexResetFeedFetchResult {
  readonly tweets: ReadonlyArray<CodexResetFeedTweet>;
  readonly source?: string | undefined;
}

export interface CodexResetFeedFetchOptions {
  readonly bypassCooldown?: boolean | undefined;
}

export type CodexResetFeedFetcher = (
  handle: string,
  options?: CodexResetFeedFetchOptions,
) => Effect.Effect<ReadonlyArray<CodexResetFeedTweet> | CodexResetFeedFetchResult, Error>;

export interface CodexResetFeedSource {
  readonly name: string;
  readonly buildUrl: (handle: string) => string;
}

/**
 * Ordered chronological public RSS mirrors for X handles.
 * Does not rely on the stale / rate-limited syndication.twitter.com endpoint.
 */
export const DEFAULT_CODEX_RESET_FEED_SOURCES: ReadonlyArray<CodexResetFeedSource> = [
  {
    name: "nitter.perennialte.ch",
    buildUrl: (handle) => `https://nitter.perennialte.ch/${encodeURIComponent(handle)}/rss`,
  },
  {
    name: "nitter.netbub.com",
    buildUrl: (handle) => `https://nitter.netbub.com/${encodeURIComponent(handle)}/rss`,
  },
];

export interface CodexResetFeedWatcherOptions {
  readonly pollIntervalMs?: number;
  readonly initialDelayMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxAlertAgeMs?: number;
  readonly sources?: ReadonlyArray<CodexResetFeedSource>;
  readonly fetcher?: CodexResetFeedFetcher;
  readonly disableBackgroundLoop?: boolean;
}

export interface CodexResetFeedWatcherShape {
  /**
   * Streams persisted recent alerts first, followed by live reset alerts as
   * new matching posts are detected.
   */
  readonly subscribeAlerts: Effect.Effect<Stream.Stream<CodexResetTweetAlert>>;
  /** Streams live health status transitions for the watcher. */
  readonly subscribeStatus: Effect.Effect<Stream.Stream<CodexResetFeedStatus>>;
  /** Returns the current health status snapshot. */
  readonly getStatus: Effect.Effect<CodexResetFeedStatus>;
  /** Returns recent persisted alerts for inspection or testing. */
  readonly getRecentAlerts: Effect.Effect<ReadonlyArray<CodexResetTweetAlert>>;
  /** Runs one poll cycle against the currently enabled Codex feed target(s). */
  readonly pollOnce: Effect.Effect<ReadonlyArray<CodexResetTweetAlert>>;
  /** Runs an immediate manual check (bypassing per-source cooldowns) and returns updated status. */
  readonly checkNow: Effect.Effect<CodexResetFeedStatus>;
}

export class CodexResetFeedWatcher extends Context.Service<
  CodexResetFeedWatcher,
  CodexResetFeedWatcherShape
>()("t3/provider/CodexResetFeedWatcher") {}

const RESET_KEYWORD_PATTERN = /\breset(?:s|ting)?\b/i;
const NUMERIC_TWEET_ID_PATTERN = /^\d{1,30}$/;
const STATUS_PATH_PATTERN = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,30})(?:\/.*)?$/;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INITIAL_DELAY_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
const DEFAULT_MAX_ALERT_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_TRANSIENT_COOLDOWN_MS = 60_000;
const DEFAULT_BLOCKED_COOLDOWN_MS = 5 * 60_000;
const MAX_SEEN_IDS_PER_HANDLE = 200;
const MAX_RECENT_ALERTS = 20;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_ERROR_SUMMARY_LENGTH = 240;

const TWITTER_EPOCH_MS = 1_288_834_974_657n;
// Real X/Twitter snowflake IDs (>= 2011) are well above 10^16; smaller numbers
// are synthetic test IDs (e.g. "1001", "9876543210") and are not timestamps.
const MIN_SNOWFLAKE_ID = 10_000_000_000_000_000n;

const PersistedHandleStateV1Schema = Schema.Struct({
  seenIds: Schema.Array(Schema.String),
  seeded: Schema.Boolean,
});

const PersistedWatcherStateV1Schema = Schema.Struct({
  version: Schema.Literal(1),
  handles: Schema.Record(Schema.String, PersistedHandleStateV1Schema),
});

const PersistedHandleStateV2Schema = Schema.Struct({
  seenIds: Schema.Array(Schema.String),
  highestSeenId: Schema.optionalKey(Schema.String),
  seeded: Schema.Boolean,
});
type PersistedHandleState = typeof PersistedHandleStateV2Schema.Type;

const PersistedWatcherStateV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  handles: Schema.Record(Schema.String, PersistedHandleStateV2Schema),
  recentAlerts: Schema.Array(CodexResetTweetAlert),
});
type PersistedWatcherState = typeof PersistedWatcherStateV2Schema.Type;

const PersistedWatcherStateAnySchema = Schema.Union([
  PersistedWatcherStateV2Schema,
  PersistedWatcherStateV1Schema,
]);

const decodePersistedStateAny = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedWatcherStateAnySchema),
);
const encodePersistedStateV2 = Schema.encodeSync(
  Schema.fromJsonString(PersistedWatcherStateV2Schema),
);

const EMPTY_PERSISTED_STATE: PersistedWatcherState = {
  version: 2,
  handles: {},
  recentAlerts: [],
};

function maxNumericTweetId(ids: ReadonlyArray<string>): string | undefined {
  let highest: bigint | null = null;
  for (const id of ids) {
    if (!NUMERIC_TWEET_ID_PATTERN.test(id)) continue;
    const parsed = BigInt(id);
    if (highest === null || parsed > highest) {
      highest = parsed;
    }
  }
  return highest !== null ? highest.toString() : undefined;
}

function upgradePersistedState(decoded: typeof PersistedWatcherStateAnySchema.Type): {
  readonly state: PersistedWatcherState;
  readonly migrated: boolean;
} {
  if (decoded.version === 2) {
    return { state: decoded, migrated: false };
  }
  const handles: Record<string, PersistedHandleState> = {};
  for (const [key, entry] of Object.entries(decoded.handles)) {
    const validIds = entry.seenIds.filter((id) => NUMERIC_TWEET_ID_PATTERN.test(id));
    const bounded = validIds.slice(-MAX_SEEN_IDS_PER_HANDLE);
    const highestSeenId = maxNumericTweetId(validIds);
    handles[key] = {
      seenIds: bounded,
      ...(highestSeenId !== undefined ? { highestSeenId } : {}),
      seeded: entry.seeded,
    };
  }
  return {
    state: {
      version: 2,
      handles,
      recentAlerts: [],
    },
    migrated: true,
  };
}

/**
 * Extracts a publication timestamp in epoch ms from `publishedAt` or a real
 * X/Twitter snowflake ID. Returns `null` when unavailable or synthetic.
 */
export function extractCodexResetTweetTimestampMs(
  tweet: Pick<CodexResetFeedTweet, "tweetId" | "publishedAt">,
): number | null {
  if (tweet.publishedAt) {
    const parsed = Date.parse(tweet.publishedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (!NUMERIC_TWEET_ID_PATTERN.test(tweet.tweetId)) {
    return null;
  }
  const id = BigInt(tweet.tweetId);
  if (id < MIN_SNOWFLAKE_ID) {
    return null;
  }
  const ts = Number((id >> 22n) + TWITTER_EPOCH_MS);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Validates and canonicalizes an X post URL to `https://x.com/<handle>/status/<numericId>`.
 * Rejects non-HTTPS, unknown hosts, mismatched handles, or non-numeric status IDs.
 */
export function buildSafeCodexResetTweetUrl(
  rawUrl: string | undefined,
  handle: string,
  tweetId: string,
): string | null {
  const normalizedHandle = normalizeCodexResetFeedHandle(handle);
  const trimmedId = tweetId.trim();
  if (!normalizedHandle || !NUMERIC_TWEET_ID_PATTERN.test(trimmedId)) {
    return null;
  }
  const canonical = `https://x.com/${normalizedHandle}/status/${trimmedId}`;
  if (!rawUrl || rawUrl.trim().length === 0) {
    return canonical;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  const host = parsed.hostname.toLowerCase();
  if (
    host !== "x.com" &&
    host !== "www.x.com" &&
    host !== "twitter.com" &&
    host !== "www.twitter.com"
  ) {
    return null;
  }
  const match = parsed.pathname.match(STATUS_PATH_PATTERN);
  if (!match) return null;
  if (match[1]!.toLowerCase() !== normalizedHandle.toLowerCase()) return null;
  if (match[2] !== trimmedId) return null;
  return canonical;
}

/**
 * Canonicalizes a feed item link from an HTTPS RSS mirror (e.g. Nitter) or X/Twitter
 * to `https://x.com/<handle>/status/<numericId>`. Rejects non-HTTPS URLs, embedded
 * credentials, mismatched handles, or non-numeric status IDs.
 */
export function canonicalizeCodexResetFeedItemUrl(
  rawUrl: string | undefined,
  handle: string,
  tweetId: string,
): string | null {
  const normalizedHandle = normalizeCodexResetFeedHandle(handle);
  const trimmedId = tweetId.trim();
  if (!normalizedHandle || !NUMERIC_TWEET_ID_PATTERN.test(trimmedId)) {
    return null;
  }
  const canonical = `https://x.com/${normalizedHandle}/status/${trimmedId}`;
  if (!rawUrl || rawUrl.trim().length === 0) {
    return canonical;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") return null;
  const match = parsed.pathname.match(STATUS_PATH_PATTERN);
  if (!match) return null;
  if (match[1]!.toLowerCase() !== normalizedHandle.toLowerCase()) return null;
  if (match[2] !== trimmedId) return null;
  return canonical;
}

export function isCodexResetAnnouncement(text: string): boolean {
  return RESET_KEYWORD_PATTERN.test(text);
}

/**
 * Extracts active watched X handles exclusively from Codex settings.
 * Returns normalized lowercase-deduped handles in config order.
 */
export function resolveCodexResetFeedHandles(settings: ServerSettings): ReadonlyArray<string> {
  const handles: Array<string> = [];
  const seenLower = new Set<string>();
  const consider = (enabled: boolean | undefined, rawHandle: string | undefined) => {
    if (enabled !== true) return;
    const normalized = normalizeCodexResetFeedHandle(rawHandle ?? "");
    const key = normalized.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    handles.push(normalized);
  };

  const instances = settings.providerInstances ?? {};
  const hasExplicitDefaultCodex = Object.hasOwn(instances, "codex");
  if (!hasExplicitDefaultCodex && settings.providers.codex.enabled !== false) {
    consider(settings.providers.codex.resetFeedEnabled, settings.providers.codex.resetFeedHandle);
  }

  for (const instance of Object.values(instances)) {
    if (instance.driver !== "codex" || instance.enabled === false) continue;
    const cfg = instance.config as
      | { readonly resetFeedEnabled?: boolean; readonly resetFeedHandle?: string }
      | undefined;
    consider(cfg?.resetFeedEnabled, cfg?.resetFeedHandle);
  }

  return handles;
}

/**
 * Parses an HTTP `Retry-After` header (delta seconds or HTTP-date) into milliseconds,
 * clamped to `[1_000, maxMs]`. Returns `null` when missing or invalid.
 */
export function parseRetryAfterMs(
  headerValue: string | undefined,
  nowMs: number,
  maxMs: number,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(maxMs, Math.max(1_000, seconds * 1_000));
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedDateMs)) return null;
  const deltaMs = parsedDateMs - nowMs;
  if (deltaMs <= 0) return null;
  return Math.min(maxMs, Math.max(1_000, deltaMs));
}

function decodeHtmlEntities(input: string): string {
  // Decode `&amp;` last to avoid double-unescaping sequences like `&amp;lt;`.
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      if (
        !Number.isFinite(code) ||
        code < 0x09 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        return "";
      }
      return String.fromCodePoint(code);
    })
    .replace(/&#x([0-9a-fA-F]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      if (
        !Number.isFinite(code) ||
        code < 0x09 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        return "";
      }
      return String.fromCodePoint(code);
    })
    .replace(/&amp;/gi, "&");
}

function unwrapCdata(raw: string): string {
  const trimmed = raw.trim();
  const cdata = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return cdata?.[1] ?? raw;
}

function stripQuotedTweetHtml(html: string): string {
  return html
    .replace(/<hr\s*\/?>\s*<blockquote\b[\s\S]*?<\/blockquote>/gi, "")
    .replace(/<blockquote\b[\s\S]*?<\/blockquote>/gi, "");
}

function stripHtmlTags(html: string): string {
  const withoutTags = html
    .replace(/<\/p>\s*<p\b[^>]*>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutTags)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

/**
 * Checks whether an HTTP 2xx body is a recognized RSS/Atom feed or X syndication
 * timeline payload rather than an HTML bot-challenge / error interstitial page.
 */
export function isRecognizedCodexResetFeedPayload(body: string): boolean {
  const trimmed = body.trimStart();
  if (trimmed.length === 0) return false;
  if (/^(?:<\?xml\b[\s\S]*?)?<rss\b/i.test(trimmed)) return true;
  if (/^(?:<\?xml\b[\s\S]*?)?<feed\b/i.test(trimmed)) return true;
  if (/<rss\b[^>]*>[\s\S]*?<channel\b/i.test(trimmed)) return true;
  const nextDataMatch = trimmed.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (nextDataMatch?.[1]) {
    const decoded = decodeUnknownJson(nextDataMatch[1]);
    if (Option.isSome(decoded) && decoded.value !== null && typeof decoded.value === "object") {
      const root = decoded.value as {
        readonly props?: { readonly pageProps?: { readonly timeline?: unknown } };
      };
      if (root.props?.pageProps?.timeline !== undefined) {
        return true;
      }
    }
  }
  return false;
}

function extractChannelAuthorName(body: string, normalizedHandle: string): string | undefined {
  const firstEntryIdx = body.search(/<(?:item|entry)\b/i);
  const header = firstEntryIdx >= 0 ? body.slice(0, firstEntryIdx) : body;
  const titleMatch = header.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!titleMatch?.[1]) return undefined;
  const title = stripHtmlTags(unwrapCdata(titleMatch[1]));
  const splitMatch = title.match(/^(.+?)\s*\/\s*@([A-Za-z0-9_]{1,15})$/);
  if (splitMatch && splitMatch[2]!.toLowerCase() === normalizedHandle.toLowerCase()) {
    const candidate = splitMatch[1]!.trim();
    return candidate.length > 0 ? candidate : undefined;
  }
  return undefined;
}

function extractAtomLink(block: string): string {
  const linkTags = block.match(/<link\b[^>]*>/gi) ?? [];
  let fallback = "";
  for (const tag of linkTags) {
    const hrefMatch = tag.match(/\bhref=["']([^"']+)["']/i);
    const href = hrefMatch?.[1] ? decodeHtmlEntities(hrefMatch[1].trim()) : "";
    if (!href) continue;
    if (/\/status\/\d{1,30}/.test(href)) {
      return href;
    }
    if (!fallback) fallback = href;
  }
  return fallback;
}

/**
 * Parses RSS/Atom feeds (including chronological Nitter mirrors) and legacy
 * syndication `__NEXT_DATA__` payloads into normalized tweets.
 */
export function parseSyndicationTimelineTweets(
  body: string,
  expectedHandle: string,
): ReadonlyArray<CodexResetFeedTweet> {
  const normalizedHandle = normalizeCodexResetFeedHandle(expectedHandle);
  if (!normalizedHandle) return [];

  const tweets: Array<CodexResetFeedTweet> = [];
  const seen = new Set<string>();

  // Legacy Next.js __NEXT_DATA__ script payload served by syndication.twitter.com
  const nextDataMatch = body.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (nextDataMatch?.[1]) {
    const decoded = decodeUnknownJson(nextDataMatch[1]);
    if (Option.isSome(decoded) && decoded.value !== null && typeof decoded.value === "object") {
      const root = decoded.value as {
        readonly props?: {
          readonly pageProps?: {
            readonly timeline?: {
              readonly entries?: ReadonlyArray<{
                readonly content?: {
                  readonly tweet?: {
                    readonly id_str?: string;
                    readonly full_text?: string;
                    readonly text?: string;
                    readonly created_at?: string;
                    readonly user?: {
                      readonly screen_name?: string;
                      readonly name?: string;
                    };
                  };
                };
              }>;
            };
          };
        };
      };
      const entries = root.props?.pageProps?.timeline?.entries ?? [];
      for (const entry of entries) {
        const tweet = entry.content?.tweet;
        if (!tweet?.id_str) continue;
        const tweetHandle = tweet.user?.screen_name ?? normalizedHandle;
        if (tweetHandle.toLowerCase() !== normalizedHandle.toLowerCase()) continue;
        const text = (tweet.full_text ?? tweet.text ?? "").trim();
        if (text.length === 0) continue;
        const url = buildSafeCodexResetTweetUrl(undefined, normalizedHandle, tweet.id_str);
        if (!url || seen.has(tweet.id_str)) continue;
        seen.add(tweet.id_str);
        const parsedMs = tweet.created_at ? Date.parse(tweet.created_at) : Number.NaN;
        const publishedAt = Number.isFinite(parsedMs)
          ? DateTime.formatIso(DateTime.makeUnsafe(parsedMs))
          : undefined;
        tweets.push({
          tweetId: tweet.id_str,
          handle: normalizedHandle,
          ...(tweet.user?.name?.trim() ? { authorName: tweet.user.name.trim() } : {}),
          text,
          url,
          ...(publishedAt ? { publishedAt } : {}),
        });
      }
    }
  }

  if (tweets.length > 0) return tweets;

  const channelAuthorName = extractChannelAuthorName(body, normalizedHandle);

  // RSS 2.0 <item> entries (chronological Nitter / RSS mirrors)
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemPattern.exec(body)) !== null) {
    const block = itemMatch[1] ?? "";
    const creatorMatch = block.match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i);
    if (creatorMatch?.[1]) {
      const creator = stripHtmlTags(unwrapCdata(creatorMatch[1])).replace(/^@+/, "");
      if (creator.length > 0 && creator.toLowerCase() !== normalizedHandle.toLowerCase()) {
        continue;
      }
    }

    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const decodedTitle = titleMatch?.[1] ? stripHtmlTags(unwrapCdata(titleMatch[1])) : "";
    if (/^RT\s+by\s+@/i.test(decodedTitle)) {
      continue;
    }

    const linkMatch = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const rawLink = linkMatch?.[1] ? decodeHtmlEntities(unwrapCdata(linkMatch[1]).trim()) : "";
    const idMatch = rawLink.match(/\/status\/(\d{1,30})(?:[/?#]|$)/);
    if (!idMatch?.[1]) continue;
    const tweetId = idMatch[1];
    const url = canonicalizeCodexResetFeedItemUrl(rawLink, normalizedHandle, tweetId);
    if (!url || seen.has(tweetId)) continue;

    const descMatch = block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i);
    let text: string;
    if (descMatch?.[1] !== undefined) {
      const rawDesc = unwrapCdata(descMatch[1]);
      text = stripHtmlTags(stripQuotedTweetHtml(rawDesc));
    } else {
      text = decodedTitle;
    }
    if (text.length === 0) continue;

    seen.add(tweetId);
    const pubDateMatch = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    const parsedMs = pubDateMatch?.[1]
      ? Date.parse(unwrapCdata(pubDateMatch[1]).trim())
      : Number.NaN;
    const publishedAt = Number.isFinite(parsedMs)
      ? DateTime.formatIso(DateTime.makeUnsafe(parsedMs))
      : undefined;
    tweets.push({
      tweetId,
      handle: normalizedHandle,
      ...(channelAuthorName ? { authorName: channelAuthorName } : {}),
      text,
      url,
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  if (tweets.length > 0) return tweets;

  // Atom <entry> fallback
  const entryPattern = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let entryMatch: RegExpExecArray | null;
  while ((entryMatch = entryPattern.exec(body)) !== null) {
    const block = entryMatch[1] ?? "";
    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const decodedTitle = titleMatch?.[1] ? stripHtmlTags(unwrapCdata(titleMatch[1])) : "";
    if (/^RT\s+by\s+@/i.test(decodedTitle)) {
      continue;
    }

    const rawLink = extractAtomLink(block);
    const idMatch = rawLink.match(/\/status\/(\d{1,30})(?:[/?#]|$)/);
    if (!idMatch?.[1]) continue;
    const tweetId = idMatch[1];
    const url = canonicalizeCodexResetFeedItemUrl(rawLink, normalizedHandle, tweetId);
    if (!url || seen.has(tweetId)) continue;

    const contentMatch =
      block.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i) ??
      block.match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
    const text =
      contentMatch?.[1] !== undefined
        ? stripHtmlTags(stripQuotedTweetHtml(unwrapCdata(contentMatch[1])))
        : decodedTitle;
    if (text.length === 0) continue;

    seen.add(tweetId);
    const dateMatch =
      block.match(/<published\b[^>]*>([\s\S]*?)<\/published>/i) ??
      block.match(/<updated\b[^>]*>([\s\S]*?)<\/updated>/i);
    const parsedMs = dateMatch?.[1] ? Date.parse(unwrapCdata(dateMatch[1]).trim()) : Number.NaN;
    const publishedAt = Number.isFinite(parsedMs)
      ? DateTime.formatIso(DateTime.makeUnsafe(parsedMs))
      : undefined;
    tweets.push({
      tweetId,
      handle: normalizedHandle,
      ...(channelAuthorName ? { authorName: channelAuthorName } : {}),
      text,
      url,
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  return tweets;
}

class CodexResetFeedFetchError extends Data.TaggedError("CodexResetFeedFetchError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

function sanitizeFeedErrorMessage(raw: string): string {
  const collapsed = raw
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[redacted-ip]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted-email]")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= MAX_ERROR_SUMMARY_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_ERROR_SUMMARY_LENGTH - 1).trimEnd()}…`;
}

function summarizeTransportFailure(cause: unknown): string {
  if (cause instanceof Error) {
    if (cause.name === "TimeoutException" || /timeout/i.test(cause.message)) {
      return "request timed out";
    }
    return sanitizeFeedErrorMessage(cause.message || cause.name);
  }
  const text = String(cause);
  if (/TimeoutException|timeout/i.test(text)) {
    return "request timed out";
  }
  return sanitizeFeedErrorMessage(text);
}

export interface MultiSourceFetcherOptions {
  readonly sources?: ReadonlyArray<CodexResetFeedSource>;
  readonly timeoutMs?: number;
  readonly maxCooldownMs?: number;
  readonly httpClient?: HttpClient.HttpClient;
}

/**
 * Creates an ordered multi-source fetcher that tries chronological RSS mirrors
 * with per-source `Retry-After` / rate-limit cooldowns and rejects HTML bot-wall
 * interstitial responses so failover advances cleanly.
 */
export function makeMultiSourceCodexResetFeedFetcher(
  options?: MultiSourceFetcherOptions,
): (
  handle: string,
  fetchOptions?: CodexResetFeedFetchOptions,
) => Effect.Effect<CodexResetFeedFetchResult, Error> {
  const sources =
    options?.sources && options.sources.length > 0
      ? options.sources
      : DEFAULT_CODEX_RESET_FEED_SOURCES;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? FETCH_TIMEOUT_MS);
  const maxCooldownMs = Math.max(1_000, options?.maxCooldownMs ?? DEFAULT_MAX_BACKOFF_MS);
  const cooldownUntilBySource = new Map<string, number>();

  return Effect.fn("CodexResetFeedWatcher.fetchMultiSource")(function* (
    handle: string,
    fetchOptions?: CodexResetFeedFetchOptions,
  ) {
    const normalized = normalizeCodexResetFeedHandle(handle);
    if (!normalized) {
      return { tweets: [] };
    }

    const fetchWithClient = Effect.fn("CodexResetFeedWatcher.fetchWithClient")(function* (
      client: HttpClient.HttpClient,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const bypassCooldown = fetchOptions?.bypassCooldown === true;
      const sourceErrors: Array<string> = [];

      for (const source of sources) {
        const cooldownUntil = cooldownUntilBySource.get(source.name) ?? 0;
        if (!bypassCooldown && cooldownUntil > nowMs) {
          const remainingSec = Math.max(1, Math.ceil((cooldownUntil - nowMs) / 1_000));
          sourceErrors.push(`${source.name}: cooling down (${remainingSec}s)`);
          continue;
        }

        const request = HttpClientRequest.get(source.buildUrl(normalized)).pipe(
          HttpClientRequest.setHeader(
            "Accept",
            "application/rss+xml, application/xml, text/xml;q=0.9, text/html;q=0.5, */*;q=0.1",
          ),
          HttpClientRequest.setHeader("User-Agent", "Mozilla/5.0 (compatible; SollaCode/1.0)"),
        );

        const responseResult = yield* client
          .execute(request)
          .pipe(Effect.timeout(Duration.millis(timeoutMs)), Effect.result);

        if (responseResult._tag === "Failure") {
          sourceErrors.push(`${source.name}: ${summarizeTransportFailure(responseResult.failure)}`);
          continue;
        }

        const response = responseResult.success;
        if (response.status === 429 || response.status === 503) {
          const retryAfterHeader = response.headers["retry-after"];
          const retryAfterMs =
            parseRetryAfterMs(retryAfterHeader, nowMs, maxCooldownMs) ??
            Math.min(
              maxCooldownMs,
              response.status === 429
                ? DEFAULT_RATE_LIMIT_COOLDOWN_MS
                : DEFAULT_TRANSIENT_COOLDOWN_MS,
            );
          cooldownUntilBySource.set(source.name, nowMs + retryAfterMs);
          sourceErrors.push(`${source.name}: HTTP ${response.status}`);
          continue;
        }

        if (response.status < 200 || response.status >= 300) {
          if (response.status === 403 || response.status === 410 || response.status === 451) {
            cooldownUntilBySource.set(
              source.name,
              nowMs + Math.min(maxCooldownMs, DEFAULT_BLOCKED_COOLDOWN_MS),
            );
          }
          sourceErrors.push(`${source.name}: HTTP ${response.status}`);
          continue;
        }

        const bodyResult = yield* response.text.pipe(Effect.result);
        if (bodyResult._tag === "Failure") {
          sourceErrors.push(`${source.name}: failed to read response body`);
          continue;
        }

        const body = bodyResult.success;
        if (!isRecognizedCodexResetFeedPayload(body)) {
          cooldownUntilBySource.set(
            source.name,
            nowMs + Math.min(maxCooldownMs, DEFAULT_BLOCKED_COOLDOWN_MS),
          );
          sourceErrors.push(`${source.name}: unexpected non-feed response`);
          continue;
        }

        cooldownUntilBySource.delete(source.name);
        return {
          tweets: parseSyndicationTimelineTweets(body, normalized),
          source: source.name,
        } satisfies CodexResetFeedFetchResult;
      }

      const detail =
        sourceErrors.length > 0
          ? `All feed sources failed (${sourceErrors.join("; ")})`
          : `No feed sources available for @${normalized}`;
      return yield* new CodexResetFeedFetchError({
        message: sanitizeFeedErrorMessage(detail),
      });
    });

    if (options?.httpClient) {
      return yield* fetchWithClient(options.httpClient);
    }

    const clientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    if (Option.isSome(clientOption)) {
      return yield* fetchWithClient(clientOption.value);
    }

    return yield* Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return yield* fetchWithClient(client);
    }).pipe(Effect.provide(FetchHttpClient.layer));
  });
}

export function codexResetFeedStatusEquals(
  left: CodexResetFeedStatus | undefined,
  right: CodexResetFeedStatus | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.state !== right.state ||
    left.lastCheckedAt !== right.lastCheckedAt ||
    left.lastSuccessAt !== right.lastSuccessAt ||
    left.lastSource !== right.lastSource ||
    left.lastError !== right.lastError ||
    left.consecutiveFailures !== right.consecutiveFailures ||
    left.handles.length !== right.handles.length
  ) {
    return false;
  }
  for (let i = 0; i < left.handles.length; i += 1) {
    if (left.handles[i] !== right.handles[i]) return false;
  }
  return true;
}

function makeDisabledStatus(): CodexResetFeedStatus {
  return {
    state: "disabled",
    handles: [],
    consecutiveFailures: NonNegativeInt.make(0),
  };
}

function makeIdleStatus(handles: ReadonlyArray<string>): CodexResetFeedStatus {
  return {
    state: "idle",
    handles: handles.map((handle) => TrimmedNonEmptyString.make(handle)),
    consecutiveFailures: NonNegativeInt.make(0),
  };
}

function normalizeFetchResult(
  result: ReadonlyArray<CodexResetFeedTweet> | CodexResetFeedFetchResult,
): CodexResetFeedFetchResult {
  if (Array.isArray(result)) {
    return { tweets: result };
  }
  return result as CodexResetFeedFetchResult;
}

function sortTweetsOldestFirst(
  tweets: ReadonlyArray<CodexResetFeedTweet>,
): ReadonlyArray<CodexResetFeedTweet> {
  return [...tweets].toSorted((left, right) => {
    const leftNumeric = NUMERIC_TWEET_ID_PATTERN.test(left.tweetId);
    const rightNumeric = NUMERIC_TWEET_ID_PATTERN.test(right.tweetId);
    if (leftNumeric && rightNumeric) {
      const a = BigInt(left.tweetId);
      const b = BigInt(right.tweetId);
      return a < b ? -1 : a > b ? 1 : 0;
    }
    return 0;
  });
}

const loadPersistedStateFromDisk = Effect.fn("CodexResetFeedWatcher.loadState")(function* (
  stateFilePath: string,
) {
  const raw = yield* Effect.tryPromise(() => NodeFSP.readFile(stateFilePath, "utf8")).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (raw === null) {
    return { state: EMPTY_PERSISTED_STATE, migrated: false };
  }
  const decoded = decodePersistedStateAny(raw);
  if (Option.isNone(decoded)) {
    return { state: EMPTY_PERSISTED_STATE, migrated: false };
  }
  return upgradePersistedState(decoded.value);
});

const savePersistedStateToDisk = Effect.fn("CodexResetFeedWatcher.saveState")(function* (
  stateFilePath: string,
  state: PersistedWatcherState,
) {
  const dir = NodePath.dirname(stateFilePath);
  const encoded = encodePersistedStateV2(state);
  yield* Effect.tryPromise(async () => {
    await NodeFSP.mkdir(dir, { recursive: true });
    const tmpPath = `${stateFilePath}.tmp.${process.pid}`;
    await NodeFSP.writeFile(tmpPath, encoded, "utf8");
    await NodeFSP.rename(tmpPath, stateFilePath);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Failed to persist Codex reset feed state", {
        path: stateFilePath,
        error: String(error),
      }),
    ),
  );
});

export const makeCodexResetFeedWatcher = (options?: CodexResetFeedWatcherOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    const settingsService = yield* ServerSettingsService;
    const pollIntervalMs = Math.max(1_000, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const initialDelayMs = Math.max(0, options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    const maxBackoffMs = Math.max(pollIntervalMs, options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    const maxAlertAgeMs = Math.max(60_000, options?.maxAlertAgeMs ?? DEFAULT_MAX_ALERT_AGE_MS);
    const fetcher =
      options?.fetcher ??
      makeMultiSourceCodexResetFeedFetcher({
        ...(options?.sources ? { sources: options.sources } : {}),
        maxCooldownMs: maxBackoffMs,
      });

    const stateFilePath = Option.isSome(serverConfig)
      ? NodePath.join(serverConfig.value.stateDir, "codex-reset-feed-state.json")
      : null;

    const loaded =
      stateFilePath !== null
        ? yield* loadPersistedStateFromDisk(stateFilePath)
        : { state: EMPTY_PERSISTED_STATE, migrated: false };
    const stateRef = yield* Ref.make<PersistedWatcherState>(loaded.state);
    let pendingMigrationWrite = loaded.migrated;

    const initialSettings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => null),
    );
    const initialHandles = initialSettings ? resolveCodexResetFeedHandles(initialSettings) : [];
    const statusRef = yield* SubscriptionRef.make<CodexResetFeedStatus>(
      initialHandles.length > 0 ? makeIdleStatus(initialHandles) : makeDisabledStatus(),
    );

    const lock = yield* Semaphore.make(1);
    const alertsPubSub = yield* PubSub.unbounded<CodexResetTweetAlert>();
    const wakeQueue = yield* Queue.sliding<void>(1);

    const updateStatus = (nextStatus: CodexResetFeedStatus) =>
      SubscriptionRef.modify(statusRef, (previous) =>
        codexResetFeedStatusEquals(previous, nextStatus)
          ? [undefined, previous]
          : [undefined, nextStatus],
      );

    const runPoll = Effect.fn("CodexResetFeedWatcher.runPoll")(function* (pollOptions?: {
      readonly bypassCooldown?: boolean;
    }) {
      return yield* lock
        .withPermits(1)(
          Effect.gen(function* () {
            const settings = yield* settingsService.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            if (!settings) {
              return [] as ReadonlyArray<CodexResetTweetAlert>;
            }

            const activeHandles = resolveCodexResetFeedHandles(settings);
            const currentState = yield* Ref.get(stateRef);

            if (activeHandles.length === 0) {
              yield* updateStatus(makeDisabledStatus());
              if (currentState.recentAlerts.length > 0 || pendingMigrationWrite) {
                const nextState: PersistedWatcherState = {
                  ...currentState,
                  recentAlerts: [],
                };
                yield* Ref.set(stateRef, nextState);
                pendingMigrationWrite = false;
                if (stateFilePath !== null) {
                  yield* savePersistedStateToDisk(stateFilePath, nextState);
                }
              }
              return [] as ReadonlyArray<CodexResetTweetAlert>;
            }

            const now = yield* DateTime.now;
            const nowMs = DateTime.toEpochMillis(now);
            const detectedAt = IsoDateTime.make(DateTime.formatIso(now));
            const emitted: Array<CodexResetTweetAlert> = [];
            let stateDirty = pendingMigrationWrite;
            let anyFailure = false;
            let lastError: string | undefined;
            let lastSource: string | undefined;

            // Prune handles that are no longer configured so re-targeting stays bounded and clean.
            const activeLower = new Set(activeHandles.map((handle) => handle.toLowerCase()));
            const nextHandles: Record<string, PersistedHandleState> = {};
            for (const [key, value] of Object.entries(currentState.handles)) {
              if (activeLower.has(key)) {
                nextHandles[key] = value;
              } else {
                stateDirty = true;
              }
            }

            const retainedRecentAlerts = currentState.recentAlerts.filter((alert) =>
              activeLower.has(alert.handle.toLowerCase()),
            );
            if (retainedRecentAlerts.length !== currentState.recentAlerts.length) {
              stateDirty = true;
            }

            for (const handle of activeHandles) {
              const key = handle.toLowerCase();
              const fetched = yield* fetcher(handle, {
                bypassCooldown: pollOptions?.bypassCooldown,
              }).pipe(Effect.result);

              if (fetched._tag === "Failure") {
                anyFailure = true;
                const errorMessage = sanitizeFeedErrorMessage(
                  fetched.failure instanceof Error
                    ? fetched.failure.message
                    : String(fetched.failure),
                );
                lastError = lastError ? `${lastError}; @${handle}: ${errorMessage}` : errorMessage;
                yield* Effect.logWarning("Codex reset feed poll failed", {
                  handle,
                  error: errorMessage,
                });
                continue;
              }

              const { tweets, source } = normalizeFetchResult(fetched.success);
              if (source) {
                lastSource = source;
              }

              const previous = nextHandles[key];
              const seenSet = new Set<string>(previous?.seenIds ?? []);
              const wasSeeded = previous?.seeded === true;
              const previousHighestId =
                previous?.highestSeenId && NUMERIC_TWEET_ID_PATTERN.test(previous.highestSeenId)
                  ? BigInt(previous.highestSeenId)
                  : (() => {
                      const derived = maxNumericTweetId(previous?.seenIds ?? []);
                      return derived !== undefined ? BigInt(derived) : null;
                    })();

              // First observation for a newly targeted handle seeds currently visible posts
              // without replaying old historical tweets as brand-new alerts.
              if (!wasSeeded) {
                let highest = previousHighestId;
                for (const tweet of sortTweetsOldestFirst(tweets)) {
                  if (!NUMERIC_TWEET_ID_PATTERN.test(tweet.tweetId)) continue;
                  seenSet.add(tweet.tweetId);
                  const idBig = BigInt(tweet.tweetId);
                  if (highest === null || idBig > highest) {
                    highest = idBig;
                  }
                }
                nextHandles[key] = {
                  seenIds: [...seenSet].slice(-MAX_SEEN_IDS_PER_HANDLE),
                  ...(highest !== null ? { highestSeenId: highest.toString() } : {}),
                  seeded: true,
                };
                stateDirty = true;
                continue;
              }

              let handleDirty = false;
              let highest = previousHighestId;

              // Process oldest-to-newest so alerts arrive in chronological order and
              // `highestSeenId` advances monotonically across mirrors of varying depth.
              for (const tweet of sortTweetsOldestFirst(tweets)) {
                if (!NUMERIC_TWEET_ID_PATTERN.test(tweet.tweetId)) continue;
                const idBig = BigInt(tweet.tweetId);
                if (seenSet.has(tweet.tweetId)) continue;
                if (previousHighestId !== null && idBig <= previousHighestId) {
                  continue;
                }

                seenSet.add(tweet.tweetId);
                if (highest === null || idBig > highest) {
                  highest = idBig;
                }
                handleDirty = true;

                // Ignore clearly historical tweets (e.g. when upgrading from stale v1
                // syndication state or switching between mirrors with deeper history).
                const tweetTimestampMs = extractCodexResetTweetTimestampMs(tweet);
                if (tweetTimestampMs !== null && nowMs - tweetTimestampMs > maxAlertAgeMs) {
                  continue;
                }

                if (!isCodexResetAnnouncement(tweet.text)) continue;
                const safeUrl = buildSafeCodexResetTweetUrl(tweet.url, handle, tweet.tweetId);
                if (!safeUrl) continue;

                const trimmedText = tweet.text.trim();
                if (trimmedText.length === 0) continue;

                const alert: CodexResetTweetAlert = {
                  tweetId: TrimmedNonEmptyString.make(tweet.tweetId),
                  handle: TrimmedNonEmptyString.make(handle),
                  ...(tweet.authorName?.trim()
                    ? { authorName: TrimmedNonEmptyString.make(tweet.authorName.trim()) }
                    : {}),
                  text: TrimmedNonEmptyString.make(trimmedText),
                  url: TrimmedNonEmptyString.make(safeUrl),
                  ...(tweet.publishedAt
                    ? { publishedAt: IsoDateTime.make(tweet.publishedAt) }
                    : {}),
                  detectedAt,
                };
                emitted.push(alert);
              }

              if (handleDirty) {
                nextHandles[key] = {
                  seenIds: [...seenSet].slice(-MAX_SEEN_IDS_PER_HANDLE),
                  ...(highest !== null ? { highestSeenId: highest.toString() } : {}),
                  seeded: true,
                };
                stateDirty = true;
              }
            }

            let nextRecentAlerts = retainedRecentAlerts;
            if (emitted.length > 0) {
              const emittedIds = new Set(emitted.map((alert) => alert.tweetId));
              const filtered = retainedRecentAlerts.filter(
                (alert) => !emittedIds.has(alert.tweetId),
              );
              const combined = [...filtered, ...emitted];
              nextRecentAlerts =
                combined.length > MAX_RECENT_ALERTS
                  ? combined.slice(combined.length - MAX_RECENT_ALERTS)
                  : combined;
              stateDirty = true;
            }

            if (stateDirty) {
              const nextState: PersistedWatcherState = {
                version: 2,
                handles: nextHandles,
                recentAlerts: nextRecentAlerts,
              };
              yield* Ref.set(stateRef, nextState);
              pendingMigrationWrite = false;
              if (stateFilePath !== null) {
                yield* savePersistedStateToDisk(stateFilePath, nextState);
              }
            }

            for (const alert of emitted) {
              yield* PubSub.publish(alertsPubSub, alert);
            }

            const previousStatus = yield* SubscriptionRef.get(statusRef);
            const nextFailures = anyFailure ? previousStatus.consecutiveFailures + 1 : 0;
            const normalizedHandles = activeHandles.map((handle) =>
              TrimmedNonEmptyString.make(handle),
            );
            const resolvedSource = lastSource
              ? TrimmedNonEmptyString.make(lastSource)
              : previousStatus.lastSource;

            const nextStatus: CodexResetFeedStatus = anyFailure
              ? {
                  state: "error",
                  handles: normalizedHandles,
                  lastCheckedAt: detectedAt,
                  ...(previousStatus.lastSuccessAt
                    ? { lastSuccessAt: previousStatus.lastSuccessAt }
                    : {}),
                  ...(resolvedSource ? { lastSource: resolvedSource } : {}),
                  ...(lastError
                    ? { lastError: TrimmedNonEmptyString.make(sanitizeFeedErrorMessage(lastError)) }
                    : {}),
                  consecutiveFailures: NonNegativeInt.make(nextFailures),
                }
              : {
                  state: "ok",
                  handles: normalizedHandles,
                  lastCheckedAt: detectedAt,
                  lastSuccessAt: detectedAt,
                  ...(resolvedSource ? { lastSource: resolvedSource } : {}),
                  consecutiveFailures: NonNegativeInt.make(0),
                };
            yield* updateStatus(nextStatus);

            return emitted as ReadonlyArray<CodexResetTweetAlert>;
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Codex reset feed poll crashed", {
                  cause: Cause.pretty(cause),
                }).pipe(Effect.as([] as ReadonlyArray<CodexResetTweetAlert>)),
          ),
        );
    });

    const pollOnce: CodexResetFeedWatcherShape["pollOnce"] = runPoll();

    const checkNow: CodexResetFeedWatcherShape["checkNow"] = Effect.gen(function* () {
      yield* runPoll({ bypassCooldown: true });
      return yield* SubscriptionRef.get(statusRef);
    });

    if (options?.disableBackgroundLoop !== true) {
      // React promptly when the user enables/disables or changes the Codex reset handle.
      if (settingsService.subscribeChanges !== undefined) {
        const settingsWatcher = Effect.gen(function* () {
          let previousKey = initialHandles.map((h) => h.toLowerCase()).join(",");
          const changes = yield* settingsService.subscribeChanges;
          yield* changes.pipe(
            Stream.runForEach((nextSettings) =>
              Effect.gen(function* () {
                const nextHandles = resolveCodexResetFeedHandles(nextSettings);
                const nextKey = nextHandles.map((h) => h.toLowerCase()).join(",");
                if (nextKey === previousKey) return;
                previousKey = nextKey;
                if (nextHandles.length === 0) {
                  yield* updateStatus(makeDisabledStatus());
                } else {
                  yield* updateStatus(makeIdleStatus(nextHandles));
                }
                yield* Queue.offer(wakeQueue, undefined);
              }),
            ),
          );
        }).pipe(Effect.ignoreCause({ log: true }));
        yield* settingsWatcher.pipe(Effect.forkScoped);
      }

      const loop = Effect.gen(function* () {
        if (initialDelayMs > 0) {
          yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(initialDelayMs)),
            Queue.take(wakeQueue),
          );
        }
        while (true) {
          yield* pollOnce;
          const status = yield* SubscriptionRef.get(statusRef);
          const backoffExponent = Math.min(status.consecutiveFailures, 6);
          const delayMs = Math.min(maxBackoffMs, pollIntervalMs * Math.pow(2, backoffExponent));
          yield* Effect.raceFirst(Effect.sleep(Duration.millis(delayMs)), Queue.take(wakeQueue));
        }
      });
      yield* loop.pipe(Effect.forkScoped);
    }

    const subscribeAlerts: CodexResetFeedWatcherShape["subscribeAlerts"] = Effect.succeed(
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(alertsPubSub);
          const snapshot = yield* Ref.get(stateRef);
          const replayedIds = new Set(snapshot.recentAlerts.map((alert) => alert.tweetId));
          const live = Stream.fromSubscription(subscription).pipe(
            Stream.filter((alert) => !replayedIds.has(alert.tweetId)),
          );
          return Stream.concat(Stream.fromIterable(snapshot.recentAlerts), live);
        }),
      ),
    );

    const subscribeStatus: CodexResetFeedWatcherShape["subscribeStatus"] = Effect.succeed(
      SubscriptionRef.changes(statusRef).pipe(
        Stream.changesWith((left, right) => codexResetFeedStatusEquals(left, right)),
      ),
    );

    const getStatus: CodexResetFeedWatcherShape["getStatus"] = SubscriptionRef.get(statusRef);

    const getRecentAlerts: CodexResetFeedWatcherShape["getRecentAlerts"] = Ref.get(stateRef).pipe(
      Effect.map((state) => state.recentAlerts),
    );

    return {
      subscribeAlerts,
      subscribeStatus,
      getStatus,
      getRecentAlerts,
      pollOnce,
      checkNow,
    } satisfies CodexResetFeedWatcherShape;
  });

export const CodexResetFeedWatcherLive = Layer.effect(
  CodexResetFeedWatcher,
  makeCodexResetFeedWatcher(),
);
