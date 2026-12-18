// @effect-diagnostics nodeBuiltinImport:off - Persists lightweight dedup state under the server stateDir.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  TrimmedNonEmptyString,
  normalizeCodexResetFeedHandle,
  type CodexResetTweetAlert,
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
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";

/**
 * Watches the configured Codex-only X handle for new posts mentioning `reset`
 * and broadcasts deduplicated alerts to subscribed web/desktop clients.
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

export type CodexResetFeedFetcher = (
  handle: string,
) => Effect.Effect<ReadonlyArray<CodexResetFeedTweet>, Error>;

export interface CodexResetFeedWatcherOptions {
  readonly pollIntervalMs?: number;
  readonly initialDelayMs?: number;
  readonly maxBackoffMs?: number;
  readonly fetcher?: CodexResetFeedFetcher;
  readonly disableBackgroundLoop?: boolean;
}

export interface CodexResetFeedWatcherShape {
  readonly subscribeAlerts: Effect.Effect<Stream.Stream<CodexResetTweetAlert>>;
  /** Runs one poll cycle against the currently enabled Codex feed target(s). */
  readonly pollOnce: Effect.Effect<ReadonlyArray<CodexResetTweetAlert>>;
}

export class CodexResetFeedWatcher extends Context.Service<
  CodexResetFeedWatcher,
  CodexResetFeedWatcherShape
>()("t3/provider/CodexResetFeedWatcher") {}

const RESET_KEYWORD_PATTERN = /\breset\b/i;
const NUMERIC_TWEET_ID_PATTERN = /^\d{1,30}$/;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INITIAL_DELAY_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
const MAX_SEEN_IDS_PER_HANDLE = 100;
const FETCH_TIMEOUT_MS = 12_000;

const PersistedHandleStateSchema = Schema.Struct({
  seenIds: Schema.Array(Schema.String),
  seeded: Schema.Boolean,
});

const PersistedWatcherStateSchema = Schema.Struct({
  version: Schema.Literal(1),
  handles: Schema.Record(Schema.String, PersistedHandleStateSchema),
});
type PersistedWatcherState = typeof PersistedWatcherStateSchema.Type;

const decodePersistedState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedWatcherStateSchema),
);
const encodePersistedState = Schema.encodeSync(Schema.fromJsonString(PersistedWatcherStateSchema));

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
  const host = parsed.hostname.toLowerCase();
  if (
    host !== "x.com" &&
    host !== "www.x.com" &&
    host !== "twitter.com" &&
    host !== "www.twitter.com"
  ) {
    return null;
  }
  const match = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,30})(?:\/.*)?$/);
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

  consider(settings.providers.codex.resetFeedEnabled, settings.providers.codex.resetFeedHandle);

  for (const instance of Object.values(settings.providerInstances ?? {})) {
    if (instance.driver !== "codex" || instance.enabled === false) continue;
    const cfg = instance.config as
      | { readonly resetFeedEnabled?: boolean; readonly resetFeedHandle?: string }
      | undefined;
    consider(cfg?.resetFeedEnabled, cfg?.resetFeedHandle);
  }

  return handles;
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Parses public X syndication timeline HTML/JSON responses into normalized tweets.
 */
export function parseSyndicationTimelineTweets(
  body: string,
  expectedHandle: string,
): ReadonlyArray<CodexResetFeedTweet> {
  const normalizedHandle = normalizeCodexResetFeedHandle(expectedHandle);
  if (!normalizedHandle) return [];

  // Next.js __NEXT_DATA__ script payload served by syndication.twitter.com/srv/timeline-profile/screen-name/<handle>
  const nextDataMatch = body.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  const decodeUnknown = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);
  const tweets: Array<CodexResetFeedTweet> = [];
  const seen = new Set<string>();

  if (nextDataMatch?.[1]) {
    const decoded = decodeUnknown(nextDataMatch[1]);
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

  // Fallback: RSS/Atom items (e.g., if a custom mirror/feed returns RSS XML).
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemPattern.exec(body)) !== null) {
    const block = itemMatch[1] ?? "";
    const linkMatch = block.match(/<link>([^<]+)<\/link>/i);
    const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const descMatch = block.match(
      /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i,
    );
    const pubDateMatch = block.match(/<pubDate>([^<]+)<\/pubDate>/i);
    const rawLink = linkMatch?.[1]?.trim() ?? "";
    const idMatch = rawLink.match(/\/status\/(\d{1,30})/);
    if (!idMatch?.[1]) continue;
    const tweetId = idMatch[1];
    const url = buildSafeCodexResetTweetUrl(rawLink, normalizedHandle, tweetId);
    if (!url || seen.has(tweetId)) continue;
    const text = stripHtmlTags(descMatch?.[1] ?? titleMatch?.[1] ?? "");
    if (text.length === 0) continue;
    seen.add(tweetId);
    const parsedMs = pubDateMatch?.[1] ? Date.parse(pubDateMatch[1]) : Number.NaN;
    const publishedAt = Number.isFinite(parsedMs)
      ? DateTime.formatIso(DateTime.makeUnsafe(parsedMs))
      : undefined;
    tweets.push({
      tweetId,
      handle: normalizedHandle,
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

const defaultFetcher: CodexResetFeedFetcher = (handle) =>
  Effect.gen(function* () {
    const normalized = normalizeCodexResetFeedHandle(handle);
    if (!normalized) return [];
    const clientOption = yield* Effect.serviceOption(HttpClient.HttpClient);
    const fetchWithClient = (client: HttpClient.HttpClient) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.get(
          `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(normalized)}`,
        ).pipe(
          HttpClientRequest.setHeader(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          ),
          HttpClientRequest.setHeader("User-Agent", "SollaCode/1.0 (+https://sollacode.app)"),
        );
        const response = yield* client.execute(request).pipe(
          Effect.timeout(Duration.millis(FETCH_TIMEOUT_MS)),
          Effect.mapError(
            (cause) =>
              new CodexResetFeedFetchError({
                message: `Failed to fetch X reset feed for @${normalized}`,
                cause,
              }),
          ),
        );
        if (response.status < 200 || response.status >= 300) {
          return yield* new CodexResetFeedFetchError({
            message: `HTTP ${response.status}`,
          });
        }
        const body = yield* response.text.pipe(
          Effect.mapError(
            (cause) =>
              new CodexResetFeedFetchError({
                message: `Failed to read X reset feed response for @${normalized}`,
                cause,
              }),
          ),
        );
        return parseSyndicationTimelineTweets(body, normalized);
      });

    if (Option.isSome(clientOption)) {
      return yield* fetchWithClient(clientOption.value);
    }
    return yield* Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return yield* fetchWithClient(client);
    }).pipe(Effect.provide(FetchHttpClient.layer));
  });

export const makeCodexResetFeedWatcher = (options?: CodexResetFeedWatcherOptions) =>
  Effect.gen(function* () {
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    const settingsService = yield* ServerSettingsService;
    const fetcher = options?.fetcher ?? defaultFetcher;
    const pollIntervalMs = Math.max(1_000, options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    const initialDelayMs = Math.max(0, options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    const maxBackoffMs = Math.max(pollIntervalMs, options?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);

    const stateFilePath = Option.isSome(serverConfig)
      ? NodePath.join(serverConfig.value.stateDir, "codex-reset-feed-state.json")
      : null;

    const alertsPubSub = yield* PubSub.unbounded<CodexResetTweetAlert>();

    let stateLoaded = false;
    let persistedState: PersistedWatcherState = { version: 1, handles: {} };
    let consecutiveFailures = 0;

    const loadState = Effect.gen(function* () {
      if (stateLoaded || stateFilePath === null) return;
      stateLoaded = true;
      const raw = yield* Effect.tryPromise(() => NodeFSP.readFile(stateFilePath, "utf8")).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (raw === null) return;
      const decoded = decodePersistedState(raw);
      if (Option.isSome(decoded)) {
        persistedState = decoded.value;
      }
    });

    const saveState = Effect.gen(function* () {
      if (stateFilePath === null) return;
      const dir = NodePath.dirname(stateFilePath);
      const encoded = encodePersistedState(persistedState);
      yield* Effect.tryPromise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        const tmpPath = `${stateFilePath}.tmp`;
        await NodeFSP.writeFile(tmpPath, encoded, "utf8");
        await NodeFSP.rename(tmpPath, stateFilePath);
      }).pipe(Effect.ignoreCause({ log: true }));
    });

    const pollOnce: CodexResetFeedWatcherShape["pollOnce"] = Effect.gen(function* () {
      yield* loadState;
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (!settings) return [];

      const activeHandles = resolveCodexResetFeedHandles(settings);
      if (activeHandles.length === 0) {
        consecutiveFailures = 0;
        return [];
      }

      const detectedAt = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const emitted: Array<CodexResetTweetAlert> = [];
      let stateDirty = false;
      let anyFailure = false;

      // Prune stale handles that are no longer configured so re-targeting stays bounded and clean.
      const activeLower = new Set(activeHandles.map((handle) => handle.toLowerCase()));
      const nextHandles: Record<
        string,
        { readonly seenIds: ReadonlyArray<string>; readonly seeded: boolean }
      > = {};
      for (const [key, value] of Object.entries(persistedState.handles)) {
        if (activeLower.has(key)) {
          nextHandles[key] = value;
        } else {
          stateDirty = true;
        }
      }

      for (const handle of activeHandles) {
        const key = handle.toLowerCase();
        const fetched = yield* fetcher(handle).pipe(Effect.result);
        if (fetched._tag === "Failure") {
          anyFailure = true;
          yield* Effect.logDebug("codex reset feed poll failed", {
            handle,
            error: fetched.failure.message,
          });
          continue;
        }

        const tweets = fetched.success;
        const previous = nextHandles[key];
        const seenSet = new Set<string>(previous?.seenIds ?? []);
        const wasSeeded = previous?.seeded === true;

        // First observation for a newly targeted handle seeds currently visible posts
        // without replaying old historical tweets as brand-new alerts.
        if (!wasSeeded) {
          for (const tweet of tweets) {
            if (NUMERIC_TWEET_ID_PATTERN.test(tweet.tweetId)) {
              seenSet.add(tweet.tweetId);
            }
          }
          nextHandles[key] = {
            seenIds: [...seenSet].slice(-MAX_SEEN_IDS_PER_HANDLE),
            seeded: true,
          };
          stateDirty = true;
          continue;
        }

        let handleDirty = false;
        // Process oldest-to-newest among unseen items so alerts arrive in chronological order.
        for (const tweet of [...tweets].toReversed()) {
          if (!NUMERIC_TWEET_ID_PATTERN.test(tweet.tweetId)) continue;
          if (seenSet.has(tweet.tweetId)) continue;
          seenSet.add(tweet.tweetId);
          handleDirty = true;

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
            ...(tweet.publishedAt ? { publishedAt: IsoDateTime.make(tweet.publishedAt) } : {}),
            detectedAt,
          };
          emitted.push(alert);
          yield* PubSub.publish(alertsPubSub, alert);
        }

        if (handleDirty) {
          nextHandles[key] = {
            seenIds: [...seenSet].slice(-MAX_SEEN_IDS_PER_HANDLE),
            seeded: true,
          };
          stateDirty = true;
        }
      }

      if (stateDirty) {
        persistedState = { version: 1, handles: nextHandles };
        yield* saveState;
      }

      consecutiveFailures = anyFailure ? Math.min(consecutiveFailures + 1, 6) : 0;
      return emitted;
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("codex reset feed poll crashed", {
              cause: Cause.pretty(cause),
            }).pipe(Effect.as([] as ReadonlyArray<CodexResetTweetAlert>)),
      ),
    );

    if (options?.disableBackgroundLoop !== true) {
      const loop = Effect.gen(function* () {
        if (initialDelayMs > 0) {
          yield* Effect.sleep(Duration.millis(initialDelayMs));
        }
        while (true) {
          yield* pollOnce;
          const delayMs = Math.min(maxBackoffMs, pollIntervalMs * Math.pow(2, consecutiveFailures));
          yield* Effect.sleep(Duration.millis(delayMs));
        }
      });
      yield* loop.pipe(Effect.forkScoped);
    }

    const subscribeAlerts: CodexResetFeedWatcherShape["subscribeAlerts"] = Effect.succeed(
      Stream.fromPubSub(alertsPubSub),
    );

    return {
      subscribeAlerts,
      pollOnce,
    } satisfies CodexResetFeedWatcherShape;
  });

export const CodexResetFeedWatcherLive = Layer.effect(
  CodexResetFeedWatcher,
  makeCodexResetFeedWatcher(),
);
