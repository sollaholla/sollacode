import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AntigravitySettings, ProviderInstanceId } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  makeAntigravityTextGeneration,
  resolveAntigravityTextGenerationModelAndEffort,
} from "./AntigravityTextGeneration.ts";
import type * as TextGeneration from "./TextGeneration.ts";

const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);
const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const decodeCapture = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      argv: Schema.Array(Schema.String),
      stdin: Schema.String,
    }),
  ),
);
const decodeStdinMessage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      event: Schema.String,
      message: Schema.Struct({ content: Schema.String }),
    }),
  ),
);

const AntigravityTextGenerationTestLayer = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-agy-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

function withFakeAntigravityCli<A, E, R>(
  input: {
    readonly stdout: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly hangAfterStderr?: boolean;
  },
  run: (ctx: {
    readonly textGeneration: TextGeneration.TextGeneration["Service"];
    readonly readCaptured: Effect.Effect<{
      readonly argv: ReadonlyArray<string>;
      readonly stdin: string;
    }>;
  }) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-agy-tg-" });
    const binaryPath = path.join(tempDir, "agy");
    const capturePath = path.join(tempDir, "capture.json");
    const responsePath = path.join(tempDir, "response.json");

    yield* fs.writeFileString(
      responsePath,
      encodeJson({
        stdout: input.stdout,
        stderr: input.stderr ?? "",
        exitCode: input.exitCode ?? 0,
        hangAfterStderr: input.hangAfterStderr ?? false,
      }),
    );

    yield* fs.writeFileString(
      binaryPath,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        `const capturePath = ${encodeJson(capturePath)};`,
        `const responsePath = ${encodeJson(responsePath)};`,
        'let stdin = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (chunk) => { stdin += chunk; });',
        'process.stdin.on("end", () => {',
        "  fs.writeFileSync(capturePath, JSON.stringify({ argv: process.argv.slice(2), stdin }));",
        '  const cfg = JSON.parse(fs.readFileSync(responsePath, "utf8"));',
        "  if (cfg.stderr) process.stderr.write(cfg.stderr);",
        "  if (cfg.hangAfterStderr) {",
        "    setInterval(() => {}, 1000);",
        "    return;",
        "  }",
        "  if (cfg.stdout) process.stdout.write(cfg.stdout);",
        "  process.exit(cfg.exitCode);",
        "});",
        "",
      ].join("\n"),
    );
    yield* fs.chmod(binaryPath, 0o755);

    const textGeneration = yield* makeAntigravityTextGeneration(
      decodeAntigravitySettings({ binaryPath }),
      process.env,
    );

    const readCaptured = fs
      .readFileString(capturePath)
      .pipe(Effect.flatMap(decodeCapture), Effect.orDie);

    return yield* run({ textGeneration, readCaptured });
  }).pipe(Effect.scoped);
}

it.layer(AntigravityTextGenerationTestLayer)("AntigravityTextGeneration", (it) => {
  it.effect(
    "splits gemini-3.8-flash-low into --model + --effort, uses stream-json without skip-permissions, and decodes structured_output",
    () =>
      withFakeAntigravityCli(
        {
          stdout: [
            encodeJson({
              event: "init",
              conversation_id: "conv-1",
              init: { model: "gemini-3.8-flash-low" },
            }),
            encodeJson({
              event: "result",
              result: {
                conversation_id: "conv-1",
                status: "SUCCESS",
                response: "",
                structured_output: { suggestion: "Looks great, go ahead and commit it" },
              },
            }),
          ].join("\n"),
        },
        ({ textGeneration, readCaptured }) =>
          Effect.gen(function* () {
            const platform = yield* HostProcessPlatform;
            const result = yield* textGeneration.generateFollowUpSuggestion({
              cwd: process.cwd(),
              conversation: "Person: Fix the button\nAgent: Fixed it. Ready to commit?",
              voiceSamples: ["Looks good, ship it"],
              modelSelection: createModelSelection(
                ProviderInstanceId.make("antigravity"),
                "gemini-3.8-flash-low",
              ),
            });

            expect(result.suggestion).toBe("Looks great, go ahead and commit it");

            const captured = yield* readCaptured;
            expect(captured.argv.at(-1)).toBe("-p=");
            expect(captured.argv).toContain("--disable-slash-commands");
            expect(captured.argv).toContain("--json-schema");
            expect(captured.argv).not.toContain("--dangerously-skip-permissions");
            expect(captured.argv[captured.argv.indexOf("--model") + 1]).toBe("gemini-3.8-flash");
            expect(captured.argv[captured.argv.indexOf("--effort") + 1]).toBe("low");
            if (platform !== "win32") {
              expect(captured.argv[captured.argv.indexOf("--log-file") + 1]).toBe("/dev/stderr");
            }

            const decodedStdin = yield* decodeStdinMessage(captured.stdin.trim());
            expect(decodedStdin.event).toBe("user");
            expect(decodedStdin.message.content).toContain("Fixed it. Ready to commit?");
          }),
      ),
  );

  it.effect(
    "falls back to result.response or streamed agent_response text when structured_output is absent",
    () =>
      Effect.gen(function* () {
        yield* withFakeAntigravityCli(
          {
            stdout: `${encodeJson({
              event: "result",
              result: {
                conversation_id: "conv-2",
                status: "SUCCESS",
                response: '```json\n{"summary":"All tests pass and the patch is ready."}\n```',
              },
            })}\n`,
          },
          ({ textGeneration }) =>
            Effect.gen(function* () {
              const result = yield* textGeneration.generateMessageSummary({
                cwd: process.cwd(),
                agentName: "Builder",
                message: "Ran the test suite across all modules and verified zero regressions.",
                maxChars: 140,
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("antigravity"),
                  "gemini-3.8-flash",
                  [{ id: "effort", value: "low" }],
                ),
              });
              expect(result.summary).toBe("All tests pass and the patch is ready.");
            }),
        );

        // When result.response is empty "", fall back to accumulated step_update assistantText.
        yield* withFakeAntigravityCli(
          {
            stdout: [
              encodeJson({
                event: "step_update",
                step_update: {
                  conversation_id: "conv-3",
                  step_index: 1,
                  state: "ACTIVE",
                  step_type: "agent_response",
                  text_delta: '{"suggestion":"Ship',
                },
              }),
              encodeJson({
                event: "step_update",
                step_update: {
                  conversation_id: "conv-3",
                  step_index: 1,
                  state: "DONE",
                  step_type: "agent_response",
                  text_delta: ' it"}',
                },
              }),
              encodeJson({
                event: "result",
                result: {
                  conversation_id: "conv-3",
                  status: "SUCCESS",
                  response: "",
                },
              }),
            ].join("\n"),
          },
          ({ textGeneration }) =>
            Effect.gen(function* () {
              const result = yield* textGeneration.generateFollowUpSuggestion({
                cwd: process.cwd(),
                conversation: "Agent: Ready to ship?",
                voiceSamples: ["Ship it"],
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("antigravity"),
                  "gemini-3.8-flash-low",
                ),
              });
              expect(result.suggestion).toBe("Ship it");
            }),
        );
      }),
  );

  it.effect(
    "fails fast on hanging 429 quota retries, surfaces result ERROR, and redacts glog diagnostics",
    () =>
      Effect.gen(function* () {
        const resultError = yield* withFakeAntigravityCli(
          {
            stdout: `${encodeJson({
              event: "result",
              result: {
                conversation_id: "conv-err",
                status: "ERROR",
                response: "",
                error: "model unavailable",
              },
            })}\n`,
            exitCode: 0,
          },
          ({ textGeneration }) =>
            textGeneration
              .generateThreadTitle({
                cwd: process.cwd(),
                message: "Add Gemini auto-fill",
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("antigravity"),
                  "gemini-3.8-flash-low",
                ),
              })
              .pipe(Effect.result),
        );
        expect(Result.isFailure(resultError)).toBe(true);
        if (Result.isFailure(resultError)) {
          expect(resultError.failure.detail).toContain("model unavailable");
        }

        // Hanging child emitting a 429 retry line must abort immediately without waiting for timeout.
        const quotaError = yield* withFakeAntigravityCli(
          {
            stdout: "",
            stderr:
              "I1121 12:00:00.000000 12345 auth.go:1] OAuth: authenticated successfully as work@example.com\n" +
              "Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429): quota exceeded), retrying in 60s\n",
            hangAfterStderr: true,
          },
          ({ textGeneration }) =>
            textGeneration
              .generateFollowUpSuggestion({
                cwd: process.cwd(),
                conversation: "Agent: Done.",
                voiceSamples: [],
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("antigravity"),
                  "gemini-3.8-flash-low",
                ),
              })
              .pipe(Effect.result),
        );
        expect(Result.isFailure(quotaError)).toBe(true);
        if (Result.isFailure(quotaError)) {
          expect(quotaError.failure.detail).toContain("RESOURCE_EXHAUSTED (429)");
          expect(quotaError.failure.detail).not.toContain("work@example.com");
        }

        // Non-zero exit must strip native glog lines (such as OAuth emails) from error detail.
        const redactedError = yield* withFakeAntigravityCli(
          {
            stdout: "",
            stderr:
              "I1121 12:00:00.000000 12345 auth.go:1] OAuth: authenticated successfully as work@example.com\n" +
              "ERROR: logging before google.Init: noise\n" +
              "fatal cli failure\n",
            exitCode: 1,
          },
          ({ textGeneration }) =>
            textGeneration
              .generateFollowUpSuggestion({
                cwd: process.cwd(),
                conversation: "Agent: Done.",
                voiceSamples: [],
                modelSelection: createModelSelection(
                  ProviderInstanceId.make("antigravity"),
                  "gemini-3.8-flash-low",
                ),
              })
              .pipe(Effect.result),
        );
        expect(Result.isFailure(redactedError)).toBe(true);
        if (Result.isFailure(redactedError)) {
          expect(redactedError.failure.detail).toContain("fatal cli failure");
          expect(redactedError.failure.detail).not.toContain("work@example.com");
        }
      }),
  );

  it.effect("resolves default model, explicit effort override, and rejects invalid effort", () =>
    Effect.gen(function* () {
      const fromEmpty = yield* resolveAntigravityTextGenerationModelAndEffort(
        createModelSelection(ProviderInstanceId.make("antigravity"), ""),
        "generateFollowUpSuggestion",
      );
      expect(fromEmpty).toEqual({ model: "gemini-3.8-flash", effort: "low" });

      const overridden = yield* resolveAntigravityTextGenerationModelAndEffort(
        createModelSelection(ProviderInstanceId.make("antigravity"), "gemini-3.8-flash-high", [
          { id: "effort", value: "low" },
        ]),
        "generateFollowUpSuggestion",
      );
      expect(overridden).toEqual({ model: "gemini-3.8-flash", effort: "low" });

      const invalid = yield* resolveAntigravityTextGenerationModelAndEffort(
        createModelSelection(ProviderInstanceId.make("antigravity"), "gemini-3.8-flash", [
          { id: "effort", value: "turbo" },
        ]),
        "generateFollowUpSuggestion",
      ).pipe(Effect.result);
      expect(Result.isFailure(invalid)).toBe(true);
    }),
  );
});
