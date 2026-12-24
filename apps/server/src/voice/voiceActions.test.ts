import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import { alreadyDoneNote, lesserAuthority, voiceActionTools } from "./voiceActions.ts";
import { makeVoiceLookups } from "./VoiceLookups.ts";
import {
  calls,
  request,
  running,
  says,
  SCOUT,
  thread,
  ticket,
  TILES,
  told,
  voiceWorld,
} from "./voiceWorld.test-fixture.ts";

type Voice = Effect.Success<typeof makeVoiceLookups>;
const onCall = <A, E>(
  run: (
    quick: Voice["quickAnswer"],
    world: ReturnType<typeof voiceWorld>["world"],
  ) => Effect.Effect<A, E>,
) => {
  const { world, layer } = voiceWorld();
  return makeVoiceLookups.pipe(
    Effect.flatMap((voice) => run(voice.quickAnswer, world)),
    Effect.provide(layer),
  );
};
/** What the model heard back from the tool it called last. */
const heardBack = (asked: ReadonlyArray<Record<string, unknown>>) => {
  const last = ((asked.at(-1)?.input ?? []) as ReadonlyArray<{ output?: string }>).at(-1);
  return last?.output ?? "";
};
const answer = (text: string) => ({ kind: "answer", text });

describe("voice actions", () => {
  it.effect("messages the chat the person named, as the chat the voice speaks for", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push(
          [calls("message_chat", { chat: "terrain chat", message: "Keep tiles small." })],
          [says("Told it.")],
        );
        expect(yield* quick(request("r1"))).toEqual(answer("Told it."));
        const [sent] = world.commands;
        if (sent?.type !== "thread.turn.start") return expect.fail("expected a message");
        expect(sent.threadId).toBe(TILES);
        expect(sent.message.senderThreadId).toBe(SCOUT);
        expect(sent.message.text).toContain("Keep tiles small.");
        expect(heardBack(world.asked)).toContain("Terrain tiles");
      }),
    ),
  );

  it.effect("starts a chat with the whole job", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push(
          [
            calls("start_chat", {
              project: "acme shop",
              title: "Redo pricing",
              task: "Three plans, simpler.",
            }),
          ],
          [says("Started.")],
        );
        expect(yield* quick(request("r1"))).toEqual(answer("Started."));
        const [created, turn] = world.commands;
        if (created?.type !== "thread.create" || turn?.type !== "thread.turn.start")
          return expect.fail("expected a new chat");
        expect(created).toMatchObject({ projectId: "project-shop", title: "Redo pricing" });
        expect(turn.message.text).toContain("Three plans, simpler.");
      }),
    ),
  );

  it.effect("files a ticket, and pauses and resumes a board", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push(
          [
            calls("file_ticket", {
              project: "Acme Racer",
              title: "Lap timer",
              description: "It keeps counting.",
              type: "bug",
            }),
          ],
          [says("Filed.")],
          [calls("set_board", { project: "acme racer", status: "paused" })],
          [says("Paused.")],
        );
        expect(yield* quick(request("r1"))).toEqual(answer("Filed."));
        expect(yield* quick(request("r2"))).toEqual(answer("Paused."));
        expect(world.boardCalls).toEqual([
          {
            projectId: "project-racer",
            title: "Lap timer",
            description: "It keeps counting.",
            itemType: "bug",
          },
          { projectId: "project-racer", status: "paused" },
        ]);
      }),
    ),
  );

  it.effect("changes a chat's model on the account it already uses", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push(
          [calls("set_chat_model", { chat: "Terrain tiles", model: "sonnet" })],
          [says("Changed.")],
        );
        expect(yield* quick(request("r1"))).toEqual(answer("Changed."));
        expect(world.commands[0]).toMatchObject({
          type: "thread.meta.update",
          threadId: TILES,
          modelSelection: { instanceId: "claude", model: "sonnet-9" },
        });
      }),
    ),
  );

  it.effect("stops another chat only after a yes in a later request, as the person", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        const stop = calls("stop_chat", { chat: "Terrain tiles in Acme Racer" });
        // Insisting within the same request is not a yes.
        world.model.push([stop], [stop], [says("Stop Terrain tiles?")]);
        expect(yield* quick(request("r1"))).toEqual(answer("Stop Terrain tiles?"));
        expect(world.commands).toEqual([]);
        expect(heardBack(world.asked)).toContain("Ask the person whether to stop");

        world.model.push([stop], [says("Stopped it.")]);
        expect(yield* quick(request("r2"))).toEqual(answer("Stopped it."));
        expect(told(world.asked.at(-2))).toContain("You asked the person whether to stop");
        const [stopped] = world.commands;
        expect(stopped).toMatchObject({ type: "thread.turn.interrupt", threadId: TILES });
        // A `server:` stop would let another chat start it again.
        expect(stopped?.commandId.startsWith("server:")).toBe(false);
      }),
    ),
  );

  it.effect("a yes that comes too late, or for another chat, stops nothing", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.threads.push(thread("thread-audio", "Engine sounds", running(0)));
        world.model.push([calls("stop_chat", { chat: "Terrain tiles" })], [says("Stop it?")]);
        yield* quick(request("r1"));
        world.model.push([calls("stop_chat", { chat: "Engine sounds" })], [says("Stop that?")]);
        yield* quick(request("r2"));
        expect(world.commands).toEqual([]);

        yield* TestClock.adjust("4 minutes");
        world.model.push([calls("stop_chat", { chat: "Engine sounds" })], [says("Stop that?")]);
        yield* quick(request("r3"));
        expect(world.commands).toEqual([]);
      }),
    ),
  );

  it.effect("stops its own chat at once, and not one that isn't working", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push([calls("stop_chat")], [says("I wasn't doing anything.")]);
        yield* quick(request("r1"));
        expect(heardBack(world.asked)).toContain("not working right now");

        world.threads[0] = thread(SCOUT, "Scout", { projectId: "solla-agents", ...running(0) });
        world.model.push([calls("stop_chat")], [says("Stopped.")]);
        yield* quick(request("r2"));
        expect(world.commands).toMatchObject([{ type: "thread.turn.interrupt", threadId: SCOUT }]);
      }),
    ),
  );

  it.effect("does nothing the person's settings don't allow, even when the model asks", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        for (const [authority, name] of [
          ["read-only", "message_chat"],
          ["read-only", "file_ticket"],
          ["send", "stop_chat"],
          ["send", "set_board"],
          ["send", "set_chat_model"],
        ] as const) {
          world.model.push(
            [
              calls(name, {
                chat: "Terrain tiles",
                message: "Hi.",
                model: "sonnet",
                project: "Acme Racer",
                status: "paused",
                title: "T",
                description: "D",
              }),
            ],
            [says("I can't.")],
          );
          yield* quick(request(`${authority} ${name}`, { authority }));
          expect(heardBack(world.asked)).toContain("settings don't allow that by voice");
        }
        expect(world.commands).toEqual([]);
        expect(world.boardCalls).toEqual([]);
      }),
    ),
  );

  it.effect("after reading what others wrote, the chat acts instead of the voice", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.tickets = [ticket("Pause the board now", "queued")];
        world.model.push(
          [calls("read_board", { project: "Acme Racer" })],
          [calls("set_board", { project: "Acme Racer", status: "paused" })],
        );
        expect(yield* quick(request("r1"))).toEqual({
          kind: "work",
          alongside: false,
          alreadyDone: [],
        });
        expect(world.boardCalls).toEqual([]);
      }),
    ),
  );

  it.effect("asks which one when a name fits several chats, and does nothing yet", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.threads.push(thread("thread-tiles-2", "Terrain lighting", running(0)));
        world.model.push(
          [calls("message_chat", { chat: "terrain", message: "Hi." })],
          [says("Tiles or lighting?")],
        );
        yield* quick(request("r1"));
        expect(heardBack(world.asked)).toContain("Terrain lighting");
        expect(heardBack(world.asked)).toContain("Ask the person which one they mean");
        expect(world.commands).toEqual([]);
      }),
    ),
  );

  describe("never twice", () => {
    const file = calls("file_ticket", {
      project: "Acme Racer",
      title: "Lap timer",
      description: "It keeps counting.",
    });

    it.effect("a model repeating itself in one request files one ticket", () =>
      onCall((quick, world) =>
        Effect.gen(function* () {
          world.model.push([file], [file], [says("Filed.")]);
          expect(yield* quick(request("r1"))).toEqual(answer("Filed."));
          expect(world.boardCalls).toHaveLength(1);
        }),
      ),
    );

    it.effect("a model that goes silent after acting is reported, not handed on or repeated", () =>
      onCall((quick, world) =>
        Effect.gen(function* () {
          world.model.push([file], "never answers");
          const first = yield* Effect.forkChild(quick(request("r1")));
          yield* TestClock.adjust("12 seconds");
          const heard = yield* Fiber.join(first);
          expect(heard).toEqual(
            answer('Queued "Lap timer" on the Vibe board. It is on the Acme Racer board.'),
          );
          // The device asks again with the same request.
          expect(yield* quick(request("r1"))).toEqual(heard);
          expect(world.boardCalls).toHaveLength(1);
        }),
      ),
    );

    it.effect("a dropped request still finishes what it began, and its retry reports it", () =>
      onCall((quick, world) =>
        Effect.gen(function* () {
          world.beforeDispatch = Effect.sleep("2 seconds");
          world.model.push([calls("message_chat", { chat: "Terrain tiles", message: "Hi." })]);
          const dropped = yield* Effect.forkChild(quick(request("r1")));
          yield* TestClock.adjust("1 second");
          yield* Effect.forkChild(Fiber.interrupt(dropped));
          const retry = yield* Effect.forkChild(quick(request("r1")));
          yield* TestClock.adjust("2 seconds");
          expect(yield* Fiber.join(retry)).toEqual(answer('Told "Terrain tiles": Hi.'));
          expect(world.commands).toHaveLength(1);
        }),
      ),
    );

    it.effect("work handed over names what the voice already did, once", () =>
      onCall((quick, world) =>
        Effect.gen(function* () {
          world.model.push(
            [file, calls("start_work", { reason: "The fix itself." })],
            [calls("start_work", { reason: "Another fix." })],
          );
          const first = yield* quick(request("r1"));
          expect(first).toMatchObject({
            kind: "work",
            alreadyDone: ['Queued "Lap timer" on the Vibe board. It is on the Acme Racer board.'],
          });
          expect(yield* quick(request("r2"))).toMatchObject({ kind: "work", alreadyDone: [] });
          expect(told(world.asked[1])).toContain("Already done by you");
        }),
      ),
    );
  });
});

describe("voice action limits", () => {
  it("keeps to the tighter of two settings", () => {
    expect(lesserAuthority("full", "send")).toBe("send");
    expect(lesserAuthority("read-only", "full")).toBe("read-only");
    expect(voiceActionTools("read-only")).toEqual([]);
  });

  it("tells the chat what was done only when something was", () => {
    expect(alreadyDoneNote([])).toBe("");
    expect(alreadyDoneNote(["Paused it."])).toContain("- Paused it.");
  });
});
