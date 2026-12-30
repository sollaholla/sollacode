import { describe, expect, it } from "@effect/vitest";
import { ThreadId, type VibeItem, type VibeItemWait } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeVoiceLookups } from "./VoiceLookups.ts";
import { ticketWaitsFor } from "./voiceWorkspace.ts";
import { at, SCOUT, ticket, voiceWorld } from "./voiceWorld.test-fixture.ts";

const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));

const look = (
  name: string,
  args: Record<string, unknown>,
  tickets: ReadonlyArray<ReturnType<typeof ticket>> = [],
) => {
  const { world, layer } = voiceWorld();
  world.tickets = tickets;
  return makeVoiceLookups.pipe(
    Effect.flatMap((voice) => voice.lookup(SCOUT, name, args)),
    Effect.map(decodeResult),
    Effect.provide(layer),
  );
};

const tickets = [
  ticket("Lap timer", "working", {
    description: "It keeps counting.",
    openQuestions: [{ question: "Which lap?" }],
  }),
  ticket("New engine sound", "ready-to-release", {
    openQuestions: [{ question: "Louder?", askedAfterReviewRound: 1 }],
  }),
  ticket("Winter tyres", "ready-to-release", {
    mergeAfter: { condition: { kind: "release" }, mergeWhenMet: false, setAt: at(1) },
  }),
  ticket("Sky colours", "queued", {
    attention: { kind: "usage-limit", message: "Builder paused on a usage limit (acct 4711)." },
  }),
  ticket("Old menu", "done", { updatedAt: at(1) }),
  ticket("New menu", "done", { updatedAt: at(2) }),
];

describe("list_projects", () => {
  it.effect("lists projects with the state of their boards, and narrows by name", () =>
    Effect.gen(function* () {
      const { projects } = yield* look("list_projects", {});
      expect(projects.map((project: { name: string }) => project.name)).toEqual([
        "Acme Racer",
        "Acme Shop",
      ]);
      expect(projects[0].board).toMatchObject({ status: "running", workingOn: ["Lap timer"] });
      expect(projects[1].board).toBeUndefined();
      expect((yield* look("list_projects", { query: "shop" })).projects).toHaveLength(1);
    }),
  );
});

describe("read_board", () => {
  it("says a ticket's wait for a chat, a time or a busy computer out loud", () => {
    const waiting = (target: VibeItemWait["target"]) =>
      ({
        status: "waiting-merge",
        attention: null,
        wait: {
          target,
          sentence: "ten scans are still running",
          setAt: "2026-06-01T12:00:00.000Z",
          criteria: [],
          state: "waiting",
        },
      }) as unknown as VibeItem;
    expect(
      ticketWaitsFor(
        waiting({ kind: "chat", threadId: ThreadId.make("chat-1"), title: "Test results" }),
      ),
    ).toBe("Test results chat: ten scans are still running");
    expect(ticketWaitsFor(waiting({ kind: "time", at: "2026-06-02T09:00:00.000Z" }))).toBe(
      "2026-06-02 09:00 UTC: ten scans are still running",
    );
    expect(
      ticketWaitsFor({
        status: "reviewing",
        attention: null,
        computerWait: { since: "2026-06-01T12:00:00.000Z" },
      } as unknown as VibeItem),
    ).toBe("this computer to have time to check it, then it goes on by itself");
  });

  it.effect("says what each open ticket waits for, and what was finished last", () =>
    Effect.gen(function* () {
      expect(yield* look("read_board", { project: "the racer project" }, tickets)).toEqual({
        project: "Acme Racer",
        status: "running",
        openTickets: 4,
        doneTickets: 2,
        tickets: [
          { title: "Lap timer", stage: "working", waitsFor: "an answer from the person" },
          { title: "New engine sound", stage: "ready-to-release" },
          {
            title: "Winter tyres",
            stage: "ready-to-release",
            waitsFor: "Merge held until released",
          },
          {
            title: "Sky colours",
            stage: "queued",
            waitsFor:
              "The Builder reached its usage limit, so switch its model or account, then retry.",
          },
        ],
        latestDone: ["New menu", "Old menu"],
      });
    }),
  );

  it.effect("reads one ticket in full", () =>
    Effect.gen(function* () {
      expect(
        yield* look("read_board", { project: "Acme Racer", ticket: "lap timer" }, tickets),
      ).toMatchObject({
        title: "Lap timer",
        description: "It keeps counting.",
        latestNotes: [{ text: "Started." }],
      });
    }),
  );

  it.effect("offers the closest names for a ticket or project it can't find", () =>
    Effect.gen(function* () {
      expect(
        yield* look("read_board", { project: "Acme Racer", ticket: "menu" }, tickets),
      ).toMatchObject({ problem: 'Several tickets fit "menu".' });
      expect((yield* look("read_board", { project: "payroll" })).error).toContain(
        'No project is called "payroll".',
      );
      expect((yield* look("read_board", {})).error).toBe("read_board needs a project.");
    }),
  );
});
