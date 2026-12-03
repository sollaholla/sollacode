// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import {
  antigravityLiveOutputIntervalMillis,
  antigravityTaskLogPath,
  antigravityTranscriptEnd,
  antigravityTranscriptPath,
  readAntigravityTaskLogTail,
  readAntigravityTranscriptThoughts,
} from "./antigravityLiveOutput.ts";

const tempFile = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-live-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
).pipe(Effect.map((dir) => NodePath.join(dir, "file")));

/** A tool result far longer than one transcript read. */
const hugeLine = `${JSON.stringify({ step_index: 1, type: "GENERIC", content: "y".repeat(2_500_000) })}\n`;

const thoughtLine = (stepIndex: number, thinking: string) =>
  `${JSON.stringify({ step_index: stepIndex, type: "PLANNER_RESPONSE", status: "DONE", thinking })}\n`;

describe("Antigravity file paths", () => {
  it.effect("are built only from a plain conversation id and a step number", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = "/Users/me";
      expect(antigravityTaskLogPath(path, { home, conversationId: "abc-123", stepIndex: 7 })).toBe(
        "/Users/me/.gemini/antigravity-cli/brain/abc-123/.system_generated/tasks/task-7.log",
      );
      expect(antigravityTranscriptPath(path, { home, conversationId: "abc-123" })).toBe(
        "/Users/me/.gemini/antigravity-cli/brain/abc-123/.system_generated/logs/transcript_full.jsonl",
      );
      for (const conversationId of ["", "../../etc", "a/b", "a b", ".hidden", "x".repeat(65)]) {
        expect(antigravityTaskLogPath(path, { home, conversationId, stepIndex: 1 })).toBeNull();
        expect(antigravityTranscriptPath(path, { home, conversationId })).toBeNull();
      }
      for (const stepIndex of [-1, 1.5, Number.NaN, Number.MAX_VALUE]) {
        expect(antigravityTaskLogPath(path, { home, conversationId: "abc", stepIndex })).toBeNull();
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("slows live updates after a command's first minute", () => {
    expect(antigravityLiveOutputIntervalMillis(0)).toBe(2_000);
    expect(antigravityLiveOutputIntervalMillis(59_999)).toBe(2_000);
    expect(antigravityLiveOutputIntervalMillis(60_000)).toBe(5_000);
  });
});

describe("readAntigravityTaskLogTail", () => {
  it.effect("reads the end of a log, and nothing when it has not grown or is missing", () =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      expect(yield* readAntigravityTaskLogTail(file, null)).toBeNull();
      yield* Effect.promise(() => NodeFSP.writeFile(file, "one\ntwo\n"));
      const first = yield* readAntigravityTaskLogTail(file, null);
      expect(first).toEqual({ size: 8n, tail: "one\ntwo" });
      expect(yield* readAntigravityTaskLogTail(file, 8n)).toBeNull();
      // A long log: only its end is read, and the line the read cut is dropped.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(file, `${"x".repeat(20_000)}\n${"filler line\n".repeat(900)}last\n`),
      );
      const long = yield* readAntigravityTaskLogTail(file, 8n);
      expect(long?.tail.endsWith("filler line\nlast")).toBe(true);
      expect(long?.tail.split("\n")).toHaveLength(14);
      expect(long?.tail).not.toContain("x");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("readAntigravityTranscriptThoughts", () => {
  it.effect("reads only complete lines written after the cursor", () =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      expect(yield* antigravityTranscriptEnd(file)).toEqual({ offset: 0n, skippingLine: false });
      yield* Effect.promise(() => NodeFSP.writeFile(file, thoughtLine(1, "earlier turn")));
      const start = yield* antigravityTranscriptEnd(file);
      expect((yield* readAntigravityTranscriptThoughts(file, start)).thoughts).toEqual([]);

      // A line still being written is left for the next read.
      const half = thoughtLine(3, "second").slice(0, 30);
      yield* Effect.promise(() => NodeFSP.appendFile(file, thoughtLine(2, "first") + half));
      const one = yield* readAntigravityTranscriptThoughts(file, start);
      expect(one.thoughts.map((thought) => thought.text)).toEqual(["first"]);
      yield* Effect.promise(() => NodeFSP.appendFile(file, thoughtLine(3, "second").slice(30)));
      const two = yield* readAntigravityTranscriptThoughts(file, one.cursor);
      expect(two.thoughts.map((thought) => [thought.stepIndex, thought.text])).toEqual([
        [3, "second"],
      ]);
      expect((yield* readAntigravityTranscriptThoughts(file, two.cursor)).thoughts).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("steps past a line too long to hold and carries on with the next", () =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(file, hugeLine + thoughtLine(2, "after the flood")),
      );
      let cursor = { offset: 0n, skippingLine: false };
      const found: string[] = [];
      for (let reads = 0; reads < 6; reads += 1) {
        const read = yield* readAntigravityTranscriptThoughts(file, cursor);
        cursor = read.cursor;
        found.push(...read.thoughts.map((thought) => thought.text));
      }
      expect(found).toEqual(["after the flood"]);
      expect(cursor.skippingLine).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("yields nothing for a missing file and keeps the cursor", () =>
    Effect.gen(function* () {
      const file = yield* tempFile;
      const cursor = { offset: 5n, skippingLine: false };
      expect(yield* readAntigravityTranscriptThoughts(file, cursor)).toEqual({
        cursor,
        thoughts: [],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
