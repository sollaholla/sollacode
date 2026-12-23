import { expect, it, vi } from "@effect/vitest";
import {
  ApprovalRequestId,
  EnvironmentId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type IsoDateTime,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerSettingsService } from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { handleActionApproval } from "./handlers.ts";
import * as ActionApprovalBroker from "./ActionApprovalBroker.ts";
import * as ActionApprovalPrompt from "./prompt.ts";
import type { ActionApprovalInput } from "./types.ts";

const threadId = ThreadId.make("thread-action-approval");
const requestId = ApprovalRequestId.make("action-approval:test-request");
const activeTurnId = TurnId.make("turn-action-approval");
const createdAt = "2026-08-21T12:00:00.000Z" as IsoDateTime;
const input: ActionApprovalInput = {
  actionKind: "send_email",
  summary: "Send email to pat@example.com",
  preview: "To: pat@example.com\nSubject: Status\n\nThe work is complete.",
};
const makeThread = (
  interactionMode: "default" | "plan" | "agent",
  liveTurnId: TurnId | null = null,
  runtimeMode: OrchestrationThreadShell["runtimeMode"] = "approval-required",
): OrchestrationThreadShell => ({
  id: threadId,
  projectId: ProjectId.make("project-action-approval"),
  title: "Action approval",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
  runtimeMode,
  interactionMode,
  branch: "main",
  worktreePath: null,
  latestTurn: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session:
    liveTurnId === null
      ? null
      : {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "full-access",
          activeTurnId: liveTurnId,
          lastError: null,
          updatedAt: createdAt,
        },
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
});

const invocation = (
  capabilities = new Set<McpInvocationContext.McpCapability>(["collaboration"]),
  askingThreadId: ThreadId = threadId,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-action-approval"),
  threadId: askingThreadId,
  providerSessionId: "provider-session-action-approval",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities,
  issuedAt: 1,
});

/** Who started the turn asking for approval; `null` means the person did. */
type TurnStarter =
  | { readonly kind: "delegation" }
  | { readonly kind: "chat"; readonly senderThreadId: ThreadId }
  | null;

const run = (
  interactionMode: "default" | "plan" | "agent",
  outcome: ActionApprovalPrompt.ActionApprovalPromptOutcome = { status: "pending", requestId },
  capabilities?: Set<McpInvocationContext.McpCapability>,
  startedBy: TurnStarter = null,
  liveTurnId: TurnId | null = null,
  agentModeAnswers = true,
  runtimeMode: OrchestrationThreadShell["runtimeMode"] = "approval-required",
  askingThreadId: ThreadId = threadId,
) => {
  const request = vi.fn(
    (_input: ActionApprovalInput, scope: ActionApprovalPrompt.ActionApprovalPromptScope) =>
      (outcome.status === "pending"
        ? (scope.beforeShown?.(outcome.requestId) ?? Effect.void)
        : Effect.void
      ).pipe(Effect.as(outcome)),
  );
  const getThreadShellById = vi.fn(() =>
    Effect.succeed(Option.some(makeThread(interactionMode, liveTurnId, runtimeMode))),
  );
  const openByFingerprint = new Map<string, typeof requestId>();
  const effect = handleActionApproval(input).pipe(
    Effect.provideService(
      McpInvocationContext.McpInvocationContext,
      invocation(capabilities, askingThreadId),
    ),
    Effect.provideService(
      ProjectionSnapshotQuery,
      ProjectionSnapshotQuery.of({
        getThreadShellById,
        getTurnTrigger: () =>
          Effect.succeed(
            Option.some({
              senderThreadId: startedBy?.kind === "chat" ? startedBy.senderThreadId : null,
              delegationId:
                startedBy?.kind === "delegation" ? ("delegation-action-approval" as never) : null,
            }),
          ),
      } as never),
    ),
    Effect.provideService(
      ActionApprovalPrompt.ActionApprovalPrompt,
      ActionApprovalPrompt.ActionApprovalPrompt.of({ request }),
    ),
    Effect.provideService(
      ActionApprovalBroker.ActionApprovalBroker,
      ActionApprovalBroker.ActionApprovalBroker.of({
        register: () => Effect.die("unused"),
        resolve: () => Effect.succeed("not_owned" as const),
        retire: () => Effect.void,
        rememberOpen: ({ requestId: remembered, fingerprint }) =>
          Effect.sync(() => {
            openByFingerprint.set(fingerprint, remembered);
          }),
        findOpen: ({ fingerprint }) => Effect.succeed(openByFingerprint.get(fingerprint) ?? null),
        wasApproved: () => Effect.succeed(false),
        claimNudge: () => Effect.succeed(true),
        clearNudge: () => Effect.void,
      }),
    ),
    Effect.provide(ServerSettingsService.layerTest({ agentModeAnswers })),
  );
  return { effect, request, getThreadShellById, openByFingerprint };
};

/**
 * Runs requests against the real broker, as from a chat whose work another
 * chat started at `work.startedAt` (mutable between calls).
 */
const runWithBroker = (work: { startedAt: string }) => {
  let nextRequest = 0;
  const request = vi.fn(
    (_input: ActionApprovalInput, scope: ActionApprovalPrompt.ActionApprovalPromptScope) => {
      const requestId = ApprovalRequestId.make(`action-approval:request-${++nextRequest}`);
      return (scope.beforeShown?.(requestId) ?? Effect.void).pipe(
        Effect.as({ status: "pending" as const, requestId }),
      );
    },
  );
  const handle = handleActionApproval(input).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
    Effect.provideService(
      ProjectionSnapshotQuery,
      ProjectionSnapshotQuery.of({
        getThreadShellById: () => Effect.succeed(Option.some(makeThread("default"))),
        getTurnTrigger: () =>
          Effect.sync(() =>
            Option.some({
              senderThreadId: ThreadId.make("thread-asking-chat"),
              delegationId: null,
              workStartedAt: work.startedAt,
            }),
          ),
      } as never),
    ),
    Effect.provideService(
      ActionApprovalPrompt.ActionApprovalPrompt,
      ActionApprovalPrompt.ActionApprovalPrompt.of({ request }),
    ),
    Effect.provide(ServerSettingsService.layerTest()),
  );
  return { handle, request };
};

it.effect("returns a durable pending request in normal interaction mode", () => {
  const harness = run("default");
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({
      status: "pending",
      approvalMode: "user",
      requestId,
      message: expect.stringContaining("AGENT_STOP"),
    });
    expect(harness.request).toHaveBeenCalledWith(
      input,
      expect.objectContaining({ threadId, turnId: null }),
    );
  });
});

it.effect("passes the live turn so requesting approval can interrupt it", () => {
  const harness = run("default", { status: "pending", requestId }, undefined, null, activeTurnId);
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({ status: "pending", requestId });
    expect(harness.request).toHaveBeenCalledWith(
      input,
      expect.objectContaining({ threadId, turnId: activeTurnId }),
    );
  });
});

it.effect("auto-approves in Full access in any mode, even another chat's turn", () =>
  Effect.gen(function* () {
    for (const mode of ["default", "plan", "agent"] as const) {
      const harness = run(
        mode,
        { status: "pending", requestId },
        undefined,
        { kind: "chat", senderThreadId: ThreadId.make("thread-asking-chat") },
        null,
        false,
        "full-access",
      );
      expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "full-access" });
      expect(harness.request).not.toHaveBeenCalled();
    }
  }),
);

it.effect("still asks outside Full access when Agent mode is off", () => {
  const harness = run(
    "default",
    { status: "pending", requestId },
    undefined,
    null,
    null,
    true,
    "auto-accept-edits",
  );
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({ status: "pending", approvalMode: "user" });
    expect(harness.request).toHaveBeenCalledTimes(1);
  });
});

it.effect("auto-approves in agent mode without opening a prompt", () => {
  const harness = run("agent");
  return Effect.gen(function* () {
    expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "agent" });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

it.effect("asks the owner for a Vibe Builder, Reviewer or Advisor in any access or mode", () =>
  Effect.gen(function* () {
    for (const vibeThread of [
      ThreadId.make("vibe-item:item-1:abcd"),
      ThreadId.make("vibe-review:item-1"),
      ThreadId.make("vibe-advisor:item-1"),
    ]) {
      // Vibe always runs these chats in Full access and Agent mode.
      for (const runtimeMode of [
        "full-access",
        "auto-accept-edits",
        "approval-required",
      ] as const) {
        for (const mode of ["agent", "default"] as const) {
          const harness = run(
            mode,
            { status: "pending", requestId },
            undefined,
            null,
            null,
            true,
            runtimeMode,
            vibeThread,
          );
          expect(yield* harness.effect).toMatchObject({
            status: "pending",
            approvalMode: "user",
            requestId,
          });
          expect(harness.request).toHaveBeenCalledWith(
            input,
            expect.objectContaining({ threadId: vibeThread, turnId: null }),
          );
        }
      }
    }
  }),
);

it.effect("keeps Full access approval for Vibe Release and Deploy chats", () =>
  Effect.gen(function* () {
    for (const vibeThread of [
      ThreadId.make("vibe-release:item-1"),
      ThreadId.make("vibe-deploy:release-1"),
    ]) {
      const harness = run(
        "agent",
        { status: "pending", requestId },
        undefined,
        null,
        null,
        true,
        "full-access",
        vibeThread,
      );
      expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "full-access" });
      expect(harness.request).not.toHaveBeenCalled();
    }
  }),
);

it.effect("asks the person in agent mode while Agent mode answers are off", () => {
  const harness = run("agent", { status: "pending", requestId }, undefined, null, null, false);
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({
      status: "pending",
      approvalMode: "user",
      requestId,
    });
    expect(harness.request).toHaveBeenCalledTimes(1);
  });
});

it.effect("auto-approves delegated work in agent mode without opening a prompt", () => {
  const harness = run("agent", { status: "pending", requestId }, undefined, {
    kind: "delegation",
  });
  return Effect.gen(function* () {
    expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "agent" });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

it.effect("auto-approves a turn another chat's message started in agent mode", () => {
  const harness = run("agent", { status: "pending", requestId }, undefined, {
    kind: "chat",
    senderThreadId: ThreadId.make("thread-asking-chat"),
  });
  return Effect.gen(function* () {
    expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "agent" });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

it.effect("asks the person for delegated work outside agent mode", () => {
  const harness = run("default", { status: "pending", requestId }, undefined, {
    kind: "delegation",
  });
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({
      status: "pending",
      approvalMode: "user",
      requestId,
    });
    expect(harness.request).toHaveBeenCalledOnce();
  });
});

it.effect("auto-approves an agent-mode turn the orchestrator started for the person", () => {
  const harness = run("agent", { status: "pending", requestId }, undefined, {
    kind: "chat",
    senderThreadId: ORCHESTRATOR_THREAD_ID,
  });
  return Effect.gen(function* () {
    expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "agent" });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

it.effect("reuses the open pending request instead of creating a duplicate card", () => {
  const harness = run("default");
  return Effect.gen(function* () {
    expect(yield* harness.effect).toMatchObject({ status: "pending", requestId });
    expect(yield* harness.effect).toMatchObject({
      status: "pending",
      requestId,
      message: expect.stringContaining("already waiting"),
    });
    expect(harness.request).toHaveBeenCalledOnce();
  });
});

it.effect(
  "does not ask twice for a proposal the person just approved, but asks for a repeat",
  () => {
    const work = { startedAt: "2026-08-21T12:00:00.000Z" };
    const harness = runWithBroker(work);
    return Effect.gen(function* () {
      const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
      const firstRequestId = ApprovalRequestId.make("action-approval:request-1");
      expect(yield* harness.handle).toMatchObject({ status: "pending", requestId: firstRequestId });
      yield* broker.resolve({
        threadId,
        requestId: firstRequestId,
        answers: { t3_action_approval: "Approve" },
      });

      // The answer turn carries on the work that asked, so the same proposal is approved.
      expect(yield* harness.handle).toMatchObject({ status: "approved", approvalMode: "user" });
      expect(harness.request).toHaveBeenCalledOnce();

      // Once: doing the same thing again in that work asks the person again.
      expect(yield* harness.handle).toMatchObject({ status: "pending", approvalMode: "user" });
      expect(harness.request).toHaveBeenCalledTimes(2);

      // New work asks again too, even for the identical proposal.
      const secondRequestId = ApprovalRequestId.make("action-approval:request-2");
      yield* broker.resolve({
        threadId,
        requestId: secondRequestId,
        answers: { t3_action_approval: "Approve" },
      });
      work.startedAt = "2026-08-21T12:05:00.000Z";
      expect(yield* harness.handle).toMatchObject({ status: "pending", approvalMode: "user" });
      expect(harness.request).toHaveBeenCalledTimes(3);
    }).pipe(Effect.provide(ActionApprovalBroker.layer));
  },
);

it.effect("asks again after the person answered with corrections", () => {
  const harness = runWithBroker({ startedAt: "2026-08-21T12:00:00.000Z" });
  return Effect.gen(function* () {
    const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
    const firstRequestId = ApprovalRequestId.make("action-approval:request-1");
    expect(yield* harness.handle).toMatchObject({ status: "pending", requestId: firstRequestId });
    yield* broker.resolve({
      threadId,
      requestId: firstRequestId,
      answers: { t3_action_approval: "Send it to Sam instead." },
    });

    // The first card is answered, so this is a new card rather than "already waiting".
    expect(yield* harness.handle).toEqual({
      status: "pending",
      approvalMode: "user",
      requestId: ApprovalRequestId.make("action-approval:request-2"),
      message: expect.not.stringContaining("already waiting"),
    });
    expect(harness.request).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(ActionApprovalBroker.layer));
});

it.effect("does not treat an unrelated agent-mode turn as delegated", () => {
  const harness = run("agent", { status: "pending", requestId }, undefined, null);
  return Effect.gen(function* () {
    expect(yield* harness.effect).toEqual({ status: "approved", approvalMode: "agent" });
    expect(harness.request).not.toHaveBeenCalled();
  });
});

it.effect("reports unsupported elicitation without implying approval", () =>
  Effect.gen(function* () {
    expect(yield* run("default", { status: "unsupported" }).effect).toEqual({
      status: "approval_unavailable",
      approvalMode: "none",
    });
  }),
);

it.effect("rejects a credential without collaboration-bound thread access", () => {
  const harness = run("default", { status: "pending", requestId }, new Set(["history"]));
  return Effect.gen(function* () {
    const error = yield* Effect.flip(harness.effect);
    expect(error._tag).toBe("ActionApprovalCapabilityUnavailableError");
    expect(harness.getThreadShellById).not.toHaveBeenCalled();
    expect(harness.request).not.toHaveBeenCalled();
  });
});
