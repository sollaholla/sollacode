import {
  EnvironmentId,
  VmAgentId,
  VmAgentMessagesError,
  type VmAgentMessagesContact,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect } from "vite-plus/test";

import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { makeRemoteMessagesBridge, type RemoteMessagesTransport } from "./RemoteMessagesBridge.ts";
import {
  REMOTE_MESSAGES_LEASE_MS,
  type RemoteMessagesRequest,
  type RemoteMessagesResponse,
} from "./remoteMessagesProtocol.ts";
import { makeConnectedAgentHost } from "./testing/connectedAgentHost.ts";

const SOURCE = {
  environmentId: EnvironmentId.make("studio-pc"),
  label: "Studio PC",
  bearerToken: "test-token",
  httpBaseUrl: "https://example.test",
};
const FRIEND: VmAgentMessagesContact = {
  handle: "+15555550142",
  name: "Alex Rivera",
  mode: "reply",
  instructions: null,
};

const unreachable = new VmAgentMessagesError({ detail: "Couldn't reach the other computer." });

/** What a build from before texting notes makes of a request, and answers. */
const withoutNewRequestFields = (request: RemoteMessagesRequest): RemoteMessagesRequest => {
  if (request.action !== "sync") return request;
  const { announce: _announce, replaces: _replaces, ...rest } = request;
  return rest;
};
const withoutFlag = (response: RemoteMessagesResponse): RemoteMessagesResponse => {
  if (response.kind !== "updates" && response.kind !== "ok") return response;
  const { textingNudge: _textingNudge, ...rest } = response;
  return rest;
};

/** A Mac and an agent's computer, joined by a connection the test can break. */
const makeComputers = Effect.fn("makeComputers")(function* (
  status: "running" | "stopped" = "running",
) {
  const host = yield* makeConnectedAgentHost(status);
  const database = yield* Layer.build(Layer.fresh(NodeSqliteClient.layerMemory()));
  yield* runMigrations().pipe(Effect.provide(database));
  const link = {
    /**
     * `asleep`: requests hang. `reply-lost`: they arrive but their answers don't.
     * `unshared`: the desktop app hasn't published the computer yet.
     */
    state: "up" as "up" | "down" | "asleep" | "reply-lost" | "unshared",
    /** The agent's computer runs a build from before texting notes. */
    old: false,
    /** Stands in for the other computer's answer. */
    answer: null as ((request: RemoteMessagesRequest) => RemoteMessagesResponse | null) | null,
    /** Holds an answer back until the test lets it through. */
    hold: null as ((request: RemoteMessagesRequest) => Effect.Effect<void>) | null,
  };
  const calls: Array<RemoteMessagesRequest> = [];
  const transport: RemoteMessagesTransport = {
    relays: {
      get: (environmentId) =>
        Effect.sync(() =>
          link.state !== "unshared" && environmentId === SOURCE.environmentId
            ? Option.some(SOURCE)
            : Option.none(),
        ),
      publish: () => Effect.void,
      renewToken: () => Effect.void,
      sources: Effect.sync(() => (link.state === "unshared" ? [] : [SOURCE])),
      list: Stream.empty,
    },
    request: (_source, request) =>
      Effect.gen(function* () {
        calls.push(request);
        if (link.state === "down") return yield* unreachable;
        if (link.state === "asleep") return yield* Effect.never;
        const canned = link.answer?.(request) ?? null;
        if (canned !== null) return canned;
        const sentBefore = host.nudges.length;
        const response = yield* host
          .handle(link.old ? withoutNewRequestFields(request) : request)
          .pipe(Effect.orDie);
        if (link.old) host.nudges.length = sentBefore;
        const answer = link.old ? withoutFlag(response) : response;
        if (link.state === "reply-lost") return yield* unreachable;
        if (link.hold !== null) yield* link.hold(request);
        return answer;
      }),
  };
  const start = makeRemoteMessagesBridge(transport, () => new Set()).pipe(Effect.provide(database));
  let bridge = yield* start;
  const names = new Map<string, string>();

  return {
    link,
    calls,
    addAgent: host.addAgent,
    vmAgentId: host.vmAgentId,
    /** The notes in the agent's chat. The engine runs a repeated command only once. */
    notes: () => [...new Set(host.nudges.map(({ commandId }) => commandId as string))],
    kinds: () =>
      [...new Set(host.nudges.map(({ commandId }) => commandId as string))].map((id) =>
        id.startsWith("texting-enabled:") ? "on" : "off",
      ),
    /** Every note sent, repeats included. */
    sent: () => host.nudges.length,
    /** The Mac's server starts again on the same database. */
    restart: Effect.gen(function* () {
      bridge = yield* start;
    }),
    set: (
      enabled: boolean,
      contacts?: ReadonlyArray<VmAgentMessagesContact>,
      vmAgentId: VmAgentId = host.vmAgentId,
    ) =>
      Effect.suspend(() =>
        bridge.setAgent({
          environmentId: SOURCE.environmentId,
          vmAgentId,
          enabled,
          ...(contacts === undefined ? {} : { contacts }),
        }),
      ),
    poll: (connected = true) =>
      Effect.suspend(() =>
        bridge.poll(
          () => connected,
          () => "",
          Effect.succeed(names),
          () => Effect.void,
          () => Effect.succeed({ kind: "error", detail: "No history in this test." }),
        ),
      ),
    agent: (vmAgentId: VmAgentId = host.vmAgentId) =>
      Effect.suspend(() => bridge.list(names)).pipe(
        Effect.map((agents) => agents.find((entry) => entry.vmAgentId === vmAgentId)),
      ),
    savedRoutes: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql`
        SELECT key FROM vm_agent_messages_state WHERE key LIKE 'remote-route:%'
      `).length;
    }).pipe(Effect.provide(database)),
  };
});

it.effect("tells the agent once each way when its computer is up to date", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
    yield* mac.poll();
    yield* mac.set(true, [FRIEND]);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on"]);

    yield* mac.set(false);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off"]);
    expect(yield* mac.agent()).toMatchObject({ enabled: false, contacts: [FRIEND] });
    expect((yield* mac.agent())?.textingNote).toBeUndefined();

    yield* mac.set(true);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off", "on"]);
  }),
);

it.effect("says the agent wasn't told when its computer is too old, until it is updated", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    mac.link.old = true;
    yield* mac.set(true);
    expect(yield* mac.agent()).toMatchObject({ enabled: true, textingNote: "outdated" });
    yield* mac.poll();
    expect(yield* mac.agent()).toMatchObject({ enabled: true, textingNote: "outdated" });

    // Updating that computer delivers the note that was missed.
    mac.link.old = false;
    yield* mac.poll();
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on"]);
    expect(yield* mac.agent()).toMatchObject({ enabled: true });
    expect((yield* mac.agent())?.textingNote).toBeUndefined();

    mac.link.old = true;
    yield* mac.set(false);
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "outdated" });
    yield* mac.restart;
    yield* mac.poll();
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "outdated" });

    mac.link.old = false;
    yield* mac.poll();
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
    expect(yield* mac.savedRoutes).toBe(0);
  }),
);

it.effect("delivers a turn-off its computer missed, once, after a restart and a reconnect", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    mac.link.state = "down";
    yield* mac.set(false);
    const pending = yield* mac.agent();
    expect(pending).toMatchObject({ enabled: false, textingNote: "waiting" });
    expect(pending?.address).toBeUndefined();
    yield* mac.poll();

    // After a restart nothing is shared until the desktop app publishes its computers again.
    mac.link.state = "unshared";
    yield* mac.restart;
    yield* mac.poll(false);
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });
    expect(mac.kinds()).toEqual(["on"]);

    // Messages is paused and no agent has texting on: the note still goes out.
    mac.link.state = "up";
    yield* mac.poll(false);
    yield* mac.poll(false);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off"]);
    expect(mac.sent()).toBe(2);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
    expect(yield* mac.savedRoutes).toBe(0);
  }),
);

it.effect("keeps a missed turn-off when the other computer answers with an error", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true, [FRIEND]);
    mac.link.answer = (request) =>
      request.action === "revoke" ? { kind: "error", detail: "Busy." } : null;
    yield* mac.set(false);
    yield* mac.poll();
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });
    expect(mac.kinds()).toEqual(["on"]);

    mac.link.answer = null;
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off"]);
    // The people stay saved for the next time texting is turned on.
    expect(yield* mac.agent()).toMatchObject({ enabled: false, contacts: [FRIEND] });
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
  }),
);

it.effect("turning texting back on cancels a turn-off the agent never heard of", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);

    // Back on while its computer is still away, across a restart of the Mac's server.
    mac.link.state = "down";
    yield* mac.set(false);
    yield* mac.set(true);
    expect(yield* mac.agent()).toMatchObject({ enabled: true, textingNote: "waiting" });
    yield* mac.restart;
    mac.link.state = "up";
    yield* mac.poll();
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "on"]);
    expect(yield* mac.agent()).toMatchObject({ enabled: true });
    expect((yield* mac.agent())?.textingNote).toBeUndefined();

    // Back on after it reconnected, before the retry.
    mac.link.state = "down";
    yield* mac.set(false);
    mac.link.state = "up";
    yield* mac.set(true, [FRIEND]);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "on", "on"]);
    expect(yield* mac.agent()).toMatchObject({ enabled: true, contacts: [FRIEND] });
    expect((yield* mac.agent())?.textingNote).toBeUndefined();

    // Off, on and off again while it is away: only the last one is told, once.
    mac.link.state = "down";
    yield* mac.set(false);
    yield* mac.set(true);
    yield* mac.set(false);
    mac.link.state = "up";
    yield* mac.poll();
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "on", "on", "off"]);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
  }),
);

it.effect("doesn't keep the person waiting for a computer that is asleep", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    mac.link.state = "down";
    yield* mac.set(false);
    mac.link.state = "asleep";
    const saving = yield* mac.set(true).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(saving);
    mac.link.state = "up";
    expect(yield* mac.agent()).toMatchObject({ enabled: true, textingNote: "waiting" });
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "on"]);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
  }),
);

it.effect("turns texting back on for a computer too old to swap routes itself", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    mac.link.old = true;
    yield* mac.set(true);
    mac.link.state = "down";
    yield* mac.set(false);
    mac.link.state = "up";
    yield* mac.set(true);
    expect(yield* mac.agent()).toMatchObject({ enabled: true, textingNote: "outdated" });
    mac.link.old = false;
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on"]);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
  }),
);

it.effect("says texting is back on when the turn-off had landed but its answer was lost", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    mac.link.state = "reply-lost";
    yield* mac.set(false);
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });
    mac.link.state = "down";
    yield* mac.set(true);
    mac.link.state = "up";
    yield* mac.poll();
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off", "on"]);
    yield* mac.set(false);
    yield* mac.poll();
    expect(mac.kinds()).toEqual(["on", "off", "on", "off"]);
  }),
);

it.effect("ignores an answer to a change that has since been reversed", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    /** Runs `during` while the other computer's answer to `action` is on its way back. */
    const whileAnswering = <E>(
      action: RemoteMessagesRequest["action"],
      during: Effect.Effect<void, E>,
    ) =>
      Effect.gen(function* () {
        const arrived = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        mac.link.hold = (request) =>
          request.action === action
            ? Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void;
        const polling = yield* mac.poll().pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(arrived);
        mac.link.hold = null;
        yield* during;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(polling);
      });

    // A poll answered after texting was turned off must not end the retry.
    yield* whileAnswering(
      "sync",
      Effect.gen(function* () {
        mac.link.state = "down";
        yield* mac.set(false);
      }),
    );
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });

    // A retry answered after texting was turned back on must not remove the agent.
    mac.link.state = "up";
    yield* whileAnswering("revoke", mac.set(true));
    yield* mac.poll();
    expect(yield* mac.agent()).toMatchObject({ enabled: true });
    expect(mac.kinds()).toEqual(["on", "off", "on"]);
  }),
);

it.effect("never wakes a stopped agent, and has nothing left to say about it", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers("stopped");
    mac.link.old = true;
    yield* mac.set(true);
    mac.link.old = false;
    yield* mac.poll();
    mac.link.state = "down";
    yield* mac.set(false);
    mac.link.state = "up";
    yield* mac.poll();
    expect(mac.notes()).toEqual([]);
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
  }),
);

it.effect("stays off when another Mac took the agent over in the meantime", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    yield* mac.set(true);
    mac.link.state = "down";
    yield* mac.set(false);
    yield* TestClock.adjust(REMOTE_MESSAGES_LEASE_MS + 1);
    mac.link.state = "up";
    mac.link.answer = (request) =>
      request.action === "sync"
        ? { kind: "error", detail: "This agent already uses Messages through another Mac." }
        : null;
    const refused = yield* mac.set(true).pipe(Effect.flip);
    expect(refused.detail).toContain("another Mac");
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });
    yield* mac.restart;
    expect(yield* mac.agent()).toMatchObject({ enabled: false, textingNote: "waiting" });
  }),
);

it.effect("asks a computer that doesn't answer once per pass, however many agents it has", () =>
  Effect.gen(function* () {
    const mac = yield* makeComputers();
    const second = VmAgentId.make("second-agent");
    yield* mac.addAgent(second, "Second");
    yield* mac.set(true);
    yield* mac.set(true, undefined, second);
    mac.link.state = "down";
    yield* mac.set(false);
    yield* mac.set(false, undefined, second);
    mac.calls.length = 0;
    yield* mac.poll();
    expect(mac.calls).toHaveLength(1);

    mac.link.state = "up";
    yield* mac.poll();
    expect((yield* mac.agent())?.textingNote).toBeUndefined();
    expect((yield* mac.agent(second))?.textingNote).toBeUndefined();
    expect(mac.kinds()).toEqual(["on", "on", "off", "off"]);
  }),
);
