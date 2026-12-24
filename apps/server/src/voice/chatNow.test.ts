import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import { describeCallFacts } from "./callFacts.ts";
import {
  type ChatNow,
  latestStep,
  readChatNow,
  spokenAge,
  spokenChatNow,
  workProgress,
} from "./chatNow.ts";
import { at, running, SCOUT, thread, voiceWorld } from "./voiceWorld.test-fixture.ts";

const step = (kind: string, minutes: number, payload: Record<string, unknown>) => ({
  kind,
  turnId: "turn-1",
  createdAt: at(minutes),
  payload,
});
const command = (toolCallId: string, description?: string) => ({
  itemType: "command_execution",
  title: "Bash",
  detail: "npm test",
  data: { toolCallId, input: { command: "npm test", ...(description ? { description } : {}) } },
});
const now = (over: Partial<ChatNow> = {}): ChatNow => ({
  working: true,
  workingSince: at(0),
  step: null,
  tasks: [],
  heldUpBy: null,
  wrote: [],
  ...over,
});

describe("latestStep", () => {
  it("names a step as its provider described it, dated from when it began", () => {
    expect(
      latestStep([
        step("tool.started", 1, command("a", "Run the login tests")),
        step("tool.updated", 4, command("a", "Run the login tests")),
        step("context-window.updated", 5, {}),
      ]),
    ).toEqual({ words: "Run the login tests", detail: "npm test", at: at(1), running: true });
  });

  it("falls back to the kind of step, and knows when it has finished", () => {
    expect(latestStep([step("tool.completed", 2, command("a"))])).toMatchObject({
      words: "running a command",
      running: false,
    });
    expect(
      latestStep([
        step("tool.started", 2, { itemType: "mcp_tool_call", title: "acme · list_orders" }),
      ])?.words,
    ).toBe("using list orders");
  });

  it("is nothing when the turn has used no tool", () => {
    expect(latestStep([step("context-window.updated", 1, {})])).toBeNull();
  });
});

describe("spokenAge", () => {
  it("says a time the way a person would", () => {
    const ages = [0.5, 1, 12, 60, 95, 60 * 50].map((minutes) => spokenAge(at(0), minutes * 60_000));
    expect(ages).toEqual([
      "less than a minute",
      "1 minute",
      "12 minutes",
      "1 hour",
      "1 hour 35 minutes",
      "2 days",
    ]);
    // A clock that is a little ahead is not a negative age.
    expect(spokenAge(at(5), 0)).toBe("less than a minute");
  });
});

describe("spokenChatNow", () => {
  const nowMs = 10 * 60_000;
  it("says the step, the background work and what holds it up", () => {
    expect(
      spokenChatNow(
        now({
          step: { words: "Run the login tests", detail: null, at: at(8), running: true },
          tasks: [{ words: "Render the trailer", startedAt: at(4) }],
          heldUpBy: "a usage limit on Claude",
        }),
        nowMs,
      ),
    ).toBe(
      "Waiting for a usage limit on Claude. Current step: Run the login tests, for 2 minutes. Running in the background: Render the trailer, for 6 minutes.",
    );
  });

  it("makes nothing up for a chat with nothing to report", () => {
    expect(spokenChatNow(now({ working: false }), nowMs)).toBe("");
  });
});

describe("workProgress", () => {
  const SECOND = 1_000;
  const doing = (words: string, minutes: number) =>
    now({ step: { words, detail: null, at: at(minutes), running: true } });

  it("tells the step with how long it has run, and keeps to it until something is new", () => {
    const progress = workProgress();
    const first = "Working for 2 minutes. Current step: Build the models, for 1 minute.";
    expect(progress(doing("Build the models", 1), "", 120 * SECOND)).toBe(first);
    // Read again a minute later on the same step: nothing to tell.
    expect(progress(doing("Build the models", 1), "", 180 * SECOND)).toBe(first);
    // After a while the times are told again, so they are never far off.
    expect(progress(doing("Build the models", 1), "", 240 * SECOND)).toBe(
      "Working for 4 minutes. Current step: Build the models, for 3 minutes.",
    );
  });

  it("does not tell every one of many quick steps", () => {
    const progress = workProgress();
    const first = progress(doing("Read the scene", 0), "", 0);
    expect(progress(doing("Read the notes", 0), "", 5 * SECOND)).toBe(first);
    expect(progress(doing("Build the models", 0), "", 16 * SECOND)).toContain("Build the models");
  });

  it("says so when no step is known, and gives the chat's own note first", () => {
    expect(workProgress()(now(), "I'll check the scene first.", 60 * SECOND)).toBe(
      "I'll check the scene first. Working for 1 minute. No step of the work reported yet.",
    );
    expect(workProgress()(now({ working: false, workingSince: null }), "", 0)).toBe("");
  });
});

describe("readChatNow", () => {
  const read = (set: (world: ReturnType<typeof voiceWorld>["world"]) => void) => {
    const { world, layer } = voiceWorld();
    set(world);
    return readChatNow(SCOUT).pipe(Effect.map(Option.getOrThrow), Effect.provide(layer));
  };
  const scout = (over: Record<string, unknown>) => thread(SCOUT, "Scout", over);

  it.effect("leaves out the step of a turn that has ended", () =>
    read((world) => {
      world.threads[0] = scout({
        latestTurn: { ...running(0).latestTurn, state: "completed", completedAt: at(3) },
      });
      world.activities = [step("tool.completed", 2, command("a"))];
    }).pipe(
      Effect.map((chat) =>
        expect(chat).toMatchObject({ working: false, workingSince: null, step: null }),
      ),
    ),
  );

  it.effect("a chat waiting on background work is still working", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(at(5)));
      const chat = yield* read((world) => {
        world.threads[0] = scout({
          latestTurn: { ...running(0).latestTurn, state: "completed", completedAt: at(3) },
          session: { status: "ready", activeTurnId: null, lastError: null, updatedAt: at(3) },
          backgroundTasks: { runningCount: 1, latestActivityAt: at(4) },
        });
        world.tasks = [{ detail: null, startedAt: at(1) }];
      });
      expect(chat.tasks).toEqual([{ words: "a background task", startedAt: at(1) }]);
    }),
  );

  it.effect("a stopped chat has nothing left running", () =>
    read((world) => {
      world.threads[0] = scout({
        session: { status: "stopped", activeTurnId: null, lastError: null, updatedAt: at(3) },
      });
      world.tasks = [{ detail: "Render the trailer", startedAt: at(1) }];
    }).pipe(Effect.map((chat) => expect(chat.tasks).toEqual([]))),
  );

  it.effect("says when it waits for the person, or stopped on an error", () =>
    Effect.gen(function* () {
      const heldUp = (over: Record<string, unknown>) =>
        read((world) => {
          world.threads[0] = scout(over);
        }).pipe(Effect.map((chat) => chat.heldUpBy));
      expect(yield* heldUp({})).toBeNull();
      expect(yield* heldUp({ hasPendingApprovals: true })).toContain("an approval");
      expect(yield* heldUp({ hasPendingUserInput: true })).toContain("an answer");
      // A question from a turn that is over keeps its flag; nobody waits for it.
      const leftOver = yield* read((world) => {
        world.threads[0] = scout({ ...running(0), hasPendingUserInput: true });
        world.activities = [
          { ...step("user-input.requested", 0, { requestId: "old" }), turnId: "turn-0" },
        ];
      });
      expect(leftOver.heldUpBy).toBeNull();
      expect(
        yield* heldUp({
          session: {
            status: "error",
            activeTurnId: null,
            lastError: "No disk space",
            updatedAt: at(0),
          },
        }),
      ).toBe("an error: No disk space");
    }),
  );
});

describe("describeCallFacts", () => {
  const facts = {
    nowMs: 10 * 60_000,
    clock: "Friday 3:10 PM",
    threadId: SCOUT,
    chat: null,
    others: [],
    moreAtWork: 0,
    done: [],
    askedToStop: null,
    otherNewsOff: false,
  };

  it("says so when nothing is known, rather than leaving it out", () => {
    const text = describeCallFacts(facts);
    expect(text).toContain("It could not be read just now.");
    expect(text).toContain("No other chat is working.");
  });

  it("names the other chats at work, what was done, and the stop waiting for a yes", () => {
    const text = describeCallFacts({
      ...facts,
      chat: now({ working: false, wrote: [{ text: "All done.", at: at(4) }] }),
      others: [
        {
          title: "Terrain tiles",
          project: "Acme Racer",
          since: at(7),
          waitsForPerson: false,
          own: false,
        },
        { title: "Flights", project: null, since: null, waitsForPerson: true, own: true },
      ],
      moreAtWork: 2,
      done: ["Paused the Acme Racer board."],
      askedToStop: "Terrain tiles",
    });
    expect(text).toContain('- You wrote there 6 minutes ago: "All done."');
    expect(text).toContain('- "Terrain tiles" in Acme Racer: working, for 3 minutes');
    expect(text).toContain('- "Flights", a side chat of yours: waiting for the person');
    expect(text).toContain("- and 2 more");
    expect(text).toContain("- Paused the Acme Racer board.");
    expect(text).toContain('whether to stop "Terrain tiles"');
  });
});
