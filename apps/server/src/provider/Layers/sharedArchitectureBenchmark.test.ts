// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Benchmark can save its measurements to a file.
import * as NodeFSP from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  type AccountWindow,
  type AgentAssumptions,
  type CostAssumptions,
  type DesignResult,
  type PaceBackground,
  runSeparateSessions,
  runSharedConversation,
  type Step,
  type Task,
  weightedUse,
  type Workload,
} from "../testUtils/sharedArchitectureModel.ts";
import type { SharedConversationOptions } from "./sharedConversation.ts";

const MINUTE = 60_000;

/** Small seeded generator, so that every run and every design sees the same work. */
function makeRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const normal = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return {
    between: (low: number, high: number) => low + next() * (high - low),
    chance: (share: number) => next() < share,
    spread: (median: number, sigma: number) => median * Math.exp(sigma * normal()),
  };
}
type Random = ReturnType<typeof makeRandom>;

/**
 * Lengths follow a week of recorded Vibe turns: 23 tool calls and 12.5 minutes on average,
 * 26 minutes at the 90th percentile, 40% of it inside tools and most of that in a few long ones.
 */
const makeSteps = (random: Random, count: number): Step[] =>
  Array.from({ length: Math.max(1, Math.round(count)) }, () => ({
    modelMs: Math.round(random.between(8_000, 26_000)),
    outputTokens: Math.round(random.between(200, 900)),
    toolMs: Math.round(
      random.chance(0.08) ? random.between(60_000, 200_000) : random.between(500, 4_000),
    ),
    toolTokens: Math.round(random.spread(2_500, 0.8)),
  }));
const vibeSteps = (random: Random) => makeSteps(random, Math.min(130, random.spread(18, 0.85)));
const personSteps = (random: Random) => makeSteps(random, Math.min(40, random.spread(5, 0.7)));

/** Nobody sends a chat its next message before it has answered the last one. */
const sentOnceFree = (index: number, chats: number, earliest: number) =>
  index < chats ? { at: earliest } : { after: `person-${index - chats}`, at: MINUTE / 2, earliest };

const people = (random: Random, count: number, everyMs: number, chats: number): Task[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `person-${index}`,
    chat: `person-chat-${index % chats}`,
    background: false,
    ...sentOnceFree(index, chats, Math.round((index + random.between(0.1, 0.9)) * everyMs)),
    promptTokens: Math.round(random.between(50, 600)),
    steps: personSteps(random),
  }));

const vibeItems = (random: Random, count: number, everyMs: number): Task[] =>
  Array.from({ length: count }, (_, item): Task[] => {
    const turn = (stage: string, chat: string, promptTokens: number) => ({
      id: `item-${item}-${stage}`,
      chat: `item-${item}-${chat}`,
      background: true,
      promptTokens,
      steps: vibeSteps(random),
    });
    return [
      { ...turn("build", "builder", 4_000), at: item * everyMs },
      { ...turn("review", "reviewer", 4_000), after: `item-${item}-build`, at: 5_000 },
      { ...turn("fix", "builder", 1_200), after: `item-${item}-review`, at: 5_000 },
      { ...turn("recheck", "reviewer", 1_200), after: `item-${item}-fix`, at: 5_000 },
    ];
  }).flat();

const workloads = (seed: number): Workload[] => {
  const random = makeRandom(seed);
  const interleaved = (chats: number): Workload => ({
    name: `${chats} chats`,
    tasks: Array.from({ length: chats }, (_, chat): Task[] =>
      Array.from({ length: 3 }, (__, turn) => ({
        id: `chat-${chat}-${turn}`,
        chat: `chat-${chat}`,
        background: false,
        ...(turn > 0 ? { after: `chat-${chat}-${turn - 1}` } : {}),
        at: Math.round(random.between(0.5, 6) * MINUTE),
        promptTokens: Math.round(random.between(50, 600)),
        steps: personSteps(random),
      })),
    ).flat(),
  });
  return [
    {
      name: "One deep task",
      tasks: [
        {
          id: "deep",
          chat: "deep",
          background: false,
          at: 0,
          promptTokens: 1_500,
          steps: makeSteps(random, 140),
        },
        {
          id: "deep-more",
          chat: "deep",
          background: false,
          after: "deep",
          at: 4 * MINUTE,
          promptTokens: 300,
          steps: makeSteps(random, 40),
        },
      ],
    },
    interleaved(4),
    interleaved(12),
    interleaved(20),
    {
      name: "Vibe builds and reviews",
      tasks: [...vibeItems(random, 5, 2 * MINUTE), ...people(random, 12, 12 * MINUTE, 4)],
    },
    {
      name: "Long waits",
      tasks: [
        ...Array.from({ length: 8 }, (_, chat): Task => {
          const steps = vibeSteps(random);
          return {
            id: `waits-${chat}`,
            chat: `waits-${chat}`,
            background: true,
            at: chat * MINUTE,
            promptTokens: 4_000,
            steps: steps.map((step, index) =>
              index === Math.floor(steps.length / 2) || index === steps.length - 1
                ? { ...step, toolMs: Math.round(random.between(6, 22) * MINUTE), longProcess: true }
                : step,
            ),
          };
        }),
        ...people(random, 8, 12 * MINUTE, 3),
      ],
    },
    {
      name: "Eight hours",
      tasks: [...vibeItems(random, 9, 25 * MINUTE), ...people(random, 32, 15 * MINUTE, 8)],
    },
  ];
};

const costs: ReadonlyArray<CostAssumptions> = [
  { name: "60 min cache", cacheTtlMs: 60 * MINUTE, sharesPrefix: true },
  { name: "5 min cache", cacheTtlMs: 5 * MINUTE, sharesPrefix: true },
  { name: "60 min, prefix not shared", cacheTtlMs: 60 * MINUTE, sharesPrefix: false },
  { name: "5 min, prefix not shared", cacheTtlMs: 5 * MINUTE, sharesPrefix: false },
];

const percentile = (values: ReadonlyArray<number>, share: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
};

interface Design {
  readonly name: string;
  readonly shared?: SharedConversationOptions;
  readonly tellsPeopleApart?: boolean;
}
const before: Design = {
  name: "Six at once",
  shared: { maxActiveRequests: 6, maxBackgroundRequests: 6, rotateAfterTokens: null },
  tellsPeopleApart: false,
};
/** Exactly what the server runs, so it takes no options. */
const focused: Design = { name: "Focused", shared: {} };
const separate: Design = { name: "Separate sessions" };
const designs = [before, focused, separate];

const agent: AgentAssumptions = {
  // 52 recorded shared conversations made one tool call per model call, always for one chat.
  chatsPerCall: Number(process.env["SHARED_ARCHITECTURE_CHATS_PER_CALL"] ?? 1),
  reReadTokens: Number(process.env["SHARED_ARCHITECTURE_REREAD_TOKENS"] ?? 15_000),
};
const seeds = (process.env["SHARED_ARCHITECTURE_SEEDS"] ?? "1").split(",").map(Number);
const reportTo = process.env["SHARED_ARCHITECTURE_REPORT"];

/** The provider refuses at 100% and background work waits from 75%, as in the adapter. */
const pace: PaceBackground = ({ usedPercent, resetAt }) => (usedPercent >= 75 ? resetAt : null);
const run = (design: Design, workload: Workload, account?: AccountWindow) =>
  design.shared
    ? Effect.scoped(
        runSharedConversation({
          workload,
          costs,
          agent,
          shared: design.shared,
          tellsPeopleApart: design.tellsPeopleApart ?? true,
          ...(account ? { account } : {}),
        }),
      )
    : Effect.sync(() =>
        runSeparateSessions({ workload, costs, pace, ...(account ? { account } : {}) }),
      );

const report = (name: string, value: unknown) =>
  reportTo
    ? Effect.promise(() => NodeFSP.appendFile(reportTo, `${JSON.stringify({ name, value })}\n`))
    : Effect.void;
const totalUse = (results: ReadonlyArray<DesignResult>, cost: CostAssumptions) =>
  results.reduce((sum, result) => sum + weightedUse(result.use[cost.name]!), 0);
const summary = (results: ReadonlyArray<DesignResult>) => {
  const sum = (read: (result: DesignResult) => number) =>
    results.reduce((total, result) => total + read(result), 0);
  const waits = results.flatMap((result) => result.personWaits);
  const finishes = results.flatMap((result) => result.personFinishes);
  return {
    finished: `${sum((result) => result.finished)}/${sum((result) => result.expected)}`,
    modelCalls: sum((result) => result.modelCalls),
    overheadCalls: sum((result) => result.overheadCalls),
    conversations: sum((result) => result.sessions),
    refusals: sum((result) => result.refusals),
    hours: Math.round(sum((result) => result.endedAt) / 360_000) / 10,
    waitSeconds: [0.5, 0.9].map((share) => Math.round(percentile(waits, share) / 1_000)),
    finishSeconds: [0.5, 0.9].map((share) => Math.round(percentile(finishes, share) / 1_000)),
    weighted: Object.fromEntries(
      costs.map((cost) => [cost.name, Math.round(totalUse(results, cost) / 1_000)]),
    ),
    tokens: Object.fromEntries(
      costs.map(({ name }) => {
        const part = (key: "cacheWrite" | "cached" | "output") =>
          Math.round(sum((result) => result.use[name]![key]) / 1_000);
        return [name, [part("cacheWrite"), part("cached"), part("output")]];
      }),
    ),
  };
};

const VIBE_WORKLOADS = ["Vibe builds and reviews", "Long waits", "Eight hours"];
/** Longest a person may wait, at the 90th percentile, while Vibe work runs. */
const MAX_WAIT_MS = 2 * MINUTE;

describe("shared mode architecture", () => {
  it.effect(
    "a focused conversation serves people in time and costs no more than the others allow",
    () =>
      Effect.gen(function* () {
        const results = new Map<string, Map<string, DesignResult[]>>();
        for (const seed of seeds) {
          for (const workload of workloads(seed)) {
            for (const design of designs) {
              const result = yield* run(design, workload);
              assert.deepStrictEqual(
                [
                  result.finished,
                  result.duplicateFinals,
                  result.misrouted,
                  result.failures,
                  result.peakAgents,
                ],
                [workload.tasks.length, 0, 0, [], 1],
                `${design.name}: ${workload.name}`,
              );
              const byWorkload = results.get(design.name) ?? new Map<string, DesignResult[]>();
              results.set(design.name, byWorkload);
              byWorkload.set(workload.name, [...(byWorkload.get(workload.name) ?? []), result]);
            }
          }
        }
        const of = (design: Design, only?: ReadonlyArray<string>) =>
          [...results.get(design.name)!].flatMap(([name, runs]) =>
            !only || only.includes(name) ? runs : [],
          );
        for (const design of designs) {
          for (const [name, runs] of results.get(design.name)!) {
            yield* report(`${design.name}: ${name}`, summary(runs));
          }
          yield* report(`${design.name}: all`, summary(of(design)));
          yield* report(`${design.name}: Vibe`, summary(of(design, VIBE_WORKLOADS)));
        }

        const wait = (design: Design) =>
          percentile(
            of(design, VIBE_WORKLOADS).flatMap((result) => result.personWaits),
            0.9,
          );
        assert.isAtMost(wait(focused), MAX_WAIT_MS);
        assert.isAbove(wait(before), 4 * MAX_WAIT_MS);
        assert.isAbove(wait(separate), 4 * MAX_WAIT_MS);
        for (const cost of costs) {
          assert.isBelow(
            totalUse(of(focused, VIBE_WORKLOADS), cost),
            totalUse(of(before, VIBE_WORKLOADS), cost),
            cost.name,
          );
        }
        // Separate sessions would have to save 15% whatever the cache lifetime.
        assert.isAbove(totalUse(of(separate), costs[1]!), 0.85 * totalUse(of(before), costs[1]!));
      }),
    60_000 * seeds.length,
  );

  it.effect(
    "background work leaves a small account enough usage for people",
    () =>
      Effect.gen(function* () {
        for (const capacity of [6_000_000, 9_000_000]) {
          const account = { capacity, windowMs: 300 * MINUTE, billedAs: costs[0]!.name };
          const workload = workloads(1).at(-1)!;
          const [unpaced, paced] = [
            yield* run(before, workload, account),
            yield* run(focused, workload, account),
          ];
          yield* report(`${before.name}: ${capacity} per 5 hours`, summary([unpaced]));
          yield* report(`${focused.name}: ${capacity} per 5 hours`, summary([paced]));
          assert.isAbove(unpaced.refusals, 0);
          assert.strictEqual(paced.refusals, 0);
          assert.strictEqual(paced.finished, workload.tasks.length);
          assert.isAtMost(percentile(paced.personWaits, 0.9), MAX_WAIT_MS);
        }
      }),
    60_000,
  );
});
