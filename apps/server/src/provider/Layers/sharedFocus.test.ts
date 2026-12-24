import {
  MessageId,
  type ProviderRuntimeEvent,
  RuntimeItemId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { KimiAccountUsage } from "@t3tools/shared/kimiUsage";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { BUILT_IN_DRIVERS } from "../builtInDrivers.ts";
import type { ProviderCapacityWaitStatus } from "../Services/ProviderAdapter.ts";
import { publishSharedThreadObservation } from "../sharedConversationRegistry.ts";
import { makeFleet, settle } from "../testUtils/sharedFleet.ts";

/**
 * One background job at a time, people in between, a new conversation for new background work,
 * and no background work that would spend what people need.
 */

const MINUTE = 60_000;
type Fleet = Effect.Success<ReturnType<typeof makeFleet>>;

const focusFleet = Effect.fn("focusFleet")(function* (
  options: Partial<Parameters<typeof makeFleet>[0]> = {},
) {
  let conversations = 0;
  const fleet = yield* makeFleet({
    provider: "claudeAgent",
    ...options,
    onConversation: () => {
      conversations += 1;
    },
  });
  const waits = new Map<string, Array<ProviderCapacityWaitStatus | null>>();
  const outcomes = new Map<string, "sent" | string>();
  /** Sends as the server does: open the chat, wait for a place, then start the turn. */
  const send = Effect.fn("send")(function* (name: string, background = name.startsWith("build")) {
    const threadId = ThreadId.make(name);
    yield* fleet.open(threadId);
    const message = {
      threadId,
      messageId: MessageId.make(`${background ? "vibe:" : "message:"}${name}`),
      input: `Do ${name}`,
    };
    const seen: Array<ProviderCapacityWaitStatus | null> = [];
    waits.set(name, seen);
    yield* fleet.adapter.withTurnAdmission!(
      message,
      fleet.adapter.sendTurn(message).pipe(Effect.map((turn) => ({ turn }))),
      (status) => Effect.sync(() => void seen.push(status)),
    ).pipe(
      Effect.match({
        onSuccess: () => void outcomes.set(name, "sent"),
        onFailure: (error) => void outcomes.set(name, error._tag),
      }),
      Effect.forkScoped,
    );
    yield* settle;
  });
  const requestOf = (name: string) =>
    fleet.prompts.findLast(
      ({ envelope }) => envelope.type === "request" && envelope.chatId === name,
    )?.envelope;
  const say = (name: string, type: "working" | "waiting" | "final") =>
    Effect.gen(function* () {
      const { requestId } = requestOf(name)!;
      fleet.reply(ThreadId.make(name), requestId!, type, type === "final" ? "Done" : undefined);
      yield* settle;
    });
  /** The provider's turn ends, as it does when no request is left. */
  const endTurn = Effect.gen(function* () {
    fleet.emitHost("turn.completed", { state: "completed" });
    yield* settle;
  });
  const size = (usedTokens: number) =>
    Effect.gen(function* () {
      fleet.emitHost("thread.token-usage.updated", { usage: { usedTokens } });
      yield* settle;
    });
  return {
    ...fleet,
    waits,
    outcomes,
    send,
    say,
    endTurn,
    size,
    started: () =>
      fleet.prompts.flatMap(({ envelope }) =>
        envelope.type === "request" ? [String(envelope.chatId)] : [],
      ),
    conversations: () => conversations,
  };
});

const usageReport = (fleet: Fleet, percent: number, resetInMs: number, type = "five_hour") =>
  Effect.gen(function* () {
    fleet.emitHost("account.rate-limits.updated", {
      rateLimits: {
        rate_limit_info: {
          status: "allowed",
          rateLimitType: type,
          utilization: percent / 100,
          resetsAt: (fleet.startedAt + (yield* fleet.elapsed) + resetInMs) / 1_000,
        },
      },
    });
    yield* settle;
  });
/** A provider that finishes one request before it takes the next. */
const ONE_REQUEST_AT_A_TIME = {
  capabilities: {
    sessionModelSwitch: "in-session",
    liveSteering: "unsupported",
    messageDeliveryReceipts: false,
  },
} as const;
const notices = (fleet: Fleet, name: string) =>
  fleet.emitted.flatMap((event: ProviderRuntimeEvent) =>
    event.type === "runtime.warning" && event.threadId === name ? [event.payload.message] : [],
  );

describe("focused shared mode", () => {
  it.effect("runs one background job at a time, and lets people join it", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      yield* fleet.send("person-1");
      yield* fleet.send("person-2");
      assert.deepStrictEqual(fleet.started(), ["build-1", "person-1", "person-2"]);
      assert.deepInclude(fleet.waits.get("build-2")!.at(-1), {
        queuePosition: 1,
        queueTotal: 1,
        // It waits for the one background place, whatever people do.
        limit: 1,
        activeCount: 1,
      });
      assert.notProperty(fleet.waits.get("build-2")!.at(-1), "savingUsage");

      yield* fleet.say("person-1", "final");
      assert.lengthOf(fleet.started(), 3);
      yield* fleet.say("build-1", "final");
      assert.strictEqual(fleet.started().at(-1), "build-2");
      assert.isNull(fleet.waits.get("build-2")!.at(-1));
      assert.strictEqual(fleet.conversations(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("serves people first, but not forever", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet({ shared: { maxActiveRequests: 1 } });
      yield* fleet.send("person-0");
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      for (const n of [1, 2, 3, 4, 5]) yield* fleet.send(`person-${n}`);
      for (let served = 0; served < 7; served += 1) {
        yield* fleet.say(fleet.started().at(-1)!, "final");
      }
      assert.deepStrictEqual(fleet.started(), [
        "person-0",
        "person-1",
        "person-2",
        "person-3",
        "build-1",
        "person-4",
        "person-5",
        "build-2",
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("starts background work in a new conversation once the old one has grown", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("build-1");
      yield* fleet.size(30_000);
      yield* fleet.send("build-2");
      yield* fleet.size(75_000);
      yield* fleet.say("build-1", "final");
      // The provider is still closing its turn, which build-2 must not join.
      assert.deepStrictEqual(fleet.started(), ["build-1"]);
      yield* fleet.endTurn;
      assert.deepStrictEqual(fleet.started(), ["build-1", "build-2"]);
      assert.strictEqual(fleet.conversations(), 2);

      // Still small, so the next one shares it.
      yield* fleet.size(25_000);
      yield* fleet.send("build-3");
      yield* fleet.size(60_000);
      yield* fleet.say("build-2", "final");
      assert.strictEqual(fleet.started().at(-1), "build-3");
      assert.strictEqual(fleet.conversations(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("never makes a person wait for a new conversation", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("build-1");
      yield* fleet.size(30_000);
      yield* fleet.size(150_000);
      yield* fleet.send("person-1");
      assert.deepStrictEqual(fleet.started(), ["build-1", "person-1"]);
      // Nor does it close while the person's own request runs.
      yield* fleet.send("build-2");
      yield* fleet.say("build-1", "final");
      assert.lengthOf(fleet.started(), 2);
      yield* fleet.say("person-1", "final");
      yield* fleet.endTurn;
      assert.strictEqual(fleet.started().at(-1), "build-2");
      assert.strictEqual(fleet.conversations(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("doesn't leave background work waiting while people keep the conversation open", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("person-0");
      yield* fleet.size(30_000);
      yield* fleet.size(150_000);
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      // There is always someone in the conversation, so it can't be replaced.
      for (const n of [1, 2, 3, 4]) {
        assert.notInclude(fleet.started(), "build-1");
        yield* fleet.send(`person-${n}`);
        yield* fleet.say(`person-${n - 1}`, "final");
        yield* fleet.advance(n < 4 ? 3 * MINUTE : MINUTE + 1_000, 10_000);
      }
      assert.strictEqual(fleet.started().at(-1), "build-1");
      // The next one waits for its own ten minutes, not for what is left of these.
      yield* fleet.say("build-1", "final");
      assert.notInclude(fleet.started(), "build-2");
      assert.strictEqual(fleet.conversations(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("still counts a job the person started early", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      for (const n of [1, 2, 3]) yield* fleet.send(`build-${n}`);
      yield* fleet.adapter.promoteWaitingTurn!(ThreadId.make("build-3"));
      yield* settle;
      assert.deepStrictEqual(fleet.started(), ["build-1", "build-3"]);
      yield* fleet.say("build-1", "final");
      assert.lengthOf(fleet.started(), 2);
      yield* fleet.say("build-3", "final");
      assert.strictEqual(fleet.started().at(-1), "build-2");
    }).pipe(Effect.scoped),
  );

  it.effect("counts tool calls when the provider doesn't report a size", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet({ provider: "cursor" });
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      for (let call = 0; call < 16; call += 1) {
        const itemId = RuntimeItemId.make(`call-${call}`);
        fleet.emitHost("item.started", { itemType: "command_execution" }, { itemId });
        fleet.emitHost("item.completed", { itemType: "command_execution" }, { itemId });
        yield* settle;
      }
      yield* fleet.say("build-1", "final");
      yield* fleet.endTurn;
      assert.strictEqual(fleet.started().at(-1), "build-2");
      assert.strictEqual(fleet.conversations(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("passes the turn on while a job waits for a long process", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("build-1");
      yield* fleet.size(30_000);
      yield* fleet.size(90_000);
      yield* fleet.send("build-2");
      assert.lengthOf(fleet.started(), 1);
      const waiting = ThreadId.make("build-1");
      publishSharedThreadObservation(waiting, {
        kind: "process.started",
        processId: "tests",
        label: "tests",
      });
      yield* fleet.say("build-1", "waiting");
      // A waiting job can keep the conversation open for hours, so its size is no reason to wait.
      assert.strictEqual(fleet.started().at(-1), "build-2");
      assert.strictEqual(fleet.conversations(), 1);

      publishSharedThreadObservation(waiting, {
        kind: "process.exited",
        processId: "tests",
        exitCode: 0,
      });
      yield* fleet.advance(1_000, 100);
      assert.strictEqual(fleet.prompts.at(-1)!.envelope.type, "eventWake");
      yield* fleet.say("build-1", "final");
      assert.lengthOf(
        fleet.emitted.filter(({ type }) => type === "turn.completed"),
        1,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("holds background work near a limit until the window resets, and tells it once", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("person-1");
      yield* usageReport(fleet, 80, 40 * MINUTE);
      yield* fleet.send("build-1");
      yield* fleet.send("person-2");
      assert.deepStrictEqual(fleet.started(), ["person-1", "person-2"]);
      yield* usageReport(fleet, 82, 40 * MINUTE);
      yield* fleet.advance(30 * MINUTE, 15_000);
      assert.deepStrictEqual(notices(fleet, "build-1"), [
        "Paused to save usage for your chats. Current session limit 80% used. Continues by itself in about 40 min.",
      ]);
      assert.isEmpty(notices(fleet, "person-2"));
      assert.deepInclude(fleet.waits.get("build-1")!.at(-1), { limit: 6, savingUsage: true });
      assert.notInclude(fleet.started(), "build-1");
      // No new reading comes in. The reset alone ends the pause.
      yield* fleet.advance(11 * MINUTE, 15_000);
      assert.strictEqual(fleet.started().at(-1), "build-1");
    }).pipe(Effect.scoped),
  );

  it.effect("does not repeat the notice when a paced job is stopped and sent again", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("person-1");
      yield* usageReport(fleet, 80, 40 * MINUTE);
      yield* fleet.send("build-1");
      yield* fleet.adapter.stopSession(ThreadId.make("build-1"));
      yield* settle;
      assert.notStrictEqual(fleet.outcomes.get("build-1"), "sent");
      yield* fleet.send("build-1");
      assert.deepInclude(fleet.waits.get("build-1")!.at(-1), { savingUsage: true });
      assert.lengthOf(notices(fleet, "build-1"), 1);
      // The next window is news again.
      yield* fleet.advance(41 * MINUTE, 15_000);
      yield* fleet.say("build-1", "final");
      yield* usageReport(fleet, 85, 90 * MINUTE);
      yield* fleet.send("build-1");
      assert.lengthOf(notices(fleet, "build-1"), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("starts paced work at once when a new reading has room, or the person asks", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("person-1");
      yield* usageReport(fleet, 95, 3 * 24 * 60 * MINUTE, "seven_day");
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      assert.lengthOf(fleet.started(), 1);
      const promoted = yield* fleet.adapter.promoteWaitingTurn!(ThreadId.make("build-2"));
      assert.isTrue(promoted.promoted);
      yield* settle;
      assert.deepStrictEqual(fleet.started(), ["person-1", "build-2"]);
      yield* fleet.say("build-2", "final");
      assert.lengthOf(fleet.started(), 2);
      yield* usageReport(fleet, 3, 3 * 24 * 60 * MINUTE, "seven_day");
      assert.strictEqual(fleet.started().at(-1), "build-1");
    }).pipe(Effect.scoped),
  );

  it.effect("starts work paced by a live weekly report once a lower stored reading arrives", () =>
    Effect.gen(function* () {
      const startedAt = yield* DateTime.now;
      const stored = (utilization: number, at: DateTime.Utc) =>
        ({
          driver: "claudeAgent",
          accountUsage: {
            rate_limits: {
              seven_day: {
                utilization,
                resets_at: DateTime.formatIso(DateTime.add(startedAt, { days: 3 })),
              },
            },
          },
          accountUsageReportedAt: DateTime.formatIso(at),
        }) as unknown as ServerProvider;
      let account = stored(80, startedAt);
      const fleet = yield* focusFleet({
        shared: { accountSnapshot: Effect.sync(() => account) },
      });
      yield* fleet.send("person-1");
      yield* fleet.advance(1_000);
      yield* usageReport(fleet, 98, 3 * 24 * 60 * MINUTE, "seven_day");
      yield* fleet.send("build-1");
      yield* fleet.advance(5 * MINUTE, 15_000);
      assert.deepStrictEqual(fleet.started(), ["person-1"]);
      assert.deepInclude(fleet.waits.get("build-1")!.at(-1), { savingUsage: true });
      // The weekly reset was used elsewhere: same end time, and no turn reports it.
      account = stored(0, yield* DateTime.now);
      yield* fleet.advance(5 * MINUTE, 15_000);
      assert.deepStrictEqual(fleet.started(), ["person-1", "build-1"]);
    }).pipe(Effect.scoped),
  );

  for (const source of ["stored usage", "a live report"] as const) {
    it.effect(`lets the next person start when the job ahead is paced by ${source}`, () =>
      Effect.gen(function* () {
        const startedAt = yield* DateTime.now;
        const usage = (usedPercent: number): KimiAccountUsage => ({
          source: "kimi-usages",
          windows: [
            {
              key: "5h",
              label: "5h",
              usedPercent,
              windowDurationMs: 300 * MINUTE,
              resetsAt: DateTime.formatIso(DateTime.add(startedAt, { hours: 2 })),
            },
          ],
        });
        const stored = (usedPercent: number, at: DateTime.Utc) =>
          ({
            driver: "kimi",
            accountUsage: usage(usedPercent),
            accountUsageReportedAt: DateTime.formatIso(at),
          }) as unknown as ServerProvider;
        let account = stored(10, startedAt);
        const fleet = yield* focusFleet({
          provider: "kimi",
          native: ONE_REQUEST_AT_A_TIME,
          shared: { accountSnapshot: Effect.sync(() => account) },
        });
        for (const n of [0, 1, 2, 3, 4]) yield* fleet.send(`person-${n}`);
        yield* fleet.send("build-1");
        for (const n of [0, 1, 2]) {
          yield* fleet.say(`person-${n}`, "final");
          yield* fleet.endTurn;
        }
        // Three people in a row, so the job is owed the next turn when usage jumps.
        yield* fleet.say("person-3", "final");
        yield* fleet.advance(1_000);
        if (source === "stored usage") account = stored(80, yield* DateTime.now);
        else {
          fleet.emitHost("account.rate-limits.updated", { rateLimits: usage(80) });
          yield* settle;
        }
        assert.strictEqual(fleet.started().at(-1), "person-3");
        yield* fleet.endTurn;
        assert.strictEqual(fleet.started().at(-1), "person-4");
        assert.deepInclude(fleet.waits.get("build-1")!.at(-1), { savingUsage: true });
      }).pipe(Effect.scoped),
    );
  }

  it.effect("lets go of a paced turn that is stopped", () =>
    Effect.gen(function* () {
      const fleet = yield* focusFleet();
      yield* fleet.send("person-1");
      yield* usageReport(fleet, 90, 20 * MINUTE);
      yield* fleet.send("build-1");
      yield* fleet.send("build-2");
      yield* fleet.adapter.stopSession(ThreadId.make("build-1"));
      yield* settle;
      assert.strictEqual(fleet.outcomes.get("build-1"), "ProviderAdapterSessionClosedError");
      assert.isNull(fleet.waits.get("build-1")!.at(-1));
      yield* fleet.advance(21 * MINUTE, 15_000);
      assert.deepStrictEqual(fleet.started(), ["person-1", "build-2"]);
    }).pipe(Effect.scoped),
  );

  /**
   * Whether each driver takes a message into a running turn. The rest serve one at a time.
   * Follows `capabilities.liveSteering` in each adapter, where leaving it out means yes. The MCP
   * bridge answers per connection, so this covers the stricter case.
   */
  const steers: Record<string, boolean> = {
    codex: true,
    claudeAgent: true,
    cursor: true,
    grok: true,
    opencode: true,
    antigravity: true,
    muse: true,
    deepcode: false,
    kimi: false,
    mcpBridge: false,
  };
  for (const { driverKind } of BUILT_IN_DRIVERS) {
    it.effect(`keeps one agent and puts people first on ${driverKind}`, () =>
      Effect.gen(function* () {
        assert.property(steers, driverKind);
        const live = steers[driverKind]!;
        const fleet = yield* focusFleet({
          provider: driverKind,
          ...(live
            ? {}
            : {
                native: ONE_REQUEST_AT_A_TIME,
              }),
        });
        yield* fleet.send("build-1");
        yield* fleet.send("build-2");
        yield* fleet.send("person-1");
        assert.deepStrictEqual(fleet.started(), live ? ["build-1", "person-1"] : ["build-1"]);
        yield* fleet.say("build-1", "final");
        if (!live) yield* fleet.endTurn;
        assert.deepStrictEqual(
          fleet.started(),
          live ? ["build-1", "person-1", "build-2"] : ["build-1", "person-1"],
        );
        assert.strictEqual(fleet.conversations(), 1);
      }).pipe(Effect.scoped),
    );
  }
});
