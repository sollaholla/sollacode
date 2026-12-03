import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type {
  ChatAttachment,
  ModelSelection,
  ProviderInstanceId,
  VmAgentTaskPromptGenerationResult,
} from "@t3tools/contracts";
import { TextGenerationError } from "@t3tools/contracts";

import * as ProviderInstanceRegistry from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import type { TextGenerationPolicy } from "./TextGenerationPolicy.ts";

export const VOICE_TRANSCRIPT_CORRECTION_TIMEOUT_MS = 18_000;
export const FOLLOW_UP_SUGGESTION_TIMEOUT_MS = 90_000;
export const MESSAGE_SUMMARY_TIMEOUT_MS = 60_000;
export const PROVIDER_HANDOFF_GENERATION_TIMEOUT_MS = 45_000;

export interface CommitMessageGenerationInput {
  cwd: string;
  branch: string | null;
  stagedSummary: string;
  stagedPatch: string;
  /** When true, the model also returns a semantic branch name for the change. */
  includeBranch?: boolean;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface CommitMessageGenerationResult {
  subject: string;
  body: string;
  /** Only present when `includeBranch` was set on the input. */
  branch?: string | undefined;
}

export interface PrContentGenerationInput {
  cwd: string;
  baseBranch: string;
  headBranch: string;
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
  changeRequestTemplate?: string | undefined;
  policy?: TextGenerationPolicy | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface PrContentGenerationResult {
  title: string;
  body: string;
}

export interface BranchNameGenerationInput {
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface BranchNameGenerationResult {
  branch: string;
}

export interface ThreadTitleGenerationInput {
  cwd: string;
  message: string;
  attachments?: ReadonlyArray<ChatAttachment> | undefined;
  /** What model and provider to use for generation. */
  modelSelection: ModelSelection;
}

export interface ThreadTitleGenerationResult {
  title: string;
}

export interface VoiceTranscriptCorrectionGenerationInput {
  cwd: string;
  transcript: string;
  conversationContext: string;
  modelSelection: ModelSelection;
}

export interface VoiceTranscriptCorrectionGenerationResult {
  transcript: string;
}

export type PlanRefreshStepStatus = "pending" | "inProgress" | "completed";

export interface PlanRefreshStep {
  step: string;
  status: PlanRefreshStepStatus;
}

export interface PlanRefreshGenerationInput {
  cwd: string;
  /**
   * Recent conversation, oldest first, already trimmed by the caller. A long
   * thread must not be pasted wholesale into the prompt.
   */
  transcript: string;
  /** The list as it stands, so the model corrects rather than reinvents it. */
  currentSteps: ReadonlyArray<PlanRefreshStep>;
  /**
   * The proposed plan the thread is waiting on or carrying out, already
   * bounded. Plan markdown lives outside the transcript, so without it the
   * list could only be rebuilt from chat text.
   */
  proposedPlanMarkdown?: string | undefined;
  modelSelection: ModelSelection;
}

export interface PlanRefreshGenerationResult {
  steps: ReadonlyArray<PlanRefreshStep>;
}

export interface FollowUpSuggestionGenerationInput {
  cwd: string;
  /** The end of the conversation, oldest first, already bounded by the caller. */
  conversation: string;
  /** Messages the person typed themselves, newest first. */
  voiceSamples: ReadonlyArray<string>;
  modelSelection: ModelSelection;
}

export interface FollowUpSuggestionGenerationResult {
  /** Empty when no follow-up is clearly likely. */
  suggestion: string;
}

export interface MessageSummaryGenerationInput {
  cwd: string;
  agentName: string;
  message: string;
  /** The longest the summary should be, in characters. */
  maxChars: number;
  modelSelection: ModelSelection;
}

export interface MessageSummaryGenerationResult {
  /** Empty when the model could not keep it short. */
  summary: string;
}

export interface ProviderHandoffGenerationInput {
  cwd: string;
  threadTitle: string;
  branch: string | null;
  interactionMode: string;
  runtimeMode: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  reason: string;
  threadHistoryToolAvailable: boolean;
  /** Opening user request and earlier asks omitted from the recent transcript. */
  earlierRequests: string;
  /** Bounded recent conversation transcript, oldest first. */
  recentTranscript: string;
  /** Current task checklist steps, when present. */
  currentPlanSteps: ReadonlyArray<PlanRefreshStep>;
  /** Active or implemented proposed plan markdown, when present. */
  proposedPlanMarkdown?: string | undefined;
  /** Recent file changes, checkpoints, tool outcomes, and running background tasks. */
  workEvidence: string;
  /** The incoming user request that triggered the provider switch, when present. */
  incomingRequest: string;
  /** Outgoing provider instance and model that will author the handoff prompt. */
  modelSelection: ModelSelection;
}

export interface ProviderHandoffGenerationResult {
  /** Empty when the model produced unusable or refusal output. */
  handoffPrompt: string;
}

export interface VmAgentTaskPromptGenerationInput {
  cwd: string;
  agentName: string;
  agentPurpose: string;
  request: string;
  currentTime: string;
  modelSelection: ModelSelection;
}

/**
 * TextGeneration - Service tag for commit and change request text generation.
 */
export class TextGeneration extends Context.Service<
  TextGeneration,
  {
    /**
     * Generate a commit message from staged change context.
     */
    readonly generateCommitMessage: (
      input: CommitMessageGenerationInput,
    ) => Effect.Effect<CommitMessageGenerationResult, TextGenerationError>;

    /**
     * Generate change request title/body from branch and diff context.
     */
    readonly generatePrContent: (
      input: PrContentGenerationInput,
    ) => Effect.Effect<PrContentGenerationResult, TextGenerationError>;

    /**
     * Generate a concise branch name from a user message.
     */
    readonly generateBranchName: (
      input: BranchNameGenerationInput,
    ) => Effect.Effect<BranchNameGenerationResult, TextGenerationError>;

    /**
     * Generate a concise thread title from a user's first message.
     */
    readonly generateThreadTitle: (
      input: ThreadTitleGenerationInput,
    ) => Effect.Effect<ThreadTitleGenerationResult, TextGenerationError>;

    /** Correct likely speech-recognition errors without changing the user's intent. */
    readonly correctVoiceTranscript: (
      input: VoiceTranscriptCorrectionGenerationInput,
    ) => Effect.Effect<VoiceTranscriptCorrectionGenerationResult, TextGenerationError>;

    /**
     * Re-derive the plan's task list from the conversation so far.
     */
    readonly generatePlanRefresh: (
      input: PlanRefreshGenerationInput,
    ) => Effect.Effect<PlanRefreshGenerationResult, TextGenerationError>;

    /** Turn a plain-language automation request into a bounded agent task. */
    readonly generateVmAgentTaskPrompt: (
      input: VmAgentTaskPromptGenerationInput,
    ) => Effect.Effect<VmAgentTaskPromptGenerationResult, TextGenerationError>;

    /** Draft the person's likely next message, in their voice, for the composer. */
    readonly generateFollowUpSuggestion: (
      input: FollowUpSuggestionGenerationInput,
    ) => Effect.Effect<FollowUpSuggestionGenerationResult, TextGenerationError>;

    /** Rewrite a long agent update as a short text message, for Spark. */
    readonly generateMessageSummary: (
      input: MessageSummaryGenerationInput,
    ) => Effect.Effect<MessageSummaryGenerationResult, TextGenerationError>;

    /** Author a seamless handoff briefing from the outgoing provider before switching providers. */
    readonly generateProviderHandoff: (
      input: ProviderHandoffGenerationInput,
    ) => Effect.Effect<ProviderHandoffGenerationResult, TextGenerationError>;
  }
>()("t3/textGeneration/TextGeneration") {}

/** @deprecated Use `TextGeneration["Service"]`. */
export type TextGenerationShape = TextGeneration["Service"];

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "correctVoiceTranscript"
  | "generatePlanRefresh"
  | "generateVmAgentTaskPrompt"
  | "generateFollowUpSuggestion"
  | "generateMessageSummary"
  | "generateProviderHandoff";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? instance.adapter.capabilities.textGeneration === false
          ? Effect.fail(
              new TextGenerationError({
                operation,
                detail: `Provider instance '${instanceId}' does not advertise text-generation support.`,
              }),
            )
          : Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

export const makeTextGenerationFromRegistry = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
): TextGeneration["Service"] =>
  TextGeneration.of({
    generateCommitMessage: (input) =>
      resolveInstance(registry, "generateCommitMessage", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateCommitMessage(input)),
      ),
    generatePrContent: (input) =>
      resolveInstance(registry, "generatePrContent", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generatePrContent(input)),
      ),
    generateBranchName: (input) =>
      resolveInstance(registry, "generateBranchName", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateBranchName(input)),
      ),
    generateThreadTitle: (input) =>
      resolveInstance(registry, "generateThreadTitle", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateThreadTitle(input)),
      ),
    correctVoiceTranscript: (input) =>
      resolveInstance(registry, "correctVoiceTranscript", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.correctVoiceTranscript(input)),
        Effect.timeoutOption(Duration.millis(VOICE_TRANSCRIPT_CORRECTION_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "correctVoiceTranscript",
                  detail: "Voice transcript correction timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
    generatePlanRefresh: (input) =>
      resolveInstance(registry, "generatePlanRefresh", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generatePlanRefresh(input)),
      ),
    generateVmAgentTaskPrompt: (input) =>
      resolveInstance(registry, "generateVmAgentTaskPrompt", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateVmAgentTaskPrompt(input)),
      ),
    generateFollowUpSuggestion: (input) =>
      resolveInstance(registry, "generateFollowUpSuggestion", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateFollowUpSuggestion(input)),
        Effect.timeoutOption(Duration.millis(FOLLOW_UP_SUGGESTION_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateFollowUpSuggestion",
                  detail: "Follow-up suggestion timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
    generateMessageSummary: (input) =>
      resolveInstance(registry, "generateMessageSummary", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateMessageSummary(input)),
        Effect.timeoutOption(Duration.millis(MESSAGE_SUMMARY_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateMessageSummary",
                  detail: "Message summary timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
    generateProviderHandoff: (input) =>
      resolveInstance(registry, "generateProviderHandoff", input.modelSelection.instanceId).pipe(
        Effect.flatMap((textGeneration) => textGeneration.generateProviderHandoff(input)),
        Effect.timeoutOption(Duration.millis(PROVIDER_HANDOFF_GENERATION_TIMEOUT_MS)),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: "generateProviderHandoff",
                  detail: "Provider handoff generation timed out.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      ),
  });

export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  return makeTextGenerationFromRegistry(registry);
});

export const layer = Layer.effect(TextGeneration, make);
