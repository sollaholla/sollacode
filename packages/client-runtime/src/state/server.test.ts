import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  TrimmedNonEmptyString,
  type CodexResetFeedStatus,
  type CodexResetTweetAlert,
  type ProviderAccountSwitchState,
  type ProviderNewModelsAlert,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleWelcomePayload,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  applyServerConfigProjection,
  createServerEnvironmentAtoms,
  makeEnvironmentServerConfigState,
  projectServerWelcome,
  resolveServerConfigValue,
} from "./server.ts";

import { squashAtomCommandFailure } from "./runtime.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient, config = CONFIG): RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(config),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

describe("server state projection", () => {
  it("applies every config category to the projected snapshot", () => {
    const snapshot = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "snapshot",
      config: CONFIG,
    });
    const settings = {
      ...CONFIG.settings,
      enableAssistantStreaming: false,
    } as typeof CONFIG.settings;
    const projected = applyServerConfigProjection(snapshot, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings },
    });

    const result = Option.getOrThrow(projected);
    expect(result.config.settings).toEqual(settings);
    expect(result.latestEvent.type).toBe("settingsUpdated");
  });

  it("keeps unchanged parts identical across pushes and reconnects", () => {
    const provider = (id: string, checkedAt: string) =>
      ({
        instanceId: id,
        driver: "codex",
        status: "ready",
        checkedAt,
        models: [{ slug: `${id}-model` }],
      }) as unknown as ServerConfig["providers"][number];
    const first = applyServerConfigProjection(
      Option.none(),
      snapshotEvent({ ...CONFIG, providers: [provider("codex", "t0"), provider("grok", "t0")] }),
    );
    const before = Option.getOrThrow(first).config;

    // A push that changes nothing keeps the whole list identical.
    const same = Option.getOrThrow(
      applyServerConfigProjection(first, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: [provider("codex", "t0"), provider("grok", "t0")] },
      } as ServerConfigStreamEvent),
    ).config;
    expect(same.providers).toBe(before.providers);

    // One provider moving keeps the other, and its own unchanged models.
    const moved = Option.getOrThrow(
      applyServerConfigProjection(first, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: [provider("codex", "t1"), provider("grok", "t0")] },
      } as ServerConfigStreamEvent),
    ).config;
    expect(moved.providers).not.toBe(before.providers);
    expect(moved.providers[0]?.checkedAt).toBe("t1");
    expect(moved.providers[0]?.models).toBe(before.providers[0]?.models);
    expect(moved.providers[1]).toBe(before.providers[1]);

    // A reconnect snapshot with the same config changes nothing it carries.
    const reconnected = Option.getOrThrow(
      applyServerConfigProjection(
        first,
        snapshotEvent({ ...CONFIG, providers: [provider("codex", "t0"), provider("grok", "t0")] }),
      ),
    ).config;
    expect(reconnected).toBe(before);
  });

  describe("provider status patches", () => {
    const provider = (id: string, extra: Record<string, unknown> = {}) =>
      ({
        instanceId: id,
        driver: "codex",
        status: "ready",
        checkedAt: "t0",
        slashCommands: [{ name: "big-catalogue" }],
        ...extra,
      }) as unknown as ServerConfig["providers"][number];
    const withProviders = (providers: ServerConfig["providers"]) =>
      Option.some({
        config: { ...CONFIG, providers },
        latestEvent: snapshotEvent(CONFIG),
        source: "live" as const,
      });
    const patchEvent = (payload: unknown): ServerConfigStreamEvent =>
      ({
        version: 1,
        type: "providerStatusesPatch",
        payload,
      }) as unknown as ServerConfigStreamEvent;

    it("replaces a remote Codex catalog on a live patch and on reconnect", () => {
      const catalog = (slug: string) => provider("codex", { models: [{ slug }] });
      const remote = withProviders([catalog("gpt-6.2-sol")]);
      const astra = catalog("gpt-6.3-astra");
      const updated = applyServerConfigProjection(
        remote,
        patchEvent({
          order: ["codex"],
          upserted: [astra],
          volatile: [],
        }),
      );
      expect(Option.getOrThrow(updated).config.providers).toEqual([astra]);
      const reconnected = applyServerConfigProjection(
        updated,
        snapshotEvent({
          ...CONFIG,
          providers: [catalog("gpt-6.2-sol")],
        }),
      );
      expect(Option.getOrThrow(reconnected).config.providers).toEqual([catalog("gpt-6.2-sol")]);
    });

    it("lays volatile fields over the provider already held, leaving its catalogue alone", () => {
      const held = provider("codex", { accountUsage: { used: 1 } });
      const next = applyServerConfigProjection(
        withProviders([held]),
        patchEvent({
          order: ["codex"],
          upserted: [],
          volatile: [{ instanceId: "codex", checkedAt: "t1", accountUsage: { used: 2 } }],
        }),
      );
      const [after] = Option.getOrThrow(next).config.providers as unknown as Array<
        Record<string, unknown>
      >;
      expect(after).toMatchObject({
        checkedAt: "t1",
        accountUsage: { used: 2 },
        slashCommands: [{ name: "big-catalogue" }],
      });
    });

    it("replaces an upserted provider whole and follows the display order", () => {
      const next = applyServerConfigProjection(
        withProviders([provider("codex"), provider("grok")]),
        patchEvent({
          order: ["grok", "opencode", "codex"],
          upserted: [provider("opencode"), provider("grok", { status: "error" })],
          volatile: [],
        }),
      );
      const providers = Option.getOrThrow(next).config.providers;
      expect(providers.map((entry) => entry.instanceId)).toEqual(["grok", "opencode", "codex"]);
      expect(providers[0]?.status).toBe("error");
    });

    it("drops a provider that is missing from the order", () => {
      const next = applyServerConfigProjection(
        withProviders([provider("codex"), provider("grok")]),
        patchEvent({ order: ["codex"], upserted: [], volatile: [] }),
      );
      expect(Option.getOrThrow(next).config.providers.map((entry) => entry.instanceId)).toEqual([
        "codex",
      ]);
    });

    it("ignores a volatile patch for a provider it never received", () => {
      const next = applyServerConfigProjection(
        withProviders([provider("codex")]),
        patchEvent({
          order: ["codex", "ghost"],
          upserted: [],
          volatile: [{ instanceId: "ghost", checkedAt: "t9" }],
        }),
      );
      expect(Option.getOrThrow(next).config.providers.map((entry) => entry.instanceId)).toEqual([
        "codex",
      ]);
    });
  });

  it("applies asynchronously discovered editors", () => {
    const snapshot = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "snapshot",
      config: CONFIG,
    });
    const projected = applyServerConfigProjection(snapshot, {
      version: 1,
      type: "editorsUpdated",
      payload: { availableEditors: ["vscode"] },
    });

    const result = Option.getOrThrow(projected);
    expect(result.config.availableEditors).toEqual(["vscode"]);
    expect(result.latestEvent.type).toBe("editorsUpdated");
  });

  it("accumulates deduplicated providerNewModels alerts and preserves them across subsequent config events", () => {
    const makeAlert = (id: string, driver: string, slug: string): ProviderNewModelsAlert => ({
      id: TrimmedNonEmptyString.make(id),
      providerDriver: ProviderDriverKind.make(driver),
      providerName: TrimmedNonEmptyString.make(driver),
      models: [
        {
          slug: TrimmedNonEmptyString.make(slug),
          name: TrimmedNonEmptyString.make(slug.toUpperCase()),
        },
      ],
      detectedAt: IsoDateTime.make("2026-12-18T12:00:00.000Z"),
    });

    const first = makeAlert("codex:gpt-5.4", "codex", "gpt-5.4");
    const second = makeAlert("claude:opus-4.7", "claudeAgent", "claude-opus-4-7");

    let state = applyServerConfigProjection(Option.none(), snapshotEvent(CONFIG));
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "providerNewModels",
      payload: { alert: first },
    });
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "providerNewModels",
      payload: { alert: second },
    });
    // Replaying an already-captured alert ID is deduplicated.
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "providerNewModels",
      payload: { alert: first },
    });
    // Subsequent unrelated stream events overwrite latestEvent without dropping accumulated alerts.
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "editorsUpdated",
      payload: { availableEditors: ["vscode"] },
    });

    const projected = Option.getOrThrow(state);
    expect(projected.latestEvent.type).toBe("editorsUpdated");
    expect(projected.providerNewModelAlerts).toEqual([first, second]);
  });

  it("accumulates deduplicated codexResetTweet alerts and preserves them across subsequent config events and reconnect snapshots", () => {
    const makeResetAlert = (tweetId: string, text: string): CodexResetTweetAlert => ({
      tweetId: TrimmedNonEmptyString.make(tweetId),
      handle: TrimmedNonEmptyString.make("thsottiaux"),
      authorName: TrimmedNonEmptyString.make("Tibo"),
      text: TrimmedNonEmptyString.make(text),
      url: TrimmedNonEmptyString.make(`https://x.com/thsottiaux/status/${tweetId}`),
      publishedAt: IsoDateTime.make("2026-12-28T00:05:00.000Z"),
      detectedAt: IsoDateTime.make("2026-12-28T00:06:00.000Z"),
    });

    const first = makeResetAlert("2137000000000000001", "Codex usage limits reset!");
    const second = makeResetAlert("2137000000000000002", "Resetting Plus limits now.");
    const status: CodexResetFeedStatus = {
      state: "ok",
      handles: [TrimmedNonEmptyString.make("thsottiaux")],
      lastCheckedAt: IsoDateTime.make("2026-12-28T00:06:00.000Z"),
      lastSuccessAt: IsoDateTime.make("2026-12-28T00:06:00.000Z"),
      lastSource: TrimmedNonEmptyString.make("nitter.perennialte.ch"),
      consecutiveFailures: NonNegativeInt.make(0),
    };

    let state = applyServerConfigProjection(Option.none(), snapshotEvent(CONFIG));
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "codexResetTweet",
      payload: { alert: first },
    });
    // Intervening config stream events overwrite latestEvent without dropping codexResetTweetAlerts.
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings: CONFIG.settings },
    });
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "codexResetFeedStatus",
      payload: { status },
    });
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "codexResetTweet",
      payload: { alert: second },
    });
    // Duplicate tweetId replay is ignored.
    state = applyServerConfigProjection(state, {
      version: 1,
      type: "codexResetTweet",
      payload: { alert: first },
    });
    // Reconnect snapshot preserves accumulated codexResetTweetAlerts.
    state = applyServerConfigProjection(
      state,
      snapshotEvent({ ...CONFIG, codexResetFeedStatus: status }),
    );

    const projected = Option.getOrThrow(state);
    expect(projected.latestEvent.type).toBe("snapshot");
    expect(projected.codexResetTweetAlerts).toEqual([first, second]);
    expect(projected.config.codexResetFeedStatus).toEqual(status);
  });

  it("retains welcome when a ready event follows in the same stream chunk", () => {
    const welcome = {
      environment: {} as ServerLifecycleWelcomePayload["environment"],
      cwd: "/repo",
      projectName: "repo",
    } as ServerLifecycleWelcomePayload;
    const [afterWelcome] = projectServerWelcome(Option.none(), {
      type: "welcome",
      payload: welcome,
    });
    const [afterReady, emitted] = projectServerWelcome(afterWelcome, {
      type: "ready",
      payload: {},
    });

    expect(Option.getOrThrow(afterReady)).toBe(welcome);
    expect(emitted).toEqual([]);
  });

  it("prefers an active session config over cache until a live event arrives", () => {
    const cached = { ...CONFIG, settings: { source: "cache" } } as unknown as ServerConfig;
    const initial = { ...CONFIG, settings: { source: "session" } } as unknown as ServerConfig;
    const live = { ...CONFIG, settings: { source: "live" } } as unknown as ServerConfig;

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it.effect("starts from cached configuration and persists the live projection", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const savedConfigs = yield* Queue.unbounded<ServerConfig>();
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.some(CONFIG)),
        saveServerConfig: (_environmentId, config) => Queue.offer(savedConfigs, config),
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const state = yield* makeEnvironmentServerConfigState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          );
          expect(Option.getOrThrow(yield* SubscriptionRef.get(state)).config).toBe(CONFIG);

          const providers: ServerConfig["providers"] = [];
          yield* Queue.offer(events, {
            version: 1,
            type: "providerStatuses",
            payload: { providers },
          });
          const projected = yield* SubscriptionRef.changes(state).pipe(
            Stream.filter((value) =>
              Option.match(value, {
                onNone: () => false,
                onSome: (projection) => projection.latestEvent.type === "providerStatuses",
              }),
            ),
            Stream.runHead,
          );
          expect(Option.getOrThrow(Option.getOrThrow(projected)).config.providers).toEqual(
            providers,
          );
        }),
      );

      expect((yield* Queue.take(savedConfigs)).providers).toEqual([]);
    }),
  );

  it.effect("does not rewrite cached configuration when no live update arrives", () =>
    Effect.gen(function* () {
      const client = {
        [WS_METHODS.subscribeServerConfig]: () => Stream.empty,
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const savedConfigs = yield* Queue.unbounded<ServerConfig>();
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeed(Option.none()),
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeed(Option.none()),
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeed(Option.some(CONFIG)),
        saveServerConfig: (_environmentId, config) => Queue.offer(savedConfigs, config),
        loadVcsRefs: () => Effect.succeed(Option.none()),
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });

      yield* Effect.scoped(
        makeEnvironmentServerConfigState().pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        ),
      );

      expect(yield* Queue.poll(savedConfigs)).toEqual(Option.none());
    }),
  );
});

it.effect(
  "dispatches catalog refreshes and account changes through the requested environment session",
  () =>
    Effect.gen(function* () {
      const relay = new RelayConnectionTarget({
        environmentId: EnvironmentId.make("relay"),
        label: "Relay",
        viaEnvironmentId: TARGET.environmentId,
        viaLabel: TARGET.label,
        viaHttpBaseUrl: TARGET.httpBaseUrl,
        viaConnectionId: null,
      });
      const ssh = new SshConnectionTarget({
        environmentId: EnvironmentId.make("ssh"),
        label: "SSH",
        connectionId: "ssh-1",
      });
      const legacy = new SshConnectionTarget({
        environmentId: EnvironmentId.make("legacy"),
        label: "Legacy host",
        connectionId: "ssh-legacy",
      });
      const calls: unknown[] = [];
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const flow = {
        id: "auth-flow",
        instanceId,
        status: "waiting_for_code",
      } as ProviderAccountSwitchState;
      const supervisorFor = (target: ConnectionTarget) =>
        Effect.gen(function* () {
          const receive = (tag: string, value: unknown) => (input: unknown) =>
            Effect.sync(() => {
              calls.push({ target, tag, input });
              return value;
            });
          const client = {
            [WS_METHODS.serverRefreshProviders]: receive(WS_METHODS.serverRefreshProviders, {
              providers: [],
            }),
            [WS_METHODS.serverStartProviderAccountSwitch]: receive(
              WS_METHODS.serverStartProviderAccountSwitch,
              flow,
            ),
            [WS_METHODS.serverOpenProviderAccountSwitchAuthLink]: receive(
              WS_METHODS.serverOpenProviderAccountSwitchAuthLink,
              flow,
            ),
            [WS_METHODS.serverSubmitProviderAccountSwitchCode]: receive(
              WS_METHODS.serverSubmitProviderAccountSwitchCode,
              flow,
            ),
            [WS_METHODS.serverUpdateSettings]: receive(
              WS_METHODS.serverUpdateSettings,
              CONFIG.settings,
            ),
          } as unknown as WsRpcProtocolClient;
          return EnvironmentSupervisor.EnvironmentSupervisor.of({
            target,
            state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
            session: yield* SubscriptionRef.make(
              Option.some(
                session(
                  client,
                  target === legacy ? CONFIG : { ...CONFIG, providerAccountManagement: true },
                ),
              ),
            ),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          });
        });
      const supervisors = new Map(
        yield* Effect.forEach([TARGET, relay, ssh, legacy], (target) =>
          supervisorFor(target).pipe(
            Effect.map((supervisor) => [target.environmentId, supervisor] as const),
          ),
        ),
      );
      const run: EnvironmentRegistry["Service"]["run"] = (id, effect) =>
        Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisors.get(id)!,
        );
      const runtime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry, { run } as EnvironmentRegistry["Service"]),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as Persistence.EnvironmentCacheStore["Service"],
          ),
        ),
      );
      const server = createServerEnvironmentAtoms(runtime, {
        initialConfigValueAtom: () => Atom.make(null as ServerConfig | null),
      });
      const atoms = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => atoms.dispose()));
      yield* Effect.promise(async () => {
        const refresh = { instanceId: ProviderInstanceId.make("codex-work") };
        const start = { instanceId, intent: "sign-in" } as const;
        const open = { instanceId, switchId: flow.id };
        const code = { ...open, code: "fixture-code" };
        for (const target of [TARGET, relay, ssh]) {
          const environmentId = target.environmentId;
          expect(
            (await server.refreshProviders.run(atoms, { environmentId, input: refresh }))._tag,
          ).toBe("Success");
          expect(
            (await server.startProviderAccountSwitch.run(atoms, { environmentId, input: start }))
              ._tag,
          ).toBe("Success");
          expect(
            (
              await server.openProviderAccountSwitchAuthLink.run(atoms, {
                environmentId,
                input: open,
              })
            )._tag,
          ).toBe("Success");
          expect(
            (
              await server.submitProviderAccountSwitchCode.run(atoms, {
                environmentId,
                input: code,
              })
            )._tag,
          ).toBe("Success");
        }
        const key = {
          patch: {
            providerApiKeyAccountAction: {
              action: "select",
              instanceId: ProviderInstanceId.make("deepcode"),
              id: "remote-key",
            },
          },
        } as const;
        expect(
          (
            await server.updateSettings.run(atoms, {
              environmentId: relay.environmentId,
              input: key,
            })
          )._tag,
        ).toBe("Success");
        const environmentId = legacy.environmentId;
        const legacyAccountActions = [
          server.startProviderAccountSwitch.run(atoms, { environmentId, input: start }),
          server.startProviderAccountSwitch.run(atoms, {
            environmentId,
            input: { ...start, intent: "reauthenticate" },
          }),
          server.createClaudeAccount.run(atoms, { environmentId, input: {} }),
          server.updateSettings.run(atoms, {
            environmentId,
            input: {
              patch: { ...key.patch, providerInstanceChanges: { [instanceId]: null } },
            },
          }),
        ];
        for (const result of await Promise.all(legacyAccountActions)) {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(squashAtomCommandFailure(result)).toMatchObject({
              message:
                "Update Solla Code on Legacy host to manage provider accounts and instances.",
            });
          }
        }
        expect((await server.updateSettings.run(atoms, { environmentId, input: key }))._tag).toBe(
          "Success",
        );
        expect(calls).toEqual([
          ...[TARGET, relay, ssh].flatMap((target) => [
            { target, tag: WS_METHODS.serverRefreshProviders, input: refresh },
            { target, tag: WS_METHODS.serverStartProviderAccountSwitch, input: start },
            { target, tag: WS_METHODS.serverOpenProviderAccountSwitchAuthLink, input: open },
            { target, tag: WS_METHODS.serverSubmitProviderAccountSwitchCode, input: code },
          ]),
          { target: relay, tag: WS_METHODS.serverUpdateSettings, input: key },
          { target: legacy, tag: WS_METHODS.serverUpdateSettings, input: key },
        ]);
      });
    }),
);
