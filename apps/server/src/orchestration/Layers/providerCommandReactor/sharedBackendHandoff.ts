import { isSharedCursor } from "../../../provider/Layers/sharedConversationProtocol.ts";
import {
  CommandId,
  MessageId,
  type ProviderSession,
  type ProviderSharedTurnState,
  type ServerSettings,
} from "@t3tools/contracts";
import { backgroundHeldMessageId } from "@t3tools/shared/heldMessages";
import { assignableProvider } from "@t3tools/shared/providerDriver";
import { sharedProviderSelection } from "@t3tools/shared/serverSettings";
import { SHARED_BACKEND_UPDATE, STANDARD_BACKEND_UPDATE } from "@t3tools/shared/settingsPrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { ProviderCommandReactorBase } from "./reactorBase.ts";

const settingsChanged = (before: ServerSettings, after: ServerSettings) =>
  before.chatMode !== after.chatMode ||
  (after.chatMode === "shared-backend" &&
    !Equal.equals(before.sharedBackend.providerSelections, after.sharedBackend.providerSelections));

/** One host owns the transition, even when several clients have the chat open. */
export const followSharedBackend = Effect.fn("followSharedBackend")(function* (
  ctx: ProviderCommandReactorBase,
) {
  const changes = yield* ctx.serverSettingsService.subscribeChanges;
  let previous = yield* ctx.serverSettingsService.getSettings.pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const move = Effect.fn("moveSharedTurn")(function* (
    session: ProviderSession,
    before: ServerSettings,
    after: ServerSettings,
  ) {
    const { threadId, activeTurnId } = session;
    if (session.status !== "running" || !activeTurnId) return;
    const shell = Option.getOrUndefined(
      yield* ctx.projectionSnapshotQuery.getThreadShellById(threadId),
    );
    if (
      !shell ||
      shell.archivedAt ||
      shell.snoozedUntil ||
      shell.settledOverride === "settled" ||
      shell.session?.status !== "running" ||
      shell.session.activeTurnId !== activeTurnId
    )
      return;

    const assigned = ctx.threadModelSelections.get(threadId) ?? shell.modelSelection;
    const providers = yield* ctx.providerRegistry.getProviders;
    const old = sharedProviderSelection(before, assigned.instanceId, providers);
    const shared = sharedProviderSelection(after, assigned.instanceId, providers);
    if (before.chatMode === after.chatMode && Equal.equals(old, shared)) return;
    const target = shared ?? assigned;
    const provider = providers.find((entry) => entry.instanceId === target.instanceId);
    const report = (state: ProviderSharedTurnState) =>
      ctx.reportSharedTurn(threadId, activeTurnId, state);
    if (
      (after.chatMode === "shared-backend" && !shared) ||
      !provider ||
      !assignableProvider(provider) ||
      !provider.models.some((model) => model.slug === target.model)
    )
      return yield* report("unavailable");
    const current = ctx.providerSessionModelSelections.get(threadId)?.selection ?? old ?? assigned;
    if (
      (session.providerInstanceId ?? current.instanceId) === target.instanceId &&
      isSharedCursor(session.resumeCursor) === !!shared &&
      ctx.modelSelectionsEqual(current, target)
    ) {
      return yield* report(shared ? "active" : "standard");
    }
    if (!(yield* ctx.checkModelPolicy(threadId, target).pipe(Effect.isSuccess))) {
      return yield* report("restricted");
    }
    if (shell.hasPendingApprovals || shell.hasPendingUserInput || shell.hasActionableProposedPlan) {
      return yield* report("input");
    }

    const background =
      (shell.backgroundTasks?.count ?? 0) > 0 || (session.activeBackgroundTaskCount ?? 0) > 0;
    const id = yield* ctx.serverEventId();
    const messageId = MessageId.make(
      background ? backgroundHeldMessageId(id, "replace-session") : id,
    );
    const latest = yield* ctx.serverSettingsService.getSettings;
    if (
      latest.chatMode !== after.chatMode ||
      !Equal.equals(shared, sharedProviderSelection(latest, assigned.instanceId, providers))
    )
      return;
    yield* report(background ? "background" : shared ? "switching" : "restoring");
    // The normal provider-switch path owns interrupt, handoff context and recovery.
    // Omitting modelSelection keeps the temporary settings out of thread metadata.
    yield* ctx.orchestrationEngine
      .dispatch({
        type: "thread.turn.start",
        // Multiple edits during one interruption require only one continuation.
        commandId: CommandId.make(
          `server:shared-backend-switch:${encodeURIComponent(threadId)}:${encodeURIComponent(activeTurnId)}`,
        ),
        threadId,
        expectedActiveTurnId: activeTurnId,
        message: {
          messageId,
          role: "user",
          text: shared ? SHARED_BACKEND_UPDATE : STANDARD_BACKEND_UPDATE,
          attachments: [],
        },
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        createdAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)),
      })
      .pipe(Effect.tapError(() => report("failed")));
  });
  const transition = Effect.fn("transitionSharedBackend")(function* (after: ServerSettings) {
    const before = previous;
    previous = after;
    if (!before || !settingsChanged(before, after)) return;
    const sessions = yield* ctx.providerService.listSessions();
    yield* Effect.forEach(
      sessions,
      (session) =>
        move(session, before, after).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Shared Backend handoff skipped", { cause: Cause.pretty(cause) }),
          ),
        ),
      { concurrency: 4, discard: true },
    );
  });
  yield* Stream.runForEach(changes, (next) =>
    transition(next).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Shared Backend transition failed", { cause: Cause.pretty(cause) }),
      ),
    ),
  ).pipe(Effect.forkScoped);
});
