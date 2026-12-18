import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_CODEX_RESET_FEED_HANDLE,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  buildSafeCodexResetTweetUrl,
  isCodexResetAnnouncement,
  makeCodexResetFeedWatcher,
  parseSyndicationTimelineTweets,
  resolveCodexResetFeedHandles,
  type CodexResetFeedTweet,
} from "./CodexResetFeedWatcher.ts";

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

it("validates strict HTTPS X status URLs and reset keyword matching", () => {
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
  // Reject non-HTTPS, unknown domains, mismatched handle, non-numeric IDs.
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
    buildSafeCodexResetTweetUrl("https://x.com/other/status/1234567890", "codex", "1234567890"),
  );
  assert.isNull(buildSafeCodexResetTweetUrl(undefined, "codex", "not-numeric"));

  assert.isTrue(isCodexResetAnnouncement("Weekly Codex limits have been reset for all users."));
  assert.isTrue(isCodexResetAnnouncement("RESET complete!"));
  assert.isFalse(isCodexResetAnnouncement("Preset templates updated today."));
  assert.isFalse(isCodexResetAnnouncement("Resetting soon — wait, no word boundary match."));
});

it("resolves watched handles exclusively from Codex settings", () => {
  assert.deepEqual(resolveCodexResetFeedHandles(DEFAULT_SERVER_SETTINGS), []);

  const enabledDefault = withCodexResetFeed(DEFAULT_SERVER_SETTINGS, { resetFeedEnabled: true });
  assert.deepEqual(resolveCodexResetFeedHandles(enabledDefault), [DEFAULT_CODEX_RESET_FEED_HANDLE]);

  const customHandle = withCodexResetFeed(DEFAULT_SERVER_SETTINGS, {
    resetFeedEnabled: true,
    resetFeedHandle: "  @OpenAIDevs  ",
  });
  assert.deepEqual(resolveCodexResetFeedHandles(customHandle), ["OpenAIDevs"]);
});

it("parses public syndication __NEXT_DATA__ and RSS feeds safely", () => {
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

  const rss = `<rss><channel><item><title>Codex limit reset live</title><link>https://x.com/OpenAI/status/999005</link><pubDate>Fri, 18 Dec 2026 13:00:00 GMT</pubDate></item></channel></rss>`;
  const parsedRss = parseSyndicationTimelineTweets(rss, "OpenAI");
  assert.lengthOf(parsedRss, 1);
  assert.equal(parsedRss[0]?.tweetId, "999005");
  assert.equal(parsedRss[0]?.url, "https://x.com/OpenAI/status/999005");
});

it.effect(
  "seeds without replay, emits matching reset posts once, persists dedup, and handles retargeting",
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
          fetcher: (handle) => Effect.succeed(feedByHandle.get(handle) ?? []),
        }).pipe(Effect.provide(testLayer));

      // First boot: seeds historical tweet 1001 without emitting an alert.
      const watcher1 = yield* makeWatcher();
      const seeded = yield* watcher1.pollOnce;
      assert.lengthOf(seeded, 0);

      // New non-reset tweet + new reset tweet arrive.
      feedByHandle.set("OpenAI", [
        {
          tweetId: "1003",
          handle: "OpenAI",
          authorName: "OpenAI",
          text: "Codex weekly quota reset is now live!",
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

      // Restarting watcher reads persisted dedup state and does not re-emit 1003.
      const watcher2 = yield* makeWatcher();
      const afterRestart = yield* watcher2.pollOnce;
      assert.lengthOf(afterRestart, 0);

      // Re-targeting to a new handle cleanly seeds the new handle and prunes the old one.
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

      feedByHandle.set("OpenAIDevs", [
        {
          tweetId: "2002",
          handle: "OpenAIDevs",
          text: "Fresh Codex reset rolling out now.",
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

class TestFeedFetchError extends Data.TaggedError("TestFeedFetchError")<{
  readonly message: string;
}> {}

it.effect(
  "handles feed fetch errors and HTTP 429 rate limits cleanly without corrupting state and recovers on subsequent polls",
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
      const testLayer = Layer.mergeAll(
        Layer.succeed(ServerConfig, { stateDir: tmpDir } as never),
        Layer.succeed(ServerSettingsService, {
          getSettings: Ref.get(settingsRef),
        } as never),
      );

      const watcher = yield* makeCodexResetFeedWatcher({
        disableBackgroundLoop: true,
        fetcher: (handle) => {
          if (mode === "rate-limit") {
            return Effect.fail(new TestFeedFetchError({ message: "HTTP 429 Too Many Requests" }));
          }
          if (mode === "network-error") {
            return Effect.fail(
              new TestFeedFetchError({ message: "ECONNRESET transient network error" }),
            );
          }
          if (mode === "seed") {
            return Effect.succeed([
              {
                tweetId: "3001",
                handle,
                authorName: "OpenAI",
                text: "Previous reset announcement.",
                url: `https://x.com/${handle}/status/3001`,
              },
            ]);
          }
          return Effect.succeed([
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
          ]);
        },
      }).pipe(Effect.provide(testLayer));

      // Seed initial state cleanly.
      assert.lengthOf(yield* watcher.pollOnce, 0);

      // HTTP 429 rate-limit response returns [] cleanly without crashing or dropping seeded state.
      mode = "rate-limit";
      assert.lengthOf(yield* watcher.pollOnce, 0);

      // Transient network error also returns [] cleanly without corrupting persisted dedup state.
      mode = "network-error";
      assert.lengthOf(yield* watcher.pollOnce, 0);

      // Recovery poll emits only the new reset tweet (3002) and does not replay seeded tweet (3001).
      mode = "recover";
      const recovered = yield* watcher.pollOnce;
      assert.lengthOf(recovered, 1);
      assert.equal(recovered[0]?.tweetId, "3002");
      assert.equal(recovered[0]?.url, "https://x.com/OpenAI/status/3002");

      // Subsequent poll does not duplicate 3002.
      assert.lengthOf(yield* watcher.pollOnce, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
);
