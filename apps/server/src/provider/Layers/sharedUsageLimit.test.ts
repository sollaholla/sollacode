import {
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ServerProvider,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { ANTIGRAVITY_QUOTA_WARNINGS, isTerminalProviderRefusal } from "@t3tools/shared/agentMode";
import { isUsageLockedError } from "@t3tools/shared/threadPause";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { ProviderAdapterRequestError } from "../Errors.ts";
import {
  publishSharedThreadObservation,
  recordSharedRequestReceipt,
} from "../sharedConversationRegistry.ts";
import { makeFleet, settle } from "../testUtils/sharedFleet.ts";

const MINUTE = 60_000;
const chat = (n: number) => ThreadId.make(`chat-${n}`);
const SESSION_LIMIT = "You've hit your session limit · resets in 30 minutes";

type Fleet = Effect.Success<ReturnType<typeof makeFleet>>;

/** What Claude sends when a request is refused: the window that ran out, then a failed turn. */
const refuse = (
  fleet: Fleet,
  options: { readonly resetAt?: number; readonly message?: string; readonly type?: string } = {},
) => {
  if (options.resetAt !== undefined) {
    fleet.emitHost("account.rate-limits.updated", {
      rateLimits: {
        rate_limit_info: {
          status: "rejected",
          rateLimitType: options.type ?? "five_hour",
          resetsAt: (fleet.startedAt + options.resetAt) / 1_000,
        },
      },
    });
  }
  fleet.emitHost("turn.completed", {
    state: "failed",
    errorMessage: options.message ?? SESSION_LIMIT,
  });
};

const of = <T extends ProviderRuntimeEvent["type"]>(
  fleet: Fleet,
  type: T,
  threadId?: ThreadId,
): ReadonlyArray<Extract<ProviderRuntimeEvent, { type: T }>> =>
  fleet.emitted.filter(
    (event): event is Extract<ProviderRuntimeEvent, { type: T }> =>
      event.type === type && (threadId === undefined || event.threadId === threadId),
  );
const failures = (fleet: Fleet) =>
  of(fleet, "turn.completed").filter((event) => event.payload.state === "failed");
const notices = (fleet: Fleet, threadId?: ThreadId) =>
  of(fleet, "runtime.warning", threadId).map((event) => event.payload.message);

/** Starts `count` chats the provider acknowledges, then refuses the turn at one minute. */
const limitedFleet = Effect.fn("limitedFleet")(function* (
  count: number,
  refusal: Parameters<typeof refuse>[1],
  options: Partial<Parameters<typeof makeFleet>[0]> = {},
) {
  const fleet = yield* makeFleet({ provider: "claudeAgent", ...options });
  const turns: TurnId[] = [];
  for (let n = 1; n <= count; n += 1) {
    const turnId = yield* fleet.start(chat(n), `Do task ${n}`);
    turns.push(turnId);
    fleet.reply(chat(n), turnId, "working");
  }
  yield* fleet.advance(MINUTE);
  const before = fleet.prompts.length;
  refuse(fleet, refusal);
  yield* settle;
  return { fleet, turns, before, sent: () => fleet.prompts.slice(before) };
});

const codexUsage = (usedPercent: number, resetsAt: number) => ({
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent, windowDurationMins: 10_080, resetsAt: resetsAt / 1_000 },
  },
});
const codexAccount = (usedPercent: number, resetsAt: number, reportedAt: number) =>
  ({
    driver: "codex",
    accountUsage: codexUsage(usedPercent, resetsAt),
    accountUsageReportedAt: DateTime.formatIso(DateTime.makeUnsafe(reportedAt)),
  }) as unknown as ServerProvider;

/** Three Codex chats at 96% of the week, refused with a plain 429 until `clearsAfter`. */
const nearlyFullFleet = Effect.fn("nearlyFullFleet")(function* (options: {
  readonly resetAt: number;
  readonly clearsAfter: number;
}) {
  const clearsAt = MINUTE + options.clearsAfter;
  const refuseNow = () => {
    fleet.emitHost("account.rate-limits.updated", {
      rateLimits: codexUsage(96, fleet.startedAt + options.resetAt),
    });
    fleet.emitHost("turn.completed", {
      state: "failed",
      errorMessage: "exceeded retry limit, last status: 429 Too Many Requests",
    });
  };
  const fleet: Fleet = yield* makeFleet({
    provider: "codex",
    onPrompt: ({ at, envelope }) => {
      if (at < MINUTE) return;
      if (at < clearsAt) return refuseNow();
      for (const { chatId, requestId } of envelope.pending ?? []) {
        fleet.reply(chatId, requestId, "final", "Done");
      }
    },
  });
  for (const n of [1, 2, 3]) {
    fleet.reply(chat(n), yield* fleet.start(chat(n), `Do task ${n}`), "working");
  }
  yield* fleet.advance(MINUTE);
  const before = fleet.prompts.length;
  refuseNow();
  yield* settle;
  return { fleet, clearsAt, sent: () => fleet.prompts.slice(before) };
});

const EXTRA_USAGE = { is_enabled: true, spend_limit_reached: false, disabled_reason: null };
const claudeLimits = (rate_limits: object, reportedAt: number) =>
  ({
    driver: "claudeAgent",
    accountUsage: { rate_limits },
    accountUsageReportedAt: DateTime.formatIso(DateTime.makeUnsafe(reportedAt)),
  }) as unknown as ServerProvider;

/**
 * Three Claude chats on a plan whose window is used up, refused with a plain 429 that
 * clears after 40 seconds. `stored` is the account's reading and `live` what Claude reported
 * while it worked, both given the window's reset.
 */
const spentPlanFleet = Effect.fn("spentPlanFleet")(function* (options: {
  readonly resetAt: number;
  readonly stored: (resetsAt: string) => object;
  readonly live?: ReadonlyArray<(resetsAt: number) => object>;
}) {
  const start = yield* Clock.currentTimeMillis;
  const resetAt = start + options.resetAt;
  const clearsAt = MINUTE + 40_000;
  const message = "API Error: Request rejected (429) · rate limited";
  const fleet: Fleet = yield* makeFleet({
    provider: "claudeAgent",
    shared: {
      accountSnapshot: Effect.map(Clock.currentTimeMillis, (now) =>
        claudeLimits(options.stored(DateTime.formatIso(DateTime.makeUnsafe(resetAt))), now),
      ),
    },
    onPrompt: ({ at, envelope }) => {
      if (at < MINUTE) return;
      if (at < clearsAt) return refuse(fleet, { message });
      for (const { chatId, requestId } of envelope.pending ?? []) {
        fleet.reply(chatId, requestId, "final", "Done");
      }
    },
  });
  for (const n of [1, 2, 3]) {
    fleet.reply(chat(n), yield* fleet.start(chat(n), `Do task ${n}`), "working");
  }
  yield* fleet.advance(MINUTE);
  const before = fleet.prompts.length;
  for (const live of options.live ?? []) {
    fleet.emitHost("account.rate-limits.updated", {
      rateLimits: { type: "rate_limit_event", rate_limit_info: live(resetAt / 1_000) },
    });
  }
  refuse(fleet, { message });
  yield* settle;
  return { fleet, clearsAt, sent: () => fleet.prompts.slice(before) };
});

describe("Shared mode usage limits", () => {
  it.effect("stays silent while a limit lasts, then resumes every chat with one prompt", () =>
    Effect.gen(function* () {
      const resetAt = 31 * MINUTE;
      const { fleet, turns, sent } = yield* limitedFleet(3, { resetAt });

      for (const n of [1, 2, 3]) {
        assert.lengthOf(notices(fleet, chat(n)), 1);
        assert.match(notices(fleet, chat(n))[0]!, /usage limit.*continues by itself.*30 min/i);
        assert.isAtMost(notices(fleet, chat(n))[0]!.length, 120);
        assert.equal(
          of(fleet, "session.state.changed", chat(n)).at(-1)?.payload.sharedState,
          "waiting",
        );
      }
      recordSharedRequestReceipt(chat(1), turns[0]!, {
        kind: "recorded_submission",
        toolName: "vibe_submit_work",
        receiptId: "submission-1",
        summary: "Submitted",
        recordedAt: 0,
      });

      // Everything that would normally wake the provider happens during the limit.
      publishSharedThreadObservation(chat(2), {
        kind: "process.exited",
        processId: "build-2",
        label: "the build",
        exitCode: 0,
      });
      const followUp = `Also cover the empty state. ${"Detail. ".repeat(100)}`;
      yield* fleet.adapter.sendTurn({ threadId: chat(3), input: followUp });
      yield* fleet.open(chat(4));
      const waited: Array<unknown> = [];
      const newcomer = { threadId: chat(4), input: "Do task 4" };
      const queued = yield* fleet.adapter.withTurnAdmission!(
        newcomer,
        fleet.adapter.sendTurn(newcomer).pipe(Effect.map((turn) => ({ turn }))),
        (status) => Effect.sync(() => waited.push(status)),
      ).pipe(Effect.forkScoped);
      yield* fleet.advance(29 * MINUTE, 5_000);

      assert.lengthOf(sent(), 0);
      assert.lengthOf(failures(fleet), 0);
      assert.lengthOf(notices(fleet), 4);
      assert.match(notices(fleet, chat(4))[0]!, /usage limit/i);
      assert.lengthOf(waited, 1);

      yield* fleet.advance(2 * MINUTE);
      assert.lengthOf(sent(), 1);
      const [resume] = sent();
      assert.deepEqual(
        resume!.envelope.pending?.map((entry) => entry.chatId),
        [chat(1), chat(2), chat(3)],
      );
      assert.include(resume!.raw, "submission-1");
      assert.include(resume!.raw, "Never replay or re-submit");
      assert.include(resume!.raw, "the build finished (exit 0)");
      assert.include(resume!.raw, followUp.trim());

      // The newcomer joins only once the provider has answered.
      for (const n of [1, 2, 3]) fleet.reply(chat(n), turns[n - 1]!, "final", "Done");
      yield* settle;
      const { turn } = yield* Fiber.join(queued);
      fleet.reply(chat(4), turn.turnId, "final", "Done");
      yield* settle;
      assert.lengthOf(sent(), 2);
      assert.lengthOf(failures(fleet), 0);
      assert.equal(of(fleet, "turn.completed").length, 4);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "tries a limit without a reset time three times, then says what the provider said",
    () =>
      Effect.gen(function* () {
        const message = "API Error: Request rejected (429) · rate limited";
        const { fleet, sent } = yield* limitedFleet(
          2,
          { message },
          { onPrompt: ({ at }) => at > MINUTE && refuse(fleet, { message }) },
        );
        yield* fleet.advance(40 * MINUTE, 5_000);

        const at = sent().map((prompt) => Math.round(prompt.at / MINUTE));
        assert.deepEqual(at, [2, 7, 22]);
        assert.lengthOf(failures(fleet), 2);
        for (const event of failures(fleet)) {
          assert.include(event.payload.errorMessage, "Request rejected (429)");
          // Both readers must agree, or the server keeps retrying it every 15 seconds.
          assert.isTrue(isTerminalProviderRefusal(event.payload.errorMessage!));
          assert.isTrue(isUsageLockedError(event.payload.errorMessage));
        }
      }).pipe(Effect.scoped),
  );

  it.effect("hands a limit that lasts for days to the person at once", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* limitedFleet(2, {
        resetAt: 3 * 24 * 60 * MINUTE,
        type: "seven_day",
        message: "You've hit your weekly limit · resets Monday",
      });
      yield* fleet.advance(5 * MINUTE);
      assert.lengthOf(sent(), 0);
      assert.lengthOf(failures(fleet), 2);
      assert.equal(
        failures(fleet)[0]!.payload.errorMessage,
        "You've hit your weekly limit · resets Monday",
      );
    }).pipe(Effect.scoped),
  );

  for (const [when, resetAt] of [
    ["in three days", 3 * 24 * 60 * MINUTE],
    ["in five hours", 5 * 60 * MINUTE],
  ] as const) {
    it.effect(`rides out a short 429 on a nearly full account that resets ${when}`, () =>
      Effect.gen(function* () {
        const { fleet, sent, clearsAt } = yield* nearlyFullFleet({ resetAt, clearsAfter: 40_000 });
        yield* fleet.advance(59_000);
        assert.lengthOf(sent(), 0);
        for (const n of [1, 2, 3]) {
          assert.deepEqual(notices(fleet, chat(n)), [
            "Usage limit reached on this account. Tries again by itself in about 1 min.",
          ]);
        }
        yield* fleet.advance(5 * MINUTE);
        assert.lengthOf(sent(), 1);
        assert.isAtLeast(sent()[0]!.at, clearsAt);
        assert.lengthOf(failures(fleet), 0);
        assert.lengthOf(of(fleet, "turn.completed"), 3);
      }).pipe(Effect.scoped),
    );
  }

  it.effect("waits for a nearly full account's reset once three tries were refused", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* nearlyFullFleet({
        resetAt: 5 * 60 * MINUTE,
        clearsAfter: 290 * MINUTE,
      });
      yield* fleet.advance(30 * MINUTE, 5_000);
      const tries = sent().map(({ at }) => Math.round(at / MINUTE));
      assert.deepEqual(tries, [2, 7, 22]);
      assert.match(notices(fleet, chat(1)).at(-1)!, /continues by itself in about 4 h 38 min/i);
      yield* fleet.advance(5 * 60 * MINUTE, 30_000);
      assert.lengthOf(sent(), 4);
      assert.isAtLeast(sent()[3]!.at, 5 * 60 * MINUTE);
      assert.lengthOf(failures(fleet), 0);
      assert.lengthOf(of(fleet, "turn.completed"), 3);
    }).pipe(Effect.scoped),
  );

  it.effect("stops for the person after three tries when that reset is days away", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* nearlyFullFleet({
        resetAt: 3 * 24 * 60 * MINUTE,
        clearsAfter: Number.POSITIVE_INFINITY,
      });
      yield* fleet.advance(40 * MINUTE, 5_000);
      assert.lengthOf(sent(), 3);
      assert.lengthOf(failures(fleet), 3);
      assert.isTrue(isTerminalProviderRefusal(failures(fleet)[0]!.payload.errorMessage!));
    }).pipe(Effect.scoped),
  );

  const onPlan = { is_enabled: false, spend_limit_reached: false, disabled_reason: null };
  const spentPlans = [
    ["five_hour", "in five hours", 5 * 60 * MINUTE],
    ["seven_day", "in three days", 3 * 24 * 60 * MINUTE],
  ] as const;
  for (const [window, when, resetAt] of spentPlans) {
    const full = (resetsAt: string) => ({ [window]: { utilization: 100, resets_at: resetsAt } });
    const allowed = (resetsAt: number) => ({
      status: "allowed",
      rateLimitType: window,
      utilization: 1,
      resetsAt,
    });
    // What Claude reports with every reply once extra usage pays: the plan refused it, extra
    // usage did not.
    const paidByExtraUsage = (resetsAt: number) => ({
      status: "rejected",
      rateLimitType: window,
      resetsAt,
      overageStatus: "allowed",
      isUsingOverage: true,
    });
    for (const [source, stored, live] of [
      ["its stored usage", (at: string) => ({ ...full(at), extra_usage: EXTRA_USAGE }), []],
      ["a live report", () => ({ extra_usage: EXTRA_USAGE }), [allowed]],
      ["a live report that extra usage pays", full, [paidByExtraUsage]],
      [
        "a live report, then one of the 429 itself",
        full,
        [paidByExtraUsage, () => ({ status: "rejected", isUsingOverage: false })],
      ],
    ] as const) {
      it.effect(`rides out a short 429 on extra usage, plan resets ${when}, by ${source}`, () =>
        Effect.gen(function* () {
          const { fleet, sent, clearsAt } = yield* spentPlanFleet({ resetAt, stored, live });
          yield* fleet.advance(59_000);
          assert.lengthOf(sent(), 0);
          for (const n of [1, 2, 3]) {
            assert.deepEqual(notices(fleet, chat(n)), [
              "Usage limit reached on this account. Tries again by itself in about 1 min.",
            ]);
          }
          yield* fleet.advance(5 * MINUTE);
          assert.lengthOf(sent(), 1);
          assert.isAtLeast(sent()[0]!.at, clearsAt);
          assert.lengthOf(failures(fleet), 0);
          assert.lengthOf(of(fleet, "turn.completed"), 3);
        }).pipe(Effect.scoped),
      );
    }

    const capped = { ...EXTRA_USAGE, spend_limit_reached: true };
    const named = (resetsAt: number) => ({ status: "rejected", rateLimitType: window, resetsAt });
    for (const [reason, stored, live] of [
      ["extra usage is off", (at: string) => ({ ...full(at), extra_usage: onPlan }), []],
      ["extra usage is off, by a live report", () => ({ extra_usage: onPlan }), [allowed]],
      ["extra usage reached its cap", (at: string) => ({ ...full(at), extra_usage: capped }), []],
      [
        "extra usage ran out since the stored reading",
        (at: string) => ({ ...full(at), extra_usage: EXTRA_USAGE }),
        [
          paidByExtraUsage,
          (at: number) => ({
            ...named(at),
            overageStatus: "rejected",
            overageDisabledReason: "out_of_credits",
            isUsingOverage: false,
          }),
        ],
      ],
      ["Claude named the limit", () => ({ extra_usage: EXTRA_USAGE }), [named]],
    ] as const) {
      it.effect(`goes by a used-up plan that resets ${when} when ${reason}`, () =>
        Effect.gen(function* () {
          const { fleet, sent } = yield* spentPlanFleet({ resetAt, stored, live });
          yield* fleet.advance(30 * MINUTE, 5_000);
          assert.lengthOf(sent(), 0);
          if (window === "seven_day") {
            assert.lengthOf(failures(fleet), 3);
            return;
          }
          assert.lengthOf(failures(fleet), 0);
          assert.match(notices(fleet, chat(1))[0]!, /continues by itself in about 4 h 59 min/i);
          yield* fleet.advance(resetAt - 30 * MINUTE, 30_000);
          assert.lengthOf(sent(), 1);
          assert.isAtLeast(sent()[0]!.at, resetAt);
          assert.lengthOf(of(fleet, "turn.completed"), 3);
        }).pipe(Effect.scoped),
      );
    }
  }

  it.effect("keeps to the time it gave when the account never read as full", () =>
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const message = "API Error: Request rejected (429) · rate limited";
      // Refreshed every minute, and healthy throughout.
      const accountSnapshot = Effect.map(Clock.currentTimeMillis, (now) =>
        codexAccount(60, start + 60 * 60 * MINUTE, now),
      );
      const { fleet, sent } = yield* limitedFleet(
        2,
        { message },
        {
          provider: "codex",
          shared: { accountSnapshot },
          onPrompt: ({ at }) => at > MINUTE && refuse(fleet, { message }),
        },
      );
      yield* fleet.advance(40 * MINUTE, 5_000);
      assert.deepEqual(
        sent().map(({ at }) => Math.round(at / MINUTE)),
        [2, 7, 22],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("waits for the reset the provider named, whatever the usage reading says", () =>
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const accountSnapshot = Effect.map(Clock.currentTimeMillis, (now) =>
        codexAccount(60, start + 60 * 60 * MINUTE, now),
      );
      const { fleet, sent } = yield* limitedFleet(
        1,
        { resetAt: 3 * 60 * MINUTE },
        { shared: { accountSnapshot } },
      );
      yield* fleet.advance(170 * MINUTE, 30_000);
      assert.lengthOf(sent(), 0);
      yield* fleet.advance(12 * MINUTE, 5_000);
      assert.isAtLeast(sent()[0]!.at, 3 * 60 * MINUTE);
    }).pipe(Effect.scoped),
  );

  it.effect("tells the queue too, instead of letting each waiting chat be refused", () =>
    Effect.gen(function* () {
      const fleet = yield* makeFleet({
        provider: "claudeAgent",
        shared: { maxActiveRequests: 1 },
      });
      yield* fleet.start(chat(1), "Do task 1");
      const waits = yield* Effect.forEach([2, 3], (n) =>
        Effect.gen(function* () {
          yield* fleet.open(chat(n));
          const input = { threadId: chat(n), input: `Do task ${n}` };
          return yield* fleet.adapter.withTurnAdmission!(
            input,
            fleet.adapter.sendTurn(input).pipe(Effect.map((turn) => ({ turn }))),
          ).pipe(Effect.flip, Effect.forkScoped);
        }),
      );
      yield* settle;
      refuse(fleet, {
        resetAt: 3 * 24 * 60 * MINUTE,
        type: "seven_day",
        message: "You've hit your weekly limit · resets Monday",
      });
      for (const wait of waits) {
        const error = yield* Fiber.join(wait);
        assert.include(error.message, "You've hit your weekly limit");
        assert.isTrue(isTerminalProviderRefusal(error.message));
      }
      assert.lengthOf(fleet.prompts, 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads the reset time from the account's usage, and resumes early if it comes back",
    () =>
      Effect.gen(function* () {
        const usage = (remainingPercent: number, resetsAt: number, reportedAt: number) =>
          ({
            driver: "antigravity",
            accountUsage: {
              windows: [
                {
                  key: "gemini",
                  label: "Gemini",
                  remainingPercent,
                  resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAt)),
                },
              ],
            },
            accountUsageReportedAt: DateTime.formatIso(DateTime.makeUnsafe(reportedAt)),
          }) as unknown as ServerProvider;
        const start = yield* Clock.currentTimeMillis;
        let account = usage(0, start + 121 * MINUTE, start);
        const fleet = yield* makeFleet({
          provider: "antigravity",
          shared: { accountSnapshot: Effect.sync(() => account) },
        });
        yield* fleet.open(chat(1), {
          instanceId: ProviderInstanceId.make("fleet-antigravity"),
          model: "gemini-pro",
        });
        yield* fleet.adapter.sendTurn({ threadId: chat(1), input: "Do task 1" });
        yield* fleet.advance(MINUTE);
        refuse(fleet, { message: ANTIGRAVITY_QUOTA_WARNINGS[0] });
        yield* fleet.advance(60 * MINUTE, 5_000);
        assert.match(notices(fleet)[0]!, /continues by itself in about 2 h\./i);
        assert.lengthOf(fleet.prompts, 1);

        // Somebody topped the account up; the next usage reading shows it.
        account = usage(80, start + 300 * MINUTE, start + 61 * MINUTE);
        yield* fleet.advance(6 * MINUTE, 5_000);
        assert.lengthOf(fleet.prompts, 2);
      }).pipe(Effect.scoped),
  );

  it.effect("leaves a stopped chat out when the others resume", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* limitedFleet(3, { resetAt: 31 * MINUTE });
      yield* fleet.adapter.interruptTurn(chat(1));
      yield* fleet.adapter.stopSession(chat(2));
      yield* fleet.advance(31 * MINUTE, 5_000);
      assert.lengthOf(sent(), 1);
      assert.deepEqual(
        sent()[0]!.envelope.pending?.map((entry) => entry.chatId),
        [chat(3)],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends nothing when every chat left before the limit cleared", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* limitedFleet(2, { resetAt: 31 * MINUTE });
      yield* fleet.adapter.stopSession(chat(1));
      yield* fleet.adapter.stopSession(chat(2));
      yield* fleet.advance(40 * MINUTE, 5_000);
      assert.lengthOf(sent(), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the wait when the chats move to another model", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("fleet-claudeAgent");
      const { fleet, sent } = yield* limitedFleet(1, { resetAt: 31 * MINUTE });
      yield* fleet.open(chat(1), { instanceId, model: "another-model" });
      const input = { threadId: chat(1), input: "Continue" };
      yield* fleet.adapter.withTurnAdmission!(
        input,
        fleet.adapter.sendTurn(input).pipe(Effect.map((turn) => ({ turn }))),
      ).pipe(Effect.forkScoped);
      yield* fleet.advance(1_000);
      assert.lengthOf(sent(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("tries again at once when the person sends a waiting message now", () =>
    Effect.gen(function* () {
      const { fleet, turns, sent } = yield* limitedFleet(1, { resetAt: 31 * MINUTE });
      yield* fleet.open(chat(2));
      const input = { threadId: chat(2), input: "Do task 2" };
      yield* fleet.adapter.withTurnAdmission!(
        input,
        fleet.adapter.sendTurn(input).pipe(Effect.map((turn) => ({ turn }))),
      ).pipe(Effect.forkScoped);
      yield* fleet.advance(5 * MINUTE);
      assert.lengthOf(sent(), 0);

      yield* fleet.adapter.promoteWaitingTurn!(chat(2));
      yield* fleet.advance(1_000);
      assert.lengthOf(sent(), 1);
      fleet.reply(chat(1), turns[0]!, "working");
      yield* fleet.advance(1_000);
      assert.lengthOf(sent(), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("makes a retry wait for the limit when the provider process closed on it", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* limitedFleet(2, { resetAt: 31 * MINUTE });
      fleet.emitHost("session.exited", { reason: "exited" });
      yield* settle;
      assert.lengthOf(failures(fleet), 2);
      // Retryable, so the server tries again by itself instead of waiting for the person.
      assert.isFalse(isTerminalProviderRefusal(failures(fleet)[0]!.payload.errorMessage!));

      yield* fleet.open(chat(1));
      const input = { threadId: chat(1), input: "Do task 1" };
      yield* fleet.adapter.withTurnAdmission!(
        input,
        fleet.adapter.sendTurn(input).pipe(Effect.map((turn) => ({ turn }))),
      ).pipe(Effect.forkScoped);
      yield* fleet.advance(29 * MINUTE, 5_000);
      assert.lengthOf(sent(), 0);
      yield* fleet.advance(2 * MINUTE);
      assert.lengthOf(sent(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a first message the provider refused to take, and delivers all of it later",
    () =>
      Effect.gen(function* () {
        const text = `Do the long task. ${"Requirement. ".repeat(200)}`.trim();
        let limited = true;
        const fleet = yield* makeFleet({
          provider: "codex",
          onSend: () =>
            limited
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "turn/start",
                    detail: "You've hit your usage limit. Try again later.",
                  }),
                )
              : Effect.void,
        });
        const turnId = yield* fleet.start(chat(1), text);
        yield* settle;
        assert.lengthOf(failures(fleet), 0);
        assert.lengthOf(notices(fleet, chat(1)), 1);
        limited = false;
        yield* fleet.advance(2 * MINUTE);
        assert.lengthOf(fleet.prompts, 1);
        assert.include(fleet.prompts[0]!.raw, text);
        fleet.reply(chat(1), turnId, "final", "Done");
        yield* settle;
        assert.equal(of(fleet, "turn.completed").at(-1)?.payload.state, "completed");
      }).pipe(Effect.scoped),
  );

  it.effect("keeps long waits alive, and still notices a chat that stalls afterwards", () =>
    Effect.gen(function* () {
      const resetAt = 4 * 60 * MINUTE;
      const { fleet, turns, sent } = yield* limitedFleet(2, { resetAt });
      yield* fleet.advance(resetAt - 2 * MINUTE, 30_000);
      const signs = of(fleet, "session.state.changed", chat(1)).length;
      // The server restarts a chat that shows no sign of life for 15 minutes.
      assert.isAtLeast(signs, resetAt / (10 * MINUTE));
      assert.lengthOf(notices(fleet), 2);
      assert.lengthOf(failures(fleet), 0);

      yield* fleet.advance(2 * MINUTE);
      assert.lengthOf(sent(), 1);
      const resumedAt = sent()[0]!.at;
      fleet.reply(chat(1), turns[0]!, "final", "Done");
      yield* fleet.advance(3 * MINUTE);
      assert.equal(sent()[1]?.envelope.type, "statusCheck");
      assert.isAtMost(sent()[1]!.at - resumedAt, 2 * MINUTE);
    }).pipe(Effect.scoped),
  );

  it.effect("does not compact the conversation during a limit", () =>
    Effect.gen(function* () {
      let compactions = 0;
      const compact = () => Effect.sync(() => ((compactions += 1), true));
      const { fleet } = yield* limitedFleet(
        1,
        { resetAt: 31 * MINUTE },
        { native: { compactIdleSession: compact, compactSessionHistory: compact } },
      );
      assert.isFalse(yield* fleet.adapter.compactIdleSession!(chat(1)));
      assert.isFalse(yield* fleet.adapter.compactSessionHistory!(chat(1)));
      assert.equal(compactions, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("still fails a turn that ended for any other reason", () =>
    Effect.gen(function* () {
      const { fleet, sent } = yield* limitedFleet(1, { message: "Connection reset by peer" });
      assert.lengthOf(failures(fleet), 1);
      assert.lengthOf(notices(fleet), 0);
      assert.lengthOf(sent(), 0);
    }).pipe(Effect.scoped),
  );
});
