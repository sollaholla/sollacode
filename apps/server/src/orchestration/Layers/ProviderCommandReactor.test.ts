import * as BackgroundTaskProcesses from "../../backgroundTasks/BackgroundTaskProcesses.ts";
import type { ProcessTableRow } from "../../process/processTable.ts";
import { VibeStoreLive } from "../../persistence/Layers/VibeStore.ts";
import { VIBE_PAUSE_COMMAND_PREFIX, VibeStore } from "../../persistence/Services/VibeStore.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ModelSelection,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSendTurnInput,
  RuntimeTaskId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { AGENT_CONTINUE_PROMPT } from "@t3tools/shared/agentMode";
import {
  AUTOMATIC_ANSWER_MESSAGE_HEADER,
  agentModeAnswerCommandId,
} from "@t3tools/shared/agentModeAnswer";
import { formatVibeChatInactiveDetail, parseVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import {
  ASK_FEWER_QUESTIONS_NOTE,
  CHANGED_ANSWER_PREFIX,
} from "@t3tools/shared/userMessagePresentation";
import { PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import {
  buildSollaToolUpdatePrompt,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import {
  ApprovalRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  VibeItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Queue from "effect/Queue";
import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { deriveServerPaths, ServerConfig } from "../../config.ts";
import { type ServerOutOfMemoryExit, TextGenerationError } from "@t3tools/contracts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  type ProviderAdapterError,
  type ProviderServiceError,
  ProviderUnsupportedError,
  ProviderValidationError,
  VIBE_DEPLOY_ADMISSION_OPERATION,
} from "../../provider/Errors.ts";
import { CLAUDE_CODE_NOT_INSTALLED_MESSAGE } from "../../provider/providerFailureMessage.ts";
import { PersistenceDecodeError } from "../../persistence/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ThreadWorkObligationRepositoryLive } from "../../persistence/Layers/ThreadWorkObligations.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ThreadPendingWorkSignal } from "../../persistence/Services/ThreadPendingWorkSignal.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
  QUEUED_MESSAGE_REMOVED_REASON,
  STOPPED_BEFORE_SEND_REASON,
  ThreadWorkObligationRepository,
  WAITING_FOR_PROVIDER_CAPACITY_REASON,
} from "../../persistence/Services/ThreadWorkObligations.ts";
import {
  ProviderSessionDirectory,
  type ProviderRuntimeBinding,
} from "../../provider/Services/ProviderSessionDirectory.ts";
import { RuntimeLeaseRegistryLive } from "../../provider/Layers/RuntimeLeaseRegistry.ts";
import { sharedCursor } from "../../provider/Layers/sharedConversationProtocol.ts";
import { ThreadSubscriptionRegistryLive } from "./ThreadSubscriptionRegistry.ts";
import {
  ProviderService,
  type ProviderServiceSendTurnOptions,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { makeProviderRegistryLayer } from "../../provider/testUtils/providerRegistryMock.ts";
import { TextGeneration, type TextGenerationShape } from "../../textGeneration/TextGeneration.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import {
  OrchestrationProjectionSnapshotQueryLive,
  THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
} from "./ProjectionSnapshotQuery.ts";
import {
  classifyAuthenticationResumeDispatch,
  providerErrorLabel,
  providerErrorLabelFromInstanceHint,
  classifyTurnStartRecovery,
  countContinuationsSinceUserIntent,
  isDirectUserSteerCandidate,
  providerTurnProducedOutput,
  interruptedBySilenceWatchdog,
  providerTurnFinishedWork,
  needsMuseTranscriptReplay,
  PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
  providerSilenceRestartSummary,
  FRESH_SESSION_OVERFLOW_REASON,
  CLOSING_INTERRUPTED_TURN_REASON,
  PENDING_FORK_DELIVERY_REASON,
} from "./ProviderCommandReactor.logic.ts";
import { makeProviderCommandReactorLive } from "./ProviderCommandReactor.ts";
import { providerHandoffTurnRequest } from "../ProviderHandoff.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadWorkScheduler, type ThreadWorkHandler } from "../Services/ThreadWorkScheduler.ts";
import { makeThreadWorkSchedulerLive } from "./ThreadWorkScheduler.ts";
import {
  activeTurnWorkSourceId,
  agentContinuationShouldAwaitBackgroundTask,
  BLOCKER_RESOLUTION_MESSAGE_ID_PREFIX,
  agentAutoResumeIds,
  startupAutoResumeIds,
  threadWorkObligationId,
} from "../agentModeContinuation.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import { ServerSettingsService } from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ActionApprovalBroker from "../../mcp/toolkits/actionApproval/ActionApprovalBroker.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asApprovalRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

const deriveServerPathsSync = (baseDir: string, devUrl: URL | undefined) =>
  Effect.runSync(deriveServerPaths(baseDir, devUrl).pipe(Effect.provide(NodeServices.layer)));

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await Effect.runPromise(Effect.yieldNow);
    return poll();
  };

  return poll();
}

describe("ProviderCommandReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderCommandReactor
    | ProjectionSnapshotQuery
    | ProjectionTurnRepository
    | ThreadWorkScheduler
    | ThreadWorkObligationRepository
    | ThreadPendingWorkSignal
    | ActionApprovalBroker.ActionApprovalBroker
    | VibeStore
    | SqlClient.SqlClient
    | ServerSettingsService,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const createdStateDirs = new Set<string>();
  const createdBaseDirs = new Set<string>();

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const stateDir of createdStateDirs) {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    }
    createdStateDirs.clear();
    for (const baseDir of createdBaseDirs) {
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
    createdBaseDirs.clear();
  });

  // An upstream request that times out ends the provider turn "successfully"
  // with an empty body — no message, no activity, nothing. Accepting that as a
  // finished resume retires the obligation, and the one-resume-per-source-turn
  // key then blocks every further attempt, so the thread sits dead wearing a
  // resume badge it never earned. Observed in production 2026-08-05 on the "3D
  // Modeling Trial" thread: the resume fired, ran 5m8s, emitted zero messages
  // and zero activities, and the thread stayed dead until morning. The healthy
  // resume on the sibling thread emitted 7 messages and 34 activities, so
  // "produced nothing at all" is an unambiguous discriminator.
  // Observed twice in production 2026-08-05: an auto-resume was enqueued,
  // dispatched, and then cancelled ~1.5s later as "turn-start was superseded"
  // with nothing whatsoever after it — `hasLaterRealUserTurn` was 0. The
  // handler reads the thread and the turn-start context separately, the
  // dispatch landed between the two reads, and the missing message was scored
  // as supersession. Since the projector declines to enqueue when a row for
  // that key exists, killing the row left nothing to drive the resume.
  describe("classifyTurnStartRecovery", () => {
    const userMessage = { role: "user", inputOrigin: null };
    const messageId = "message-1";

    it("waits rather than giving up when the source message has not projected yet", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: undefined,
          messageId,
          hasLaterRealUserTurn: false,
        }),
      ).toBe("awaiting-projection");
    });

    // Even with a later user turn, absence still means "not projected yet":
    // we cannot judge a message we cannot see, and the retry re-reads.
    it("does not score an unseen message as superseded", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: undefined,
          messageId,
          hasLaterRealUserTurn: true,
        }),
      ).toBe("awaiting-projection");
    });

    it("proceeds for a real user send with nothing behind it", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: userMessage,
          messageId,
          hasLaterRealUserTurn: false,
        }),
      ).toBe("proceed");
    });

    it("keeps an older real user send when a later one is queued", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: userMessage,
          messageId,
          hasLaterRealUserTurn: true,
        }),
      ).toBe("proceed");
    });

    it("drops a synthetic startup resume when newer user intent exists", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: userMessage,
          messageId: "startup-auto-resume-message:thread-1:turn-1",
          hasLaterRealUserTurn: true,
        }),
      ).toBe("superseded");
      expect(
        classifyTurnStartRecovery({
          sourceMessage: userMessage,
          messageId: "startup-auto-resume-message:thread-1:turn-1",
          hasLaterRealUserTurn: false,
        }),
      ).toBe("proceed");
    });

    it("gives up when the message is not a real user send", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: { role: "assistant", inputOrigin: null },
          messageId,
          hasLaterRealUserTurn: false,
        }),
      ).toBe("superseded");
      expect(
        classifyTurnStartRecovery({
          sourceMessage: { role: "user", inputOrigin: "agent-loop" },
          messageId: "agent-auto-resume-message:thread-1:turn-1",
          hasLaterRealUserTurn: false,
        }),
      ).toBe("superseded");
    });

    // The regression that shipped as "Queued for Codex" forever: scheduled
    // VM-agent task prompts carry inputOrigin "agent-loop" too, but their
    // turn-start obligation is the only thing that ever launches them.
    // Judging by origin instead of the auto-resume message id cancelled the
    // obligation ~50ms after the scheduler requested the turn.
    it("proceeds for a scheduled task prompt despite its agent-loop origin", () => {
      expect(
        classifyTurnStartRecovery({
          sourceMessage: { role: "user", inputOrigin: "agent-loop" },
          messageId: "vm-task:run-1",
          hasLaterRealUserTurn: false,
        }),
      ).toBe("proceed");
    });
  });

  describe("classifyAuthenticationResumeDispatch", () => {
    const deliveryTurnId = asTurnId("turn-auth-delivery");

    it("keeps supervising an admitted recovery after a later blocker appears", () => {
      expect(
        classifyAuthenticationResumeDispatch({
          sessionStatus: "running",
          activeTurnId: deliveryTurnId,
          deliveryTurnId,
          preDispatchSuperseded: true,
        }),
      ).toBe("supervise");
    });

    it("fails closed before dispatch and for an unrelated or unidentified live turn", () => {
      expect(classifyAuthenticationResumeDispatch({ preDispatchSuperseded: true })).toBe("cancel");
      expect(
        classifyAuthenticationResumeDispatch({
          sessionStatus: "running",
          activeTurnId: asTurnId("turn-newer"),
          deliveryTurnId,
          preDispatchSuperseded: false,
        }),
      ).toBe("cancel");
      expect(
        classifyAuthenticationResumeDispatch({
          sessionStatus: "running",
          deliveryTurnId,
          preDispatchSuperseded: false,
        }),
      ).toBe("retry");
      expect(classifyAuthenticationResumeDispatch({ preDispatchSuperseded: false })).toBe(
        "dispatch",
      );
    });
  });

  describe("isDirectUserSteerCandidate", () => {
    const threadId = ThreadId.make("thread-1");

    it("accepts typed and transcribed user input", () => {
      expect(
        isDirectUserSteerCandidate({
          threadId,
          message: {
            id: asMessageId("typed-message"),
            role: "user",
          },
        }),
      ).toBe(true);
      expect(
        isDirectUserSteerCandidate({
          threadId,
          message: {
            id: asMessageId("transcribed-message"),
            role: "user",
            inputOrigin: "transcription",
          },
        }),
      ).toBe(true);
    });

    it("keeps agent-loop and startup-auto-resume prompts off the priority lane", () => {
      expect(
        isDirectUserSteerCandidate({
          threadId,
          message: {
            id: asMessageId("agent-auto-resume-message:thread-1:turn-1"),
            role: "user",
            inputOrigin: "agent-loop",
          },
        }),
      ).toBe(false);
      expect(
        isDirectUserSteerCandidate({
          threadId,
          message: {
            id: asMessageId("startup-auto-resume-message:thread-1:turn-1"),
            role: "user",
          },
        }),
      ).toBe(false);
    });
  });

  describe("countContinuationsSinceUserIntent", () => {
    const typed = (id: string) => ({ id, role: "user", inputOrigin: null });
    const resume = (id: string) => ({
      id: `agent-auto-resume-message:${id}`,
      role: "user",
      inputOrigin: "agent-loop",
    });
    const scheduled = (id: string) => ({
      id: `vm-task:${id}`,
      role: "user",
      inputOrigin: "agent-loop",
    });
    const browserCleanup = (id: string) => ({
      id: `browser-tab-cleanup-message:${id}`,
      role: "user",
      inputOrigin: "agent-loop",
    });
    const assistant = (id: string) => ({ id, role: "assistant", inputOrigin: null });

    it("counts resumes since the last typed message", () => {
      expect(
        countContinuationsSinceUserIntent([
          typed("m1"),
          assistant("a1"),
          resume("r1"),
          resume("r2"),
        ]),
      ).toBe(2);
    });

    it("does not spend the budget on texting nudges", () => {
      const nudge = (id: string) => ({ id, role: "user", inputOrigin: "agent-loop" });
      expect(
        countContinuationsSinceUserIntent([
          typed("m1"),
          resume("r1"),
          nudge("texting-enabled:a1:1"),
          nudge("texting-disabled:a1:2"),
        ]),
      ).toBe(1);
    });

    it("resets on a typed message", () => {
      expect(countContinuationsSinceUserIntent([resume("r1"), typed("m1"), resume("r2")])).toBe(1);
    });

    // A purely scheduled agent thread never sees a typed message. Each run's
    // prompt is the user's schedule firing — fresh intent — so it must reset
    // the budget rather than accumulate toward it, or the cap eventually
    // shuts continuation off for good on exactly the threads that depend on it.
    it("treats a scheduled task prompt as user intent, not a continuation", () => {
      expect(
        countContinuationsSinceUserIntent([
          scheduled("run-1"),
          assistant("a1"),
          resume("r1"),
          scheduled("run-2"),
          assistant("a2"),
          resume("r2"),
          resume("r3"),
        ]),
      ).toBe(2);
    });

    it("does not charge browser housekeeping against the continuation budget", () => {
      expect(
        countContinuationsSinceUserIntent([
          typed("m1"),
          resume("r1"),
          browserCleanup("thread-1:turn-1"),
          assistant("cleanup-reply"),
          resume("r2"),
        ]),
      ).toBe(2);
    });
  });

  describe("providerTurnProducedOutput", () => {
    const threadWith = (input: {
      readonly messages?: ReadonlyArray<{
        readonly turnId: string;
        readonly role?: "user" | "assistant";
        readonly text?: string;
        readonly streaming?: boolean;
        readonly attachments?: ReadonlyArray<unknown>;
      }>;
      readonly activities?: ReadonlyArray<{
        readonly turnId: string | null;
        readonly kind?: string;
      }>;
    }) =>
      ({
        messages: (input.messages ?? []).map((message) => ({
          role: message.role ?? "assistant",
          text: message.text ?? "substantive reply",
          streaming: message.streaming ?? false,
          attachments: message.attachments ?? [],
          turnId: asTurnId(message.turnId),
        })),
        activities: (input.activities ?? []).map((activity) => ({
          kind: activity.kind ?? "tool.completed",
          turnId: activity.turnId === null ? null : asTurnId(activity.turnId),
        })),
      }) as unknown as Parameters<typeof providerTurnProducedOutput>[0];

    it("is false for a turn that emitted neither a message nor an activity", () => {
      expect(
        providerTurnProducedOutput(
          threadWith({
            messages: [{ turnId: "other-turn" }],
            activities: [{ turnId: "other-turn" }, { turnId: null }],
          }),
          asTurnId("empty-resume-turn"),
        ),
      ).toBe(false);
    });

    it("is true when the turn spoke", () => {
      expect(
        providerTurnProducedOutput(
          threadWith({ messages: [{ turnId: "resume-turn" }] }),
          asTurnId("resume-turn"),
        ),
      ).toBe(true);
    });

    it("only retries a watchdog interruption for the current unfinished turn", () => {
      const turnId = asTurnId("quiet-turn");
      const requestedAt = "2026-01-01T00:00:03.000Z";
      const thread = {
        ...threadWith({ activities: [{ turnId, kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND }] }),
        session: { status: "interrupted" },
        latestTurn: { turnId, state: "interrupted", requestedAt },
        archivedAt: null,
      } as Parameters<typeof interruptedBySilenceWatchdog>[0];
      const retry = (patch: Partial<typeof thread>, stoppedAt?: string) =>
        interruptedBySilenceWatchdog({ ...thread, ...patch }, turnId, stoppedAt);
      expect(retry({})).toBe(true);
      expect(retry({}, "2026-01-01T00:00:01.000Z")).toBe(true);
      expect(retry({}, requestedAt)).toBe(false);
      expect(retry({}, "2026-01-01T00:16:00.000Z")).toBe(false);
      expect(retry({ activities: [] })).toBe(false);
      expect(
        retry({
          activities: threadWith({
            activities: [{ turnId: "old", kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND }],
          }).activities,
        }),
      ).toBe(false);
      expect(retry({ latestTurn: { ...thread.latestTurn!, turnId: asTurnId("newer") } })).toBe(
        false,
      );
      expect(retry({ archivedAt: requestedAt })).toBe(false);
      expect(
        retry({
          messages: threadWith({ messages: [{ turnId, text: "Done\nAGENT_STOP" }] }).messages,
        }),
      ).toBe(false);
    });

    it("resumes a silent restart even when progress was projected as a completed reply", () => {
      const turnId = asTurnId("resume-turn");
      const interrupted = {
        ...threadWith({
          messages: [{ turnId, text: "Checking the changes" }],
          activities: [{ turnId, kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND }],
        }),
        latestTurn: { turnId, state: "completed" },
        session: { status: "interrupted" },
      } as Parameters<typeof providerTurnProducedOutput>[0];
      expect(providerTurnFinishedWork(interrupted, turnId)).toBe(false);
      expect(providerTurnFinishedWork({ ...interrupted, activities: [] }, turnId)).toBe(true);
      expect(providerTurnFinishedWork({ ...interrupted, session: null }, turnId)).toBe(true);
      expect(providerTurnFinishedWork({ ...interrupted, latestTurn: null }, turnId)).toBe(true);
      expect(
        providerTurnFinishedWork(
          {
            ...interrupted,
            ...threadWith({
              activities: [{ turnId: "older", kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND }],
              messages: [{ turnId }],
            }),
          },
          turnId,
        ),
      ).toBe(true);
      expect(
        providerTurnFinishedWork(
          {
            ...interrupted,
            messages: threadWith({ messages: [{ turnId, text: "Done\nAGENT_STOP" }] }).messages,
          },
          turnId,
        ),
      ).toBe(true);
    });

    // A resume that only ran tools and never wrote prose still resumed, so
    // activities alone must count — otherwise the retry would re-run real work.
    it("is true when the turn only ran tools", () => {
      expect(
        providerTurnProducedOutput(
          threadWith({ activities: [{ turnId: "resume-turn" }] }),
          asTurnId("resume-turn"),
        ),
      ).toBe(true);
    });

    it("is false for input, delivery receipts, telemetry, blank rows, and streaming placeholders", () => {
      expect(
        providerTurnProducedOutput(
          threadWith({
            messages: [
              { turnId: "resume-turn", role: "user", text: "resume" },
              { turnId: "resume-turn", role: "assistant", text: "   " },
              {
                turnId: "resume-turn",
                role: "assistant",
                text: "partial",
                streaming: true,
              },
            ],
            activities: [
              { turnId: "resume-turn", kind: "message.delivered" },
              { turnId: "resume-turn", kind: "provider.usage.updated" },
              { turnId: "resume-turn", kind: "context-window.updated" },
            ],
          }),
          asTurnId("resume-turn"),
        ),
      ).toBe(false);
    });

    it("is true for a settled assistant attachment without prose", () => {
      expect(
        providerTurnProducedOutput(
          threadWith({
            messages: [
              {
                turnId: "resume-turn",
                role: "assistant",
                text: "",
                attachments: [{}],
              },
            ],
          }),
          asTurnId("resume-turn"),
        ),
      ).toBe(true);
    });
  });

  describe("provider error attribution", () => {
    it("uses the current provider instance slug when current instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "codex_personal",
          modelSelectionInstanceId: "codex",
          sessionProvider: "codex",
        }),
      ).toBe("codex_personal");
    });

    it("uses the desired provider instance slug when desired instance lookup fails", () => {
      expect(
        providerErrorLabelFromInstanceHint({
          instanceId: "claude_openrouter",
        }),
      ).toBe("claude_openrouter");
    });

    it("uses the unknown driver kind when the resolved driver is not registered locally", () => {
      expect(providerErrorLabel("third_party_driver")).toBe("third_party_driver");
    });
  });

  async function createHarness(input?: {
    readonly serverSettings?: Partial<import("@t3tools/contracts").ServerSettings>;
    readonly baseDir?: string;
    /** How the server before this one ended, when it ran out of memory. */
    readonly outOfMemoryExit?: ServerOutOfMemoryExit;
    readonly threadModelSelection?: ModelSelection;
    /** Extra registry entries beside the thread's own provider. */
    readonly extraProviders?: ReadonlyArray<ServerProvider>;
    /** Override fields on the thread's initial outgoing provider snapshot (e.g. accountUsage, auth). */
    readonly outgoingProviderOverrides?: Partial<ServerProvider>;
    readonly generateProviderHandoffEffect?: TextGenerationShape["generateProviderHandoff"];
    readonly sessionModelSwitch?: "unsupported" | "in-session";
    readonly liveSteering?: "native" | "unsupported";
    readonly startReactor?: boolean;
    /** What the previous server knew of its tasks' processes, and what runs now. */
    readonly taskProcesses?: {
      readonly recorded: ReadonlyArray<{
        readonly threadId: string;
        readonly taskId: string;
        readonly processes: string;
      }>;
      readonly running: ReadonlyArray<ProcessTableRow>;
    };
    readonly transcriptReplayBinding?: ProviderRuntimeBinding;
    /** Claude instances read one session store, as separate logins do. */
    readonly sharedClaudeSessions?: boolean;
    /** Instances no longer configured, such as a removed Claude login. */
    readonly removedInstanceIds?: ReadonlyArray<string>;
    readonly serializeSessionLifecycle?: boolean;
    readonly providerSilenceRestartMs?: number;
    readonly providerMidTurnSilenceRestartMs?: number;
    readonly staleSteerReconcileGraceMs?: number;
    readonly wrapProjectionSnapshotQuery?: (
      query: ProjectionSnapshotQueryShape,
    ) => ProjectionSnapshotQueryShape;
    readonly stopTaskEffect?: (input: {
      readonly threadId: ThreadId;
      readonly taskId: RuntimeTaskId;
    }) => Effect.Effect<void>;
    readonly interruptTurnEffect?: (input: {
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, ProviderAdapterRequestError>;
    readonly promoteQueuedTurnEffect?: (input: {
      readonly threadId: ThreadId;
      readonly messageIds?: ReadonlyArray<MessageId>;
    }) => Effect.Effect<ReadonlyArray<MessageId>, ProviderAdapterRequestError>;
    readonly stopSessionEffect?: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
    readonly discardSessionHistoryEffect?: (input: {
      readonly threadId: ThreadId;
      readonly sourceMessageId: MessageId | null;
      readonly reason?: string;
    }) => Effect.Effect<"compacted" | "discarded" | false>;
    readonly initialThreadId?: ThreadId;
    readonly startSessionEffect?: (
      session: ProviderSession,
      runtimeSessions: Array<ProviderSession>,
    ) => Effect.Effect<
      ProviderSession,
      ProviderAdapterRequestError | ProviderAdapterProcessError | ProviderValidationError
    >;
    readonly getCapabilitiesEffect?: (instanceId: ProviderInstanceId) => Effect.Effect<{
      readonly sessionModelSwitch: "unsupported" | "in-session";
      readonly liveSteering?: "native" | "unsupported";
      readonly messageDeliveryReceipts?: boolean;
      readonly taskStop?: boolean;
    }>;
    readonly nativeRouteCapabilitiesEffect?: (instanceId: ProviderInstanceId) => Effect.Effect<{
      readonly sessionModelSwitch: "unsupported" | "in-session";
      readonly liveSteering?: "native" | "unsupported";
      readonly messageDeliveryReceipts?: boolean;
    }>;
    readonly sendTurnEffect?: (
      input: unknown,
      runtimeSessions: Array<ProviderSession>,
      options?: ProviderServiceSendTurnOptions,
    ) => Effect.Effect<
      { readonly threadId: ThreadId; readonly turnId: TurnId },
      ProviderAdapterError
    >;
  }) {
    const now = "2026-01-01T00:00:00.000Z";
    const baseDir =
      input?.baseDir ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-reactor-"));
    createdBaseDirs.add(baseDir);
    const { stateDir } = deriveServerPathsSync(baseDir, undefined);
    createdStateDirs.add(stateDir);
    const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
    let nextSessionIndex = 1;
    const runtimeSessions: Array<ProviderSession> = [];
    const modelSelection = input?.threadModelSelection ?? {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const startSessionEffect = input?.startSessionEffect;
    const serializeSessionLifecycle = input?.serializeSessionLifecycle === true;
    const sessionLifecycleSemaphore = Effect.runSync(Semaphore.make(1));
    const startSession = vi.fn(
      (_: unknown, input: unknown, options?: { readonly reuseMatchingSession?: boolean }) => {
        const sessionIndex = nextSessionIndex++;
        const resumeCursor =
          typeof input === "object" && input !== null && "resumeCursor" in input
            ? input.resumeCursor
            : undefined;
        const threadId =
          typeof input === "object" &&
          input !== null &&
          "threadId" in input &&
          typeof input.threadId === "string"
            ? ThreadId.make(input.threadId)
            : ThreadId.make(`thread-${sessionIndex}`);
        const inputModelSelection =
          typeof input === "object" && input !== null && "modelSelection" in input
            ? (input.modelSelection as ModelSelection | undefined)
            : undefined;
        const providerInstanceId =
          typeof input === "object" && input !== null && "providerInstanceId" in input
            ? (input.providerInstanceId as ProviderInstanceId | undefined)
            : inputModelSelection?.instanceId;
        const provider =
          typeof input === "object" &&
          input !== null &&
          "provider" in input &&
          typeof input.provider === "string"
            ? (input.provider as ProviderSession["provider"])
            : ProviderDriverKind.make(inputModelSelection?.instanceId ?? modelSelection.instanceId);
        const session: ProviderSession = {
          provider,
          ...(providerInstanceId ? { providerInstanceId } : {}),
          status: "ready" as const,
          runtimeMode:
            typeof input === "object" &&
            input !== null &&
            "runtimeMode" in input &&
            (input.runtimeMode === "approval-required" || input.runtimeMode === "full-access")
              ? input.runtimeMode
              : "full-access",
          ...(typeof input === "object" &&
          input !== null &&
          "cwd" in input &&
          typeof input.cwd === "string"
            ? { cwd: input.cwd }
            : {}),
          ...((inputModelSelection?.model ?? modelSelection.model)
            ? { model: inputModelSelection?.model ?? modelSelection.model }
            : {}),
          threadId,
          resumeCursor: resumeCursor ?? { opaque: `resume-${sessionIndex}` },
          createdAt: now,
          updatedAt: now,
        };
        const start = Effect.suspend(() => {
          const matching =
            options?.reuseMatchingSession === true
              ? runtimeSessions.find(
                  (candidate) =>
                    candidate.threadId === session.threadId &&
                    candidate.providerInstanceId === session.providerInstanceId &&
                    candidate.provider === session.provider &&
                    candidate.runtimeMode === session.runtimeMode &&
                    candidate.cwd === session.cwd &&
                    candidate.model === session.model &&
                    candidate.status !== "closed" &&
                    candidate.status !== "error",
                )
              : undefined;
          if (matching !== undefined) return Effect.succeed(matching);
          return (startSessionEffect?.(session, runtimeSessions) ?? Effect.succeed(session)).pipe(
            Effect.tap((startedSession) =>
              Effect.sync(() => {
                runtimeSessions.push(startedSession);
              }),
            ),
          );
        });
        return serializeSessionLifecycle ? sessionLifecycleSemaphore.withPermit(start) : start;
      },
    );
    const sendTurn = vi.fn((rawInput: unknown, options?: ProviderServiceSendTurnOptions) => {
      const threadId =
        typeof rawInput === "object" &&
        rawInput !== null &&
        "threadId" in rawInput &&
        typeof rawInput.threadId === "string"
          ? ThreadId.make(rawInput.threadId)
          : ThreadId.make("thread-1");
      const admittedInstanceId =
        runtimeSessions.find((session) => session.threadId === threadId)?.providerInstanceId ??
        modelSelection.instanceId;
      const capabilities =
        input?.nativeRouteCapabilitiesEffect?.(admittedInstanceId) ??
        input?.getCapabilitiesEffect?.(admittedInstanceId) ??
        Effect.succeed({
          sessionModelSwitch: input?.sessionModelSwitch ?? ("in-session" as const),
        });
      return capabilities.pipe(
        Effect.tap((admittedCapabilities) =>
          Effect.sync(() =>
            options?.onNativeDispatchRoute?.({
              providerInstanceId: admittedInstanceId,
              sessionGeneration: null,
              messageDeliveryReceipts: admittedCapabilities.messageDeliveryReceipts === true,
            }),
          ),
        ),
        Effect.andThen(
          input?.sendTurnEffect?.(rawInput, runtimeSessions, options) ??
            Effect.succeed({
              threadId,
              turnId: asTurnId("turn-1"),
            }),
        ),
      );
    });
    const interruptTurn = vi.fn((rawInput: unknown) => {
      const interruptInput = rawInput as { readonly threadId: ThreadId };
      return input?.interruptTurnEffect?.(interruptInput) ?? Effect.void;
    });
    const promoteQueuedTurn = vi.fn((rawInput: unknown) => {
      const promoteInput = rawInput as {
        readonly threadId: ThreadId;
        readonly messageIds?: ReadonlyArray<MessageId>;
      };
      return (
        input?.promoteQueuedTurnEffect?.(promoteInput) ??
        Effect.succeed([asMessageId("queued-grok-message-1"), asMessageId("queued-grok-message-2")])
      );
    });
    const stopTask = vi.fn((rawInput: unknown) => {
      const stopInput = rawInput as {
        readonly threadId: ThreadId;
        readonly taskId: RuntimeTaskId;
      };
      return input?.stopTaskEffect?.(stopInput) ?? Effect.void;
    });
    const respondToRequest = vi.fn<ProviderServiceShape["respondToRequest"]>(() => Effect.void);
    const respondToUserInput = vi.fn<ProviderServiceShape["respondToUserInput"]>(() => Effect.void);
    const stopSession = vi.fn((rawInput: unknown) => {
      const threadId =
        typeof rawInput === "object" && rawInput !== null && "threadId" in rawInput
          ? (rawInput as { threadId?: ThreadId }).threadId
          : undefined;
      if (!threadId) return Effect.void;
      return (input?.stopSessionEffect?.({ threadId }) ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const index = runtimeSessions.findIndex((session) => session.threadId === threadId);
            if (index >= 0) {
              runtimeSessions.splice(index, 1);
            }
          }),
        ),
      );
    });
    const forkSessionBinding = vi.fn<NonNullable<ProviderServiceShape["forkSessionBinding"]>>(
      (forkInput) =>
        Effect.succeed({
          threadId: forkInput.targetThreadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "closed",
          runtimeMode: forkInput.runtimeMode,
          resumeCursor: { opaque: `fork-${String(forkInput.targetThreadId)}` },
          createdAt: now,
          updatedAt: now,
        }),
    );
    const renameBranch = vi.fn((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "newBranch" in input &&
          typeof input.newBranch === "string"
            ? input.newBranch
            : "renamed-branch",
      }),
    );
    const refreshStatus = vi.fn((_: string) =>
      Effect.succeed({
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "renamed-branch",
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      }),
    );
    const generateBranchName = vi.fn<TextGenerationShape["generateBranchName"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateBranchName",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateThreadTitle = vi.fn<TextGenerationShape["generateThreadTitle"]>((_) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: "disabled in test harness",
        }),
      ),
    );
    const generateProviderHandoff = vi.fn<TextGenerationShape["generateProviderHandoff"]>(
      (handoffInput) =>
        input?.generateProviderHandoffEffect?.(handoffInput) ??
        Effect.fail(
          new TextGenerationError({
            operation: "generateProviderHandoff",
            detail: "disabled in test harness",
          }),
        ),
    );
    const providerSnapshots: ReadonlyArray<ServerProvider> = [
      {
        instanceId: modelSelection.instanceId,
        driver: ProviderDriverKind.make(
          String(modelSelection.instanceId).startsWith("claude") ? "claudeAgent" : "codex",
        ),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: now,
        availability: "available",
        models: [],
        slashCommands: [],
        skills: [],
        ...input?.outgoingProviderOverrides,
      },
      ...(input?.extraProviders ?? []),
    ];

    const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
    const replayStoredTranscript = vi.fn(() => Effect.succeed(1));
    const listSessions = vi.fn(() => Effect.succeed(runtimeSessions));
    const service: ProviderServiceShape = {
      replayStoredTranscript,
      startSession: startSession as ProviderServiceShape["startSession"],
      sendTurn: sendTurn as ProviderServiceShape["sendTurn"],
      interruptTurn: interruptTurn as ProviderServiceShape["interruptTurn"],
      promoteQueuedTurn,
      stopTask: stopTask as ProviderServiceShape["stopTask"],
      respondToRequest: respondToRequest as ProviderServiceShape["respondToRequest"],
      respondToUserInput: respondToUserInput as ProviderServiceShape["respondToUserInput"],
      stopSession: stopSession as ProviderServiceShape["stopSession"],
      discardSessionHistory: (discardInput) =>
        input?.discardSessionHistoryEffect?.(discardInput) ?? Effect.succeed(false),
      compactIdleSession: () => Effect.succeed(false),
      forkSessionBinding,
      listSessions: listSessions as ProviderServiceShape["listSessions"],
      getCapabilities: (instanceId) =>
        input?.getCapabilitiesEffect?.(instanceId) ??
        Effect.succeed({
          sessionModelSwitch: input?.sessionModelSwitch ?? "in-session",
          ...(input?.liveSteering !== undefined ? { liveSteering: input.liveSteering } : {}),
        }),
      getInstanceInfo: (instanceId) => {
        const raw = String(instanceId);
        if (input?.removedInstanceIds?.includes(raw)) {
          return Effect.fail(new ProviderUnsupportedError({ provider: raw }));
        }
        const driverKind = ProviderDriverKind.make(
          raw.startsWith("claude") ? "claudeAgent" : raw.startsWith("codex") ? "codex" : raw,
        );
        return Effect.succeed({
          instanceId,
          driverKind,
          displayName: undefined,
          enabled: true,
          continuationIdentity: {
            driverKind,
            continuationKey:
              driverKind === ProviderDriverKind.make("codex")
                ? "codex:home:/shared-codex"
                : input?.sharedClaudeSessions === true && raw.startsWith("claude")
                  ? "claude:home:/shared-claude"
                  : `${driverKind}:instance:${instanceId}`,
            ...(input?.sharedClaudeSessions === true && raw.startsWith("claude")
              ? { resumesAcrossInstances: true }
              : {}),
          },
        });
      },
      rollbackConversation: () => unsupported(),
      get streamEvents() {
        return Stream.fromPubSub(runtimeEventPubSub);
      },
    };

    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    const baseProjectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(SqlitePersistenceMemory),
    );
    const projectionSnapshotLayer =
      input?.wrapProjectionSnapshotQuery === undefined
        ? baseProjectionSnapshotLayer
        : Layer.effect(
            ProjectionSnapshotQuery,
            Effect.map(ProjectionSnapshotQuery, input.wrapProjectionSnapshotQuery),
          ).pipe(Layer.provide(baseProjectionSnapshotLayer));
    const threadWorkPersistenceLayer = ThreadWorkObligationRepositoryLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    const projectionTurnPersistenceLayer = ProjectionTurnRepositoryLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    const threadWorkSchedulerLayer = makeThreadWorkSchedulerLive({
      pollIntervalMs: 60_000,
      claimLeaseMs: 60_000,
      heartbeatIntervalMs: 30_000,
    }).pipe(
      Layer.provideMerge(threadWorkPersistenceLayer),
      Layer.provideMerge(RuntimeLeaseRegistryLive),
    );
    const vibeStoreLayer = VibeStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
    const taskProcesses = input?.taskProcesses;
    const taskProcessesLayer =
      taskProcesses === undefined
        ? Layer.empty
        : Layer.effect(
            BackgroundTaskProcesses.BackgroundTaskProcesses,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              for (const { threadId, taskId, processes } of taskProcesses.recorded) {
                yield* sql`
                  INSERT INTO background_task_processes (thread_id, task_id, processes_json)
                  VALUES (${threadId}, ${taskId}, ${processes})
                `;
              }
              return yield* BackgroundTaskProcesses.make({
                readProcessTable: Effect.sync(() => taskProcesses.running),
              });
            }),
          ).pipe(Layer.provide(SqlitePersistenceMemory));
    const providerCommandReactorLayer = makeProviderCommandReactorLive(
      input?.providerSilenceRestartMs === undefined &&
        input?.providerMidTurnSilenceRestartMs === undefined &&
        input?.staleSteerReconcileGraceMs === undefined
        ? undefined
        : {
            ...(input?.providerSilenceRestartMs === undefined
              ? {}
              : { providerSilenceRestartMs: input.providerSilenceRestartMs }),
            ...(input?.providerMidTurnSilenceRestartMs === undefined
              ? {}
              : { providerMidTurnSilenceRestartMs: input.providerMidTurnSilenceRestartMs }),
            ...(input?.staleSteerReconcileGraceMs === undefined
              ? {}
              : { staleSteerReconcileGraceMs: input.staleSteerReconcileGraceMs }),
          },
    ).pipe(
      Layer.provide(taskProcessesLayer),
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(ActionApprovalBroker.layer),
      Layer.provideMerge(vibeStoreLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, service)),
      Layer.provideMerge(
        Layer.mock(ProviderSessionDirectory)({
          getBinding: () =>
            Effect.succeed(
              input?.transcriptReplayBinding
                ? Option.some(input.transcriptReplayBinding)
                : Option.none(),
            ),
        }),
      ),
      Layer.provideMerge(makeProviderRegistryLayer(providerSnapshots)),
      Layer.provideMerge(threadWorkPersistenceLayer),
      Layer.provideMerge(threadWorkSchedulerLayer),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          renameBranch,
        } satisfies Partial<GitWorkflowService.GitWorkflowService["Service"]>),
      ),
      Layer.provideMerge(
        Layer.succeed(VcsStatusBroadcaster, {
          getStatus: () => Effect.die("getStatus should not be called in this test"),
          refreshLocalStatus: () =>
            Effect.die("refreshLocalStatus should not be called in this test"),
          refreshStatus,
          streamStatus: () => Stream.die("streamStatus should not be called in this test"),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(TextGeneration, {
          generateBranchName,
          generateThreadTitle,
          generateProviderHandoff,
        }),
      ),
      Layer.provideMerge(ServerSettingsService.layerTest(input?.serverSettings)),
      Layer.provideMerge(
        Layer.effect(
          ServerConfig,
          Effect.map(ServerConfig, (config) => ({
            ...config,
            ...(input?.outOfMemoryExit ? { outOfMemoryExit: input.outOfMemoryExit } : {}),
          })),
        ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
      ),
      Layer.provideMerge(NodeServices.layer),
    );
    const layer = Layer.mergeAll(
      providerCommandReactorLayer,
      vibeStoreLayer,
      threadWorkSchedulerLayer,
      threadWorkPersistenceLayer,
      projectionTurnPersistenceLayer,
    ).pipe(Layer.provideMerge(ThreadSubscriptionRegistryLive));
    runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(ProviderCommandReactor));
    const threadWorkObligations = await runtime.runPromise(
      Effect.service(ThreadWorkObligationRepository),
    );
    const policySettings = await runtime.runPromise(Effect.service(ServerSettingsService));
    const projectionTurns = await runtime.runPromise(Effect.service(ProjectionTurnRepository));
    const threadWorkScheduler = await runtime.runPromise(Effect.service(ThreadWorkScheduler));
    const vibeStore = await runtime.runPromise(Effect.service(VibeStore));
    const vibeSql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
    const actionApprovalBroker = await runtime.runPromise(
      Effect.service(ActionApprovalBroker.ActionApprovalBroker),
    );
    scope = await Effect.runPromise(Scope.make("sequential"));
    let reactorStarted = false;
    const startReactor = async () => {
      if (reactorStarted) return;
      reactorStarted = true;
      await Effect.runPromise(reactor.start().pipe(Scope.provide(scope!)));
    };
    if (input?.startReactor !== false) {
      await startReactor();
    }
    const drain = () => Effect.runPromise(reactor.drain);

    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot: "/tmp/provider-project",
        defaultModelSelection: modelSelection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: input?.initialThreadId ?? ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );

    return {
      engine,
      vibeStore,
      vibeSql,
      /** Promise-shaped dispatch, so a test needs no manual runner of its own. */
      dispatch: (command: Parameters<typeof engine.dispatch>[0]) =>
        Effect.runPromise(engine.dispatch(command)),
      /** Wakes the work scheduler the way its once-a-second poll does in production. */
      wakeScheduler: () => Effect.runPromise(threadWorkScheduler.wake()),
      obligationByKey: (key: Parameters<typeof threadWorkObligations.getByKey>[0]) =>
        Effect.runPromise(threadWorkObligations.getByKey(key)).then(Option.getOrUndefined),
      /** Claims an obligation the way the scheduler does before handing it to its handler. */
      claimObligation: (input: Parameters<typeof threadWorkObligations.claim>[0]) =>
        Effect.runPromise(threadWorkObligations.claim(input)).then(Option.getOrUndefined),
      /** Moves an obligation as a scheduler step would, such as handing it back. */
      transitionObligation: (input: Parameters<typeof threadWorkObligations.transition>[0]) =>
        Effect.runPromise(threadWorkObligations.transition(input)),
      /** Runs one attempt of a captured work handler. */
      attemptWork: (attempt: ReturnType<ThreadWorkHandler>) => Effect.runPromise(attempt),
      /** Writes a projected turn row, such as one bound to a queued message's slot. */
      upsertTurn: (input: Parameters<typeof projectionTurns.upsertByTurnId>[0]) =>
        Effect.runPromise(projectionTurns.upsertByTurnId(input)),
      policySettings,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      snapshotQuery,
      startSession,
      sendTurn,
      interruptTurn,
      promoteQueuedTurn,
      stopTask,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      forkSessionBinding,
      renameBranch,
      refreshStatus,
      generateBranchName,
      generateThreadTitle,
      generateProviderHandoff,
      runtimeSessions,
      replayStoredTranscript,
      stateDir,
      drain,
      drainEffect: reactor.drain,
      startReactor,
      threadWorkObligations,
      projectionTurns,
      threadWorkScheduler,
      actionApprovalBroker,
    };
  }

  effectIt.live.each([
    "past-final-cursor",
    "legacy-session-id",
    "live-runtime",
    "stopped",
    "stopped-interrupted",
  ] as const)(
    "startup Muse transcript repair preserves the saved session and respects %s",
    (scenario) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const turnId = asTurnId("muse-completed-missing-final");
        const savedCursor = {
          sessionId: "native-muse-session",
          viewCursor: "native-after-missing-final",
        };
        const completedAt = DateTime.formatIso(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 60_000),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            startReactor: false,
            threadModelSelection: {
              instanceId: ProviderInstanceId.make("muse"),
              model: "muse-spark",
            },
            transcriptReplayBinding: {
              threadId,
              provider: ProviderDriverKind.make("muse"),
              providerInstanceId: ProviderInstanceId.make("muse"),
              resumeCursor: scenario === "legacy-session-id" ? savedCursor.sessionId : savedCursor,
            },
          }),
        );
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("muse-replay-ready"),
          threadId,
          session: {
            threadId,
            status: scenario.startsWith("stopped") ? "stopped" : "ready",
            providerName: "muse",
            providerInstanceId: ProviderInstanceId.make("muse"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: completedAt,
          },
          createdAt: completedAt,
        });
        yield* harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId,
          pendingMessageId: null,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: scenario === "stopped-interrupted" ? "interrupted" : "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        });
        if (scenario === "live-runtime") {
          harness.runtimeSessions.push({
            threadId,
            provider: ProviderDriverKind.make("muse"),
            providerInstanceId: ProviderInstanceId.make("muse"),
            model: "muse-spark",
            runtimeMode: "approval-required",
            status: "running",
            activeTurnId: asTurnId("new-live-turn"),
            createdAt: completedAt,
            updatedAt: completedAt,
          });
        }
        yield* Effect.promise(() => harness.startReactor());
        yield* harness.drainEffect;
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.replayStoredTranscript).toHaveBeenCalledTimes(
          scenario === "live-runtime" ? 0 : 1,
        );
        if (scenario !== "live-runtime")
          expect(harness.replayStoredTranscript).toHaveBeenCalledWith({
            threadId,
            providerInstanceId: ProviderInstanceId.make("muse"),
          });
        expect((yield* Effect.promise(() => harness.readModel())).threads[0]?.session?.status).toBe(
          scenario.startsWith("stopped") ? "stopped" : "ready",
        );
        expect(harness.sendTurn).not.toHaveBeenCalled();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        expect(
          (yield* Effect.promise(() => harness.readModel())).threads[0]?.messages,
        ).toHaveLength(0);
      }),
  );

  effectIt.live.each(["missing", "switched", "null-cursor", "malformed-cursor"] as const)(
    "does not start Muse transcript replay with a %s saved binding",
    (kind) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const completedAt = DateTime.formatIso(
          DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 60_000),
        );
        const harness = yield* Effect.promise(() =>
          createHarness({
            startReactor: false,
            threadModelSelection: {
              instanceId: ProviderInstanceId.make("muse"),
              model: "muse-spark",
            },
            ...(kind === "missing"
              ? {}
              : {
                  transcriptReplayBinding: {
                    threadId,
                    provider: ProviderDriverKind.make("muse"),
                    providerInstanceId: ProviderInstanceId.make(
                      kind === "switched" ? "other-muse" : "muse",
                    ),
                    resumeCursor:
                      kind === "null-cursor"
                        ? null
                        : kind === "malformed-cursor"
                          ? { invalid: true }
                          : { sessionId: "saved-muse" },
                  },
                }),
          }),
        );
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("muse-replay-ineligible"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "muse",
            providerInstanceId: ProviderInstanceId.make("muse"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: completedAt,
          },
          createdAt: completedAt,
        });
        yield* harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId: asTurnId("muse-no-binding"),
          pendingMessageId: null,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        });
        yield* Effect.promise(() => harness.startReactor());
        yield* harness.drainEffect;
        expect(harness.startSession).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  it("limits transcript replay to recent idle Muse completion with a missing reply", () => {
    const now = Date.parse("2026-09-13T12:00:00Z");
    const completedAt = DateTime.formatIso(DateTime.makeUnsafe(now - 1_000));
    const thread: Parameters<typeof needsMuseTranscriptReplay>[0] = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-spark" },
      archivedAt: null,
      pendingWork: null,
      session: {
        threadId: ThreadId.make("muse"),
        status: "ready",
        providerName: "muse",
        providerInstanceId: ProviderInstanceId.make("muse"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: completedAt,
      },
      latestTurn: {
        turnId: asTurnId("muse-final"),
        state: "completed",
        assistantMessageId: null,
        requestedAt: completedAt,
        startedAt: completedAt,
        completedAt,
      },
    };
    expect(needsMuseTranscriptReplay(thread, now)).toBe(true);
    for (const status of ["running", "starting", "interrupted", "error"] as const)
      expect(
        needsMuseTranscriptReplay({ ...thread, session: { ...thread.session!, status } }, now),
      ).toBe(false);
    for (const state of ["running", "interrupted", "error", "incomplete"] as const)
      expect(
        needsMuseTranscriptReplay({ ...thread, latestTurn: { ...thread.latestTurn!, state } }, now),
      ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        { ...thread, session: { ...thread.session!, activeTurnId: asTurnId("active") } },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        { ...thread, session: { ...thread.session!, lastError: "quota" } },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        { ...thread, session: { ...thread.session!, providerName: "codex" } },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        {
          ...thread,
          modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "other" },
        },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        {
          ...thread,
          latestTurn: { ...thread.latestTurn!, assistantMessageId: asMessageId("delivered") },
        },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        {
          ...thread,
          latestTurn: {
            ...thread.latestTurn!,
            completedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 8 * 86_400_000)),
          },
        },
        now,
      ),
    ).toBe(false);
    expect(
      needsMuseTranscriptReplay(
        {
          ...thread,
          pendingWork: { kind: "startup-resume", state: "pending", since: completedAt },
        },
        now,
      ),
    ).toBe(false);
    expect(needsMuseTranscriptReplay({ ...thread, archivedAt: completedAt }, now)).toBe(false);
  });

  type RoutedReceiptWorkKind = "agent-continuation" | "authentication-resume";

  async function seedRoutedReceiptWork(
    harness: Awaited<ReturnType<typeof createHarness>>,
    input: {
      readonly kind: RoutedReceiptWorkKind;
      readonly suffix: string;
      readonly obligationProviderInstanceId: ProviderInstanceId;
    },
  ) {
    const threadId = ThreadId.make(`thread-routed-receipt-${input.kind}-${input.suffix}`);
    const sourceTurnId = asTurnId(`turn-routed-receipt-${input.kind}-${input.suffix}`);
    const sourceMessageId = asMessageId(`user-routed-receipt-${input.kind}-${input.suffix}`);
    const assistantMessageId = asMessageId(
      `assistant-routed-receipt-${input.kind}-${input.suffix}`,
    );
    const authFailure = "Failed to authenticate: OAuth session expired and could not be refreshed";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`cmd-routed-receipt-create-${input.kind}-${input.suffix}`),
        threadId,
        projectId: asProjectId("project-1"),
        title: `Routed receipt ${input.kind}`,
        modelSelection: {
          instanceId: input.obligationProviderInstanceId,
          model: "test-model",
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-routed-receipt-turn-${input.kind}-${input.suffix}`),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Continue until this work is complete.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-routed-receipt-running-${input.kind}-${input.suffix}`),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: input.obligationProviderInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`cmd-routed-receipt-delta-${input.kind}-${input.suffix}`),
        threadId,
        messageId: assistantMessageId,
        delta:
          input.kind === "authentication-resume"
            ? authFailure
            : "One phase is complete; more verified work remains.",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make(`cmd-routed-receipt-complete-${input.kind}-${input.suffix}`),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-routed-receipt-terminal-${input.kind}-${input.suffix}`),
        threadId,
        session: {
          threadId,
          status: input.kind === "authentication-resume" ? "error" : "ready",
          providerName: "codex",
          providerInstanceId: input.obligationProviderInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: input.kind === "authentication-resume" ? authFailure : null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    let obligation = Option.getOrUndefined(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId,
          kind: input.kind,
        }),
      ),
    );
    if (obligation === undefined) {
      await waitFor(async () =>
        Option.isSome(
          await Effect.runPromise(
            harness.threadWorkObligations.getByKey({
              threadId,
              sourceTurnId,
              kind: input.kind,
            }),
          ),
        ),
      );
      obligation = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId,
            kind: input.kind,
          }),
        ),
      );
    }
    if (input.kind === "authentication-resume") {
      expect(obligation.state).toBe("blocked-authentication");
      expect(
        await harness.transitionObligation({
          obligationId: obligation.obligationId,
          expectedState: "blocked-authentication",
          expectedAttempt: obligation.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toBe(true);
    }

    return {
      threadId,
      sourceTurnId,
      deliveryMessageId:
        input.kind === "agent-continuation"
          ? agentAutoResumeIds({ threadId, completedTurnId: sourceTurnId }).messageId
          : MessageId.make(`provider-auth-resume-delivery:${threadId}:${sourceTurnId}`),
    };
  }

  for (const same of [true, false])
    effectIt.effect(
      `migrates a live turn into Shared mode when the selection is ${same ? "unchanged" : "different"}`,
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-1");
          const saved = createModelSelection(ProviderInstanceId.make("codex"), "personal");
          const shared = same
            ? saved
            : createModelSelection(saved.instanceId, "team", [
                { id: "reasoningEffort", value: "high" },
              ]);
          const activeTurnId = asTurnId("first");
          const createdAt = "2026-01-01T00:00:02.000Z";
          const receipts = yield* Queue.unbounded<void>();
          let count = 0;
          const harness = yield* Effect.promise(() =>
            createHarness({
              threadModelSelection: saved,
              outgoingProviderOverrides: {
                models: ["personal", "team"].map((slug) => ({
                  slug,
                  name: slug,
                  isCustom: false,
                  capabilities: null,
                })),
              },
              sendTurnEffect: () =>
                Queue.offer(receipts, undefined).pipe(
                  Effect.as({
                    threadId,
                    turnId: count++ === 0 ? activeTurnId : asTurnId("second"),
                  }),
                ),
            }),
          );
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make("first"),
            threadId,
            message: {
              messageId: asMessageId("first"),
              role: "user",
              text: "Continue the work",
              attachments: [
                {
                  type: "image",
                  id: "pasted-first",
                  name: "pasted.png",
                  mimeType: "image/png",
                  sizeBytes: 4,
                },
              ],
            },
            modelSelection: saved,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt,
          });
          yield* Queue.take(receipts);
          yield* Effect.promise(harness.drain);
          const session = harness.runtimeSessions[0];
          if (!session) throw new Error("Expected the original provider session");
          harness.runtimeSessions[0] = { ...session, status: "running", activeTurnId };
          yield* harness.engine.dispatch({
            type: "thread.session.set",
            threadId,
            commandId: CommandId.make("running"),
            session: {
              threadId,
              status: "running",
              activeTurnId,
              providerName: "codex",
              providerInstanceId: saved.instanceId,
              runtimeMode: "approval-required",
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          });
          yield* harness.policySettings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { providerSelections: { [ProviderDriverKind.make("codex")]: shared } },
          });
          yield* Queue.take(receipts);
          yield* Effect.promise(harness.drain);
          expect(harness.interruptTurn).toHaveBeenCalledExactlyOnceWith({
            threadId,
            turnId: activeTurnId,
          });
          expect(harness.sendTurn).toHaveBeenCalledTimes(2);
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({
            modelSelection: shared,
            input: expect.stringContaining("first unfinished step"),
            attachments: [{ id: "pasted-first" }],
            imageMessageIds: [asMessageId("first")],
          });
          const thread = (yield* Effect.promise(harness.readModel)).threads[0];
          expect(thread?.modelSelection).toEqual(saved);
          expect(
            thread?.activities
              .filter((a) => a.kind === "provider.shared.turn")
              .map((a) => [a.turnId, a.payload]),
          ).toEqual([
            ["first", { state: "switching" }],
            ["second", { state: "active" }],
          ]);
        }),
    );

  effectIt.effect(
    "preserves Codex and Claude fastMode from sharedBackend.providerSelections across shared turn start and toggle handoff",
    () =>
      Effect.gen(function* () {
        for (const spec of [
          {
            driver: ProviderDriverKind.make("codex"),
            instanceId: ProviderInstanceId.make("codex"),
            effortId: "reasoningEffort",
            model: "gpt-5.4",
          },
          {
            driver: ProviderDriverKind.make("claudeAgent"),
            instanceId: ProviderInstanceId.make("claudeAgent"),
            effortId: "effort",
            model: "claude-opus-4-6",
          },
        ]) {
          const threadId = ThreadId.make("thread-1");
          const saved = createModelSelection(spec.instanceId, "personal");
          const fastOn = createModelSelection(spec.instanceId, spec.model, [
            { id: spec.effortId, value: "high" },
            { id: "fastMode", value: true },
          ]);
          const fastOff = createModelSelection(spec.instanceId, spec.model, [
            { id: spec.effortId, value: "high" },
            { id: "fastMode", value: false },
          ]);
          const receipts = yield* Queue.unbounded<void>();
          let turn = 0;
          const harness = yield* Effect.promise(() =>
            createHarness({
              threadModelSelection: saved,
              serverSettings: {
                chatMode: "shared-backend",
                providerInstances: {
                  [spec.instanceId]: { driver: spec.driver },
                },
                sharedBackend: {
                  maxActiveThreads: 2,
                  maxSubagents: 0,
                  instances: {},
                  providerSelections: { [spec.driver]: fastOn },
                },
              },
              sendTurnEffect: () =>
                Queue.offer(receipts, undefined).pipe(
                  Effect.as({ threadId, turnId: asTurnId(`fast-turn-${++turn}`) }),
                ),
            }),
          );
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`shared-fast-start-${spec.driver}`),
            threadId,
            message: {
              messageId: asMessageId(`shared-fast-msg-1-${spec.driver}`),
              role: "user",
              text: "Run with fast mode on",
              attachments: [],
            },
            modelSelection: saved,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: "2026-01-01T00:00:02.000Z",
          });
          yield* Queue.take(receipts);
          yield* Effect.promise(harness.drain);
          expect(harness.startSession.mock.lastCall?.[1]).toMatchObject({
            modelSelection: fastOn,
          });
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({
            modelSelection: fastOn,
          });

          // Toggling fastMode off in shared settings propagates explicit fastMode: false on next turn.
          yield* harness.policySettings.updateSettings({
            sharedBackend: { providerSelections: { [spec.driver]: fastOff } },
          });
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`shared-fast-off-${spec.driver}`),
            threadId,
            message: {
              messageId: asMessageId(`shared-fast-msg-2-${spec.driver}`),
              role: "user",
              text: "Run with fast mode off",
              attachments: [],
            },
            modelSelection: saved,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: "2026-01-01T00:00:03.000Z",
          });
          yield* Queue.take(receipts);
          yield* Effect.promise(harness.drain);
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({
            modelSelection: fastOff,
          });
        }
      }),
  );

  effectIt.effect(
    "rechecks a queued turn before native admission when effort changed while waiting",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const driver = ProviderDriverKind.make("codex");
        const saved = createModelSelection(ProviderInstanceId.make("codex"), "personal");
        const initial = createModelSelection(saved.instanceId, "team", [
          { id: "reasoningEffort", value: "low" },
        ]);
        const changed = createModelSelection(saved.instanceId, "team", [
          { id: "reasoningEffort", value: "high" },
        ]);
        const waiting = yield* Deferred.make<void>();
        const admit = yield* Deferred.make<void>();
        const accepted = yield* Queue.unbounded<unknown>();
        let first = true;
        const harness = yield* Effect.promise(() =>
          createHarness({
            threadModelSelection: saved,
            serverSettings: {
              chatMode: "shared-backend",
              sharedBackend: {
                maxActiveThreads: 1,
                maxSubagents: 0,
                instances: {},
                providerSelections: { [driver]: initial },
              },
            },
            sendTurnEffect: (request, _, options) =>
              Effect.gen(function* () {
                if (first) {
                  first = false;
                  yield* (
                    options?.onCapacityWait?.({
                      limit: 1,
                      queuePosition: 1,
                      queueTotal: 1,
                      activeCount: 1,
                    }) ?? Effect.die("Expected wait notification")
                  );
                  yield* Deferred.succeed(waiting, undefined);
                  yield* Deferred.await(admit);
                  yield* options?.onCapacityWait?.(null) ?? Effect.die("Expected wait end");
                }
                yield* options?.beforeNativeDispatch ?? Effect.die("Expected admission gate");
                yield* Queue.offer(accepted, request);
                return { threadId, turnId: asTurnId("accepted") };
              }),
          }),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("queued-change"),
          threadId,
          message: {
            messageId: asMessageId("queued-change"),
            role: "user",
            text: "Continue",
            attachments: [],
          },
          modelSelection: saved,
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:02.000Z",
        });
        yield* Deferred.await(waiting);
        yield* harness.policySettings.updateSettings({
          sharedBackend: { providerSelections: { [driver]: changed } },
        });
        yield* Deferred.succeed(admit, undefined);
        expect(yield* Queue.take(accepted)).toMatchObject({
          modelSelection: changed,
          messageId: "queued-change",
        });
        yield* Effect.promise(harness.drain);
        expect(yield* Queue.size(accepted)).toBe(0);
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        expect((yield* Effect.promise(harness.readModel)).threads[0]?.modelSelection).toEqual(
          saved,
        );
      }),
  );

  effectIt.effect(
    "unconfigured Shared mode routes an existing chat to the provider default and publishes its queue wait",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const saved = createModelSelection(ProviderInstanceId.make("codex"), "personal");
        const receipts = yield* Queue.unbounded<void>();
        const harness = yield* Effect.promise(() =>
          createHarness({
            threadModelSelection: saved,
            serverSettings: { chatMode: "shared-backend" },
            outgoingProviderOverrides: {
              models: [
                {
                  slug: "provider-default",
                  name: "Provider default",
                  isDefault: true,
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        type: "select",
                        id: "reasoningEffort",
                        label: "Effort",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
            sendTurnEffect: (_, __, options) =>
              Effect.gen(function* () {
                if (!options?.onCapacityWait)
                  return yield* Effect.die("Missing provider wait reporter");
                yield* options.onCapacityWait({
                  limit: 1,
                  queuePosition: 1,
                  queueTotal: 1,
                  activeCount: 1,
                  savingUsage: true,
                });
                yield* options.onCapacityWait(null);
                yield* Queue.offer(receipts, undefined);
                return { threadId, turnId: asTurnId("native") };
              }),
          }),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("shared"),
          threadId,
          modelSelection: saved,
          message: {
            messageId: asMessageId("shared-user"),
            role: "user",
            text: "Start",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:02.000Z",
        });
        yield* Queue.take(receipts);
        yield* Effect.promise(harness.drain);
        expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({
          modelSelection: {
            instanceId: saved.instanceId,
            model: "provider-default",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        });
        const thread = (yield* Effect.promise(harness.readModel)).threads[0];
        expect(thread?.modelSelection).toEqual(saved);
        expect(
          thread?.activities
            .filter((entry) => entry.kind === "provider.capacity.changed")
            .map((entry) => entry.payload),
        ).toEqual([
          {
            messageId: "shared-user",
            limit: 1,
            queuePosition: 1,
            queueTotal: 1,
            activeCount: 1,
            savingUsage: true,
          },
          {
            messageId: "shared-user",
            limit: null,
            queuePosition: null,
            queueTotal: null,
            activeCount: null,
            providerInstanceId: null,
          },
        ]);
      }),
  );

  effectIt.effect("a chat the shared conversation let go brings its history back", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-1");
      const shared = createModelSelection(ProviderInstanceId.make("codex"), "chosen");
      const accepted = yield* Queue.unbounded<ProviderSendTurnInput>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            Effect.succeed({ ...session, resumeCursor: sharedCursor }),
          sendTurnEffect: (request) =>
            Queue.offer(accepted, request as ProviderSendTurnInput).pipe(
              Effect.as({ threadId, turnId: asTurnId("shared-turn") }),
            ),
        }),
      );
      yield* harness.policySettings.updateSettings({
        chatMode: "shared-backend",
        sharedBackend: { providerSelections: { [ProviderDriverKind.make("codex")]: shared } },
      });
      const ask = Effect.fnUntraced(function* (text: string, second: number) {
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`ask-${second}`),
          threadId,
          message: {
            messageId: asMessageId(`ask-${second}`),
            role: "user",
            text,
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: `2026-01-01T00:00:0${second}.000Z`,
        });
        const { input } = yield* Queue.take(accepted);
        yield* Effect.promise(harness.drain);
        return input;
      });

      yield* ask("Explain the cache", 2);
      // Still in the conversation, so the agent has the first message.
      expect(yield* ask("And how big is it?", 3)).toBe("And how big is it?");

      harness.runtimeSessions.splice(0);
      const returning = yield* ask("And how old?", 4);
      expect(providerHandoffTurnRequest(returning)).toBe("And how old?");
      expect(returning).toContain("Explain the cache");
      expect(returning).toContain("And how big is it?");
    }),
  );

  for (const accountId of ["codex", "codex-work"]) {
    effectIt.effect(
      `shared settings route an existing chat through ${accountId} and restore the chat's selection`,
      () =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread-1");
          const saved = createModelSelection(ProviderInstanceId.make("codex"), "original");
          const account = ProviderInstanceId.make(accountId);
          const driver = ProviderDriverKind.make("codex");
          const shared = createModelSelection(account, "chosen", [
            { id: "reasoningEffort", value: "high" },
          ]);
          const receipts = yield* Queue.unbounded<void>();
          let turn = 0;
          const harness = yield* Effect.promise(() =>
            createHarness({
              threadModelSelection: saved,
              serverSettings: { providerInstances: { [account]: { driver } } },
              // ProviderService retires the previous owner before exposing a replacement.
              startSessionEffect: (session, sessions) =>
                Effect.sync(() => {
                  const previous = sessions.findIndex(
                    (entry) => entry.threadId === session.threadId,
                  );
                  if (previous !== -1) sessions.splice(previous, 1);
                  return session;
                }),
              sendTurnEffect: () =>
                Queue.offer(receipts, undefined).pipe(
                  Effect.as({ threadId, turnId: asTurnId(`live-${++turn}`) }),
                ),
            }),
          );
          const send = Effect.fn("test.send")(function* (
            id: string,
            modelSelection?: ModelSelection,
          ) {
            yield* harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(id),
              threadId,
              ...(modelSelection ? { modelSelection } : {}),
              message: { messageId: asMessageId(id), role: "user", text: id, attachments: [] },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "approval-required",
              createdAt: "2026-01-01T00:00:02.000Z",
            });
            yield* Queue.take(receipts);
            yield* Effect.promise(harness.drain);
          });
          yield* send("initial", saved);
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({ modelSelection: saved });
          yield* harness.policySettings.updateSettings({
            chatMode: "shared-backend",
            sharedBackend: { providerSelections: { [driver]: shared } },
          });
          yield* send("explicit", saved);
          if (account !== saved.instanceId) {
            expect(harness.startSession.mock.lastCall?.[1]).toMatchObject({
              providerInstanceId: account,
              modelSelection: shared,
            });
          }
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({ modelSelection: shared });
          expect((yield* Effect.promise(harness.readModel)).threads[0]?.modelSelection).toEqual(
            saved,
          );
          const changed = { ...shared, options: [{ id: "reasoningEffort", value: "low" }] };
          yield* harness.policySettings.updateSettings({
            sharedBackend: { providerSelections: { [driver]: changed } },
          });
          const ready = harness.runtimeSessions[0];
          if (!ready) throw new Error("Expected the shared session");
          expect(ready.providerInstanceId).toBe(account);
          const activeTurnId = asTurnId("live-2");
          harness.runtimeSessions[0] = { ...ready, status: "running", activeTurnId };
          yield* send("steer", saved);
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({
            liveSteerTarget: { providerInstanceId: account, activeTurnId },
          });
          expect(harness.startSession).toHaveBeenCalledTimes(2);
          expect(ready.runtimeMode).toBe("full-access");
          harness.runtimeSessions[0] = ready;
          yield* send("followup");
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({ modelSelection: changed });
          yield* harness.policySettings.updateSettings({ chatMode: "standard" });
          yield* send("standard");
          expect(harness.startSession.mock.lastCall?.[1]).toMatchObject({
            runtimeMode: "approval-required",
          });
          expect(harness.sendTurn.mock.lastCall?.[0]).toMatchObject({ modelSelection: saved });
          expect(harness.interruptTurn).not.toHaveBeenCalled();
        }),
    );
  }

  for (const shared of [false, true]) {
    effectIt.effect(
      `model restrictions block the ${shared ? "shared" : "chat"} model before session setup and preserve the message`,
      () =>
        Effect.gen(function* () {
          const saved = createModelSelection(ProviderInstanceId.make("codex"), "allowed");
          const harness = yield* Effect.promise(() =>
            createHarness({
              threadModelSelection: saved,
              serverSettings: {
                threadModelPolicies: {
                  "thread-1": { mode: "allow", models: shared ? [saved] : [] },
                },
              },
            }),
          );
          if (shared) {
            yield* harness.policySettings.updateSettings({
              chatMode: "shared-backend",
              sharedBackend: {
                providerSelections: {
                  [ProviderDriverKind.make("codex")]: createModelSelection(
                    saved.instanceId,
                    "blocked",
                  ),
                },
              },
            });
          }
          yield* Effect.scoped(
            Effect.gen(function* () {
              const events = yield* Stream.toQueue(harness.engine.streamDomainEvents, {
                capacity: "unbounded",
              });
              yield* harness.engine.dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make("blocked-turn"),
                threadId: ThreadId.make("thread-1"),
                message: {
                  messageId: asMessageId("blocked-message"),
                  role: "user",
                  text: "Keep my message",
                  attachments: [],
                },
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                runtimeMode: "approval-required",
                createdAt: "2026-01-01T00:00:02.000Z",
              });
              while (true) {
                const event = yield* Queue.take(events);
                if (
                  event.type === "thread.activity-appended" &&
                  event.payload.activity.kind === "provider.turn.start.failed"
                )
                  break;
              }
            }),
          );
          yield* Effect.promise(harness.drain);
          expect(harness.startSession).not.toHaveBeenCalled();
          expect(harness.sendTurn).not.toHaveBeenCalled();
          const thread = (yield* Effect.promise(harness.readModel)).threads.find(
            (entry) => entry.id === "thread-1",
          );
          expect(thread?.messages.some((message) => message.text === "Keep my message")).toBe(true);
          expect(thread?.session?.lastError).toContain("model restrictions");
        }),
    );
  }

  effectIt.effect(
    "model restrictions changed during session setup are checked again before delivery",
    () =>
      Effect.gen(function* () {
        let blockBeforeDelivery: () => Effect.Effect<
          unknown,
          import("@t3tools/contracts").ServerSettingsError
        > = () => Effect.void;
        const harness = yield* Effect.promise(() =>
          createHarness({
            startSessionEffect: (session) =>
              blockBeforeDelivery().pipe(Effect.orDie, Effect.as(session)),
          }),
        );
        blockBeforeDelivery = () =>
          harness.policySettings.updateSettings({
            threadModelPolicies: { "thread-1": { mode: "allow", models: [] } },
          });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const events = yield* Stream.toQueue(harness.engine.streamDomainEvents, {
              capacity: "unbounded",
            });
            yield* harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("policy-race-turn"),
              threadId: ThreadId.make("thread-1"),
              message: {
                messageId: asMessageId("policy-race-message"),
                role: "user",
                text: "Do not deliver after policy changes",
                attachments: [],
              },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "approval-required",
              createdAt: "2026-01-01T00:00:02.000Z",
            });
            while (true) {
              const event = yield* Queue.take(events);
              if (
                event.type === "thread.activity-appended" &&
                event.payload.activity.kind === "provider.turn.start.failed"
              )
                break;
            }
          }),
        );
        yield* Effect.promise(harness.drain);
        expect(harness.startSession).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn).not.toHaveBeenCalled();
      }),
  );

  it("reacts to thread.turn.start by ensuring session and sending provider turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-1"),
          role: "user",
          text: "hello reactor",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[0]).toEqual(ThreadId.make("thread-1"));
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("starts the provider process in a Vibe deployment directory outside the project", async () => {
    const directory = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-deploy-root-")),
    );
    const threadId = ThreadId.make("vibe-deploy:release-test:provider");
    let startedCwd: string | undefined;
    try {
      const harness = await createHarness({
        startSessionEffect: (session) =>
          Effect.sync(() => {
            if (session.threadId === threadId) {
              startedCwd = NodeChildProcess.execFileSync("/bin/pwd", {
                cwd: session.cwd,
                encoding: "utf8",
              }).trim();
            }
            return session;
          }),
      });
      const now = "2026-01-01T00:00:01.000Z";
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
      await harness.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-vibe-deploy"),
        threadId,
        projectId: asProjectId("project-1"),
        title: "Deploy workspace",
        modelSelection,
        interactionMode: "agent",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: directory,
        createdAt: now,
      });
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("start-vibe-deploy"),
        threadId,
        message: {
          messageId: asMessageId("vibe-deploy-message"),
          role: "user",
          text: "Check working directory",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "full-access",
        modelSelection,
        createdAt: now,
      });
      await waitFor(() => startedCwd !== undefined && harness.sendTurn.mock.calls.length > 0);
      expect(startedCwd).toBe(directory);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cancels a persisted Deploy turn when provider admission revokes its approval", async () => {
    const threadId = ThreadId.make("vibe-deploy:release-test:refused");
    const messageId = MessageId.make("deploy-not-admitted");
    const detail = "The approved deploy directory has moved.";
    const harness = await createHarness({
      startReactor: false,
      startSessionEffect: () =>
        Effect.fail(
          new ProviderValidationError({
            operation: VIBE_DEPLOY_ADMISSION_OPERATION,
            issue: detail,
          }),
        ),
    });
    const now = "2026-01-01T00:00:01.000Z";
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
    await harness.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-refused-deploy"),
      threadId,
      projectId: asProjectId("project-1"),
      title: "Deploy workspace",
      modelSelection,
      interactionMode: "agent",
      runtimeMode: "full-access",
      branch: null,
      worktreePath: "/workspace/approved",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("request-refused-deploy"),
      threadId,
      message: { messageId, role: "user", text: "Deploy the workspace", attachments: [] },
      interactionMode: "agent",
      runtimeMode: "full-access",
      modelSelection,
      createdAt: now,
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const obligation = await harness.obligationByKey(key);
    const claimed = await harness.claimObligation({
      obligationId: obligation!.obligationId,
      now,
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    const result = await harness.attemptWork(handlers.get(key.kind)!(claimed!));
    expect(result).toEqual({ state: "cancelled", reason: detail });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(
      (await harness.readModel()).threads.find((thread) => thread.id === threadId)?.activities,
    ).toContainEqual(
      expect.objectContaining({
        kind: "provider.turn.start.failed",
        payload: expect.objectContaining({ messageId, deliveryCancelled: true }),
      }),
    );
  });

  it("cancels a Reviewer send on its first refusal and keeps the item's Retry remedy", async () => {
    const threadId = ThreadId.make("vibe-review:stopped-round");
    const messageId = MessageId.make("resume-stopped-reviewer");
    const issue = formatVibeChatInactiveDetail(
      "retry",
      "Its review round is no longer running. Retry the item to continue.",
    );
    const harness = await createHarness({
      startReactor: false,
      startSessionEffect: () =>
        Effect.fail(
          new ProviderValidationError({ operation: "ProviderService.startSession", issue }),
        ),
    });
    const now = "2026-01-01T00:00:01.000Z";
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
    await harness.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-stopped-reviewer"),
      threadId,
      projectId: asProjectId("project-1"),
      title: "Review",
      modelSelection,
      interactionMode: "agent",
      runtimeMode: "full-access",
      branch: null,
      worktreePath: "/workspace/review",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("request-stopped-reviewer"),
      threadId,
      message: { messageId, role: "user", text: "Resume", attachments: [] },
      interactionMode: "agent",
      runtimeMode: "full-access",
      modelSelection,
      createdAt: now,
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const obligation = await harness.obligationByKey(key);
    const claimed = await harness.claimObligation({
      obligationId: obligation!.obligationId,
      now,
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    expect(claimed?.attempt).toBe(1);
    const result = await harness.attemptWork(handlers.get(key.kind)!(claimed!));
    // Cancelled on this first attempt, never scheduled for another retry.
    expect(result.state).toBe("cancelled");
    expect(
      parseVibeChatInactiveDetail(result.state === "cancelled" ? (result.reason ?? "") : ""),
    ).toMatchObject({ remedy: "retry" });
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const failure = (await harness.readModel()).threads
      .find((thread) => thread.id === threadId)
      ?.activities.find((activity) => activity.kind === "provider.turn.start.failed");
    expect(failure?.payload).toMatchObject({ messageId, deliveryCancelled: true });
    const detail = (failure?.payload as { readonly detail?: unknown } | undefined)?.detail;
    expect(parseVibeChatInactiveDetail(typeof detail === "string" ? detail : "")).toEqual({
      remedy: "retry",
      message: issue,
    });
  });

  it("sends a message past the provider input ceiling instead of failing the turn", async () => {
    // A pasted crash report used to make `ProviderSendTurnInput` decoding fail
    // inside sendTurn, which fails the turn: the message stayed in the thread
    // and every retry re-failed it. The prompt is bounded before the request is
    // built now, and the overflow is spilled where the provider can read it.
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-oversized");
    const oversized = `LEAD REQUEST\n${"x".repeat(400_000)}\nCLOSING ASK`;

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-oversized"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: oversized,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as { input: string };
    expect(request.input.length).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
    expect(request.input.startsWith("LEAD REQUEST")).toBe(true);
    expect(request.input.endsWith("CLOSING ASK")).toBe(true);

    const spillPath = NodePath.join(
      harness.stateDir,
      "oversized-turn-inputs",
      String(threadId),
      `${String(messageId)}.txt`,
    );
    expect(request.input).toContain(spillPath);
    expect(NodeFS.readFileSync(spillPath, "utf8")).toBe(oversized);
  });

  describe("a large Claude history whose prompt cache has lapsed", () => {
    const HOUR = 60 * 60_000;
    const claudeSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-fable-5-2",
    };
    /** Sends one message after a context reading taken `ageMs` ago, and returns the request. */
    const sendAfterReading = async (
      input: Parameters<typeof createHarness>[0],
      reading: { readonly ageMs: number; readonly usedTokens: number },
    ) => {
      const harness = await createHarness(input);
      const threadId = ThreadId.make("thread-1");
      const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
      const readAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - reading.ageMs));
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("cmd-context-reading"),
          threadId,
          activity: {
            id: EventId.make("activity-context-reading"),
            tone: "info",
            kind: "context-window.updated",
            summary: "Context window updated",
            payload: {
              usedTokens: reading.usedTokens,
              // The request began when the reading was taken; its cache lasts an hour.
              promptCacheExpiresAt: DateTime.formatIso(
                DateTime.makeUnsafe(nowMs - reading.ageMs + HOUR),
              ),
            },
            turnId: null,
            createdAt: readAt,
          },
          createdAt: readAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-after-idle"),
          threadId,
          message: {
            messageId: asMessageId("user-message-after-idle"),
            role: "user",
            text: "Where were we?",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        }),
      );
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      return harness.sendTurn.mock.calls[0]?.[0] as {
        readonly compactBeforeSend?: boolean;
        readonly messageText?: string;
      };
    };
    const stale = { ageMs: 3 * HOUR, usedTokens: 512_000 };

    it("is compacted before the next message is delivered", async () => {
      const request = await sendAfterReading({ threadModelSelection: claudeSelection }, stale);
      expect(request.compactBeforeSend).toBe(true);
      // The message as written rides beside the provider input, for judging it.
      expect(request.messageText).toBe("Where were we?");
    });

    it("is left alone while the cache is warm or the history is small", async () => {
      const warm = await sendAfterReading(
        { threadModelSelection: claudeSelection },
        { ageMs: 20 * 60_000, usedTokens: 512_000 },
      );
      expect(warm.compactBeforeSend).toBeUndefined();
      const small = await sendAfterReading(
        { threadModelSelection: claudeSelection },
        { ageMs: 3 * HOUR, usedTokens: 90_000 },
      );
      expect(small.compactBeforeSend).toBeUndefined();
    });

    it("is left alone when the setting is off or the thread keeps its full history", async () => {
      const off = await sendAfterReading(
        { threadModelSelection: claudeSelection, serverSettings: { claudeIdleCompaction: "off" } },
        stale,
      );
      expect(off.compactBeforeSend).toBeUndefined();
      const kept = await sendAfterReading(
        {
          threadModelSelection: claudeSelection,
          serverSettings: { claudeIdleCompactionKeptThreadIds: ["thread-1"] },
        },
        stale,
      );
      expect(kept.compactBeforeSend).toBeUndefined();
    });

    it("is not compacted on other providers", async () => {
      const request = await sendAfterReading({}, stale);
      expect(request.compactBeforeSend).toBeUndefined();
    });
  });

  it("continues multiple Agent turns from the server without a mounted chat view", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-agent-1");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-agent-first-turn"),
        threadId,
        message: {
          messageId: asMessageId("user-message-agent-first-turn"),
          role: "user",
          text: "Work autonomously.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.projectionTurns.deletePendingTurnStart({
        threadId,
        messageId: asMessageId("user-message-agent-first-turn"),
      }),
    );
    await Effect.runPromise(
      harness.projectionTurns.upsertByTurnId({
        threadId,
        turnId,
        pendingMessageId: asMessageId("user-message-agent-first-turn"),
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        state: "running",
        requestedAt: now,
        startedAt: "2026-01-01T00:00:01.000Z",
        completedAt: null,
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-agent-next-model"),
        threadId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-assistant-delta"),
        threadId,
        messageId: asMessageId("assistant-message-agent-1"),
        delta: "Finished one phase and continuing.",
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-assistant-complete"),
        threadId,
        messageId: asMessageId("assistant-message-agent-1"),
        turnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    await waitFor(async () =>
      Option.isSome(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: turnId,
            kind: "agent-continuation",
          }),
        ),
      ),
    );
    await waitFor(async () => {
      if (harness.sendTurn.mock.calls.length === 2) return true;
      const work = Option.getOrUndefined(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: turnId,
            kind: "agent-continuation",
          }),
        ),
      );
      if (work?.state === "cancelled" || work?.state === "sleeping") {
        throw new Error(`Agent continuation became ${work.state}: ${work.blockedReason ?? ""}`);
      }
      return false;
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId,
      input: AGENT_CONTINUE_PROMPT,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
    });
    let readModel = await harness.readModel();
    let thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.at(-1)).toMatchObject({
      role: "user",
      text: AGENT_CONTINUE_PROMPT,
      inputOrigin: "agent-loop",
    });

    const continuationTurnId = asTurnId("turn-agent-2");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-continuation-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: continuationTurnId,
          lastError: null,
          updatedAt: "2099-01-01T00:00:05.000Z",
        },
        createdAt: "2099-01-01T00:00:05.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-continuation-assistant-delta"),
        threadId,
        messageId: asMessageId("assistant-message-agent-2"),
        delta: "The next autonomous phase is complete; more work remains.",
        turnId: continuationTurnId,
        createdAt: "2099-01-01T00:00:06.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-continuation-assistant-complete"),
        threadId,
        messageId: asMessageId("assistant-message-agent-2"),
        turnId: continuationTurnId,
        createdAt: "2099-01-01T00:00:07.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-continuation-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2099-01-01T00:00:08.000Z",
        },
        createdAt: "2099-01-01T00:00:08.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    expect(harness.sendTurn.mock.calls[2]?.[0]).toMatchObject({
      threadId,
      input: AGENT_CONTINUE_PROMPT,
    });
    readModel = await harness.readModel();
    thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(
      thread?.messages.filter(
        (message) => message.role === "user" && message.inputOrigin === "agent-loop",
      ),
    ).toHaveLength(2);
  });

  it.each([
    [undefined, "Solla Code restarted before this task finished."],
    [
      { at: "2026-01-01T00:00:00.000Z", availableMemoryBytes: 2 * 1024 ** 3 },
      "Solla Code restarted before this task finished. Solla Code's server ran out of memory. At the last reading, Windows could give programs 2.00 GB more.",
    ],
  ])("settles the background tasks a previous process left running", async (exit, summary) => {
    const harness = await createHarness({
      startReactor: false,
      ...(exit ? { outOfMemoryExit: exit } : {}),
    });
    const threadId = ThreadId.make("thread-1");
    // The reactor was built above; anything reported before that belongs to
    // the process a restart replaced.
    const nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe());
    const beforeBoot = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 10 * 60_000));
    const afterBoot = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 60_000));
    const startTask = (taskId: string, createdAt: string) =>
      harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`cmd-task-started-${taskId}`),
        threadId,
        activity: {
          id: EventId.make(`activity-task-started-${taskId}`),
          tone: "info",
          kind: "task.started",
          summary: "local_agent task started",
          payload: { taskId, taskType: "local_agent" },
          turnId: null,
          createdAt,
        },
        createdAt,
      });
    await startTask("task-orphaned", beforeBoot);
    await startTask("task-current", afterBoot);

    await harness.startReactor();
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const settled = thread?.activities.filter((activity) => activity.kind === "task.completed");
    expect(settled?.map((activity) => activity.payload)).toEqual([
      {
        taskId: "task-orphaned",
        status: "stopped",
        summary,
      },
    ]);
  });

  describe("background tasks whose process may have outlived a restart", () => {
    const threadId = ThreadId.make("thread-1");
    const startedMs = Date.parse("2026-01-01T00:00:00.000Z");
    const recorded = (taskId: string, pid: number) => ({
      threadId,
      taskId,
      processes: `[[{"pid":${pid},"startedAtMs":${startedMs}}]]`,
    });

    /** Starts the tasks before the restart, then the reactor of the server after it. */
    const restartWith = async (
      taskProcesses: NonNullable<Parameters<typeof createHarness>[0]>["taskProcesses"],
      tasks: ReadonlyArray<{ readonly taskId: string; readonly detail: string }>,
      outOfMemoryExit?: ServerOutOfMemoryExit,
    ) => {
      const harness = await createHarness({
        startReactor: false,
        ...(outOfMemoryExit === undefined ? {} : { outOfMemoryExit }),
        ...(taskProcesses === undefined ? {} : { taskProcesses }),
      });
      const createdAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(DateTime.nowUnsafe()) - 10 * 60_000),
      );
      for (const { taskId, detail } of tasks) {
        await harness.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`cmd-started-${taskId}`),
          threadId,
          activity: {
            id: EventId.make(`activity-started-${taskId}`),
            tone: "info",
            kind: "task.started",
            summary: "local_bash task started",
            payload: { taskId, taskType: "local_bash", detail },
            turnId: null,
            createdAt,
          },
          createdAt,
        });
      }
      await harness.startReactor();
      await harness.drain();
      const activities = async () =>
        (await harness.readModel()).threads.find((entry) => entry.id === threadId)!.activities;
      return { harness, activities };
    };

    it("tells the chat once which tasks still run, and never calls those finished", async () => {
      const { harness, activities } = await restartWith(
        {
          recorded: [recorded("task-serve", 4321), recorded("task-build", 5000)],
          running: [
            { pid: 4321, parentPid: 1, startedAtMs: startedMs },
            // The build has gone, and its number belongs to something newer.
            { pid: 5000, parentPid: 1, startedAtMs: startedMs + 3_600_000 },
          ],
        },
        [
          { taskId: "task-serve", detail: "Serve the preview" },
          { taskId: "task-build", detail: "Build the site" },
          { taskId: "task-lint", detail: "Lint" },
        ],
      );

      const shown = await activities();
      expect(
        shown
          .filter((activity) => activity.kind === "task.completed")
          .map((activity) => activity.payload as { readonly taskId: string })
          // Written in the same millisecond, so their order is not fixed.
          .toSorted((left, right) => left.taskId.localeCompare(right.taskId)),
      ).toEqual([
        {
          taskId: "task-build",
          status: "stopped",
          summary: "Solla Code restarted before this task finished.",
        },
        {
          taskId: "task-lint",
          status: "stopped",
          summary: "Solla Code restarted and can't confirm whether this task is still running.",
        },
      ]);
      const notices = shown.filter((activity) => activity.kind === "background-tasks.restarted");
      expect(notices.map(({ summary, payload }) => ({ summary, payload }))).toEqual([
        {
          summary: "Solla Code restarted. Still running: Serve the preview (process 4321)",
          payload: {
            detail: [
              "- Serve the preview: still running as process 4321.",
              "- Lint: can't be confirmed; it may or may not still be running.",
              "- Build the site: no longer running; its result was not captured.",
            ].join("\n"),
          },
        },
      ]);
      // Telling the chat is not a turn: nothing is sent until someone writes.
      expect(harness.sendTurn).not.toHaveBeenCalled();
    });

    it("says once that the server ran out of memory, and on each task it closes", async () => {
      const reason =
        "Solla Code's server ran out of memory. At the last reading, Windows could give programs 2.00 GB more.";
      const { activities } = await restartWith(
        {
          recorded: [recorded("task-serve", 4321), recorded("task-build", 5000)],
          running: [{ pid: 4321, parentPid: 1, startedAtMs: startedMs }],
        },
        [
          { taskId: "task-serve", detail: "Serve the preview" },
          { taskId: "task-build", detail: "Build the site" },
          { taskId: "task-lint", detail: "Lint" },
        ],
        { at: "2026-01-01T00:00:00.000Z", availableMemoryBytes: 2 * 1024 ** 3 },
      );

      const shown = await activities();
      // The preview still runs, so it is not among the closed tasks.
      expect(
        shown
          .filter((activity) => activity.kind === "task.completed")
          .map((activity) => activity.payload as { readonly taskId: string })
          .toSorted((left, right) => left.taskId.localeCompare(right.taskId)),
      ).toEqual([
        {
          taskId: "task-build",
          status: "stopped",
          summary: `Solla Code restarted before this task finished. ${reason}`,
        },
        {
          taskId: "task-lint",
          status: "stopped",
          summary: `Solla Code restarted and can't confirm whether this task is still running. ${reason}`,
        },
      ]);
      const notices = shown.filter((activity) => activity.kind === "background-tasks.restarted");
      expect(notices.map(({ summary, payload }) => ({ summary, payload }))).toEqual([
        {
          summary: "Solla Code restarted. Still running: Serve the preview (process 4321)",
          payload: {
            detail: [
              reason,
              "",
              "- Serve the preview: still running as process 4321.",
              "- Lint: can't be confirmed; it may or may not still be running.",
              "- Build the site: no longer running; its result was not captured.",
            ].join("\n"),
          },
        },
      ]);
    });

    it("refuses to stop a task it can't end, and says which process it is", async () => {
      const { harness, activities } = await restartWith(
        {
          recorded: [recorded("task-serve", 4321)],
          running: [{ pid: 4321, parentPid: 1, startedAtMs: startedMs }],
        },
        [{ taskId: "task-serve", detail: "Serve the preview" }],
      );
      await harness.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-stop-survivor"),
        threadId,
        taskId: RuntimeTaskId.make("task-serve"),
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await harness.drain();

      const shown = await activities();
      expect(harness.stopTask).not.toHaveBeenCalled();
      expect(shown.some((activity) => activity.kind === "task.completed")).toBe(false);
      expect(
        shown.find((activity) => activity.kind === "provider.task.stop.failed")?.payload,
      ).toMatchObject({ detail: expect.stringContaining("still running as process 4321") });
    });

    it("says nothing to a chat without background tasks", async () => {
      const { activities } = await restartWith({ recorded: [], running: [] }, []);
      expect(await activities()).toEqual([]);
    });
  });

  it("cancels persisted browser cleanup when its source turn signed off", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-browser-cleanup-source-stopped");
    const sourceMessageId = asMessageId("user-browser-cleanup-source-stopped");
    const assistantMessageId = asMessageId("assistant-browser-cleanup-source-stopped");
    const cleanupMessageId = asMessageId(`browser-tab-cleanup-message:${threadId}:${sourceTurnId}`);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-browser-cleanup-source-agent-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-browser-cleanup-source-turn"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Complete the requested work and stop.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-browser-cleanup-source-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-browser-cleanup-source-assistant-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: "Everything requested is complete.\n\nAGENT_STOP",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-browser-cleanup-source-assistant-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-browser-cleanup-source-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    // Model the crash-window backstop directly: the cleanup turn was already
    // persisted before the stop marker won ingestion's planning race.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-browser-cleanup-persisted-before-stop"),
        threadId,
        message: {
          messageId: cleanupMessageId,
          role: "user",
          text: "Browser tab check: close tabs you no longer need.",
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.startReactor();

    const cleanupSourceTurnId = activeTurnWorkSourceId(cleanupMessageId);
    await waitFor(async () => {
      const cleanup = await harness.obligationByKey({
        threadId,
        sourceTurnId: cleanupSourceTurnId,
        kind: "active-turn-recovery",
      });
      return cleanup?.state === "cancelled";
    });

    const cleanup = await harness.obligationByKey({
      threadId,
      sourceTurnId: cleanupSourceTurnId,
      kind: "active-turn-recovery",
    });
    expect(cleanup?.blockedReason).toContain("signed off with Agent stop");
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  /**
   * A thread whose newest assistant message ended the Agent loop, with one
   * message queued behind it that was never delivered. Signing off ends the
   * agent's own loop; it does not un-send work already waiting.
   */
  const signedOffThreadWithQueuedMessage = async (options: {
    readonly slug: string;
    readonly queuedMessageId: MessageId;
    readonly queuedText: string;
    readonly queuedInputOrigin?: "agent-loop" | undefined;
  }) => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId(`turn-${options.slug}`);
    const sourceMessageId = asMessageId(`user-${options.slug}`);
    const assistantMessageId = asMessageId(`assistant-${options.slug}`);
    const session = (status: "running" | "ready", activeTurnId: TurnId | null) => ({
      threadId,
      status,
      providerName: "codex" as const,
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "approval-required" as const,
      activeTurnId,
      lastError: null,
      updatedAt: "2026-01-01T00:00:01.000Z",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(`cmd-${options.slug}-agent-mode`),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-${options.slug}-source-turn`),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Do the work and stop when you are blocked.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-${options.slug}-running`),
        threadId,
        session: session("running", sourceTurnId),
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`cmd-${options.slug}-assistant-delta`),
        threadId,
        messageId: assistantMessageId,
        delta: "Blocked on you, so I have stopped.\n\nAGENT_STOP",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make(`cmd-${options.slug}-assistant-complete`),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-${options.slug}-ready`),
        threadId,
        session: session("ready", null),
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-${options.slug}-queued`),
        threadId,
        message: {
          messageId: options.queuedMessageId,
          role: "user",
          text: options.queuedText,
          ...(options.queuedInputOrigin === undefined
            ? {}
            : { inputOrigin: options.queuedInputOrigin }),
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.startReactor();
    return { harness, threadId };
  };

  it("delivers a message sent while the agent was signing off", async () => {
    // Typed at 00:08:34 while the running turn signed off at 00:08:36: the
    // sign-off was newer than the message, so the gate cancelled the message's
    // own delivery and it sat queued forever (thread 66e462cc, 2026-08-29).
    const queuedMessageId = asMessageId("user-typed-during-signoff");
    const { harness, threadId } = await signedOffThreadWithQueuedMessage({
      slug: "typed-during-signoff",
      queuedMessageId,
      queuedText: "Also, all threads vanished on the Mac.",
    });

    const deliveryKey = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(queuedMessageId),
      kind: "active-turn-recovery" as const,
    };
    const readDelivery = () => harness.obligationByKey(deliveryKey);
    // A typed send is a direct steer candidate, so the provider call happens
    // off this obligation; what matters here is that the delivery settles
    // rather than being retired by the sign-off.
    await waitFor(async () => (await readDelivery())?.state === "completed");

    const delivery = await readDelivery();
    expect(delivery?.state).toBe("completed");
    expect(delivery?.blockedReason).toBeNull();
  });

  it("delivers a resolved blocker to the thread that stopped for it", async () => {
    // The blocker is why the agent signed off, so this notice always arrives
    // into a signed-off thread. Suppressing it stranded the work it unparks
    // (thread ce4c14c6, queued 20:58:57, cancelled 273ms later).
    const queuedMessageId = asMessageId(
      `${BLOCKER_RESOLUTION_MESSAGE_ID_PREFIX}0f0d2c5e-8f4a-4d9a-9f2c-3a1b6d7e8c90`,
    );
    const { harness, threadId } = await signedOffThreadWithQueuedMessage({
      slug: "blocker-resolved",
      queuedMessageId,
      queuedText: 'The user resolved the request "Sign in to work Gmail".',
      queuedInputOrigin: "agent-loop",
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    const delivery = await Effect.runPromise(
      harness.threadWorkObligations
        .getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(queuedMessageId),
          kind: "active-turn-recovery",
        })
        .pipe(Effect.map(Option.getOrUndefined)),
    );
    expect(delivery?.state).not.toBe("cancelled");
  });

  it("delivers persisted held messages one real send at a time, in order, after restart", async () => {
    const threadId = ThreadId.make("thread-1");
    let sends = 0;
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () =>
        Effect.sync(() => {
          sends += 1;
          return { threadId, turnId: TurnId.make(`held-turn-${sends}`) };
        }),
    });
    for (const [id, text] of [
      ["one", "First client message"],
      ["two", "Second client message"],
      ["removed", "Cancelled message"],
    ] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`client-${id}`),
          threadId,
          message: {
            messageId: MessageId.make(`held-user-message:${id}`),
            role: "user",
            text,
            attachments: [
              {
                type: "image",
                id: `image-${id}`,
                name: `${id}.png`,
                mimeType: "image/png",
                sizeBytes: 4,
              },
            ],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: `2026-09-06T17:00:0${id === "one" ? "0" : id === "two" ? "1" : "2"}.000Z`,
        }),
      );
    }
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.remove",
        commandId: CommandId.make("remove-third"),
        threadId,
        messageId: MessageId.make("held-user-message:removed"),
        createdAt: "2026-09-06T17:00:03.000Z",
      }),
    );
    const before = await harness.readModel();
    expect(
      before.threads
        .find((thread) => thread.id === threadId)
        ?.messages.filter((message) => message.id.startsWith("held-user-message:")),
    ).toHaveLength(3);
    expect(harness.sendTurn).not.toHaveBeenCalled();
    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    const requests = harness.sendTurn.mock.calls.map(
      (call) => call[0] as { input: string; attachments?: readonly { id: string }[] },
    );
    // Each queued message goes out as its own ordinary send, oldest first,
    // carrying only its own attachments — never one combined blob.
    expect(requests[0]?.input).toContain("First client message");
    expect(requests[0]?.input).not.toContain("Second client message");
    expect(requests[0]?.attachments?.map((attachment) => attachment.id)).toEqual(["image-one"]);
    expect(requests[1]?.input).toContain("Second client message");
    expect(requests[1]?.attachments?.map((attachment) => attachment.id)).toEqual(["image-two"]);
    expect(requests.every((request) => !request.input.includes("Cancelled message"))).toBe(true);
    expect(harness.sendTurn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { hasTask: false, liveSteering: "native", switchesProvider: false, cleanup: false },
    { hasTask: true, liveSteering: "native", switchesProvider: false, cleanup: false },
    { hasTask: true, liveSteering: "unsupported", switchesProvider: false, cleanup: false },
    { hasTask: true, liveSteering: "native", switchesProvider: true, cleanup: false },
    { hasTask: false, liveSteering: "native", switchesProvider: false, cleanup: true },
    { hasTask: true, liveSteering: "native", switchesProvider: false, cleanup: true },
  ] as const)(
    "handles held input during resume ($liveSteering, task: $hasTask, switch: $switchesProvider, cleanup: $cleanup)",
    async ({ hasTask, liveSteering, switchesProvider, cleanup }) => {
      const threadId = ThreadId.make("thread-1");
      const turnId = TurnId.make("supervised-resume-turn");
      const messageId = MessageId.make(
        cleanup
          ? "held-user-message:project-storage-cleanup:batch:thread-1"
          : switchesProvider
            ? "held-user-message:background:selection:switch"
            : "held-user-message:supervised",
      );
      const now = "2026-09-06T17:00:00.000Z";
      const harness = await createHarness({
        startReactor: false,
        liveSteering,
        sendTurnEffect: () => Effect.succeed({ threadId, turnId }),
      });
      vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
      await Effect.runPromise(
        harness.threadWorkObligations.insert({
          obligationId: "executing-resume-owner",
          threadId,
          sourceTurnId: turnId,
          kind: "startup-resume",
          state: "executing",
          providerInstanceId: ProviderInstanceId.make("codex"),
          attempt: 1,
          nextAttemptAt: null,
          claimedAt: now,
          leaseExpiresAt: "2099-01-01T00:00:00.000Z",
          blockedReason: "native synthetic dispatch admitted",
          createdAt: now,
          updatedAt: now,
        }),
      );
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        activeTurnId: turnId,
        cwd: "/tmp",
        runtimeMode: "approval-required",
        createdAt: now,
        updatedAt: now,
      });
      const liveNowMs = await Effect.runPromise(Clock.currentTimeMillis);
      const liveNow = DateTime.formatIso(DateTime.makeUnsafe(liveNowMs));
      // The completion must sort strictly after the start: the gate folds the
      // activity list in order, so an equal timestamp lets the delete land
      // before the insert and the task reads as still running.
      const liveCompletedAt = DateTime.formatIso(DateTime.makeUnsafe(liveNowMs + 1_000));
      const taskEvent = (
        kind: "task.started" | "task.completed",
        suffix: string,
        metadataOnly = false,
      ) =>
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`task-${suffix}`),
          threadId,
          activity: {
            id: EventId.make(`task-${suffix}`),
            kind,
            tone: "info",
            summary: kind,
            payload: {
              taskId: "subagent:review",
              ...(metadataOnly ? { metadataOnly: true } : {}),
              taskType: "local_agent",
              status: kind === "task.completed" ? "completed" : "running",
            },
            turnId,
            // Live wall-clock, not the fixture date. Holding a queued message
            // is only justified while the task is genuinely in flight, so the
            // gate ages these out and ignores any announced before this
            // process started. A task pinned to 2026-09-06 would be a ghost by
            // both tests, which is the scenario the sibling case below covers.
            createdAt: kind === "task.completed" ? liveCompletedAt : liveNow,
          },
          createdAt: now,
        });
      await harness.startReactor();
      if (hasTask) await Effect.runPromise(taskEvent("task.started", "start"));
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("queue-supervised"),
          threadId,
          message: {
            messageId,
            role: "user",
            text: cleanup ? "Review storage used by your work." : "Please fix the avatar",
            attachments: [],
            ...(cleanup ? { inputOrigin: "agent-loop" as const } : {}),
          },
          ...(switchesProvider
            ? { modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok" } }
            : {}),
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: now,
        }),
      );
      await harness.drain();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
      if (liveSteering === "unsupported" || switchesProvider) {
        expect(harness.sendTurn).not.toHaveBeenCalled();
        await Effect.runPromise(taskEvent("task.completed", "identity-refresh", true));
        await harness.drain();
        expect(harness.interruptTurn).not.toHaveBeenCalled();
        await Effect.runPromise(taskEvent("task.completed", "complete"));
        await harness.drain();
        expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
        expect(harness.stopSession).toHaveBeenCalledTimes(switchesProvider ? 1 : 0);
        return;
      }
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        liveSteerTarget: { activeTurnId: turnId },
      });
      if (cleanup) {
        const model = await harness.readModel();
        expect(model.threads.find((thread) => thread.id === threadId)?.activities).toContainEqual(
          expect.objectContaining({
            kind: "provider.queue.promoted",
            payload: expect.objectContaining({ messageIds: [messageId] }),
          }),
        );
      }
      const owner = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: turnId,
            kind: "startup-resume",
          }),
        ),
      );
      expect(owner.state).toBe("executing");
      await Effect.runPromise(taskEvent("task.completed", "duplicate"));
      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    },
  );

  it("delivers a queued message held up by a background task that never finished", async () => {
    // `task.started` is durable; `task.completed` is not guaranteed. An app
    // update or restart mid-task, a provider process that dies, a failover or
    // a stall watchdog reaping the CLI all leave the start on the thread with
    // no completion behind it. The gate used to ask the raw
    // `outstandingBackgroundTasks`, which counts exactly that as work in
    // flight forever, and its early return is silent -- no error, no activity,
    // no retry. The message just reads "Queued" against a completely idle
    // thread. Observed 2026-09-14 on thread 3112ffe4, carrying eight such
    // ghosts, whose queued messages "never reached Muse" until 862 later
    // activities pushed the newest one out of the 200-row activity window and
    // the thread silently healed itself -- which is also why this reads as
    // random rather than reproducible.
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("ghost-task-turn");
    const messageId = MessageId.make("held-user-message:after-ghost");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId }),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await Effect.runPromise(
      harness.threadWorkObligations.insert({
        obligationId: "ghost-resume-owner",
        threadId,
        sourceTurnId: turnId,
        kind: "startup-resume",
        state: "executing",
        providerInstanceId: ProviderInstanceId.make("codex"),
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        blockedReason: "native synthetic dispatch admitted",
        createdAt: now,
        updatedAt: now,
      }),
    );
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: turnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    // Announced before this process existed, and never completed. Nothing can
    // ever emit its completion: the process that owned it is gone.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("ghost-task-start"),
        threadId,
        activity: {
          id: EventId.make("ghost-task-start"),
          kind: "task.started",
          tone: "info",
          summary: "task.started",
          payload: { taskId: "orphaned-build", taskType: "local_bash", status: "running" },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      }),
    );
    await harness.startReactor();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("queued-behind-ghost"),
        threadId,
        message: { messageId, role: "user", text: "Please fix the avatar", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    await harness.drain();
    // No `task.completed` is ever dispatched. The message still goes.
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const sent = harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined;
    expect(sent?.input).toContain("Please fix the avatar");
  });

  it("never re-releases a queued message that Stop parked", async () => {
    // The queue panel keeps a Stop-parked message visible on purpose, so the
    // person can re-send it by hand. That PRESENTATION state must not read as
    // schedulable work. It used to: the release loop re-dispatched the parked
    // message on every later turn, and because its parked context still names
    // the provider it was composed under, the steer path read the mismatch as
    // a provider switch and took the turn-replacement branch -- interrupt +
    // stopSession against the turn the person had just started. Nothing ran in
    // its place, because the obligation behind it was already terminal.
    // Observed 2026-09-12 on a real thread: one message stopped at 00:53 tore
    // down the next thirteen turns under three different providers, and read
    // as "the agent is frozen, I can't make any changes".
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("supervised-resume-turn");
    const messageId = MessageId.make("held-user-message:stopped");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId }),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await Effect.runPromise(
      harness.threadWorkObligations.insert({
        obligationId: "executing-resume-owner",
        threadId,
        sourceTurnId: turnId,
        kind: "startup-resume",
        state: "executing",
        providerInstanceId: ProviderInstanceId.make("codex"),
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        blockedReason: "native synthetic dispatch admitted",
        createdAt: now,
        updatedAt: now,
      }),
    );
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: turnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    const taskEvent = (kind: "task.started" | "task.completed", suffix: string) =>
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`task-${suffix}`),
        threadId,
        activity: {
          id: EventId.make(`task-${suffix}`),
          kind,
          tone: "info",
          summary: kind,
          payload: {
            taskId: "build",
            taskType: "local_bash",
            status: kind === "task.completed" ? "completed" : "running",
          },
          turnId,
          createdAt: kind === "task.completed" ? "2026-09-06T17:00:01.000Z" : now,
        },
        createdAt: now,
      });
    await Effect.runPromise(taskEvent("task.started", "start"));
    await harness.startReactor();
    // Composed against a DIFFERENT provider than the one now live: this is what
    // turns a stale release into a turn teardown.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("queue-stopped"),
        threadId,
        message: { messageId, role: "user", text: "Please fix the avatar", attachments: [] },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "test-model",
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    await harness.drain();
    // Stop parks the delivery: terminal as scheduler work, still the person's
    // message in the panel.
    const parked = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: parked.obligationId,
          expectedState: parked.state,
          expectedAttempt: parked.attempt,
          state: "cancelled",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: STOPPED_BEFORE_SEND_REASON,
          updatedAt: now,
        }),
      ),
    ).toBe(true);
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();
    harness.sendTurn.mockClear();
    // The exact trigger that used to re-release it, twice over.
    await Effect.runPromise(taskEvent("task.completed", "complete"));
    await harness.drain();
    await Effect.runPromise(taskEvent("task.completed", "complete-again"));
    await harness.drain();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  /**
   * The second half of the 2026-09-12 tear-down. A queued message keeps the
   * provider it was composed under; if the thread has since moved to another
   * provider, releasing it unchanged reads as a provider switch and takes the
   * turn-replacement branch -- interrupt + stopSession against the turn the
   * person just started. The message asked for its words to be delivered,
   * not for the thread to change provider, so it follows the thread.
   */
  it("releases a queued message onto the thread's current provider instead of replacing the turn", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:composed-under-muse");
    const liveTurnId = TurnId.make("live-claude-turn");
    const now = "2026-09-12T00:53:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: liveTurnId }),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    // The thread runs on Claude, mid-turn.
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: liveTurnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-live-claude-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: liveTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await harness.startReactor();
    // A message composed while the thread was on Muse, parked behind the turn.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-held-under-muse"),
        threadId,
        message: { messageId, role: "user", text: "Also fix the footer", attachments: [] },
        modelSelection: {
          instanceId: ProviderInstanceId.make("muse"),
          model: "muse-spark-1.3-contributor",
          options: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    await harness.drain();
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();
    harness.sendTurn.mockClear();
    // The release trigger: the running session is (re)announced.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-live-claude-session-again"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: liveTurnId,
          lastError: null,
          updatedAt: "2026-09-12T00:53:01.000Z",
        },
        createdAt: "2026-09-12T00:53:01.000Z",
      }),
    );
    await harness.drain();
    // The turn the person is watching survives...
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
    // ...and the words join it on the provider actually running.
    const steer = harness.sendTurn.mock.calls.find(
      (call) =>
        (call[0] as { liveSteerTarget?: { activeTurnId?: string } }).liveSteerTarget
          ?.activeTurnId === liveTurnId,
    );
    expect(steer).toBeDefined();
    const request = steer?.[0] as { input: string; modelSelection?: { instanceId: string } };
    expect(request.input).toContain("Also fix the footer");
    expect(request.modelSelection?.instanceId ?? "claudeAgent").toBe("claudeAgent");
  });

  it.each([
    { label: "steers a queued user message into a live turn", cleanup: false },
    { label: "project storage cleanup waits for a live turn", cleanup: true },
  ])("$label", async ({ cleanup }) => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make(
      cleanup
        ? "held-user-message:project-storage-cleanup:batch:thread-1"
        : "held-user-message:steer",
    );
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: TurnId.make("live-agent-turn") }),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("held-steer"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "The avatar is vibrating",
          attachments: [],
          ...(cleanup ? { inputOrigin: "agent-loop" as const } : {}),
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.sendTurn.mockClear();
    // Another turn — an agent loop's — is running on the thread the whole time.
    harness.runtimeSessions.push({
      sessionId: "live-session",
      threadId,
      provider: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: TurnId.make("live-agent-turn"),
      cwd: "/tmp",
    } as never);
    const row = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    const claimed = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.claim({
          obligationId: row.obligationId,
          now,
          leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        }),
      ),
    );
    await Effect.runPromise(
      harness.threadWorkObligations.transition({
        obligationId: row.obligationId,
        expectedState: "claimed",
        expectedAttempt: claimed.attempt,
        state: "executing",
        nextAttemptAt: null,
        claimedAt: now,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        blockedReason: null,
        updatedAt: now,
      }),
    );
    const outcome = await Effect.runPromise(
      handlers.get("active-turn-recovery")!({ ...claimed, state: "executing" }),
    );
    if (cleanup) {
      expect(outcome.state).toBe("sleeping");
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
      return;
    }
    expect(outcome.state).toBe("completed");
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as {
      input: string;
      liveSteerTarget?: { activeTurnId: string };
    };
    expect(request.input).toContain("The avatar is vibrating");
    expect(request.liveSteerTarget?.activeTurnId).toBe("live-agent-turn");
    const model = await harness.readModel();
    const activities = model.threads.find((thread) => thread.id === threadId)!.activities;
    expect(
      activities.some(
        (activity) =>
          activity.kind === "provider.queue.promoted" &&
          ((activity.payload as { messageIds?: string[] }).messageIds ?? []).includes(messageId),
      ),
    ).toBe(true);
    // Clients hear about the hand-off before the send, so the queue panel stops
    // offering Cancel for a message the server can no longer take back.
    const handoff = activities.findIndex(
      (activity) =>
        activity.kind === "provider.queue.steered" &&
        ((activity.payload as { messageIds?: string[] }).messageIds ?? []).includes(messageId),
    );
    const promoted = activities.findIndex(
      (activity) => activity.kind === "provider.queue.promoted",
    );
    expect(handoff).toBeGreaterThanOrEqual(0);
    expect(handoff).toBeLessThan(promoted);
  });

  // 2026-11-13, Windows thread 3a0a1937: Claude started a turn on its own the
  // millisecond the previous one ended, the projection bound it to a queued
  // message's turn slot, and the delivery handler supervised that turn as the
  // message's own and retired it `completed` without ever sending the text.
  const claimHeldDeliveryWithForeignBoundTurn = async (input: {
    readonly messageId: MessageId;
    readonly text: string;
    readonly boundTurnState: "running" | "completed";
  }) => {
    const threadId = ThreadId.make("thread-1");
    const now = "2026-11-13T19:50:13.000Z";
    const boundTurnId = TurnId.make("provider-started-turn");
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: TurnId.make("delivered-turn") }),
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("held-foreign-bound"),
      threadId,
      message: { messageId: input.messageId, role: "user", text: input.text, attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    await harness.upsertTurn({
      threadId,
      turnId: boundTurnId,
      pendingMessageId: input.messageId,
      sourceProposedPlanThreadId: null,
      sourceProposedPlanId: null,
      assistantMessageId: null,
      state: input.boundTurnState,
      requestedAt: now,
      startedAt: now,
      completedAt: input.boundTurnState === "completed" ? "2026-11-13T20:15:26.000Z" : null,
      checkpointTurnCount: null,
      checkpointRef: null,
      checkpointStatus: null,
      checkpointFiles: [],
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.sendTurn.mockClear();
    if (input.boundTurnState === "running") {
      harness.runtimeSessions.push({
        sessionId: "live-session",
        threadId,
        provider: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        status: "running",
        activeTurnId: boundTurnId,
        cwd: "/tmp",
      } as never);
    }
    const row = (await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(input.messageId),
      kind: "active-turn-recovery",
    }))!;
    const claimed = (await harness.claimObligation({
      obligationId: row.obligationId,
      now,
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
    }))!;
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: "claimed",
      expectedAttempt: claimed.attempt,
      state: "executing",
      nextAttemptAt: null,
      claimedAt: now,
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      blockedReason: null,
      updatedAt: now,
    });
    const outcome = await harness.attemptWork(
      handlers.get("active-turn-recovery")!({ ...claimed, state: "executing" }),
    );
    return { harness, outcome, threadId, boundTurnId };
  };

  it("sends a queued message whose turn slot a finished provider-started turn took", async () => {
    const messageId = MessageId.make("held-user-message:slot-taken-finished");
    const { harness, outcome } = await claimHeldDeliveryWithForeignBoundTurn({
      messageId,
      text: "Audit the sliders",
      boundTurnState: "completed",
    });
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as { input: string };
    expect(request.input).toContain("Audit the sliders");
    expect(outcome.state).toBe("completed");
  });

  it("steers a queued message into a running provider-started turn that took its slot", async () => {
    const messageId = MessageId.make("held-user-message:slot-taken-running");
    const { harness, outcome, boundTurnId } = await claimHeldDeliveryWithForeignBoundTurn({
      messageId,
      text: "Audit the sliders",
      boundTurnState: "running",
    });
    expect(outcome.state).toBe("completed");
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as {
      input: string;
      liveSteerTarget?: { activeTurnId: string };
    };
    expect(request.input).toContain("Audit the sliders");
    expect(request.liveSteerTarget?.activeTurnId).toBe(boundTurnId);
  }, 20_000);

  it("sends now a queued message whose delivery was retired without a receipt", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:retired-unsent");
    const now = "2026-11-13T19:50:13.000Z";
    const harness = await createHarness({ startReactor: false });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("retired-unsent-start"),
      threadId,
      message: { messageId, role: "user", text: "Retired but never sent", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const row = (await harness.obligationByKey(key))!;
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: row.state,
      expectedAttempt: row.attempt,
      state: "completed",
      nextAttemptAt: null,
      claimedAt: null,
      leaseExpiresAt: null,
      blockedReason: null,
      updatedAt: now,
    });
    await harness.startReactor();
    await harness.drain();
    harness.sendTurn.mockClear();
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("retired-unsent-send-now"),
      threadId,
      messageId,
      createdAt: "2026-11-13T21:49:11.000Z",
    });
    await harness.drain();
    await vi.waitFor(() => {
      expect(
        harness.sendTurn.mock.calls.some((call) =>
          String((call[0] as { input?: string }).input ?? "").includes("Retired but never sent"),
        ),
      ).toBe(true);
    });
  });

  it("does not send now a retired queued message that has a delivery receipt", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:retired-delivered");
    const now = DateTime.formatIso(DateTime.nowUnsafe());
    const harness = await createHarness({ startReactor: false });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("retired-delivered-start"),
      threadId,
      message: { messageId, role: "user", text: "Already delivered", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const row = (await harness.obligationByKey(key))!;
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: row.state,
      expectedAttempt: row.attempt,
      state: "completed",
      nextAttemptAt: null,
      claimedAt: null,
      leaseExpiresAt: null,
      blockedReason: null,
      updatedAt: now,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("retired-delivered-receipt"),
      threadId,
      activity: {
        id: EventId.make("retired-delivered-receipt"),
        kind: "message.delivered",
        tone: "info",
        summary: "Delivered",
        payload: { messageId },
        turnId: TurnId.make("delivered-turn"),
        createdAt: now,
      },
      createdAt: now,
    });
    await harness.startReactor();
    await harness.drain();
    harness.sendTurn.mockClear();
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("retired-delivered-send-now"),
      threadId,
      messageId,
      createdAt: now,
    });
    await harness.drain();
    const after = (await harness.obligationByKey(key))!;
    expect(after.state).toBe("completed");
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("leaves an executing held message alone when its own session announces running before receipt", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("held-user-message:starting");
    const turnId = asTurnId("starting-held-turn");
    const now = "2026-01-01T00:00:01.000Z";
    const harness = await createHarness({ startReactor: false, liveSteering: "unsupported" });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("start-held"),
      threadId,
      message: { messageId, role: "user", text: "Continue", attachments: [] },
      interactionMode: "default",
      runtimeMode: "approval-required",
      createdAt: now,
    });
    const row = await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery",
    });
    if (!row) throw new Error("Missing held delivery");
    const leaseExpiresAt = "2099-01-01T00:00:00.000Z";
    const claimed = await harness.claimObligation({
      obligationId: row.obligationId,
      now,
      leaseExpiresAt,
    });
    if (!claimed) throw new Error("Could not claim held delivery");
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: "claimed",
      expectedAttempt: claimed.attempt,
      state: "executing",
      claimedAt: now,
      leaseExpiresAt,
      updatedAt: now,
      nextAttemptAt: null,
      blockedReason: null,
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("held-is-running"),
      threadId,
      session: {
        threadId,
        status: "running",
        activeTurnId: turnId,
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.drain();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("does not interrupt a startup resume when its queued event sees the already running recovery turn", async () => {
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("interrupted-before-restart");
    const activeTurnId = asTurnId("newly-started-recovery");
    const ids = startupAutoResumeIds({ threadId, incompleteTurnId: sourceTurnId });
    const harness = await createHarness({ startReactor: false, liveSteering: "unsupported" });
    // Keep the real scheduler out of this event-lane regression. Its already
    // executing startup lease and native turn reproduce the observed ordering.
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId,
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
      cwd: "/tmp/provider-project",
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    await Effect.runPromise(
      harness.threadWorkObligations.insert({
        obligationId: threadWorkObligationId({ threadId, sourceTurnId, kind: "startup-resume" }),
        threadId,
        sourceTurnId,
        kind: "startup-resume",
        state: "executing",
        providerInstanceId: ProviderInstanceId.make("codex"),
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: "2026-01-01T00:00:01.000Z",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
        blockedReason: null,
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: ids.commandId,
        threadId,
        message: { messageId: ids.messageId, role: "user", text: RESUME_PROMPT, attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    expect(harness.runtimeSessions[0]?.activeTurnId).toBe(activeTurnId);
    const work = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({ threadId, sourceTurnId, kind: "startup-resume" }),
      ),
    );
    expect(work.state).toBe("executing");
  });

  it("leaves a turn that cannot be steered running when texting is toggled", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("texting-disabled:agent-1:flip-1");
    const activeTurnId = asTurnId("live-no-steer-turn");
    const now = "2026-01-01T00:00:01.000Z";
    const harness = await createHarness({ startReactor: false, liveSteering: "unsupported" });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId,
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
      cwd: "/tmp/provider-project",
      createdAt: now,
      updatedAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(messageId),
      threadId,
      message: {
        messageId,
        role: "user",
        text: "The user turned off texting (Messages) for you.",
        inputOrigin: "agent-loop",
        attachments: [],
      },
      runtimeMode: "approval-required",
      interactionMode: "agent",
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    await harness.drain();

    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();
    // Still waiting, so it reaches the agent once the turn is over.
    const delivery = await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery",
    });
    expect(delivery?.state).toBe("pending");
  });

  // Turning texting on or off is not news that replaces what the person asked
  // for: their message keeps its place, and the nudge waits behind it.
  it.each([
    {
      parked: "is waiting to retry",
      failure: { detail: "the provider is overloaded", failureKind: "retryable-upstream" as const },
      turnStarted: false,
      state: "sleeping" as const,
    },
    {
      parked: "is waiting for the provider to be signed in",
      failure: { detail: "Not logged in. Please run /login" },
      turnStarted: false,
      state: "blocked-authentication" as const,
    },
    {
      parked: "started a turn that is waiting to retry",
      failure: { detail: "Request timed out", failureKind: "retryable-upstream" as const },
      turnStarted: true,
      state: "sleeping" as const,
    },
  ])(
    "keeps a person's message that $parked when texting is toggled",
    async ({ failure, turnStarted, state }) => {
      const threadId = ThreadId.make("thread-1");
      const codex = ProviderInstanceId.make("codex");
      const personId = asMessageId("message-person-parked");
      const nudgeId = asMessageId("texting-enabled:agent-1:flip-1");
      const failedTurnId = asTurnId("turn-person-failed");
      const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
      let down = true;
      const harness = await createHarness({
        sendTurnEffect: (_input, _sessions, sendOptions) =>
          Effect.gen(function* () {
            yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
            if (!down) return { threadId, turnId: asTurnId("turn-after-recovery") };
            if (!turnStarted) {
              return yield* new ProviderAdapterRequestError({
                provider: "codex",
                method: "turn/start",
                ...failure,
              });
            }
            for (const status of ["running", "error"] as const) {
              yield* harness.engine
                .dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(`cmd-person-parked-${status}`),
                  threadId,
                  session: {
                    threadId,
                    status,
                    providerName: "codex",
                    providerInstanceId: codex,
                    runtimeMode: "approval-required",
                    activeTurnId: status === "running" ? failedTurnId : null,
                    lastError: status === "error" ? failure.detail : null,
                    ...(status === "error" ? { failureKind: "retryable-upstream" as const } : {}),
                    updatedAt: at(2),
                  },
                  createdAt: at(2),
                })
                .pipe(Effect.orDie);
            }
            const session = harness.runtimeSessions[0]!;
            harness.runtimeSessions[0] = { ...session, status: "error", lastError: failure.detail };
            return { threadId, turnId: failedTurnId };
          }),
      });
      const send = (messageId: MessageId, text: string, second: number, nudge: boolean) =>
        harness.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${messageId}`),
          threadId,
          message: {
            messageId,
            role: "user",
            text,
            ...(nudge ? { inputOrigin: "agent-loop" as const } : {}),
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: at(second),
        });
      const delivery = (messageId: MessageId) =>
        harness.obligationByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        });
      const sentIds = () =>
        harness.sendTurn.mock.calls.map((call) => (call[0] as ProviderSendTurnInput).messageId);

      await send(personId, "Fix the export page", 1, false);
      await waitFor(async () => (await delivery(personId))?.state === state);
      harness.sendTurn.mockClear();
      down = false;

      await send(nudgeId, "The user turned on texting (Messages) for you.", 5, true);
      await harness.drain();
      const parked = (await delivery(personId))!;
      expect(parked.state).toBe(state);
      expect(sentIds()).toEqual([]);

      // What the retry timer, or signing back in, does.
      await harness.transitionObligation({
        obligationId: parked.obligationId,
        expectedState: state,
        expectedAttempt: parked.attempt,
        state: "pending",
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        updatedAt: at(6),
      });
      await harness.wakeScheduler();

      if (turnStarted) {
        await waitFor(async () => {
          expect((await delivery(personId))?.state).not.toBe("cancelled");
          return sentIds().length > 0;
        });
        expect(sentIds()[0]).toBe(`active-turn-recovery-delivery:${threadId}:${personId}`);
        return;
      }
      await waitFor(async () => (await delivery(nudgeId))?.state === "completed");
      expect((await delivery(personId))?.state).toBe("completed");
      expect(sentIds()).toEqual([personId, nudgeId]);
    },
  );

  it("stops a live turn for a queued message when the provider cannot steer", async () => {
    // Deep Code's `--exec` has no steering channel. A correction typed mid-turn
    // used to sit behind the whole turn (live 2026-09-11: 16 minutes). The
    // reactor now stops the turn so the parked message is admitted next, while
    // leaving the native session in place for the resumed turn.
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:no-steer");
    const hostTurnId = TurnId.make("live-no-steer-turn");
    const now = "2026-09-11T00:52:56.718Z";
    const harness = await createHarness({
      startReactor: false,
      liveSteering: "unsupported",
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: hostTurnId }),
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("held-no-steer"),
      threadId,
      message: {
        messageId,
        role: "user",
        text: "Actually, change the approach",
        attachments: [],
      },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.sendTurn.mockClear();
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();
    harness.runtimeSessions.push({
      sessionId: "no-steer-session",
      threadId,
      provider: "deepcode",
      providerInstanceId: ProviderInstanceId.make("deepcode"),
      status: "running",
      activeTurnId: hostTurnId,
      cwd: "/tmp",
    } as never);
    const row = await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery",
    });
    const claimed =
      row &&
      (await harness.claimObligation({
        obligationId: row.obligationId,
        now,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      }));
    if (!row || !claimed) throw new Error("the queued message's delivery could not be claimed");
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: "claimed",
      expectedAttempt: claimed.attempt,
      state: "executing",
      nextAttemptAt: null,
      claimedAt: now,
      leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      blockedReason: null,
      updatedAt: now,
    });

    const handlerRun = harness.attemptWork(
      handlers.get("active-turn-recovery")!({ ...claimed, state: "executing" }),
    );

    // The doomed native steer is never attempted; the blocking turn is stopped
    // so the supervised wait returns and the message is redelivered next.
    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(
      harness.sendTurn.mock.calls.some(
        (call) => (call[0] as { liveSteerTarget?: unknown }).liveSteerTarget !== undefined,
      ),
    ).toBe(false);
    expect(harness.interruptTurn.mock.calls[0]?.[0] as Record<string, unknown>).toMatchObject({
      threadId,
      turnId: hostTurnId,
    });
    // A steering restart keeps the session; only a handoff or model change
    // closes it, because the next turn resumes the same native session.
    expect(harness.stopSession).not.toHaveBeenCalled();

    // End the interrupted turn so the supervisor hands the delivery back.
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-no-steer-interrupted"),
      threadId,
      session: {
        threadId,
        status: "stopped",
        providerName: "deepcode",
        providerInstanceId: ProviderInstanceId.make("deepcode"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-01-01T00:00:04.000Z",
      },
      createdAt: "2026-01-01T00:00:04.000Z",
    });
    const outcome = await handlerRun;
    expect(outcome.state).toBe("sleeping");
  });

  it("backs off when a turn it waited behind is still listed after ending", async () => {
    // Claude kept listing a synthetic turn as running after it was interrupted,
    // and refused every steer aimed at it. Each attempt saw that turn end at
    // once and came back a second later: 317 attempts in 12 minutes on
    // 2026-10-11, while the person watched "Waiting to retry".
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:behind-ended-turn");
    const staleTurnId = TurnId.make("ended-but-listed-turn");
    const now = "2026-10-11T15:40:48.124Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: (rawInput) =>
        (rawInput as ProviderSendTurnInput).liveSteerTarget === undefined
          ? Effect.succeed({ threadId, turnId: staleTurnId })
          : Effect.fail(
              new ProviderAdapterRequestError({
                provider: "claudeAgent",
                method: "turn/steer",
                detail: "no longer the active Claude turn",
              }),
            ),
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("held-behind-ended-turn"),
      threadId,
      message: { messageId, role: "user", text: "Queued while it worked", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    harness.runtimeSessions.push({
      sessionId: "stale-listing-session",
      threadId,
      provider: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: staleTurnId,
      cwd: "/tmp",
    } as never);
    // Orchestration has already seen that turn end.
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-behind-ended-turn-interrupted"),
      threadId,
      session: {
        threadId,
        status: "interrupted",
        providerName: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-10-11T15:42:12.434Z",
      },
      createdAt: "2026-10-11T15:42:12.434Z",
    });
    const row = await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery",
    });
    if (!row) throw new Error("the queued message has no delivery obligation");
    const attempt = async (blockedReason: string | null) => {
      const claimed = await harness.claimObligation({
        obligationId: row.obligationId,
        now: "2026-10-11T15:42:13.000Z",
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      });
      if (!claimed) throw new Error("the delivery obligation could not be claimed");
      const outcome = await harness.attemptWork(
        handlers.get("active-turn-recovery")!({ ...claimed, state: "executing", blockedReason }),
      );
      const finishedAt = DateTime.toEpochMillis(DateTime.nowUnsafe());
      if (outcome.state !== "sleeping") throw new Error(`expected sleeping, got ${outcome.state}`);
      // Put the row back so the next attempt can claim it again.
      await harness.transitionObligation({
        obligationId: row.obligationId,
        expectedState: "claimed",
        expectedAttempt: claimed.attempt,
        state: "pending",
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: outcome.reason ?? null,
        updatedAt: "2026-10-11T15:42:14.000Z",
      });
      return { reason: outcome.reason, waitMs: Date.parse(outcome.nextAttemptAt) - finishedAt };
    };

    // The first time, the turn may really have just ended: retry at once.
    const first = await attempt(null);
    expect(first.reason).toMatch(/^the active turn ended \(/);
    expect(first.waitMs).toBeLessThanOrEqual(2_000);
    // The same turn again means the listing is stale: stop spinning.
    const second = await attempt(first.reason ?? null);
    expect(second.waitMs).toBeGreaterThan(10_000);
  });

  it("stops a live turn instead of steering when the provider has no mid-turn channel", async () => {
    // The direct mid-turn path (the priority steer lane) must not hand a steer
    // to a provider that cannot accept one. The rejected steer left the running
    // turn's supervisor holding the thread's only active obligation, so the
    // parked delivery was never claimed and the message sat queued for the
    // whole turn. The lane now stops the turn and hands its owners back so the
    // message is delivered next on the same native session.
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-no-steer-host");
    const steerMessageId = asMessageId("held-user-message:no-steer-lane");
    const harness = await createHarness({
      liveSteering: "unsupported",
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: activeTurnId }),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-no-steer-host"),
        threadId,
        message: {
          messageId: asMessageId("message-no-steer-host"),
          role: "user",
          text: "Start the long turn.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const liveSession = harness.runtimeSessions[0];
    if (liveSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[0] = { ...liveSession, status: "running", activeTurnId };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-no-steer-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "deepcode",
          providerInstanceId: ProviderInstanceId.make("deepcode"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();
    harness.sendTurn.mockClear();
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-no-steer-steer"),
        threadId,
        message: {
          messageId: steerMessageId,
          role: "user",
          text: "Actually, change the approach.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0] as Record<string, unknown>).toMatchObject({
      threadId,
      turnId: activeTurnId,
    });
    // Keep the native session so the delivered turn resumes it; only a
    // provider switch or model restart closes it.
    expect(harness.stopSession).not.toHaveBeenCalled();
    // No doomed steer reached the provider.
    expect(
      harness.sendTurn.mock.calls.some(
        (call) => (call[0] as { liveSteerTarget?: unknown }).liveSteerTarget !== undefined,
      ),
    ).toBe(false);
    await harness.drain();
    const model = await harness.readModel();
    expect(model.threads.find((thread) => thread.id === threadId)?.activities).toContainEqual(
      expect.objectContaining({
        kind: "turn.follow-up",
        turnId: activeTurnId,
        payload: { messageId: steerMessageId },
      }),
    );
    const oldTurn = await Effect.runPromise(
      harness.projectionTurns
        .getByTurnId({ threadId, turnId: activeTurnId })
        .pipe(Effect.map(Option.getOrUndefined)),
    );
    expect(oldTurn?.state).toBe("interrupted");
  });

  it.each([
    { state: "cancelled", reason: STOPPED_BEFORE_SEND_REASON, canCancel: true },
    { state: "cancelled", reason: "turn-start was superseded", canCancel: true },
    { state: "executing", reason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON, canCancel: true },
    { state: "sleeping", reason: "waiting to retry the delivery", canCancel: true },
    { state: "blocked-authentication", reason: "Authentication required", canCancel: true },
    { state: "executing", reason: null, canCancel: false },
  ] as const)(
    "persists Cancel when allowed for a queued message in $state ($reason)",
    async ({ state, reason, canCancel }) => {
      const threadId = ThreadId.make("thread-1");
      const messageId = MessageId.make("held-user-message:parked-then-removed");
      const now = "2026-09-06T17:00:00.000Z";
      const harness = await createHarness({ startReactor: false });
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("park-start"),
        threadId,
        message: { messageId, role: "user", text: "Parked by Stop", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      });
      const key = {
        threadId,
        sourceTurnId: activeTurnWorkSourceId(messageId),
        kind: "active-turn-recovery" as const,
      };
      const row = Option.getOrThrow(
        await Effect.runPromise(harness.threadWorkObligations.getByKey(key)),
      );
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: row.obligationId,
          expectedState: row.state,
          expectedAttempt: row.attempt,
          state,
          nextAttemptAt: state === "sleeping" ? now : null,
          claimedAt: state === "executing" ? now : null,
          leaseExpiresAt: state === "executing" ? "2026-09-06T17:01:00.000Z" : null,
          blockedReason: reason,
          updatedAt: now,
        }),
      );
      await harness.drain();
      const cancel = Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.queued-message.remove",
          commandId: CommandId.make("remove-parked"),
          threadId,
          messageId,
          createdAt: "2026-09-06T17:00:05.000Z",
        }),
      );
      if (canCancel) {
        await cancel;
      } else {
        await expect(cancel).rejects.toThrow(
          "This message is already being sent or has been delivered.",
        );
      }
      await harness.drain();
      const after = Option.getOrThrow(
        await Effect.runPromise(harness.threadWorkObligations.getByKey(key)),
      );
      expect(after.state).toBe(canCancel ? "cancelled" : state);
      expect(after.blockedReason).toBe(canCancel ? QUEUED_MESSAGE_REMOVED_REASON : reason);
      const thread = Option.getOrThrow(
        await Effect.runPromise(
          harness.snapshotQuery.getThreadDetailById(threadId, { activityLimit: 0 }),
        ),
      );
      // The client opening the chat again learns from the durable queue state.
      expect(thread.messages.find((message) => message.id === messageId)?.queueState).toBe(
        canCancel ? "removed" : "queued",
      );
    },
  );

  it.each(["vibe:example:2", "vibe:resume:example:abc"])(
    "refuses Send again for a failed builder pickup %s",
    async (id) => {
      const threadId = ThreadId.make("vibe-item:example:worker");
      const messageId = MessageId.make(id);
      const harness = await createHarness({ initialThreadId: threadId, startReactor: false });
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("pickup"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "Resume",
          inputOrigin: "agent-loop",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      await harness.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("interrupt-pickup"),
        threadId,
        createdAt: "2026-01-01T00:00:02.000Z",
      });
      await expect(
        harness.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("retry-outside-board"),
          threadId,
          messageId,
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      ).rejects.toThrow("Retry the item in Vibe");
      expect(
        (
          await harness.obligationByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(messageId),
            kind: "active-turn-recovery",
          })
        )?.state,
      ).toBe("cancelled");
    },
  );

  it("sends a queued message that Stop parked, immediately", async () => {
    // Stop settles every undelivered queued delivery to `cancelled` with
    // STOPPED_BEFORE_SEND_REASON, while the snapshot deliberately keeps
    // presenting it as "queued" so the person's words stay visible. Nothing
    // could re-send it: the release path skips terminal rows on purpose, and
    // the projector only revives cancelled rows for VM agent prompts. The
    // panel offered Edit and Cancel and no way to just send it. Send now is
    // that way, so it has to put the row back into play itself.
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:parked-then-forced");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({ startReactor: false });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("force-park-start"),
        threadId,
        message: { messageId, role: "user", text: "Parked by Stop", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const row = Option.getOrThrow(
      await Effect.runPromise(harness.threadWorkObligations.getByKey(key)),
    );
    await Effect.runPromise(
      harness.threadWorkObligations.transition({
        obligationId: row.obligationId,
        expectedState: row.state,
        expectedAttempt: row.attempt,
        state: "cancelled",
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: STOPPED_BEFORE_SEND_REASON,
        updatedAt: now,
      }),
    );
    await harness.startReactor();
    await harness.drain();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("force-send-parked"),
        threadId,
        messageId,
        createdAt: "2026-09-06T17:00:05.000Z",
      }),
    );
    await harness.drain();
    const after = Option.getOrThrow(
      await Effect.runPromise(harness.threadWorkObligations.getByKey(key)),
    );
    // Back in the durable queue with the Stop marker gone. `claimed` rather
    // than `pending` is the happy path here, not a surprise: the revive wakes
    // the scheduler, which takes the row for delivery straight away. What
    // matters is that it is live work again instead of parked terminal.
    expect(["pending", "claimed", "executing", "completed"]).toContain(after.state);
    expect(after.blockedReason).not.toBe(STOPPED_BEFORE_SEND_REASON);
  });

  it("stops the running turn when a queued message is sent now", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:forced-past-turn");
    const liveTurnId = TurnId.make("turn-in-the-way");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: liveTurnId }),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: liveTurnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("queue-behind-live-turn"),
        threadId,
        message: { messageId, role: "user", text: "Actually, do this first", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      }),
    );
    await harness.startReactor();
    await harness.drain();
    harness.interruptTurn.mockClear();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("force-send-live"),
        threadId,
        messageId,
        createdAt: "2026-09-06T17:00:06.000Z",
      }),
    );
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toMatchObject({ turnId: liveTurnId });
    // The stop must not take the message down with it. `user-stop` parks every
    // undelivered queued delivery terminal, which is exactly how a client-side
    // "press Stop, then send" destroys the message it is pushing through; this
    // path releases under `turn-interrupt` instead, so the row stays live.
    const after = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(after.state).not.toBe("cancelled");
    expect(after.blockedReason).not.toBe(STOPPED_BEFORE_SEND_REASON);
  });

  it("wakes a sleeping queued message immediately on Send now", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:sleeping-then-forced");
    const now = "2026-09-06T17:00:00.000Z";
    const farFuture = "2026-09-06T17:15:00.000Z";
    const harness = await createHarness({ startReactor: false });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("queue-sleeping-start"),
      threadId,
      message: { messageId, role: "user", text: "Queued while sleeping", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const row = (await harness.obligationByKey(key))!;
    await harness.transitionObligation({
      obligationId: row.obligationId,
      expectedState: row.state,
      expectedAttempt: row.attempt,
      state: "sleeping",
      nextAttemptAt: farFuture,
      claimedAt: null,
      leaseExpiresAt: null,
      blockedReason: "waiting for the active turn to finish before delivering the queued message",
      updatedAt: now,
    });
    await harness.startReactor();
    await harness.drain();
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("force-send-sleeping"),
      threadId,
      messageId,
      createdAt: "2026-09-06T17:00:05.000Z",
    });
    await harness.drain();
    const after = (await harness.obligationByKey(key))!;
    expect(after.state).toBe("pending");
    expect(after.nextAttemptAt).toBeNull();
    expect(after.blockedReason).toBeNull();
  });

  it("escalates Send now to stopSession when cooperative interrupt fails or a burst stalls on the same turn", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:stuck-interrupt-forced");
    const liveTurnId = TurnId.make("turn-ignoring-interrupt");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      interruptTurnEffect: () => Effect.void,
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: liveTurnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("queue-behind-stuck-turn"),
      threadId,
      message: { messageId, role: "user", text: "Please cut in now", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    await harness.startReactor();
    await harness.drain();
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();

    // First click tries cooperative interrupt without killing the warm session.
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("force-send-first-try"),
      threadId,
      messageId,
      createdAt: "2026-09-06T17:00:05.000Z",
    });
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).toHaveBeenCalledTimes(0);

    // After the 20s stale window with the exact same turn still running,
    // retrying Send now escalates to stopping the wedged session.
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("force-send-retry-after-stale"),
      threadId,
      messageId,
      createdAt: "2026-09-06T17:00:26.000Z",
    });
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(2);
    expect(harness.stopSession).toHaveBeenCalledTimes(1);
  });

  it("escalates Send now immediately to stopSession when interruptTurn fails", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:interrupt-error-forced");
    const liveTurnId = TurnId.make("turn-failing-interrupt");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      interruptTurnEffect: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "turn/interrupt",
            detail: "Interrupt timed out",
          }),
        ),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: liveTurnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("queue-behind-failing-interrupt"),
      threadId,
      message: { messageId, role: "user", text: "Cut in after interrupt failure", attachments: [] },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdAt: now,
    });
    await harness.startReactor();
    await harness.drain();
    harness.interruptTurn.mockClear();
    harness.stopSession.mockClear();

    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("force-send-interrupt-fails"),
      threadId,
      messageId,
      createdAt: "2026-09-06T17:00:05.000Z",
    });
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    expect(harness.stopSession).toHaveBeenCalledTimes(1);
  });

  it("stops once when two queued messages are sent now at the same time", async () => {
    // Force-sending two queued messages together must send both. If the second
    // one interrupted again it would shoot down the turn the first one just
    // started, so while an earlier force-send is still undelivered the later
    // ones skip the stop and simply join the queue -- the thread has already
    // been cleared and drains in order.
    const threadId = ThreadId.make("thread-1");
    const first = MessageId.make("held-user-message:burst-one");
    const second = MessageId.make("held-user-message:burst-two");
    const liveTurnId = TurnId.make("turn-in-the-way-2");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: () => Effect.succeed({ threadId, turnId: liveTurnId }),
    });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: liveTurnId,
      cwd: "/tmp",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    for (const [index, messageId] of [first, second].entries()) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`burst-queue-${index}`),
          threadId,
          message: { messageId, role: "user", text: `Burst ${index}`, attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: now,
        }),
      );
    }
    await harness.startReactor();
    await harness.drain();
    harness.interruptTurn.mockClear();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("burst-force-one"),
        threadId,
        messageId: first,
        createdAt: "2026-09-06T17:00:06.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("burst-force-two"),
        threadId,
        messageId: second,
        createdAt: "2026-09-06T17:00:06.500Z",
      }),
    );
    // Pressing the same message again while it is still waiting to go is a
    // repeat press, not a new instruction: it must not stop the turn that the
    // first press is in the middle of starting.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("burst-force-one-again"),
        threadId,
        messageId: first,
        createdAt: "2026-09-06T17:00:07.000Z",
      }),
    );
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    // Neither message was lost to the stop.
    for (const messageId of [first, second]) {
      const row = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(messageId),
            kind: "active-turn-recovery",
          }),
        ),
      );
      expect(row.state).not.toBe("cancelled");
    }
  });

  it.each(["delivered", "waiting behind the turn"])(
    "a session change only looks up ordinary messages when one is waiting (%s)",
    async (delivery) => {
      const threadId = ThreadId.make("thread-1");
      const turnId = TurnId.make("live-turn");
      const messageId = MessageId.make("ordinary-message");
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      const harness = await createHarness({ startReactor: false });
      vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("ordinary-send"),
        threadId,
        message: { messageId, role: "user", text: "Fix the avatar", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      });
      const key = {
        threadId,
        sourceTurnId: activeTurnWorkSourceId(messageId),
        kind: "active-turn-recovery" as const,
      };
      if (delivery === "delivered") {
        await Effect.runPromise(
          Effect.gen(function* () {
            const row = Option.getOrThrow(yield* harness.threadWorkObligations.getByKey(key));
            yield* harness.threadWorkObligations.transition({
              obligationId: row.obligationId,
              expectedState: row.state,
              expectedAttempt: row.attempt,
              state: "completed",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              updatedAt: now,
            });
          }),
        );
      }
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "running",
        activeTurnId: turnId,
        runtimeMode: "approval-required",
        createdAt: now,
        updatedAt: now,
      });
      await harness.startReactor();
      await harness.drain();
      const lookUp = vi.spyOn(harness.threadWorkObligations, "getByKey");
      await harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("ordinary-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      await harness.drain();
      if (delivery === "delivered") {
        expect(lookUp).not.toHaveBeenCalled();
        expect(harness.sendTurn).not.toHaveBeenCalled();
      } else {
        expect(lookUp).toHaveBeenCalledWith(key);
        expect(harness.sendTurn).toHaveBeenCalledTimes(1);
        expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
          messageId,
          liveSteerTarget: { activeTurnId: turnId },
        });
      }
    },
  );

  it.each(["receipt first", "running first"])(
    "delivers a second Send now during background work when the replacement is %s",
    async (eventOrder) => {
      const threadId = ThreadId.make("thread-1");
      const instanceId = ProviderInstanceId.make("codex");
      const oldTurn = TurnId.make("before-rapid-send");
      const newTurn = TurnId.make("after-rapid-send");
      const first = MessageId.make("held-user-message:rapid-send-first");
      const second = MessageId.make("held-user-message:rapid-send-second");
      const ordinary = MessageId.make("held-user-message:background:selection:rapid-send-switch");
      let replacementRunning = false;
      const harness = await createHarness({
        startReactor: false,
        getCapabilitiesEffect: () =>
          Effect.succeed({
            sessionModelSwitch: "in-session",
            liveSteering: replacementRunning ? "native" : "unsupported",
          }),
        sendTurnEffect: () => Effect.succeed({ threadId, turnId: newTurn }),
      });
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
      const setRunningTurn = async (turnId: TurnId) => {
        replacementRunning = turnId === newTurn;
        harness.runtimeSessions[0] = {
          threadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          status: "running",
          activeTurnId: turnId,
          runtimeMode: "approval-required",
          createdAt: now,
          updatedAt: now,
        };
        await harness.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`rapid-send-running:${turnId}`),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
      };
      await setRunningTurn(oldTurn);
      await harness.startReactor();
      await harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("rapid-send-task-start"),
        threadId,
        activity: {
          id: EventId.make("rapid-send-task-start"),
          kind: "task.started",
          tone: "info",
          summary: "Background work",
          payload: { taskId: "fixture-task", status: "running" },
          turnId: oldTurn,
          createdAt: now,
        },
        createdAt: now,
      });
      for (const messageId of [first, second, ordinary]) {
        await harness.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`rapid-send-queue:${messageId}`),
          threadId,
          message: { messageId, role: "user", text: "Queued correction", attachments: [] },
          ...(messageId === ordinary
            ? { modelSelection: { instanceId: ProviderInstanceId.make("grok"), model: "grok" } }
            : {}),
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: now,
        });
      }
      await harness.drain();
      expect(harness.sendTurn).not.toHaveBeenCalled();

      for (const messageId of [first, second]) {
        await harness.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make(`rapid-send-force:${messageId}`),
          threadId,
          messageId,
          createdAt: now,
        });
      }
      await harness.drain();
      expect(harness.interruptTurn).toHaveBeenCalledExactlyOnceWith({ threadId, turnId: oldTurn });
      expect(harness.sendTurn).not.toHaveBeenCalled();

      const deliverFirst = () =>
        harness.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("rapid-send-first-delivered"),
          threadId,
          activity: {
            id: EventId.make("rapid-send-first-delivered"),
            kind: "message.delivered",
            tone: "info",
            summary: "Delivered",
            payload: { messageId: first },
            turnId: newTurn,
            createdAt: now,
          },
          createdAt: now,
        });
      if (eventOrder === "running first") {
        await setRunningTurn(newTurn);
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        await deliverFirst();
      } else {
        await deliverFirst();
        await harness.drain();
        expect(harness.sendTurn).not.toHaveBeenCalled();
        await setRunningTurn(newTurn);
      }
      await harness.drain();

      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        messageId: second,
        liveSteerTarget: { activeTurnId: newTurn, providerInstanceId: instanceId },
      });
      const delivered = await Effect.runPromise(
        harness.snapshotQuery.getThreadDeliveredMessageIds!(threadId, "1970-01-01T00:00:00.000Z"),
      );
      expect(delivered).toEqual(new Set([first, second]));
    },
  );

  it("starts a new force-send burst after delivery while the first owner and a sibling stay active", async () => {
    const threadId = ThreadId.make("thread-1");
    const first = MessageId.make("held-user-message:delivered-force-owner");
    const sibling = MessageId.make("held-user-message:pending-force-sibling");
    const later = MessageId.make("held-user-message:later-force");
    const now = "2026-09-06T17:00:00.000Z";
    const harness = await createHarness({ startReactor: false });
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      activeTurnId: TurnId.make("old-force-turn"),
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });
    for (const messageId of [first, sibling, later]) {
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`queue-${messageId}`),
        threadId,
        message: { messageId, role: "user", text: "Queued correction", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdAt: now,
      });
    }
    await harness.startReactor();
    await harness.drain();
    for (const messageId of [first, sibling]) {
      await harness.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make(`force-${messageId}`),
        threadId,
        messageId,
        createdAt: "2026-09-06T17:00:01.000Z",
      });
      await harness.drain();
    }
    expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
    const firstRow = (await harness.obligationByKey({
      threadId,
      sourceTurnId: activeTurnWorkSourceId(first),
      kind: "active-turn-recovery",
    }))!;
    await harness.transitionObligation({
      obligationId: firstRow.obligationId,
      expectedState: firstRow.state,
      expectedAttempt: firstRow.attempt,
      state: "executing",
      nextAttemptAt: null,
      claimedAt: now,
      leaseExpiresAt: "2026-09-06T17:10:00.000Z",
      blockedReason: null,
      updatedAt: now,
    });
    const deliveredTurnId = TurnId.make("delivered-force-turn-still-running");
    harness.runtimeSessions[0] = {
      ...harness.runtimeSessions[0]!,
      activeTurnId: deliveredTurnId,
    };
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("force-delivery-receipt"),
      threadId,
      activity: {
        id: EventId.make("force-delivery-receipt"),
        kind: "message.delivered",
        tone: "info",
        summary: "Delivered",
        payload: { messageId: first },
        turnId: deliveredTurnId,
        createdAt: "2026-09-06T17:00:02.000Z",
      },
      createdAt: "2026-09-06T17:00:02.000Z",
    });
    await harness.drain();
    expect(
      (
        await harness.obligationByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(sibling),
          kind: "active-turn-recovery",
        })
      )?.state,
    ).toBe("pending");
    await harness.dispatch({
      type: "thread.queued-message.send-now",
      commandId: CommandId.make("force-later-after-acceptance"),
      threadId,
      messageId: later,
      createdAt: "2026-09-06T17:03:00.000Z",
    });
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledTimes(2);
    expect(harness.interruptTurn.mock.calls[1]?.[0]).toMatchObject({ turnId: deliveredTurnId });
  });

  it.each(["message.delivered", "provider.queue.promoted"] as const)(
    "starts another force-send after an earlier unselected message advances the queue (%s)",
    async (receiptKind) => {
      const threadId = ThreadId.make("thread-1");
      const earlier = MessageId.make("held-user-message:earlier-unselected");
      const selected = MessageId.make("held-user-message:selected-second");
      const now = "2026-09-06T17:00:00.000Z";
      const harness = await createHarness({ startReactor: false });
      vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        status: "running",
        activeTurnId: TurnId.make("turn-before-queued-pair"),
        runtimeMode: "approval-required",
        createdAt: now,
        updatedAt: now,
      });
      for (const [index, messageId] of [earlier, selected].entries()) {
        await harness.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`unselected-queue-${index}`),
          threadId,
          message: { messageId, role: "user", text: `Queued ${index}`, attachments: [] },
          runtimeMode: "approval-required",
          interactionMode: "default",
          createdAt: `2026-09-06T17:00:0${index}.000Z`,
        });
      }
      await harness.startReactor();
      await harness.drain();
      await harness.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("force-second-before-first-delivery"),
        threadId,
        messageId: selected,
        createdAt: "2026-09-06T17:00:02.000Z",
      });
      await harness.drain();
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);

      await harness.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("repeat-second-before-first-delivery"),
        threadId,
        messageId: selected,
        createdAt: "2026-09-06T17:00:02.500Z",
      });
      await harness.drain();
      expect(harness.interruptTurn).toHaveBeenCalledTimes(1);

      // FIFO can deliver the older message even though its button was never pressed.
      const deliveredTurnId = TurnId.make("earlier-queued-message-running");
      harness.runtimeSessions[0] = {
        ...harness.runtimeSessions[0]!,
        activeTurnId: deliveredTurnId,
      };
      await harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("unselected-delivery-receipt"),
        threadId,
        activity: {
          id: EventId.make("unselected-delivery-receipt"),
          kind: receiptKind,
          tone: "info",
          summary: "Delivered",
          payload:
            receiptKind === "message.delivered"
              ? { messageId: earlier }
              : { messageIds: [earlier] },
          turnId: deliveredTurnId,
          createdAt: "2026-09-06T17:00:03.000Z",
        },
        createdAt: "2026-09-06T17:00:03.000Z",
      });
      await harness.drain();
      await harness.dispatch({
        type: "thread.queued-message.send-now",
        commandId: CommandId.make("force-second-after-first-delivery"),
        threadId,
        messageId: selected,
        createdAt: "2026-09-06T17:00:04.000Z",
      });
      await harness.drain();
      expect(harness.interruptTurn).toHaveBeenCalledTimes(2);
      expect(harness.interruptTurn.mock.calls[1]?.[0]).toMatchObject({
        turnId: deliveredTurnId,
      });
      expect(
        (
          await harness.obligationByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(selected),
            kind: "active-turn-recovery",
          })
        )?.state,
      ).toBe("pending");
    },
  );

  effectIt.live(
    "delivers the remaining queued message after an unselected message starts running",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const first = MessageId.make("held-user-message:scheduler-earlier");
        const second = MessageId.make("held-user-message:scheduler-selected");
        const instanceId = ProviderInstanceId.make("codex");
        const now = DateTime.formatIso(yield* DateTime.now);
        const firstDelivered = yield* Deferred.make<void>();
        const secondDelivered = yield* Deferred.make<void>();
        const accepted: Array<MessageId> = [];
        let harness!: Awaited<ReturnType<typeof createHarness>>;
        harness = yield* Effect.promise(() =>
          createHarness({
            startReactor: false,
            sendTurnEffect: (rawInput, sessions) =>
              Effect.gen(function* () {
                const request = rawInput as ProviderSendTurnInput;
                if (request.liveSteerTarget !== undefined) {
                  return yield* new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "turn/steer",
                    detail: "This running turn is not accepting a steer",
                  });
                }
                const messageId = request.messageId!;
                accepted.push(messageId);
                const turnId = TurnId.make(`delivered:${messageId}`);
                const sessionIndex = sessions.findIndex((session) => session.threadId === threadId);
                sessions[sessionIndex] = {
                  ...sessions[sessionIndex]!,
                  status: "running",
                  activeTurnId: turnId,
                };
                yield* harness.projectionTurns
                  .upsertByTurnId({
                    threadId,
                    turnId,
                    pendingMessageId: messageId,
                    sourceProposedPlanThreadId: null,
                    sourceProposedPlanId: null,
                    assistantMessageId: null,
                    state: "running",
                    requestedAt: now,
                    startedAt: now,
                    completedAt: null,
                    checkpointTurnCount: null,
                    checkpointRef: null,
                    checkpointStatus: null,
                    checkpointFiles: [],
                  })
                  .pipe(Effect.orDie);
                yield* harness.engine
                  .dispatch({
                    type: "thread.session.set",
                    commandId: CommandId.make(`running:${messageId}`),
                    threadId,
                    session: {
                      threadId,
                      status: "running",
                      providerName: "codex",
                      providerInstanceId: instanceId,
                      runtimeMode: "approval-required",
                      activeTurnId: turnId,
                      lastError: null,
                      updatedAt: now,
                    },
                    createdAt: now,
                  })
                  .pipe(Effect.orDie);
                return { threadId, turnId };
              }),
            interruptTurnEffect: () =>
              Effect.sync(() => {
                const sessionIndex = harness.runtimeSessions.findIndex(
                  (session) => session.threadId === threadId,
                );
                harness.runtimeSessions[sessionIndex] = {
                  ...harness.runtimeSessions[sessionIndex]!,
                  status: "ready",
                  activeTurnId: undefined,
                };
              }),
          }),
        );
        // Record the first force-send before allowing the real scheduler to claim FIFO work.
        const startScheduler = harness.threadWorkScheduler.start;
        const schedulerStart = vi
          .spyOn(harness.threadWorkScheduler, "start")
          .mockReturnValue(Effect.void);
        const oldTurnId = TurnId.make("scheduler-original-turn");
        harness.runtimeSessions.push({
          threadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          status: "running",
          activeTurnId: oldTurnId,
          runtimeMode: "approval-required",
          createdAt: now,
          updatedAt: now,
        });
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("scheduler-original-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: instanceId,
            runtimeMode: "approval-required",
            activeTurnId: oldTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
        for (const [index, messageId] of [first, second].entries()) {
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`scheduler-queue-${index}`),
            threadId,
            message: { messageId, role: "user", text: `Queued ${index}`, attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: DateTime.formatIso(
              DateTime.add(DateTime.makeUnsafe(now), { milliseconds: index }),
            ),
          });
        }
        yield* Effect.promise(() => harness.startReactor());
        yield* harness.drainEffect;
        yield* Stream.runForEach(harness.engine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.activity-appended" ||
            event.payload.activity.kind !== "provider.queue.promoted"
          )
            return Effect.void;
          const ids =
            (event.payload.activity.payload as { messageIds?: ReadonlyArray<string> }).messageIds ??
            [];
          return ids.includes(second)
            ? Deferred.succeed(secondDelivered, undefined)
            : ids.includes(first)
              ? Deferred.succeed(firstDelivered, undefined)
              : Effect.void;
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("scheduler-force-second-first"),
          threadId,
          messageId: second,
          createdAt: now,
        });
        yield* harness.drainEffect;
        expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
        schedulerStart.mockRestore();
        yield* startScheduler().pipe(Scope.provide(scope!));
        yield* Deferred.await(firstDelivered);
        yield* harness.drainEffect;
        expect(accepted).toEqual([first]);
        expect(
          (yield* harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(second),
            kind: "active-turn-recovery",
          })).pipe(Option.getOrThrow).state,
        ).toBe("pending");
        yield* harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("scheduler-force-second-again"),
          threadId,
          messageId: second,
          createdAt: now,
        });
        yield* Deferred.await(secondDelivered);
        yield* harness.drainEffect;
        expect(harness.interruptTurn).toHaveBeenCalledTimes(2);
        expect(accepted).toEqual([first, second]);
        const deliveredIds = yield* harness.snapshotQuery.getThreadDeliveredMessageIds!(
          threadId,
          "1970-01-01T00:00:00.000Z",
        );
        expect(deliveredIds.has(first)).toBe(true);
        expect(deliveredIds.has(second)).toBe(true);
      }),
  );

  effectIt.live(
    "ignores a stale force-send for a delivered held message without blocking the next one",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const first = MessageId.make("held-user-message:stale-delivered-click");
        const second = MessageId.make("held-user-message:after-stale-click");
        const now = "2026-09-06T17:00:00.000Z";
        const harness = yield* Effect.promise(() => createHarness({ startReactor: false }));
        vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
        const activeTurnId = TurnId.make("stale-click-running-turn");
        harness.runtimeSessions.push({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "running",
          activeTurnId,
          runtimeMode: "approval-required",
          createdAt: now,
          updatedAt: now,
        });
        for (const messageId of [first, second]) {
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`stale-queue-${messageId}`),
            threadId,
            message: { messageId, role: "user", text: "Queued correction", attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: now,
          });
        }
        yield* Effect.promise(() => harness.startReactor());
        yield* harness.drainEffect;
        yield* harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("stale-click-delivery"),
          threadId,
          activity: {
            id: EventId.make("stale-click-delivery"),
            kind: "message.delivered",
            tone: "info",
            summary: "Delivered",
            payload: { messageId: first },
            turnId: activeTurnId,
            createdAt: "2026-09-06T16:59:59.000Z",
          },
          createdAt: "2026-09-06T16:59:59.000Z",
        });
        for (let index = 0; index <= THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT; index++) {
          yield* harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`stale-click-noise-${index}`),
            threadId,
            activity: {
              id: EventId.make(`stale-click-noise-${index}`),
              kind: "tool.completed",
              tone: "info",
              summary: "Tool completed",
              payload: {},
              turnId: activeTurnId,
              createdAt: "2026-09-06T17:00:01.000Z",
            },
            createdAt: "2026-09-06T17:00:01.000Z",
          });
        }
        yield* harness.drainEffect;
        expect(
          Option.getOrThrow(
            yield* harness.snapshotQuery.getThreadDetailById(threadId, {
              activityLimit: THREAD_DETAIL_SNAPSHOT_ACTIVITY_LIMIT,
            }),
          ).activities.some((activity) => activity.id === "stale-click-delivery"),
        ).toBe(false);
        for (const [index, messageId] of [first, second].entries()) {
          yield* harness.engine.dispatch({
            type: "thread.queued-message.send-now",
            commandId: CommandId.make(`stale-force-${index}`),
            threadId,
            messageId,
            createdAt: `2026-09-06T17:00:0${index + 2}.000Z`,
          });
          yield* harness.drainEffect;
          expect(harness.interruptTurn).toHaveBeenCalledTimes(index);
        }
        expect(harness.interruptTurn.mock.calls[0]?.[0]).toMatchObject({ turnId: activeTurnId });
      }),
  );

  effectIt.live.each(["pending", "completed"] as const)(
    "keeps pre-delivery force-send requests together when the first owner is %s during handling",
    (ownerState) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const first = MessageId.make("held-user-message:slow-control-first");
        const second = MessageId.make("held-user-message:slow-control-second");
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let interruptCount = 0;
        const harness = yield* Effect.promise(() =>
          createHarness({
            startReactor: false,
            interruptTurnEffect: () =>
              Effect.gen(function* () {
                interruptCount += 1;
                if (interruptCount !== 1) return;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }),
          }),
        );
        vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
        const now = "2026-09-06T17:00:00.000Z";
        harness.runtimeSessions.push({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "running",
          activeTurnId: TurnId.make("slow-control-old-turn"),
          runtimeMode: "approval-required",
          createdAt: now,
          updatedAt: now,
        });
        for (const messageId of [first, second]) {
          yield* harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`queue-${messageId}`),
            threadId,
            message: { messageId, role: "user", text: "Queued correction", attachments: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdAt: now,
          });
        }
        yield* Effect.promise(() => harness.startReactor());
        yield* harness.drainEffect;
        yield* harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("slow-control-force-first"),
          threadId,
          messageId: first,
          createdAt: "2026-09-06T17:00:01.000Z",
        });
        yield* Deferred.await(entered);
        yield* harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("slow-control-force-second"),
          threadId,
          messageId: second,
          createdAt: "2026-09-06T17:00:01.100Z",
        });
        if (ownerState === "completed") {
          const row = Option.getOrThrow(
            yield* harness.threadWorkObligations.getByKey({
              threadId,
              sourceTurnId: activeTurnWorkSourceId(first),
              kind: "active-turn-recovery",
            }),
          );
          yield* harness.threadWorkObligations.transition({
            obligationId: row.obligationId,
            expectedState: row.state,
            expectedAttempt: row.attempt,
            state: "completed",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            updatedAt: now,
          });
        }
        const deliveredTurnId = TurnId.make("slow-control-new-turn");
        harness.runtimeSessions[0] = {
          ...harness.runtimeSessions[0]!,
          activeTurnId: deliveredTurnId,
        };
        yield* harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("slow-control-delivery"),
          threadId,
          activity: {
            id: EventId.make("slow-control-delivery"),
            kind: "message.delivered",
            tone: "info",
            summary: "Delivered",
            payload: { messageId: first },
            turnId: deliveredTurnId,
            createdAt: "2026-09-06T17:00:02.000Z",
          },
          createdAt: "2026-09-06T17:00:02.000Z",
        });
        yield* Deferred.succeed(release, undefined);
        yield* harness.drainEffect;
        expect(harness.interruptTurn).toHaveBeenCalledTimes(1);
      }),
  );

  it("cancels a queued message the command read model has forgotten", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = MessageId.make("held-user-message:forgotten");
    const harness = await createHarness({ startReactor: false });
    // The command read model boots with empty per-thread message lists and
    // only learns messages from events seen since startup, so every queued
    // message older than the last restart looks absent to the decider. That is
    // exactly the message a user goes back to cancel, and the remove used to
    // produce no events, which the engine reports as an invariant failure.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-message.remove",
        commandId: CommandId.make("cancel-forgotten"),
        threadId,
        messageId,
        createdAt: "2026-09-06T17:00:05.000Z",
      }),
    );
    const after = await harness.readModel();
    const activities = after.threads.find((thread) => thread.id === threadId)!.activities;
    expect(
      activities.some(
        (activity) =>
          activity.kind === "queue.message-removed" &&
          (activity.payload as { messageId?: string }).messageId === messageId,
      ),
    ).toBe(true);
  });

  it("does not re-carry a steered predecessor that already has a delivery receipt", async () => {
    // A message steered into a running turn never starts its own provider
    // turn, so the carry-fold's providerTurnId probe reads it as stranded
    // forever. Observed 2026-08-30 on thread 66e462cc: the same steered
    // messages (screenshots included) were re-sent by every later turn for
    // the whole carry window. The durable message.delivered receipt is the
    // proof of consumption and must exclude it from the carry.
    const harness = await createHarness({
      startReactor: false,
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "test-model",
      },
    });
    const threadId = ThreadId.make("thread-1");
    const steeredMessageId = asMessageId("user-steered-delivered");
    const strandedMessageId = asMessageId("user-stranded");
    const queuedMessageId = asMessageId("user-final-queued");
    const startTurn = (messageId: MessageId, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-carry-${messageId}`),
          threadId,
          message: { messageId, role: "user", text, attachments: [] },
          interactionMode: "default",
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const readObligation = (messageId: MessageId) =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(messageId),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );
    const retire = async (messageId: MessageId, state: "completed" | "cancelled") => {
      const row = await readObligation(messageId);
      if (row === undefined) throw new Error(`no obligation for ${messageId}`);
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: row.obligationId,
          expectedState: row.state,
          expectedAttempt: row.attempt,
          state,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:03.000Z",
        }),
      );
    };

    // The steered message: consumed by the live turn, receipt persisted, its
    // steer pre-claimed the parked delivery as completed.
    await startTurn(steeredMessageId, "Steered and already answered.", "2026-01-01T00:00:00.000Z");
    await retire(steeredMessageId, "completed");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-carry-steered-receipt"),
        threadId,
        activity: {
          id: EventId.make("activity-carry-steered-receipt"),
          tone: "info",
          kind: "message.delivered",
          summary: "Message delivered to the provider",
          payload: { messageId: steeredMessageId },
          turnId: null,
          createdAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    // The stranded message: supersede-collapsed, no receipt — must be carried.
    await startTurn(strandedMessageId, "Stranded burst message.", "2026-01-01T00:00:02.000Z");
    await retire(strandedMessageId, "cancelled");
    // The winning delivery.
    await startTurn(queuedMessageId, "Latest message.", "2026-01-01T00:00:04.000Z");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-carry-session-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await harness.startReactor();

    await waitFor(() => harness.sendTurn.mock.calls.length >= 1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as { input: string };
    expect(request.input).toContain("Latest message.");
    expect(request.input).toContain("Stranded burst message.");
    expect(request.input).not.toContain("Steered and already answered.");
  });

  it.each([
    { recordsCancelledDelivery: true, carried: true },
    { recordsCancelledDelivery: false, carried: false },
  ])(
    "carries a message whose started turn dropped it before delivery: $recordsCancelledDelivery",
    async ({ recordsCancelledDelivery, carried }) => {
      // 2026-12-09: a phone message's turn started (so it had a provider turn
      // id), compacted history first, and an account switch replaced the
      // session mid-compaction. The message never reached Claude, and the
      // switch's "Settings updated" turn did not carry it, because a provider
      // turn id read as "delivered".
      const harness = await createHarness({
        startReactor: false,
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "test-model",
        },
      });
      const threadId = ThreadId.make("thread-1");
      const lostMessageId = asMessageId("user-lost-in-compaction");
      const followUpMessageId = asMessageId("user-follow-up");
      const startTurn = (messageId: MessageId, text: string, createdAt: string) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`cmd-lost-${messageId}`),
            threadId,
            message: { messageId, role: "user", text, attachments: [] },
            interactionMode: "default",
            runtimeMode: "approval-required",
            createdAt,
          }),
        );
      const setSession = (
        status: "running" | "ready",
        activeTurnId: TurnId | null,
        updatedAt: string,
      ) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`cmd-lost-session-${status}-${updatedAt}`),
            threadId,
            session: {
              threadId,
              status,
              providerName: "claudeAgent",
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              runtimeMode: "approval-required",
              activeTurnId,
              lastError: null,
              updatedAt,
            },
            createdAt: updatedAt,
          }),
        );
      const retireCancelled = async (messageId: MessageId) => {
        const row = await Effect.runPromise(
          harness.threadWorkObligations
            .getByKey({
              threadId,
              sourceTurnId: activeTurnWorkSourceId(messageId),
              kind: "active-turn-recovery",
            })
            .pipe(Effect.map(Option.getOrUndefined)),
        );
        if (row === undefined) throw new Error(`no obligation for ${messageId}`);
        await Effect.runPromise(
          harness.threadWorkObligations.transition({
            obligationId: row.obligationId,
            expectedState: row.state,
            expectedAttempt: row.attempt,
            state: "cancelled",
            nextAttemptAt: null,
            claimedAt: null,
            leaseExpiresAt: null,
            blockedReason: null,
            updatedAt: "2026-01-01T00:00:03.000Z",
          }),
        );
      };

      await startTurn(lostMessageId, "Plan the token expiry demo.", "2026-01-01T00:00:00.000Z");
      await setSession("running", asTurnId("turn-compacting"), "2026-01-01T00:00:01.000Z");
      await retireCancelled(lostMessageId);
      if (recordsCancelledDelivery) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make("cmd-lost-failure"),
            threadId,
            activity: {
              id: EventId.make("activity-lost-failure"),
              tone: "error",
              kind: "provider.turn.start.failed",
              summary: "Provider turn start failed",
              payload: {
                detail: "Claude turn ended while its history was being compacted.",
                messageId: lostMessageId,
                deliveryCancelled: true,
              },
              turnId: null,
              createdAt: "2026-01-01T00:00:02.000Z",
            },
            createdAt: "2026-01-01T00:00:02.000Z",
          }),
        );
      }
      await setSession("ready", null, "2026-01-01T00:00:03.000Z");
      await startTurn(followUpMessageId, "Carry on.", "2026-01-01T00:00:04.000Z");
      await harness.startReactor();

      await waitFor(() => harness.sendTurn.mock.calls.length >= 1);
      const request = harness.sendTurn.mock.calls[0]?.[0] as { input: string };
      expect(request.input).toContain("Carry on.");
      if (carried) expect(request.input).toContain("Plan the token expiry demo.");
      else expect(request.input).not.toContain("Plan the token expiry demo.");
    },
  );

  it("records carried predecessors as delivered so later turns do not carry them again", async () => {
    // Only the carrying turn's own message gets a native receipt. Its carried
    // predecessors stayed receipt-less, so every later turn in the carry
    // window folded them in again (thread b084bc7f, 2026-10-14: one "resume"
    // reached Claude four times).
    const harness = await createHarness({
      startReactor: false,
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "test-model",
      },
    });
    const threadId = ThreadId.make("thread-1");
    const strandedMessageId = asMessageId("user-stranded-once");
    const carryingMessageId = asMessageId("user-carrying");
    const startTurn = (messageId: MessageId, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-carry-once-${messageId}`),
          threadId,
          message: { messageId, role: "user", text, attachments: [] },
          interactionMode: "default",
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    await startTurn(strandedMessageId, "Stopped before it was sent.", "2026-01-01T00:00:00.000Z");
    const stranded = await Effect.runPromise(
      harness.threadWorkObligations
        .getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(strandedMessageId),
          kind: "active-turn-recovery",
        })
        .pipe(Effect.map(Option.getOrUndefined)),
    );
    if (stranded === undefined) throw new Error("no obligation for the stranded message");
    await Effect.runPromise(
      harness.threadWorkObligations.transition({
        obligationId: stranded.obligationId,
        expectedState: stranded.state,
        expectedAttempt: stranded.attempt,
        state: "cancelled",
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: "queued message stopped before it was sent",
        updatedAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await startTurn(carryingMessageId, "Sent after Stop.", "2026-01-01T00:00:02.000Z");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-carry-once-session-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.startReactor();

    await waitFor(() => harness.sendTurn.mock.calls.length >= 1);
    const request = harness.sendTurn.mock.calls[0]?.[0] as { input: string };
    expect(request.input).toContain("Stopped before it was sent.");
    expect(request.input).toContain("Sent after Stop.");

    const carriedReceipt = async () => {
      const model = await harness.readModel();
      return (
        model.threads
          .find((thread) => thread.id === threadId)
          ?.activities.some(
            (activity) =>
              activity.kind === "provider.queue.promoted" &&
              ((activity.payload as { messageIds?: string[] }).messageIds ?? []).includes(
                strandedMessageId,
              ),
          ) ?? false
      );
    };
    await waitFor(carriedReceipt);
  });

  it("recovers an already-projected Agent continuation after a server restart", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-agent-restart-source");
    const continuationTurnId = asTurnId("turn-agent-restart-continuation");
    const sourceMessageId = asMessageId("user-message-agent-restart-source");
    const assistantMessageId = asMessageId("assistant-message-agent-restart-source");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-restart-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-agent-restart-source"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Keep working autonomously until every requirement is verified.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-restart-source-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-restart-source-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: "One phase is complete; the remaining acceptance checks still need work.",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-restart-source-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-restart-source-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await waitFor(async () =>
      Option.isSome(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId,
            kind: "agent-continuation",
          }),
        ),
      ),
    );

    const continuationIds = agentAutoResumeIds({ threadId, completedTurnId: sourceTurnId });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: continuationIds.commandId,
        threadId,
        message: {
          messageId: continuationIds.messageId,
          role: "user",
          text: AGENT_CONTINUE_PROMPT,
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-restart-continuation-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: continuationTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:06.000Z",
        },
        createdAt: "2026-01-01T00:00:06.000Z",
      }),
    );

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: MessageId.make(`agent-continuation-recovery-delivery:${threadId}:${sourceTurnId}`),
      input: AGENT_CONTINUE_PROMPT,
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.filter((message) => message.inputOrigin === "agent-loop")).toHaveLength(
      1,
    );
  });

  it("continues an Agent-mode thread after a reactive provider turn when its background task ages out of grace", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const firstTurnId = asTurnId("turn-reactive-bg-first");
    const reactiveTurnId = asTurnId("turn-reactive-bg-wakeup");
    const sourceMessageId = asMessageId("user-message-reactive-bg");
    const firstAssistantId = asMessageId("assistant-reactive-bg-first");
    const reactiveAssistantId = asMessageId("assistant-reactive-bg-wakeup");

    // Timestamps well older than the 15-minute background-task grace window so
    // the hung background task on the reactive turn immediately ages out when
    // the reactor runs, reproducing a hung background render after wakeup.
    const t0 = "2026-01-01T00:00:00.000Z";
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const t3 = "2026-01-01T00:00:03.000Z";
    const t4 = "2026-01-01T00:00:04.000Z";
    const t5 = "2026-01-01T00:00:05.000Z";
    const t6 = "2026-01-01T00:00:06.000Z";
    const t7 = "2026-01-01T00:00:07.000Z";

    await harness.dispatch({
      type: "thread.interaction-mode.set",
      commandId: CommandId.make("cmd-reactive-bg-mode"),
      threadId,
      interactionMode: "agent",
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-reactive-bg-start"),
      threadId,
      message: {
        messageId: sourceMessageId,
        role: "user",
        text: "Run all tests and capture the renders.",
        attachments: [],
      },
      interactionMode: "agent",
      runtimeMode: "full-access",
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-reactive-bg-t1-run"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: firstTurnId,
        lastError: null,
        updatedAt: t1,
      },
      createdAt: t1,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-reactive-bg-task1-start"),
      threadId,
      activity: {
        id: EventId.make("act-reactive-bg-task1-start"),
        tone: "info",
        kind: "task.started",
        summary: "Run unit tests",
        payload: { taskId: "bg-task-1", taskType: "background" },
        turnId: firstTurnId,
        createdAt: t1,
      },
      createdAt: t1,
    });
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-reactive-bg-t1-delta"),
      threadId,
      messageId: firstAssistantId,
      delta: "Unit tests started in background.",
      turnId: firstTurnId,
      createdAt: t2,
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-reactive-bg-t1-complete"),
      threadId,
      messageId: firstAssistantId,
      turnId: firstTurnId,
      createdAt: t2,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-reactive-bg-t1-ready"),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: t3,
      },
      createdAt: t3,
    });

    // Background task 1 completes -> provider opens reactive turn 2 (no user turn.start),
    // starts a second background task that hangs, and finishes waiting on it.
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-reactive-bg-task1-done"),
      threadId,
      activity: {
        id: EventId.make("act-reactive-bg-task1-done"),
        tone: "info",
        kind: "task.completed",
        summary: "Run unit tests",
        payload: { taskId: "bg-task-1", status: "completed" },
        turnId: firstTurnId,
        createdAt: t4,
      },
      createdAt: t4,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-reactive-bg-t2-run"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: reactiveTurnId,
        lastError: null,
        updatedAt: t5,
      },
      createdAt: t5,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-reactive-bg-task2-start"),
      threadId,
      activity: {
        id: EventId.make("act-reactive-bg-task2-start"),
        tone: "info",
        kind: "task.started",
        summary: "Capture store renders",
        payload: { taskId: "bg-task-2", taskType: "background" },
        turnId: reactiveTurnId,
        createdAt: t5,
      },
      createdAt: t5,
    });
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-reactive-bg-t2-delta"),
      threadId,
      messageId: reactiveAssistantId,
      delta: "All tests passed. Standing by for the render pass to finish.",
      turnId: reactiveTurnId,
      createdAt: t6,
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-reactive-bg-t2-complete"),
      threadId,
      messageId: reactiveAssistantId,
      turnId: reactiveTurnId,
      createdAt: t6,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-reactive-bg-t2-ready"),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: t7,
      },
      createdAt: t7,
    });

    const firstObligation = await harness.obligationByKey({
      threadId,
      sourceTurnId: firstTurnId,
      kind: "agent-continuation",
    });
    expect(firstObligation?.state).toBe("cancelled");
    const reactiveObligation = await harness.obligationByKey({
      threadId,
      sourceTurnId: reactiveTurnId,
      kind: "agent-continuation",
    });
    expect(reactiveObligation?.state).toBe("pending");

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const continuationIds = agentAutoResumeIds({
      threadId,
      completedTurnId: reactiveTurnId,
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: continuationIds.messageId,
      input: AGENT_CONTINUE_PROMPT,
    });
  });

  it("cancels a superseded prior-turn continuation immediately even when a newer turn has a fresh background task", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const firstTurnId = asTurnId("turn-stale-continuation-first");
    const reactiveTurnId = asTurnId("turn-stale-continuation-reactive");
    const sourceMessageId = asMessageId("user-message-stale-continuation");
    const now = DateTime.formatIso(DateTime.nowUnsafe());

    await harness.dispatch({
      type: "thread.interaction-mode.set",
      commandId: CommandId.make("cmd-stale-cont-mode"),
      threadId,
      interactionMode: "agent",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-stale-cont-start"),
      threadId,
      message: {
        messageId: sourceMessageId,
        role: "user",
        text: "Run the task.",
        attachments: [],
      },
      interactionMode: "agent",
      runtimeMode: "full-access",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-stale-cont-t1-run"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: firstTurnId,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-stale-cont-t1-delta"),
      threadId,
      messageId: asMessageId("assistant-stale-cont-t1"),
      delta: "First turn waiting on background work.",
      turnId: firstTurnId,
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-stale-cont-t1-complete"),
      threadId,
      messageId: asMessageId("assistant-stale-cont-t1"),
      turnId: firstTurnId,
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-stale-cont-t1-ready"),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });

    // Simulate a legacy/raced sleeping Turn 1 obligation surviving after Turn 2 starts.
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-stale-cont-t2-run"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "full-access",
        activeTurnId: reactiveTurnId,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-stale-cont-t2-task"),
      threadId,
      activity: {
        id: EventId.make("act-stale-cont-t2-task"),
        tone: "info",
        kind: "task.started",
        summary: "Fresh background task",
        payload: { taskId: "fresh-bg-task", taskType: "background" },
        turnId: reactiveTurnId,
        createdAt: now,
      },
      createdAt: now,
    });
    // Re-arm the first turn's obligation to pending to test the reactor-side guard directly.
    const staleRow = (await harness.obligationByKey({
      threadId,
      sourceTurnId: firstTurnId,
      kind: "agent-continuation",
    }))!;
    await harness.transitionObligation({
      obligationId: staleRow.obligationId,
      expectedState: staleRow.state,
      expectedAttempt: staleRow.attempt,
      state: "pending",
      nextAttemptAt: null,
      claimedAt: null,
      leaseExpiresAt: null,
      blockedReason: null,
      updatedAt: now,
    });

    await harness.startReactor();
    await waitFor(async () => {
      const updated = await harness.obligationByKey({
        threadId,
        sourceTurnId: firstTurnId,
        kind: "agent-continuation",
      });
      return updated?.state === "cancelled";
    });
    const finalRow = await harness.obligationByKey({
      threadId,
      sourceTurnId: firstTurnId,
      kind: "agent-continuation",
    });
    expect(finalRow?.state).toBe("cancelled");
    expect(finalRow?.blockedReason).toBe("source turn is no longer continuable");
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("redispatches an Agent continuation whose prior provider turn completed empty", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-agent-empty-source");
    const emptyContinuationTurnId = asTurnId("turn-agent-empty-continuation");
    const sourceMessageId = asMessageId("user-message-agent-empty-source");
    const assistantMessageId = asMessageId("assistant-message-agent-empty-source");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-empty-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-agent-empty-source"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Keep working until the remaining acceptance checks pass.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-empty-source-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-empty-source-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: "One phase is complete; more work remains.",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-empty-source-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-empty-source-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    const continuationIds = agentAutoResumeIds({ threadId, completedTurnId: sourceTurnId });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: continuationIds.commandId,
        threadId,
        message: {
          messageId: continuationIds.messageId,
          role: "user",
          text: AGENT_CONTINUE_PROMPT,
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await Effect.runPromise(
      harness.projectionTurns.deletePendingTurnStart({
        threadId,
        messageId: continuationIds.messageId,
      }),
    );
    await Effect.runPromise(
      harness.projectionTurns.upsertByTurnId({
        threadId,
        turnId: emptyContinuationTurnId,
        pendingMessageId: continuationIds.messageId,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        state: "completed",
        requestedAt: "2026-01-01T00:00:05.000Z",
        startedAt: "2026-01-01T00:00:06.000Z",
        completedAt: "2026-01-01T00:00:07.000Z",
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      }),
    );

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: MessageId.make(`agent-continuation-recovery-delivery:${threadId}:${sourceTurnId}`),
      input: AGENT_CONTINUE_PROMPT,
    });

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "agent-continuation" });
    await waitFor(async () => (await readObligation())?.state === "sleeping");
    expect((await readObligation())?.blockedReason).toBe("provider continuation is not running");
  });

  it("recovers a Default-mode active turn with the plain resume sentence", async () => {
    // Observed live 2026-08-14: a Default-mode chat whose turn died mid-flight
    // received the Agent-mode autonomous-continue wall (AGENT_STOP contract)
    // as a visible browser message. Crash recovery must keep nudging, but the
    // autonomy contract belongs to Agent mode only.
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-default-recovery-source");
    const sourceMessageId = asMessageId("user-message-default-recovery");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-default-recovery-mode"),
        threadId,
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-default-recovery-start"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "try again",
          attachments: [],
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-default-recovery-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: MessageId.make(`active-turn-recovery-delivery:${threadId}:${sourceMessageId}`),
      input: RESUME_PROMPT,
    });
  });

  it("adopts a persisted active-turn recovery with output but retries one that completed empty", async () => {
    const harness = await createHarness({ startReactor: false });
    const scenarios = [
      { suffix: "output", producedOutput: true },
      { suffix: "empty", producedOutput: false },
    ] as const;

    for (const scenario of scenarios) {
      const threadId = ThreadId.make(`thread-active-recovery-${scenario.suffix}`);
      const sourceMessageId = asMessageId(`message-active-recovery-${scenario.suffix}`);
      const sourceTurnId = asTurnId(`turn-active-recovery-source-${scenario.suffix}`);
      const recoveryTurnId = asTurnId(`turn-active-recovery-delivery-${scenario.suffix}`);
      const recoveryMessageId = MessageId.make(
        `active-turn-recovery-delivery:${threadId}:${sourceMessageId}`,
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-active-recovery-thread-${scenario.suffix}`),
          threadId,
          projectId: asProjectId("project-1"),
          title: `Active recovery ${scenario.suffix}`,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-active-recovery-start-${scenario.suffix}`),
          threadId,
          message: {
            messageId: sourceMessageId,
            role: "user",
            text: "Continue the interrupted work.",
            attachments: [],
          },
          interactionMode: "default",
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await Effect.runPromise(
        harness.projectionTurns.deletePendingTurnStart({ threadId, messageId: sourceMessageId }),
      );
      await Effect.runPromise(
        harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId: sourceTurnId,
          pendingMessageId: sourceMessageId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "completed",
          requestedAt: "2026-01-01T00:00:01.000Z",
          startedAt: "2026-01-01T00:00:02.000Z",
          completedAt: "2026-01-01T00:00:03.000Z",
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        }),
      );
      await Effect.runPromise(
        harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId: recoveryTurnId,
          pendingMessageId: recoveryMessageId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "completed",
          requestedAt: "2026-01-01T00:00:04.000Z",
          startedAt: "2026-01-01T00:00:05.000Z",
          completedAt: "2026-01-01T00:00:06.000Z",
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        }),
      );
      if (scenario.producedOutput) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: CommandId.make("cmd-active-recovery-output-delta"),
            threadId,
            messageId: asMessageId("assistant-active-recovery-output"),
            delta: "The interrupted work is complete.",
            turnId: recoveryTurnId,
            createdAt: "2026-01-01T00:00:05.500Z",
          }),
        );
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: CommandId.make("cmd-active-recovery-output-complete"),
            threadId,
            messageId: asMessageId("assistant-active-recovery-output"),
            turnId: recoveryTurnId,
            createdAt: "2026-01-01T00:00:06.000Z",
          }),
        );
      }
    }

    await harness.startReactor();
    const readWork = (suffix: "output" | "empty") =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId: ThreadId.make(`thread-active-recovery-${suffix}`),
            sourceTurnId: activeTurnWorkSourceId(asMessageId(`message-active-recovery-${suffix}`)),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );
    await waitFor(async () => (await readWork("output"))?.state === "completed");
    await waitFor(async () => (await readWork("empty"))?.state === "sleeping");

    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-active-recovery-empty"),
      messageId: MessageId.make(
        "active-turn-recovery-delivery:thread-active-recovery-empty:message-active-recovery-empty",
      ),
      input: RESUME_PROMPT,
    });
    expect((await readWork("empty"))?.blockedReason).toBe(
      "provider startup resume left no running session to supervise",
    );
  });

  it("does not deliver an already-projected Agent continuation after leaving Agent mode", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-agent-mode-exit-source");
    const sourceMessageId = asMessageId("user-message-agent-mode-exit-source");
    const assistantMessageId = asMessageId("assistant-message-agent-mode-exit-source");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-mode-exit-agent"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-agent-mode-exit-source"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Keep working autonomously until every requirement is verified.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-mode-exit-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-mode-exit-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: "One phase is complete; more work remains.",
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-mode-exit-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-mode-exit-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await waitFor(async () =>
      Option.isSome(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId,
            kind: "agent-continuation",
          }),
        ),
      ),
    );

    const continuationIds = agentAutoResumeIds({ threadId, completedTurnId: sourceTurnId });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: continuationIds.commandId,
        threadId,
        message: {
          messageId: continuationIds.messageId,
          role: "user",
          text: AGENT_CONTINUE_PROMPT,
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-mode-exit-default"),
        threadId,
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:06.000Z",
      }),
    );

    await harness.startReactor();
    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "agent-continuation" });
    await waitFor(async () => (await readObligation())?.state === "cancelled");

    const obligation = await readObligation();
    expect(obligation?.blockedReason).toContain("no longer in Agent mode");
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.interactionMode).toBe("default");
    expect(thread?.messages.filter((message) => message.inputOrigin === "agent-loop")).toHaveLength(
      1,
    );
  });

  it("resumes a completed authentication-failure turn without projecting a user message", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-auth-resume-source");
    const sourceMessageId = asMessageId("user-message-auth-resume-source");
    const assistantMessageId = asMessageId("assistant-message-auth-resume-source");
    const authFailure = "Failed to authenticate: OAuth session expired and could not be refreshed";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-auth-resume-agent-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-auth-resume-source"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Continue the task after authentication recovers.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-auth-resume-source-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-auth-resume-source-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: authFailure,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-auth-resume-source-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-auth-resume-source-error"),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: authFailure,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId,
          kind: "authentication-resume",
        }),
      ),
    );
    expect(
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: obligation.obligationId,
          expectedState: "blocked-authentication",
          expectedAttempt: obligation.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:05.000Z",
        }),
      ),
    ).toBe(true);

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: MessageId.make(`provider-auth-resume-delivery:${threadId}:${sourceTurnId}`),
      input: AGENT_CONTINUE_PROMPT,
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);
  });

  it("redispatches an authentication resume whose prior provider turn completed empty", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-auth-empty-source");
    const emptyDeliveryTurnId = asTurnId("turn-auth-empty-delivery");
    const sourceMessageId = asMessageId("user-message-auth-empty-source");
    const assistantMessageId = asMessageId("assistant-message-auth-empty-source");
    const deliveryMessageId = MessageId.make(
      `provider-auth-resume-delivery:${threadId}:${sourceTurnId}`,
    );
    const authFailure = "Failed to authenticate: OAuth session expired and could not be refreshed";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-auth-empty-agent-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-auth-empty-source"),
        threadId,
        message: {
          messageId: sourceMessageId,
          role: "user",
          text: "Continue the task after authentication recovers.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-auth-empty-source-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-auth-empty-source-delta"),
        threadId,
        messageId: assistantMessageId,
        delta: authFailure,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-auth-empty-source-complete"),
        threadId,
        messageId: assistantMessageId,
        turnId: sourceTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-auth-empty-source-error"),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: authFailure,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId,
          kind: "authentication-resume",
        }),
      ),
    );
    expect(
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: obligation.obligationId,
          expectedState: "blocked-authentication",
          expectedAttempt: obligation.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:05.000Z",
        }),
      ),
    ).toBe(true);
    await Effect.runPromise(
      harness.projectionTurns.upsertByTurnId({
        threadId,
        turnId: emptyDeliveryTurnId,
        pendingMessageId: deliveryMessageId,
        sourceProposedPlanThreadId: null,
        sourceProposedPlanId: null,
        assistantMessageId: null,
        state: "completed",
        requestedAt: "2026-01-01T00:00:05.000Z",
        startedAt: "2026-01-01T00:00:06.000Z",
        completedAt: "2026-01-01T00:00:07.000Z",
        checkpointTurnCount: null,
        checkpointRef: null,
        checkpointStatus: null,
        checkpointFiles: [],
      }),
    );

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      messageId: deliveryMessageId,
      input: AGENT_CONTINUE_PROMPT,
    });

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "authentication-resume" });
    await waitFor(async () => (await readObligation())?.state === "sleeping");
    expect((await readObligation())?.blockedReason).toBe(
      "provider authentication resume is not running",
    );
  });

  it.each([
    { name: "Agent continuation", kind: "agent-continuation" as const },
    { name: "authentication resume", kind: "authentication-resume" as const },
  ])(
    "uses the admitted non-receipt route for a $name after a provider switch",
    async ({ kind }) => {
      const obligationProviderInstanceId = ProviderInstanceId.make("receipt-provider");
      const admittedProviderInstanceId = ProviderInstanceId.make("nonreceipt-provider");
      const capabilityReads: Array<ProviderInstanceId> = [];
      const nativeRouteCapabilityReads: Array<ProviderInstanceId> = [];
      const harness = await createHarness({
        startReactor: false,
        threadModelSelection: {
          instanceId: obligationProviderInstanceId,
          model: "test-model",
        },
        getCapabilitiesEffect: (instanceId) =>
          Effect.sync(() => {
            capabilityReads.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              messageDeliveryReceipts: instanceId === obligationProviderInstanceId,
            };
          }),
        nativeRouteCapabilitiesEffect: (instanceId) =>
          Effect.sync(() => {
            nativeRouteCapabilityReads.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              messageDeliveryReceipts: false,
            };
          }),
      });
      const work = await seedRoutedReceiptWork(harness, {
        kind,
        suffix: "receipt-to-nonreceipt",
        obligationProviderInstanceId,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(`cmd-routed-receipt-switch-${kind}`),
          threadId: work.threadId,
          modelSelection: {
            instanceId: admittedProviderInstanceId,
            model: "test-model",
          },
        }),
      );
      await Effect.runPromise(
        harness.startSession(work.threadId, {
          threadId: work.threadId,
          provider: ProviderDriverKind.make(String(admittedProviderInstanceId)),
          providerInstanceId: admittedProviderInstanceId,
          cwd: "/tmp/provider-project",
          runtimeMode: "approval-required",
        }),
      );

      await harness.startReactor();
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);
      const readObligation = () =>
        harness.obligationByKey({
          threadId: work.threadId,
          sourceTurnId: work.sourceTurnId,
          kind,
        });
      await waitFor(async () => (await readObligation())?.state === "sleeping");

      expect(nativeRouteCapabilityReads).toEqual([admittedProviderInstanceId]);
      expect((await readObligation())?.blockedReason).toBe(
        kind === "agent-continuation"
          ? "provider continuation is not running"
          : "provider authentication resume is not running",
      );
    },
  );

  it.each([
    { name: "Agent continuation", kind: "agent-continuation" as const },
    { name: "authentication resume", kind: "authentication-resume" as const },
  ])(
    "requires the admitted receipt route for a $name without a post-acceptance capability lookup",
    async ({ kind }) => {
      const obligationProviderInstanceId = ProviderInstanceId.make("nonreceipt-provider");
      const admittedProviderInstanceId = ProviderInstanceId.make("receipt-provider");
      const capabilityReads: Array<ProviderInstanceId> = [];
      const nativeRouteCapabilityReads: Array<ProviderInstanceId> = [];
      let registryEntryAvailable = true;
      let nativeAccepted = false;
      const harness = await createHarness({
        startReactor: false,
        threadModelSelection: {
          instanceId: obligationProviderInstanceId,
          model: "test-model",
        },
        getCapabilitiesEffect: (instanceId) =>
          Effect.sync(() => {
            if (!registryEntryAvailable) {
              throw new Error("admitted provider registry entry was removed");
            }
            capabilityReads.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              messageDeliveryReceipts: instanceId === admittedProviderInstanceId,
            };
          }),
        nativeRouteCapabilitiesEffect: (instanceId) =>
          Effect.sync(() => {
            nativeRouteCapabilityReads.push(instanceId);
            return {
              sessionModelSwitch: "in-session" as const,
              messageDeliveryReceipts: true,
            };
          }),
        sendTurnEffect: (rawInput) =>
          Effect.sync(() => {
            const request = rawInput as ProviderSendTurnInput;
            nativeAccepted = true;
            registryEntryAvailable = false;
            return {
              threadId: request.threadId,
              turnId: asTurnId(`turn-routed-receipt-${kind}`),
            };
          }),
      });
      const work = await seedRoutedReceiptWork(harness, {
        kind,
        suffix: "nonreceipt-to-receipt",
        obligationProviderInstanceId,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make(`cmd-routed-receipt-switch-${kind}`),
          threadId: work.threadId,
          modelSelection: {
            instanceId: admittedProviderInstanceId,
            model: "test-model",
          },
        }),
      );
      await Effect.runPromise(
        harness.startSession(work.threadId, {
          threadId: work.threadId,
          provider: ProviderDriverKind.make(String(admittedProviderInstanceId)),
          providerInstanceId: admittedProviderInstanceId,
          cwd: "/tmp/provider-project",
          runtimeMode: "approval-required",
        }),
      );

      await harness.startReactor();
      await waitFor(() => nativeAccepted);
      const readObligation = () =>
        harness.obligationByKey({
          threadId: work.threadId,
          sourceTurnId: work.sourceTurnId,
          kind,
        });
      await Effect.runPromise(Effect.yieldNow);
      expect(await readObligation()).toMatchObject({ state: "executing" });
      expect(nativeRouteCapabilityReads).toEqual([admittedProviderInstanceId]);

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`cmd-routed-receipt-delivered-${kind}`),
          threadId: work.threadId,
          activity: {
            id: EventId.make(`activity-routed-receipt-delivered-${kind}`),
            tone: "info",
            kind: "message.delivered",
            summary: "Message delivered to the provider",
            payload: { messageId: work.deliveryMessageId },
            turnId: null,
            createdAt: "2026-01-01T00:00:06.000Z",
          },
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );
      await waitFor(async () => (await readObligation())?.state === "sleeping");
      expect(nativeRouteCapabilityReads).toEqual([admittedProviderInstanceId]);
    },
  );

  it("does not let route replacement preempt an already-emitted lagging receipt", async () => {
    const admittedProviderInstanceId = ProviderInstanceId.make("receipt-provider");
    const harness = await createHarness({
      startReactor: false,
      threadModelSelection: {
        instanceId: admittedProviderInstanceId,
        model: "test-model",
      },
      nativeRouteCapabilitiesEffect: () =>
        Effect.succeed({
          sessionModelSwitch: "in-session" as const,
          messageDeliveryReceipts: true,
        }),
    });
    const work = await seedRoutedReceiptWork(harness, {
      kind: "agent-continuation",
      suffix: "lagging-receipt-after-replacement",
      obligationProviderInstanceId: admittedProviderInstanceId,
    });
    await Effect.runPromise(
      harness.startSession(work.threadId, {
        threadId: work.threadId,
        provider: ProviderDriverKind.make(String(admittedProviderInstanceId)),
        providerInstanceId: admittedProviderInstanceId,
        cwd: "/tmp/provider-project",
        runtimeMode: "approval-required",
      }),
    );

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const readObligation = () =>
      harness.obligationByKey({
        threadId: work.threadId,
        sourceTurnId: work.sourceTurnId,
        kind: "agent-continuation",
      });
    await waitFor(async () => (await readObligation())?.state === "executing");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-routed-receipt-route-replaced"),
        threadId: work.threadId,
        session: {
          threadId: work.threadId,
          status: "ready",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("replacement-provider"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:07.000Z",
        },
        createdAt: "2026-01-01T00:00:07.000Z",
      }),
    );
    await Effect.runPromise(Effect.yieldNow);
    expect(await readObligation()).toMatchObject({ state: "executing" });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-routed-receipt-route-lagging-delivery"),
        threadId: work.threadId,
        activity: {
          id: EventId.make("activity-routed-receipt-route-lagging-delivery"),
          tone: "info",
          kind: "message.delivered",
          summary: "Message delivered to the provider",
          payload: { messageId: work.deliveryMessageId },
          turnId: null,
          createdAt: "2026-01-01T00:00:08.000Z",
        },
        createdAt: "2026-01-01T00:00:08.000Z",
      }),
    );
    await waitFor(async () => (await readObligation())?.state === "sleeping");
    expect((await readObligation())?.blockedReason).toBe("provider continuation is not running");
  });

  it.each(["default", "plan"] as const)(
    "cancels a preexisting authentication resume after the thread moves to %s mode",
    async (interactionMode) => {
      const providerInstanceId = ProviderInstanceId.make("codex");
      const harness = await createHarness({ startReactor: false });
      const work = await seedRoutedReceiptWork(harness, {
        kind: "authentication-resume",
        suffix: `persisted-${interactionMode}`,
        obligationProviderInstanceId: providerInstanceId,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`cmd-auth-resume-mode-${interactionMode}`),
          threadId: work.threadId,
          interactionMode,
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );

      await harness.startReactor();
      const readObligation = () =>
        harness.obligationByKey({
          threadId: work.threadId,
          sourceTurnId: work.sourceTurnId,
          kind: "authentication-resume",
        });
      await waitFor(async () => (await readObligation())?.state === "cancelled");

      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(await readObligation()).toMatchObject({
        state: "cancelled",
        blockedReason: "authentication resume requires Agent mode",
      });
    },
  );

  it("dispatches twenty authentication resumes once each with concurrency two and keeps empty acknowledgements retryable", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadCount = 20;
    const authFailure = "Failed to authenticate: OAuth session expired and could not be refreshed";
    const threadIds = Array.from({ length: threadCount }, (_, index) =>
      ThreadId.make(`thread-auth-mass-${index}`),
    );
    const sourceTurnIdFor = (index: number) => asTurnId(`turn-auth-mass-${index}`);

    for (let index = 0; index < threadCount; index += 1) {
      const threadId = threadIds[index]!;
      const sourceTurnId = sourceTurnIdFor(index);
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`cmd-auth-mass-create-${index}`),
          threadId,
          projectId: asProjectId("project-1"),
          title: `Auth mass thread ${index}`,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "agent",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-auth-mass-turn-${index}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-auth-mass-${index}`),
            role: "user",
            text: "Continue the task after authentication recovers.",
            attachments: [],
          },
          interactionMode: "agent",
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-auth-mass-running-${index}`),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: sourceTurnId,
            lastError: null,
            updatedAt: "2026-01-01T00:00:01.000Z",
          },
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await Effect.runPromise(
        harness.projectionTurns.deletePendingTurnStart({
          threadId,
          messageId: asMessageId(`user-message-auth-mass-${index}`),
        }),
      );
      await Effect.runPromise(
        harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId: sourceTurnId,
          pendingMessageId: asMessageId(`user-message-auth-mass-${index}`),
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "running",
          requestedAt: "2026-01-01T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:01.000Z",
          completedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make(`cmd-auth-mass-delta-${index}`),
          threadId,
          messageId: asMessageId(`assistant-message-auth-mass-${index}`),
          delta: authFailure,
          turnId: sourceTurnId,
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.make(`cmd-auth-mass-complete-${index}`),
          threadId,
          messageId: asMessageId(`assistant-message-auth-mass-${index}`),
          turnId: sourceTurnId,
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-auth-mass-stopped-${index}`),
          threadId,
          session: {
            threadId,
            status: "stopped",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: authFailure,
            updatedAt: "2026-01-01T00:00:04.000Z",
          },
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-auth-mass-error-${index}`),
          threadId,
          session: {
            threadId,
            status: "error",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: authFailure,
            updatedAt: "2026-01-01T00:00:05.000Z",
          },
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
    }

    const pausedReadModel = await harness.readModel();
    for (let index = 0; index < threadCount; index += 1) {
      const threadId = threadIds[index]!;
      const obligation = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: sourceTurnIdFor(index),
            kind: "authentication-resume",
          }),
        ),
      );
      expect(obligation.state).toBe("blocked-authentication");
      const thread = pausedReadModel.threads.find((entry) => entry.id === threadId);
      expect(thread?.latestTurn?.state).toBe("incomplete");
    }

    let inFlight = 0;
    let peakInFlight = 0;
    let dispatchedTurns = 0;
    let releaseFirstWave!: () => void;
    const firstWaveGate = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    harness.sendTurn.mockImplementation((request: unknown, options) =>
      Effect.gen(function* () {
        yield* Effect.sync(() =>
          options?.onNativeDispatchRoute?.({
            providerInstanceId: ProviderInstanceId.make("codex"),
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          }),
        );
        yield* options?.onNativeDispatch ?? Effect.void;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        if (inFlight >= 2) {
          // Give any extra eager fiber a scheduling turn to surface accidental over-concurrency.
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          releaseFirstWave();
        } else if (dispatchedTurns === 0) {
          yield* Effect.promise(() => firstWaveGate);
        }
        inFlight -= 1;
        dispatchedTurns += 1;
        const requestThreadId =
          typeof request === "object" && request !== null && "threadId" in request
            ? (request as { threadId: ThreadId }).threadId
            : ThreadId.make("thread-auth-mass-unknown");
        return {
          threadId: requestThreadId,
          turnId: asTurnId(`turn-auth-mass-resume-${dispatchedTurns}`),
        };
      }),
    );

    // Reactor startup runs the authentication recovery sweep against the
    // already-authenticated provider snapshot, releasing every paused thread.
    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === threadCount);
    await waitFor(async () => {
      for (let index = 0; index < threadCount; index += 1) {
        const obligation = await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId: threadIds[index]!,
            sourceTurnId: sourceTurnIdFor(index),
            kind: "authentication-resume",
          }),
        );
        if (Option.getOrNull(obligation)?.state !== "sleeping") return false;
      }
      return true;
    });

    expect(harness.sendTurn.mock.calls).toHaveLength(threadCount);
    const deliveredMessageIds = harness.sendTurn.mock.calls.map(
      (call) => (call[0] as { messageId: MessageId }).messageId,
    );
    const expectedMessageIds = threadIds.map((threadId, index) =>
      MessageId.make(`provider-auth-resume-delivery:${threadId}:${sourceTurnIdFor(index)}`),
    );
    expect([...deliveredMessageIds].sort()).toEqual([...expectedMessageIds].sort());
    expect(peakInFlight).toBe(2);

    for (let index = 0; index < threadCount; index += 1) {
      const obligation = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId: threadIds[index]!,
            sourceTurnId: sourceTurnIdFor(index),
            kind: "authentication-resume",
          }),
        ),
      );
      expect(obligation.blockedReason).toBe("provider authentication resume is not running");
    }

    const resumedReadModel = await harness.readModel();
    for (const threadId of threadIds) {
      const thread = resumedReadModel.threads.find((entry) => entry.id === threadId);
      expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);
    }
  });

  it.each([
    { name: "main thread", threadId: ThreadId.make("thread-1"), isSideChat: false },
    {
      name: "side chat",
      threadId: ThreadId.make("thread-agent-stop-race-side-chat"),
      isSideChat: true,
    },
  ])(
    "does not continue a $name from cached commentary after its final Agent reply stops",
    async ({ threadId, isSideChat }) => {
      const harness = await createHarness();
      const turnId = asTurnId("turn-agent-stop-after-commentary");
      const now = "2026-01-01T00:00:00.000Z";

      if (isSideChat) {
        await harness.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd-agent-stop-race-side-chat-fork"),
          threadId,
          sourceThreadId: ThreadId.make("thread-1"),
          title: "Agent stop race side chat",
          isSideChat: true,
          createdAt: now,
        });
        await waitFor(() => harness.forkSessionBinding.mock.calls.length === 1);
      }

      await harness.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-agent-stop-race-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: now,
      });
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-agent-stop-race-turn"),
        threadId,
        message: {
          messageId: asMessageId("user-message-agent-stop-race"),
          role: "user",
          text: "Work autonomously until completion.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: now,
      });
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);

      await harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-stop-race-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      await harness.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-stop-race-commentary-delta"),
        threadId,
        messageId: asMessageId("assistant-message-agent-stop-race-commentary"),
        delta: "One verification phase is complete; I am checking the release next.",
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      });
      await harness.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-stop-race-commentary-complete"),
        threadId,
        messageId: asMessageId("assistant-message-agent-stop-race-commentary"),
        turnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      });

      // Let the reactor cache the completed commentary while the provider turn
      // remains running. This is the stale candidate that previously escaped
      // after the later terminal response.
      await harness.drain();

      await harness.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-agent-stop-race-final-delta"),
        threadId,
        messageId: asMessageId("assistant-message-agent-stop-race-final"),
        delta: "Everything requested is finished and verified. AGENT_STOP",
        turnId,
        createdAt: "2026-01-01T00:00:04.000Z",
      });
      await harness.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-agent-stop-race-final-complete"),
        threadId,
        messageId: asMessageId("assistant-message-agent-stop-race-final"),
        turnId,
        createdAt: "2026-01-01T00:00:05.000Z",
      });
      await harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-agent-stop-race-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:06.000Z",
        },
        createdAt: "2026-01-01T00:00:06.000Z",
      });

      await harness.drain();
      expect(harness.sendTurn).toHaveBeenCalledTimes(1);
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      expect(thread?.messages.at(-1)).toMatchObject({
        role: "assistant",
        text: "Everything requested is finished and verified. AGENT_STOP",
      });
    },
  );

  it("recovers a stranded completed Agent turn when the server starts", async () => {
    const harness = await createHarness({ startReactor: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-agent-before-restart");
    const now = "2026-01-01T00:00:00.000Z";

    await harness.dispatch({
      type: "thread.interaction-mode.set",
      commandId: CommandId.make("cmd-agent-before-restart-mode"),
      threadId,
      interactionMode: "agent",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-agent-before-restart-turn"),
      threadId,
      message: {
        messageId: asMessageId("user-message-agent-before-restart"),
        role: "user",
        text: "Work autonomously until completion.",
        attachments: [],
      },
      interactionMode: "agent",
      runtimeMode: "approval-required",
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-agent-before-restart-running"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: turnId,
        lastError: null,
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    const blockedReply =
      "I am blocked on the current directive because the upstream account returned 402. " +
      "I completed the reusable pipeline and inventory, but additional model generation is still " +
      "required before the requested result is finished. No terminal stop signal was emitted.";
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-agent-before-restart-delta"),
      threadId,
      messageId: asMessageId("assistant-message-agent-before-restart"),
      delta: blockedReply,
      turnId,
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-agent-before-restart-complete"),
      threadId,
      messageId: asMessageId("assistant-message-agent-before-restart"),
      turnId,
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-agent-before-restart-ready"),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-01-01T00:00:04.000Z",
      },
      createdAt: "2026-01-01T00:00:04.000Z",
    });

    await waitFor(async () =>
      Option.isSome(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: turnId,
            kind: "agent-continuation",
          }),
        ),
      ),
    );
    expect(harness.sendTurn).not.toHaveBeenCalled();
    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId,
      input: AGENT_CONTINUE_PROMPT,
    });
  });

  it("marks turns from a side-chat fork for provider isolation guidance", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await harness.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("cmd-side-chat-fork"),
      threadId: ThreadId.make("thread-side-chat"),
      sourceThreadId: ThreadId.make("thread-1"),
      title: "Thread (side chat)",
      isSideChat: true,
      createdAt: now,
    });
    await waitFor(() => harness.forkSessionBinding.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find(
        (entry) => entry.id === ThreadId.make("thread-side-chat"),
      );
      return thread?.session?.providerInstanceId === ProviderInstanceId.make("codex");
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-side-chat-turn-start"),
      threadId: ThreadId.make("thread-side-chat"),
      message: {
        messageId: asMessageId("user-message-side-chat"),
        role: "user",
        text: "Investigate this independently.",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: now,
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-side-chat"),
      input: "Investigate this independently.",
      isSideChat: true,
    });
  });

  it("holds a side chat's first turn until its fork has copied the conversation", async () => {
    // 2026-09-25: the scheduler delivered a side chat's first message while the
    // fork was still copying a long conversation. The fork's idle session write
    // then landed on the live turn and settled it, so the chat read "done" for
    // the whole time the provider kept working.
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-side-chat-slow-fork");
    const messageId = asMessageId("user-message-slow-fork");
    const now = "2026-01-01T00:00:00.000Z";
    let finishCopy!: () => void;
    const forkCopied = new Promise<void>((resolve) => {
      finishCopy = resolve;
    });
    const copyFork = harness.forkSessionBinding.getMockImplementation()!;
    harness.forkSessionBinding.mockImplementation((forkInput) =>
      Effect.promise(() => forkCopied).pipe(Effect.andThen(copyFork(forkInput))),
    );

    await harness.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("cmd-slow-fork"),
      threadId,
      sourceThreadId: ThreadId.make("thread-1"),
      title: "Slow fork side chat",
      isSideChat: true,
      createdAt: now,
    });
    await waitFor(() => harness.forkSessionBinding.mock.calls.length === 1);
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-slow-fork-turn"),
      threadId,
      message: { messageId, role: "user", text: "Look into it.", attachments: [] },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: now,
    });
    // The poll finds the delivery while the fork is still copying, and it is
    // handed back instead of starting a session without the parent's context.
    await harness.wakeScheduler();
    const deliveryKey = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery",
    } as const;
    await waitFor(
      async () =>
        (await harness.obligationByKey(deliveryKey))?.blockedReason ===
        PENDING_FORK_DELIVERY_REASON,
    );
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn).not.toHaveBeenCalled();

    // Settling the fork re-arms the delivery and wakes the scheduler.
    finishCopy();
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).not.toBe("stopped");
  });

  it("never settles a side chat's running turn with a fork that finishes after it started", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-side-chat-fork-after-start");
    const now = "2026-01-01T00:00:00.000Z";
    const activeTurnId = TurnId.make("side-chat-first-turn");
    // The first turn wins the race and is running when the copy lands.
    const copyFork = harness.forkSessionBinding.getMockImplementation()!;
    harness.forkSessionBinding.mockImplementation((forkInput) =>
      harness.engine
        .dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-fork-after-start-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        })
        .pipe(Effect.orDie, Effect.andThen(copyFork(forkInput))),
    );

    await harness.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("cmd-fork-after-start"),
      threadId,
      sourceThreadId: ThreadId.make("thread-1"),
      title: "Side chat",
      isSideChat: true,
      createdAt: now,
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(activeTurnId);
  });

  for (const status of ["starting", "ready", "running", "stopped"] as const) {
    it(`clears failed fork preparation without overwriting a ${status} successor`, async () => {
      const harness = await createHarness();
      const threadId = ThreadId.make(`failed-fork-${status}`);
      const now = "2026-01-01T00:00:00.000Z";
      harness.forkSessionBinding.mockImplementation(() =>
        harness.engine
          .dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`fork-state-${status}`),
            threadId,
            session: {
              threadId,
              status,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "approval-required",
              activeTurnId: status === "running" ? TurnId.make("successor-turn") : null,
              lastError: null,
              updatedAt: now,
            },
            createdAt: now,
          })
          .pipe(
            Effect.orDie,
            Effect.andThen(
              Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "thread/fork",
                  detail: "failed to prepare paginated fork",
                }),
              ),
            ),
          ),
      );
      await harness.dispatch({
        type: "thread.fork",
        commandId: CommandId.make(`failed-fork-${status}`),
        threadId,
        sourceThreadId: ThreadId.make("thread-1"),
        title: "Blank side chat",
        isSideChat: true,
        createdAt: now,
      });
      await harness.drain();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session?.status).toBe(status === "starting" ? "error" : status);
      expect(thread?.session?.lastError).toBe(
        status === "starting"
          ? "Could not prepare the conversation fork. failed to prepare paginated fork"
          : null,
      );
      expect(thread?.messages).toHaveLength(0);
      expect(harness.stopSession).not.toHaveBeenCalled();
    });
  }

  it("starts cross-provider forks fresh instead of cloning an incompatible session id", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-cross-provider-side-chat");
    const now = "2026-01-01T00:00:00.000Z";

    await harness.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("cmd-cross-provider-side-chat-fork"),
      threadId,
      sourceThreadId: ThreadId.make("thread-1"),
      title: "Claude side chat",
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
      },
      runtimeMode: "approval-required",
      interactionMode: "agent",
      isSideChat: true,
      createdAt: now,
    });
    await harness.drain();

    expect(harness.forkSessionBinding).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    expect(readModel.threads.find((thread) => thread.id === threadId)).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-fable-5",
      },
      runtimeMode: "approval-required",
      interactionMode: "agent",
      isSideChat: true,
      session: null,
    });
  });

  effectIt.effect("retains authoritative ready after the pending provider handshake", () =>
    Effect.gen(function* () {
      const releaseStart = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            Deferred.await(releaseStart).pipe(
              Effect.as({ ...session, updatedAt: "2026-01-01T00:00:01.000Z" }),
            ),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-slow-provider"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-slow-provider"),
          role: "user",
          text: "start slowly",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      const duringStartup = yield* Effect.promise(() => harness.readModel());
      expect(
        duringStartup.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
          ?.status,
      ).toBe("starting");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("native-ready-during-handshake"),
        threadId: ThreadId.make("thread-1"),
        createdAt: "2026-01-01T00:00:01.000Z",
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
      });
      yield* Deferred.succeed(releaseStart, undefined);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.drainEffect;
      const after = yield* Effect.promise(harness.readModel);
      expect(
        after.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session?.status,
      ).toBe("ready");
    }),
  );

  effectIt.effect("projects starting before a slow provider session finishes", () =>
    Effect.gen(function* () {
      const releaseStart = yield* Deferred.make<void>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) => Deferred.await(releaseStart).pipe(Effect.as(session)),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-slow-provider"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-slow-provider"),
          role: "user",
          text: "start slowly",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      const duringStartup = yield* Effect.promise(() => harness.readModel());
      expect(
        duringStartup.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
          ?.status,
      ).toBe("starting");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
    }),
  );

  it.each([
    {
      name: "recovers a Codex startup retry without publishing a failure or resending the prompt",
      builder: false,
      recovers: true,
    },
    {
      name: "retries a fresh Vibe builder Resume during a projection gap",
      builder: true,
      projectionGap: true,
      recovers: true,
    },
    {
      name: "retries a Vibe builder startup timeout once before delivery",
      builder: true,
      recovers: true,
    },
    {
      name: "retries a Vibe builder after deletion and a startup timeout",
      builder: true,
      erase: true,
      recovers: true,
    },
    {
      name: "retries a Vibe builder startup timeout once before cancellation",
      builder: true,
      recovers: false,
    },
    {
      name: "retries a Vibe reviewer startup timeout before delivery",
      builder: false,
      reviewer: true,
      recovers: true,
    },
    {
      name: "retries a Vibe reviewer startup during a projection gap",
      builder: false,
      reviewer: true,
      projectionGap: true,
      recovers: true,
    },
    {
      name: "keeps a wrapped Vibe reviewer isolation error terminal",
      builder: false,
      reviewer: true,
      isolation: true,
      recovers: false,
    },
  ])("$name", async ({ builder, reviewer, isolation, recovers, erase, projectionGap }) => {
    const threadId = ThreadId.make(
      reviewer ? "vibe-review:example" : builder ? "vibe-item:example:worker" : "thread-1",
    );
    let failStartup = true;
    const harness = await createHarness({
      initialThreadId: threadId,
      startReactor: false,
      startSessionEffect: (session) =>
        isolation
          ? Effect.fail(
              new ProviderAdapterProcessError({
                provider: "codex",
                threadId,
                detail:
                  "ReviewerIsolationError: Codex could not verify the connected Solla review tools.",
              }),
            )
          : failStartup
            ? Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: builder || reviewer ? "thread/start" : "thread.start",
                  ...(builder || reviewer ? { failureKind: "local-control-timeout" as const } : {}),
                  detail: "temporary startup failure",
                }),
              )
            : Effect.succeed(session),
    });
    const previousId = asMessageId("vibe:example:1");
    if (builder) {
      await harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("previous-builder"),
        threadId,
        message: {
          messageId: previousId,
          role: "user",
          text: "previous brief",
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.100Z",
      });
      await harness.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("requeue-builder"),
        threadId,
        createdAt: "2026-01-01T00:00:00.200Z",
      });
      if (erase)
        await harness.dispatch({
          type: "thread.message.erase",
          commandId: CommandId.make("erase-previous"),
          threadId,
          messageId: previousId,
          createdAt: "2026-01-01T00:00:00.300Z",
        });
    }
    const messageId = asMessageId("vibe:example:2");
    const now = "2026-01-01T00:00:01.000Z";
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-turn-start-provider-retry"),
      threadId,
      message: {
        messageId,
        role: "user",
        text: "start once",
        inputOrigin: "agent-loop",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: now,
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    const key = {
      threadId,
      sourceTurnId: activeTurnWorkSourceId(messageId),
      kind: "active-turn-recovery" as const,
    };
    const obligation = await harness.obligationByKey(key);
    const claim = () =>
      harness.claimObligation({
        obligationId: obligation!.obligationId,
        now,
        leaseExpiresAt: "2099-01-01T00:00:00.000Z",
      });
    const first = await claim();
    const handler = handlers.get(key.kind)!;
    const gap = projectionGap
      ? vi
          .spyOn(harness.snapshotQuery, "getThreadDetailById")
          .mockReturnValue(Effect.succeed(Option.none()))
      : null;
    const result = await harness.attemptWork(handler(first!));
    if (isolation) {
      expect(result).toMatchObject({
        state: "cancelled",
        reason: expect.stringContaining("ReviewerIsolationError"),
      });
      expect(harness.sendTurn).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(
        thread?.activities.filter((entry) => entry.kind === "provider.turn.start.failed"),
      ).toHaveLength(1);
      return;
    }
    if (gap) {
      const exhausted = await harness.attemptWork(handler({ ...first!, attempt: 8 }));
      expect(exhausted).toMatchObject({
        state: "cancelled",
        reason: expect.stringContaining("Gave up after 8"),
      });
      gap.mockRestore();
    }
    expect(result.state).toBe("sleeping");
    expect(harness.sendTurn).not.toHaveBeenCalled();
    const readThread = async () =>
      (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect((await readThread())?.session?.lastError ?? null).toBeNull();
    await harness.transitionObligation({
      obligationId: first!.obligationId,
      expectedState: first!.state,
      expectedAttempt: first!.attempt,
      state: "pending",
      nextAttemptAt: null,
      claimedAt: null,
      leaseExpiresAt: null,
      blockedReason: null,
      updatedAt: now,
    });
    expect(
      (await readThread())?.activities.filter(
        (entry) => entry.kind === "provider.turn.start.failed",
      ),
    ).toHaveLength(0);
    failStartup = !recovers;
    const outcome = await harness.attemptWork(handler((await claim())!));
    expect(harness.startSession).toHaveBeenCalledTimes(projectionGap ? 1 : 2);
    if (!recovers) {
      expect(outcome.state).toBe("cancelled");
      expect(harness.sendTurn).not.toHaveBeenCalled();
      expect(
        (await readThread())?.activities.filter(
          (entry) => entry.kind === "provider.turn.start.failed",
        ),
      ).toHaveLength(1);
      return;
    }
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ messageId });
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const thread = await readThread();
    if (builder) {
      expect(thread?.messages.some((m) => m.id === previousId)).toBe(!erase);
      expect(outcome.state).toBe("completed");
      const createdAt = "2026-01-01T00:00:02.000Z";
      await harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("builder-received"),
        threadId,
        createdAt,
        activity: {
          id: EventId.make("builder-received"),
          kind: "message.delivered",
          tone: "info",
          summary: "Received",
          payload: { messageId },
          turnId: asTurnId("turn-1"),
          createdAt,
        },
      });
      expect(
        Option.getOrNull(
          await runtime!.runPromise(harness.vibeStore.getPromptTurn({ threadId, messageId })),
        ),
      ).toMatchObject({
        turnId: "turn-1",
        state: "running",
      });
    }
    expect(thread?.session?.lastError).toBeNull();
    expect(
      thread?.activities.filter((entry) => entry.kind === "provider.turn.start.failed"),
    ).toHaveLength(0);
  });

  effectIt.effect("settles a failed provider startup and allows a clean retry", () =>
    Effect.gen(function* () {
      let failStartup = true;
      const harness = yield* Effect.promise(() =>
        createHarness({
          startSessionEffect: (session) =>
            failStartup
              ? Effect.fail(
                  new ProviderAdapterRequestError({
                    provider: "codex",
                    method: "thread.start",
                    failureKind: "local-control-timeout",
                    detail: "deterministic startup failure",
                  }),
                )
              : Effect.succeed(session),
        }),
      );
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-failure"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-failure"),
          role: "user",
          text: "fail once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() =>
        waitFor(async () => {
          const readModel = await harness.readModel();
          return (
            readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.session
              ?.status === "error"
          );
        }),
      );
      let readModel = yield* Effect.promise(() => harness.readModel());
      let thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.lastError).toContain("deterministic startup failure");
      expect(harness.sendTurn).not.toHaveBeenCalled();

      failStartup = false;
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-retry"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-retry"),
          role: "user",
          text: "retry",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      readModel = yield* Effect.promise(() => harness.readModel());
      thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.status).toBe("ready");
      expect(thread?.session?.lastError).toBeNull();
    }),
  );

  // Open World side chat, 2026-09-17: OpenCode rejected the transcript with
  // "Prompt too long: the maximum context length is 262144 tokens". The
  // reactor already discards the history and resumes in a fresh session with a
  // digest; ingestion now hides the provider's raw card for the same failure,
  // so this notice is the only record the user gets of what happened.
  it("appends a history-reset notice when it discards unusable session history", async () => {
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("history-unusable-turn");
    const messageId = MessageId.make("history-unusable-user-message");
    const now = "2026-01-01T00:00:01.000Z";
    const overflow =
      "Streaming response failed: [invalid_request_error] Prompt too long: the maximum context length is 262144 tokens including the completion";
    const discardCalls: Array<{
      threadId: ThreadId;
      sourceMessageId: MessageId | null;
      reason?: string;
    }> = [];
    const harness = await createHarness({
      startReactor: false,
      discardSessionHistoryEffect: (input) =>
        Effect.sync(() => {
          discardCalls.push(input);
          return "discarded" as const;
        }),
      // The provider accepts the turn, then rejects the transcript mid-turn:
      // the session lands in error with the overflow text, as OpenCode's
      // `session.error` does through ingestion.
      sendTurnEffect: (_input, sessions, sendOptions) =>
        Effect.gen(function* () {
          yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
          for (const status of ["running", "error"] as const) {
            yield* harness.engine
              .dispatch({
                type: "thread.session.set",
                commandId: CommandId.make(
                  `history-unusable-${status}-${harness.sendTurn.mock.calls.length}`,
                ),
                threadId,
                session: {
                  threadId,
                  status,
                  providerName: "codex",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  runtimeMode: "approval-required",
                  activeTurnId: status === "running" ? turnId : null,
                  lastError: status === "error" ? overflow : null,
                  updatedAt: now,
                },
                createdAt: now,
              })
              .pipe(Effect.orDie);
          }
          const session = sessions.find((entry) => entry.threadId === threadId)!;
          sessions.splice(sessions.indexOf(session), 1, {
            ...session,
            status: "error",
            activeTurnId: turnId,
            lastError: overflow,
          });
          return { threadId, turnId };
        }),
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("history-unusable-user-start"),
        threadId,
        message: { messageId, role: "user", text: "Keep going", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();
    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    const outcome = await Effect.runPromise(
      handlers.get("active-turn-recovery")!({ ...obligation, attempt: 1 }),
    );
    // The failure is retried (a fresh session with a digest is the retry), not
    // surfaced as terminal.
    expect(outcome.state).toBe("sleeping");
    expect(discardCalls.length).toBe(1);
    expect(discardCalls[0]?.threadId).toBe(threadId);
    expect(discardCalls[0]?.sourceMessageId).toBe(messageId);
    // The cause rides into the fresh session's recovery prompt.
    expect(discardCalls[0]?.reason).toContain("maximum context length");

    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const notices =
      thread?.activities.filter((activity) => activity.kind === "provider.history.reset") ?? [];
    expect(notices.length).toBe(1);
    expect(notices[0]?.tone).toBe("info");
    expect(notices[0]?.summary).toContain("fresh session with a summary");
    const payload =
      notices[0]?.payload && typeof notices[0].payload === "object"
        ? (notices[0].payload as Record<string, unknown>)
        : undefined;
    expect(String(payload?.detail)).toContain("maximum context length");
  });

  // The same side chat reset five times in 30 minutes on 2026-09-17: every
  // fresh session repeated the image read that had overflowed the last one.
  // A recovery that keeps failing the same way is a loop; give up visibly.
  // 2026-09-18: a Muse Spark turn went quiet at 16:31 and the watchdog
  // restarted it at 16:46. Correct, but the thread said nothing, so the turn
  // looked like it had simply stopped mid-work.
  it("names the silence when the watchdog restarts a quiet provider", () => {
    expect(providerSilenceRestartSummary(15 * 60_000 + 1_000)).toBe(
      "The provider sent nothing for 15 minutes, so Solla is attempting to restart the session.",
    );
    expect(providerSilenceRestartSummary(60_000)).toContain("1 minute,");
    expect(PROVIDER_SILENCE_RESTART_ACTIVITY_KIND).toBe("provider.silence.restart");
  });

  // "Stop and send now" leaves the session row interrupted with no active turn
  // until the new turn's start is projected. The supervisor must not read that
  // leftover as the end of the turn it just sent.
  const superviseAfterLeftoverInterrupt = async (providerRunsTurn: boolean) => {
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("turn-after-send-now");
    const messageId = MessageId.make("send-now-queued-message");
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
    const setProjectedSession = (
      status: "interrupted" | "running" | "ready",
      updatedAt: string,
      commandId: string,
    ) =>
      harness.engine
        .dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(commandId),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: status === "running" ? turnId : null,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        })
        .pipe(Effect.orDie);
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: (_input, sessions, sendOptions) =>
        Effect.gen(function* () {
          yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
          yield* setProjectedSession("interrupted", at(2), "send-now-leftover-interrupted");
          const session = sessions.find((entry) => entry.threadId === threadId)!;
          sessions.splice(sessions.indexOf(session), 1, {
            ...session,
            // Without the turn, the live session is still coming up: the
            // handler then supervises, and the leftover status must settle it.
            status: providerRunsTurn ? "running" : "connecting",
            activeTurnId: providerRunsTurn ? turnId : undefined,
          });
          return { threadId, turnId };
        }),
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("send-now-user-start"),
        threadId,
        message: { messageId, role: "user", text: "Resume", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(1),
      }),
    );
    await harness.drain();
    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    const listCallsBefore = harness.listSessions.mock.calls.length;
    const outcome = Effect.runPromise(
      handlers.get("active-turn-recovery")!({ ...obligation, attempt: 1 }),
    );
    if (providerRunsTurn) {
      // Wait for the supervision loop to consult liveProviderRunsTurn against
      // the leftover "interrupted" row, then project the new turn running -> ready.
      await waitFor(() => harness.listSessions.mock.calls.length > listCallsBefore);
      await Effect.runPromise(setProjectedSession("running", at(3), "send-now-running"));
      await Effect.runPromise(setProjectedSession("ready", at(4), "send-now-ready"));
    }
    return outcome;
  };

  it("keeps supervising a turn sent after a stop while the provider runs it", async () => {
    const outcome = await superviseAfterLeftoverInterrupt(true);
    expect(outcome).toEqual({ state: "completed" });
  });

  it("settles on an interrupted session when the provider is not running the turn", async () => {
    const outcome = await superviseAfterLeftoverInterrupt(false);
    expect(outcome).toEqual({ state: "cancelled", reason: "provider session interrupted" });
  });

  const runHistoryOverflowAfterResets = async (seededResets: number) => {
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("history-loop-turn");
    const messageId = MessageId.make("history-loop-user-message");
    const now = "2026-01-01T00:00:01.000Z";
    const overflow =
      "Streaming response failed: [invalid_request_error] Prompt too long: the maximum context length is 262144 tokens including the completion";
    let discardCalls = 0;
    const harness = await createHarness({
      startReactor: false,
      discardSessionHistoryEffect: () =>
        Effect.sync(() => {
          discardCalls += 1;
          return "discarded" as const;
        }),
      sendTurnEffect: (_input, sessions, sendOptions) =>
        Effect.gen(function* () {
          yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
          for (const status of ["running", "error"] as const) {
            yield* harness.engine
              .dispatch({
                type: "thread.session.set",
                commandId: CommandId.make(
                  `history-loop-${status}-${harness.sendTurn.mock.calls.length}`,
                ),
                threadId,
                session: {
                  threadId,
                  status,
                  providerName: "codex",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  runtimeMode: "approval-required",
                  activeTurnId: status === "running" ? turnId : null,
                  lastError: status === "error" ? overflow : null,
                  updatedAt: now,
                },
                createdAt: now,
              })
              .pipe(Effect.orDie);
          }
          const session = sessions.find((entry) => entry.threadId === threadId)!;
          sessions.splice(sessions.indexOf(session), 1, {
            ...session,
            status: "error",
            activeTurnId: turnId,
            lastError: overflow,
          });
          return { threadId, turnId };
        }),
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("history-loop-user-start"),
        threadId,
        message: { messageId, role: "user", text: "Keep going", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();
    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    const seededAt = await Effect.runPromise(Effect.map(DateTime.now, DateTime.formatIso));
    for (let index = 0; index < seededResets; index += 1) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`history-loop-seed-${index}`),
          threadId,
          activity: {
            id: EventId.make(`history-loop-seed-${index}`),
            tone: "info",
            kind: "provider.history.reset",
            summary: "The conversation grew past what the provider accepts.",
            payload: {},
            turnId: null,
            createdAt: seededAt,
          },
          createdAt: seededAt,
        }),
      );
    }
    await harness.drain();
    const outcome = await Effect.runPromise(
      handlers.get("active-turn-recovery")!({ ...obligation, attempt: 1 }),
    );
    return { outcome, discardCalls };
  };

  it("gives up after three context recoveries in one window", async () => {
    // Three recoveries already on the feed inside the window: this failure
    // must not start a fourth lap.
    const { outcome, discardCalls } = await runHistoryOverflowAfterResets(3);
    expect(outcome.state).toBe("cancelled");
    const cancelledReason = outcome.state === "cancelled" ? outcome.reason : undefined;
    expect(cancelledReason).toContain("Gave up after 3 context recoveries");
    expect(cancelledReason).toContain("maximum context length");
    expect(discardCalls).toBe(0);
  });

  it("stops at once when a fresh session overflows before doing any work", async () => {
    // One reset, then the fresh session was rejected with nothing run or
    // answered: its starting prompt is the problem, so a second reset is futile.
    const { outcome, discardCalls } = await runHistoryOverflowAfterResets(1);
    expect(outcome).toEqual({ state: "cancelled", reason: FRESH_SESSION_OVERFLOW_REASON });
    expect(discardCalls).toBe(0);
  });

  it("resets the history of a thread that has not been reset yet", async () => {
    const { outcome, discardCalls } = await runHistoryOverflowAfterResets(0);
    expect(outcome.state).not.toBe("cancelled");
    expect(discardCalls).toBe(1);
  });

  // A deterministic failure — a broken build, a config that can never load —
  // fails identically on every attempt. Without a ceiling this obligation
  // re-dispatched every 15 seconds forever, flapping the session and stacking
  // error activities. The durable attempt counter must eventually cancel it.
  it("stops retrying a turn start that fails deterministically", async () => {
    const harness = await createHarness({
      startSessionEffect: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "thread.start",
            detail: "deterministic startup failure",
          }),
        ),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-deterministic-failure");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-deterministic-failure"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "fail forever",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    // Each failure parks the obligation as sleeping(+15s). Flip it straight
    // back to schedulable so the scheduler burns through real attempts without
    // the test waiting out the backoff; the wake mirrors what production does
    // after every transition.
    await waitFor(async () => {
      const work = await readObligation();
      if (work === undefined) return false;
      if (work.state === "cancelled") return true;
      if (work.state === "sleeping") {
        await Effect.runPromise(
          harness.threadWorkObligations
            .transition({
              obligationId: work.obligationId,
              expectedState: "sleeping",
              expectedAttempt: work.attempt,
              state: "pending",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              updatedAt: "2026-01-01T00:00:01.000Z",
            })
            .pipe(Effect.andThen(harness.threadWorkScheduler.wake()), Effect.ignore),
        );
      }
      return false;
    }, 30_000);

    const cancelled = await readObligation();
    expect(cancelled?.state).toBe("cancelled");
    expect(cancelled?.blockedReason).toContain("Gave up after");
    expect(cancelled?.blockedReason).toContain("deterministic startup failure");
    const failedThread = (await harness.readModel()).threads.find(
      (thread) => thread.id === threadId,
    );
    // The banner leads with the cause, keeps the retry count as an aside, and
    // never pastes our internal give-up string in front of the user.
    expect(failedThread?.session?.lastError).toContain("Solla retried 8 times, then paused.");
    expect(failedThread?.session?.lastError).toContain("Use Resume to try again");
    expect(failedThread?.session?.lastError).not.toContain("Gave up after");
    expect(failedThread?.session?.status).toBe("error");
    expect(
      failedThread?.activities.filter((entry) => entry.kind === "provider.turn.start.failed"),
    ).toHaveLength(1);
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("replaces a timed-out native Codex resume with one bounded-context fresh session", async () => {
    let startAttempts = 0;
    const messageId = asMessageId("user-message-resume-timeout-fallback");
    const pendingContextRecovery = {
      version: 1 as const,
      kind: "native-resume-timeout" as const,
      sourceMessageId: messageId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const harness = await createHarness({
      startSessionEffect: (session) => {
        startAttempts += 1;
        return startAttempts === 1
          ? Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "thread/resume",
                detail: "Codex App Server did not respond to 'thread/resume' within 90000ms.",
                failureKind: "local-control-timeout",
              }),
            )
          : Effect.succeed({ ...session, pendingContextRecovery });
      },
    });
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-resume-timeout-fallback"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue the blocked task",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({ resumeCursor: null });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      messageId,
      contextRecovery: pendingContextRecovery,
    });
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: {
        handoff?: { reason?: string; from?: { instanceId?: string }; to?: { instanceId?: string } };
        limits?: { maxSerializedChars?: number };
      };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: {
        handoff: {
          reason: "native_resume_timeout_recovery",
          from: { instanceId: "codex" },
          to: { instanceId: "codex" },
        },
        limits: { maxSerializedChars: 32_000 },
      },
      currentRequest: "continue the blocked task",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.lastError).toBeNull();
    expect(thread?.session?.failureKind ?? null).toBeNull();
  });

  it("uses a persisted resume-timeout marker on an already-active session", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-persisted-context-recovery");
    const pendingContextRecovery = {
      version: 1 as const,
      kind: "native-resume-timeout" as const,
      sourceMessageId: messageId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
    };
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      cwd: "/tmp/provider-project",
      model: "gpt-5-codex",
      threadId,
      resumeCursor: { opaque: "replacement-session" },
      pendingContextRecovery,
      createdAt: "2026-01-01T00:00:01.000Z",
      updatedAt: "2026-01-01T00:00:01.000Z",
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-persisted-context-recovery-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-persisted-context-recovery-turn"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue after restarting the app",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession).not.toHaveBeenCalled();
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      messageId,
      contextRecovery: pendingContextRecovery,
    });
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      context?: { handoff?: { reason?: string } };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      context: { handoff: { reason: "native_resume_timeout_recovery" } },
      currentRequest: "continue after restarting the app",
    });
  });

  it("keeps the real request ahead of a synthetic startup-resume handoff", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const originalMessageId = asMessageId("user-message-before-startup-resume");
    const originalTurnId = asTurnId("turn-before-startup-resume");
    const startupMessageId = asMessageId(
      `startup-auto-resume-message:${threadId}:${originalTurnId}`,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-before-startup-resume"),
        threadId,
        message: {
          messageId: originalMessageId,
          role: "user",
          text: "finish the real blocked task",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-turn-before-startup-resume-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: originalTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-turn-before-startup-resume-delta"),
        threadId,
        messageId: asMessageId("assistant-message-before-startup-resume"),
        delta: "I was implementing the durable recovery marker.",
        turnId: originalTurnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-turn-before-startup-resume-complete"),
        threadId,
        messageId: asMessageId("assistant-message-before-startup-resume"),
        turnId: originalTurnId,
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-turn-before-startup-resume-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    const pendingContextRecovery = {
      version: 1 as const,
      kind: "native-resume-timeout" as const,
      sourceMessageId: startupMessageId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:04.000Z",
    };
    const activeSession = harness.runtimeSessions[0];
    expect(activeSession).toBeDefined();
    harness.runtimeSessions[0] = {
      ...activeSession!,
      status: "ready",
      pendingContextRecovery,
    };
    harness.sendTurn.mockClear();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`startup-auto-resume-command:${threadId}:${originalTurnId}`),
        threadId,
        message: {
          messageId: startupMessageId,
          role: "user",
          text: RESUME_PROMPT,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      context?: {
        continuity?: { immediateRequirement?: string; inProgressWork?: string };
        history?: { messages?: Array<{ id?: string }> };
      };
      currentRequest?: string;
    };
    expect(handoff.context?.continuity).toEqual({
      immediateRequirement: "finish the real blocked task",
      inProgressWork: "I was implementing the durable recovery marker.",
    });
    expect(handoff.context?.history?.messages?.map((message) => message.id)).not.toContain(
      startupMessageId,
    );
    expect(handoff.currentRequest).toBe(RESUME_PROMPT);
  });

  effectIt.effect("resumes a turn a restart cut off before it mentions a texting change", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-1");
      const codex = ProviderInstanceId.make("codex");
      const cutOffTurnId = asTurnId("turn-cut-off");
      const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
      const harness = yield* Effect.promise(() => createHarness());
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-cut-off-start"),
        threadId,
        message: {
          messageId: asMessageId("message-cut-off"),
          role: "user",
          text: "Fix the export page",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(0),
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-cut-off-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: cutOffTurnId,
          lastError: null,
          updatedAt: at(1),
        },
        createdAt: at(1),
      });
      yield* harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-cut-off-stop"),
        threadId,
        createdAt: at(2),
      });
      yield* Effect.promise(() =>
        waitFor(async () => {
          const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
          return thread?.session?.status === "stopped" && thread.latestTurn?.state === "incomplete";
        }),
      );
      yield* Effect.promise(() => harness.drain());
      harness.sendTurn.mockClear();

      // What the restart queues, still unclaimed when the nudge joins it.
      const resumeKey = { threadId, sourceTurnId: cutOffTurnId, kind: "startup-resume" as const };
      yield* harness.threadWorkObligations.insert({
        ...resumeKey,
        obligationId: threadWorkObligationId(resumeKey),
        state: "pending",
        providerInstanceId: codex,
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: at(3),
        updatedAt: at(3),
      });
      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("texting-disabled:agent-1:flip-1"),
        threadId,
        message: {
          messageId: asMessageId("texting-disabled:agent-1:flip-1"),
          role: "user",
          text: "The user turned off texting (Messages) for you.",
          inputOrigin: "agent-loop",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(4),
      });
      yield* harness.threadWorkScheduler.wake();

      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length > 0));
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
        messageId: startupAutoResumeIds({ threadId, incompleteTurnId: cutOffTurnId }).messageId,
      });
      const resume = yield* Effect.promise(() => harness.obligationByKey(resumeKey));
      expect(resume?.state).not.toBe("cancelled");
    }),
  );

  for (const [scenario, description] of [
    ["builder", "dispatches an eligible durable startup resume and retries a silent builder"],
    ["reviewer", "recovers a reviewer watchdog interruption after a startup resume"],
    ["graded", "ignores a watchdog interruption after grades arrive"],
    ["superseded", "ignores a watchdog interruption of a superseded review"],
    ["closed", "ignores a watchdog interruption after the review closes"],
    ["submitted", "ignores a watchdog interruption after builder hand-in"],
  ] as const) {
    effectIt.effect(description, () =>
      Effect.gen(function* () {
        const reviewer = scenario !== "builder" && scenario !== "submitted";
        const threadId = ThreadId.make(
          reviewer ? "vibe-review:example" : "vibe-item:example:worker",
        );
        const harness = yield* Effect.promise(() => createHarness({ initialThreadId: threadId }));
        const now = "2026-01-01T00:00:00.000Z";
        yield* harness.vibeSql`INSERT INTO vibe_boards
          (project_id, status, max_concurrent_agents, target_grade, max_review_rounds, created_at, updated_at)
          VALUES ('project-1','running',1,'A',4,${now},${now})`;
        yield* harness.vibeSql`INSERT INTO vibe_items
          (item_id, project_id, title, description, status, position, worker_thread_id, review_round_limit, created_at, updated_at)
          VALUES ('example','project-1','Example','','working',1,${threadId},4,${now},${now})`;
        const sourceMessageId = asMessageId(
          reviewer ? "vibe:review:example" : "user-message-before-durable-startup-resume",
        );
        if (reviewer) {
          yield* harness.vibeSql`UPDATE vibe_items SET status='reviewing',worker_thread_id=NULL,
            active_review_id='review-example' WHERE item_id='example'`;
          yield* harness.vibeSql`INSERT INTO vibe_reviews
            (review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,prompt_message_id,created_at)
            VALUES ('review-example','example',1,${threadId},'running','A','[]',${sourceMessageId},${now})`;
        }
        const sourceTurnId = asTurnId("turn-1");
        const stoppedAt = "2026-01-01T00:00:03.000Z";

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-before-durable-startup-resume"),
          threadId,
          message: {
            messageId: sourceMessageId,
            role: "user",
            text: "Keep working after the application restarts.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-before-durable-startup-resume-running"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: sourceTurnId,
            lastError: null,
            updatedAt: "2026-01-01T00:00:01.000Z",
          },
          createdAt: "2026-01-01T00:00:01.000Z",
        });
        yield* harness.projectionTurns.deletePendingTurnStart({
          threadId,
          messageId: sourceMessageId,
        });
        yield* harness.projectionTurns.upsertByTurnId({
          threadId,
          turnId: sourceTurnId,
          pendingMessageId: sourceMessageId,
          sourceProposedPlanThreadId: null,
          sourceProposedPlanId: null,
          assistantMessageId: null,
          state: "running",
          requestedAt: "2026-01-01T00:00:00.000Z",
          startedAt: "2026-01-01T00:00:01.000Z",
          completedAt: null,
          checkpointTurnCount: null,
          checkpointRef: null,
          checkpointStatus: null,
          checkpointFiles: [],
        });
        yield* harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-before-durable-startup-resume-stop"),
          threadId,
          createdAt: stoppedAt,
        });
        yield* Effect.promise(() =>
          waitFor(async () => {
            const model = await harness.readModel();
            const thread = model.threads.find((candidate) => candidate.id === threadId);
            return (
              thread?.session?.status === "stopped" && thread.latestTurn?.state === "incomplete"
            );
          }),
        );

        // The stop's own final session write must land before the handshake.
        yield* Effect.promise(() => harness.drain());
        harness.sendTurn.mockClear();
        const startupIds = startupAutoResumeIds({ threadId, incompleteTurnId: sourceTurnId });
        const obligationId = threadWorkObligationId({
          threadId,
          sourceTurnId,
          kind: "startup-resume",
        });
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("startup-transient-handshake"),
          threadId,
          session: {
            threadId,
            status: "starting",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: stoppedAt,
          },
          createdAt: stoppedAt,
        });
        yield* harness.threadWorkObligations.insert({
          obligationId,
          threadId,
          sourceTurnId,
          kind: "startup-resume",
          state: "pending",
          providerInstanceId: ProviderInstanceId.make("codex"),
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: stoppedAt,
          updatedAt: stoppedAt,
        });
        yield* harness.threadWorkScheduler.wake();
        const held = yield* Effect.gen(function* () {
          for (let count = 0; count < 10_000; count += 1) {
            const candidate = yield* harness.threadWorkObligations.getByKey({
              threadId,
              sourceTurnId,
              kind: "startup-resume",
            });
            if (
              Option.isSome(candidate) &&
              (candidate.value.state === "sleeping" || candidate.value.state === "cancelled")
            )
              return candidate.value;
            yield* Effect.yieldNow;
          }
          return yield* Effect.die("startup handshake wait was not persisted");
        });
        expect(held.state).toBe("sleeping");
        expect(held.blockedReason).toBe("provider session is still starting before startup resume");
        expect(harness.sendTurn).not.toHaveBeenCalled();
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("startup-transient-ready"),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: stoppedAt,
          },
          createdAt: stoppedAt,
        });
        yield* harness.threadWorkObligations.transition({
          obligationId,
          expectedState: "sleeping",
          expectedAttempt: held.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: stoppedAt,
        });
        yield* harness.threadWorkScheduler.wake();

        yield* Effect.promise(() =>
          waitFor(() =>
            harness.sendTurn.mock.calls.some(
              (call) => (call[0] as ProviderSendTurnInput).messageId === startupIds.messageId,
            ),
          ),
        );
        const work = yield* Effect.gen(function* () {
          for (let attempts = 0; attempts < 10_000; attempts += 1) {
            const candidate = yield* harness.threadWorkObligations.getByKey({
              threadId,
              sourceTurnId,
              kind: "startup-resume",
            });
            if (Option.isSome(candidate) && candidate.value.state === "sleeping") {
              return candidate.value;
            }
            yield* Effect.yieldNow;
          }
          return yield* Effect.die("startup resume obligation did not become retryable");
        });

        expect(work.blockedReason).toBe(
          "provider startup resume left no running session to supervise",
        );

        const model = yield* Effect.promise(harness.readModel);
        const thread = model.threads.find((candidate) => candidate.id === threadId);
        expect(thread?.messages.some((message) => message.id === startupIds.messageId)).toBe(true);
        expect(thread?.messages.find((message) => message.id === startupIds.messageId)?.text).toBe(
          RESUME_PROMPT,
        );

        // The startup resume itself can go silent. The watchdog records its
        // action before the provider projects the interrupted turn.
        const resumeTurnId = asTurnId("silent-startup-turn");
        const at = "2026-01-01T00:16:00.000Z";
        const projectResume = (status: "running" | "interrupted") =>
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make("resume-" + status),
            threadId,
            session: {
              threadId,
              status,
              providerName: "codex",
              providerInstanceId: ProviderInstanceId.make("codex"),
              runtimeMode: "approval-required",
              activeTurnId: status === "running" ? resumeTurnId : null,
              lastError: null,
              updatedAt: at,
            },
            createdAt: at,
          });
        yield* projectResume("running");
        yield* harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("watchdog-notice"),
          threadId,
          activity: {
            id: EventId.make("restart-notice"),
            turnId: resumeTurnId,
            kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
            tone: "info",
            summary: providerSilenceRestartSummary(900000),
            payload: { silentForMs: 900000 },
            createdAt: at,
          },
          createdAt: at,
        });
        yield* projectResume("interrupted");
        yield* Effect.promise(() => harness.drain());
        if (scenario === "closed") {
          yield* harness.vibeSql`UPDATE vibe_items SET status='needs-you', active_review_id=NULL WHERE item_id='example'`;
        }
        if (scenario === "submitted") {
          yield* harness.vibeSql`UPDATE vibe_items SET submitted_at=${at} WHERE item_id='example'`;
        }
        if (scenario === "graded") {
          yield* harness.vibeSql`UPDATE vibe_reviews SET grades_json='[{"discipline":"Code","grade":"A","findings":""}]'
            WHERE review_id='review-example'`;
        }
        if (scenario === "superseded") {
          yield* harness.vibeSql`UPDATE vibe_reviews SET prompt_message_id='vibe:review:newer'
            WHERE review_id='review-example'`;
        }
        yield* harness.threadWorkObligations.transition({
          obligationId,
          expectedState: "sleeping",
          expectedAttempt: work.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: at,
        });
        yield* harness.threadWorkScheduler.wake();
        const key = { threadId, sourceTurnId, kind: "startup-resume" as const };
        yield* Effect.promise(() =>
          waitFor(async () => {
            const row = await harness.obligationByKey(key);
            return row?.state === "cancelled" || harness.sendTurn.mock.calls.length >= 2;
          }),
        );
        const expected = [startupIds.messageId];
        if (scenario === "reviewer" || scenario === "builder") {
          expected.push(
            MessageId.make(`active-turn-recovery-delivery:${threadId}:${startupIds.messageId}`),
          );
        }
        expect(
          harness.sendTurn.mock.calls.map((call) => (call[0] as ProviderSendTurnInput).messageId),
        ).toEqual(expected);
      }),
    );
  }

  it("retries a route-created recovery marker without surfacing a terminal error", async () => {
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-route-created-context-recovery");
    const pendingContextRecovery = {
      version: 1 as const,
      kind: "native-resume-timeout" as const,
      sourceMessageId: messageId,
      providerInstanceId: ProviderInstanceId.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
    };
    let sendAttempts = 0;
    const harness = await createHarness({
      sendTurnEffect: (_input, runtimeSessions) => {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          const activeSession = runtimeSessions[0];
          if (activeSession !== undefined) {
            runtimeSessions[0] = { ...activeSession, pendingContextRecovery };
          }
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: "codex",
              method: "thread/context-recovery",
              detail: "bounded context handoff required",
            }),
          );
        }
        return Effect.succeed({ threadId, turnId: asTurnId("turn-context-recovery-retry") });
      },
    });
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-route-created-context-recovery"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "continue through the recovered provider session",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(async () => {
      const work = Option.getOrUndefined(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId,
            kind: "active-turn-recovery",
          }),
        ),
      );
      return work?.state === "sleeping";
    });
    const sleeping = Option.getOrUndefined(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId,
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(sleeping?.state).toBe("sleeping");
    if (!sleeping) return;
    await Effect.runPromise(
      harness.threadWorkObligations
        .transition({
          obligationId: sleeping.obligationId,
          expectedState: "sleeping",
          expectedAttempt: sleeping.attempt,
          state: "pending",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        })
        .pipe(Effect.andThen(harness.threadWorkScheduler.wake()), Effect.ignore),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      messageId,
      contextRecovery: pendingContextRecovery,
    });
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as { context?: { handoff?: { reason?: string } } };
    expect(handoff.context?.handoff?.reason).toBe("native_resume_timeout_recovery");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.lastError).toBeNull();
    expect(thread?.session?.failureKind ?? null).toBeNull();
  });

  it("stops after one local Codex control-plane fresh-start timeout", async () => {
    const harness = await createHarness({
      startSessionEffect: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "thread/start",
            detail: "Codex App Server did not respond to 'thread/start' within 90000ms.",
            failureKind: "local-control-timeout",
          }),
        ),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-local-control-timeout");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-local-control-timeout"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "start once",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(async () => {
      const work = await harness.obligationByKey({
        threadId,
        sourceTurnId,
        kind: "active-turn-recovery",
      });
      return work?.state === "cancelled";
    });

    const cancelled = await harness.obligationByKey({
      threadId,
      sourceTurnId,
      kind: "active-turn-recovery",
    });
    expect(cancelled?.attempt).toBe(1);
    expect(cancelled?.blockedReason).toContain("Provider startup timed out");
    expect(cancelled?.blockedReason).not.toContain("Gave up after");
    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it("surfaces a missing Claude binary as a short error and stops retrying", async () => {
    const harness = await createHarness({
      startSessionEffect: () =>
        Effect.fail(
          new ProviderAdapterProcessError({
            provider: "claudeAgent",
            threadId: "thread-1",
            detail: "Failed to start Claude runtime session.",
            cause: new ReferenceError(
              "Claude Code native binary not found at C:\\Users\\dev\\claude.exe.",
            ),
          }),
        ),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-claude-missing");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-missing"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === threadId);
      return thread?.session?.lastError === CLAUDE_CODE_NOT_INSTALLED_MESSAGE;
    });

    const readWork = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });
    await waitFor(async () => (await readWork())?.state === "cancelled");
    const cancelled = await readWork();
    expect(cancelled?.blockedReason).toBe(CLAUDE_CODE_NOT_INSTALLED_MESSAGE);
    expect(cancelled?.blockedReason).not.toContain("Gave up after");
    expect(harness.sendTurn).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "Muse progress watchdog",
      recoverableFailure:
        "[muse-progress-timeout] Muse stopped reporting progress after its recovery window. The turn was stopped; resume it when ready.",
    },
  ])("retries $label silently instead of retiring the recovery", async ({ recoverableFailure }) => {
    const threadId = ThreadId.make("thread-1");
    const turnId = TurnId.make("agy-quota-rejection");
    const messageId = MessageId.make("agy-quota-user-message");
    const now = "2026-01-01T00:00:01.000Z";
    const harness = await createHarness({
      startReactor: false,
      sendTurnEffect: (_input, sessions, sendOptions) =>
        Effect.gen(function* () {
          yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
          for (const status of ["running", "error"] as const) {
            yield* harness.engine
              .dispatch({
                type: "thread.session.set",
                commandId: CommandId.make(
                  `timeout-${status}-${harness.sendTurn.mock.calls.length}`,
                ),
                threadId,
                session: {
                  threadId,
                  status,
                  providerName: "codex",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  runtimeMode: "approval-required",
                  activeTurnId: status === "running" ? turnId : null,
                  lastError: status === "error" ? recoverableFailure : null,

                  updatedAt: now,
                },
                createdAt: now,
              })
              .pipe(Effect.orDie);
          }
          const session = sessions.find((entry) => entry.threadId === threadId)!;
          sessions.splice(sessions.indexOf(session), 1, {
            ...session,
            status: "ready",
            activeTurnId: turnId,
            lastError: recoverableFailure,
          });
          return { threadId, turnId };
        }),
    });
    const handlers = new Map<string, ThreadWorkHandler>();
    vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
      Effect.sync(() => {
        handlers.set(kind, handler);
      }),
    );
    vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
    await harness.startReactor();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("timeout-user-start"),
        threadId,
        message: { messageId, role: "user", text: "Finish my task", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();
    const obligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(messageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    const outcome = await Effect.runPromise(
      handlers.get("active-turn-recovery")!({ ...obligation, attempt: 1 }),
    );
    expect(outcome.state).toBe("sleeping");
    expect(harness.sendTurn).toHaveBeenCalledTimes(1);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.lastError).toBe(recoverableFailure);
    expect(thread?.latestTurn?.state).toBe("error");
  });

  for (const runtimeStatus of ["running", "error", "ready"] as const) {
    it(`retries a terminal API timeout with a ${runtimeStatus} runtime, then pauses when its budget ends`, async () => {
      const threadId = ThreadId.make("thread-1");
      const turnId = TurnId.make("terminal-api-timeout");
      const messageId = MessageId.make("timeout-user-message");
      const now = "2026-01-01T00:00:01.000Z";
      const harness = await createHarness({
        startReactor: false,
        sendTurnEffect: (_input, sessions, sendOptions) =>
          Effect.gen(function* () {
            yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
            for (const status of ["running", "error"] as const) {
              yield* harness.engine
                .dispatch({
                  type: "thread.session.set",
                  commandId: CommandId.make(
                    `timeout-${status}-${harness.sendTurn.mock.calls.length}`,
                  ),
                  threadId,
                  session: {
                    threadId,
                    status,
                    providerName: "codex",
                    providerInstanceId: ProviderInstanceId.make("codex"),
                    runtimeMode: "approval-required",
                    activeTurnId: status === "running" ? turnId : null,
                    lastError: status === "error" ? "Request timed out" : null,
                    ...(status === "error" ? { failureKind: "retryable-upstream" as const } : {}),
                    updatedAt: now,
                  },
                  createdAt: now,
                })
                .pipe(Effect.orDie);
            }
            const session = sessions.find((entry) => entry.threadId === threadId)!;
            sessions.splice(sessions.indexOf(session), 1, {
              ...session,
              status: runtimeStatus,
              activeTurnId: turnId,
              lastError: "Request timed out",
            });
            return { threadId, turnId };
          }),
      });
      const handlers = new Map<string, ThreadWorkHandler>();
      vi.spyOn(harness.threadWorkScheduler, "registerHandler").mockImplementation((kind, handler) =>
        Effect.sync(() => {
          handlers.set(kind, handler);
        }),
      );
      vi.spyOn(harness.threadWorkScheduler, "start").mockReturnValue(Effect.void);
      await harness.startReactor();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("timeout-user-start"),
          threadId,
          message: { messageId, role: "user", text: "Finish my task", attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await harness.drain();
      const obligation = Option.getOrThrow(
        await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(messageId),
            kind: "active-turn-recovery",
          }),
        ),
      );
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const outcome = yield* handlers.get("active-turn-recovery")!({
            ...obligation,
            attempt: 5,
          });
          if (runtimeStatus === "ready") {
            // The first failure is only half the recovery contract. Exercise the
            // next dispatch with real SQL admission and the production owner key
            // (turn-start:<messageId>), after the provider returns to ready.
            yield* harness.threadWorkObligations.transition({
              obligationId: obligation.obligationId,
              expectedState: obligation.state,
              expectedAttempt: obligation.attempt,
              state: "executing",
              nextAttemptAt: null,
              claimedAt: now,
              leaseExpiresAt: "2026-01-01T00:01:01.000Z",
              blockedReason: null,
              updatedAt: now,
            });
            const retried = yield* handlers.get("active-turn-recovery")!({
              ...obligation,
              state: "executing",
            });
            expect(retried).toMatchObject({
              state: "sleeping",
              reason: "Request timed out",
              retainedRuntimePhase: "provider-retrying",
            });
            expect(harness.sendTurn).toHaveBeenCalledTimes(2);
          }
          return outcome;
        }),
      );
      expect(outcome).toMatchObject({
        state: "sleeping",
        reason: "Request timed out",
        retainedRuntimePhase: "provider-retrying",
      });
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.latestTurn?.state).toBe("error");
      expect(thread?.messages.filter((message) => message.role === "user")).toHaveLength(1);
      expect(harness.sendTurn).toHaveBeenCalledTimes(runtimeStatus === "ready" ? 2 : 1);

      if (runtimeStatus !== "running") return;
      const pausing = await Effect.runPromise(
        handlers.get("active-turn-recovery")!({ ...obligation, attempt: 12 }),
      );
      expect(pausing).toMatchObject({
        state: "cancelled",
        reason: expect.stringContaining("Gave up after 12"),
      });
    });
  }

  it("retries a structured upstream failure with backoff and never surfaces it", async () => {
    const harness = await createHarness({
      startSessionEffect: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "thread.start",
            detail: "pxpipe upstream unreachable",
            failureKind: "retryable-upstream",
          }),
        ),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-transient-upstream");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-transient-upstream"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "survive the outage",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    const observedDelaysMs: Array<number> = [];
    await waitFor(async () => {
      const work = await readObligation();
      if (work === undefined) return false;
      if (work.state === "cancelled") {
        throw new Error(`Transient obligation was cancelled: ${work.blockedReason ?? "unknown"}`);
      }
      if (work.state === "sleeping" && work.attempt >= 6) return true;
      if (work.state === "sleeping") {
        const retryDelayMs = Date.parse(work.nextAttemptAt ?? "") - Date.parse(work.updatedAt);
        expect(retryDelayMs).toBeGreaterThanOrEqual(0);
        expect(retryDelayMs).toBeLessThanOrEqual(15_000);
        observedDelaysMs.push(retryDelayMs);
        await Effect.runPromise(
          harness.threadWorkObligations
            .transition({
              obligationId: work.obligationId,
              expectedState: "sleeping",
              expectedAttempt: work.attempt,
              state: "pending",
              nextAttemptAt: null,
              claimedAt: null,
              leaseExpiresAt: null,
              blockedReason: null,
              updatedAt: `2026-01-01T00:00:${String(work.attempt).padStart(2, "0")}.000Z`,
            })
            .pipe(Effect.andThen(harness.threadWorkScheduler.wake()), Effect.ignore),
        );
      }
      return false;
    }, 30_000);

    const sleeping = await readObligation();
    expect(sleeping?.state).toBe("sleeping");
    expect(sleeping?.attempt).toBe(6);
    expect(sleeping?.blockedReason).toContain("pxpipe upstream unreachable");
    expect(observedDelaysMs).toHaveLength(5);
    for (const [index, delay] of observedDelaysMs.entries()) {
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(Math.min(1_000 * 2 ** index, 15_000));
    }
    const finalDelayMs = Date.parse(sleeping!.nextAttemptAt!) - Date.parse(sleeping!.updatedAt);
    expect(finalDelayMs).toBeGreaterThan(0);
    expect(finalDelayMs).toBeLessThanOrEqual(15_000);
    expect(harness.sendTurn).not.toHaveBeenCalled();
    // The error is still hidden while retries are live.
    {
      const readModelWhileRetrying = await harness.readModel();
      const retrying = readModelWhileRetrying.threads.find((entry) => entry.id === threadId);
      expect(retrying?.session?.lastError ?? null).toBeNull();
    }
  });

  // First coverage for the silence watchdog, which had none: it is the last
  // line of defence against a wedged provider and lives in exactly one place,
  // the wait loop, so every code path that returns before entering that loop
  // leaves a live turn completely unsupervised. The fake provider emits
  // nothing once the session is live, freezing the thread shell's fingerprint,
  // and the watchdog must restart the session rather than spin at 10Hz forever
  // holding the thread's only obligation slot. `providerSilenceRestartMs`
  // exists purely so this is reachable without burning the production four
  // minutes of wall clock.
  it("restarts the session when the provider feed goes silent mid-turn", async () => {
    const blockingTurnId = asTurnId("turn-already-running");
    const harness = await createHarness({
      providerSilenceRestartMs: 750,
      providerMidTurnSilenceRestartMs: 750,
      startSessionEffect: (session) =>
        Effect.succeed({ ...session, status: "running" as const, activeTurnId: blockingTurnId }),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-silent-provider");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-silent-provider"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "queued behind a turn that never finishes",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    await waitFor(async () => {
      const work = await readObligation();
      return work?.state === "sleeping" || work?.state === "cancelled";
    }, 20_000);

    const parked = await readObligation();
    expect(parked?.state).toBe("sleeping");
    expect(parked?.blockedReason).toContain("provider went silent mid-turn");
    expect(harness.stopSession).toHaveBeenCalled();

    await Effect.runPromise(
      harness.threadWorkObligations.cancelByThread({
        threadId,
        updatedAt: "2026-01-01T00:01:00.000Z",
        blockedReason: "test cleanup",
        mode: "thread-terminal",
      }),
    );
  });

  // The watchdog must not execute a session whose provider is quietly
  // mid-tool: long tool calls emit only 30-second progress heartbeats, none
  // of which touch the projected shell, so shell silence alone is not a dead
  // feed. Ingestion's runtime observations are the liveness signal — while
  // they stay fresh the watchdog holds fire, and only genuine provider
  // silence restarts the session. Observed in production 2026-08-05: an
  // 11-minute APK build was killed mid-flight ("Session stopped", command
  // failed, turn interrupted) because the shell fingerprint froze.
  it("keeps a silent-shell session alive while runtime observations stay fresh", async () => {
    const blockingTurnId = asTurnId("turn-quiet-tool");
    const harness = await createHarness({
      providerSilenceRestartMs: 250,
      providerMidTurnSilenceRestartMs: 250,
      startSessionEffect: (session) =>
        Effect.succeed({ ...session, status: "running" as const, activeTurnId: blockingTurnId }),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-quiet-tool");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    // Intercept the watchdog's runtimeLivenessAt query: refresh liveness for the
    // first two silence windows so the watchdog stays its hand deterministically
    // without blind wall-clock sleeps, then let liveness expire on window three.
    const realRuntimeLivenessAt = harness.threadWorkScheduler.runtimeLivenessAt.bind(
      harness.threadWorkScheduler,
    );
    let keepAlive = true;
    let livenessConsultations = 0;
    vi.spyOn(harness.threadWorkScheduler, "runtimeLivenessAt").mockImplementation((id) =>
      Effect.gen(function* () {
        if (id === threadId && keepAlive) {
          livenessConsultations += 1;
          yield* harness.threadWorkScheduler.observeRuntime({
            threadId,
            phase: "tool-running",
          });
        }
        return yield* realRuntimeLivenessAt(id);
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-quiet-tool"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "a long tool call that heartbeats without touching the shell",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    // Wait across two full silence windows: the watchdog queries runtime
    // liveness twice and must not misfire while heartbeats remain fresh.
    await waitFor(() => livenessConsultations >= 2, 10_000);
    expect(harness.stopSession).not.toHaveBeenCalled();
    const live = await readObligation();
    expect(live?.state === "claimed" || live?.state === "executing").toBe(true);

    // Cut the heartbeats: now the feed is genuinely dead and the watchdog
    // must restart the session exactly as before.
    keepAlive = false;
    await waitFor(async () => {
      const work = await readObligation();
      return work?.state === "sleeping" || work?.state === "cancelled";
    }, 20_000);
    expect(harness.stopSession).toHaveBeenCalled();

    await Effect.runPromise(
      harness.threadWorkObligations.cancelByThread({
        threadId,
        updatedAt: "2026-01-01T00:01:00.000Z",
        blockedReason: "test cleanup",
        mode: "thread-terminal",
      }),
    );
  });

  // The boot backfill creates a startup-resume obligation from the settled
  // turn alone — its synthetic message and turn-start are dispatched a moment
  // later by the resume coordinator. Claiming inside that window must not
  // cancel the obligation: the projector treats the incoming turn-start as a
  // replay of the row that already exists, so a cancel there strands the
  // resume with nothing left to drive it. Observed in production 2026-08-05,
  // where a restart's auto-resume died 700ms after being enqueued and the
  // thread sat dead for eight hours.
  it("retries instead of cancelling when the turn-start context is not projected yet", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("startup-resume-message-not-yet-projected");
    const sourceTurnId = activeTurnWorkSourceId(messageId);
    const obligationId = `thread-work:active-turn-recovery:${threadId}:${sourceTurnId}`;

    await Effect.runPromise(
      harness.threadWorkObligations.insert({
        obligationId,
        threadId,
        sourceTurnId,
        kind: "active-turn-recovery",
        state: "pending",
        providerInstanceId: ProviderInstanceId.make("codex"),
        attempt: 0,
        nextAttemptAt: null,
        claimedAt: null,
        leaseExpiresAt: null,
        blockedReason: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await harness.wakeScheduler();

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    await waitFor(async () => {
      const work = await readObligation();
      return work !== undefined && (work.state === "sleeping" || work.state === "cancelled");
    }, 15_000);

    const parked = await readObligation();
    expect(parked?.state).toBe("sleeping");
    expect(parked?.blockedReason).toContain("turn-start context has not been projected yet");
    expect(harness.sendTurn).not.toHaveBeenCalled();

    await Effect.runPromise(
      harness.threadWorkObligations.cancelByThread({
        threadId,
        updatedAt: "2026-01-01T00:01:00.000Z",
        blockedReason: "test cleanup",
        mode: "thread-terminal",
      }),
    );
  });

  // A real CLI spawn leaves the session "connecting" for ~10 seconds after the
  // turn is dispatched. Retiring the obligation as completed in that window
  // abandons the turn that is about to start: nothing supervises it, so the
  // silence watchdog never runs and a hung upstream request spins the UI
  // forever with no error and no retry. Observed in production 2026-08-05,
  // where an auto-resume turn sat silent for five minutes and then died with
  // "Request timed out" that never reached the user.
  it("keeps supervising a turn dispatched while the session is still connecting", async () => {
    const harness = await createHarness({
      startSessionEffect: (session) =>
        Effect.succeed({ ...session, status: "connecting" as const }),
    });
    const threadId = ThreadId.make("thread-1");
    const messageId = asMessageId("user-message-connecting-session");
    const sourceTurnId = activeTurnWorkSourceId(messageId);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-connecting"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "resume while the provider is still spawning",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    const readObligation = () =>
      harness.obligationByKey({ threadId, sourceTurnId, kind: "active-turn-recovery" });

    // The turn is genuinely dispatched...
    await waitFor(async () => harness.sendTurn.mock.calls.length > 0, 10_000);

    // ...and the obligation stays live rather than retiring. Before the fix it
    // flipped to "completed" as soon as the post-send status read came back
    // anything other than "running".
    await waitFor(async () => {
      const work = await readObligation();
      return work !== undefined && (work.state === "claimed" || work.state === "executing");
    }, 10_000);

    const supervising = await readObligation();
    expect(supervising?.state).not.toBe("completed");
    expect(supervising?.state).not.toBe("cancelled");

    await Effect.runPromise(
      harness.threadWorkObligations.cancelByThread({
        threadId,
        updatedAt: "2026-01-01T00:01:00.000Z",
        blockedReason: "test cleanup",
        mode: "thread-terminal",
      }),
    );
  });

  // Provider failover can start a successor turn immediately after the old
  // turn settles. The thread shell then points at the successor, but the work
  // obligation still owns the old turn. Waiting only on `latestTurn` stranded
  // that obligation until the silence watchdog fired, which in turn blocked
  // every newer send on the thread. Observed on the 3D Modeling Trial thread:
  // Codex had the eventual message, while the app looked stuck for minutes.
  effectIt.effect("settles the supervised turn after a successor becomes latest", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const threadId = ThreadId.make("thread-1");
      const originalTurnId = asTurnId("turn-before-failover");
      const successorTurnId = asTurnId("turn-after-failover");
      const codex = ProviderInstanceId.make("codex");

      harness.sendTurn.mockImplementation(() =>
        Effect.sync(() => {
          const index = harness.runtimeSessions.findIndex(
            (session) => session.threadId === threadId,
          );
          const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
          if (session !== undefined) {
            harness.runtimeSessions[index] = {
              ...session,
              status: "running",
              activeTurnId: originalTurnId,
            };
          }
          return { threadId, turnId: originalTurnId };
        }),
      );

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-before-failover"),
        threadId,
        message: {
          messageId: asMessageId("message-before-failover"),
          role: "user",
          text: "Start the original turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-original-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: originalTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      });

      const readObligation = harness.threadWorkObligations
        .getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(asMessageId("message-before-failover")),
          kind: "active-turn-recovery",
        })
        .pipe(Effect.map(Option.getOrUndefined));
      expect((yield* readObligation)?.state).toBe("executing");

      const runtimeIndex = harness.runtimeSessions.findIndex(
        (session) => session.threadId === threadId,
      );
      const runtimeSession = runtimeIndex >= 0 ? harness.runtimeSessions[runtimeIndex] : undefined;
      if (runtimeSession !== undefined) {
        harness.runtimeSessions[runtimeIndex] = {
          ...runtimeSession,
          status: "running",
          activeTurnId: successorTurnId,
        };
      }
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-successor-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: successorTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:03.000Z",
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      });

      const overtakenReadModel = yield* Effect.promise(harness.readModel);
      expect(
        overtakenReadModel.threads.find((thread) => thread.id === threadId)?.latestTurn?.turnId,
      ).toBe(successorTurnId);
      yield* Effect.promise(() =>
        waitFor(async () => {
          const obligation = await runtime!.runPromise(readObligation);
          return obligation?.state === "completed";
        }),
      );
      expect((yield* readObligation)?.state).toBe("completed");
    }),
  );

  // A steer can fail because the provider already abandoned the turn the
  // projection still shows as running — a lost settle event or a dead adapter
  // thread. Nothing else ever settles that phantom: every later message parks
  // behind it until a manual Stop (observed live 2026-08-30, 4m48s of queued
  // messages behind a turn Codex reported as no longer active). The reconcile
  // probe re-checks after a grace and dispatches the same session stop the
  // Stop button sends, sparing the parked delivery so it promotes on its own.
  it("settles a phantom running turn when the provider rejects its steer", async () => {
    const harness = await createHarness({ staleSteerReconcileGraceMs: 120 });
    const threadId = ThreadId.make("thread-1");
    const hostTurnId = asTurnId("turn-phantom-steer-host");
    const freshTurnId = asTurnId("turn-phantom-steer-fresh");

    let sendTurnCalls = 0;
    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        _options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<
        { threadId: ThreadId; turnId: TurnId },
        ProviderAdapterRequestError | ProviderAdapterProcessError
      > =>
        Effect.suspend(() => {
          sendTurnCalls += 1;
          if (sendTurnCalls === 1) {
            const index = harness.runtimeSessions.findIndex(
              (session) => session.threadId === threadId,
            );
            const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
            if (session !== undefined) {
              harness.runtimeSessions[index] = {
                ...session,
                status: "running",
                activeTurnId: hostTurnId,
              };
            }
            return Effect.succeed({ threadId, turnId: hostTurnId });
          }
          if (sendTurnCalls === 2) {
            return Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "turn/steer",
                detail: "turn is no longer active",
              }),
            );
          }
          return Effect.succeed({ threadId, turnId: freshTurnId });
        }),
    );

    const dispatchTurn = (commandId: string, messageId: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId: asMessageId(messageId),
            role: "user",
            text: messageId,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const readObligation = (messageId: string) =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );

    await dispatchTurn(
      "cmd-phantom-steer-host",
      "message-phantom-steer-host",
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => sendTurnCalls === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-phantom-steer-host-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: hostTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await waitFor(async () => {
      const obligation = await readObligation("message-phantom-steer-host");
      return obligation?.state === "executing";
    });

    // The provider abandons the turn without any settle event reaching the
    // projection: the live session goes idle while the projection still says
    // "running".
    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === threadId,
    );
    const runtimeSession = runtimeIndex >= 0 ? harness.runtimeSessions[runtimeIndex] : undefined;
    if (runtimeSession === undefined) {
      throw new Error("Expected the host provider session to exist.");
    }
    harness.runtimeSessions[runtimeIndex] = { ...runtimeSession, status: "ready" };

    const steerMessageId = "message-phantom-steer-follow-up";
    await dispatchTurn("cmd-phantom-steer-follow-up", steerMessageId, "2026-01-01T00:00:03.000Z");
    await waitFor(() => sendTurnCalls >= 2);

    // The probe settles the phantom, the spared parked delivery promotes the
    // message as a fresh turn, and the stale host turn is left incomplete.
    await waitFor(async () => {
      const obligation = await readObligation(steerMessageId);
      return obligation?.state === "completed" && sendTurnCalls >= 3;
    });
    const hostTurn = await Effect.runPromise(
      harness.projectionTurns
        .getByTurnId({ threadId, turnId: hostTurnId })
        .pipe(Effect.map(Option.getOrUndefined)),
    );
    expect(hostTurn?.state).toBe("incomplete");
  });

  // The counterpart guard: a transient steer failure against a turn the
  // provider is still genuinely running must reconcile nothing — the message
  // stays parked and delivers at the natural turn boundary, exactly the
  // pre-probe behavior.
  it("leaves a live turn alone when a steer fails transiently", async () => {
    const harness = await createHarness({ staleSteerReconcileGraceMs: 10 });
    const threadId = ThreadId.make("thread-1");
    const hostTurnId = asTurnId("turn-live-steer-host");

    let sendTurnCalls = 0;
    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        _options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<
        { threadId: ThreadId; turnId: TurnId },
        ProviderAdapterRequestError | ProviderAdapterProcessError
      > =>
        Effect.suspend(() => {
          sendTurnCalls += 1;
          if (sendTurnCalls === 1) {
            const index = harness.runtimeSessions.findIndex(
              (session) => session.threadId === threadId,
            );
            const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
            if (session !== undefined) {
              harness.runtimeSessions[index] = {
                ...session,
                status: "running",
                activeTurnId: hostTurnId,
              };
            }
            return Effect.succeed({ threadId, turnId: hostTurnId });
          }
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider: "codex",
              method: "turn/steer",
              detail: "temporarily unavailable",
              failureKind: "retryable-upstream",
            }),
          );
        }),
    );

    const dispatchTurn = (commandId: string, messageId: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId: asMessageId(messageId),
            role: "user",
            text: messageId,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const readObligation = (messageId: string) =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );

    await dispatchTurn(
      "cmd-live-steer-host",
      "message-live-steer-host",
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => sendTurnCalls === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-live-steer-host-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: hostTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await waitFor(async () => {
      const obligation = await readObligation("message-live-steer-host");
      return obligation?.state === "executing";
    });

    const steerMessageId = "message-live-steer-follow-up";
    const listCallsBefore = harness.listSessions.mock.calls.length;
    await dispatchTurn("cmd-live-steer-follow-up", steerMessageId, "2026-01-01T00:00:03.000Z");
    await waitFor(() => sendTurnCalls >= 2);

    // Wait for the post-grace reconciliation probe to inspect live sessions and
    // confirm the steered turn is still active, reconciling nothing.
    await waitFor(() => harness.listSessions.mock.calls.length > listCallsBefore);
    await harness.drain();

    const model = await harness.readModel();
    const thread = model.threads.find((candidate) => candidate.id === threadId);
    expect(thread?.session?.status).toBe("running");
    expect(thread?.session?.activeTurnId).toBe(hostTurnId);
    const parked = await readObligation(steerMessageId);
    expect(parked?.state).toBe("pending");
    expect(sendTurnCalls).toBe(2);
  });

  it("retries a steer that missed an ending turn into the next turn that starts", async () => {
    // 2026-11-12: a message sent the instant a turn ended failed its steer
    // (the session was closing), and an older queued message then started
    // the next turn. The message waited out that whole 17-minute turn.
    const harness = await createHarness({ staleSteerReconcileGraceMs: 60 });
    const threadId = ThreadId.make("thread-1");
    const codex = ProviderInstanceId.make("codex");
    const hostTurnId = asTurnId("turn-ending-host");
    const nextTurnId = asTurnId("turn-started-by-older-message");

    let sendTurnCalls = 0;
    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<
        { threadId: ThreadId; turnId: TurnId },
        ProviderAdapterRequestError | ProviderAdapterProcessError
      > =>
        Effect.suspend(() => {
          sendTurnCalls += 1;
          const index = harness.runtimeSessions.findIndex(
            (session) => session.threadId === threadId,
          );
          const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
          if (sendTurnCalls === 1) {
            if (session !== undefined) {
              harness.runtimeSessions[index] = {
                ...session,
                status: "running",
                activeTurnId: hostTurnId,
              };
            }
            return Effect.succeed({ threadId, turnId: hostTurnId });
          }
          if (sendTurnCalls === 2) {
            return Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "turn/steer",
                detail: "session closing",
                failureKind: "retryable-upstream",
              }),
            );
          }
          options?.onNativeDispatchRoute?.({
            providerInstanceId: codex,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          });
          return Effect.succeed({ threadId, turnId: nextTurnId });
        }),
    );

    const dispatchTurn = (commandId: string, messageId: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId: asMessageId(messageId),
            role: "user",
            text: messageId,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const setRunning = (commandId: string, turnId: TurnId, updatedAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(commandId),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            providerInstanceId: codex,
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
    const readObligation = (messageId: string) =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );

    await dispatchTurn("cmd-ending-host", "message-ending-host", "2026-01-01T00:00:01.000Z");
    await waitFor(() => sendTurnCalls === 1);
    await setRunning("cmd-ending-host-running", hostTurnId, "2026-01-01T00:00:02.000Z");
    await waitFor(async () => (await readObligation("message-ending-host"))?.state === "executing");

    const lateMessageId = "message-sent-as-turn-ended";
    await dispatchTurn("cmd-sent-as-turn-ended", lateMessageId, "2026-01-01T00:00:03.000Z");
    await waitFor(() => sendTurnCalls === 2);
    await waitFor(async () => (await readObligation(lateMessageId))?.state === "pending");

    // An older queued message starts the next turn.
    const index = harness.runtimeSessions.findIndex((session) => session.threadId === threadId);
    const session = harness.runtimeSessions[index];
    if (session !== undefined) {
      harness.runtimeSessions[index] = { ...session, status: "running", activeTurnId: nextTurnId };
    }
    await setRunning("cmd-next-turn-running", nextTurnId, "2026-01-01T00:00:04.000Z");

    await waitFor(() => sendTurnCalls === 3);
    const retried = harness.sendTurn.mock.calls[2]?.[0] as {
      readonly messageId?: string;
      readonly liveSteerTarget?: { readonly activeTurnId?: string };
    };
    expect(retried.messageId).toBe(lateMessageId);
    expect(retried.liveSteerTarget?.activeTurnId).toBe(nextTurnId);
    await waitFor(async () => (await readObligation(lateMessageId))?.state === "completed");
  });

  // Full-flow regression for the mid-turn send ("steer") pipeline: a steer is
  // injected into the live turn immediately when the provider accepts it, the
  // parked delivery resolves without double-sending, a steer the provider
  // rejects stays parked and delivers at turn end, and the user's Stop never
  // drops a parked message.
  it("uses the admitted no-receipt steer policy after a receipt-capable registry snapshot", async () => {
    const harness = await createHarness({
      getCapabilitiesEffect: () =>
        Effect.succeed({
          sessionModelSwitch: "in-session" as const,
          messageDeliveryReceipts: true,
        }),
      nativeRouteCapabilitiesEffect: () =>
        Effect.succeed({
          sessionModelSwitch: "in-session" as const,
          messageDeliveryReceipts: false,
        }),
    });
    const threadId = ThreadId.make("thread-1");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const hostTurnId = asTurnId("turn-steer-finalization-host");

    const dispatchTurn = (commandId: string, messageId: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId: asMessageId(messageId),
            role: "user",
            text: messageId,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const readObligation = (messageId: string) =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );
    const readPendingTurn = (messageId: string) =>
      Effect.runPromise(
        harness.projectionTurns.getPendingTurnStart({
          threadId,
          messageId: asMessageId(messageId),
        }),
      );

    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() => {
          options?.onNativeDispatchRoute?.({
            providerInstanceId,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          });
          const index = harness.runtimeSessions.findIndex(
            (session) => session.threadId === threadId,
          );
          const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
          const liveTurnId = session?.activeTurnId;
          if (session?.status === "running" && liveTurnId !== undefined) {
            return { threadId, turnId: liveTurnId };
          }
          if (session !== undefined) {
            harness.runtimeSessions[index] = {
              ...session,
              status: "running",
              activeTurnId: hostTurnId,
            };
          }
          return { threadId, turnId: hostTurnId };
        }),
    );

    await dispatchTurn(
      "cmd-steer-finalization-host",
      "message-steer-finalization-host",
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === threadId,
    );
    const runtimeSession = runtimeIndex >= 0 ? harness.runtimeSessions[runtimeIndex] : undefined;
    if (runtimeSession === undefined) {
      throw new Error("Expected the host provider session to exist.");
    }
    harness.runtimeSessions[runtimeIndex] = {
      ...runtimeSession,
      status: "running",
      activeTurnId: hostTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-steer-finalization-host-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: hostTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await waitFor(async () => {
      const obligation = await readObligation("message-steer-finalization-host");
      return obligation?.state === "executing";
    });

    // This harness adapter does not declare durable delivery receipts. Its
    // successful send result is therefore the acceptance boundary, so the
    // temporary marker and exact pending placeholder finalize immediately.
    const immediateMessageId = "message-steer-finalization-immediate";
    await dispatchTurn(
      "cmd-steer-finalization-immediate",
      immediateMessageId,
      "2026-01-01T00:00:03.000Z",
    );
    await waitFor(async () => {
      const obligation = await readObligation(immediateMessageId);
      return obligation?.state === "completed" && obligation.blockedReason === null;
    });
    expect(Option.isNone(await readPendingTurn(immediateMessageId))).toBe(true);

    // Hold a second steer in sendTurn, then project its durable receipt first.
    // When the delayed send subsequently fails, its fallback transition is
    // stale and must lose the blocked-reason CAS instead of rearming delivery.
    const racedMessageId = "message-steer-finalization-receipt-race";
    let racedSendSettled = false;
    const racedSend = Effect.runSync(Deferred.make<{ threadId: ThreadId; turnId: TurnId }>());
    harness.sendTurn.mockImplementation(
      (
        rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> => {
        options?.onNativeDispatchRoute?.({
          providerInstanceId,
          sessionGeneration: null,
          messageDeliveryReceipts: false,
        });
        const messageId = (rawInput as { readonly messageId?: string }).messageId;
        if (messageId !== racedMessageId) {
          return Effect.succeed({ threadId, turnId: hostTurnId });
        }
        return Deferred.await(racedSend).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              racedSendSettled = true;
            }),
          ),
        );
      },
    );

    let staleFallbackAttempted = false;
    const transition = harness.threadWorkObligations.transition;
    vi.spyOn(harness.threadWorkObligations, "transition").mockImplementation((input) =>
      transition(input).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (
              input.state === "pending" &&
              input.expectedBlockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
            ) {
              staleFallbackAttempted = true;
            }
          }),
        ),
      ),
    );

    await dispatchTurn(
      "cmd-steer-finalization-receipt-race",
      racedMessageId,
      "2026-01-01T00:00:04.000Z",
    );
    await waitFor(async () => {
      const obligation = await readObligation(racedMessageId);
      return (
        obligation?.state === "completed" &&
        obligation.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
      );
    });
    expect(Option.isSome(await readPendingTurn(racedMessageId))).toBe(true);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-steer-finalization-delivery-receipt"),
        threadId,
        activity: {
          id: EventId.make("activity-steer-finalization-delivery-receipt"),
          tone: "info",
          kind: "message.delivered",
          summary: "Message delivered to the provider",
          payload: { messageId: racedMessageId },
          turnId: hostTurnId,
          createdAt: "2026-01-01T00:00:04.100Z",
        },
        createdAt: "2026-01-01T00:00:04.100Z",
      }),
    );
    await waitFor(async () => {
      const obligation = await readObligation(racedMessageId);
      return obligation?.state === "completed" && obligation.blockedReason === null;
    });
    expect(Option.isNone(await readPendingTurn(racedMessageId))).toBe(true);

    await Effect.runPromise(
      Deferred.die(racedSend, new Error("late send failure after durable receipt")),
    );
    await waitFor(() => racedSendSettled && staleFallbackAttempted);

    expect(await readObligation(racedMessageId)).toMatchObject({
      state: "completed",
      blockedReason: null,
    });
    expect(Option.isNone(await readPendingTurn(racedMessageId))).toBe(true);
    expect(
      harness.sendTurn.mock.calls.filter(
        (call) => (call[0] as { readonly messageId?: string }).messageId === racedMessageId,
      ),
    ).toHaveLength(1);
  });

  it("uses the admitted receipt-capable steer policy after a non-receipt registry snapshot", async () => {
    const threadId = ThreadId.make("thread-1");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const hostTurnId = asTurnId("turn-exact-delivery-receipt-host");
    const steerMessageId = asMessageId("message-exact-delivery-receipt-steer");
    const harness = await createHarness({
      getCapabilitiesEffect: () =>
        Effect.succeed({
          sessionModelSwitch: "in-session" as const,
          messageDeliveryReceipts: false,
        }),
      nativeRouteCapabilitiesEffect: () =>
        Effect.succeed({
          sessionModelSwitch: "in-session" as const,
          messageDeliveryReceipts: true,
        }),
      sendTurnEffect: (_rawInput, _runtimeSessions, options) =>
        (options?.onNativeDispatch ?? Effect.void).pipe(
          Effect.as({ threadId, turnId: hostTurnId }),
        ),
    });
    const dispatchTurn = (commandId: string, messageId: MessageId, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId,
            role: "user",
            text: String(messageId),
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const readSteerObligation = () =>
      Effect.runPromise(
        harness.threadWorkObligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(steerMessageId),
            kind: "active-turn-recovery",
          })
          .pipe(Effect.map(Option.getOrUndefined)),
      );

    await dispatchTurn(
      "cmd-exact-delivery-receipt-host",
      asMessageId("message-exact-delivery-receipt-host"),
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const liveSession = harness.runtimeSessions[0];
    if (liveSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[0] = {
      ...liveSession,
      status: "running",
      activeTurnId: hostTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-exact-delivery-receipt-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: hostTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();

    await dispatchTurn(
      "cmd-exact-delivery-receipt-steer",
      steerMessageId,
      "2026-01-01T00:00:03.000Z",
    );
    await waitFor(async () => {
      const obligation = await readSteerObligation();
      return (
        obligation?.state === "completed" &&
        obligation.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
      );
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-wrong-delivery-receipt"),
        threadId,
        activity: {
          id: EventId.make("activity-wrong-delivery-receipt"),
          tone: "info",
          kind: "message.delivered",
          summary: "Different message delivered",
          payload: { messageId: "message-some-other-steer" },
          turnId: hostTurnId,
          createdAt: "2026-01-01T00:00:03.100Z",
        },
        createdAt: "2026-01-01T00:00:03.100Z",
      }),
    );
    expect(await readSteerObligation()).toMatchObject({
      state: "completed",
      blockedReason: ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON,
    });
    expect(
      Option.isSome(
        await Effect.runPromise(
          harness.projectionTurns.getPendingTurnStart({ threadId, messageId: steerMessageId }),
        ),
      ),
    ).toBe(true);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-exact-delivery-receipt"),
        threadId,
        activity: {
          id: EventId.make("activity-exact-delivery-receipt"),
          tone: "info",
          kind: "message.delivered",
          summary: "Message delivered to the provider",
          payload: { messageId: steerMessageId },
          turnId: hostTurnId,
          createdAt: "2026-01-01T00:00:03.200Z",
        },
        createdAt: "2026-01-01T00:00:03.200Z",
      }),
    );
    await waitFor(async () => {
      const obligation = await readSteerObligation();
      return obligation?.state === "completed" && obligation.blockedReason === null;
    });
    expect(
      Option.isNone(
        await Effect.runPromise(
          harness.projectionTurns.getPendingTurnStart({ threadId, messageId: steerMessageId }),
        ),
      ),
    ).toBe(true);
    await harness.drain();
  });

  it("dispatches a live user steer before slow session work finishes", async () => {
    const sessionWorkEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseSessionWork = await Effect.runPromise(Deferred.make<void>());
    const steerAccepted = await Effect.runPromise(Deferred.make<void>());
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-priority-steer-host");
    const steerMessageId = asMessageId("message-priority-steer");
    let startCount = 0;
    let holdSessionWork = false;
    let didBlockSessionWork = false;
    const harness = await createHarness({
      startSessionEffect: (session) => {
        startCount += 1;
        return Effect.succeed(session);
      },
      getCapabilitiesEffect: () =>
        holdSessionWork && !didBlockSessionWork
          ? Effect.sync(() => {
              didBlockSessionWork = true;
            }).pipe(
              Effect.andThen(Deferred.succeed(sessionWorkEntered, undefined)),
              Effect.andThen(Deferred.await(releaseSessionWork)),
              Effect.as({ sessionModelSwitch: "in-session" as const }),
            )
          : Effect.succeed({ sessionModelSwitch: "in-session" as const }),
      sendTurnEffect: (rawInput) => {
        const messageId = (rawInput as { readonly messageId?: MessageId }).messageId;
        return (
          messageId === steerMessageId ? Deferred.succeed(steerAccepted, undefined) : Effect.void
        ).pipe(Effect.as({ threadId, turnId: activeTurnId }));
      },
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-priority-steer-host"),
        threadId,
        message: {
          messageId: asMessageId("message-priority-steer-host"),
          role: "user",
          text: "Start the long turn.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    const liveSession = harness.runtimeSessions[0];
    if (liveSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[0] = {
      ...liveSession,
      status: "running",
      activeTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-priority-steer-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();
    holdSessionWork = true;

    // Hold ordinary session reconfiguration before it can tear down the live
    // provider. The priority lane must still reach the exact native turn.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-priority-steer-slow-resume"),
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(sessionWorkEntered).pipe(Effect.timeout("5 seconds")));

    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-priority-steer"),
          threadId,
          message: {
            messageId: steerMessageId,
            role: "user",
            text: "Change direction immediately.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );

      await Effect.runPromise(Deferred.await(steerAccepted).pipe(Effect.timeout("5 seconds")));
      expect(startCount).toBe(1);
      expect(
        harness.sendTurn.mock.calls.some((call) => {
          const input = call[0] as ProviderSendTurnInput;
          return (
            input.messageId === steerMessageId &&
            input.liveSteerTarget?.providerInstanceId === ProviderInstanceId.make("codex") &&
            input.liveSteerTarget.activeTurnId === activeTurnId
          );
        }),
      ).toBe(true);
    } finally {
      await Effect.runPromise(Deferred.succeed(releaseSessionWork, undefined));
    }

    await harness.drain();
    expect(startCount).toBe(2);
  });

  it("starts repeated live steers in FIFO order before either provider response resolves", async () => {
    const firstSteerEntered = await Effect.runPromise(Deferred.make<void>());
    const secondSteerEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseFirstNativeAdmission = await Effect.runPromise(Deferred.make<void>());
    const releaseSteers = await Effect.runPromise(Deferred.make<void>());
    const followupWorkEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseFollowupWork = await Effect.runPromise(Deferred.make<void>());
    let blockFollowupWork = false;
    let dispatchFollowupWork: Effect.Effect<void> = Effect.void;
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-repeated-steer-host");
    const firstMessageId = asMessageId("message-repeated-steer-first");
    const secondMessageId = asMessageId("message-repeated-steer-second");
    const harness = await createHarness({
      getCapabilitiesEffect: () =>
        blockFollowupWork
          ? Deferred.succeed(followupWorkEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFollowupWork)),
              Effect.as({ sessionModelSwitch: "in-session" as const }),
            )
          : Effect.succeed({ sessionModelSwitch: "in-session" as const }),
      sendTurnEffect: (rawInput, _runtimeSessions, options) => {
        const input = rawInput as ProviderSendTurnInput;
        const entered =
          input.messageId === firstMessageId
            ? firstSteerEntered
            : input.messageId === secondMessageId
              ? secondSteerEntered
              : undefined;
        if (entered === undefined) {
          return Effect.succeed({ threadId, turnId: activeTurnId });
        }
        const waitForAdmission =
          input.messageId === firstMessageId
            ? Deferred.await(releaseFirstNativeAdmission)
            : Effect.void;
        return waitForAdmission.pipe(
          Effect.andThen(options?.onNativeDispatch ?? Effect.void),
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Deferred.await(releaseSteers)),
          Effect.andThen(
            input.messageId === secondMessageId
              ? Effect.sync(() => {
                  blockFollowupWork = true;
                }).pipe(Effect.andThen(Effect.suspend(() => dispatchFollowupWork)))
              : Effect.void,
          ),
          Effect.as({ threadId, turnId: activeTurnId }),
        );
      },
    });
    dispatchFollowupWork = harness.engine
      .dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-repeated-steer-followup-work"),
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:05.000Z",
      })
      .pipe(Effect.asVoid, Effect.orDie);

    const dispatchTurn = (
      commandId: string,
      messageId: MessageId,
      createdAt: string,
      modelSelection?: ModelSelection,
    ) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: {
            messageId,
            role: "user",
            text: String(messageId),
            attachments: [],
          },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );

    await dispatchTurn(
      "cmd-repeated-steer-host",
      asMessageId("message-repeated-steer-host"),
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const liveSession = harness.runtimeSessions[0];
    if (liveSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[0] = {
      ...liveSession,
      status: "running",
      activeTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-repeated-steer-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();

    await dispatchTurn("cmd-repeated-steer-first", firstMessageId, "2026-01-01T00:00:03.000Z");
    await dispatchTurn("cmd-repeated-steer-second", secondMessageId, "2026-01-01T00:00:04.000Z", {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex-next",
    });
    await waitFor(() =>
      harness.sendTurn.mock.calls.some(
        (call) => (call[0] as ProviderSendTurnInput).messageId === firstMessageId,
      ),
    );
    expect(
      harness.sendTurn.mock.calls.some(
        (call) => (call[0] as ProviderSendTurnInput).messageId === secondMessageId,
      ),
    ).toBe(false);

    await Effect.runPromise(Deferred.succeed(releaseFirstNativeAdmission, undefined));
    await Effect.runPromise(
      Effect.all([Deferred.await(firstSteerEntered), Deferred.await(secondSteerEntered)], {
        concurrency: 2,
      }).pipe(Effect.timeout("5 seconds")),
    );

    expect(
      harness.sendTurn.mock.calls
        .map((call) => (call[0] as ProviderSendTurnInput).messageId)
        .filter((messageId) => messageId === firstMessageId || messageId === secondMessageId),
    ).toEqual([firstMessageId, secondMessageId]);

    const drainCompleted = await Effect.runPromise(Deferred.make<void>());
    const drainFiber = Effect.runFork(
      harness.drainEffect.pipe(Effect.andThen(Deferred.succeed(drainCompleted, undefined))),
    );
    await Effect.runPromise(Effect.yieldNow);
    expect(await Effect.runPromise(Deferred.isDone(drainCompleted))).toBe(false);

    await Effect.runPromise(Deferred.succeed(releaseSteers, undefined));
    await Effect.runPromise(Deferred.await(followupWorkEntered).pipe(Effect.timeout("5 seconds")));
    expect(await Effect.runPromise(Deferred.isDone(drainCompleted))).toBe(false);
    await Effect.runPromise(Deferred.succeed(releaseFollowupWork, undefined));
    await Effect.runPromise(Fiber.join(drainFiber).pipe(Effect.timeout("5 seconds")));
  });

  it("re-arms a steer when restart teardown removed its exact live target", async () => {
    const restartEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseRestart = await Effect.runPromise(Deferred.make<void>());
    const threadId = ThreadId.make("thread-1");
    const activeTurnId = asTurnId("turn-restart-teardown-host");
    const steerMessageId = asMessageId("message-restart-teardown-steer");
    let startCount = 0;
    const harness = await createHarness({
      serializeSessionLifecycle: true,
      startSessionEffect: (session, runtimeSessions) => {
        startCount += 1;
        if (startCount !== 2) return Effect.succeed(session);
        runtimeSessions.splice(0, runtimeSessions.length);
        return Deferred.succeed(restartEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestart)),
          Effect.as(session),
        );
      },
      sendTurnEffect: (rawInput, runtimeSessions) => {
        const input = rawInput as ProviderSendTurnInput;
        if (input.messageId !== steerMessageId || input.liveSteerTarget === undefined) {
          return Effect.succeed({ threadId, turnId: activeTurnId });
        }
        const target = input.liveSteerTarget;
        const targetIsLive = runtimeSessions.some(
          (session) =>
            session.threadId === threadId &&
            session.providerInstanceId === target?.providerInstanceId &&
            session.status === "running" &&
            session.activeTurnId === target?.activeTurnId,
        );
        return targetIsLive
          ? Effect.succeed({ threadId, turnId: activeTurnId })
          : Effect.fail(
              new ProviderAdapterRequestError({
                provider: "codex",
                method: "turn/steer",
                detail: "exact live turn was removed by restart teardown",
              }),
            );
      },
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-restart-teardown-host"),
        threadId,
        message: {
          messageId: asMessageId("message-restart-teardown-host"),
          role: "user",
          text: "Start the long turn.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const liveSession = harness.runtimeSessions[0];
    if (liveSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[0] = {
      ...liveSession,
      status: "running",
      activeTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-restart-teardown-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-restart-teardown-slow-resume"),
        threadId,
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(restartEntered).pipe(Effect.timeout("5 seconds")));
    expect(harness.runtimeSessions).toHaveLength(0);

    try {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-restart-teardown-steer"),
          threadId,
          message: {
            messageId: steerMessageId,
            role: "user",
            text: "Change direction immediately.",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );
      await waitFor(() =>
        harness.sendTurn.mock.calls.some(
          (call) => (call[0] as ProviderSendTurnInput).messageId === steerMessageId,
        ),
      );
      await waitFor(async () => {
        const obligation = await Effect.runPromise(
          harness.threadWorkObligations.getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(steerMessageId),
            kind: "active-turn-recovery",
          }),
        );
        return Option.isSome(obligation) && obligation.value.state === "pending";
      });
      expect(startCount).toBe(2);
    } finally {
      await Effect.runPromise(Deferred.succeed(releaseRestart, undefined));
    }

    await harness.drain();
    await waitFor(
      () =>
        harness.sendTurn.mock.calls.filter(
          (call) => (call[0] as ProviderSendTurnInput).messageId === steerMessageId,
        ).length === 2,
    );
    await waitFor(async () => {
      const obligation = await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(steerMessageId),
          kind: "active-turn-recovery",
        }),
      );
      return Option.isSome(obligation) && obligation.value.state === "completed";
    });
    expect(startCount).toBe(2);
  });

  it("announces a queued message's hand-off to the running turn, and its return when refused", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const codex = ProviderInstanceId.make("codex");
    const refuseSteerFor = new Set<string>();
    harness.sendTurn.mockImplementation(
      (
        rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() =>
          options?.onNativeDispatchRoute?.({
            providerInstanceId: codex,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          }),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const request = rawInput as { readonly messageId?: string };
              const index = harness.runtimeSessions.findIndex(
                (session) => session.threadId === threadId,
              );
              const live = index >= 0 ? harness.runtimeSessions[index] : undefined;
              const liveTurnId = live?.activeTurnId ?? undefined;
              if (live?.status === "running" && liveTurnId !== undefined) {
                if (request.messageId !== undefined && refuseSteerFor.has(request.messageId)) {
                  return Effect.die(
                    new ProviderAdapterRequestError({
                      provider: "codex",
                      method: "turn/steer",
                      detail: "steer refused in test",
                    }),
                  );
                }
                return (options?.onNativeDispatch ?? Effect.void).pipe(
                  Effect.as({ threadId, turnId: liveTurnId }),
                );
              }
              const turnId = asTurnId("turn-live-1");
              if (index >= 0 && live !== undefined) {
                harness.runtimeSessions[index] = {
                  ...live,
                  status: "running",
                  activeTurnId: turnId,
                };
              }
              return Effect.succeed({ threadId, turnId });
            }),
          ),
        ),
    );
    const dispatchTurn = (commandId: string, messageId: string, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: { messageId: asMessageId(messageId), role: "user", text, attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const handoffs = async (messageId: string) => {
      const model = await harness.readModel();
      return (model.threads.find((thread) => thread.id === threadId)?.activities ?? [])
        .filter((activity) =>
          ((activity.payload as { messageIds?: string[] }).messageIds ?? []).includes(messageId),
        )
        .map((activity) => `${activity.kind}@${activity.turnId}`);
    };

    await dispatchTurn("cmd-handoff-start", "handoff-start", "start", "2026-01-01T00:00:01.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-handoff-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-live-1"),
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    // A queued message joins the running turn: clients hear it was handed over
    // (so Cancel goes away) before they hear it was sent.
    const accepted = "held-user-message:handoff-accepted";
    await dispatchTurn(
      "cmd-handoff-accepted",
      accepted,
      "also do this",
      "2026-01-01T00:00:03.000Z",
    );
    await waitFor(async () => (await handoffs(accepted)).length >= 2);
    expect(await handoffs(accepted)).toEqual([
      "provider.queue.steered@turn-live-1",
      "provider.queue.promoted@turn-live-1",
    ]);

    // The provider refuses the hand-off: the message is waiting again.
    const refused = "held-user-message:handoff-refused";
    refuseSteerFor.add(refused);
    await dispatchTurn("cmd-handoff-refused", refused, "and this", "2026-01-01T00:00:04.000Z");
    await waitFor(async () => (await handoffs(refused)).length >= 2);
    expect((await handoffs(refused)).slice(0, 2)).toEqual([
      "provider.queue.steered@turn-live-1",
      "provider.queue.steer-returned@turn-live-1",
    ]);
  });

  /** Another chat's turn fills the provider's only slot, and `task` waits for it in `chat`. */
  const holdScheduledTaskForSlot = async () => {
    const codex = ProviderInstanceId.make("codex");
    const alternate = ProviderInstanceId.make("codex-other");
    const chat = ThreadId.make("thread-1");
    const busyChat = ThreadId.make("thread-busy");
    const task = asMessageId("vm-task:nightly");
    const busyTask = asMessageId("vm-task:busy");
    const busySent = Promise.withResolvers<void>();
    const taskSent = Promise.withResolvers<void>();
    const typed = [asMessageId("typed-1"), asMessageId("typed-2")] as const;
    const turnOf = (messageId: string) => asTurnId(`turn-for-${messageId}`);
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    const harness = await createHarness({
      serverSettings: {
        chatMode: "shared-backend",
        backgroundTurnLimits: { perProvider: 1 },
        providerInstances: { [alternate]: { driver: ProviderDriverKind.make("codex") } },
        sharedBackend: {
          maxActiveThreads: 4,
          maxSubagents: 0,
          instances: {},
          providerSelections: {
            [ProviderDriverKind.make("codex")]: createModelSelection(codex, "gpt-5-codex"),
          },
        },
      },
      // Like a provider: a send joins the live turn, or starts one of its own.
      sendTurnEffect: (rawInput, sessions) =>
        Effect.sync(() => {
          const { threadId, messageId } = rawInput as ProviderSendTurnInput;
          const index = sessions.findIndex((session) => session.threadId === threadId);
          const live = sessions[index]!;
          const turnId = live.activeTurnId ?? turnOf(String(messageId));
          sessions[index] = { ...live, status: "running", activeTurnId: turnId };
          if (messageId === busyTask) busySent.resolve();
          if (messageId === task) taskSent.resolve();
          return { threadId, turnId };
        }),
    });
    const send = (
      threadId: ThreadId,
      messageId: MessageId,
      second: number,
      commandId = `cmd-send-${messageId}`,
    ) =>
      harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(commandId),
        threadId,
        message: {
          messageId,
          role: "user",
          text: `Text of ${messageId}`,
          attachments: [],
          ...(messageId.startsWith("vm-task:") ? { inputOrigin: "agent-loop" as const } : {}),
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(second),
      });
    const setSession = (threadId: ThreadId, activeTurnId: TurnId | null, second: number) =>
      harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-session-${threadId}-${second}`),
        threadId,
        session: {
          threadId,
          status: activeTurnId === null ? "ready" : "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: at(second),
        },
        createdAt: at(second),
      });
    const endTurn = async (threadId: ThreadId, second: number) => {
      const index = harness.runtimeSessions.findIndex((session) => session.threadId === threadId);
      harness.runtimeSessions[index] = {
        ...harness.runtimeSessions[index]!,
        status: "ready",
        activeTurnId: undefined,
      };
      await setSession(threadId, null, second);
    };
    const work = (threadId: ThreadId, messageId: MessageId) =>
      harness.obligationByKey({
        threadId,
        sourceTurnId: activeTurnWorkSourceId(messageId),
        kind: "active-turn-recovery",
      });
    const sends = () =>
      harness.sendTurn.mock.calls.map((call) => call[0] as unknown as ProviderSendTurnInput);
    const sent = () => sends().map((input) => String(input.messageId));
    const messageOfTurn = async (turnId: TurnId) =>
      Option.getOrUndefined(
        await Effect.runPromise(harness.projectionTurns.getByTurnId({ threadId: chat, turnId })),
      )?.pendingMessageId;
    const chatShell = async () =>
      (await harness.readModel()).threads.find((thread) => thread.id === chat)!;

    // Another chat's scheduled turn holds the provider's only slot.
    await harness.dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd-busy-chat"),
      threadId: busyChat,
      projectId: asProjectId("project-1"),
      title: "Busy",
      modelSelection: { instanceId: alternate, model: "gpt-5-codex" },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
      createdAt: at(0),
    });
    await send(busyChat, busyTask, 1);
    await busySent.promise;
    await setSession(busyChat, turnOf(busyTask), 2);

    await runtime!.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const changes = yield* Stream.toQueue((yield* ThreadPendingWorkSignal).changes, {
            capacity: 1,
            strategy: "sliding",
          });
          yield* Effect.promise(() => send(chat, task, 3));
          while (
            (yield* Effect.promise(() => work(chat, task)))?.blockedReason !==
            WAITING_FOR_PROVIDER_CAPACITY_REASON
          ) {
            yield* Queue.take(changes);
          }
        }),
      ),
    );
    expect((await chatShell()).pendingWork).toMatchObject({
      waitingFor: "provider-capacity",
      slotWait: {
        scope: "provider",
        limit: 1,
        providerInstanceId: codex,
        holderThreadIds: [busyChat],
      },
    });
    return {
      harness,
      chat,
      busyChat,
      task,
      taskSent: taskSent.promise,
      busyTask,
      typed,
      turnOf,
      at,
      send,
      setSession,
      endTurn,
      work,
      sends,
      sent,
      messageOfTurn,
      chatShell,
    };
  };

  it("answers typed messages in their own turn while a scheduled task waits for a slot", async () => {
    const {
      harness,
      chat,
      busyChat,
      task,
      busyTask,
      typed,
      turnOf,
      send,
      setSession,
      endTurn,
      work,
      sends,
      sent,
      messageOfTurn,
      chatShell,
    } = await holdScheduledTaskForSlot();

    // The first typed message starts at once and owns the turn it started.
    await send(chat, typed[0], 4);
    await waitFor(() => sent().includes(typed[0]));
    await setSession(chat, turnOf(typed[0]), 5);
    await harness.drain();
    expect(await messageOfTurn(turnOf(typed[0]))).toBe(typed[0]);
    expect((await chatShell()).pendingWork?.waitingFor ?? null).toBeNull();

    // The second joins that turn without dragging the held task in with it.
    await send(chat, typed[1], 6);
    await waitFor(() => sent().includes(typed[1]));
    await waitFor(async () => (await work(chat, typed[1]))?.state === "completed");
    expect(sent()).toEqual([busyTask, ...typed]);
    expect(sends().some((input) => input.input?.includes(`Text of ${task}`))).toBe(false);

    await endTurn(chat, 7);
    await waitFor(async () => (await work(chat, typed[0]))?.state === "completed");
    await harness.drain();
    expect(await work(chat, task)).toMatchObject({
      state: "pending",
      attempt: 0,
      blockedReason: WAITING_FOR_PROVIDER_CAPACITY_REASON,
    });
    expect((await chatShell()).pendingWork?.waitingFor).toBe("provider-capacity");

    // The slot frees: the task runs once, in a turn of its own.
    await endTurn(busyChat, 8);
    await waitFor(() => sent().includes(task));
    await setSession(chat, turnOf(task), 9);
    await harness.drain();
    expect(await messageOfTurn(turnOf(task))).toBe(task);
    expect((await chatShell()).latestTurn?.turnId).toBe(turnOf(task));
    await endTurn(chat, 10);
    await waitFor(async () => (await work(chat, task))?.state === "completed");
    expect(sent()).toEqual([busyTask, ...typed, task]);
  });

  effectIt.live("starts a waiting task as soon as the saved turn limit has room for it", () =>
    Effect.gen(function* () {
      const { harness, task, taskSent, busyTask, sent } =
        yield* Effect.promise(holdScheduledTaskForSlot);
      expect(sent()).toEqual([busyTask]);
      // The other chat's turn still runs; only the setting changed.
      yield* harness.policySettings.updateSettings({ backgroundTurnLimits: { perProvider: 2 } });
      yield* Effect.promise(() => taskSent);
      expect(sent()).toEqual([busyTask, task]);
    }),
  );

  effectIt.live("starts a waiting task once when Shared Backend is turned off", () =>
    Effect.gen(function* () {
      const { harness, task, taskSent, busyTask, sent, chatShell } =
        yield* Effect.promise(holdScheduledTaskForSlot);
      yield* harness.policySettings.updateSettings({ chatMode: "standard" });
      yield* Effect.promise(() => taskSent);
      yield* Effect.promise(harness.drain);
      expect(sent()).toEqual([busyTask, task]);
      expect((yield* Effect.promise(chatShell)).pendingWork?.waitingFor ?? null).toBeNull();
      expect(harness.interruptTurn).not.toHaveBeenCalled();
    }),
  );

  it("never sends a scheduled task that was withdrawn while it waited for a slot", async () => {
    const {
      harness,
      chat,
      busyChat,
      task,
      busyTask,
      typed,
      turnOf,
      at,
      send,
      setSession,
      endTurn,
      work,
      sends,
      sent,
      messageOfTurn,
      chatShell,
    } = await holdScheduledTaskForSlot();
    const withdraw = (threadId: ThreadId, messageId: MessageId, second: number) =>
      harness.dispatch({
        type: "thread.queued-message.remove",
        commandId: CommandId.make(`cmd-withdraw-${messageId}`),
        threadId,
        messageId,
        createdAt: at(second),
      });

    // A task the provider already has cannot be taken back.
    await expect(withdraw(busyChat, busyTask, 4)).rejects.toThrow(
      "This message is already being sent or has been delivered.",
    );
    expect((await work(busyChat, busyTask))?.state).toBe("executing");

    await withdraw(chat, task, 5);
    const withdrawn = { state: "cancelled", blockedReason: QUEUED_MESSAGE_REMOVED_REASON };
    expect(await work(chat, task)).toMatchObject(withdrawn);
    expect((await chatShell()).pendingWork ?? null).toBeNull();

    // Not even a late retry of the same prompt brings it back.
    await send(chat, task, 6, "cmd-late-retry");
    expect(await work(chat, task)).toMatchObject(withdrawn);

    // The slot frees, and the next message gets a turn of its own.
    await endTurn(busyChat, 7);
    await waitFor(async () => (await work(busyChat, busyTask))?.state === "completed");
    await harness.wakeScheduler();
    await harness.drain();
    await send(chat, typed[0], 8);
    await waitFor(() => sent().includes(typed[0]));
    await setSession(chat, turnOf(typed[0]), 9);
    await harness.drain();
    expect(await messageOfTurn(turnOf(typed[0]))).toBe(typed[0]);
    expect(sent()).toEqual([busyTask, typed[0]]);
    expect(sends().some((input) => input.input?.includes(`Text of ${task}`))).toBe(false);
    expect(await work(chat, task)).toMatchObject(withdrawn);
  });

  it("injects steers into a running turn and parks them when the provider refuses", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const codex = ProviderInstanceId.make("codex");
    const refuseSteerFor = new Set<string>();
    let startedTurns = 0;
    harness.sendTurn.mockImplementation(
      (
        rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() =>
          options?.onNativeDispatchRoute?.({
            providerInstanceId: codex,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          }),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const request = rawInput as { readonly messageId?: string };
              const index = harness.runtimeSessions.findIndex(
                (session) => session.threadId === threadId,
              );
              const live = index >= 0 ? harness.runtimeSessions[index] : undefined;
              const liveTurnId = live?.activeTurnId ?? undefined;
              if (live?.status === "running" && liveTurnId !== undefined) {
                // Mid-turn send = steer attempt against the live turn.
                if (request.messageId !== undefined && refuseSteerFor.has(request.messageId)) {
                  return Effect.die(
                    new ProviderAdapterRequestError({
                      provider: "codex",
                      method: "turn/steer",
                      detail: "steer refused in test",
                    }),
                  );
                }
                return (options?.onNativeDispatch ?? Effect.void).pipe(
                  Effect.as({ threadId, turnId: liveTurnId }),
                );
              }
              startedTurns += 1;
              const turnId = asTurnId(`turn-live-${startedTurns}`);
              if (index >= 0 && live !== undefined) {
                harness.runtimeSessions[index] = {
                  ...live,
                  status: "running",
                  activeTurnId: turnId,
                };
              }
              return Effect.succeed({ threadId, turnId });
            }),
          ),
        ),
    );
    const providerIdle = () => {
      const index = harness.runtimeSessions.findIndex((session) => session.threadId === threadId);
      if (index >= 0) {
        const existing = harness.runtimeSessions[index];
        if (existing !== undefined) {
          harness.runtimeSessions[index] = {
            ...existing,
            status: "ready",
            activeTurnId: undefined,
          };
        }
      }
    };
    const dispatchTurn = (commandId: string, messageId: string, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: { messageId: asMessageId(messageId), role: "user", text, attachments: [] },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const setSession = (
      commandId: string,
      status: "running" | "ready",
      activeTurnId: TurnId | null,
      updatedAt: string,
    ) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(commandId),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            providerInstanceId: codex,
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt,
          },
          createdAt: updatedAt,
        }),
      );
    const obligationState = async (messageId: string) => {
      const row = await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
          kind: "active-turn-recovery",
        }),
      );
      return Option.getOrUndefined(row)?.state;
    };
    const deliveredMessageIds = () =>
      harness.sendTurn.mock.calls.map(
        (call) => (call[0] as { readonly messageId?: string }).messageId,
      );

    // Message 1 starts a turn; its delivery obligation becomes the supervisor.
    await dispatchTurn(
      "cmd-steer-msg1",
      "steer-msg-1",
      "start working",
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await setSession(
      "cmd-steer-running-1",
      "running",
      asTurnId("turn-live-1"),
      "2026-01-01T00:00:02.000Z",
    );
    await waitFor(async () => (await obligationState("steer-msg-1")) === "executing");

    // Reproduce the production race: on a supervisor-less running session the
    // scheduler can claim the durable delivery before the event reactor gets
    // to its live-steer branch. The reactor must take over this executing row
    // instead of leaving the message queued for the blocking turn's lifetime.
    const firstObligation = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(asMessageId("steer-msg-1")),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(
      await Effect.runPromise(
        harness.threadWorkObligations.transition({
          obligationId: firstObligation.obligationId,
          expectedState: "executing",
          expectedAttempt: firstObligation.attempt,
          state: "completed",
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          updatedAt: "2026-01-01T00:00:02.250Z",
        }),
      ),
    ).toBe(true);
    await Effect.runPromise(
      harness.threadWorkObligations.insert({
        obligationId: `thread-work:active-turn-recovery:${threadId}:turn-start:steer-msg-2`,
        threadId,
        sourceTurnId: activeTurnWorkSourceId(asMessageId("steer-msg-2")),
        kind: "active-turn-recovery",
        state: "executing",
        providerInstanceId: codex,
        attempt: 1,
        nextAttemptAt: null,
        claimedAt: "2026-01-01T00:00:02.500Z",
        leaseExpiresAt: "2026-01-01T00:01:02.500Z",
        blockedReason: null,
        createdAt: "2026-01-01T00:00:02.500Z",
        updatedAt: "2026-01-01T00:00:02.500Z",
      }),
    );

    // Message 2 mid-turn: the provider accepts the steer, so it reaches the
    // agent immediately and its parked delivery resolves as completed.
    await dispatchTurn("cmd-steer-msg2", "steer-msg-2", "steer me", "2026-01-01T00:00:03.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(deliveredMessageIds()[1]).toBe("steer-msg-2");
    await waitFor(async () => (await obligationState("steer-msg-2")) === "completed");
    expect(await obligationState("steer-msg-1")).toBe("completed");

    // Message 3 mid-turn: the provider refuses the steer (turn boundary race,
    // old binary). The message parks and must not dispatch while the turn runs.
    refuseSteerFor.add("steer-msg-3");
    await dispatchTurn("cmd-steer-msg3", "steer-msg-3", "park me", "2026-01-01T00:00:04.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 3); // the refused steer attempt
    expect(await obligationState("steer-msg-3")).toBe("pending");
    expect(await obligationState("steer-msg-1")).toBe("completed");

    // Turn 1 completes: the parked message delivers as its own turn.
    providerIdle();
    await setSession("cmd-steer-idle-1", "ready", null, "2026-01-01T00:00:05.000Z");
    await waitFor(
      () => harness.sendTurn.mock.calls.length === 4 && deliveredMessageIds()[3] === "steer-msg-3",
    );
    await setSession(
      "cmd-steer-running-2",
      "running",
      asTurnId("turn-live-2"),
      "2026-01-01T00:00:06.000Z",
    );
    await waitFor(async () => (await obligationState("steer-msg-3")) === "executing");

    // Messages 4 and 5 arrive mid-turn 2 and both steers are refused. Explicit
    // Stop cancels the parked batch along with the running turn.
    refuseSteerFor.add("steer-msg-4");
    await dispatchTurn("cmd-steer-msg4", "steer-msg-4", "after stop", "2026-01-01T00:00:07.000Z");
    await waitFor(() => harness.sendTurn.mock.calls.length === 5); // refused steer attempt
    expect(await obligationState("steer-msg-4")).toBe("pending");
    refuseSteerFor.add("steer-msg-5");
    await dispatchTurn(
      "cmd-steer-msg5",
      "steer-msg-5",
      "also after stop",
      "2026-01-01T00:00:07.500Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 6); // second refused steer attempt
    expect(await obligationState("steer-msg-5")).toBe("pending");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-steer-interrupt"),
        threadId,
        turnId: asTurnId("turn-live-2"),
        createdAt: "2026-01-01T00:00:08.000Z",
      }),
    );
    expect(await obligationState("steer-msg-4")).toBe("cancelled");
    expect(await obligationState("steer-msg-5")).toBe("cancelled");
    await harness.drain();
    expect(deliveredMessageIds()).toEqual([
      "steer-msg-1",
      "steer-msg-2",
      "steer-msg-3",
      "steer-msg-3",
      "steer-msg-4",
      "steer-msg-5",
    ]);
    // The steered message was consumed by the live turn — it must not be
    // re-delivered as its own turn afterwards.
    expect(deliveredMessageIds().filter((messageId) => messageId === "steer-msg-2")).toHaveLength(
      1,
    );
  });

  it("does not let a late steer acceptance revert a newer model selection", async () => {
    // ACP providers resolve a mid-turn send only when the turn ends. The
    // selection-accepted bookkeeping that runs on that resolution used to write
    // the send's selection back unconditionally — minutes later, over a switch
    // the user had made in the meantime (2026-09-01: Grok written back over a
    // switch to Claude one second after it was made).
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const codex = ProviderInstanceId.make("codex");
    const originalSelection: ModelSelection = { instanceId: codex, model: "gpt-5.4" };
    const switchedSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    };
    const releaseSteer = await Effect.runPromise(Deferred.make<void>());
    let startedTurns = 0;
    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() =>
          options?.onNativeDispatchRoute?.({
            providerInstanceId: codex,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          }),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const index = harness.runtimeSessions.findIndex(
                (session) => session.threadId === threadId,
              );
              const live = index >= 0 ? harness.runtimeSessions[index] : undefined;
              const liveTurnId = live?.activeTurnId ?? undefined;
              if (live?.status === "running" && liveTurnId !== undefined) {
                // The steer is admitted at once but, like Grok, only resolves
                // when the turn it joined ends.
                return (options?.onNativeDispatch ?? Effect.void).pipe(
                  Effect.andThen(Deferred.await(releaseSteer)),
                  Effect.as({ threadId, turnId: liveTurnId }),
                );
              }
              startedTurns += 1;
              const turnId = asTurnId(`turn-stale-steer-${startedTurns}`);
              if (index >= 0 && live !== undefined) {
                harness.runtimeSessions[index] = {
                  ...live,
                  status: "running",
                  activeTurnId: turnId,
                };
              }
              return Effect.succeed({ threadId, turnId });
            }),
          ),
        ),
    );
    const dispatchTurn = (commandId: string, messageId: string, text: string, createdAt: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(commandId),
          threadId,
          message: { messageId: asMessageId(messageId), role: "user", text, attachments: [] },
          modelSelection: originalSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
    const projectedSelection = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)?.modelSelection;
    const obligationState = async (messageId: string) => {
      const row = await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(asMessageId(messageId)),
          kind: "active-turn-recovery",
        }),
      );
      return Option.getOrUndefined(row)?.state;
    };

    await dispatchTurn(
      "cmd-stale-steer-msg1",
      "stale-steer-msg-1",
      "start working",
      "2026-01-01T00:00:01.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stale-steer-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: codex,
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-stale-steer-1"),
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    // A mid-turn message steers into the live turn and is held there.
    await dispatchTurn(
      "cmd-stale-steer-msg2",
      "stale-steer-msg-2",
      "keep going",
      "2026-01-01T00:00:03.000Z",
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    // The user switches providers while the provider still holds that steer.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-stale-steer-switch"),
        threadId,
        modelSelection: switchedSelection,
      }),
    );
    await waitFor(async () => Equal.equals(await projectedSelection(), switchedSelection));

    await Effect.runPromise(Deferred.succeed(releaseSteer, undefined));
    await waitFor(async () => (await obligationState("stale-steer-msg-2")) === "completed");
    await harness.drain();

    // The late acceptance must not write the steer's older selection back.
    expect(await projectedSelection()).toEqual(switchedSelection);
  });

  it("does not let a late originating sendTurn acceptance revert a newer model selection", async () => {
    // Grok (and other ACP adapters) resolve the first sendTurn only when the
    // turn ends. Switching providers mid-turn used to lose to that resolution
    // writing the originating selection back after the picker had already
    // moved — the same "had to apply it twice" failure as a late steer.
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const grok = ProviderInstanceId.make("grok");
    const originalSelection: ModelSelection = { instanceId: grok, model: "grok-4" };
    const switchedSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    };
    const releaseTurn = await Effect.runPromise(Deferred.make<void>());
    harness.sendTurn.mockImplementation(
      (
        _rawInput: unknown,
        options?: ProviderServiceSendTurnOptions,
      ): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() =>
          options?.onNativeDispatchRoute?.({
            providerInstanceId: grok,
            sessionGeneration: null,
            messageDeliveryReceipts: false,
          }),
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const index = harness.runtimeSessions.findIndex(
                (session) => session.threadId === threadId,
              );
              const live = index >= 0 ? harness.runtimeSessions[index] : undefined;
              const turnId = live?.activeTurnId ?? asTurnId("turn-stale-origin-1");
              if (index >= 0 && live !== undefined && live.activeTurnId === undefined) {
                harness.runtimeSessions[index] = {
                  ...live,
                  status: "running",
                  activeTurnId: turnId,
                };
              }
              return (options?.onNativeDispatch ?? Effect.void).pipe(
                Effect.andThen(Deferred.await(releaseTurn)),
                Effect.as({ threadId, turnId }),
              );
            }),
          ),
        ),
    );
    const projectedSelection = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)?.modelSelection;

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-stale-origin-msg1"),
        threadId,
        message: {
          messageId: asMessageId("stale-origin-msg-1"),
          role: "user",
          text: "start working",
          attachments: [],
        },
        modelSelection: originalSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stale-origin-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          providerInstanceId: grok,
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-stale-origin-1"),
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-stale-origin-switch"),
        threadId,
        modelSelection: switchedSelection,
      }),
    );
    await waitFor(async () => Equal.equals(await projectedSelection(), switchedSelection));

    await Effect.runPromise(Deferred.succeed(releaseTurn, undefined));
    await harness.drain();
    expect(await projectedSelection()).toEqual(switchedSelection);
  });

  it("parks a Default-mode settings update instead of steering it into the Agent turn", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const activeTurnId = asTurnId("turn-settings-agent-active");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-settings-agent-mode"),
        threadId,
        interactionMode: "agent",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-settings-agent-turn"),
        threadId,
        message: {
          messageId: asMessageId("message-settings-agent-turn"),
          role: "user",
          text: "Keep working in Agent mode.",
          attachments: [],
        },
        interactionMode: "agent",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === threadId,
    );
    const runtimeSession = harness.runtimeSessions[runtimeIndex];
    if (runtimeSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[runtimeIndex] = {
      ...runtimeSession,
      status: "running",
      activeTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-settings-agent-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId,
          runtimeMode: "approval-required",
          activeTurnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-settings-default-mode"),
        threadId,
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    const settingsMessageId = asMessageId("message-settings-default-mode");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-settings-default-turn"),
        threadId,
        message: {
          messageId: settingsMessageId,
          role: "user",
          text: "Settings updated: interaction mode to Default. Apply these settings immediately.",
          attachments: [],
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId,
      turnId: activeTurnId,
    });
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    // The settings message is never steered into the dying turn. Once the
    // reactor has stopped that turn it also releases the turn's durable
    // owners and clears the session row itself, so the parked delivery starts
    // a fresh turn without a provider session event or a Stop click.
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    const replacement = harness.sendTurn.mock.calls[1]?.[0] as Record<string, unknown> | undefined;
    expect(replacement).not.toHaveProperty("liveSteerTarget");
    expect(JSON.stringify(replacement)).toContain("Settings updated: interaction mode to Default.");
    await harness.drain();
    const obligation = Option.getOrUndefined(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(settingsMessageId),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(obligation?.state).toBe("completed");
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.interactionMode).toBe("default");
    expect(thread?.session?.activeTurnId ?? null).not.toBe(activeTurnId);
  });

  it("generates a thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";
    harness.generateThreadTitle.mockReturnValue(Effect.succeed({ title: "Generated title" }));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    expect(harness.generateThreadTitle.mock.calls[0]?.[0]).toMatchObject({
      message: "Please investigate reconnect failures after restarting the session.",
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Generated title"
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Generated title");
  });

  it("does not overwrite an existing custom thread title on the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Please investigate reconnect failures after restar...";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-custom"),
        threadId: ThreadId.make("thread-1"),
        title: "Keep this custom title",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-preserve"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-preserve"),
          role: "user",
          text: "Please investigate reconnect failures after restarting the session.",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.generateThreadTitle).not.toHaveBeenCalled();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Keep this custom title");
  });

  it("matches the client-seeded title even when the outgoing prompt is reformatted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const seededTitle = "Fix reconnect spinner on resume";
    harness.generateThreadTitle.mockReturnValue(
      Effect.succeed({
        title: "Reconnect spinner resume bug",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-title-formatted-seed"),
        threadId: ThreadId.make("thread-1"),
        title: seededTitle,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-title-formatted"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-title-formatted"),
          role: "user",
          text: "[effort:high]\\n\\nFix reconnect spinner on resume",
          attachments: [],
        },
        titleSeed: seededTitle,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateThreadTitle.mock.calls.length === 1);
    await waitFor(async () => {
      const readModel = await harness.readModel();
      return (
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.title ===
        "Reconnect spinner resume bug"
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.title).toBe("Reconnect spinner resume bug");
  });

  it("generates a worktree branch name for the first turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-branch"),
        threadId: ThreadId.make("thread-1"),
        branch: "t3code/1234abcd",
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    harness.generateBranchName.mockImplementation((input: unknown) =>
      Effect.succeed({
        branch:
          typeof input === "object" &&
          input !== null &&
          "modelSelection" in input &&
          typeof input.modelSelection === "object" &&
          input.modelSelection !== null &&
          "model" in input.modelSelection &&
          typeof input.modelSelection.model === "string"
            ? `feature/${input.modelSelection.model}`
            : "feature/generated",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-branch-model"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-branch-model"),
          role: "user",
          text: "Add a safer reconnect backoff.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.generateBranchName.mock.calls.length === 1);
    await waitFor(() => harness.refreshStatus.mock.calls.length === 1);
    expect(harness.generateBranchName.mock.calls[0]?.[0]).toMatchObject({
      message: "Add a safer reconnect backoff.",
    });
    expect(harness.refreshStatus.mock.calls[0]?.[0]).toBe("/tmp/provider-project-worktree");
  });

  it("forwards codex model options through session start and turn send", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast"),
          role: "user",
          text: "hello fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ]),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ]),
    });
  });

  it("forwards claude effort options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort"),
          role: "user",
          text: "hello with effort",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it("forwards claude fast mode options through session start and turn send", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-fast-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-fast-mode"),
          role: "user",
          text: "hello with fast mode",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "fastMode", value: true }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-opus-4-6",
        [{ id: "fastMode", value: true }],
      ),
    });
  });

  it("forwards plan interaction mode to the provider turn request", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("cmd-interaction-mode-set-plan"),
        threadId: ThreadId.make("thread-1"),
        interactionMode: "plan",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-plan"),
          role: "user",
          text: "plan this change",
          attachments: [],
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      interactionMode: "plan",
    });
  });

  it("tells the provider which chat sent a message, without changing the stored text", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-from-chat"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-from-chat"),
          role: "user",
          senderThreadId: ThreadId.make("thread-garden"),
          senderThreadTitle: "Garden",
          text: "Can you take the tiling bug?",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const sent = harness.sendTurn.mock.calls[0]?.[0] as { readonly input?: string } | undefined;
    expect(sent).toMatchObject({ messageText: "Can you take the tiling bug?" });
    expect(sent?.input).toMatch(
      /^\[Sent by "Garden" \(thread thread-garden\), another chat, not the person\. [^\]]*workspace_consult[^\]]*\]\n\nCan you take the tiling bug\?$/u,
    );
  });

  it("preserves the active session model when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unsupported-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unsupported-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
  });

  it("restarts the same-thread provider session and hands off context when in-session model switching is unsupported", async () => {
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-model-restart-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-model-restart-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-model-restart-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-model-restart-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.1-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.1-codex",
      },
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string } };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: { handoff: { reason: "manual_model_switch" } },
      currentRequest: "second",
    });
  });

  it("starts a first turn on the requested provider instance even when it differs from the thread model", async () => {
    const harness = await createHarness({
      threadModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-first"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-first"),
          role: "user",
          text: "hello claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession).toHaveBeenCalledTimes(1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claudeAgent"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("moves a thread off a removed Claude login to the one the person picked", async () => {
    // Seen on a Windows host: the chat's last session ran on a login that was
    // then removed, and every later message failed with "Provider
    // 'claude_account_3' is not implemented" whatever login was picked.
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claude_account_3"),
        model: "claude-opus-4-6",
      },
      sharedClaudeSessions: true,
      removedInstanceIds: ["claude_account_3"],
    });
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-removed-login-session"),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claude_account_3"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-removed-login-turn"),
        threadId,
        message: {
          messageId: asMessageId("user-message-removed-login"),
          role: "user",
          text: "carry on",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude_account_4"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      providerInstanceId: ProviderInstanceId.make("claude_account_4"),
    });
    // The new login has never seen this conversation: it gets the digest,
    // which names the login it came from.
    const sent = harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined;
    expect(sent?.input).toContain("carry on");
    expect(sent?.input).toContain("claude_account_3");
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("claude_account_4"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toBeUndefined();
  });

  it("reuses the same provider session when runtime mode is unchanged", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-unchanged-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-unchanged-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls.length).toBe(1);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    const reused = await harness.readModel();
    expect(
      reused.threads.find((thread) => thread.id === ThreadId.make("thread-1"))?.session?.status,
    ).toBe("ready");
  });

  it("restarts an existing Codex thread on a compatible requested instance without reusing its cursor", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-compatible-codex-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-compatible-codex-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex_work"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.startSession).toHaveBeenCalledTimes(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex_work"),
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string } };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: { handoff: { reason: "manual_provider_switch" } },
      currentRequest: "second",
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
  });

  describe("moving a Claude thread to another login", () => {
    const threadId = ThreadId.make("thread-1");
    const resumeCursor = { resume: "00000000-0000-4000-8000-000000000001" };
    const makeHarness = () =>
      createHarness({
        sharedClaudeSessions: true,
        threadModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
        transcriptReplayBinding: {
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          resumeCursor,
        },
      });
    const startTurn = (
      harness: Awaited<ReturnType<typeof makeHarness>>,
      text: string,
      instanceId: string,
    ) =>
      harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-login-move-${text}`),
        threadId,
        message: {
          messageId: asMessageId(`user-message-login-move-${text}`),
          role: "user",
          text,
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make(instanceId),
          model: "claude-sonnet-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

    it("resumes a running session instead of handing off a digest", async () => {
      const harness = await makeHarness();
      await startTurn(harness, "first", "claudeAgent");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);

      await startTurn(harness, "second", "claude_work");
      await waitFor(() => harness.sendTurn.mock.calls.length === 2);

      expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
        providerInstanceId: ProviderInstanceId.make("claude_work"),
        resumeCursor,
      });
      expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({ input: "second" });
    });

    it("resumes a stopped session too", async () => {
      const harness = await makeHarness();
      await startTurn(harness, "only", "claude_work");
      await waitFor(() => harness.sendTurn.mock.calls.length === 1);

      expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
        providerInstanceId: ProviderInstanceId.make("claude_work"),
        resumeCursor,
      });
      expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({ input: "only" });
    });
  });

  it("restarts the provider session when the thread workspace changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-1"),
          role: "user",
          text: "first in project root",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      cwd: "/tmp/provider-project",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-worktree-change"),
        threadId: ThreadId.make("thread-1"),
        worktreePath: "/tmp/provider-project-worktree",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-workspace-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-workspace-2"),
          role: "user",
          text: "second in worktree",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project-worktree",
      resumeCursor: { opaque: "resume-1" },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it("restarts claude sessions when claude effort changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-1"),
          role: "user",
          text: "first claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "medium" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-claude-effort-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-claude-effort-2"),
          role: "user",
          text: "second claude turn",
          attachments: [],
        },
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-sonnet-4-6",
          [{ id: "effort", value: "max" }],
        ),
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "max" }],
      ),
    });
  });

  it.each([
    {
      name: "another account",
      assigned: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    },
    {
      name: "another effort on the same account",
      assigned: createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-sonnet-4-6", [
        { id: "effort", value: "max" },
      ]),
    },
  ])("runs a turn that names no model on an assignment saved to $name", async ({ assigned }) => {
    const harness = await createHarness({
      threadModelSelection: createModelSelection(
        ProviderInstanceId.make("claudeAgent"),
        "claude-sonnet-4-6",
        [{ id: "effort", value: "medium" }],
      ),
    });
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";
    const send = (id: string, text: string) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-saved-assignment-${id}`),
          threadId,
          message: {
            messageId: asMessageId(`user-message-saved-assignment-${id}`),
            role: "user",
            text,
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );

    await send("1", "first");
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    expect(harness.startSession.mock.calls).toHaveLength(1);

    // Settings saves the assignment and starts nothing; the live session
    // is still the one it replaced.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-saved-assignment-save"),
        threadId,
        modelSelection: assigned,
      }),
    );
    await send("2", "second");

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls).toHaveLength(2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      providerInstanceId: assigned.instanceId,
      modelSelection: assigned,
    });

    // Once the session runs on the assignment, later sends reuse it. The
    // real ProviderService stops a thread's session on any other instance
    // when it starts one; this mock keeps both, so drop the replaced one.
    const replaced = harness.runtimeSessions.findIndex(
      (session) =>
        session.threadId === threadId && session.providerInstanceId !== assigned.instanceId,
    );
    if (replaced >= 0) harness.runtimeSessions.splice(replaced, 1);
    await send("3", "third");
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    expect(harness.startSession.mock.calls).toHaveLength(2);
  });

  it("restarts claude after metadata advances before a fast-mode settings turn", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const fastSelection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-4-6",
      [{ id: "fastMode", value: true }],
    );
    const normalSelection = createModelSelection(
      ProviderInstanceId.make("claudeAgent"),
      "claude-opus-4-6",
      [{ id: "fastMode", value: false }],
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast-on"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast-on"),
          role: "user",
          text: "first fast turn",
          attachments: [],
        },
        modelSelection: fastSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    // The UI persists the desired metadata before it starts the settings turn.
    // That projection must not be mistaken for the live SDK session state.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-fast-off-metadata"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: normalSelection,
      }),
    );
    await waitFor(async () => {
      const readModel = await harness.readModel();
      return Equal.equals(
        readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"))?.modelSelection,
        normalSelection,
      );
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-fast-off"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-fast-off"),
          role: "user",
          text: "Settings updated: normal speed. Apply these settings immediately.",
          attachments: [],
        },
        modelSelection: normalSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      resumeCursor: { opaque: "resume-1" },
      modelSelection: normalSelection,
    });
  });

  it("restarts the provider session when runtime mode is updated on the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-1"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-runtime-mode-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-runtime-mode-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      resumeCursor: { opaque: "resume-1" },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[1]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
  });

  it("does not inject derived model options when restarting claude on runtime mode changes", async () => {
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
    });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-runtime-mode-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-claude-no-options"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      runtimeMode: "approval-required",
    });
  });

  it.each(["replaced", "failed"] as const)(
    "settles background tasks after an atomic provider replacement only when it succeeds (%s)",
    async (outcome) => {
      const now = "2026-01-01T00:00:00.000Z";
      const replacedAt = "2026-01-01T00:01:00.000Z";
      const threadId = ThreadId.make("thread-1");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const harness = await createHarness({
        startSessionEffect: (session, sessions) =>
          outcome === "failed"
            ? Effect.fail(
                new ProviderAdapterRequestError({
                  provider: "codex",
                  method: "startSession",
                  detail: "Replacement could not be prepared",
                }),
              )
            : Effect.sync(() => {
                sessions.length = 0;
                return { ...session, createdAt: replacedAt, updatedAt: replacedAt };
              }),
      });
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId,
        status: "ready",
        runtimeMode: "full-access",
        cwd: "/tmp/provider-project",
        createdAt: now,
        updatedAt: now,
      });
      await harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("replacement-owner-session"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          providerInstanceId,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      await harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("replacement-owner-child"),
        threadId,
        activity: {
          id: EventId.make("replacement-owner-child"),
          kind: "task.started",
          summary: "Codex subagent",
          tone: "info",
          payload: { taskId: "codex-subagent:owned", taskType: "subagent" },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      });
      await harness.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("replace-owner-mode"),
        threadId,
        runtimeMode: "approval-required",
        createdAt: replacedAt,
      });
      await harness.drain();
      expect(harness.startSession).toHaveBeenCalledTimes(1);
      expect(harness.stopSession).not.toHaveBeenCalled();
      const thread = (await harness.readModel()).threads.find((row) => row.id === threadId)!;
      const terminal = thread.activities.filter((activity) => activity.kind === "task.completed");
      expect(terminal).toHaveLength(outcome === "replaced" ? 1 : 0);
      if (outcome === "replaced") {
        expect(terminal[0]?.payload).toMatchObject({
          taskId: "codex-subagent:owned",
          status: "stopped",
        });
      } else {
        expect(harness.runtimeSessions[0]?.createdAt).toBe(now);
      }
    },
  );

  it("does not stop the active session when restart fails before rebind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-initial-full-access-2"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-restart-failure-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-restart-failure-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    harness.startSession.mockImplementationOnce(
      (_: unknown, __: unknown) => Effect.fail("simulated restart failure") as never,
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("cmd-runtime-mode-set-restart-failure"),
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return thread?.runtimeMode === "approval-required";
    });
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await harness.drain();

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.runtimeMode).toBe("full-access");
  });

  it("interrupts a live bound thread and continues on another provider with a JSON handoff", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const sourceTurnId = asTurnId("turn-provider-switch-source");
    let sendCount = 0;
    harness.sendTurn.mockImplementation(
      (_rawInput: unknown): Effect.Effect<{ threadId: ThreadId; turnId: TurnId }, never> =>
        Effect.sync(() => {
          sendCount += 1;
          if (sendCount === 1) {
            const index = harness.runtimeSessions.findIndex(
              (session) => session.threadId === ThreadId.make("thread-1"),
            );
            const session = index >= 0 ? harness.runtimeSessions[index] : undefined;
            if (session !== undefined) {
              harness.runtimeSessions[index] = {
                ...session,
                status: "running",
                activeTurnId: sourceTurnId,
              };
            }
          }
          return {
            threadId: ThreadId.make("thread-1"),
            turnId: sendCount === 1 ? sourceTurnId : asTurnId("turn-provider-switch-destination"),
          };
        }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === ThreadId.make("thread-1"),
    );
    const runtimeSession = harness.runtimeSessions[runtimeIndex];
    if (runtimeSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[runtimeIndex] = {
      ...runtimeSession,
      status: "running",
      activeTurnId: sourceTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-before-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-provider-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-provider-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    expect(harness.interruptTurn).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      turnId: sourceTurnId,
    });
    expect(harness.stopSession).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      expectedSession: {
        providerInstanceId: ProviderInstanceId.make("codex"),
        createdAt: runtimeSession.createdAt,
      },
    });

    // No provider session event follows on purpose. The source turn's own
    // delivery row is still its executing supervisor, and the scheduler
    // admits one active obligation per thread — so unless the reactor
    // releases that row and terminalizes the session itself, the parked
    // switch cannot be claimed until the user presses Stop (observed
    // 2026-09-02 on threads 66e462cc and 92806586: four minutes of "Queued").
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    const sourceDelivery = Option.getOrUndefined(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId: ThreadId.make("thread-1"),
          sourceTurnId: activeTurnWorkSourceId(asMessageId("user-message-provider-switch-1")),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(sourceDelivery?.state).toBe("cancelled");
    expect(sourceDelivery?.blockedReason).toBe("thread.turn-replacement-requested");
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(harness.startSession.mock.calls[1]?.[1]).not.toHaveProperty("resumeCursor");
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string } };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: { handoff: { reason: "manual_provider_switch" } },
      currentRequest: "second",
    });

    await harness.drain();
    await waitFor(async () => {
      const projected = (await harness.readModel()).threads.find(
        (entry) => entry.id === ThreadId.make("thread-1"),
      );
      return (
        projected?.activities.some((activity) => activity.kind === "provider.handoff.completed") ??
        false
      );
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.threadId).toBe("thread-1");
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe("claudeAgent");
    expect(thread?.session?.runtimeMode).toBe("approval-required");
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.handoff.completed"),
    ).toMatchObject({
      summary: "Switched from Codex to Claude",
      payload: expect.objectContaining({
        targetModel: "claude-opus-4-6",
        immediateRequirement: "second",
      }),
    });
  });

  it("moves a working chat onto its new assignment only while that turn is still running", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const sourceTurnId = asTurnId("turn-assignment-source");
    const assigned = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    };
    const settingsText =
      "Settings updated: claude-opus-4-6. Apply these settings immediately and continue the current task without waiting for another message.";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-assignment-first-turn"),
        threadId,
        message: {
          messageId: asMessageId("user-message-assignment-first"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === threadId,
    );
    const runtimeSession = harness.runtimeSessions[runtimeIndex];
    if (runtimeSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[runtimeIndex] = {
      ...runtimeSession,
      status: "running",
      activeTurnId: sourceTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-assignment-session-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    // Saving the assignment alone leaves the running turn where it is.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-assignment-save"),
        threadId,
        modelSelection: assigned,
      }),
    );

    // A hand-off aimed at a turn that is no longer the running one is
    // refused and records nothing: no message, no interrupt, no new turn.
    const staleMessageId = asMessageId("assignment-switch-stale");
    const refusal = await Effect.runPromise(
      Effect.flip(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-assignment-switch-stale"),
          threadId,
          expectedActiveTurnId: asTurnId("turn-that-already-ended"),
          message: { messageId: staleMessageId, role: "user", text: settingsText, attachments: [] },
          modelSelection: assigned,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      ),
    );
    expect(refusal).toMatchObject({
      detail: "This chat is no longer working on the turn this was meant for.",
    });
    const untouched = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(untouched?.messages.some((message) => message.id === staleMessageId)).toBe(false);
    expect(untouched?.modelSelection).toMatchObject(assigned);
    expect(untouched?.session).toMatchObject({ status: "running", activeTurnId: sourceTurnId });
    expect(harness.interruptTurn).not.toHaveBeenCalled();
    expect(harness.sendTurn.mock.calls.length).toBe(1);

    // Aimed at the turn that is running, it stops that turn and continues on
    // the assigned provider.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-assignment-switch"),
        threadId,
        expectedActiveTurnId: sourceTurnId,
        message: {
          messageId: asMessageId("assignment-switch"),
          role: "user",
          text: settingsText,
          attachments: [],
        },
        modelSelection: assigned,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId, turnId: sourceTurnId });
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await waitFor(() => harness.startSession.mock.calls.length === 2);
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    expect(harness.startSession.mock.calls[1]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as { kind?: string; context?: { handoff?: { reason?: string } } };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: { handoff: { reason: "manual_provider_switch" } },
    });
    await harness.drain();
  });

  it("keeps a successor connected when it starts during the outgoing handoff interrupt", async () => {
    const interruptEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseInterrupt = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      interruptTurnEffect: () =>
        Deferred.succeed(interruptEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInterrupt)),
        ),
    });
    const threadId = ThreadId.make("thread-1");
    const originalTurnId = asTurnId("outgoing-turn");
    const successorTurnId = asTurnId("successor-turn");
    const now = "2026-01-01T00:00:00.000Z";
    const successorTime = "2026-01-01T00:00:02.000Z";
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: originalTurnId,
      runtimeMode: "full-access",
      createdAt: now,
      updatedAt: now,
    });
    const originalProjection = {
      threadId,
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running" as const,
      activeTurnId: originalTurnId,
      runtimeMode: "full-access" as const,
      lastError: null,
      updatedAt: now,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("original-projection"),
        threadId,
        session: originalProjection,
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("handoff-during-interrupt"),
        threadId,
        message: {
          messageId: asMessageId("handoff-replacement"),
          role: "user",
          text: "Continue on Claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(interruptEntered));
    // Reproduce the real ordering: the scheduler has already installed the
    // replacement before the old provider's interrupt resolves.
    harness.runtimeSessions[0] = {
      ...harness.runtimeSessions[0]!,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      activeTurnId: successorTurnId,
      createdAt: successorTime,
      updatedAt: successorTime,
    };
    const successorProjection = {
      ...originalProjection,
      providerName: "claudeAgent",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      activeTurnId: successorTurnId,
      updatedAt: successorTime,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("successor-projection"),
        threadId,
        session: successorProjection,
        createdAt: successorTime,
      }),
    );
    // ProviderService's independently tested fence rejects this stale stop.
    harness.stopSession.mockImplementation((input) =>
      Effect.sync(() => {
        expect(input).toEqual({
          threadId,
          expectedSession: { providerInstanceId: ProviderInstanceId.make("codex"), createdAt: now },
        });
      }),
    );
    await Effect.runPromise(Deferred.succeed(releaseInterrupt, undefined));
    await harness.drain();
    expect(harness.stopSession).toHaveBeenCalledTimes(1);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject(successorProjection);
    const replacement = Option.getOrThrow(
      await Effect.runPromise(
        harness.threadWorkObligations.getByKey({
          threadId,
          sourceTurnId: activeTurnWorkSourceId(asMessageId("handoff-replacement")),
          kind: "active-turn-recovery",
        }),
      ),
    );
    expect(replacement.state).not.toBe("cancelled");
  });

  it("stops the live turn when a model switch on the same instance restarts the session", async () => {
    // The restart decision and the stop-the-outgoing-turn guard used to
    // disagree: the guard fired only on an INSTANCE change, while a model
    // change the provider cannot apply in-session restarts the session just
    // the same. The replacement session then started underneath a turn that
    // was still running and waited on a lifecycle lane the old one never
    // released, so the switch hung -- exactly the case a user hits when
    // changing model on one provider to keep working against a usage limit.
    const harness = await createHarness({ sessionModelSwitch: "unsupported" });
    const now = "2026-01-01T00:00:00.000Z";
    const sourceTurnId = asTurnId("turn-model-switch-source");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-live-model-switch-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-live-model-switch-1"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    const runtimeIndex = harness.runtimeSessions.findIndex(
      (session) => session.threadId === ThreadId.make("thread-1"),
    );
    const runtimeSession = harness.runtimeSessions[runtimeIndex];
    if (runtimeSession === undefined) throw new Error("provider session was not started");
    harness.runtimeSessions[runtimeIndex] = {
      ...runtimeSession,
      status: "running",
      activeTurnId: sourceTurnId,
    };
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-before-model-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: sourceTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-live-model-switch-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-live-model-switch-2"),
          role: "user",
          text: "second",
          attachments: [],
        },
        // Same provider instance, different model.
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.1-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    expect(harness.interruptTurn).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      turnId: sourceTurnId,
    });
    expect(harness.stopSession).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      expectedSession: {
        providerInstanceId: ProviderInstanceId.make("codex"),
        createdAt: runtimeSession.createdAt,
      },
    });
  });

  it("terminalizes a failed provider switch instead of retrying it", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-switch-failure-source"),
        threadId,
        message: {
          messageId: asMessageId("user-provider-switch-failure-source"),
          role: "user",
          text: "first",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    harness.sendTurn.mockImplementationOnce(
      () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "thread.turn.start",
            detail: "Provider validation rejected the handoff",
          }),
        ) as never,
    );
    const messageId = asMessageId("user-provider-switch-failure-target");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-provider-switch-failure-target"),
        threadId,
        message: {
          messageId,
          role: "user",
          text: "switch to Claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    // Settled once the failure is recorded and no work is left queued. "Send
    // again" below only revives a cancelled delivery, so the resend it
    // triggers is what proves the cancellation.
    const settledThread = async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      const failed = thread?.activities.some(
        (activity) => activity.kind === "provider.turn.start.failed",
      );
      return failed === true && (thread?.pendingWork ?? null) === null ? thread : undefined;
    };
    await waitFor(async () => (await settledThread()) !== undefined);

    const thread = await settledThread();
    expect(harness.sendTurn).toHaveBeenCalledTimes(2);
    expect(thread?.session?.status).toBe("error");
    expect(thread?.session?.lastError).toContain("Provider validation rejected the handoff");
    const failures = thread?.activities.filter(
      (activity) => activity.kind === "provider.turn.start.failed",
    );
    expect(failures).toHaveLength(1);
    // Nothing retries it, so clients stop presenting the message as queued.
    expect(failures?.[0]?.payload).toMatchObject({ messageId, deliveryCancelled: true });

    // "Send again" delivers it where the thread is now, not to the provider
    // whose rejection ended it. The same request for a message that was
    // delivered is ignored rather than sending it twice.
    await Effect.runPromise(
      Effect.all([
        harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("cmd-provider-switch-failure-send-delivered"),
          threadId,
          messageId: asMessageId("user-provider-switch-failure-source"),
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
        harness.engine.dispatch({
          type: "thread.queued-message.send-now",
          commandId: CommandId.make("cmd-provider-switch-failure-send-again"),
          threadId,
          messageId,
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      ]),
    );
    await waitFor(() => harness.sendTurn.mock.calls.length === 3);
    await harness.drain();
    expect(harness.sendTurn).toHaveBeenCalledTimes(3);
    expect(harness.sendTurn.mock.calls[2]?.[0]).toMatchObject({
      threadId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex") },
    });
  });

  it("continues a stopped projected thread on another provider with a JSON handoff", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-meta-update-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stopped-provider-switch"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stopped-provider-switch"),
          role: "user",
          text: "continue with claude",
          attachments: [],
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });
    expect(harness.startSession.mock.calls[0]?.[1]).not.toHaveProperty("resumeCursor");
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string } };
      currentRequest?: string;
    };
    expect(handoff).toMatchObject({
      kind: "t3.provider-handoff-turn",
      context: { handoff: { reason: "manual_provider_switch" } },
      currentRequest: "continue with claude",
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.providerName).toBe("claudeAgent");
    expect(thread?.session?.providerInstanceId).toBe("claudeAgent");
  });

  async function seedCompletedCodexTurn(input: {
    readonly harness: Awaited<ReturnType<typeof createHarness>>;
    readonly suffix: string;
    readonly userText: string;
    readonly assistantText?: string;
    readonly sessionLastError?: string | null;
  }) {
    const threadId = ThreadId.make("thread-1");
    const t0 = "2026-01-01T00:00:00.000Z";
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    await input.harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`cmd-seed-start-${input.suffix}`),
      threadId,
      message: {
        messageId: asMessageId(`msg-seed-u-${input.suffix}`),
        role: "user",
        text: input.userText,
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: t0,
    });
    await waitFor(() => input.harness.sendTurn.mock.calls.length === 1);
    const turnId = asTurnId("turn-1");
    await input.harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`cmd-seed-delivered-${input.suffix}`),
      threadId,
      activity: {
        id: EventId.make(`evt-seed-delivered-${input.suffix}`),
        tone: "info",
        kind: "message.delivered",
        summary: "Message delivered",
        payload: { messageId: asMessageId(`msg-seed-u-${input.suffix}`) },
        turnId,
        createdAt: t0,
      },
      createdAt: t0,
    });
    if (input.assistantText !== undefined) {
      await input.harness.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`cmd-seed-delta-${input.suffix}`),
        threadId,
        messageId: asMessageId(`msg-seed-a-${input.suffix}`),
        delta: input.assistantText,
        turnId,
        createdAt: t1,
      });
      await input.harness.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make(`cmd-seed-complete-${input.suffix}`),
        threadId,
        messageId: asMessageId(`msg-seed-a-${input.suffix}`),
        turnId,
        createdAt: t1,
      });
    }
    await input.harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make(`cmd-seed-ready-${input.suffix}`),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: input.sessionLastError ?? null,
        updatedAt: t2,
      },
      createdAt: t2,
    });
    await input.harness.drain();
  }

  it("asks the outgoing provider to author a seamless handoff prompt on manual provider switch", async () => {
    const authoredPrompt = [
      "## Mission & Requirements Checklist",
      "- [DONE] Audited retry loop in src/auth.ts",
      "- [REMAINING] Add integration test and finish migration.",
      "",
      "## Immediate Next Action",
      "Implement the remaining test case in src/auth.test.ts and run vitest.",
    ].join("\n");
    const harness = await createHarness({
      generateProviderHandoffEffect: () => Effect.succeed({ handoffPrompt: authoredPrompt }),
    });
    await seedCompletedCodexTurn({
      harness,
      suffix: "authored",
      userText: "Audit src/auth.ts and add an integration test.",
      assistantText: "Finished auditing src/auth.ts; next up is adding the integration test.",
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-authored-switch"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: asMessageId("msg-authored-u2"),
        role: "user",
        text: "Continue with Claude and finish the test.",
        attachments: [],
      },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:03.000Z",
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.generateProviderHandoff).toHaveBeenCalledTimes(1);
    expect(harness.generateProviderHandoff.mock.calls[0]?.[0]).toMatchObject({
      fromProvider: "codex",
      fromModel: "gpt-5-codex",
      toProvider: "claudeAgent",
      toModel: "claude-opus-4-6",
      reason: "manual_provider_switch",
      threadHistoryToolAvailable: true,
      incomingRequest: "Continue with Claude and finish the test.",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
    });
    expect(harness.generateProviderHandoff.mock.calls[0]?.[0]?.recentTranscript).toContain(
      "Finished auditing src/auth.ts",
    );

    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: {
        instruction?: string;
        authoredHandoff?: {
          authoredBy: { instanceId: string; driver: string; model: string };
          prompt: string;
        };
      };
      currentRequest?: string;
    };
    expect(handoff.kind).toBe("t3.provider-handoff-turn");
    expect(handoff.context?.instruction).toContain("authoredHandoff.prompt");
    expect(handoff.context?.authoredHandoff).toEqual({
      authoredBy: {
        instanceId: "codex",
        driver: "codex",
        model: "gpt-5-codex",
      },
      prompt: authoredPrompt,
    });
    expect(handoff.currentRequest).toBe("Continue with Claude and finish the test.");
  });

  it("skips outgoing handoff generation and falls back to the deterministic digest when outgoing provider is out of usage", async () => {
    const harness = await createHarness({
      outgoingProviderOverrides: {
        accountUsage: {
          rateLimits: {
            limitId: "codex",
            primary: {
              usedPercent: 100,
              windowDurationMins: 10_080,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T00:00:00.000Z",
      },
      generateProviderHandoffEffect: () =>
        Effect.succeed({
          handoffPrompt:
            "## Should not be called because outgoing provider quota is already exhausted.",
        }),
    });
    await seedCompletedCodexTurn({
      harness,
      suffix: "quota",
      userText: "Fix the parser edge case.",
      assistantText: "Identified the edge case in parser.ts.",
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-quota-switch"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: asMessageId("msg-quota-u2"),
        role: "user",
        text: "Take over on Claude.",
        attachments: [],
      },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:03.000Z",
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.generateProviderHandoff).not.toHaveBeenCalled();
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string }; authoredHandoff?: unknown };
      currentRequest?: string;
    };
    expect(handoff.kind).toBe("t3.provider-handoff-turn");
    expect(handoff.context?.handoff?.reason).toBe("manual_provider_switch");
    expect(handoff.context?.authoredHandoff).toBeUndefined();
    expect(handoff.currentRequest).toBe("Take over on Claude.");
  });

  it("skips outgoing handoff generation when the latest outgoing reply was a usage-limit refusal", async () => {
    const harness = await createHarness({
      generateProviderHandoffEffect: () =>
        Effect.succeed({
          handoffPrompt: "## Should not run after outgoing provider refused for usage limit.",
        }),
    });
    await seedCompletedCodexTurn({
      harness,
      suffix: "refusal",
      userText: "Finish the mobile layout fix.",
      assistantText: "You've reached your usage limit. Please try again later.",
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-refusal-switch"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: asMessageId("msg-refusal-u2"),
        role: "user",
        text: "Continue on Claude.",
        attachments: [],
      },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:03.000Z",
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.generateProviderHandoff).not.toHaveBeenCalled();
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      context?: { authoredHandoff?: unknown; continuity?: { inProgressWork?: string | null } };
    };
    expect(handoff.context?.authoredHandoff).toBeUndefined();
    expect(handoff.context?.continuity?.inProgressWork).toBeNull();
  });

  it("falls back cleanly to the deterministic digest when outgoing handoff generation fails", async () => {
    const harness = await createHarness({
      generateProviderHandoffEffect: () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateProviderHandoff",
            detail: "Outgoing provider timed out while authoring handoff.",
          }),
        ),
    });
    await seedCompletedCodexTurn({
      harness,
      suffix: "fail",
      userText: "Migrate the config schema.",
      assistantText: "Started migrating config.ts.",
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-fail-switch"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: asMessageId("msg-fail-u2"),
        role: "user",
        text: "Finish on Claude.",
        attachments: [],
      },
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: "2026-01-01T00:00:03.000Z",
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 2);

    expect(harness.generateProviderHandoff).toHaveBeenCalledTimes(1);
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[1]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: {
        handoff?: { reason?: string };
        authoredHandoff?: unknown;
        history?: { messages?: ReadonlyArray<{ text?: string }> };
      };
      currentRequest?: string;
    };
    expect(handoff.kind).toBe("t3.provider-handoff-turn");
    expect(handoff.context?.handoff?.reason).toBe("manual_provider_switch");
    expect(handoff.context?.authoredHandoff).toBeUndefined();
    expect(handoff.context?.history?.messages?.some((m) => m.text?.includes("config schema"))).toBe(
      true,
    );
    expect(handoff.currentRequest).toBe("Finish on Claude.");
  });

  it("never borrows the incoming model when thread.meta.update precedes thread.turn.start on a stopped outgoing session", async () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const harness = await createHarness({
      threadModelSelection: {
        instanceId: claudeInstanceId,
        model: "claude-opus-4-6",
      },
      outgoingProviderOverrides: {
        accountUsage: {
          rate_limits: {
            seven_day_opus: {
              utilization: 100,
              resets_at: "2099-01-01T00:00:00.000Z",
            },
            seven_day_sonnet: {
              utilization: 15,
              resets_at: "2099-01-01T00:00:00.000Z",
            },
          },
        },
        accountUsageReportedAt: "2026-01-01T00:00:00.000Z",
      },
      generateProviderHandoffEffect: () =>
        Effect.succeed({
          handoffPrompt: "## Must not run using the incoming Codex model slug.",
        }),
    });
    const threadId = ThreadId.make("thread-1");
    const t0 = "2026-01-01T00:00:00.000Z";
    const t1 = "2026-01-01T00:00:01.000Z";

    // Simulate a stopped projected Claude session after server restart (no in-memory
    // `activeSessionBeforeStart` or `providerSessionModelSelections` entry) with prior history.
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-meta-race-delta"),
      threadId,
      messageId: asMessageId("msg-meta-race-a1"),
      delta: "Worked on the migration earlier.",
      turnId: asTurnId("turn-earlier"),
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-meta-race-complete"),
      threadId,
      messageId: asMessageId("msg-meta-race-a1"),
      turnId: asTurnId("turn-earlier"),
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-meta-race-stopped"),
      threadId,
      session: {
        threadId,
        status: "stopped",
        providerName: "claudeAgent",
        providerInstanceId: claudeInstanceId,
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: t0,
      },
      createdAt: t0,
    });
    // Client updates `thread.modelSelection` to incoming Codex before dispatching `thread.turn.start`.
    await harness.dispatch({
      type: "thread.meta.update",
      commandId: CommandId.make("cmd-meta-race-update"),
      threadId,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-meta-race-start"),
      threadId,
      message: {
        messageId: asMessageId("msg-meta-race-u2"),
        role: "user",
        text: "Continue on Codex.",
        attachments: [],
      },
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: t1,
    });

    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.generateProviderHandoff).not.toHaveBeenCalled();
    const handoff = JSON.parse(
      (harness.sendTurn.mock.calls[0]?.[0] as { input?: string } | undefined)?.input ?? "{}",
    ) as {
      kind?: string;
      context?: { handoff?: { reason?: string }; authoredHandoff?: unknown };
      currentRequest?: string;
    };
    expect(handoff.kind).toBe("t3.provider-handoff-turn");
    expect(handoff.context?.handoff?.reason).toBe("manual_provider_switch");
    expect(handoff.context?.authoredHandoff).toBeUndefined();
    expect(handoff.currentRequest).toBe("Continue on Codex.");
  });

  it("reacts to thread.turn.interrupt-requested by calling provider interrupt", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.runtimeSessions.push({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: asTurnId("provider-turn-1"),
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1);
    expect(harness.interruptTurn.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
    });
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
    });
    expect(harness.runtimeSessions).toHaveLength(0);
    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).toMatchObject({
      status: "stopped",
      activeTurnId: null,
    });
  });

  /**
   * A run's turn, with the owner's message queued behind it, that is interrupted
   * the way an ended run is: only its own turn goes, the queue stays. The
   * provider settles that turn at once but takes its time to close the session.
   * `failedSends` counts sends of the owner's message, the first of which is the
   * try at joining the running turn.
   */
  const interruptRunKeepingQueue = async (options: { readonly failedSends: number }) => {
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-run");
    const runMessageId = asMessageId("vm-task:run-kept-queue");
    const ownerMessageId = asMessageId("message-owner-kept");
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
    const releaseRun = Deferred.makeUnsafe<void>();
    const releaseStop = Deferred.makeUnsafe<void>();
    let runSent = false;
    let ownerSends = 0;
    const setSession = (sessions: Array<ProviderSession>, status: "ready" | "running") => {
      const { activeTurnId: _, ...session } = sessions[0]!;
      sessions[0] = {
        ...session,
        status,
        ...(status === "running" ? { activeTurnId: turnId } : {}),
      };
    };
    const harness = await createHarness({
      sendTurnEffect: (_input, sessions) =>
        Effect.gen(function* () {
          if (!runSent) {
            runSent = true;
            yield* Deferred.await(releaseRun);
            setSession(sessions, "running");
            return { threadId, turnId };
          }
          ownerSends += 1;
          // It cannot join the run's turn, so it stays queued behind it.
          if (ownerSends <= options.failedSends) {
            return yield* new ProviderAdapterRequestError({
              provider: "codex",
              method: "turn/start",
              detail: "the provider is overloaded",
              failureKind: "retryable-upstream",
            });
          }
          return { threadId, turnId: asTurnId("turn-owner") };
        }),
      interruptTurnEffect: () => Effect.sync(() => setSession(harness.runtimeSessions, "ready")),
      stopSessionEffect: () => Deferred.await(releaseStop),
    });
    const send = (messageId: MessageId, second: number) =>
      harness.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-${messageId}`),
        threadId,
        message: { messageId, role: "user", text: String(messageId), attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(second),
      });
    const delivery = (messageId: MessageId) =>
      harness.obligationByKey({
        threadId,
        sourceTurnId: activeTurnWorkSourceId(messageId),
        kind: "active-turn-recovery",
      });

    await send(runMessageId, 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    await send(ownerMessageId, 2);
    // Settled as queued before the turn runs, or it would join that turn.
    await harness.drain();
    Deferred.doneUnsafe(releaseRun, Effect.void);
    await waitFor(() => harness.runtimeSessions[0]?.status === "running");
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-run-running"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: turnId,
        lastError: null,
        updatedAt: at(3),
      },
      createdAt: at(3),
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 2);
    await harness.drain();
    expect((await delivery(ownerMessageId))?.state).toBe("pending");
    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make("cmd-run-interrupt"),
      threadId,
      turnId,
      keepQueuedMessages: true,
      createdAt: at(4),
    });
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    return {
      harness,
      delivery: () => delivery(ownerMessageId),
      finishStop: () => Deferred.doneUnsafe(releaseStop, Effect.void),
    };
  };

  it("holds a kept message until the interrupted turn's session has closed", async () => {
    const { harness, delivery, finishStop } = await interruptRunKeepingQueue({ failedSends: 1 });
    await waitFor(async () => {
      await harness.wakeScheduler();
      return (await delivery())?.state === "sleeping";
    });
    expect((await delivery())?.blockedReason).toBe(CLOSING_INTERRUPTED_TURN_REASON);
    expect(harness.sendTurn).toHaveBeenCalledTimes(2);

    finishStop();
    await waitFor(async () => {
      await harness.wakeScheduler();
      return harness.sendTurn.mock.calls.length === 3;
    });
    expect(harness.sendTurn.mock.calls[2]?.[0]).toMatchObject({
      input: expect.stringContaining("message-owner-kept"),
    });
    await waitFor(async () => (await delivery())?.state === "completed");
  });

  it("retries a kept message whose first send after the interrupt fails", async () => {
    const { harness, delivery, finishStop } = await interruptRunKeepingQueue({ failedSends: 2 });
    finishStop();
    await waitFor(async () => {
      await harness.wakeScheduler();
      // Taken for part of the interrupt, it would be cancelled here for good.
      expect((await delivery())?.state).not.toBe("cancelled");
      return harness.sendTurn.mock.calls.length === 4;
    });
    await waitFor(async () => (await delivery())?.state === "completed");
  });

  it("promotes the queued Grok batch and records the durable cutoff", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const messageIds = [
      MessageId.make("queued-grok-message-1"),
      MessageId.make("queued-grok-message-2"),
    ];

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-grok-queue"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );

    await waitFor(() => harness.promoteQueuedTurn.mock.calls.length === 1);
    expect(harness.promoteQueuedTurn).toHaveBeenCalledWith({ threadId, messageIds });
    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promoted",
        summary: "Queued messages sent now",
        createdAt: "2026-01-01T00:00:05.000Z",
        payload: {
          messageIds: ["queued-grok-message-1", "queued-grok-message-2"],
          requestId: "cmd-promote-grok-queue",
        },
      }),
    );
  });

  it("deduplicates the exact promoted batch after remount or an ambiguous RPC retry", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const messageIds = [
      MessageId.make("queued-grok-message-1"),
      MessageId.make("queued-grok-message-2"),
    ];

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set-idempotent-promotion"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-idempotent-promotion"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-original"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.drain();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stop-before-duplicate-promotion"),
        threadId,
        session: {
          threadId,
          status: "stopped",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:06.000Z",
        },
        createdAt: "2026-01-01T00:00:06.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-retry-after-remount"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:07.000Z",
      }),
    );
    await harness.drain();

    expect(harness.promoteQueuedTurn).toHaveBeenCalledTimes(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities
        .filter((activity) => activity.kind === "provider.queue.promoted")
        .map((activity) => activity.payload),
    ).toEqual([
      { messageIds, requestId: "cmd-promote-original" },
      { messageIds, requestId: "cmd-promote-retry-after-remount" },
    ]);
  });

  it("serializes concurrent retries of the same exact promotion batch", async () => {
    const promotionStarted = await Effect.runPromise(Deferred.make<void>());
    const releasePromotion = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      promoteQueuedTurnEffect: (input) =>
        Deferred.succeed(promotionStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releasePromotion)),
          Effect.as(input.messageIds ?? []),
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const messageIds = [
      MessageId.make("queued-grok-message-1"),
      MessageId.make("queued-grok-message-2"),
    ];

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set-concurrent-promotion-retry"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-concurrent-promotion-retry"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-concurrent-original"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(promotionStarted));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-concurrent-retry"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:06.000Z",
      }),
    );
    await Effect.runPromise(Deferred.succeed(releasePromotion, undefined));
    await harness.drain();

    expect(harness.promoteQueuedTurn).toHaveBeenCalledTimes(1);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities
        .filter((activity) => activity.kind === "provider.queue.promoted")
        .map((activity) => activity.payload),
    ).toEqual([
      { messageIds, requestId: "cmd-promote-concurrent-original" },
      { messageIds, requestId: "cmd-promote-concurrent-retry" },
    ]);
  });

  it("filters durably covered messages before replaying a partial promotion batch", async () => {
    const harness = await createHarness({
      promoteQueuedTurnEffect: (input) => Effect.succeed(input.messageIds ?? []),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const coveredMessageId = MessageId.make("queued-grok-message-covered");
    const remainingMessageId = MessageId.make("queued-grok-message-remaining");
    const messageIds = [coveredMessageId, remainingMessageId];

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set-partial-promotion-replay"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-partial-promotion-replay"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-covered-message-delivered-before-promotion-replay"),
        threadId,
        activity: {
          id: EventId.make("activity-covered-message-delivered-before-promotion-replay"),
          tone: "info",
          kind: "message.delivered",
          summary: "Message delivered to the provider",
          payload: { messageId: coveredMessageId },
          turnId: asTurnId("grok-turn-partial-promotion-replay"),
          createdAt: "2026-01-01T00:00:04.000Z",
        },
        createdAt: "2026-01-01T00:00:04.000Z",
      }),
    );
    await harness.drain();

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-partially-covered-replay"),
        threadId,
        messageIds,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.drain();

    expect(harness.promoteQueuedTurn).toHaveBeenCalledTimes(1);
    expect(harness.promoteQueuedTurn).toHaveBeenCalledWith({
      threadId,
      messageIds: [remainingMessageId],
    });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promoted",
        payload: {
          messageIds,
          requestId: "cmd-promote-partially-covered-replay",
        },
      }),
    );
  });

  it("records a correlated terminal failure when queued promotion has no provider session", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-missing-session"),
        threadId,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.drain();

    expect(harness.promoteQueuedTurn).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promote.failed",
        payload: expect.objectContaining({
          requestId: "cmd-promote-missing-session",
          detail: expect.stringContaining("no longer has a provider session"),
        }),
      }),
    );
  });

  it("records a correlated terminal failure when the provider session already stopped", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set-stopped-promotion"),
        threadId,
        session: {
          threadId,
          status: "stopped",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-stopped-session"),
        threadId,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.drain();

    expect(harness.promoteQueuedTurn).not.toHaveBeenCalled();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promote.failed",
        payload: expect.objectContaining({
          requestId: "cmd-promote-stopped-session",
          detail: expect.stringContaining("session is stopped, not running"),
        }),
      }),
    );
  });

  it("records a correlated terminal failure when the provider rejects queued promotion", async () => {
    const harness = await createHarness({
      promoteQueuedTurnEffect: () =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "Grok",
            method: "x.ai/queue/interject",
            detail: "the native queue retained the requested prompt",
            failureKind: "retryable-upstream",
          }),
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-grok-session-set-for-rejection"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-rejected-promotion"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-provider-rejection"),
        threadId,
        createdAt: "2026-01-01T00:00:05.000Z",
      }),
    );
    await harness.drain();

    expect(harness.promoteQueuedTurn).toHaveBeenCalledWith({ threadId });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promote.failed",
        payload: expect.objectContaining({
          requestId: "cmd-promote-provider-rejection",
          detail: expect.stringContaining("native queue retained"),
        }),
      }),
    );
    expect(thread?.activities.some((activity) => activity.kind === "provider.queue.promoted")).toBe(
      false,
    );
  });

  it.each([
    {
      reason: "provider rejection",
      error: new ProviderAdapterRequestError({
        provider: "Codex",
        method: "session.stop",
        detail: "the provider process is not responding",
      }),
    },
    { reason: "shutdown timeout", error: new Cause.TimeoutError() },
  ])("releases the thread on interrupt when shutdown fails ($reason)", async ({ error }) => {
    // Observed 2026-08-06: a usage-limited Codex session pinned a thread in
    // `running` for three hours. Stop is authoritative over T3's own state and
    // only best-effort over the provider's, so a provider that will not die
    // must still not leave the thread claiming to work — otherwise the spinner
    // never clears and there is no way back short of restarting the app.
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.stopSession.mockImplementation((() => Effect.fail(error)) as unknown as (
      input: unknown,
    ) => Effect.Effect<void>);
    harness.runtimeSessions.push({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: asTurnId("provider-turn-1"),
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-wedged"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).toMatchObject({
      status: "stopped",
      activeTurnId: null,
    });
    // The failure is still surfaced — it is reported, not swallowed.
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
    ).toBe(true);
  });

  it("keeps a Vibe pause interrupt held when provider teardown fails despite local terminalization, and clears once teardown succeeds", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const projectId = asProjectId("project-1");
    const threadId = ThreadId.make("thread-1");
    const firstCommandId = CommandId.make(`${VIBE_PAUSE_COMMAND_PREFIX}attempt-1`);
    const retryCommandId = CommandId.make(`${VIBE_PAUSE_COMMAND_PREFIX}attempt-2`);

    await Effect.runPromise(
      harness.vibeStore.insertBoardIfMissing({
        projectId,
        status: "running",
        maxConcurrentAgents: 1,
        targetGrade: "A",
        maxReviewRounds: 4,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "manual",
        targetBranch: null,
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 0,
        deployMode: "manual",
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        tagStyles: {},
        createdAt: now,
        updatedAt: now,
      }),
    );
    await Effect.runPromise(
      harness.vibeStore.savePendingInterrupt({
        projectId,
        threadId,
        commandId: firstCommandId,
        requestedAt: now,
      }),
    );

    let failStop = true;
    harness.stopSession.mockImplementation(((input: { readonly threadId: ThreadId }) => {
      if (failStop) {
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: "codex",
            method: "session.stop",
            detail: "child process refused SIGTERM",
          }),
        );
      }
      const index = harness.runtimeSessions.findIndex((entry) => entry.threadId === input.threadId);
      if (index >= 0) harness.runtimeSessions.splice(index, 1);
      return Effect.void;
    }) as unknown as (input: unknown) => Effect.Effect<void>);

    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: asTurnId("provider-turn-1"),
      createdAt: now,
      updatedAt: now,
    });

    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-vibe-session-set"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: asTurnId("turn-1"),
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: firstCommandId,
      threadId,
      createdAt: now,
    });

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await harness.drain();

    // Local thread projection is terminalized to stopped, yet the Vibe hold stays active and escalates.
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({ status: "stopped", activeTurnId: null });
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
    ).toBe(true);
    expect(await Effect.runPromise(harness.vibeStore.hasPendingInterrupts(projectId))).toBe(true);
    expect(await Effect.runPromise(harness.vibeStore.hasFailedInterrupts(projectId))).toBe(true);

    // A retry that actually tears down the provider session clears both the hold and failure flag.
    failStop = false;
    const [pending] = await Effect.runPromise(harness.vibeStore.listPendingInterrupts(projectId));
    expect(pending).toBeDefined();
    const claimed = await Effect.runPromise(
      harness.vibeStore.claimInterruptAttempt({
        previous: pending!,
        commandId: retryCommandId,
        now: "2026-01-01T00:01:00.000Z",
        nextAttemptAt: "2026-01-01T00:02:00.000Z",
      }),
    );
    expect(claimed).toBe(true);
    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: retryCommandId,
      threadId,
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await waitFor(() => harness.stopSession.mock.calls.length === 2);
    await harness.drain();

    expect(await Effect.runPromise(harness.vibeStore.hasPendingInterrupts(projectId))).toBe(false);
    expect(await Effect.runPromise(harness.vibeStore.hasFailedInterrupts(projectId))).toBe(false);
  });

  it("recovers a Vibe pause hold after a failed stop when the user confirms stopped or after a server restart with a vanished session", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const projectId = asProjectId("project-1");
    const threadId = ThreadId.make("thread-1");
    const attempt1 = CommandId.make(`${VIBE_PAUSE_COMMAND_PREFIX}vanish-1`);
    const attempt2 = CommandId.make(`${VIBE_PAUSE_COMMAND_PREFIX}vanish-2`);
    const postRestart = CommandId.make(`${VIBE_PAUSE_COMMAND_PREFIX}restart-1`);

    await Effect.runPromise(
      harness.vibeStore.insertBoardIfMissing({
        projectId,
        status: "running",
        maxConcurrentAgents: 1,
        targetGrade: "A",
        maxReviewRounds: 4,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "manual",
        targetBranch: null,
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 0,
        deployMode: "manual",
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        tagStyles: {},
        createdAt: now,
        updatedAt: now,
      }),
    );
    await Effect.runPromise(
      harness.vibeStore.savePendingInterrupt({
        projectId,
        threadId,
        commandId: attempt1,
        requestedAt: now,
      }),
    );

    harness.stopSession.mockImplementation((() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "codex",
          method: "session.stop",
          detail: "teardown timed out",
        }),
      )) as unknown as (input: unknown) => Effect.Effect<void>);
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: asTurnId("provider-turn-1"),
      createdAt: now,
      updatedAt: now,
    });

    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-vibe-vanish-session"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: asTurnId("turn-1"),
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: attempt1,
      threadId,
      createdAt: now,
    });
    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await harness.drain();

    // Session vanishes within the same runtime epoch: hold stays escalated with the thread identified,
    // and explicit user confirmation releases the hold.
    harness.runtimeSessions.length = 0;
    const [pending1] = await Effect.runPromise(harness.vibeStore.listPendingInterrupts(projectId));
    expect(pending1).toBeDefined();
    expect(
      await Effect.runPromise(
        harness.vibeStore.claimInterruptAttempt({
          previous: pending1!,
          commandId: attempt2,
          now: "2026-01-01T00:01:00.000Z",
          nextAttemptAt: "2026-01-01T00:02:00.000Z",
        }),
      ),
    ).toBe(true);
    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: attempt2,
      threadId,
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await harness.drain();

    expect(await Effect.runPromise(harness.vibeStore.hasPendingInterrupts(projectId))).toBe(true);
    expect(
      await Effect.runPromise(harness.vibeStore.listUnconfirmedInterruptThreads(projectId)),
    ).toEqual([threadId]);

    expect(await Effect.runPromise(harness.vibeStore.clearPendingInterrupts(projectId))).toBe(1);
    expect(await Effect.runPromise(harness.vibeStore.hasPendingInterrupts(projectId))).toBe(false);
    expect(
      await Effect.runPromise(harness.vibeStore.listUnconfirmedInterruptThreads(projectId)),
    ).toEqual([]);

    // After a server restart (persisted failed_epoch from a previous runtime epoch), a retry with no live session clears automatically.
    await Effect.runPromise(
      harness.vibeStore.savePendingInterrupt({
        projectId,
        threadId,
        commandId: postRestart,
        requestedAt: now,
      }),
    );
    await Effect.runPromise(
      harness.vibeSql`UPDATE vibe_pending_interrupts SET failed = 1, failed_epoch = 'previous-server-epoch' WHERE command_id = ${postRestart}`,
    );
    await harness.dispatch({
      type: "thread.turn.interrupt",
      commandId: postRestart,
      threadId,
      createdAt: "2026-01-01T00:03:00.000Z",
    });
    await harness.drain();

    expect(await Effect.runPromise(harness.vibeStore.hasPendingInterrupts(projectId))).toBe(false);
    expect(await Effect.runPromise(harness.vibeStore.hasFailedInterrupts(projectId))).toBe(false);
  });

  it.each([
    "stopped",
    "failed",
    "replacement remains",
    "task revived",
    "task failed",
    "foreign provider",
    "foreign task",
    "no owner",
  ] as const)(
    "settles owned background tasks only after confirmed provider teardown (%s)",
    async (outcome) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const now = DateTime.formatIso(DateTime.nowUnsafe());
      const providerInstanceId = ProviderInstanceId.make("codex");
      const taskId = outcome === "foreign task" ? "external:delegate" : "codex-subagent:owned";
      if (outcome !== "no owner") {
        harness.runtimeSessions.push({
          threadId,
          provider: ProviderDriverKind.make(outcome === "foreign provider" ? "opencode" : "codex"),
          providerInstanceId,
          status: "running",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("owner-turn"),
          createdAt: now,
          updatedAt: now,
        });
      }
      await harness.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("task-owner-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId,
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("owner-turn"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      await harness.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("owner-child-start"),
        threadId,
        activity: {
          id: EventId.make("owner-child-start"),
          kind: "task.started",
          summary: "Codex subagent",
          tone: "info",
          payload: { taskId, taskType: "subagent" },
          turnId: asTurnId("owner-turn"),
          createdAt: now,
        },
        createdAt: now,
      });
      expect(
        agentContinuationShouldAwaitBackgroundTask({
          activities: (await harness.readModel()).threads.find((row) => row.id === threadId)!
            .activities,
          nowEpochMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        }),
      ).toMatchObject({ taskId });
      if (outcome === "task revived" || outcome === "task failed") {
        harness.stopSession.mockImplementation(() =>
          harness.engine
            .dispatch({
              type: "thread.activity.append",
              commandId: CommandId.make("owner-child-revived"),
              threadId,
              activity: {
                id: EventId.make("owner-child-revived"),
                kind: outcome === "task revived" ? "task.started" : "task.completed",
                summary: outcome === "task revived" ? "Codex subagent resumed" : "Subagent failed",
                tone: "info",
                payload: {
                  taskId,
                  taskType: "subagent",
                  ...(outcome === "task failed" ? { status: "failed" } : {}),
                },
                turnId: asTurnId("replacement-turn"),
                createdAt: DateTime.formatIso(
                  DateTime.add(DateTime.makeUnsafe(now), { milliseconds: 1 }),
                ),
              },
              createdAt: now,
            })
            .pipe(
              Effect.andThen(
                Effect.sync(() => {
                  harness.runtimeSessions.length = 0;
                }),
              ),
              Effect.orDie,
            ),
        );
      } else if (outcome === "failed") {
        harness.stopSession.mockImplementation(() => Effect.die("shutdown failed"));
      } else if (outcome === "replacement remains") {
        // A stop guarded by an old generation may be a successful no-op.
        harness.stopSession.mockImplementation(() => Effect.void);
      }
      await harness.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("owner-stop"),
        threadId,
        createdAt: now,
      });
      await harness.drain();
      const thread = (await harness.readModel()).threads.find((row) => row.id === threadId)!;
      const terminal = thread.activities.filter(
        (activity) =>
          activity.kind === "task.completed" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          "taskId" in activity.payload &&
          activity.payload.taskId === taskId,
      );
      expect(terminal).toHaveLength(outcome === "stopped" || outcome === "task failed" ? 1 : 0);
      if (outcome === "task failed") {
        expect(terminal[0]?.payload).toMatchObject({ status: "failed" });
      }
      if (outcome === "stopped") {
        expect(terminal[0]?.payload).toMatchObject({ status: "stopped" });
        expect(
          agentContinuationShouldAwaitBackgroundTask({
            activities: thread.activities,
            nowEpochMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
          }),
        ).toBeNull();
      }
      if (outcome === "failed") {
        expect(
          thread.activities.some((activity) => activity.kind === "provider.turn.interrupt.failed"),
        ).toBe(true);
      }
    },
  );

  it("stops a live CLI even when the chat incorrectly projects an already-stopped session", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      status: "running",
      activeTurnId: asTurnId("orphaned-cli-turn"),
      runtimeMode: "full-access",
      createdAt: now,
      updatedAt: now,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("stale-stopped-chat"),
        threadId,
        session: {
          threadId,
          status: "stopped",
          providerName: "mcpBridge",
          providerInstanceId: ProviderInstanceId.make("mcpBridge"),
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("stop-orphaned-cli"),
        threadId,
        createdAt: "2026-01-01T00:01:00.000Z",
      }),
    );
    await harness.drain();
    expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId });
    expect(harness.stopSession).toHaveBeenCalledWith({ threadId });
    expect(harness.runtimeSessions).toHaveLength(0);
    expect(
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)?.session,
    ).toMatchObject({
      status: "stopped",
      activeTurnId: null,
      updatedAt: "2026-01-01T00:01:00.000Z",
    });
  });

  it("clears a session still claiming an active turn after the provider already stopped", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "stopped",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-stale"),
        threadId: ThreadId.make("thread-1"),
        createdAt: now,
      }),
    );

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).toMatchObject({ status: "stopped", activeTurnId: null });
    // Nothing was live upstream, so Stop must not manufacture a provider call.
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(harness.interruptTurn.mock.calls.length).toBe(0);
  });

  it("reacts to thread.task.stop by killing that task and leaving the session alone", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.runtimeSessions.push({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: asTurnId("provider-turn-1"),
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-1"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-task-stop"),
        threadId: ThreadId.make("thread-1"),
        taskId: RuntimeTaskId.make("task-7"),
        createdAt: now,
      }),
    );

    await waitFor(() => harness.stopTask.mock.calls.length === 1);
    expect(harness.stopTask.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      taskId: "task-7",
    });
    // A per-task kill must never take the turn or the session with it.
    expect(harness.interruptTurn.mock.calls.length).toBe(0);
    expect(harness.stopSession.mock.calls.length).toBe(0);

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session).toMatchObject({ status: "running" });
    // Without a synthesised terminal activity the row keeps claiming to run.
    expect(
      thread?.activities.some(
        (entry) =>
          entry.kind === "task.completed" &&
          (entry.payload as { taskId?: string; status?: string } | null)?.taskId === "task-7" &&
          (entry.payload as { status?: string } | null)?.status === "stopped",
      ),
    ).toBe(true);
  });

  it("stops open Claude Monitor tasks on non-housekeeping AGENT_STOP without touching bash or agents", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-agent-stop-monitors");
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      status: "ready",
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-monitor-stop-session"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "claudeAgent",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "full-access",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    for (const [index, taskId, taskType] of [
      [1, "watch-1", "local_monitor"],
      [2, "bash-1", "local_bash"],
      [3, "agent-1", "local_agent"],
    ] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`cmd-monitor-start-${index}`),
          threadId,
          activity: {
            id: EventId.make(`evt-monitor-start-${index}`),
            tone: "info",
            kind: "task.started",
            summary: `${taskType} task started`,
            payload: { taskId, taskType, detail: `Task ${taskId}` },
            turnId: null,
            createdAt: `2026-01-01T00:00:0${index}.000Z`,
          },
          createdAt: `2026-01-01T00:00:0${index}.000Z`,
        }),
      );
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-monitor-stop-delta"),
        threadId,
        messageId: MessageId.make("assistant-monitor-stop"),
        delta: "All work is complete.\n\nAGENT_STOP",
        turnId,
        createdAt: "2026-01-01T00:00:10.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-monitor-stop-complete"),
        threadId,
        messageId: MessageId.make("assistant-monitor-stop"),
        turnId,
        createdAt: "2026-01-01T00:00:11.000Z",
      }),
    );

    await waitFor(() => harness.stopTask.mock.calls.length === 1);
    expect(harness.stopTask.mock.calls).toEqual([[{ threadId: "thread-1", taskId: "watch-1" }]]);
    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities.some(
        (entry) =>
          entry.kind === "task.completed" &&
          (entry.payload as { taskId?: string; status?: string; summary?: string } | null)
            ?.taskId === "watch-1" &&
          (entry.payload as { status?: string } | null)?.status === "stopped" &&
          (entry.payload as { summary?: string } | null)?.summary ===
            "Stopped when the agent finished",
      ),
    ).toBe(true);
    expect(
      thread?.activities.some(
        (entry) =>
          entry.kind === "task.completed" &&
          ((entry.payload as { taskId?: string } | null)?.taskId === "bash-1" ||
            (entry.payload as { taskId?: string } | null)?.taskId === "agent-1"),
      ),
    ).toBe(false);
  });

  it.each([
    ["browser-tab-cleanup", "browser-tab-cleanup-message:thread-1:turn-prev"],
    ["texting nudge", "texting-enabled:agent-1:flip-1"],
  ])(
    "keeps Monitors open on %s AGENT_STOP and for non-Claude providers",
    async (_name, housekeepingId) => {
      const harness = await createHarness();
      const threadId = ThreadId.make("thread-1");
      const cleanupTurnId = asTurnId("turn-browser-cleanup");
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        status: "ready",
        runtimeMode: "full-access",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });

      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-cleanup-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeMode: "full-access",
            activeTurnId: cleanupTurnId,
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("cmd-cleanup-monitor-start"),
          threadId,
          activity: {
            id: EventId.make("evt-cleanup-monitor-start"),
            tone: "info",
            kind: "task.started",
            summary: "local_monitor task started",
            payload: { taskId: "watch-keep", taskType: "local_monitor", detail: "Deploy watch" },
            turnId: null,
            createdAt: "2026-01-01T00:00:01.000Z",
          },
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-cleanup-user-msg"),
          threadId,
          message: {
            messageId: MessageId.make(housekeepingId),
            role: "user",
            text: "Browser tab check: review open tabs.",
            attachments: [],
          },
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("cmd-cleanup-assistant-delta"),
          threadId,
          messageId: MessageId.make("assistant-cleanup-stop"),
          delta: "No tabs closed.\n\nAGENT_STOP",
          turnId: cleanupTurnId,
          createdAt: "2026-01-01T00:00:03.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("cmd-cleanup-assistant-complete"),
          threadId,
          messageId: MessageId.make("assistant-cleanup-stop"),
          turnId: cleanupTurnId,
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      );

      // Switch session to Antigravity and sign off a non-cleanup turn: schedules must not be stopped.
      const agyTurnId = asTurnId("turn-agy-stop");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-agy-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "antigravity",
            providerInstanceId: ProviderInstanceId.make("antigravity"),
            runtimeMode: "full-access",
            activeTurnId: agyTurnId,
            lastError: null,
            updatedAt: "2026-01-01T00:00:05.000Z",
          },
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make("cmd-agy-assistant-delta"),
          threadId,
          messageId: MessageId.make("assistant-agy-stop"),
          delta: "Standing schedule configured.\n\nAGENT_STOP",
          turnId: agyTurnId,
          createdAt: "2026-01-01T00:00:06.000Z",
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: CommandId.make("cmd-agy-assistant-complete"),
          threadId,
          messageId: MessageId.make("assistant-agy-stop"),
          turnId: agyTurnId,
          createdAt: "2026-01-01T00:00:07.000Z",
        }),
      );

      await harness.drain();
      expect(harness.stopTask.mock.calls.length).toBe(0);
    },
  );

  it("does not queue a turn interrupt behind a blocked task kill", async () => {
    const taskStopStarted = await Effect.runPromise(Deferred.make<void>());
    const releaseTaskStop = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      stopTaskEffect: () =>
        Deferred.succeed(taskStopStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseTaskStop)),
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-control-plane");
    harness.runtimeSessions.push({
      threadId,
      provider: ProviderDriverKind.make("grok"),
      providerInstanceId: ProviderInstanceId.make("grok"),
      status: "running",
      runtimeMode: "approval-required",
      activeTurnId: turnId,
      createdAt: now,
      updatedAt: now,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-control-plane-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          providerInstanceId: ProviderInstanceId.make("grok"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-control-plane-task-stop"),
        threadId,
        taskId: RuntimeTaskId.make("task-blocked"),
        createdAt: now,
      }),
    );
    await Effect.runPromise(Deferred.await(taskStopStarted).pipe(Effect.timeout("2 seconds")));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-control-plane-turn-interrupt"),
        threadId,
        turnId,
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1, 2_000);
    expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId });
    expect(harness.stopTask.mock.calls.length).toBe(1);

    await Effect.runPromise(Deferred.succeed(releaseTaskStop, undefined));
    await harness.drain();
  });

  it("does not queue Grok send-now behind blocked ordinary provider work", async () => {
    const taskStopStarted = await Effect.runPromise(Deferred.make<void>());
    const releaseTaskStop = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      stopTaskEffect: () =>
        Deferred.succeed(taskStopStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseTaskStop)),
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-promote-control-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-control"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-promote-control-blocker"),
        threadId,
        taskId: RuntimeTaskId.make("task-blocking-normal-lane"),
        createdAt: now,
      }),
    );
    await Effect.runPromise(Deferred.await(taskStopStarted).pipe(Effect.timeout("2 seconds")));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: CommandId.make("cmd-promote-control-send-now"),
        threadId,
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

    await waitFor(() => harness.promoteQueuedTurn.mock.calls.length === 1, 2_000);
    expect(harness.promoteQueuedTurn).toHaveBeenCalledWith({ threadId });

    await Effect.runPromise(Deferred.succeed(releaseTaskStop, undefined));
    await harness.drain();
  });

  it("lets session Stop preempt an unknown-target queued promotion wait", async () => {
    const promotionStarted = await Effect.runPromise(Deferred.make<void>());
    const releasePromotion = await Effect.runPromise(Deferred.make<void>());
    const stopExecuted = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      promoteQueuedTurnEffect: () =>
        Deferred.succeed(promotionStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releasePromotion)),
          Effect.andThen(
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "Grok",
                method: "x.ai/queue/interject",
                detail: "the session stopped while the target was awaiting native admission",
                failureKind: "retryable-upstream",
              }),
            ),
          ),
        ),
      stopSessionEffect: () =>
        Deferred.succeed(stopExecuted, undefined).pipe(
          Effect.andThen(Deferred.succeed(releasePromotion, undefined)),
          Effect.asVoid,
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const requestId = CommandId.make("cmd-promote-preempted-by-session-stop");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-promotion-session-stop"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("grok-turn-before-promotion-session-stop"),
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: requestId,
        threadId,
        messageIds: [MessageId.make("unknown-native-target")],
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(promotionStarted));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-session-stop-preempts-promotion"),
        threadId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(stopExecuted));
    await harness.drain();

    expect(harness.stopSession).toHaveBeenCalledWith({ threadId });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promote.failed",
        payload: expect.objectContaining({
          requestId,
          detail: expect.stringContaining("session stopped while the target"),
        }),
      }),
    );
  });

  it("lets turn interrupt preempt an unknown-target queued promotion wait", async () => {
    const promotionStarted = await Effect.runPromise(Deferred.make<void>());
    const releasePromotion = await Effect.runPromise(Deferred.make<void>());
    const interruptExecuted = await Effect.runPromise(Deferred.make<void>());
    const harness = await createHarness({
      promoteQueuedTurnEffect: () =>
        Deferred.succeed(promotionStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releasePromotion)),
          Effect.andThen(
            Effect.fail(
              new ProviderAdapterRequestError({
                provider: "Grok",
                method: "x.ai/queue/interject",
                detail: "the turn ended while the target was awaiting native admission",
                failureKind: "retryable-upstream",
              }),
            ),
          ),
        ),
      interruptTurnEffect: () =>
        Deferred.succeed(interruptExecuted, undefined).pipe(
          Effect.andThen(Deferred.succeed(releasePromotion, undefined)),
          Effect.asVoid,
        ),
    });
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("grok-turn-before-promotion-interrupt");
    const requestId = CommandId.make("cmd-promote-preempted-by-turn-interrupt");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-running-before-promotion-interrupt"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "grok",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.queued-turn.promote",
        commandId: requestId,
        threadId,
        messageIds: [MessageId.make("unknown-native-target")],
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(promotionStarted));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-turn-interrupt-preempts-promotion"),
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await Effect.runPromise(Deferred.await(interruptExecuted));
    await harness.drain();

    expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId });
    expect(harness.stopSession).toHaveBeenCalledWith({ threadId });
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    expect(thread?.session?.status).toBe("stopped");
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        kind: "provider.queue.promote.failed",
        payload: expect.objectContaining({
          requestId,
          detail: expect.stringContaining("turn ended while the target"),
        }),
      }),
    );
  });

  it("does not queue one thread's interrupt behind another thread's blocked session stop", async () => {
    const sessionStopStarted = await Effect.runPromise(Deferred.make<void>());
    const releaseSessionStop = await Effect.runPromise(Deferred.make<void>());
    const stoppedThreadId = ThreadId.make("thread-1");
    const interruptedThreadId = ThreadId.make("thread-2");
    const harness = await createHarness({
      stopSessionEffect: ({ threadId }) =>
        threadId === stoppedThreadId
          ? Deferred.succeed(sessionStopStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSessionStop)),
            )
          : Effect.void,
    });
    const now = "2026-01-01T00:00:00.000Z";
    const interruptedTurnId = asTurnId("turn-other-control-lane");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-create-other-control-thread"),
        threadId: interruptedThreadId,
        projectId: asProjectId("project-1"),
        title: "Other control thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-code-fast-1",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    for (const [threadId, activeTurnId] of [
      [stoppedThreadId, null],
      [interruptedThreadId, interruptedTurnId],
    ] as const) {
      harness.runtimeSessions.push({
        threadId,
        provider: ProviderDriverKind.make("grok"),
        providerInstanceId: ProviderInstanceId.make("grok"),
        status: activeTurnId === null ? "ready" : "running",
        runtimeMode: "approval-required",
        ...(activeTurnId === null ? {} : { activeTurnId }),
        createdAt: now,
        updatedAt: now,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-set-control-session-${String(threadId)}`),
          threadId,
          session: {
            threadId,
            status: activeTurnId === null ? "ready" : "running",
            providerName: "grok",
            providerInstanceId: ProviderInstanceId.make("grok"),
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        }),
      );
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.stop",
        commandId: CommandId.make("cmd-block-first-control-lane"),
        threadId: stoppedThreadId,
        createdAt: now,
      }),
    );
    await Effect.runPromise(Deferred.await(sessionStopStarted).pipe(Effect.timeout("2 seconds")));

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-interrupt-other-control-lane"),
        threadId: interruptedThreadId,
        turnId: interruptedTurnId,
        createdAt: now,
      }),
    );

    await waitFor(() => harness.interruptTurn.mock.calls.length === 1, 2_000);
    expect(harness.interruptTurn).toHaveBeenCalledWith({ threadId: interruptedThreadId });

    await Effect.runPromise(Deferred.succeed(releaseSessionStop, undefined));
    await harness.drain();
  });

  it("settles the task row without calling the provider when no session is live", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-task-stop-dead"),
        threadId: ThreadId.make("thread-1"),
        taskId: RuntimeTaskId.make("task-9"),
        createdAt: now,
      }),
    );

    await harness.drain();
    expect(harness.stopTask.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.some(
        (entry) =>
          entry.kind === "task.completed" &&
          (entry.payload as { taskId?: string } | null)?.taskId === "task-9",
      ),
    ).toBe(true);
  });

  /**
   * The rows the panel shows come only from providers that can kill a task by
   * id, so a stop aimed at a session that cannot is a stop aimed at work that
   * session never started: a leftover from a provider switch, whose runtime
   * went down with the switch. Reported on 2026-09-12, where a thread moved to
   * Muse kept a "Running" background task with no control able to clear it.
   */
  it("settles an orphaned task row against a provider that cannot stop tasks", async () => {
    const harness = await createHarness({
      getCapabilitiesEffect: () =>
        Effect.succeed({ sessionModelSwitch: "in-session" as const, taskStop: false }),
    });
    const now = "2026-01-01T00:00:00.000Z";
    harness.runtimeSessions.push({
      threadId: ThreadId.make("thread-1"),
      provider: ProviderDriverKind.make("muse"),
      providerInstanceId: ProviderInstanceId.make("muse"),
      status: "running",
      runtimeMode: "approval-required",
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-muse"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "muse",
          providerInstanceId: ProviderInstanceId.make("muse"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.task.stop",
        commandId: CommandId.make("cmd-task-stop-orphan"),
        threadId: ThreadId.make("thread-1"),
        taskId: RuntimeTaskId.make("task-11"),
        createdAt: now,
      }),
    );

    await harness.drain();
    // Asking a provider that cannot stop tasks would only return a failure the
    // person cannot act on, so the row is settled instead.
    expect(harness.stopTask.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.some(
        (entry) =>
          entry.kind === "task.completed" &&
          (entry.payload as { taskId?: string } | null)?.taskId === "task-11" &&
          (entry.payload as { status?: string } | null)?.status === "stopped",
      ),
    ).toBe(true);
    // And the session it was aimed at is untouched.
    expect(harness.stopSession.mock.calls.length).toBe(0);
    expect(thread?.session).toMatchObject({ status: "running" });
  });

  it("starts a fresh session when only projected session state exists", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-stale"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-stale"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-stale"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.startSession.mock.calls.length === 1);
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);

    expect(harness.startSession.mock.calls[0]?.[1]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      runtimeMode: "approval-required",
    });
    expect(harness.sendTurn.mock.calls[0]?.[0]).toMatchObject({
      threadId: ThreadId.make("thread-1"),
    });
  });

  it("rejects active runtime sessions that are missing provider instance ids", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );
    harness.runtimeSessions.push({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      cwd: "/tmp/provider-project",
      resumeCursor: { opaque: "resume-without-instance" },
      createdAt: now,
      updatedAt: now,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-missing-instance"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-missing-instance"),
          role: "user",
          text: "resume codex",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.activities.some((activity) => activity.kind === "provider.turn.start.failed") ??
        false
      );
    });

    expect(harness.startSession.mock.calls.length).toBe(0);
    expect(harness.sendTurn.mock.calls.length).toBe(0);
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.find((activity) => activity.kind === "provider.turn.start.failed"),
    ).toMatchObject({
      payload: {
        detail: expect.stringContaining("without a provider instance id"),
      },
    });
  });

  it("reacts to thread.approval.respond by forwarding provider approval response", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-approval"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-1"),
        decision: "accept",
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToRequest.mock.calls.length === 1);
    expect(harness.respondToRequest.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "approval-request-1",
      decision: "accept",
    });
  });

  it("reacts to thread.user-input.respond by forwarding structured user input answers", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-user-input"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-user-input-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("user-input-request-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
        createdAt: now,
      }),
    );

    await waitFor(() => harness.respondToUserInput.mock.calls.length === 1);
    expect(harness.respondToUserInput.mock.calls[0]?.[0]).toEqual({
      threadId: "thread-1",
      requestId: "user-input-request-1",
      answers: {
        sandbox_mode: "workspace-write",
      },
    });
  });

  it("sends the answer to a non-blocking question as a message, leaving the session alone", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-for-async-question"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.user-input.respond",
        commandId: CommandId.make("cmd-async-question-respond"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("async-question:call_1"),
        answers: { "Which one?": "Beta" },
        createdAt: now,
      }),
    );

    const answerMessageId = "user-input-response:async-question:call_1";
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return thread?.messages.some((message) => message.id === answerMessageId) === true;
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.messages.find((message) => message.id === answerMessageId)?.text).toContain(
      "> Question:\n> Which one?\n\nBeta",
    );
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          (activity.payload as { readonly requestId?: string }).requestId ===
            "async-question:call_1",
      ),
    ).toBe(true);
    expect(thread?.session?.status).not.toBe("stopped");
  });

  it("routes Solla-owned action approval responses without calling the provider adapter", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const requestId = asApprovalRequestId("solla-action-approval-request-1");
    const registration = await Effect.runPromise(
      harness.actionApprovalBroker.register({
        threadId: ThreadId.make("thread-1"),
        requestId,
      }),
    );

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-solla-action-approval-respond"),
      threadId: ThreadId.make("thread-1"),
      requestId,
      answers: { t3_action_approval: "Approve" },
      createdAt: now,
    });

    expect(await Effect.runPromise(registration.answers.pipe(Effect.timeout("2 seconds")))).toEqual(
      {
        t3_action_approval: "Approve",
      },
    );
    expect(harness.respondToUserInput).not.toHaveBeenCalled();

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-solla-action-approval-respond-duplicate"),
      threadId: ThreadId.make("thread-1"),
      requestId,
      answers: { t3_action_approval: "Approve" },
      createdAt: now,
    });
    await harness.drain();
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
  });

  it("resumes a durable action approval in a fresh turn without blocking the MCP lane", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const requestId = asApprovalRequestId("action-approval:durable-request-1");

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-durable-action-approval-requested"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-durable-action-approval-requested"),
        tone: "approval",
        kind: "user-input.requested",
        summary: "Action approval requested",
        payload: {
          requestId,
          questions: [],
          actionApproval: {
            actionKind: "publish_content",
            summary: "Publish a video to YouTube",
            preview: "Destination: @MyChannel\nTitle: Rainy Cottage",
          },
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-durable-action-approval-respond"),
      threadId: ThreadId.make("thread-1"),
      requestId,
      answers: { t3_action_approval: "Approve" },
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.messages.some(
          (message) => message.id === `action-approval-response:${requestId}`,
        ) === true
      );
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === requestId,
      ),
    ).toBe(true);
    expect(
      thread?.messages.find((message) => message.id === `action-approval-response:${requestId}`)
        ?.text,
    ).toContain("Proceed with exactly that action now");
    expect(
      thread?.messages.find((message) => message.id === `action-approval-response:${requestId}`)
        ?.text,
    ).toContain("Rainy Cottage");
  });

  it("handles response-approval card replies, dismissals, and auto-clearing on normal chat sends", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    // 1. Custom reply on a response-approval card resolves it and delivers the user's exact reply.
    const replyRequestId = asApprovalRequestId("response-approval:assistant:msg-reply");
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-resp-approval-req-1"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-resp-approval-req-1"),
        tone: "approval",
        kind: "user-input.requested",
        summary: "Waiting for approval",
        payload: {
          requestId: replyRequestId,
          questions: [],
          responseApproval: {
            messageId: "assistant:msg-reply",
            question: "Which option do you want?",
            context: "Draft 1 or Draft 2.\n\nWhich option do you want?",
          },
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-resp-approval-answer-1"),
      threadId: ThreadId.make("thread-1"),
      requestId: replyRequestId,
      answers: { t3_response_approval: "Use draft 2 and ask about timing" },
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.messages.some(
          (message) => message.id === `response-approval-response:${replyRequestId}`,
        ) === true
      );
    });

    const afterReply = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(
      afterReply?.messages.find(
        (message) => message.id === `response-approval-response:${replyRequestId}`,
      )?.text,
    ).toBe("Use draft 2 and ask about timing");

    // 2. Dismissing a response-approval card resolves it WITHOUT starting a new turn.
    const dismissRequestId = asApprovalRequestId("response-approval:assistant:msg-dismiss");
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-resp-approval-req-2"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-resp-approval-req-2"),
        tone: "approval",
        kind: "user-input.requested",
        summary: "Waiting for approval",
        payload: {
          requestId: dismissRequestId,
          questions: [],
          responseApproval: {
            messageId: "assistant:msg-dismiss",
            question: "Want me to continue?",
            context: "All drafts ready.\n\nWant me to continue?",
          },
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-resp-approval-dismiss-2"),
      threadId: ThreadId.make("thread-1"),
      requestId: dismissRequestId,
      answers: { t3_response_approval: "Dismiss" },
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "user-input.resolved" &&
            typeof activity.payload === "object" &&
            activity.payload !== null &&
            (activity.payload as Record<string, unknown>).requestId === dismissRequestId,
        ) === true
      );
    });

    const afterDismiss = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    expect(
      afterDismiss?.messages.some(
        (message) => message.id === `response-approval-response:${dismissRequestId}`,
      ),
    ).toBe(false);

    // 3. Sending a normal chat message auto-resolves any open response-approval card.
    const chatRequestId = asApprovalRequestId("response-approval:assistant:msg-chat");
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-resp-approval-req-3"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-resp-approval-req-3"),
        tone: "approval",
        kind: "user-input.requested",
        summary: "Waiting for approval",
        payload: {
          requestId: chatRequestId,
          questions: [],
          responseApproval: {
            messageId: "assistant:msg-chat",
            question: "Which do you want?",
            context: "Two choices.\n\nWhich do you want?",
          },
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-normal-chat-reply-clears-approval"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("user-msg-direct-reply"),
        role: "user",
        text: "Yeah ask if they catch up the company share",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "user-input.resolved" &&
            typeof activity.payload === "object" &&
            activity.payload !== null &&
            (activity.payload as Record<string, unknown>).requestId === chatRequestId,
        ) === true
      );
    });
  });

  it("auto-resolves open user-question and stale provider question cards on direct human chat replies without sweeping automated prompts", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const userQuestionId = asApprovalRequestId("user-question:builder-q-1");

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-user-question-req-1"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-user-question-req-1"),
        tone: "info",
        kind: "user-input.requested",
        summary: "User input requested",
        payload: {
          requestId: userQuestionId,
          questions: [
            {
              id: "confirm",
              header: "Confirm",
              question: "Proceed with option A?",
              options: [],
            },
          ],
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    // An automated agent-loop prompt (e.g. a queued Vibe prompt) must NOT resolve the owner question.
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-automated-prompt-does-not-resolve"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("vibe:item-1:1"),
        role: "user",
        inputOrigin: "agent-loop",
        text: "Continue working on this item.",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });
    await harness.drain();
    const afterAutomated = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    expect(
      afterAutomated?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === userQuestionId,
      ),
    ).toBe(false);

    // A direct human chat reply resolves the open user-question card and delivers the reply.
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-human-reply-resolves-user-question"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("user-msg-answers-question"),
        role: "user",
        text: "Yes, go with option A.",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "user-input.resolved" &&
            typeof activity.payload === "object" &&
            activity.payload !== null &&
            (activity.payload as Record<string, unknown>).requestId === userQuestionId,
        ) === true
      );
    });

    // A stale native provider question (adapter reports unknown pending request)
    // is also resolved by a direct human reply / inline steer.
    const staleProviderRequestId = asApprovalRequestId("antigravity:inst-1:100:1");
    harness.respondToUserInput.mockImplementationOnce(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: "antigravity",
          method: "respondToUserInput",
          detail: `Unknown pending user-input request: ${staleProviderRequestId}`,
        }),
      ),
    );
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-stale-provider-q-req"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-stale-provider-q-req"),
        tone: "info",
        kind: "user-input.requested",
        summary: "User input requested",
        payload: {
          requestId: staleProviderRequestId,
          questions: [
            {
              id: "target",
              header: "Target",
              question: "Deploy to staging first?",
              options: [],
            },
          ],
        },
        turnId: TurnId.make("turn-stale-1"),
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-human-reply-resolves-stale-provider-q"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("vibe-steer:item-1:abc123"),
        role: "user",
        text: "Yes, deploy to staging first.",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.activities.some(
          (activity) =>
            activity.kind === "user-input.resolved" &&
            typeof activity.payload === "object" &&
            activity.payload !== null &&
            (activity.payload as Record<string, unknown>).requestId === staleProviderRequestId,
        ) === true
      );
    });
  });

  it("routes a direct human chat reply into respondToUserInput when a native provider question callback is live", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const liveRequestId = asApprovalRequestId("antigravity:inst-live:200:1");

    // Start an initial turn so a live provider session exists on thread-1.
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-live-session-start"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("msg-initial-live"),
        role: "user",
        text: "Start working",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });
    await waitFor(() => harness.sendTurn.mock.calls.length === 1);
    const sendsBeforeReply = harness.sendTurn.mock.calls.length;

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-live-provider-q-req"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("act-live-provider-q-req"),
        tone: "info",
        kind: "user-input.requested",
        summary: "User input requested",
        payload: {
          requestId: liveRequestId,
          questions: [
            {
              id: "approach",
              header: "Approach",
              question: "Keep backwards compatibility?",
              options: [],
            },
          ],
        },
        turnId: TurnId.make("turn-1"),
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-human-reply-to-live-provider-q"),
      threadId: ThreadId.make("thread-1"),
      message: {
        messageId: MessageId.make("user-msg-live-answer"),
        role: "user",
        text: "Yes, keep backwards compatibility.",
        attachments: [],
      },
      interactionMode: "default",
      runtimeMode: "full-access",
      createdAt: now,
    });

    await waitFor(() => harness.respondToUserInput.mock.calls.length === 1);
    await harness.drain();
    expect(harness.respondToUserInput).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      requestId: liveRequestId,
      answers: { approach: "Yes, keep backwards compatibility." },
    });
    // Delivered straight to the waiting callback without sending a duplicate turn.
    expect(harness.sendTurn.mock.calls.length).toBe(sendsBeforeReply);
  });

  it("tells the agent the vault id of an entered login, in a fresh turn, without a secret", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const requestId = asApprovalRequestId("credential-request:durable-request-1");

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-credential-request-requested"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-credential-request-requested"),
        tone: "approval",
        kind: "user-input.requested",
        summary: "Sign-in requested",
        payload: {
          requestId,
          questions: [],
          credentialRequest: {
            origin: "https://app.example.com",
            mode: "password",
            reason: "Acme billing needs a login",
          },
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-credential-request-respond"),
      threadId: ThreadId.make("thread-1"),
      requestId,
      answers: { t3_credential_request: "Entered and saved", t3_credential_id: "vault-entry-1" },
      createdAt: now,
    });

    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return (
        thread?.messages.some(
          (message) => message.id === `action-approval-response:${requestId}`,
        ) === true
      );
    });

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          (activity.payload as Record<string, unknown>).requestId === requestId,
      ),
    ).toBe(true);
    const text = thread?.messages.find(
      (message) => message.id === `action-approval-response:${requestId}`,
    )?.text;
    expect(text).toContain("https://app.example.com");
    expect(text).toContain('credentialId "vault-entry-1"');
    expect(text).toContain("preview_fill_credential");
  });

  const answerApproval = async (input: {
    readonly failure: ProviderServiceError;
    readonly requestTurnId: string | null;
    readonly activeTurnId: string | null;
  }) => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    harness.respondToRequest.mockImplementation(() => Effect.fail(input.failure));
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-for-codex-approval"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: input.activeTurnId === null ? null : asTurnId(input.activeTurnId),
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-codex-approval-requested"),
      threadId,
      activity: {
        id: EventId.make("activity-codex-approval-requested"),
        tone: "approval",
        kind: "approval.requested",
        summary: "Command approval requested",
        payload: { requestId: "codex-approval-1", requestKind: "command" },
        turnId: input.requestTurnId === null ? null : asTurnId(input.requestTurnId),
        createdAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.approval.respond",
      commandId: CommandId.make("cmd-codex-approval-respond"),
      threadId,
      requestId: asApprovalRequestId("codex-approval-1"),
      decision: "accept",
      createdAt: now,
    });
    const failed = async () =>
      (await harness.readModel()).threads
        .find((entry) => entry.id === threadId)
        ?.activities.find((activity) => activity.kind === "provider.approval.respond.failed");
    await waitFor(async () => (await failed()) !== undefined);
    await harness.drain();
    return { harness, failure: await failed() };
  };

  it("marks a Codex approval its session no longer knows as stale", async () => {
    const { failure } = await answerApproval({
      failure: new ProviderAdapterRequestError({
        provider: ProviderDriverKind.make("codex"),
        method: "item/requestApproval/decision",
        detail: "Unknown pending Codex approval request: codex-approval-1",
      }),
      requestTurnId: "turn-open",
      activeTurnId: "turn-open",
    });
    expect(failure?.payload).toMatchObject({
      detail: expect.stringContaining("Stale pending approval request: codex-approval-1"),
    });
  });

  it("marks an approval stale when its provider session has closed", async () => {
    const { failure } = await answerApproval({
      failure: new ProviderAdapterSessionClosedError({
        provider: ProviderDriverKind.make("codex"),
        threadId: "thread-1",
      }),
      requestTurnId: "turn-open",
      activeTurnId: "turn-open",
    });
    expect(failure?.payload).toMatchObject({
      detail: expect.stringContaining("Stale pending approval request: codex-approval-1"),
    });
  });

  it("answering an earlier turn's stale card leaves the running turn alone", async () => {
    const { harness } = await answerApproval({
      failure: new ProviderAdapterRequestError({
        provider: ProviderDriverKind.make("codex"),
        method: "item/requestApproval/decision",
        detail: "Unknown pending Codex approval request: codex-approval-1",
      }),
      requestTurnId: "turn-before-restart",
      activeTurnId: "turn-after-restart",
    });
    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === ThreadId.make("thread-1"),
    );
    expect(thread?.session?.status).toBe("running");
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("surfaces stale provider approval request failures without faking approval resolution", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToRequest.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("codex"),
          method: "session/request_permission",
          detail: "Unknown pending permission request: approval-request-1",
        }),
      ),
    );

    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-set-for-approval-error"),
      threadId: ThreadId.make("thread-1"),
      session: {
        threadId: ThreadId.make("thread-1"),
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-approval-requested"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-approval-requested"),
        tone: "approval",
        kind: "approval.requested",
        summary: "Command approval requested",
        payload: {
          requestId: "approval-request-1",
          requestKind: "command",
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.approval.respond",
      commandId: CommandId.make("cmd-approval-respond-stale"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("approval-request-1"),
      decision: "acceptForSession",
      createdAt: now,
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) => activity.kind === "provider.approval.respond.failed",
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const failureActivity = thread?.activities.find(
      (activity) => activity.kind === "provider.approval.respond.failed",
    );
    expect(failureActivity).toBeDefined();
    expect(failureActivity?.payload).toMatchObject({
      requestId: "approval-request-1",
      detail: expect.stringContaining("Stale pending approval request: approval-request-1"),
    });

    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "approval.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "approval-request-1",
    );
    expect(resolvedActivity).toBeUndefined();
  });

  it("delivers a non-resumable user-input answer as a message instead of losing it", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    harness.respondToUserInput.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("claudeAgent"),
          method: "item/tool/respondToUserInput",
          detail: "Unknown pending Codex user input request: user-input-request-1",
        }),
      ),
    );

    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-set-for-user-input-error"),
      threadId: ThreadId.make("thread-1"),
      session: {
        threadId: ThreadId.make("thread-1"),
        status: "running",
        providerName: "claudeAgent",
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-user-input-requested"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-user-input-requested"),
        tone: "info",
        kind: "user-input.requested",
        summary: "User input requested",
        payload: {
          requestId: "user-input-request-1",
          questions: [
            {
              id: "sandbox_mode",
              header: "Sandbox",
              question: "Which mode should be used?",
              options: [
                {
                  label: "workspace-write",
                  description: "Allow workspace writes only",
                },
              ],
            },
          ],
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-user-input-respond-stale"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("user-input-request-1"),
      answers: {
        sandbox_mode: "workspace-write",
      },
      createdAt: now,
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      if (!thread) return false;
      return thread.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
      );
    });
    // The resolved activity lands first; the same worker then starts the turn
    // that delivers the answer.
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    // The person already answered; only the callback expired. Surfacing that
    // as a failure threw their words away and left the card open with a submit
    // button that could never succeed.
    const resolvedActivity = thread?.activities.find(
      (activity) =>
        activity.kind === "user-input.resolved" &&
        typeof activity.payload === "object" &&
        activity.payload !== null &&
        (activity.payload as Record<string, unknown>).requestId === "user-input-request-1",
    );
    expect(resolvedActivity).toBeDefined();
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.user-input.respond.failed"),
    ).toBe(false);

    const deliveredMessage = thread?.messages.find(
      (message) => message.id === "user-input-response:user-input-request-1",
    );
    expect(deliveredMessage?.role).toBe("user");
    expect(deliveredMessage?.text).toContain("workspace-write");

    // The dead session still has to be released — left running, the turn never
    // settles and the thread stays permanently busy. What must NOT happen is
    // the thread being left stopped with the answer stranded: the delivered
    // message carries it into a fresh turn, so the thread ends up working
    // again rather than parked.
    await waitFor(async () => {
      const settled = await harness.readModel();
      const settledThread = settled.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return settledThread?.session?.status !== "stopped";
    });

    const settledModel = await harness.readModel();
    const settledThread = settledModel.threads.find(
      (entry) => entry.id === ThreadId.make("thread-1"),
    );
    expect(settledThread?.session?.status).not.toBe("stopped");
  });

  describe("the owner's answers to a Vibe role's card", () => {
    const threadId = ThreadId.make("vibe-item:acme:worker");
    const itemId = VibeItemId.make("acme");
    const now = "2026-01-01T00:00:00.000Z";
    const waive = "Keep the taps";

    const openVibeCard = Effect.fn("test.openVibeCard")(function* (
      requestId: string,
      session: "running" | "none" = "running",
    ) {
      const harness = yield* Effect.promise(() => createHarness({ initialThreadId: threadId }));
      yield* harness.vibeSql`INSERT INTO vibe_boards
          (project_id, status, max_concurrent_agents, target_grade, max_review_rounds, created_at, updated_at)
          VALUES ('project-1','running',1,'A',4,${now},${now})`;
      yield* harness.vibeSql`INSERT INTO vibe_items
          (item_id, project_id, title, description, status, position, worker_thread_id, review_round_limit, created_at, updated_at)
          VALUES (${itemId},'project-1','Icons',${"## Acceptance\n- Icons show\n- Icon taps do nothing"},'working',1,${threadId},4,${now},${now})`;
      if (session === "running") {
        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-vibe-session"),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
      }
      yield* harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-vibe-ask"),
        threadId,
        activity: {
          id: EventId.make("activity-vibe-ask"),
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId,
            questions: [
              {
                id: "taps",
                header: "Icon taps",
                question: "C2 says a tap does nothing. Should icons still open the panel?",
                options: [
                  { label: waive, description: "Waives the part of C2 about icon taps." },
                  { label: "Fix the taps", description: "Takes another hour." },
                ],
              },
            ],
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      });
      const respond = Effect.fn("test.respond")(function* (
        commandId: string,
        answers: Record<string, string>,
      ) {
        yield* harness.engine.dispatch({
          type: "thread.user-input.respond",
          commandId: CommandId.make(commandId),
          threadId,
          requestId: asApprovalRequestId(requestId),
          answers,
          createdAt: now,
        });
        yield* harness.drainEffect;
      });
      const decisions = harness.vibeStore.listOwnerDecisions(itemId);
      return { harness, respond, decisions };
    });

    effectIt.effect.each([
      ["the live session", "request-1", "running"],
      ["a message, with no session left", "request-1", "none"],
      ["a new turn for a question card", "user-question:request-1", "running"],
    ] as const)("saves one decision when the answer goes to %s", ([, requestId, session]) =>
      Effect.gen(function* () {
        const { respond, decisions } = yield* openVibeCard(requestId, session);
        yield* respond("thread.user-input.respond:first", {
          taps: `${waive}\n\n${ASK_FEWER_QUESTIONS_NOTE}`,
        });
        yield* respond("thread.user-input.respond:vibe-board:second", { taps: "Fix the taps" });
        const saved = yield* decisions;
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
          threadId,
          requestId,
          role: "builder",
          answers: { taps: waive },
          // The message that carries the answer back quotes C2, and must not undo it.
          reversed: {},
        });
      }),
    );

    effectIt.effect.each([
      ["Agent mode", "server:agent-mode-answer:request-1", { taps: waive }],
      ["another chat", "consult-user-input:request-1", { taps: waive }],
      ["a dismissal", "thread.user-input.respond:cancel", {}],
    ] as const)("does not count %s as the owner", ([, commandId, answers]) =>
      Effect.gen(function* () {
        const { harness, respond, decisions } = yield* openVibeCard("request-1");
        yield* respond(commandId, answers);
        expect(harness.respondToUserInput).toHaveBeenCalledTimes(1);
        expect(yield* decisions).toEqual([]);
      }),
    );

    effectIt.effect("saves each change to an automatic answer as the owner's own decision", () =>
      Effect.gen(function* () {
        const { harness, decisions } = yield* openVibeCard("request-1");
        const respond = Effect.fn("test.change")(function* (commandId: string, taps: string) {
          yield* harness.engine.dispatch({
            type: "thread.user-input.respond",
            commandId: CommandId.make(commandId),
            threadId,
            requestId: asApprovalRequestId("request-1"),
            answers: { taps },
            ...(commandId.includes(":change:") ? { changesAutomaticAnswer: true } : {}),
            createdAt: now,
          });
          yield* harness.drainEffect;
        });
        yield* respond("server:agent-mode-answer:request-1", "Fix the taps");
        expect(yield* decisions).toEqual([]);
        yield* respond("thread.user-input.respond:change:1", waive);
        yield* respond("thread.user-input.respond:change:2", "C2 has to hold after all");
        const saved = (yield* decisions).toSorted(
          (left, right) => left.answeredSequence - right.answeredSequence,
        );
        expect(saved).toMatchObject([
          { answers: { taps: waive }, reversed: { C2: expect.any(String) } },
          { answers: { taps: "C2 has to hold after all" }, reversed: {} },
        ]);
        for (const { messageId } of saved) {
          expect(messageId).toMatch(/^user-input-response:request-1:change:\d+$/u);
        }
      }),
    );

    effectIt.effect("drops an answer the provider refused, so it can be given again", () =>
      Effect.gen(function* () {
        const { harness, respond, decisions } = yield* openVibeCard("request-1");
        harness.respondToUserInput.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: ProviderDriverKind.make("codex"),
              method: "item/tool/respondToUserInput",
              detail: "The connection dropped.",
            }),
          ),
        );
        yield* respond("thread.user-input.respond:first", { taps: waive });
        expect(yield* decisions).toEqual([]);
        yield* respond("thread.user-input.respond:retry", { taps: "Fix the taps" });
        expect((yield* decisions).map((entry) => entry.answers)).toEqual([
          { taps: "Fix the taps" },
        ]);
      }),
    );

    effectIt.effect(
      "saves a chat reply as the typed answer, and lets a later one take the waiver back",
      () =>
        Effect.gen(function* () {
          const { harness, decisions } = yield* openVibeCard("request-1");
          const say = Effect.fn("test.say")(function* (id: string, text: string) {
            yield* harness.engine.dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make(`cmd-${id}`),
              threadId,
              message: { messageId: asMessageId(id), role: "user", text, attachments: [] },
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              runtimeMode: "approval-required",
              createdAt: now,
            });
            yield* harness.drainEffect;
          });
          yield* say("reply-1", "Waive C2");
          expect(yield* decisions).toMatchObject([
            { answers: { taps: "Waive C2" }, messageId: "reply-1", reversed: {} },
          ]);
          yield* say("reply-2", "Yes, C2 is waived, don't ask again");
          expect((yield* decisions).map((entry) => entry.reversed)).toEqual([{}]);
          yield* say("reply-3", "C2 has to hold after all");
          expect(yield* decisions).toMatchObject([
            { answers: { taps: "Waive C2" }, reversed: { C2: expect.any(String) } },
          ]);
        }),
    );
  });

  it("delivers an answer as a message when no session is bound to the thread", async () => {
    // The failure a person actually meets: the conversation ended, or the app
    // restarted, and the card is still on screen. Answering it reported
    // "No active provider session is bound to this thread" — a detail the
    // pending-input projection does not treat as resolving, so the card and
    // its submit button stayed forever and the answer was lost.
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-user-input-requested-no-session"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-user-input-requested-no-session"),
        tone: "info",
        kind: "user-input.requested",
        summary: "Agent asked a question",
        payload: {
          requestId: "user-input-request-no-session",
          questions: [
            {
              id: "budget",
              header: "Budget",
              question: "What monthly budget should I assume?",
              options: [{ label: "60", description: "Sixty per month" }],
            },
          ],
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("server:agent-mode-answer:user-input-request-no-session"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("user-input-request-no-session"),
      answers: { budget: "60 per month" },
      createdAt: now,
    });

    await waitFor(async () => {
      const readModel = await harness.readModel();
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      return (
        thread?.messages.some(
          (message) => message.id === "user-input-response:user-input-request-no-session",
        ) === true &&
        thread.activities.some((activity) => activity.kind === "user-input.auto-answered")
      );
    });

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    const delivered = thread?.messages.find(
      (message) => message.id === "user-input-response:user-input-request-no-session",
    );
    expect(delivered?.role).toBe("user");
    expect(delivered?.text).toContain("60 per month");
    expect(delivered?.text).toContain("What monthly budget should I assume?");
    expect(delivered?.text.startsWith(AUTOMATIC_ANSWER_MESSAGE_HEADER)).toBe(true);
    expect(
      thread?.activities.find((activity) => activity.kind === "user-input.auto-answered"),
    ).toMatchObject({
      summary: "Answered automatically",
      payload: {
        requestId: "user-input-request-no-session",
        detail: "60 per month",
        // Kept so the person can still change the answer.
        answers: { budget: "60 per month" },
        questions: [{ id: "budget", options: [{ label: "60" }] }],
        // The record carries the question it answered (Vibe notes both on the item).
        question: "What monthly budget should I assume?",
      },
    });
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          typeof activity.payload === "object" &&
          activity.payload !== null &&
          (activity.payload as Record<string, unknown>).requestId ===
            "user-input-request-no-session",
      ),
    ).toBe(true);
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.user-input.respond.failed"),
    ).toBe(false);
  });

  describe("answers Agent mode gives", () => {
    const threadId = ThreadId.make("thread-1");
    const now = "2026-01-01T00:00:00.000Z";
    const recommended = "Staging (Recommended)";

    /** A chat whose agent is mid-turn and has asked which target to deploy to. */
    const askWhileRunning = Effect.fn("test.askWhileRunning")(function* (requestId: string) {
      const hostTurnId = asTurnId("turn-asking");
      // Sending runs outside what `drain` covers, so tests take what was sent.
      const sent = yield* Queue.unbounded<string | undefined>();
      const harness = yield* Effect.promise(() =>
        createHarness({
          sendTurnEffect: (input) =>
            Queue.offer(sent, (input as { readonly messageText?: string }).messageText).pipe(
              Effect.as({ threadId, turnId: hostTurnId }),
            ),
        }),
      );
      const say = Effect.fn("test.say")(function* (
        id: string,
        text: string,
        sender: { readonly senderThreadId?: ThreadId } = {},
      ) {
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${id}`),
          threadId,
          message: { messageId: asMessageId(id), role: "user", text, attachments: [], ...sender },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });
        yield* harness.drainEffect;
      });
      yield* say("host-message", "Deploy it");
      yield* Queue.take(sent);
      const index = harness.runtimeSessions.findIndex((session) => session.threadId === threadId);
      harness.runtimeSessions[index] = {
        ...harness.runtimeSessions[index]!,
        status: "running",
        activeTurnId: hostTurnId,
      };
      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-asking-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: hostTurnId,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });
      yield* harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-ask"),
        threadId,
        activity: {
          id: EventId.make("activity-ask"),
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            requestId,
            questions: [
              {
                id: "target",
                header: "Target",
                question: "Which target ships first?",
                options: [
                  { label: recommended, description: "Safe" },
                  { label: "Production", description: "Live" },
                ],
              },
            ],
          },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      });
      const respond = Effect.fn("test.respond")(function* (
        commandId: string,
        answer: string,
        changesAutomaticAnswer?: boolean,
      ) {
        yield* harness.engine.dispatch({
          type: "thread.user-input.respond",
          commandId: CommandId.make(commandId),
          threadId,
          requestId: asApprovalRequestId(requestId),
          answers: { target: answer },
          ...(changesAutomaticAnswer ? { changesAutomaticAnswer } : {}),
          createdAt: now,
        });
        yield* harness.drainEffect;
      });
      const answerAutomatically = respond(agentModeAnswerCommandId(requestId), recommended);
      const thread = Effect.promise(harness.readModel).pipe(
        Effect.map((model) => model.threads.find((entry) => entry.id === threadId)!),
      );
      const isOpen = thread.pipe(
        Effect.map(
          ({ activities }) => !activities.some((entry) => entry.kind === "user-input.resolved"),
        ),
      );
      return { harness, say, respond, answerAutomatically, thread, isOpen, sent };
    });

    effectIt.effect("tells the provider when an answer is automatic, and only then", () =>
      Effect.gen(function* () {
        const automatic = yield* askWhileRunning("request-1");
        yield* automatic.answerAutomatically;
        expect(automatic.harness.respondToUserInput.mock.calls).toEqual([
          [{ threadId, requestId: "request-1", answers: { target: recommended }, automatic: true }],
        ]);
        const typed = yield* askWhileRunning("request-1");
        yield* typed.respond("thread.user-input.respond:first", recommended);
        expect(typed.harness.respondToUserInput.mock.calls).toEqual([
          [{ threadId, requestId: "request-1", answers: { target: recommended } }],
        ]);
      }),
    );

    effectIt.effect("words a question card's message by who answered", () =>
      Effect.gen(function* () {
        const requestId = "user-question:request-1";
        const textAfter = Effect.fnUntraced(function* (commandId: string) {
          const { respond, thread } = yield* askWhileRunning(requestId);
          yield* respond(commandId, recommended);
          return (yield* thread).messages.find(
            ({ id }) => id === `user-question-response:${requestId}`,
          )?.text;
        });
        const automatic = yield* textAfter(agentModeAnswerCommandId(requestId));
        expect(automatic).toContain(AUTOMATIC_ANSWER_MESSAGE_HEADER);
        expect(automatic).toContain(recommended);
        const typed = yield* textAfter("thread.user-input.respond:first");
        expect(typed).toContain("The user answered your question card");
        expect(typed).not.toContain("Agent mode");
      }),
    );

    effectIt.effect.each([["request-1"], ["user-question:request-1"]] as const)(
      "sends the person's changed answer for %s into the running turn, each time they change it",
      ([requestId]) =>
        Effect.gen(function* () {
          const { harness, respond, answerAutomatically, thread, sent } =
            yield* askWhileRunning(requestId);
          yield* answerAutomatically;
          if (requestId.startsWith("user-question:")) {
            expect(yield* Queue.take(sent)).toContain(AUTOMATIC_ANSWER_MESSAGE_HEADER);
          }
          const toolAnswers = harness.respondToUserInput.mock.calls.length;
          yield* respond("thread.user-input.respond:change:1", "Production", true);
          yield* respond("thread.user-input.respond:change:2", "Neither, wait for me", true);

          expect([yield* Queue.take(sent), yield* Queue.take(sent)]).toEqual([
            `${CHANGED_ANSWER_PREFIX}> Question:\n> Which target ships first?\n\nProduction`,
            `${CHANGED_ANSWER_PREFIX}> Question:\n> Which target ships first?\n\nNeither, wait for me`,
          ]);
          // The question tool already has its result; answering it again would fail.
          expect(harness.respondToUserInput).toHaveBeenCalledTimes(toolAnswers);
          const { activities, messages, session } = yield* thread;
          expect(session?.status).toBe("running");
          // What "Change answer" needs to ask again: the card's questions and the answer given.
          expect(
            activities.find(({ kind }) => kind === "user-input.auto-answered")?.payload,
          ).toMatchObject({
            requestId,
            answers: { target: recommended },
            questions: [{ id: "target", question: "Which target ships first?" }],
          });
          const changes = activities.filter(({ kind }) => kind === "user-input.answer-changed");
          expect(changes).toHaveLength(2);
          for (const { payload } of changes) {
            const { messageId } = payload as { readonly messageId: string };
            expect(payload).toEqual({ requestId, messageId });
            expect(messages.some(({ id }) => id === messageId)).toBe(true);
          }
        }),
    );

    effectIt.effect("delivers a typed answer that lost the race to the automatic one", () =>
      Effect.gen(function* () {
        const { respond, answerAutomatically, thread } = yield* askWhileRunning("request-1");
        yield* answerAutomatically;
        yield* respond("thread.user-input.respond:late", "Production");
        // Another chat's late answer is still only a duplicate.
        yield* respond("consult-user-input:late", "Staging");
        const changed = (yield* thread).messages.filter(({ text }) =>
          text.startsWith(CHANGED_ANSWER_PREFIX),
        );
        expect(changed).toHaveLength(1);
        expect(changed[0]?.text).toContain("Production");
      }),
    );

    effectIt.effect("leaves a question for the person only open until they answer it", () =>
      Effect.gen(function* () {
        const requestId = `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`;
        const { say, respond, answerAutomatically, thread, isOpen } =
          yield* askWhileRunning(requestId);
        yield* answerAutomatically;
        yield* respond("consult-user-input:1", "Production");
        yield* say("from-another-chat", "Go ahead", { senderThreadId: ThreadId.make("thread-2") });
        yield* say("resume", RESUME_PROMPT);
        expect(yield* isOpen).toBe(true);
        expect((yield* thread).activities.map(({ kind }) => kind)).not.toContain(
          "user-input.auto-answered",
        );
        yield* respond("thread.user-input.respond:person", "Production");
        expect(yield* isOpen).toBe(false);
        expect((yield* thread).messages.at(-1)?.text).toContain("The user answered");
      }),
    );

    effectIt.effect("takes the person's own chat message as the answer to their question", () =>
      Effect.gen(function* () {
        const { say, isOpen } = yield* askWhileRunning(
          `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}2`,
        );
        yield* say("typed-reply", "Production, but tomorrow");
        expect(yield* isOpen).toBe(false);
      }),
    );
  });

  it("treats a late duplicate user-input response as a quiet no-op", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.respondToUserInput.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: ProviderDriverKind.make("claudeAgent"),
          method: "item/tool/respondToUserInput",
          detail: "Unknown pending Codex user input request: user-input-request-2",
        }),
      ),
    );

    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-set-double-submit"),
      threadId: ThreadId.make("thread-1"),
      session: {
        threadId: ThreadId.make("thread-1"),
        status: "running",
        providerName: "claudeAgent",
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });

    // The answer already landed once: the adapter dropped its callback, so the
    // second submit reports the request as unknown even though the session is
    // healthy and mid-turn.
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-activity-user-input-resolved"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-user-input-resolved"),
        tone: "info",
        kind: "user-input.resolved",
        summary: "User input resolved",
        payload: { requestId: "user-input-request-2" },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });

    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-user-input-respond-double"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("user-input-request-2"),
      answers: { sandbox_mode: "workspace-write" },
      createdAt: now,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.status).toBe("running");
    expect(
      thread?.activities.some((activity) => activity.kind === "provider.user-input.respond.failed"),
    ).toBe(false);
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
    expect(harness.stopSession).not.toHaveBeenCalled();
  });

  it("records no automatic answer when the owner's answer landed first", async () => {
    // The double-answer race between the board (or chat) and Agent mode's
    // countdown: whichever lands second is ignored and leaves no record.
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-user-input-requested-race"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-user-input-requested-race"),
        tone: "info",
        kind: "user-input.requested",
        summary: "Agent asked a question",
        payload: {
          requestId: "user-input-request-race",
          questions: [
            {
              id: "helper",
              header: "Helper",
              question: "Use the existing fixture builder?",
              options: [{ label: "Yes (Recommended)", description: "Reuse it" }],
            },
          ],
        },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make("cmd-user-input-resolved-race"),
      threadId: ThreadId.make("thread-1"),
      activity: {
        id: EventId.make("activity-user-input-resolved-race"),
        tone: "info",
        kind: "user-input.resolved",
        summary: "User input resolved",
        payload: { requestId: "user-input-request-race", answers: { helper: "No" } },
        turnId: null,
        createdAt: now,
      },
      createdAt: now,
    });
    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("server:agent-mode-answer:user-input-request-race"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("user-input-request-race"),
      answers: { helper: "Yes (Recommended)" },
      createdAt: now,
    });
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      thread?.activities.some((activity) => activity.kind === "user-input.auto-answered"),
    ).toBe(false);
    expect(
      thread?.messages.some(
        (message) => message.id === "user-input-response:user-input-request-race",
      ),
    ).toBe(false);
    expect(harness.respondToUserInput).not.toHaveBeenCalled();
  });

  effectIt.effect("treats a late duplicate approval response as a quiet no-op", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-approval-double-submit"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make("cmd-activity-approval-resolved"),
        threadId: ThreadId.make("thread-1"),
        activity: {
          id: EventId.make("activity-approval-resolved"),
          tone: "info",
          kind: "approval.resolved",
          summary: "Approval resolved",
          payload: { requestId: "approval-request-2" },
          turnId: null,
          createdAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.approval.respond",
        commandId: CommandId.make("cmd-approval-respond-double"),
        threadId: ThreadId.make("thread-1"),
        requestId: asApprovalRequestId("approval-request-2"),
        decision: "accept",
        createdAt: now,
      });

      yield* Effect.promise(harness.drain);

      const readModel = yield* Effect.promise(harness.readModel);
      const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
      expect(thread?.session?.status).toBe("running");
      expect(
        thread?.activities.some((activity) => activity.kind === "provider.approval.respond.failed"),
      ).toBe(false);
      expect(harness.respondToRequest).not.toHaveBeenCalled();
      expect(harness.stopSession).not.toHaveBeenCalled();
    }),
  );

  effectIt.effect(
    "reacts to thread.session.stop by stopping provider session and clearing thread session state",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness());
        const now = "2026-01-01T00:00:00.000Z";

        yield* harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-session-set-for-stop"),
          threadId: ThreadId.make("thread-1"),
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex_work"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError:
              "this session has failed 5 turns in a row; refusing to start another until the cause is fixed. Stop and restart the session to reset the breaker.",
            updatedAt: now,
          },
          createdAt: now,
        });

        yield* Effect.promise(() =>
          waitFor(async () => {
            const readModel = await harness.readModel();
            const thread = readModel.threads.find(
              (entry) => entry.id === ThreadId.make("thread-1"),
            );
            return thread?.session?.status === "ready";
          }),
        );

        yield* harness.engine.dispatch({
          type: "thread.session.stop",
          commandId: CommandId.make("cmd-session-stop"),
          threadId: ThreadId.make("thread-1"),
          createdAt: now,
        });

        yield* Effect.promise(() => waitFor(() => harness.stopSession.mock.calls.length === 1));
        const readModel = yield* Effect.promise(harness.readModel);
        const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
        expect(thread?.session).not.toBeNull();
        expect(thread?.session?.status).toBe("stopped");
        expect(thread?.session?.threadId).toBe("thread-1");
        expect(thread?.session?.providerInstanceId).toBe(ProviderInstanceId.make("codex_work"));
        expect(thread?.session?.activeTurnId).toBeNull();
        expect(thread?.session?.lastError).toBeNull();
      }),
  );

  effectIt.effect("restarts a live provider session whose breaker has already tripped", () =>
    Effect.gen(function* () {
      const harness = yield* Effect.promise(() => createHarness());
      const now = "2026-01-01T00:00:00.000Z";
      harness.runtimeSessions.push({
        threadId: ThreadId.make("thread-1"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        status: "ready",
        runtimeMode: "approval-required",
        createdAt: now,
        updatedAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-breaker"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "error",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError:
            "this session has failed 5 turns in a row; refusing to start another until the cause is fixed. Stop and restart the session to reset the breaker.",
          updatedAt: now,
        },
        createdAt: now,
      });

      yield* harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-after-breaker"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-after-breaker"),
          role: "user",
          text: "try again",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      });

      yield* Effect.promise(() => waitFor(() => harness.stopSession.mock.calls.length === 1));
      yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length === 1));
      yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
      expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId: "thread-1" });
    }),
  );

  effectIt.effect(
    "projects a solla.tools.updated activity when ProviderService delivers newly added Solla tools",
    () =>
      Effect.gen(function* () {
        const harness = yield* Effect.promise(() => createHarness());
        const now = "2026-01-01T00:00:00.000Z";
        const toolPrompt = buildSollaToolUpdatePrompt({
          tools: [{ name: "present_ship_it", summary: "Show a Ship it launch button." }],
          hasShellBridge: true,
        });
        const originalSendTurn = harness.sendTurn.getMockImplementation()!;
        harness.sendTurn.mockImplementationOnce((rawInput, options) =>
          originalSendTurn(rawInput, options).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                options?.onSollaToolUpdateDelivered?.({
                  toolNames: ["present_ship_it"],
                  prompt: toolPrompt,
                });
              }),
            ),
          ),
        );

        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-tool-delta"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-tool-delta"),
            role: "user",
            text: "Please continue",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        });

        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 1));
        yield* Effect.promise(() =>
          waitFor(async () => {
            const readModel = await harness.readModel();
            const thread = readModel.threads.find((entry) => entry.id === "thread-1");
            return (
              thread?.activities.some(
                (activity) => activity.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
              ) ?? false
            );
          }),
        );

        const readModel = yield* Effect.promise(() => harness.readModel());
        const thread = readModel.threads.find((entry) => entry.id === "thread-1");
        const activity = thread?.activities.find(
          (entry) => entry.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
        );
        expect(activity).toMatchObject({
          kind: SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
          tone: "info",
          summary: "New Solla tool: present_ship_it",
          createdAt: now,
          payload: {
            toolNames: ["present_ship_it"],
            prompt: toolPrompt,
            messageId: "user-message-tool-delta",
          },
        });

        // A second tool-delta delivery on a later turn that reuses the same provider
        // turnId (e.g., after a session restart) must emit a distinct activity without colliding.
        const secondToolPrompt = buildSollaToolUpdatePrompt({
          tools: [{ name: "thread_artifact", summary: "Publish durable previews." }],
          hasShellBridge: true,
        });
        harness.sendTurn.mockImplementationOnce((rawInput, options) =>
          originalSendTurn(rawInput, options).pipe(
            Effect.map((turn) => ({ ...turn, turnId: activity!.turnId! })),
            Effect.tap(() =>
              Effect.sync(() => {
                options?.onSollaToolUpdateDelivered?.({
                  toolNames: ["thread_artifact"],
                  prompt: secondToolPrompt,
                });
              }),
            ),
          ),
        );
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-tool-delta-2"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("user-message-tool-delta-2"),
            role: "user",
            text: "Second turn with same turnId",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:00:05.000Z",
        });

        yield* Effect.promise(() => waitFor(() => harness.sendTurn.mock.calls.length === 2));
        yield* Effect.promise(() =>
          waitFor(async () => {
            const nextReadModel = await harness.readModel();
            const nextThread = nextReadModel.threads.find((entry) => entry.id === "thread-1");
            const toolUpdates =
              nextThread?.activities.filter(
                (entry) => entry.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
              ) ?? [];
            return toolUpdates.length === 2;
          }),
        );
        const finalReadModel = yield* Effect.promise(() => harness.readModel());
        const finalThread = finalReadModel.threads.find((entry) => entry.id === "thread-1");
        const toolUpdates =
          finalThread?.activities.filter(
            (entry) => entry.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
          ) ?? [];
        expect(toolUpdates).toHaveLength(2);
        expect(toolUpdates[0]?.id).not.toBe(toolUpdates[1]?.id);
        expect(toolUpdates[1]?.summary).toBe("New Solla tool: thread_artifact");
      }),
  );

  it("keeps routing subsequent user-input responses when a stream event read fails", async () => {
    let failOnce = true;
    const harness = await createHarness({
      wrapProjectionSnapshotQuery: (query) => ({
        ...query,
        getThreadDetailById: (threadId, options) => {
          if (failOnce && threadId === "thread-1") {
            failOnce = false;
            return Effect.fail(
              new PersistenceDecodeError({
                operation: "ProjectionSnapshotQuery.getThreadDetailById:listCheckpoints:decodeRows",
                issue: 'Expected string, got null at [0]["completedAt"]',
              }),
            );
          }
          return query.getThreadDetailById(threadId, options);
        },
      }),
    });
    const now = "2026-01-01T00:00:00.000Z";

    // Trigger resolveThread inside the streamDomainEvents consumer.
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-session-set-failing-read"),
      threadId: ThreadId.make("thread-1"),
      session: {
        threadId: ThreadId.make("thread-1"),
        status: "running",
        providerName: "codex",
        runtimeMode: "full-access",
        activeTurnId: TurnId.make("turn-failing-read"),
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
    await harness.drain();
    expect(failOnce).toBe(false);

    // Subsequent user-input responses must still be consumed and resolved.
    await harness.dispatch({
      type: "thread.user-input.respond",
      commandId: CommandId.make("cmd-async-question-after-read-failure"),
      threadId: ThreadId.make("thread-1"),
      requestId: asApprovalRequestId("async-question:call_after_failure"),
      answers: { "Continue?": "Yes" },
      createdAt: "2026-01-01T00:00:01.000Z",
    });

    const answerMessageId = "user-input-response:async-question:call_after_failure";
    await waitFor(async () => {
      const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
      return thread?.messages.some((message) => message.id === answerMessageId) === true;
    });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(
      thread?.activities.some(
        (activity) =>
          activity.kind === "user-input.resolved" &&
          (activity.payload as { readonly requestId?: string }).requestId ===
            "async-question:call_after_failure",
      ),
    ).toBe(true);
  });

  effectIt.effect(
    "cancels autonomous continuation on a queued Vibe item without pausing, and activates it on user Resume",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("vibe-item:queued-builder:worker");
        const harness = yield* Effect.promise(() => createHarness({ initialThreadId: threadId }));
        const now = "2026-06-01T12:00:00.000Z";

        yield* harness.vibeSql`
          INSERT INTO vibe_boards(project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at)
          VALUES('project-1','running',2,'A',4,${now},${now})
        `;
        yield* harness.vibeSql`
          INSERT INTO vibe_items(item_id,project_id,title,description,status,position,worker_thread_id,worktree_path,review_round_limit,created_at,updated_at)
          VALUES('queued-builder','project-1','Queued work','','queued',1,${threadId},'/tmp/provider-project',4,${now},${now})
        `;

        // 1. An autonomous agent-continuation obligation on a queued Vibe worker cancels
        //    cleanly instead of retrying 10x and stamping a paused error state.
        const continuationId = "obligation:queued-vibe-continuation";
        yield* harness.threadWorkObligations.insert({
          obligationId: continuationId,
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          kind: "agent-continuation",
          sourceTurnId: TurnId.make("turn-prior-1"),
          state: "pending",
          attempt: 0,
          nextAttemptAt: null,
          claimedAt: null,
          leaseExpiresAt: null,
          blockedReason: null,
          createdAt: now,
          updatedAt: now,
        });
        yield* harness.threadWorkScheduler.wake(ProviderInstanceId.make("codex"));
        yield* Effect.promise(() =>
          waitFor(async () => {
            const row = await harness.obligationByKey({
              threadId,
              sourceTurnId: TurnId.make("turn-prior-1"),
              kind: "agent-continuation",
            });
            return row?.state === "cancelled";
          }),
        );
        const cancelledRow = yield* Effect.promise(() =>
          harness.obligationByKey({
            threadId,
            sourceTurnId: TurnId.make("turn-prior-1"),
            kind: "agent-continuation",
          }),
        );
        expect(cancelledRow?.blockedReason).toBe("Vibe item is queued or inactive");
        expect(harness.startSession).not.toHaveBeenCalled();

        // 2. Clicking the Resume button (user-initiated RESUME_PROMPT) promotes the queued
        //    Vibe worker to `working` before ProviderService.startSession verifies ownership.
        const resumeMsgId = MessageId.make("user-resume-click-1");
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("automated-chat-turn:user-resume-click-1"),
          threadId,
          message: {
            messageId: resumeMsgId,
            role: "user",
            text: RESUME_PROMPT,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "agent",
          createdAt: "2026-06-01T12:00:05.000Z",
        });
        yield* Effect.promise(() => harness.drain());
        yield* Effect.promise(() => waitFor(() => harness.startSession.mock.calls.length > 0));

        const [promoted] = yield* harness.vibeSql<{ status: string }>`
          SELECT status FROM vibe_items WHERE item_id='queued-builder'
        `;
        expect(promoted?.status).toBe("working");
        expect(harness.startSession).toHaveBeenCalledTimes(1);
      }),
  );

  it("omits self and later still-queued user messages from a fresh provider handoff digest", async () => {
    const t0 = "2026-12-19T14:40:00.000Z";
    const t1 = "2026-12-19T14:45:26.000Z";
    const t2 = "2026-12-19T14:45:38.000Z";
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const codexInstanceId = ProviderInstanceId.make("codex");
    const threadId = ThreadId.make("thread-handoff-excludes-queued");
    const harness = await createHarness({
      startReactor: false,
    });

    await harness.dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd-handoff-q-create"),
      threadId,
      projectId: asProjectId("project-1"),
      title: "Handoff excludes queued",
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      interactionMode: "agent",
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-handoff-q-prior-session"),
      threadId,
      session: {
        threadId,
        status: "ready",
        providerName: "claudeAgent",
        providerInstanceId: claudeInstanceId,
        runtimeMode: "full-access",
        activeTurnId: null,
        lastError: null,
        updatedAt: t0,
      },
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.message.assistant.delta",
      commandId: CommandId.make("cmd-handoff-q-prior-reply"),
      threadId,
      messageId: asMessageId("msg-handoff-q-a0"),
      delta: "Earlier reply before the switch.",
      turnId: asTurnId("turn-handoff-q-0"),
      createdAt: t0,
    });
    await harness.dispatch({
      type: "thread.message.assistant.complete",
      commandId: CommandId.make("cmd-handoff-q-prior-complete"),
      threadId,
      messageId: asMessageId("msg-handoff-q-a0"),
      turnId: asTurnId("turn-handoff-q-0"),
      createdAt: t0,
    });

    // Queue TWO back-to-back user messages before the reactor dispatches the first one.
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-handoff-q-u1"),
      threadId,
      message: {
        messageId: asMessageId("msg-handoff-q-u1"),
        role: "user",
        text: "Please stop with the gigantic text and icons.",
        attachments: [],
      },
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      interactionMode: "agent",
      runtimeMode: "full-access",
      createdAt: t1,
    });
    await harness.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-handoff-q-u2"),
      threadId,
      message: {
        messageId: asMessageId("msg-handoff-q-u2"),
        role: "user",
        text: "And the font makes me want to vomit bro.",
        attachments: [],
      },
      modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
      interactionMode: "agent",
      runtimeMode: "full-access",
      createdAt: t2,
    });

    await harness.startReactor();
    await waitFor(() => harness.sendTurn.mock.calls.length >= 1);

    const firstCall = harness.sendTurn.mock.calls[0]?.[0] as
      | { messageId?: string; input?: string }
      | undefined;
    expect(firstCall?.messageId).toBe("msg-handoff-q-u1");
    const handoff = JSON.parse(firstCall?.input ?? "{}") as {
      kind?: string;
      currentRequest?: string;
      context?: {
        history?: { messages?: Array<{ id?: string; text?: string }> };
      };
    };
    expect(handoff.kind).toBe("t3.provider-handoff-turn");
    expect(handoff.currentRequest).toBe("Please stop with the gigantic text and icons.");
    const historyIds = (handoff.context?.history?.messages ?? []).map((entry) => entry.id);
    expect(historyIds).toContain("msg-handoff-q-a0");
    expect(historyIds).not.toContain("msg-handoff-q-u1");
    expect(historyIds).not.toContain("msg-handoff-q-u2");
  });
});
