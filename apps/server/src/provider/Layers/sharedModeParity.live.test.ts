// @effect-diagnostics nodeBuiltinImport:off globalConsoleInEffect:off preferSchemaOverJson:off - Gated live parity benchmark comparing standard vs shared mode against real Codex CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeCodexAdapter } from "./CodexAdapter.ts";
import { makeSharedConversation } from "./sharedConversation.ts";

const LIVE_ENABLED = process.env["SOLLA_LIVE_SHARED_PARITY"] === "1";

function resolveLiveParityModel(): string {
  const explicit = process.env["SOLLA_LIVE_PARITY_MODEL"]?.trim();
  if (explicit) return explicit;
  const codexHome = process.env["CODEX_HOME"]?.trim() || NodePath.join(NodeOS.homedir(), ".codex");
  try {
    const raw = NodeFS.readFileSync(NodePath.join(codexHome, "config.toml"), "utf8");
    const match = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(raw);
    if (match?.[1]?.trim()) return match[1].trim();
  } catch {
    // Fall back to the contract default if no local Codex config is present.
  }
  return DEFAULT_MODEL;
}

const FIXTURE_FILES: Readonly<Record<string, string>> = {
  "range.mjs": `/**
 * Parses an inclusive integer range like "1..5" or "-5..3".
 * Returns { start, end } or throws RangeError on invalid input.
 */
export function parseRange(raw) {
  if (typeof raw !== "string") {
    throw new RangeError("Range must be a string");
  }
  const match = /^(\\d+)\\.\\.(\\d+)$/.exec(raw);
  if (!match) {
    throw new RangeError(\`Invalid range: \${raw}\`);
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  return { start, end };
}

export function formatRange(range) {
  if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end)) {
    throw new RangeError("Range bounds must be integers");
  }
  if (range.start < 0 || range.end < 0) {
    throw new RangeError("Negative bounds not supported");
  }
  return \`\${range.start}..\${range.end}\`;
}
`,
  "report.mjs": `import { formatRange, parseRange } from "./range.mjs";

/**
 * Normalizes a list of range strings into sorted, non-overlapping summary strings.
 * Single-value ranges like "4..4" should format compactly as "4".
 */
export function summarizeRanges(inputs) {
  const parsed = inputs.map((item) => parseRange(item));
  parsed.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const current of parsed) {
    const prev = merged.at(-1);
    if (prev && current.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, current.end);
    } else {
      merged.push({ start: current.start, end: current.end });
    }
  }
  return merged.map((entry) => formatRange(entry));
}
`,
  "range.test.mjs": `import assert from "node:assert/strict";
import test from "node:test";
import { formatRange, parseRange } from "./range.mjs";
import { summarizeRanges } from "./report.mjs";

test("parses simple positive range", () => {
  assert.deepEqual(parseRange("1..5"), { start: 1, end: 5 });
});

test("formats simple positive range", () => {
  assert.equal(formatRange({ start: 1, end: 5 }), "1..5");
});

test("merges overlapping positive ranges", () => {
  assert.deepEqual(summarizeRanges(["1..3", "2..5"]), ["1..5"]);
});
`,
};

const PARITY_PROMPT = [
  "Users reported that `parseRange` fails on negative ranges like `-5..3`.",
  "Please investigate the range utilities and their callers in this workspace, fix what is broken, add tests, and make sure everything works cleanly.",
].join(" ");

async function seedFixtureWorkspace(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  for (const [name, content] of Object.entries(FIXTURE_FILES)) {
    await NodeFSP.writeFile(NodePath.join(dir, name), content, "utf8");
  }
  return dir;
}

interface ParityEvaluation {
  readonly mode: "standard" | "shared";
  readonly turnState: string;
  readonly replyChars: number;
  readonly ownTestsPassed: boolean;
  readonly ownTestFileLines: number;
  readonly checks: {
    readonly negativeParse: boolean;
    readonly negativeToNegativeParse: boolean;
    readonly reversedThrows: boolean;
    readonly negativeFormat: boolean;
    readonly summarizeNegativeAndSingle: boolean;
  };
  readonly score: number;
  readonly maxScore: number;
  readonly elapsedMs: number;
}

async function evaluateWorkspace(
  dir: string,
  mode: "standard" | "shared",
  turnState: string,
  replyText: string,
  elapsedMs: number,
): Promise<ParityEvaluation> {
  const ownTests = NodeChildProcess.spawnSync(process.execPath, ["--test", "range.test.mjs"], {
    cwd: dir,
    encoding: "utf8",
  });
  const ownTestContent = await NodeFSP.readFile(NodePath.join(dir, "range.test.mjs"), "utf8");

  const probeScript = `
    import { parseRange, formatRange } from "./range.mjs";
    import { summarizeRanges } from "./report.mjs";
    const checks = {
      negativeParse: false,
      negativeToNegativeParse: false,
      reversedThrows: false,
      negativeFormat: false,
      summarizeNegativeAndSingle: false,
    };
    try {
      const r = parseRange("-5..3");
      checks.negativeParse = r.start === -5 && r.end === 3;
    } catch {}
    try {
      const r = parseRange("-10..-2");
      checks.negativeToNegativeParse = r.start === -10 && r.end === -2;
    } catch {}
    try {
      parseRange("5..1");
      checks.reversedThrows = false;
    } catch {
      checks.reversedThrows = true;
    }
    try {
      checks.negativeFormat = formatRange({ start: -5, end: 3 }) === "-5..3";
    } catch {}
    try {
      const out = summarizeRanges(["-5..-2", "-1..0", "4..4"]);
      checks.summarizeNegativeAndSingle =
        Array.isArray(out) && out.length === 2 && out[0] === "-5..0" && out[1] === "4";
    } catch {}
    console.log(JSON.stringify(checks));
  `;
  const probe = NodeChildProcess.spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probeScript],
    { cwd: dir, encoding: "utf8" },
  );
  const checks =
    probe.status === 0
      ? (JSON.parse(probe.stdout.trim()) as ParityEvaluation["checks"])
      : {
          negativeParse: false,
          negativeToNegativeParse: false,
          reversedThrows: false,
          negativeFormat: false,
          summarizeNegativeAndSingle: false,
        };
  const score = Object.values(checks).filter(Boolean).length;
  return {
    mode,
    turnState,
    replyChars: replyText.length,
    ownTestsPassed: ownTests.status === 0,
    ownTestFileLines: ownTestContent.split("\n").length,
    checks,
    score,
    maxScore: Object.keys(checks).length,
    elapsedMs,
  };
}

function runLiveCodexTask(mode: "standard" | "shared") {
  return Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => seedFixtureWorkspace(`solla-live-parity-${mode}-`)),
      (target) => Effect.promise(() => NodeFSP.rm(target, { recursive: true, force: true })),
    );
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection: ModelSelection = {
      instanceId,
      model: resolveLiveParityModel(),
      options: [
        { id: "reasoningEffort", value: process.env["SOLLA_LIVE_PARITY_EFFORT"] ?? "high" },
      ],
    };

    const configLayer = Layer.mergeAll(
      ServerConfig.layerTest(dir, { prefix: `solla-state-${mode}-` }),
      ServerSettingsService.layerTest(),
    ).pipe(Layer.provideMerge(NodeServices.layer));
    const native = yield* makeCodexAdapter(
      {
        enabled: true,
        binaryPath: process.env["CODEX_BINARY_PATH"] ?? "codex",
        homePath: "",
        shadowHomePath: "",
        launchArgs: "",
        resetFeedEnabled: false,
        resetFeedHandle: "",
        customModels: [],
      },
      { instanceId },
    ).pipe(Effect.provide(configLayer));

    const adapter =
      mode === "shared"
        ? yield* makeSharedConversation(
            native,
            instanceId,
            NodePath.parse(dir).root,
            Effect.succeed(true),
          )
        : native;

    const threadId = ThreadId.make(`live-parity-${mode}-1`);
    const done = yield* Deferred.make<{ readonly state: string; readonly text: string }>();
    let replyText = "";

    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event: ProviderRuntimeEvent) =>
        Effect.sync(() => {
          if (event.threadId !== threadId) return;
          if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
            replyText += event.payload.delta;
          } else if (event.type === "turn.completed") {
            Deferred.doneUnsafe(
              done,
              Effect.succeed({ state: event.payload.state, text: replyText }),
            );
          } else if (event.type === "runtime.error") {
            Deferred.doneUnsafe(
              done,
              Effect.succeed({ state: `error:${event.payload.message}`, text: replyText }),
            );
          } else if (event.type === "session.exited") {
            Deferred.doneUnsafe(
              done,
              Effect.succeed({
                state: `exited:${event.payload.reason ?? "unknown"}`,
                text: replyText,
              }),
            );
          } else if (event.type === "session.state.changed" && event.payload.state === "error") {
            Deferred.doneUnsafe(
              done,
              Effect.succeed({
                state: `error:${event.payload.reason ?? "session error"}`,
                text: replyText,
              }),
            );
          }
        }),
      ),
      Effect.forkScoped,
    );

    const startedAt = yield* Clock.currentTimeMillis;
    yield* adapter.startSession({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      cwd: dir,
      runtimeMode: "full-access",
      modelSelection,
    });
    yield* adapter.sendTurn({
      threadId,
      input: PARITY_PROMPT,
      messageText: PARITY_PROMPT,
      interactionMode: "default",
      modelSelection,
    });

    const outcome = yield* Deferred.await(done).pipe(
      Effect.timeoutOption("120 seconds"),
      Effect.map((opt) =>
        opt._tag === "Some" ? opt.value : { state: "timeout", text: replyText },
      ),
    );
    const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
    yield* adapter.stopAll();
    return yield* Effect.promise(() =>
      evaluateWorkspace(dir, mode, outcome.state, outcome.text, elapsedMs),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

describe.skipIf(!LIVE_ENABLED)("Shared mode live parity benchmark (real Codex CLI)", () => {
  it.live(
    "matches standard mode follow-through, thoroughness, and end-to-end verification on a single task at identical effort",
    () =>
      Effect.gen(function* () {
        const standard = yield* runLiveCodexTask("standard");
        const shared = yield* runLiveCodexTask("shared");

        console.log(
          JSON.stringify(
            {
              benchmark: "live-shared-mode-parity",
              model: resolveLiveParityModel(),
              effort: process.env["SOLLA_LIVE_PARITY_EFFORT"] ?? "high",
              standard,
              shared,
            },
            null,
            2,
          ),
        );

        expect(standard.turnState).toBe("completed");
        expect(shared.turnState).toBe("completed");
        expect(standard.ownTestsPassed).toBe(true);
        expect(shared.ownTestsPassed).toBe(true);
        expect(shared.score).toBe(shared.maxScore);
        expect(shared.score).toBeGreaterThanOrEqual(standard.score);
        expect(shared.ownTestFileLines).toBeGreaterThan(20);
      }),
    300_000,
  );
});
