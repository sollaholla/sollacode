// @effect-diagnostics preferSchemaOverJson:off - Focused shared-mode protocol envelope assertions.
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  SOLLA_MCP_SERVER_INSTRUCTIONS,
  SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS,
  buildSollaMcpServerInstructions,
  buildSollaProviderInitializationPrompt,
  buildSollaTerminalMcpServerInstructions,
} from "../../mcp/McpServerInstructions.ts";
import { buildProviderHandoffTurnInput } from "../../orchestration/ProviderHandoff.ts";
import { contextRecoveryReminder } from "../contextRecovery.ts";
import { SHARED_CHAT_POLICY, buildSharedChatPolicy } from "../sharedChatPolicy.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRequestError, type ProviderAdapterError } from "../Errors.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { sharedProtocolPolicyVersion } from "./sharedConversationProtocol.ts";

interface SentHostPrompt {
  readonly threadId: ThreadId;
  readonly rawInput: string;
  readonly parsed: Record<string, unknown>;
}

function makeFakeNativeAdapter() {
  const provider = ProviderDriverKind.make("codex");
  const events = Queue.unbounded<ProviderRuntimeEvent>().pipe(Effect.runSync);
  const sentPrompts: SentHostPrompt[] = [];
  let turnCounter = 0;
  let sessionCounter = 0;
  let eventCounter = 0;
  let activeHostTurnId: TurnId | undefined;
  let failNextSend = false;

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
    },
    startSession: (input) =>
      Effect.sync((): ProviderSession => {
        sessionCounter += 1;
        return {
          provider,
          providerInstanceId: ProviderInstanceId.make("codex"),
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          createdAt: "2026-12-19T12:00:00.000Z",
          updatedAt: "2026-12-19T12:00:00.000Z",
        };
      }),
    sendTurn: (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        if (failNextSend) {
          failNextSend = false;
          return yield* new ProviderAdapterRequestError({
            provider,
            method: "sendTurn",
            detail: "simulated transient disconnect",
          });
        }
        turnCounter += 1;
        const turnId = TurnId.make(`host-turn-${turnCounter}`);
        activeHostTurnId = turnId;
        const rawInput = input.input ?? "";
        const parsed = JSON.parse(rawInput) as Record<string, unknown>;
        sentPrompts.push({ threadId: input.threadId, rawInput, parsed });
        return { threadId: input.threadId, turnId };
      }),
    interruptTurn: () => Effect.void,
    respondToRequest: () => Effect.void,
    respondToUserInput: () => Effect.void,
    stopSession: () => Effect.void,
    listSessions: () => Effect.succeed([]),
    hasSession: () => Effect.succeed(false),
    readThread: () => Effect.die("unused"),
    rollbackThread: () => Effect.die("unused"),
    stopAll: () => Effect.void,
    streamEvents: Stream.fromQueue(events),
  };

  const emitHostReply = (
    hostId: ThreadId,
    lines: ReadonlyArray<Record<string, unknown>>,
    completeTurn = true,
  ) =>
    Effect.gen(function* () {
      const text = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
      eventCounter += 1;
      yield* Queue.offer(events, {
        type: "content.delta",
        eventId: EventId.make(`evt-d-${eventCounter}`),
        provider,
        providerInstanceId: ProviderInstanceId.make("codex"),
        createdAt: "2026-12-19T12:00:01.000Z",
        threadId: hostId,
        turnId: activeHostTurnId,
        payload: { streamKind: "assistant_text", delta: text },
      });
      if (completeTurn) {
        eventCounter += 1;
        yield* Queue.offer(events, {
          type: "turn.completed",
          eventId: EventId.make(`evt-c-${eventCounter}`),
          provider,
          providerInstanceId: ProviderInstanceId.make("codex"),
          createdAt: "2026-12-19T12:00:02.000Z",
          threadId: hostId,
          turnId: activeHostTurnId,
          payload: { state: "completed" },
        });
      }
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
    });

  return {
    adapter,
    sentPrompts,
    emitHostReply,
    getSessionCount: () => sessionCounter,
    failNextSendOnce: () => {
      failNextSend = true;
    },
  };
}

// Shared mode must never leave ordinary board items paused or outside auto-dequeue.
function assertOrdinaryItemsStayQueued(text: string) {
  assert.include(
    text,
    "Leave ordinary items' schedule unset; never pause them or auto-dequeue for shared mode.",
  );
  assert.include(text, "owner approvals, human signoff, release/external-action gates");
}

function assertDirectWorkAndBoundaryPolicy(text: string) {
  // Retains strict shared-mode bans and authorized workspace_consult boundaries.
  assert.include(text, "never spawn subagents, delegate to them or open chats");
  assert.include(
    text,
    "Authorized vibe_board work and automatic Builder/Reviewer/Advisor runs are exempt.",
  );
  assertOrdinaryItemsStayQueued(text);
  assert.include(
    text,
    "If explicitly authorized, use workspace_consult with an existing threadId (never projectId)",
  );
  assert.include(text, "handoffs or independent reviews");

  // Direct execution for both review audits (copy/media example) and non-review delegated tasks.
  assert.match(text, /copy\/media audits/i);
  assert.match(text, /investigation/i);
  assert.match(text, /testing/i);
  assert.match(text, /scope, checks and deliverables/i);
  assert.match(text, /never stop over spawning/i);

  // Fresh self-review pass, honesty, in-scope fix + recheck, never claim another agent participated.
  assert.match(text, /fresh pass/i);
  assert.match(text, /self-review/i);
  assert.match(text, /never claim another agent participated/i);
  assert.match(text, /fix in-scope issues and recheck/i);

  // Preserves isolation, owner approvals, separate human signoff, and external-action gates.
  assert.match(text, /isolation/i);
  assert.match(text, /owner approvals/i);
  assert.match(text, /human signoff/i);
  assert.match(text, /external-action gates/i);
}

describe("Shared mode direct subagent-work policy", () => {
  it("encodes direct execution, fresh self-review, and approval/isolation boundaries in shared-mode prompts while keeping standard-mode prompts free of shared-mode directives", () => {
    assertDirectWorkAndBoundaryPolicy(SHARED_CHAT_POLICY);
    assertDirectWorkAndBoundaryPolicy(buildSharedChatPolicy(0));
    assertDirectWorkAndBoundaryPolicy(buildSollaMcpServerInstructions({ maxSubagents: 0 }));
    assertDirectWorkAndBoundaryPolicy(buildSollaTerminalMcpServerInstructions({ maxSubagents: 0 }));

    // Limit > 0 permits bounded subagent concurrency while preserving shared-mode isolation/board rules.
    const limitedPolicy = buildSharedChatPolicy(4);
    assert.notInclude(limitedPolicy, "never spawn subagents");
    assert.include(limitedPolicy, "up to 4 total active agents including yourself");
    assert.include(limitedPolicy, "at most 3 concurrent subagents");
    assert.include(limitedPolicy, "Shared Backend subagent limit");
    assert.include(
      limitedPolicy,
      "authorized vibe_board work and automatic Builder/Reviewer/Advisor runs are exempt.",
    );
    assertOrdinaryItemsStayQueued(limitedPolicy);
    assert.include(
      limitedPolicy,
      "If explicitly authorized, use workspace_consult with an existing threadId (never projectId)",
    );
    assert.match(limitedPolicy, /isolation/i);
    assert.match(limitedPolicy, /owner approvals/i);
    assert.match(limitedPolicy, /human signoff/i);
    assert.match(limitedPolicy, /external-action gates/i);

    assert.notEqual(
      sharedProtocolPolicyVersion(undefined, 0),
      sharedProtocolPolicyVersion(undefined, 4),
    );
    assert.equal(
      sharedProtocolPolicyVersion(undefined, 0),
      sharedProtocolPolicyVersion(undefined, undefined),
    );

    // Standard-mode MCP instructions and initialization prompts MUST NOT contain shared-mode directives.
    for (const standardText of [
      SOLLA_MCP_SERVER_INSTRUCTIONS,
      SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS,
      buildSollaProviderInitializationPrompt({
        threadId: ThreadId.make("chat-normal"),
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        hasShellBridge: true,
        reason: "initial",
      }),
      buildSollaProviderInitializationPrompt({
        threadId: ThreadId.make("chat-normal"),
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        hasShellBridge: true,
        reason: "updated",
      }),
    ]) {
      assert.notInclude(standardText, "In shared mode");
      assert.notInclude(standardText, "never spawn subagents");
      assert.notInclude(standardText, "Shared Backend subagent limit");
    }

    // Shared-mode initialization prompts include the configured shared policy (0 vs > 0).
    const sharedInitOff = buildSollaProviderInitializationPrompt({
      threadId: ThreadId.make("chat-shared"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      hasShellBridge: true,
      reason: "initial",
      sharedMode: { maxSubagents: 0 },
    });
    assertDirectWorkAndBoundaryPolicy(sharedInitOff);
    const sharedInitLimited = buildSollaProviderInitializationPrompt({
      threadId: ThreadId.make("chat-shared"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      hasShellBridge: true,
      reason: "updated",
      sharedMode: { maxSubagents: 3 },
    });
    assert.include(sharedInitLimited, "up to 3 total active agents including yourself");
    assert.notInclude(sharedInitLimited, "never spawn subagents");

    // Non-shared workflow guidance remains intact without mentioning shared mode.
    assert.include(SOLLA_MCP_SERVER_INSTRUCTIONS, "project_chat start delegates without polling.");
    assert.notInclude(SOLLA_MCP_SERVER_INSTRUCTIONS.toLowerCase(), "shared mode");
    assert.include(SOLLA_MCP_SERVER_INSTRUCTIONS, "request_action_approval");
    assert.include(SOLLA_MCP_SERVER_INSTRUCTIONS, "present_ship_it");

    // Non-shared context recovery prompt does not impose shared-mode spawning bans.
    const nonSharedRecovery = contextRecoveryReminder("provider-handoff");
    assert.notInclude(nonSharedRecovery, "never spawn subagents");
    assert.notInclude(nonSharedRecovery, "In shared mode");
  });

  it.effect("refreshes the shared protocol when maxSubagents changes on a warm shared host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeFakeNativeAdapter();
        let maxSubagents = 0;
        const shared = yield* makeSharedConversation(
          fake.adapter,
          ProviderInstanceId.make("codex"),
          "/repo",
          Effect.succeed(true),
          undefined,
          { getMaxSubagents: () => maxSubagents },
        );
        yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

        const chat = ThreadId.make("chat-subagent-limit");
        yield* shared.startSession({
          threadId: chat,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
          cwd: "/repo/app",
        });

        const r1 = yield* shared.sendTurn({ threadId: chat, input: "Initial check." });
        assert.equal(fake.sentPrompts.length, 1);
        assertDirectWorkAndBoundaryPolicy(String(fake.sentPrompts[0]!.parsed.protocol));

        yield* fake.emitHostReply(
          fake.sentPrompts[0]!.threadId,
          [{ chatId: chat, requestId: r1.turnId, type: "working" }],
          false,
        );
        yield* Effect.yieldNow;

        maxSubagents = 4;
        yield* shared.sendTurn({ threadId: chat, input: "Now check with subagent limit 4." });
        assert.equal(fake.sentPrompts.length, 2);
        const bumped = fake.sentPrompts[1]!.parsed;
        assert.equal(bumped.protocolReason, "policy_or_tool_change");
        assert.include(String(bumped.protocol), "up to 4 total active agents including yourself");
        assert.notInclude(String(bumped.protocol), "never spawn subagents");
        assert.notEqual(bumped.policyVersion, fake.sentPrompts[0]!.parsed.policyVersion);
      }),
    ),
  );

  it.effect(
    "delivers updated policy on initial request, follow-up policy bump, compaction/resume recovery, and provider handoff on an already-warm host",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = makeFakeNativeAdapter();
          let policyRev = "v1";
          const shared = yield* makeSharedConversation(
            fake.adapter,
            ProviderInstanceId.make("codex"),
            "/repo",
            Effect.succeed(true),
            undefined,
            { policyDigest: () => policyRev },
          );
          // Drain stream so host event handler processes turn completions.
          yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

          const copyAuditChat = ThreadId.make("chat-launch-x-post");
          const testingChat = ThreadId.make("chat-ordinary-testing");
          const handoffChat = ThreadId.make("chat-handoff-target");

          yield* shared.startSession({
            threadId: copyAuditChat,
            provider: ProviderDriverKind.make("codex"),
            runtimeMode: "full-access",
            cwd: "/repo/launch",
          });
          yield* shared.startSession({
            threadId: testingChat,
            provider: ProviderDriverKind.make("codex"),
            runtimeMode: "full-access",
            cwd: "/repo/app",
          });
          yield* shared.startSession({
            threadId: handoffChat,
            provider: ProviderDriverKind.make("codex"),
            runtimeMode: "full-access",
            cwd: "/repo/handoff",
          });

          // 1. Initial delivery: separate Rule 3 copy and Rule 4 media audits example.
          const r1 = yield* shared.sendTurn({
            threadId: copyAuditChat,
            input:
              "Prepare the @AcmeEngine X post. Rule 3 requires a copy audit and Rule 4 requires a media audit before requesting owner approval to publish.",
          });
          assert.equal(fake.sentPrompts.length, 1);
          const initialPrompt = fake.sentPrompts[0]!;
          assert.equal(initialPrompt.parsed.type, "request");
          assertDirectWorkAndBoundaryPolicy(String(initialPrompt.parsed.protocol));
          assert.include(
            String(initialPrompt.parsed.protocol),
            "never disclose another chat's data",
          );

          // Confirm host saw initial policy (acknowledge working without completing turn yet).
          yield* fake.emitHostReply(
            initialPrompt.threadId,
            [{ chatId: copyAuditChat, requestId: r1.turnId, type: "working" }],
            false,
          );
          yield* Effect.yieldNow;

          // 2. Follow-up on the active chat: references confirmed policyVersion when unchanged,
          //    and reinstalls full protocol on policy bump.
          yield* shared.sendTurn({
            threadId: copyAuditChat,
            input: "Also check alt text for the attached launch screenshot during the media audit.",
          });
          assert.equal(fake.sentPrompts.length, 2);
          const steadyFollowUp = fake.sentPrompts[1]!;
          assert.equal(steadyFollowUp.parsed.type, "followUp");
          assert.isString(steadyFollowUp.parsed.protocolRef);
          assert.equal(steadyFollowUp.parsed.protocolRef, initialPrompt.parsed.policyVersion);

          policyRev = "v2-direct-subagent-update";
          yield* shared.sendTurn({
            threadId: copyAuditChat,
            input: "Proceed with both self-review passes, then ask for owner publish approval.",
          });
          assert.equal(fake.sentPrompts.length, 3);
          const bumpedFollowUp = fake.sentPrompts[2]!;
          assert.equal(bumpedFollowUp.parsed.type, "followUp");
          assert.equal(bumpedFollowUp.parsed.protocolReason, "policy_or_tool_change");
          assertDirectWorkAndBoundaryPolicy(String(bumpedFollowUp.parsed.protocol));

          // 3. Ordinary non-review delegated task (investigation/testing) + resume/recovery after compaction.
          const r2 = yield* shared.sendTurn({
            threadId: testingChat,
            input:
              "Skill says to delegate codebase investigation and test verification to a subagent; verify auth redirects.",
            compactBeforeSend: true,
          });
          assert.equal(fake.sentPrompts.length, 4);
          const compactedRequest = fake.sentPrompts[3]!;
          assert.equal(compactedRequest.parsed.protocolReason, "compaction");
          assertDirectWorkAndBoundaryPolicy(String(compactedRequest.parsed.protocol));

          // Simulate unconfirmed delivery on a follow-up followed by native turn completion -> missingReplies resume.
          fake.failNextSendOnce();
          const failedSend = yield* shared
            .sendTurn({
              threadId: testingChat,
              input: "Include edge-case redirect tests.",
            })
            .pipe(Effect.result);
          assert.equal(failedSend._tag, "Failure");

          // Complete the native host turn without closing copyAuditChat or testingChat -> triggers missingReplies resume.
          yield* fake.emitHostReply(initialPrompt.threadId, [], true);
          for (let i = 0; i < 10 && fake.sentPrompts.length < 5; i += 1) {
            yield* Effect.yieldNow;
          }
          assert.equal(fake.sentPrompts.length, 5);
          const resumeRecovery = fake.sentPrompts[4]!;
          assert.equal(resumeRecovery.parsed.type, "missingReplies");
          assert.equal(resumeRecovery.parsed.protocolReason, "unconfirmed_delivery");
          assertDirectWorkAndBoundaryPolicy(String(resumeRecovery.parsed.protocol));

          // Confirm recovery delivered on host so host is warm again.
          yield* fake.emitHostReply(
            initialPrompt.threadId,
            [
              {
                chatId: copyAuditChat,
                requestId: r1.turnId,
                type: "final",
                text: "Audits done; awaiting publish approval.\n\nAGENT_STOP",
              },
              {
                chatId: testingChat,
                requestId: r2.turnId,
                type: "final",
                text: "Investigation and tests complete.\n\nAGENT_STOP",
              },
            ],
            true,
          );
          for (let i = 0; i < 10; i += 1) yield* Effect.yieldNow;

          // 4. Provider handoff arriving on an ALREADY-WARM shared host MUST still reinstall full policy!
          const handoffEnvelope = buildProviderHandoffTurnInput({
            summary: JSON.stringify({
              version: 1,
              kind: "t3.provider-handoff",
              instruction: "Continue from bounded digest.",
            }),
            currentRequest:
              "Continue after provider handoff: finish the copy and media self-review passes.",
          });
          yield* shared.sendTurn({
            threadId: handoffChat,
            input: handoffEnvelope,
          });
          assert.equal(fake.sentPrompts.length, 6);
          const handoffPrompt = fake.sentPrompts[5]!;
          assert.equal(handoffPrompt.parsed.type, "request");
          assert.equal(handoffPrompt.parsed.protocolReason, "provider_or_model_switch");
          assertDirectWorkAndBoundaryPolicy(String(handoffPrompt.parsed.protocol));
        }),
      ),
  );
});
