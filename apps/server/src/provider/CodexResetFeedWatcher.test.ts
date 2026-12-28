// @effect-diagnostics nodeBuiltinImport:off - Tests state persistence and v1->v2 migration in temp dirs.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_CODEX_RESET_FEED_HANDLE,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  buildSafeCodexResetTweetUrl,
  canonicalizeCodexResetFeedItemUrl,
  extractCodexResetTweetTimestampMs,
  isCodexResetAnnouncement,
  isRecognizedCodexResetFeedPayload,
  makeCodexResetFeedWatcher,
  makeMultiSourceCodexResetFeedFetcher,
  parseRetryAfterMs,
  parseSyndicationTimelineTweets,
  resolveCodexResetFeedHandles,
  type CodexResetFeedTweet,
} from "./CodexResetFeedWatcher.ts";

const encodeUnknownJsonEffect = Schema.encodeEffect(Schema.UnknownFromJsonString);
const decodeUnknownJsonEffect = Schema.decodeUnknownEffect(Schema.UnknownFromJsonString);

function withCodexResetFeed(
  base: ServerSettings,
  patch: { readonly resetFeedEnabled?: boolean; readonly resetFeedHandle?: string },
): ServerSettings {
  return {
    ...base,
    providers: {
      ...base.providers,
      codex: {
        ...base.providers.codex,
        ...patch,
      },
    },
  };
}

it("validates strict HTTPS X status URLs, mirror canonicalization, and inflection-aware reset matching", () => {
  assert.equal(
    buildSafeCodexResetTweetUrl("https://x.com/codex/status/1234567890", "codex", "1234567890"),
    "https://x.com/codex/status/1234567890",
  );
  assert.equal(
    buildSafeCodexResetTweetUrl(
      "https://twitter.com/Codex/status/1234567890?s=20",
      "codex",
      "1234567890",
    ),
    "https://x.com/codex/status/1234567890",
  );
  // Strict builder rejects non-HTTPS, unknown domains, credentials, mismatched handle, non-numeric IDs.
  assert.isNull(
    buildSafeCodexResetTweetUrl("http://x.com/codex/status/1234567890", "codex", "1234567890"),
  );
  assert.isNull(
    buildSafeCodexResetTweetUrl(
      "https://evil.example/codex/status/1234567890",
      "codex",
      "1234567890",
    ),
  );
  assert.isNull(
    buildSafeCodexResetTweetUrl(
      "https://user:pass@x.com/codex/status/1234567890",
      "codex",
      "1234567890",
    ),
  );
  assert.isNull(
    buildSafeCodexResetTweetUrl("https://x.com/other/status/1234567890", "codex", "1234567890"),
  );
  assert.isNull(buildSafeCodexResetTweetUrl(undefined, "codex", "not-numeric"));

  // Feed item canonicalizer accepts HTTPS RSS mirror links and canonicalizes to x.com.
  assert.equal(
    canonicalizeCodexResetFeedItemUrl(
      "https://nitter.perennialte.ch/thsottiaux/status/2137338978378641753#m",
      "thsottiaux",
      "2137338978378641753",
    ),
    "https://x.com/thsottiaux/status/2137338978378641753",
  );
  assert.isNull(
    canonicalizeCodexResetFeedItemUrl(
      "http://nitter.perennialte.ch/thsottiaux/status/2137338978378641753#m",
      "thsottiaux",
      "2137338978378641753",
    ),
  );
  assert.isNull(
    canonicalizeCodexResetFeedItemUrl(
      "https://nitter.perennialte.ch/someoneelse/status/2137338978378641753#m",
      "thsottiaux",
      "2137338978378641753",
    ),
  );

  // Inflection-aware word-boundary matching for reset / resets / resetting.
  assert.isTrue(isCodexResetAnnouncement("Weekly Codex limits have been reset for all users."));
  assert.isTrue(isCodexResetAnnouncement("RESET complete!"));
  assert.isTrue(isCodexResetAnnouncement("Codex usage limit resets hit 3x harder today."));
  assert.isTrue(isCodexResetAnnouncement("Resetting Codex limits right now."));
  assert.isFalse(isCodexResetAnnouncement("Preset templates updated today."));
  assert.isFalse(isCodexResetAnnouncement("Offset calibration complete."));
  assert.isFalse(isCodexResetAnnouncement("Resettable counter value changed."));
});

it("resolves watched handles exclusively from Codex settings with explicit instance precedence", () => {
  assert.deepEqual(resolveCodexResetFeedHandles(DEFAULT_SERVER_SETTINGS), []);

  const enabledDefault = withCodexResetFeed(DEFAULT_SERVER_SETTINGS, { resetFeedEnabled: true });
  assert.deepEqual(resolveCodexResetFeedHandles(enabledDefault), [DEFAULT_CODEX_RESET_FEED_HANDLE]);

  const customHandle = withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
    resetFeedEnabled: true,
    resetFeedHandle: "  @OpenAIDevs  ",
  });
  assert.deepEqual(resolveCodexResetFeedHandles(customHandle), ["OpenAIDevs"]);

  // Explicit default providerInstances.codex supersedes legacy providers.codex.
  const explicitOverride: ServerSettings = {
    ...enabledDefault,
    providerInstances: {
      [ProviderInstanceId.make("codex")]: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { resetFeedEnabled: false, resetFeedHandle: "@thsottiaux" },
      },
      [ProviderInstanceId.make("claudeAgent")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        config: { resetFeedEnabled: true, resetFeedHandle: "@Ignored" },
      },
    },
  };
  assert.deepEqual(resolveCodexResetFeedHandles(explicitOverride), []);
});

it("parses Nitter RSS mirrors, strips quoted tweets, filters retweets, decodes entities, and preserves __NEXT_DATA__ and Atom support", () => {
  const html = `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        timeline: {
          entries: [
            {
              content: {
                tweet: {
                  id_str: "999001",
                  full_text: "Codex usage limits reset!",
                  created_at: "Fri Dec 18 12:00:00 +0000 2026",
                  user: { screen_name: "OpenAI", name: "OpenAI" },
                },
              },
            },
            {
              content: {
                tweet: {
                  id_str: "999002",
                  full_text: "Retweet from someone else about reset",
                  user: { screen_name: "SomeoneElse", name: "Other" },
                },
              },
            },
          ],
        },
      },
    },
  })}</script></html>`;

  const parsedHtml = parseSyndicationTimelineTweets(html, "OpenAI");
  assert.lengthOf(parsedHtml, 1);
  assert.equal(parsedHtml[0]?.tweetId, "999001");
  assert.equal(parsedHtml[0]?.url, "https://x.com/OpenAI/status/999001");
  assert.equal(parsedHtml[0]?.authorName, "OpenAI");

  const nitterRss = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0">
  <channel>
    <title>Tibo / @thsottiaux</title>
    <link>https://nitter.perennialte.ch/thsottiaux</link>
    <item>
      <title>Plus resets didn&apos;t stall — &amp;lt;done&amp;gt; now!</title>
      <dc:creator>@thsottiaux</dc:creator>
      <description><![CDATA[<p>Plus resets didn&apos;t stall — &amp;lt;done&amp;gt; now!</p>
<hr/>
<blockquote>
<b>Tibo (@thsottiaux)</b>
<p>Quoted earlier tweet text</p>
<footer>— <cite><a href="https://nitter.perennialte.ch/thsottiaux/status/2136950463580999714#m">link</a></cite></footer>
</blockquote>]]></description>
      <pubDate>Sun, 27 Dec 2026 01:21:52 GMT</pubDate>
      <link>https://nitter.perennialte.ch/thsottiaux/status/2136995950824673692#m</link>
    </item>
    <item>
      <title>R to @thsottiaux: Resetting limits before 1pm PST today.</title>
      <dc:creator>@thsottiaux</dc:creator>
      <description><![CDATA[<p>Resetting limits before 1pm PST today.</p>]]></description>
      <pubDate>Fri, 25 Dec 2026 19:39:35 GMT</pubDate>
      <link>https://nitter.perennialte.ch/thsottiaux/status/2136547424890200433#m</link>
    </item>
    <item>
      <title>Quoting a post that says reset without adding reset myself</title>
      <dc:creator>@thsottiaux</dc:creator>
      <description><![CDATA[<p>Happy holidays everyone!</p>
<hr/>
<blockquote>
<b>Someone (@other)</b>
<p>Please reset the limits soon!</p>
</blockquote>]]></description>
      <pubDate>Thu, 24 Dec 2026 10:00:00 GMT</pubDate>
      <link>https://nitter.perennialte.ch/thsottiaux/status/2136000000000000001#m</link>
    </item>
    <item>
      <title>RT by @thsottiaux: Another user talking about a reset</title>
      <dc:creator>@OpenAI</dc:creator>
      <description><![CDATA[<p>Another user talking about a reset</p>]]></description>
      <pubDate>Wed, 23 Dec 2026 10:00:00 GMT</pubDate>
      <link>https://nitter.perennialte.ch/OpenAI/status/2135014448427565210#m</link>
    </item>
    <item>
      <title>RT by @thsottiaux: Self retweet of old reset</title>
      <dc:creator>@thsottiaux</dc:creator>
      <description><![CDATA[<p>Self retweet of old reset</p>]]></description>
      <pubDate>Tue, 22 Dec 2026 10:00:00 GMT</pubDate>
      <link>https://nitter.perennialte.ch/thsottiaux/status/2134999999999999999#m</link>
    </item>
  </channel>
</rss>`;

  assert.isTrue(isRecognizedCodexResetFeedPayload(nitterRss));
  assert.isFalse(
    isRecognizedCodexResetFeedPayload(
      "<!DOCTYPE html><html><title>Just a moment...</title></html>",
    ),
  );

  const parsedNitter = parseSyndicationTimelineTweets(nitterRss, "thsottiaux");
  assert.lengthOf(parsedNitter, 3);
  assert.equal(parsedNitter[0]?.tweetId, "2136995950824673692");
  assert.equal(parsedNitter[0]?.url, "https://x.com/thsottiaux/status/2136995950824673692");
  assert.equal(parsedNitter[0]?.authorName, "Tibo");
  assert.equal(parsedNitter[0]?.text, "Plus resets didn't stall — &lt;done&gt; now!");
  assert.isTrue(isCodexResetAnnouncement(parsedNitter[0]!.text));

  // Self-reply reset announcement is retained without Nitter's "R to @handle:" prefix.
  assert.equal(parsedNitter[1]?.tweetId, "2136547424890200433");
  assert.equal(parsedNitter[1]?.text, "Resetting limits before 1pm PST today.");
  assert.isTrue(isCodexResetAnnouncement(parsedNitter[1]!.text));

  // Quoted tweet mentioning "reset" was stripped so the item does not trigger a false positive.
  assert.equal(parsedNitter[2]?.tweetId, "2136000000000000001");
  assert.equal(parsedNitter[2]?.text, "Happy holidays everyone!");
  assert.isFalse(isCodexResetAnnouncement(parsedNitter[2]!.text));

  // Atom feed parsing also canonicalizes mirror URLs.
  const atomFeed = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Acme / @AcmeAI</title>
  <entry>
    <title>Codex resets live</title>
    <link rel="alternate" href="https://mirror.example/AcmeAI/status/999007#m" />
    <published>2026-12-28T10:00:00Z</published>
    <content type="html">&lt;p&gt;Codex resets live&lt;/p&gt;</content>
  </entry>
</feed>`;
  assert.isTrue(isRecognizedCodexResetFeedPayload(atomFeed));
  const parsedAtom = parseSyndicationTimelineTweets(atomFeed, "AcmeAI");
  assert.lengthOf(parsedAtom, 1);
  assert.equal(parsedAtom[0]?.url, "https://x.com/AcmeAI/status/999007");
  assert.equal(parsedAtom[0]?.authorName, "Acme");
});

it("parses Retry-After headers and extracts snowflake timestamps cleanly", () => {
  const nowMs = Date.parse("2026-12-28T12:00:00.000Z");
  assert.equal(parseRetryAfterMs("45", nowMs, 300_000), 45_000);
  assert.equal(parseRetryAfterMs("9999", nowMs, 300_000), 300_000);
  assert.equal(parseRetryAfterMs("Mon, 28 Dec 2026 12:02:00 GMT", nowMs, 300_000), 120_000);
  assert.isNull(parseRetryAfterMs("Mon, 28 Dec 2026 11:00:00 GMT", nowMs, 300_000));
  assert.isNull(parseRetryAfterMs("not-a-date", nowMs, 300_000));

  // Real Twitter snowflake (2026-12-28T00:04:56.931Z) extracts accurate epoch ms; small test IDs return null.
  const realTs = extractCodexResetTweetTimestampMs({ tweetId: "2137338978378641753" });
  assert.isNotNull(realTs);
  assert.isTrue(Math.abs(realTs! - Date.parse("2026-12-28T00:04:56.931Z")) < 2_000);
  assert.isNull(extractCodexResetTweetTimestampMs({ tweetId: "1001" }));
});

it.effect(
  "fails over across RSS mirrors on HTTP 429 + Retry-After and HTML bot-walls, tracks cooldowns, and supports manual cooldown bypass",
  () =>
    Effect.gen(function* () {
      const hits: Array<string> = [];
      let primaryMode: "rate-limit" | "bot-wall" | "ok" = "rate-limit";
      let secondaryMode: "ok" | "error" = "ok";

      const rssBody = (text: string, id: string) =>
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Tibo / @thsottiaux</title><item><title>${text}</title><dc:creator>@thsottiaux</dc:creator><description><![CDATA[<p>${text}</p>]]></description><pubDate>Mon, 28 Dec 2026 12:00:00 GMT</pubDate><link>https://mirror.example/thsottiaux/status/${id}#m</link></item></channel></rss>`;

      const mockHttpClient = HttpClient.make((request) => {
        hits.push(request.url);
        if (request.url.startsWith("https://primary.example/")) {
          if (primaryMode === "rate-limit") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("rate limited", { status: 429, headers: { "retry-after": "120" } }),
              ),
            );
          }
          if (primaryMode === "bot-wall") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response("<!DOCTYPE html><html><title>Attention Required</title></html>", {
                  status: 200,
                  headers: { "content-type": "text/html" },
                }),
              ),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(rssBody("Primary reset live", "2137338978378641754"), {
                status: 200,
                headers: { "content-type": "application/rss+xml" },
              }),
            ),
          );
        }

        if (secondaryMode === "error") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("unavailable", { status: 503 })),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(rssBody("Secondary reset live", "2137338978378641753"), {
              status: 200,
              headers: { "content-type": "application/rss+xml" },
            }),
          ),
        );
      });

      const fetcher = makeMultiSourceCodexResetFeedFetcher({
        httpClient: mockHttpClient,
        sources: [
          { name: "primary.example", buildUrl: (h) => `https://primary.example/${h}/rss` },
          { name: "secondary.example", buildUrl: (h) => `https://secondary.example/${h}/rss` },
        ],
      });

      // First call: primary hits 429 with Retry-After, fails over to secondary cleanly.
      const first = yield* fetcher("thsottiaux");
      assert.equal(first.source, "secondary.example");
      assert.lengthOf(first.tweets, 1);
      assert.equal(first.tweets[0]?.url, "https://x.com/thsottiaux/status/2137338978378641753");
      assert.deepEqual(hits, [
        "https://primary.example/thsottiaux/rss",
        "https://secondary.example/thsottiaux/rss",
      ]);

      // Second call while primary is in Retry-After cooldown: skips primary, hits secondary directly.
      hits.length = 0;
      const second = yield* fetcher("thsottiaux");
      assert.deepEqual(hits, ["https://secondary.example/thsottiaux/rss"]);
      assert.equal(second.source, "secondary.example");

      // After Retry-After (120s) elapses, primary is tried again automatically.
      yield* TestClock.adjust("125 seconds");
      hits.length = 0;
      primaryMode = "bot-wall";
      const afterCooldown = yield* fetcher("thsottiaux");
      assert.deepEqual(hits, [
        "https://primary.example/thsottiaux/rss",
        "https://secondary.example/thsottiaux/rss",
      ]);
      assert.equal(afterCooldown.source, "secondary.example");

      // Manual check (bypassCooldown) retries primary even during bot-wall cooldown.
      hits.length = 0;
      const third = yield* fetcher("thsottiaux", { bypassCooldown: true });
      assert.deepEqual(hits, [
        "https://primary.example/thsottiaux/rss",
        "https://secondary.example/thsottiaux/rss",
      ]);
      assert.equal(third.source, "secondary.example");

      // When all sources fail, returns a concise error naming the failing sources.
      secondaryMode = "error";
      const failed = yield* fetcher("thsottiaux").pipe(Effect.result);
      assert.equal(failed._tag, "Failure");
      if (failed._tag === "Failure") {
        assert.include(failed.failure.message, "primary.example");
        assert.include(failed.failure.message, "secondary.example");
      }

      // Manual check after primary recovers succeeds immediately on primary.
      primaryMode = "ok";
      const recovered = yield* fetcher("thsottiaux", { bypassCooldown: true });
      assert.equal(recovered.source, "primary.example");
      assert.equal(recovered.tweets[0]?.tweetId, "2137338978378641754");
    }),
);

it.effect(
  "seeds without replay, emits reset/resets/resetting alerts, replays recentAlerts on subscribe across restarts, and resets cleanly on handle changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-reset-feed-" });
      const settingsRef = yield* Ref.make<ServerSettings>(
        withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
          resetFeedEnabled: true,
          resetFeedHandle: "@OpenAI",
        }),
      );
      const feedByHandle = new Map<string, ReadonlyArray<CodexResetFeedTweet>>([
        [
          "OpenAI",
          [
            {
              tweetId: "1001",
              handle: "OpenAI",
              authorName: "OpenAI",
              text: "Historical reset announcement before watcher enabled.",
              url: "https://x.com/OpenAI/status/1001",
            },
          ],
        ],
      ]);

      const testLayer = Layer.mergeAll(
        Layer.succeed(ServerConfig, { stateDir: tmpDir } as never),
        Layer.succeed(ServerSettingsService, {
          getSettings: Ref.get(settingsRef),
        } as never),
      );

      const makeWatcher = () =>
        makeCodexResetFeedWatcher({
          disableBackgroundLoop: true,
          fetcher: (handle) =>
            Effect.succeed({
              tweets: feedByHandle.get(handle) ?? [],
              source: "nitter.perennialte.ch",
            }),
        }).pipe(Effect.provide(testLayer));

      // First boot: seeds historical tweet 1001 without emitting an alert.
      const watcher1 = yield* makeWatcher();
      const seeded = yield* watcher1.pollOnce;
      assert.lengthOf(seeded, 0);
      const statusAfterSeed = yield* watcher1.getStatus;
      assert.equal(statusAfterSeed.state, "ok");
      assert.equal(statusAfterSeed.lastSource, "nitter.perennialte.ch");
      assert.equal(statusAfterSeed.consecutiveFailures, 0);

      // New non-reset tweet + new inflected "resetting" tweet arrive.
      feedByHandle.set("OpenAI", [
        {
          tweetId: "1003",
          handle: "OpenAI",
          authorName: "OpenAI",
          text: "Resetting Codex weekly quotas right now!",
          url: "https://x.com/OpenAI/status/1003",
        },
        {
          tweetId: "1002",
          handle: "OpenAI",
          authorName: "OpenAI",
          text: "General product update with no keyword.",
          url: "https://x.com/OpenAI/status/1002",
        },
        {
          tweetId: "1001",
          handle: "OpenAI",
          authorName: "OpenAI",
          text: "Historical reset announcement before watcher enabled.",
          url: "https://x.com/OpenAI/status/1001",
        },
      ]);

      const stream = yield* watcher1.subscribeAlerts;
      const collector = yield* Stream.runCollect(Stream.take(stream, 1)).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const firstBatch = yield* watcher1.pollOnce;
      assert.lengthOf(firstBatch, 1);
      assert.equal(firstBatch[0]?.tweetId, "1003");
      assert.equal(firstBatch[0]?.url, "https://x.com/OpenAI/status/1003");

      const received = yield* Fiber.join(collector);
      assert.lengthOf(received, 1);
      assert.equal(received[0]?.tweetId, "1003");

      // Late subscriber (connecting AFTER pollOnce) receives persisted recentAlerts immediately on subscribe.
      const lateStream = yield* watcher1.subscribeAlerts;
      const replayed = yield* Stream.runCollect(Stream.take(lateStream, 1));
      assert.lengthOf(replayed, 1);
      assert.equal(replayed[0]?.tweetId, "1003");

      // Restarting watcher reads persisted v2 state: replays 1003 on subscribe and does not re-emit on pollOnce.
      const watcher2 = yield* makeWatcher();
      const restartStream = yield* watcher2.subscribeAlerts;
      const replayedAfterRestart = yield* Stream.runCollect(Stream.take(restartStream, 1));
      assert.lengthOf(replayedAfterRestart, 1);
      assert.equal(replayedAfterRestart[0]?.tweetId, "1003");

      // Switching to a deeper mirror that includes an older unseen ID (900) does not replay it (highestSeenId guard).
      feedByHandle.set("OpenAI", [
        ...(feedByHandle.get("OpenAI") ?? []),
        {
          tweetId: "900",
          handle: "OpenAI",
          authorName: "OpenAI",
          text: "Much older reset post from deeper mirror.",
          url: "https://x.com/OpenAI/status/900",
        },
      ]);
      const afterRestart = yield* watcher2.pollOnce;
      assert.lengthOf(afterRestart, 0);

      // Re-targeting to a new handle cleanly seeds the new handle and prunes old handle's recentAlerts.
      feedByHandle.set("OpenAIDevs", [
        {
          tweetId: "2001",
          handle: "OpenAIDevs",
          text: "Old reset post on new handle.",
          url: "https://x.com/OpenAIDevs/status/2001",
        },
      ]);
      yield* Ref.set(
        settingsRef,
        withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
          resetFeedEnabled: true,
          resetFeedHandle: "@OpenAIDevs",
        }),
      );
      assert.lengthOf(yield* watcher2.pollOnce, 0);
      assert.lengthOf(yield* watcher2.getRecentAlerts, 0);

      feedByHandle.set("OpenAIDevs", [
        {
          tweetId: "2002",
          handle: "OpenAIDevs",
          text: "Fresh Codex usage resets rolling out now.",
          url: "https://x.com/OpenAIDevs/status/2002",
        },
        {
          tweetId: "2001",
          handle: "OpenAIDevs",
          text: "Old reset post on new handle.",
          url: "https://x.com/OpenAIDevs/status/2001",
        },
      ]);
      const retargeted = yield* watcher2.pollOnce;
      assert.lengthOf(retargeted, 1);
      assert.equal(retargeted[0]?.tweetId, "2002");
      assert.equal(retargeted[0]?.handle, "OpenAIDevs");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "upgrades cleanly from stale v1 codex-reset-feed-state.json without replaying historical tweets while emitting recent new reset posts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-reset-v1-migration-" });
      const statePath = NodePath.join(tmpDir, "codex-reset-feed-state.json");

      // Simulate a live v1 state seeded from stale syndication data (Nov 2025 snowflake IDs).
      const staleV1State = {
        version: 1,
        handles: {
          thsottiaux: {
            seenIds: ["1991111111111111111", "1991222222222222222"],
            seeded: true,
          },
        },
      };
      const encodedV1State = yield* encodeUnknownJsonEffect(staleV1State);
      yield* Effect.promise(() => NodeFSP.writeFile(statePath, encodedV1State, "utf8"));

      const settingsRef = yield* Ref.make<ServerSettings>(
        withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
          resetFeedEnabled: true,
          resetFeedHandle: "@thsottiaux",
        }),
      );
      const testLayer = Layer.mergeAll(
        Layer.succeed(ServerConfig, { stateDir: tmpDir } as never),
        Layer.succeed(ServerSettingsService, {
          getSettings: Ref.get(settingsRef),
        } as never),
      );

      const nowMs = Date.parse("2026-12-28T18:00:00.000Z");
      yield* TestClock.setTime(nowMs);

      const recentPublishedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 10 * 60_000));
      const ancientPublishedAt = DateTime.formatIso(
        DateTime.makeUnsafe(nowMs - 45 * 24 * 60 * 60_000),
      );
      const tweets: ReadonlyArray<CodexResetFeedTweet> = [
        {
          tweetId: "2137400000000000001",
          handle: "thsottiaux",
          authorName: "Tibo",
          text: "Codex limits reset just landed!",
          url: "https://x.com/thsottiaux/status/2137400000000000001",
          publishedAt: recentPublishedAt,
        },
        {
          tweetId: "2100000000000000001",
          handle: "thsottiaux",
          authorName: "Tibo",
          text: "Old reset from six weeks ago.",
          url: "https://x.com/thsottiaux/status/2100000000000000001",
          publishedAt: ancientPublishedAt,
        },
        {
          tweetId: "2000000000000000001",
          handle: "thsottiaux",
          authorName: "Tibo",
          text: "Ancient reset without pubDate (detected via snowflake age).",
          url: "https://x.com/thsottiaux/status/2000000000000000001",
        },
      ];

      const watcher = yield* makeCodexResetFeedWatcher({
        disableBackgroundLoop: true,
        fetcher: () => Effect.succeed({ tweets, source: "nitter.perennialte.ch" }),
      }).pipe(Effect.provide(testLayer));

      // Only the recent post emits; the ancient post is absorbed without replay.
      const emitted = yield* watcher.pollOnce;
      assert.lengthOf(emitted, 1);
      assert.equal(emitted[0]?.tweetId, "2137400000000000001");

      // Persisted state file is now upgraded to v2 with highestSeenId and recentAlerts.
      const upgradedRaw = yield* Effect.promise(() => NodeFSP.readFile(statePath, "utf8"));
      const upgraded = (yield* decodeUnknownJsonEffect(upgradedRaw)) as {
        readonly version: number;
        readonly handles: Record<string, { readonly highestSeenId?: string }>;
        readonly recentAlerts: ReadonlyArray<{ readonly tweetId: string }>;
      };
      assert.equal(upgraded.version, 2);
      assert.equal(upgraded.handles.thsottiaux?.highestSeenId, "2137400000000000001");
      assert.deepEqual(
        upgraded.recentAlerts.map((a) => a.tweetId),
        ["2137400000000000001"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

class TestFeedFetchError extends Data.TaggedError("TestFeedFetchError")<{
  readonly message: string;
}> {}

it.effect(
  "surfaces watcher health errors on failures, preserves lastSuccessAt, and recovers cleanly via checkNow",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "codex-reset-feed-errors-" });
      const settingsRef = yield* Ref.make<ServerSettings>(
        withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
          resetFeedEnabled: true,
          resetFeedHandle: "@OpenAI",
        }),
      );

      let mode: "seed" | "rate-limit" | "network-error" | "recover" = "seed";
      let lastBypassCooldown: boolean | undefined;
      const testLayer = Layer.mergeAll(
        Layer.succeed(ServerConfig, { stateDir: tmpDir } as never),
        Layer.succeed(ServerSettingsService, {
          getSettings: Ref.get(settingsRef),
        } as never),
      );

      const watcher = yield* makeCodexResetFeedWatcher({
        disableBackgroundLoop: true,
        fetcher: (handle, fetchOptions) => {
          lastBypassCooldown = fetchOptions?.bypassCooldown;
          if (mode === "rate-limit") {
            return Effect.fail(new TestFeedFetchError({ message: "HTTP 429 Too Many Requests" }));
          }
          if (mode === "network-error") {
            return Effect.fail(
              new TestFeedFetchError({ message: "ECONNRESET transient network error" }),
            );
          }
          if (mode === "seed") {
            return Effect.succeed({
              source: "nitter.perennialte.ch",
              tweets: [
                {
                  tweetId: "3001",
                  handle,
                  authorName: "OpenAI",
                  text: "Previous reset announcement.",
                  url: `https://x.com/${handle}/status/3001`,
                },
              ],
            });
          }
          return Effect.succeed({
            source: "nitter.netbub.com",
            tweets: [
              {
                tweetId: "3002",
                handle,
                authorName: "OpenAI",
                text: "Codex usage limits reset after outage!",
                url: `https://x.com/${handle}/status/3002`,
              },
              {
                tweetId: "3001",
                handle,
                authorName: "OpenAI",
                text: "Previous reset announcement.",
                url: `https://x.com/${handle}/status/3001`,
              },
            ],
          });
        },
      }).pipe(Effect.provide(testLayer));

      // Seed initial state cleanly.
      assert.lengthOf(yield* watcher.pollOnce, 0);
      const seededStatus = yield* watcher.getStatus;
      assert.equal(seededStatus.state, "ok");
      assert.isDefined(seededStatus.lastSuccessAt);

      // HTTP 429 rate-limit response surfaces error status while preserving lastSuccessAt.
      mode = "rate-limit";
      assert.lengthOf(yield* watcher.pollOnce, 0);
      const rateLimitedStatus = yield* watcher.getStatus;
      assert.equal(rateLimitedStatus.state, "error");
      assert.equal(rateLimitedStatus.consecutiveFailures, 1);
      assert.equal(rateLimitedStatus.lastError, "HTTP 429 Too Many Requests");
      assert.equal(rateLimitedStatus.lastSuccessAt, seededStatus.lastSuccessAt);

      // Transient network error increments consecutiveFailures without corrupting persisted dedup state.
      mode = "network-error";
      assert.lengthOf(yield* watcher.pollOnce, 0);
      const netErrStatus = yield* watcher.getStatus;
      assert.equal(netErrStatus.state, "error");
      assert.equal(netErrStatus.consecutiveFailures, 2);
      assert.equal(netErrStatus.lastError, "ECONNRESET transient network error");

      // Manual checkNow bypasses cooldown, recovers status to ok, and emits only new tweet 3002.
      mode = "recover";
      const recoveredStatus = yield* watcher.checkNow;
      assert.equal(lastBypassCooldown, true);
      assert.equal(recoveredStatus.state, "ok");
      assert.equal(recoveredStatus.consecutiveFailures, 0);
      assert.equal(recoveredStatus.lastSource, "nitter.netbub.com");
      assert.isUndefined(recoveredStatus.lastError);

      const recent = yield* watcher.getRecentAlerts;
      assert.lengthOf(recent, 1);
      assert.equal(recent[0]?.tweetId, "3002");

      // Subsequent poll does not duplicate 3002.
      assert.lengthOf(yield* watcher.pollOnce, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
);
