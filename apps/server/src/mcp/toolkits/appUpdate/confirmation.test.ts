import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  ApprovalRequestId,
  type OrchestrationThreadShell,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_CHOICE,
  ACTION_APPROVAL_DENY_CHOICE,
  ACTION_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/actionApproval";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "../actionApproval/ActionApprovalBroker.ts";
import * as ActionApprovalPrompt from "../actionApproval/prompt.ts";
import type { ActionApprovalInput } from "../actionApproval/types.ts";
import * as DesktopAppUpdateConfirmation from "./confirmation.ts";
import type { DesktopAppUpdateInspection } from "./DesktopAppUpdater.ts";

const threadId = ThreadId.make("thread-install");
const turnId = TurnId.make("turn-install");

/** A Full access chat in the middle of a turn, with a real file to install. */
const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const artifactPath = `${yield* fs.makeTempDirectoryScoped()}/Solla-Code-0.1.96.zip`;
  yield* fs.writeFileString(artifactPath, "first build");
  const work = { startedAt: "2026-06-01T12:00:00.000Z" as string | undefined, found: true };
  const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
  const answer = (card: number, choice: string) =>
    broker.resolve({
      threadId,
      requestId: ApprovalRequestId.make(`action-approval:${card}`),
      answers: { [ACTION_APPROVAL_QUESTION_ID]: choice },
    });
  /** What happens the moment a card is on screen, before the call that raised it returns. */
  const screen = { onShown: (_card: number): Effect.Effect<unknown> => Effect.void };
  const request = vi.fn(
    (_input: ActionApprovalInput, scope: ActionApprovalPrompt.ActionApprovalPromptScope) =>
      Effect.gen(function* () {
        const card = request.mock.calls.length;
        const requestId = ApprovalRequestId.make(`action-approval:${card}`);
        if (scope.beforeShown !== undefined) yield* scope.beforeShown(requestId);
        yield* screen.onShown(card);
        return { status: "pending" as const, requestId };
      }),
  );
  const confirmation = yield* DesktopAppUpdateConfirmation.make.pipe(
    Effect.provideService(ActionApprovalPrompt.ActionApprovalPrompt, { request }),
    Effect.provideService(
      ProjectionSnapshotQuery,
      ProjectionSnapshotQuery.of({
        getThreadShellById: () =>
          Effect.succeed(
            work.found
              ? Option.some({
                  runtimeMode: "full-access",
                  interactionMode: "agent",
                  session: { activeTurnId: turnId },
                  latestTurn: null,
                } as unknown as OrchestrationThreadShell)
              : Option.none(),
          ),
        getTurnTrigger: () =>
          Effect.succeed(
            Option.some({
              senderThreadId: null,
              delegationId: null,
              ...(work.startedAt === undefined ? {} : { workStartedAt: work.startedAt }),
            }),
          ),
      } as never),
    ),
  );
  const inspection = {
    version: "0.1.96",
    artifactPath,
  } as DesktopAppUpdateInspection;
  return {
    fs,
    artifactPath,
    request,
    work,
    screen,
    ask: confirmation.confirm(inspection, threadId),
    answer,
  };
});

const provided = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    FileSystem.FileSystem | ActionApprovalBroker.ActionApprovalBroker | Scope.Scope
  >,
) => effect.pipe(Effect.provide(Layer.mergeAll(ActionApprovalBroker.layer, NodeServices.layer)));

it.effect("asks on a card in the chat, Full access included, and installs once per approval", () =>
  Effect.gen(function* () {
    const { artifactPath, request, ask, answer } = yield* setUp;
    expect(yield* ask).toBe("pending");
    expect(request).toHaveBeenCalledOnce();
    const [proposal, scope] = request.mock.calls[0]!;
    expect(proposal.summary).toBe("Install Solla Code 0.1.96");
    expect(proposal.preview).toContain(artifactPath);
    expect(scope).toMatchObject({ threadId, turnId });

    // Asking again while the card is open adds no second card.
    expect(yield* ask).toBe("pending");
    expect(request).toHaveBeenCalledOnce();

    yield* answer(1, ACTION_APPROVAL_CHOICE);
    expect(yield* ask).toBe("confirmed");
    expect(yield* ask).toBe("pending");
    expect(request).toHaveBeenCalledTimes(2);
  }).pipe(provided),
);

it.effect("counts an approval that arrives the moment the card shows, as Agent mode's does", () =>
  Effect.gen(function* () {
    const { request, screen, ask, answer } = yield* setUp;
    screen.onShown = (card) => answer(card, ACTION_APPROVAL_CHOICE);
    expect(yield* ask).toBe("pending");
    expect(yield* ask).toBe("confirmed");
    expect(request).toHaveBeenCalledOnce();
  }).pipe(provided),
);

it.effect("raises a new card after one that could not be shown", () =>
  Effect.gen(function* () {
    const { request, screen, ask } = yield* setUp;
    screen.onShown = () => Effect.die(new Error("the card was not saved"));
    yield* Effect.exit(ask);
    screen.onShown = () => Effect.void;
    expect(yield* ask).toBe("pending");
    expect(request).toHaveBeenCalledTimes(2);
  }).pipe(provided),
);

it.effect("does not install after Deny", () =>
  Effect.gen(function* () {
    const { ask, answer } = yield* setUp;
    yield* ask;
    yield* answer(1, ACTION_APPROVAL_DENY_CHOICE);
    expect(yield* ask).toBe("pending");
  }).pipe(provided),
);

it.effect("asks again when the file was rebuilt after the approval", () =>
  Effect.gen(function* () {
    const { fs, artifactPath, request, ask, answer } = yield* setUp;
    yield* ask;
    yield* answer(1, ACTION_APPROVAL_CHOICE);
    yield* fs.writeFileString(artifactPath, "a different second build");
    expect(yield* ask).toBe("pending");
    expect(request).toHaveBeenCalledTimes(2);
  }).pipe(provided),
);

it.effect("shows no card when an approval could not be remembered for the work", () =>
  Effect.gen(function* () {
    const { request, work, ask } = yield* setUp;
    work.startedAt = undefined;
    expect(yield* ask).toBe("unavailable");
    expect(request).not.toHaveBeenCalled();
  }).pipe(provided),
);

it.effect("reports a chat or file it cannot read instead of failing the call", () =>
  Effect.gen(function* () {
    const { fs, artifactPath, request, work, ask } = yield* setUp;
    work.found = false;
    expect(yield* ask).toBe("unavailable");
    work.found = true;
    yield* fs.remove(artifactPath);
    expect(yield* ask).toBe("unavailable");
    expect(request).not.toHaveBeenCalled();
  }).pipe(provided),
);
