import {
  AGENTS_PROJECT_ID,
  ApprovalRequestId,
  EventId,
  MessageId,
  OrchestrationEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT } from "@t3tools/shared/agentMode";
import {
  automaticMessageChip,
  VM_AGENT_TASK_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import { browserTabCleanupIds } from "@t3tools/shared/browserTabCleanup";
import { CREDENTIAL_REQUEST_ID_PREFIX } from "@t3tools/shared/credentialRequest";
import {
  isResponseRequestNudgeMessageId,
  responseApprovalRequestId,
  responseRequestNudgeMessageId,
} from "@t3tools/shared/responseApprovalPrompt";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import { agentAutoResumeIds } from "../agentModeContinuation.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { makeResponseApprovalReactor } from "./ResponseApprovalReactor.ts";

const decodeEvent = Schema.decodeUnknownSync(OrchestrationEvent);

const NOW = "2026-11-25T18:00:00.000Z";
const THREAD_ID = ThreadId.make("thread-1");
const PROJECT_ID = ProjectId.make("project-1");
const TURN_ID = TurnId.make("turn-1");
const ASSISTANT_MSG_ID = MessageId.make("assistant:msg-1");

function makeShell(overrides: Partial<OrchestrationThreadShell> = {}): OrchestrationThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Plan check",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    isSideChat: false,
    settledOverride: null,
    settledAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    session: {
      threadId: THREAD_ID,
      status: "ready",
      providerName: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      failureKind: null,
      updatedAt: NOW,
    },
    latestTurn: {
      turnId: TURN_ID,
      state: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: ASSISTANT_MSG_ID,
    },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingWork: null,
    backgroundTasks: null,
    latestUserMessageAt: NOW,
    ...overrides,
  };
}

function makeThread(input: {
  readonly shell: OrchestrationThreadShell;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly activities?: ReadonlyArray<OrchestrationThreadActivity>;
}): OrchestrationThread {
  return {
    id: input.shell.id,
    projectId: input.shell.projectId,
    title: input.shell.title,
    modelSelection: input.shell.modelSelection,
    runtimeMode: input.shell.runtimeMode,
    interactionMode: input.shell.interactionMode,
    branch: input.shell.branch,
    worktreePath: input.shell.worktreePath,
    ...(input.shell.isSideChat !== undefined ? { isSideChat: input.shell.isSideChat } : {}),
    settledOverride: input.shell.settledOverride,
    settledAt: null,
    deletedAt: null,
    createdAt: input.shell.createdAt,
    updatedAt: input.shell.updatedAt,
    archivedAt: input.shell.archivedAt,
    session: input.shell.session,
    latestTurn: input.shell.latestTurn,
    messages: [...input.messages],
    proposedPlans: [],
    activities: [...(input.activities ?? [])],
    checkpoints: [],
    ...(input.shell.pendingWork !== undefined ? { pendingWork: input.shell.pendingWork } : {}),
  };
}

function makeAssistantMessage(
  text: string,
  overrides: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    id: ASSISTANT_MSG_ID,
    role: "assistant",
    text,
    turnId: TURN_ID,
    streaming: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeUserMessage(
  text: string,
  overrides: Partial<OrchestrationMessage> = {},
): OrchestrationMessage {
  return {
    id: MessageId.make("user:msg-1"),
    role: "user",
    text,
    turnId: null,
    streaming: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSessionSetEvent(
  status: "ready" | "interrupted" | "running" = "ready",
  occurredAt = NOW,
): OrchestrationEvent {
  return decodeEvent({
    sequence: 1,
    eventId: `evt-session-${status}`,
    type: "thread.session-set",
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    occurredAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      threadId: THREAD_ID,
      session: {
        threadId: THREAD_ID,
        status,
        providerName: "claudeAgent",
        providerInstanceId: "claudeAgent",
        runtimeMode: "full-access",
        activeTurnId: status === "running" ? TURN_ID : null,
        lastError: null,
        failureKind: null,
        updatedAt: occurredAt,
      },
    },
  });
}

function makeRunningShell(): OrchestrationThreadShell {
  const shell = makeShell();
  return {
    ...shell,
    session: { ...shell.session!, status: "running", activeTurnId: TURN_ID },
    latestTurn: { ...shell.latestTurn!, state: "running", completedAt: null },
    pendingWork: { kind: "active-turn-recovery", state: "executing", since: NOW },
  };
}

function makeMessageSentEvent(
  options: { readonly streaming?: boolean; readonly historical?: boolean } = {},
) {
  return decodeEvent({
    ...makeSessionSetEvent("ready"),
    eventId: "evt-assistant-segment",
    type: "thread.message-sent",
    payload: {
      threadId: THREAD_ID,
      messageId: ASSISTANT_MSG_ID,
      role: "assistant",
      text: "",
      turnId: TURN_ID,
      streaming: options.streaming ?? false,
      ...(options.historical ? { historicalReplay: true } : {}),
      createdAt: NOW,
      updatedAt: NOW,
    },
  });
}

function runScenario(input: {
  readonly shell: OrchestrationThreadShell;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly activities?: ReadonlyArray<OrchestrationThreadActivity>;
  readonly events: ReadonlyArray<OrchestrationEvent>;
}) {
  return Effect.gen(function* () {
    const dispatched: Array<OrchestrationCommand> = [];

    const thread = makeThread({
      shell: input.shell,
      messages: input.messages,
      ...(input.activities ? { activities: input.activities } : {}),
    });

    const reactor = yield* makeResponseApprovalReactor.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(OrchestrationEngineService)({
            streamDomainEvents: Stream.fromIterable(input.events),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: dispatched.length };
              }),
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () => Effect.succeed(Option.some(input.shell)),
            getThreadMessageById: (_threadId, messageId) =>
              Effect.succeed(
                Option.fromNullishOr(thread.messages.find(({ id }) => id === messageId)),
              ),
            getThreadDetailSnapshot: () =>
              Effect.succeed(
                Option.some({
                  snapshotSequence: 1,
                  thread,
                  hasOlderMessages: false,
                }),
              ),
          }),
        ),
      ),
    );

    yield* reactor.start();
    // Let the forked Stream.runForEach enqueue all test events into the worker.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    yield* reactor.drain;
    return dispatched;
  }).pipe(Effect.scoped);
}

describe("ResponseApprovalReactor", () => {
  it.effect(
    "sends a collapsed nudge prompt instead of an automated approval card for prose offers",
    () =>
      Effect.gen(function* () {
        const reply = [
          "> Draft message ready to send.",
          "",
          "Let me know if you want me to run Option 1 through the checklist and post it, or post Option 2 as-is.",
        ].join("\n");
        const [command, duplicate] = yield* runScenario({
          shell: makeShell(),
          messages: [makeUserMessage("Check the drafts"), makeAssistantMessage(reply)],
          events: [makeSessionSetEvent("ready")],
        });

        expect(duplicate).toBeUndefined();
        if (command?.type !== "thread.turn.start") {
          throw new Error("Expected a collapsed nudge turn.start command");
        }
        expect(command.message.role).toBe("user");
        expect(command.message.inputOrigin).toBe("agent-loop");
        expect(isResponseRequestNudgeMessageId(command.message.messageId)).toBe(true);
        expect(command.message.messageId).toBe(responseRequestNudgeMessageId(ASSISTANT_MSG_ID));
        expect(
          automaticMessageChip({ id: command.message.messageId, text: command.message.text }),
        ).toEqual({
          kind: "response-request-nudge",
          label: "Suggested user card",
        });
        expect(command.message.text).toContain("AskUserQuestion");
        expect(command.message.text).toContain("request_action_approval");
        expect(command.message.text).toContain("preview_request_credentials");
        expect(command.message.text).toContain("false positive");
        expect(command.message.text).not.toContain("report_blocker");
        expect(command.message.text).not.toContain("AGENT_STOP");
      }),
  );

  it.effect("includes report_blocker and AGENT_STOP guidance for custom agents in Agent mode", () =>
    Effect.gen(function* () {
      const reply =
        "You are not logged in to the dashboard. Please sign in to your Acme account.\n\nAGENT_STOP";
      const shell = makeShell({
        projectId: AGENTS_PROJECT_ID,
        interactionMode: "agent",
      });
      const [command] = yield* runScenario({
        shell,
        messages: [makeUserMessage("Check dashboard"), makeAssistantMessage(reply)],
        events: [makeSessionSetEvent("ready")],
      });

      if (command?.type !== "thread.turn.start") {
        throw new Error("Expected a nudge turn.start command");
      }
      expect(command.interactionMode).toBe("agent");
      expect(command.message.text).toContain("sign-in request");
      expect(command.message.text).toContain("preview_request_credentials");
      expect(command.message.text).toContain("report_blocker");
      expect(command.message.text).toContain("AGENT_STOP");
    }),
  );

  it.effect("nudges an Agent-mode sign-off that states its blocker only in prose", () =>
    Effect.gen(function* () {
      // Shape of a real 2026-12-05 side chat: an automatic continue turn ends
      // with a blocker and AGENT_STOP, but no card, so nothing listed the chat.
      const reply = [
        "Fixed four more shader defects before compiling.",
        "**Concrete blocker requiring your input:** The editor (`PID 4812`) is stuck on the modal dialog **Builds need the new pipeline** (`OK`).",
        "**Remaining once you click OK in the editor and reply:**\n1. Recompile.\n2. Profile Play Mode.",
        "AGENT_STOP",
      ].join("\n\n");
      const shell = makeShell({ interactionMode: "agent", isSideChat: true });
      const [command, duplicate] = yield* runScenario({
        shell,
        messages: [
          makeUserMessage(AGENT_CONTINUE_PROMPT, {
            id: agentAutoResumeIds({ threadId: THREAD_ID, completedTurnId: "turn-previous" })
              .messageId,
            inputOrigin: "agent-loop",
          }),
          makeAssistantMessage(reply),
        ],
        events: [makeSessionSetEvent("ready")],
      });

      expect(duplicate).toBeUndefined();
      if (command?.type !== "thread.turn.start") {
        throw new Error("Expected a nudge turn.start command");
      }
      expect(command.message.messageId).toBe(responseRequestNudgeMessageId(ASSISTANT_MSG_ID));
      expect(command.message.text).toContain("The editor (PID 4812) is stuck on the modal dialog");
      expect(command.message.text).toContain("ask_user_question");
      expect(command.message.text).toContain("AGENT_STOP");
    }),
  );

  for (const heading of [
    "**What needs your eye today (Thu Dec 31):**",
    "**What needs your careful review today (Thu Dec 31):**",
    "**Still needs your review:**",
  ]) {
    it.effect(`nudges once with the scheduled summary bullet under ${heading}`, () =>
      Effect.gen(function* () {
        const shell = makeShell({ projectId: AGENTS_PROJECT_ID, interactionMode: "agent" });
        const messages = [
          makeUserMessage("[Scheduled task: Daily summary]", {
            id: MessageId.make(`${VM_AGENT_TASK_MESSAGE_ID_PREFIX}daily-summary`),
          }),
          makeAssistantMessage(
            [
              heading,
              "- **Billing notice:** Check your subscription settings.",
              "",
              "The archive is up to date.",
              "",
              "AGENT_STOP",
            ].join("\n"),
          ),
        ];
        const events = [makeSessionSetEvent("ready")];
        const commands = yield* runScenario({ shell, messages, events });
        expect(commands).toHaveLength(1);
        const [command] = commands;
        if (command?.type !== "thread.turn.start") {
          throw new Error("Expected a nudge for the settled scheduled summary");
        }
        const { messageId, inputOrigin, text } = command.message;
        expect(messageId).toBe(`response-request-nudge:${ASSISTANT_MSG_ID}`);
        expect(inputOrigin).toBe("agent-loop");
        expect(automaticMessageChip({ id: messageId, text })).toEqual({
          kind: "response-request-nudge",
          label: "Suggested user card",
        });
        expect(text).toContain('("- Billing notice: Check your subscription settings.")');
        expect(text).not.toContain("The archive is up to date.");

        // Replay settlement after the nudge has appeared in the snapshot.
        expect(
          yield* runScenario({
            shell,
            messages: [...messages, makeUserMessage(text, { id: messageId, inputOrigin })],
            events,
          }),
        ).toHaveLength(0);
      }),
    );
  }

  it.effect("does not interrupt a running turn before it settles", () =>
    Effect.gen(function* () {
      const commands = yield* runScenario({
        shell: makeRunningShell(),
        messages: [
          makeUserMessage("Should we deploy?"),
          makeAssistantMessage("Want me to deploy Option 1 or Option 2?"),
        ],
        events: [makeMessageSentEvent()],
      });
      expect(commands).toHaveLength(0);
    }),
  );

  it.effect("nudges interrupted turns only when the assistant signed off with AGENT_STOP", () =>
    Effect.gen(function* () {
      const interruptedShell = makeShell({
        interactionMode: "agent",
        session: { ...makeShell().session!, status: "interrupted" },
        latestTurn: { ...makeShell().latestTurn!, state: "interrupted" },
      });

      // Manual Stop without AGENT_STOP must never nudge.
      expect(
        yield* runScenario({
          shell: interruptedShell,
          messages: [
            makeUserMessage("Check drafts"),
            makeAssistantMessage("Should I post Option 1 or Option 2?"),
          ],
          events: [makeSessionSetEvent("interrupted")],
        }),
      ).toHaveLength(0);

      // Explicit AGENT_STOP signoff does nudge.
      const [command] = yield* runScenario({
        shell: interruptedShell,
        messages: [
          makeUserMessage("Check drafts"),
          makeAssistantMessage("Should I post Option 1 or Option 2?\n\nAGENT_STOP"),
        ],
        events: [makeSessionSetEvent("interrupted")],
      });
      expect(command?.type).toBe("thread.turn.start");
    }),
  );

  it.effect(
    "never nudges a turn that was already triggered by a nudge or housekeeping prompt",
    () =>
      Effect.gen(function* () {
        const nudgeTurnCommands = yield* runScenario({
          shell: makeShell(),
          messages: [
            makeUserMessage("Original question"),
            makeAssistantMessage("Want me to send it?", {
              id: MessageId.make("assistant:prev"),
              turnId: TurnId.make("turn-0"),
            }),
            makeUserMessage("Solla auto-detected...", {
              id: responseRequestNudgeMessageId("assistant:prev"),
            }),
            makeAssistantMessage(
              "Dismissing — let me know if you want me to change anything else?",
            ),
          ],
          events: [makeSessionSetEvent("ready")],
        });
        expect(nudgeTurnCommands).toHaveLength(0);

        const cleanupIds = browserTabCleanupIds({
          threadId: THREAD_ID,
          completedTurnId: "turn-0",
        });
        const cleanupTurnCommands = yield* runScenario({
          shell: makeShell(),
          messages: [
            makeUserMessage("Browser tab cleanup", { id: cleanupIds.messageId }),
            makeAssistantMessage("Should I keep this tab open?"),
          ],
          events: [makeSessionSetEvent("ready")],
        });
        expect(cleanupTurnCommands).toHaveLength(0);
      }),
  );

  it.effect("skips when the turn already raised a structured user-input or approval card", () =>
    Effect.gen(function* () {
      const commands = yield* runScenario({
        shell: makeShell(),
        messages: [
          makeUserMessage("Send the update"),
          makeAssistantMessage("Which option do you want me to send?"),
        ],
        activities: [
          {
            id: EventId.make("act-1"),
            tone: "approval",
            kind: "user-input.requested",
            summary: "Question asked",
            payload: { requestId: ApprovalRequestId.make("ask-1") },
            turnId: TURN_ID,
            createdAt: NOW,
          },
        ],
        events: [makeSessionSetEvent("ready")],
      });
      expect(commands).toHaveLength(0);
    }),
  );

  it.effect(
    "skips duplicate nudges, legacy response-approval cards, pending decisions, auth errors, user replies, and stale messages",
    () =>
      Effect.gen(function* () {
        const messages = [
          makeUserMessage("Check drafts"),
          makeAssistantMessage("Should I post Option 1 or Option 2?"),
        ];

        // Already nudged for this assistant message.
        expect(
          yield* runScenario({
            shell: makeShell(),
            messages: [
              ...messages,
              makeUserMessage("Solla auto-detected...", {
                id: responseRequestNudgeMessageId(ASSISTANT_MSG_ID),
              }),
            ],
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        // Legacy response-approval or sign-in activity already exists.
        expect(
          yield* runScenario({
            shell: makeShell(),
            messages,
            activities: [
              {
                id: EventId.make("legacy-1"),
                tone: "approval",
                kind: "user-input.resolved",
                summary: "Resolved",
                payload: { requestId: responseApprovalRequestId(ASSISTANT_MSG_ID) },
                turnId: null,
                createdAt: NOW,
              },
            ],
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        expect(
          yield* runScenario({
            shell: makeShell(),
            messages: [makeUserMessage("Check"), makeAssistantMessage("Please sign in to Acme.")],
            activities: [
              {
                id: EventId.make("legacy-signin"),
                tone: "approval",
                kind: "user-input.resolved",
                summary: "Resolved",
                payload: {
                  requestId: `${CREDENTIAL_REQUEST_ID_PREFIX}response:${ASSISTANT_MSG_ID}`,
                },
                turnId: null,
                createdAt: NOW,
              },
            ],
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        // Thread already waiting on a pending user input.
        expect(
          yield* runScenario({
            shell: makeShell({ hasPendingUserInput: true }),
            messages,
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        // Real user reply already arrived after the assistant message.
        expect(
          yield* runScenario({
            shell: makeShell(),
            messages: [
              ...messages,
              makeUserMessage("Go with Option 2", { id: MessageId.make("user:reply-2") }),
            ],
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        // Provider authentication failure must never nudge.
        expect(
          yield* runScenario({
            shell: makeShell(),
            messages: [
              makeUserMessage("Run"),
              makeAssistantMessage("Not logged in · Please run /login. Should I retry?"),
            ],
            events: [makeSessionSetEvent("ready")],
          }),
        ).toHaveLength(0);

        // Stale historical status refresh (>10m after message updatedAt) must never nudge.
        expect(
          yield* runScenario({
            shell: makeShell(),
            messages: [
              makeUserMessage("Check"),
              makeAssistantMessage("Should I post Option 1?", {
                updatedAt: "2026-11-25T17:00:00.000Z",
              }),
            ],
            events: [makeSessionSetEvent("ready", NOW)],
          }),
        ).toHaveLength(0);
      }),
  );
});
