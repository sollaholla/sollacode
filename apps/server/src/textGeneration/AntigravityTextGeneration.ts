/**
 * AntigravityTextGeneration – Text generation layer using the Antigravity CLI (`agy`).
 *
 * Uses `agy --input-format stream-json --output-format stream-json --disable-slash-commands`
 * with `--json-schema` and stdin NDJSON user messages so arbitrarily long prompts
 * remain safe on both POSIX and Windows while returning schema-validated structured output.
 *
 * @module AntigravityTextGeneration
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  TextGenerationError,
  type AntigravitySettings,
  type ModelSelection,
} from "@t3tools/contracts";
import { sanitizeBranchFragment, sanitizeFeatureBranchName } from "@t3tools/shared/git";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { ANTIGRAVITY_EFFORT_LEVELS, splitAntigravityAcpModel } from "../provider/antigravityAcp.ts";
import {
  AntigravityLineFramer,
  AntigravityTurnAccumulator,
  buildAntigravityStreamArgs,
  encodeAntigravityUserMessage,
  isAntigravityFailureStatus,
  parseAntigravityEventLine,
  type AntigravityResultEvent,
} from "../provider/antigravityProtocol.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../provider/antigravityRuntime.ts";
import * as TextGeneration from "./TextGeneration.ts";
import {
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildFollowUpSuggestionPrompt,
  buildMessageSummaryPrompt,
  buildPlanRefreshPrompt,
  buildPrContentPrompt,
  buildProviderHandoffPrompt,
  buildThreadTitlePrompt,
  buildVmAgentTaskPrompt,
  buildVoiceTranscriptCorrectionPrompt,
} from "./TextGenerationPrompts.ts";
import {
  normalizeCliError,
  sanitizeCommitSubject,
  sanitizeCorrectedVoiceTranscript,
  sanitizeFollowUpSuggestion,
  sanitizeMessageSummary,
  sanitizePlanRefreshSteps,
  sanitizePrTitle,
  sanitizeProviderHandoffPrompt,
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "./TextGenerationUtils.ts";

const ANTIGRAVITY_TIMEOUT_MS = 180_000;
const DEFAULT_ANTIGRAVITY_TEXT_MODEL =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[ANTIGRAVITY_DRIVER_KIND] ?? "gemini-3.8-flash-low";
const QUOTA_EXHAUSTED_PATTERN = /RESOURCE_EXHAUSTED \(code 429\)/;
const QUOTA_EXHAUSTED_DETAIL =
  "Antigravity was rejected by Google with RESOURCE_EXHAUSTED (429). Check the account quota or switch accounts before retrying.";

const encodeJsonString = Schema.encodeEffect(Schema.UnknownFromJsonString);

type AntigravityTextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generatePlanRefresh"
  | "correctVoiceTranscript"
  | "generateVmAgentTaskPrompt"
  | "generateFollowUpSuggestion"
  | "generateMessageSummary"
  | "generateProviderHandoff";

/**
 * Native `agy` glog diagnostics (when redirected via `--log-file /dev/stderr`)
 * can include account details such as OAuth email addresses. Strip them before
 * surfacing stderr in errors.
 */
function isAntigravityDiagnosticLogLine(line: string): boolean {
  return line.startsWith("ERROR: logging before google.Init:") || /^[IWEF]\d{4}\s/.test(line);
}

/**
 * Resolve the `(model, effort)` pair to pass to `agy` CLI flags without
 * producing a conflicting suffixed model + `--effort` combination.
 */
export function resolveAntigravityTextGenerationModelAndEffort(
  modelSelection: ModelSelection,
  operation: AntigravityTextGenerationOp,
): Effect.Effect<
  { readonly model: string; readonly effort: string | undefined },
  TextGenerationError
> {
  const rawModel = modelSelection.model.trim() || DEFAULT_ANTIGRAVITY_TEXT_MODEL;
  const split = splitAntigravityAcpModel(rawModel);
  const selectedEffort = getModelSelectionStringOptionValue(modelSelection, "effort")?.trim();
  const effort = selectedEffort && selectedEffort.length > 0 ? selectedEffort : split.effort;
  if (effort !== undefined && !ANTIGRAVITY_EFFORT_LEVELS.has(effort)) {
    return Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Antigravity effort must be low, medium, high, or xhigh.",
      }),
    );
  }
  return Effect.succeed({
    model: split.family || rawModel,
    effort,
  });
}

export const makeAntigravityTextGeneration = Effect.fn("makeAntigravityTextGeneration")(function* (
  antigravitySettings: AntigravitySettings,
  rawEnvironment?: NodeJS.ProcessEnv,
) {
  const environment = scrubServerProcessEnv(rawEnvironment ?? process.env);
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcessPlatform;
  const binaryPath = antigravitySettings.binaryPath || "agy";

  const readStreamAsString = <E>(
    operation: AntigravityTextGenerationOp,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (acc, chunk) => acc + chunk,
      ),
      Effect.mapError((cause) =>
        normalizeCliError("agy", operation, cause, "Failed to collect process output"),
      ),
    );

  const readStderrCheckingQuota = <E>(
    operation: AntigravityTextGenerationOp,
    stream: Stream.Stream<Uint8Array, E>,
  ): Effect.Effect<string, TextGenerationError> =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      yield* stream.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          QUOTA_EXHAUSTED_PATTERN.test(line)
            ? Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: QUOTA_EXHAUSTED_DETAIL,
                }),
              )
            : Effect.sync(() => {
                if (!isAntigravityDiagnosticLogLine(line)) {
                  lines.push(line);
                }
              }),
        ),
        Effect.mapError((cause) =>
          normalizeCliError("agy", operation, cause, "Failed to collect process output"),
        ),
      );
      return lines.join("\n").trim();
    });

  const runAntigravityJson = Effect.fn("runAntigravityJson")(function* <S extends Schema.Top>({
    operation,
    cwd,
    prompt,
    outputSchemaJson,
    modelSelection,
  }: {
    operation: AntigravityTextGenerationOp;
    cwd: string;
    prompt: string;
    outputSchemaJson: S;
    modelSelection: ModelSelection;
  }): Effect.fn.Return<S["Type"], TextGenerationError, S["DecodingServices"]> {
    const jsonSchemaStr = yield* encodeJsonString(toJsonSchemaObject(outputSchemaJson)).pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "Failed to encode structured output schema.",
            cause,
          }),
      ),
    );
    const { model, effort } = yield* resolveAntigravityTextGenerationModelAndEffort(
      modelSelection,
      operation,
    );

    const runAntigravityCommand = Effect.fn("runAntigravityJson.runAntigravityCommand")(
      function* () {
        const args = buildAntigravityStreamArgs({
          model,
          effort,
          disableSlashCommands: true,
          jsonSchema: jsonSchemaStr,
          ...(platform !== "win32" ? { logFile: "/dev/stderr" } : {}),
        });
        const spawnCommand = yield* resolveSpawnCommand(binaryPath, [...args], {
          env: environment,
        }).pipe(
          Effect.mapError((cause) =>
            normalizeCliError("agy", operation, cause, "Failed to resolve Antigravity CLI command"),
          ),
        );
        const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: environment,
          extendEnv: false,
          cwd,
          shell: spawnCommand.shell,
          forceKillAfter: "2 seconds",
          stdin: {
            stream: Stream.encodeText(Stream.make(`${encodeAntigravityUserMessage(prompt)}\n`)),
          },
        });

        const child = yield* commandSpawner
          .spawn(command)
          .pipe(
            Effect.mapError((cause) =>
              normalizeCliError("agy", operation, cause, "Failed to spawn Antigravity CLI process"),
            ),
          );

        const [stdout, stderrDetail, exitCode] = yield* Effect.all(
          [
            readStreamAsString(operation, child.stdout),
            readStderrCheckingQuota(operation, child.stderr),
            child.exitCode.pipe(
              Effect.mapError((cause) =>
                normalizeCliError(
                  "agy",
                  operation,
                  cause,
                  "Failed to read Antigravity CLI exit code",
                ),
              ),
            ),
          ],
          { concurrency: "unbounded" },
        );

        return { stdout, stderrDetail, exitCode };
      },
    );

    const { stdout, stderrDetail, exitCode } = yield* runAntigravityCommand().pipe(
      Effect.scoped,
      Effect.timeoutOption(ANTIGRAVITY_TIMEOUT_MS),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new TextGenerationError({ operation, detail: "Antigravity CLI request timed out." }),
            ),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );

    const framer = new AntigravityLineFramer();
    const accumulator = new AntigravityTurnAccumulator();
    let resultEvent: AntigravityResultEvent | null = null;
    for (const line of [...framer.push(stdout), ...framer.flush()]) {
      const event = parseAntigravityEventLine(line);
      if (event === null) continue;
      accumulator.observe(event);
      if (event.kind === "result") {
        resultEvent = event;
      }
    }

    if (resultEvent?.error && QUOTA_EXHAUSTED_PATTERN.test(resultEvent.error)) {
      return yield* new TextGenerationError({
        operation,
        detail: QUOTA_EXHAUSTED_DETAIL,
      });
    }

    if (resultEvent !== null && isAntigravityFailureStatus(resultEvent.status ?? "")) {
      const detail = resultEvent.error?.trim() || stderrDetail;
      return yield* new TextGenerationError({
        operation,
        detail:
          detail.length > 0
            ? `Antigravity CLI command failed: ${detail}`
            : `Antigravity CLI command failed with status ${resultEvent.status}.`,
      });
    }

    if (exitCode !== 0) {
      const detail = resultEvent?.error?.trim() || stderrDetail || stdout.trim();
      return yield* new TextGenerationError({
        operation,
        detail:
          detail.length > 0
            ? `Antigravity CLI command failed: ${detail}`
            : `Antigravity CLI command failed with code ${exitCode}.`,
      });
    }

    if (resultEvent?.structuredOutput !== undefined && resultEvent.structuredOutput !== null) {
      const decoded =
        typeof resultEvent.structuredOutput === "string"
          ? Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson))(
              extractJsonObject(resultEvent.structuredOutput),
            )
          : Schema.decodeUnknownEffect(outputSchemaJson)(resultEvent.structuredOutput);
      return yield* decoded.pipe(
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new TextGenerationError({
                operation,
                detail: "Antigravity returned invalid structured output.",
                cause,
              }),
            ),
        }),
      );
    }

    const fallbackText = resultEvent?.response?.trim() || accumulator.assistantText().trim();
    if (fallbackText.length === 0) {
      return yield* new TextGenerationError({
        operation,
        detail: "Antigravity CLI returned empty output.",
      });
    }

    const decodeFallback = Schema.decodeEffect(Schema.fromJsonString(outputSchemaJson));
    return yield* decodeFallback(extractJsonObject(fallbackText)).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(
            new TextGenerationError({
              operation,
              detail: "Antigravity returned invalid structured output.",
              cause,
            }),
          ),
      }),
    );
  });

  const generateCommitMessage: TextGeneration.TextGeneration["Service"]["generateCommitMessage"] =
    Effect.fn("AntigravityTextGeneration.generateCommitMessage")(function* (input) {
      const { prompt, outputSchema } = buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      });

      const generated = yield* runAntigravityJson({
        operation: "generateCommitMessage",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        subject: sanitizeCommitSubject(generated.subject),
        body: generated.body.trim(),
        ...("branch" in generated && typeof generated.branch === "string"
          ? { branch: sanitizeFeatureBranchName(generated.branch) }
          : {}),
      };
    });

  const generatePrContent: TextGeneration.TextGeneration["Service"]["generatePrContent"] =
    Effect.fn("AntigravityTextGeneration.generatePrContent")(function* (input) {
      const { prompt, outputSchema } = buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
      });

      const generated = yield* runAntigravityJson({
        operation: "generatePrContent",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizePrTitle(generated.title),
        body: generated.body.trim(),
      };
    });

  const generateBranchName: TextGeneration.TextGeneration["Service"]["generateBranchName"] =
    Effect.fn("AntigravityTextGeneration.generateBranchName")(function* (input) {
      const { prompt, outputSchema } = buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
      });

      const generated = yield* runAntigravityJson({
        operation: "generateBranchName",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        branch: sanitizeBranchFragment(generated.branch),
      };
    });

  const generateThreadTitle: TextGeneration.TextGeneration["Service"]["generateThreadTitle"] =
    Effect.fn("AntigravityTextGeneration.generateThreadTitle")(function* (input) {
      const { prompt, outputSchema } = buildThreadTitlePrompt({
        message: input.message,
        attachments: input.attachments,
      });

      const generated = yield* runAntigravityJson({
        operation: "generateThreadTitle",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        title: sanitizeThreadTitle(generated.title),
      };
    });

  const generatePlanRefresh: TextGeneration.TextGeneration["Service"]["generatePlanRefresh"] =
    Effect.fn("AntigravityTextGeneration.generatePlanRefresh")(function* (input) {
      const { prompt, outputSchema } = buildPlanRefreshPrompt({
        transcript: input.transcript,
        currentSteps: input.currentSteps,
        proposedPlanMarkdown: input.proposedPlanMarkdown,
      });

      const generated = yield* runAntigravityJson({
        operation: "generatePlanRefresh",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });

      return {
        steps: sanitizePlanRefreshSteps(generated.steps),
      };
    });

  const correctVoiceTranscript: TextGeneration.TextGeneration["Service"]["correctVoiceTranscript"] =
    Effect.fn("AntigravityTextGeneration.correctVoiceTranscript")(function* (input) {
      const { prompt, outputSchema } = buildVoiceTranscriptCorrectionPrompt(input);
      const generated = yield* runAntigravityJson({
        operation: "correctVoiceTranscript",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });
      return {
        transcript: sanitizeCorrectedVoiceTranscript(generated.transcript, input.transcript),
      };
    });

  const generateVmAgentTaskPrompt: TextGeneration.TextGeneration["Service"]["generateVmAgentTaskPrompt"] =
    Effect.fn("AntigravityTextGeneration.generateVmAgentTaskPrompt")(function* (input) {
      const { prompt, outputSchema } = buildVmAgentTaskPrompt(input);
      return yield* runAntigravityJson({
        operation: "generateVmAgentTaskPrompt",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });
    });

  const generateFollowUpSuggestion: TextGeneration.TextGeneration["Service"]["generateFollowUpSuggestion"] =
    Effect.fn("AntigravityTextGeneration.generateFollowUpSuggestion")(function* (input) {
      const { prompt, outputSchema } = buildFollowUpSuggestionPrompt(input);
      const generated = yield* runAntigravityJson({
        operation: "generateFollowUpSuggestion",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });
      return { suggestion: sanitizeFollowUpSuggestion(generated.suggestion) };
    });

  const generateMessageSummary: TextGeneration.TextGeneration["Service"]["generateMessageSummary"] =
    Effect.fn("AntigravityTextGeneration.generateMessageSummary")(function* (input) {
      const { prompt, outputSchema } = buildMessageSummaryPrompt(input);
      const generated = yield* runAntigravityJson({
        operation: "generateMessageSummary",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });
      return { summary: sanitizeMessageSummary(generated.summary) };
    });

  const generateProviderHandoff: TextGeneration.TextGeneration["Service"]["generateProviderHandoff"] =
    Effect.fn("AntigravityTextGeneration.generateProviderHandoff")(function* (input) {
      const { prompt, outputSchema } = buildProviderHandoffPrompt(input);
      const generated = yield* runAntigravityJson({
        operation: "generateProviderHandoff",
        cwd: input.cwd,
        prompt,
        outputSchemaJson: outputSchema,
        modelSelection: input.modelSelection,
      });
      return { handoffPrompt: sanitizeProviderHandoffPrompt(generated.handoffPrompt) };
    });

  return {
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
    generatePlanRefresh,
    correctVoiceTranscript,
    generateVmAgentTaskPrompt,
    generateFollowUpSuggestion,
    generateMessageSummary,
    generateProviderHandoff,
  } satisfies TextGeneration.TextGeneration["Service"];
});
