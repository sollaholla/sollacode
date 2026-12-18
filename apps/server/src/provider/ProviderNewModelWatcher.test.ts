// @effect-diagnostics nodeBuiltinImport:off - Tests persistence of known provider model baselines in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import {
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  TrimmedNonEmptyString,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import {
  ProviderNewModelWatcher,
  makeProviderNewModelWatcher,
  reconcileKnownProviderModels,
} from "./ProviderNewModelWatcher.ts";

function makeProviderSnapshot(input: {
  readonly driver: string;
  readonly instanceId?: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly availability?: ServerProvider["availability"];
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isCustom?: boolean;
  }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId ?? input.driver),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: TrimmedNonEmptyString.make(input.displayName) } : {}),
    enabled: input.enabled ?? true,
    installed: true,
    version: TrimmedNonEmptyString.make("1.0.0"),
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
    ...(input.availability ? { availability: input.availability } : {}),
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: model.isCustom ?? false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("ProviderNewModelWatcher", () => {
  it("seeds silently on first valid snapshot, ignores custom/error/empty lists, and never re-alerts on flapping", () => {
    const t1 = IsoDateTime.make("2026-12-18T12:00:00.000Z");
    const t2 = IsoDateTime.make("2026-12-18T12:05:00.000Z");
    const t3 = IsoDateTime.make("2026-12-18T12:10:00.000Z");
    const initial = { version: 1 as const, providers: {}, recentAlerts: [] };

    // Empty / error snapshots do not seed or alert.
    const errored = reconcileKnownProviderModels(
      initial,
      [
        makeProviderSnapshot({
          driver: "codex",
          status: "error",
          models: [{ slug: "gpt-5.3", name: "GPT-5.3" }],
        }),
        makeProviderSnapshot({
          driver: "claudeAgent",
          status: "ready",
          models: [],
        }),
      ],
      t1,
    );
    assert.strictEqual(errored.dirty, false);
    assert.strictEqual(errored.alerts.length, 0);

    // First valid ready snapshot seeds silently without emitting alerts.
    const seeded = reconcileKnownProviderModels(
      errored.nextState,
      [
        makeProviderSnapshot({
          driver: "codex",
          displayName: "Codex",
          models: [
            { slug: "gpt-5.3", name: "GPT-5.3" },
            { slug: "my-custom", name: "My Custom", isCustom: true },
          ],
        }),
      ],
      t1,
    );
    assert.strictEqual(seeded.dirty, true);
    assert.strictEqual(seeded.alerts.length, 0);
    assert.deepEqual(seeded.nextState.providers.codex?.knownSlugs, ["gpt-5.3"]);

    // Adding a custom model must not trigger an alert; adding a real discovered model does.
    const updated = reconcileKnownProviderModels(
      seeded.nextState,
      [
        makeProviderSnapshot({
          driver: "codex",
          displayName: "Codex",
          models: [
            { slug: "gpt-5.3", name: "GPT-5.3" },
            { slug: "gpt-5.4", name: "GPT-5.4" },
            { slug: "another-custom", name: "Another Custom", isCustom: true },
          ],
        }),
      ],
      t2,
    );
    assert.strictEqual(updated.alerts.length, 1);
    assert.strictEqual(updated.alerts[0]?.providerDriver, "codex");
    assert.strictEqual(updated.alerts[0]?.providerName, "Codex");
    assert.deepEqual(
      updated.alerts[0]?.models.map((m) => m.slug),
      ["gpt-5.4"],
    );

    // Transient disappearance followed by reappearance (flapping) must not re-alert.
    const dropped = reconcileKnownProviderModels(
      updated.nextState,
      [
        makeProviderSnapshot({
          driver: "codex",
          displayName: "Codex",
          models: [{ slug: "gpt-5.3", name: "GPT-5.3" }],
        }),
      ],
      t3,
    );
    assert.strictEqual(dropped.alerts.length, 0);

    const reappeared = reconcileKnownProviderModels(
      dropped.nextState,
      [
        makeProviderSnapshot({
          driver: "codex",
          displayName: "Codex",
          models: [
            { slug: "gpt-5.3", name: "GPT-5.3" },
            { slug: "gpt-5.4", name: "GPT-5.4" },
          ],
        }),
      ],
      t3,
    );
    assert.strictEqual(reappeared.alerts.length, 0);
  });

  it.effect(
    "persists known baselines across restarts and replays recent alerts to new subscribers",
    () => {
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-new-models-"));
      const stateDir = NodePath.join(scratch, "state");
      const configLayer = Layer.succeed(ServerConfig, {
        stateDir,
        baseDir: scratch,
      } as never);

      const watcherLayer = Layer.effect(
        ProviderNewModelWatcher,
        makeProviderNewModelWatcher({ disableBackgroundLoop: true }),
      ).pipe(Layer.provide(configLayer));

      return Effect.gen(function* () {
        // Instance 1: seed baseline, then discover a new Claude model.
        yield* Effect.gen(function* () {
          const watcher = yield* ProviderNewModelWatcher;
          const seedAlerts = yield* watcher.checkProviders([
            makeProviderSnapshot({
              driver: "claudeAgent",
              displayName: "Claude",
              models: [{ slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
            }),
          ]);
          assert.strictEqual(seedAlerts.length, 0);

          const liveStream = yield* watcher.subscribeAlerts;
          const collector = yield* Stream.take(liveStream, 1).pipe(
            Stream.runCollect,
            Effect.forkScoped,
          );

          const newAlerts = yield* watcher.checkProviders([
            makeProviderSnapshot({
              driver: "claudeAgent",
              displayName: "Claude",
              models: [
                { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
                { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
              ],
            }),
          ]);
          assert.strictEqual(newAlerts.length, 1);
          assert.deepEqual(
            newAlerts[0]?.models.map((m) => m.name),
            ["Claude Opus 4.6"],
          );

          const received = yield* Fiber.join(collector);
          assert.strictEqual(received.length, 1);
          assert.strictEqual(received[0]?.id, newAlerts[0]?.id);
        }).pipe(Effect.provide(watcherLayer), Effect.scoped);

        // Instance 2 (simulated server restart): loads persisted baseline, replays recent alert,
        // and does not re-emit claude-opus-4-6 when checked again.
        yield* Effect.gen(function* () {
          const watcher = yield* ProviderNewModelWatcher;
          const replayed = yield* watcher.getRecentAlerts;
          assert.strictEqual(replayed.length, 1);
          assert.strictEqual(replayed[0]?.models[0]?.slug, "claude-opus-4-6");

          const duplicateCheck = yield* watcher.checkProviders([
            makeProviderSnapshot({
              driver: "claudeAgent",
              displayName: "Claude",
              models: [
                { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
                { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
              ],
            }),
          ]);
          assert.strictEqual(duplicateCheck.length, 0);

          const subStream = yield* watcher.subscribeAlerts;
          const replayedFromStream = yield* Stream.take(subStream, 1).pipe(Stream.runCollect);
          assert.strictEqual(replayedFromStream.length, 1);
          assert.strictEqual(replayedFromStream[0]?.models[0]?.slug, "claude-opus-4-6");
        }).pipe(Effect.provide(watcherLayer), Effect.scoped);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );
});
