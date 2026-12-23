import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import {
  consultInputFor,
  makeVoiceLookups,
  narrowThreadList,
  parseLookupArguments,
  type QuickAnswerRequest,
  speakable,
} from "./VoiceLookups.ts";
import {
  at,
  calls,
  request,
  running,
  says,
  SCOUT,
  thread as threadShell,
  TILES,
  told,
  voiceWorld,
} from "./voiceWorld.test-fixture.ts";

const thread = (title: string, lastActivityAt: string, computer?: string) => ({
  threadId: ThreadId.make(title),
  title,
  projectId: "project" as never,
  isWorking: false,
  isAgent: false,
  lastActivityAt: lastActivityAt as never,
  ...(computer === undefined ? {} : { computer }),
});

describe("consultInputFor", () => {
  it("reads a page of a thread on another computer", () => {
    expect(
      consultInputFor("read_thread", {
        threadId: "t1",
        environmentId: "env-1",
        cursor: "c1",
        query: "deploy",
      }),
    ).toMatchObject({
      action: "read_thread",
      threadId: "t1",
      environmentId: "env-1",
      cursor: "c1",
      query: "deploy",
    });
  });

  it("refuses a read with no thread and a search with no text", () => {
    expect(consultInputFor("read_thread", {})).toHaveProperty("refused");
    expect(consultInputFor("search_threads", { query: "  " })).toHaveProperty("refused");
  });

  it("offers nothing that could send or change a thing", () => {
    expect(consultInputFor("ask", { threadId: "t1", question: "hi" })).toHaveProperty("refused");
  });
});

describe("narrowThreadList", () => {
  it("keeps matching threads, newest first, and finds them by computer", () => {
    const narrowed = narrowThreadList(
      {
        action: "list_threads",
        status: "Found 3.",
        threads: [
          thread("Old notes", "2026-01-01T00:00:00.000Z", "Studio Mac"),
          thread("Unrelated", "2026-03-01T00:00:00.000Z"),
          thread("New notes", "2026-02-01T00:00:00.000Z", "Studio Mac"),
        ],
      },
      "studio",
    );
    expect(narrowed.threads?.map((row) => row.title)).toEqual(["New notes", "Old notes"]);
  });

  it("says when a long list was cut", () => {
    const narrowed = narrowThreadList(
      {
        action: "list_threads",
        status: "Found.",
        threads: Array.from({ length: 45 }, (_, index) =>
          thread(`Thread ${index}`, "2026-01-01T00:00:00.000Z"),
        ),
      },
      undefined,
    );
    expect(narrowed.threads).toHaveLength(40);
    expect(narrowed.status).toContain("showing the newest 40");
  });
});

describe("parseLookupArguments", () => {
  it("reads an object and reports nothing for anything else", () => {
    expect(parseLookupArguments('{"query":"x"}')).toEqual({ query: "x" });
    expect(parseLookupArguments("[1]")).toEqual({});
    expect(parseLookupArguments("not json")).toEqual({});
    expect(parseLookupArguments(undefined)).toEqual({});
  });
});

describe("speakable", () => {
  it("drops citations and keeps the words of inline links", () => {
    expect(
      speakable(
        "Node **26** is current. ([nodejs.org](https://nodejs.org/en/about)) See [the docs](https://x.test).",
      ),
    ).toBe("Node 26 is current. See the docs.");
  });
});

describe("quickAnswer", () => {
  type Voice = Effect.Success<typeof makeVoiceLookups>;
  const onCall = <A, E>(
    run: (
      quick: Voice["quickAnswer"],
      world: ReturnType<typeof voiceWorld>["world"],
      voice: Voice,
    ) => Effect.Effect<A, E>,
  ) => {
    const { world, layer } = voiceWorld();
    return makeVoiceLookups.pipe(
      Effect.flatMap((voice) => run(voice.quickAnswer, world, voice)),
      Effect.provide(layer),
    );
  };
  const chatTakesIt = { kind: "work", alongside: false, alreadyDone: [] };
  const toolNames = (body: Record<string, unknown> | undefined) =>
    ((body?.tools ?? []) as ReadonlyArray<{ type: string; name?: string }>).map(
      (tool) => tool.name ?? tool.type,
    );

  it.effect("speaks what the model answered", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push([says("It is sunny.")]);
        expect(yield* quick(request("r1"))).toEqual({ kind: "answer", text: "It is sunny." });
      }),
    ),
  );

  it.effect("hands anything needing work to the chat", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push([calls("start_work", { reason: "It changes a file." })]);
        expect(yield* quick(request("r1"))).toEqual(chatTakesIt);
      }),
    ),
  );

  it.effect("feeds a lookup's result back and answers from it", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push([calls("list_threads", { query: "racer" })], [says("One is working.")]);
        expect(yield* quick(request("r1"))).toEqual({ kind: "answer", text: "One is working." });
        expect(told(world.asked[1])).toContain("function_call_output");
        expect(told(world.asked[1])).toContain("Terrain tiles");
        expect(told(world.asked[1])).not.toContain("Pricing page");
      }),
    ),
  );

  it.effect("is told what its chat is doing, so a status question needs no lookup", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(12)));
        world.threads[0] = threadShell(SCOUT, "Scout", {
          projectId: "solla-agents",
          ...running(10),
        });
        world.activities = [
          {
            kind: "tool.started",
            turnId: "turn-1",
            createdAt: at(11),
            payload: {
              itemType: "command_execution",
              title: "Bash",
              detail: "npm run build",
              data: { input: { command: "npm run build", description: "Build the models" } },
            },
          },
        ];
        world.tasks = [{ detail: "Render the trailer", startedAt: at(4) }];
        world.messages = [
          { role: "assistant", text: "It's in its own project folder.", updatedAt: at(10) },
        ];
        world.model.push([says("I'm building the models.")]);
        yield* quick(request("r1", { transcript: "user [0-900ms]: What's taking so long?" }));
        const facts = told(world.asked[0]);
        expect(facts).toContain("Build the models, for 1 minute");
        expect(facts).toContain("Render the trailer, for 8 minutes");
        expect(facts).toContain("It's in its own project folder.");
        expect(facts).toContain("Terrain tiles");
        expect(facts).toContain("What's taking so long?");
        // Rules and what chats wrote never share a message.
        expect(world.asked[0]?.instructions).not.toContain("own project folder");
      }),
    ),
  );

  it.effect(
    "offers what the person's settings let it do, and nothing that approves or deletes",
    () =>
      onCall((quick, world) =>
        Effect.gen(function* () {
          const offered = (authority: QuickAnswerRequest["authority"]) =>
            Effect.gen(function* () {
              world.model.push([says("Fine.")]);
              yield* quick(request(authority, { authority, canWorkAlongside: false }));
              return toolNames(world.asked.at(-1));
            });
          const reads = [
            "web_search",
            "list_threads",
            "read_thread",
            "search_threads",
            "list_projects",
            "read_board",
          ];
          const sends = ["message_chat", "start_chat", "file_ticket"];
          expect(yield* offered("read-only")).toEqual([...reads, "start_work"]);
          expect(yield* offered("send")).toEqual([...reads, ...sends, "start_work"]);
          expect(yield* offered("full")).toEqual([
            ...reads,
            ...sends,
            "set_board",
            "stop_chat",
            "set_chat_model",
            "start_work",
          ]);
        }),
      ),
  );

  it.effect("starts a new job beside a busy chat, and offers that only when it is busy", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push([says("Fine.")]);
        yield* quick(request("free"));
        expect(toolNames(world.asked[0])).not.toContain("start_separate_work");

        world.threads[0] = threadShell(SCOUT, "Scout", {
          projectId: "solla-agents",
          ...running(0),
        });
        world.model.push([calls("start_separate_work", { reason: "A new job." })]);
        expect(yield* quick(request("busy"))).toEqual({ ...chatTakesIt, alongside: true });
        expect(toolNames(world.asked[1])).toContain("start_separate_work");
      }),
    ),
  );

  it.effect("the chat takes it when OpenAI refuses, never answers, or no key is saved", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        world.model.push(new Response("nope", { status: 500 }));
        expect(yield* quick(request("refused"))).toEqual(chatTakesIt);

        world.model.push("never answers");
        const waiting = yield* Effect.forkChild(quick(request("silent")));
        yield* TestClock.adjust("12 seconds");
        expect(yield* Fiber.join(waiting)).toEqual(chatTakesIt);

        world.key = Option.none();
        const askedBefore = world.asked.length;
        expect(yield* quick(request("no key"))).toEqual(chatTakesIt);
        expect(world.asked).toHaveLength(askedBefore);
      }),
    ),
  );

  it.effect("turns news of other chats off for the rest of the call when the person asks", () =>
    onCall((quick, world) =>
      Effect.gen(function* () {
        const ask = (id: string) => quick(request(id, { tellsOtherNews: true }));
        world.model.push(
          [calls("set_other_news", { wanted: false }), calls("start_work", { reason: "A game." })],
          [says("It is sunny.")],
          [calls("set_other_news", { wanted: true })],
          [says("You'll hear about them again.")],
        );
        // Said along with a request, the request still goes ahead.
        expect(yield* ask("r1")).toEqual({ ...chatTakesIt, otherNews: false });
        expect(yield* ask("r2")).toEqual({
          kind: "answer",
          text: "It is sunny.",
          otherNews: false,
        });
        expect(told(world.asked[1])).toContain("News of the person's other chats is off");
        expect(yield* ask("r3")).toMatchObject({ kind: "answer", otherNews: true });
        expect(told(world.asked[3])).toContain("News of other chats is on for this call.");
        // A call that tells no such news has nothing to turn off.
        world.model.push([says("Hello.")]);
        yield* quick(request("r4"));
        expect(toolNames(world.asked[4])).not.toContain("set_other_news");
      }),
    ),
  );

  it.effect("a device's lookup only ever reads", () =>
    onCall((_quick, world, voice) =>
      Effect.gen(function* () {
        for (const name of [
          "message_chat",
          "start_chat",
          "file_ticket",
          "set_board",
          "stop_chat",
          "set_chat_model",
          "start_work",
          "ask",
        ])
          expect(
            yield* voice.lookup(SCOUT, name, {
              chat: "Terrain tiles",
              project: "Acme Racer",
              status: "paused",
            }),
          ).toContain(`There is no lookup called ${name}.`);
        expect(world.commands).toEqual([]);
        expect(world.boardCalls).toEqual([]);
      }),
    ),
  );

  it.effect("reads a chat by what the person called it", () =>
    onCall((_quick, world, voice) =>
      Effect.gen(function* () {
        world.messages = [
          {
            id: "m1",
            role: "assistant",
            text: "Half the tiles are in.",
            createdAt: at(1),
            updatedAt: at(1),
          },
        ];
        const read = yield* voice.lookup(SCOUT, "read_thread", { name: "the terrain one" });
        expect(read).toContain('"title":"Terrain tiles"');
        expect(read).toContain(TILES);
        expect(yield* voice.lookup(SCOUT, "read_thread", { name: "payroll" })).toContain(
          'No chat is called \\"payroll\\".',
        );
      }),
    ),
  );
});
