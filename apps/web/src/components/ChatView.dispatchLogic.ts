import { isProviderDriverKind } from "@t3tools/shared/providerDriver";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ModelSelection,
  type ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
  type TurnId,
} from "@t3tools/contracts";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import type { ChatMessage, SessionPhase, Thread } from "../types";

export function threadHasStarted(thread: Thread | null | undefined): boolean {
  return Boolean(
    thread && (thread.latestTurn !== null || thread.messages.length > 0 || thread.session !== null),
  );
}

export function shouldCreateServerThreadForTerminalStart(input: {
  readonly isLocalDraftThread: boolean;
  readonly isServerThread: boolean;
}): boolean {
  return input.isLocalDraftThread && !input.isServerThread;
}

export function isThreadAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("already exists") && /thread/i.test(message);
}

export function resolveDraftThreadCreateModelSelection(input: {
  readonly composerModelSelection: ModelSelection | null | undefined;
  readonly projectDefaultModelSelection: ModelSelection | null | undefined;
}): ModelSelection | null {
  const composer = input.composerModelSelection;
  if (composer && composer.model.length > 0) {
    return composer;
  }
  const projectDefault = input.projectDefaultModelSelection;
  if (projectDefault && projectDefault.model.length > 0) {
    return projectDefault;
  }
  return null;
}

// Provider selection controls the next composer submission. A currently
// active turn keeps running on the provider that started it, but must not lock
// the picker: users can choose a different provider for their queued follow-up.
export function deriveLockedProvider(_input: {
  thread: Thread | null | undefined;
  selectedProvider: string | null;
  threadProvider: string | null;
}): ProviderDriverKind | null {
  return null;
}

/**
 * Resolve the provider that owns the live session, independently of the
 * composer's unlocked next-turn selection.
 *
 * A running turn may keep using Grok while the user changes the next provider.
 * Conversely, {@link deriveLockedProvider} deliberately always returns null so
 * the picker stays unlocked. Runtime controls such as Grok queue promotion must
 * therefore read the session owner rather than the picker lock.
 */
export function deriveActiveSessionProviderDriver(input: {
  readonly thread: Thread | null | undefined;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
}): ProviderDriverKind | null {
  const session = input.thread?.session;
  if (!session) return null;
  const configured = input.providers.find(
    (provider) => provider.instanceId === session.providerInstanceId,
  );
  if (configured) return configured.driver;
  return isProviderDriverKind(session.providerName) ? session.providerName : null;
}

export async function waitForStartedServerThread(
  threadRef: ScopedThreadRef,
  timeoutMs = 1_000,
): Promise<boolean> {
  const threadAtom = environmentThreadDetails.detailAtom(threadRef);
  const getThread = () => appAtomRegistry.get(threadAtom);
  const thread = getThread();

  if (threadHasStarted(thread)) {
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timeoutId: ReturnType<typeof globalThis.setTimeout> | null = null;
    const finish = (result: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutId !== null) {
        globalThis.clearTimeout(timeoutId);
      }
      unsubscribe();
      resolve(result);
    };

    const unsubscribe = appAtomRegistry.subscribe(threadAtom, (thread) => {
      if (!threadHasStarted(thread)) {
        return;
      }
      finish(true);
    });

    if (threadHasStarted(getThread())) {
      finish(true);
      return;
    }

    timeoutId = globalThis.setTimeout(() => {
      finish(false);
    }, timeoutMs);
  });
}

export interface LocalDispatchSnapshot {
  startedAt: string;
  preparingWorktree: boolean;
  latestUserMessageId: ChatMessage["id"] | null;
  latestTurnTurnId: TurnId | null;
  latestTurnRequestedAt: string | null;
  latestTurnStartedAt: string | null;
  latestTurnCompletedAt: string | null;
  sessionStatus: NonNullable<Thread["session"]>["status"] | null;
  sessionUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: { preparingWorktree?: boolean },
): LocalDispatchSnapshot {
  const latestTurn = activeThread?.latestTurn ?? null;
  const session = activeThread?.session ?? null;
  const latestUserMessage = activeThread?.messages.findLast((message) => message.role === "user");
  return {
    startedAt: new Date().toISOString(),
    preparingWorktree: Boolean(options?.preparingWorktree),
    latestUserMessageId: latestUserMessage?.id ?? null,
    latestTurnTurnId: latestTurn?.turnId ?? null,
    latestTurnRequestedAt: latestTurn?.requestedAt ?? null,
    latestTurnStartedAt: latestTurn?.startedAt ?? null,
    latestTurnCompletedAt: latestTurn?.completedAt ?? null,
    sessionStatus: session?.status ?? null,
    sessionUpdatedAt: session?.updatedAt ?? null,
  };
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestTurn: Thread["latestTurn"] | null;
  latestUserMessageId: ChatMessage["id"] | null;
  session: Thread["session"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }

  const latestTurn = input.latestTurn ?? null;
  const session = input.session ?? null;
  const latestUserMessageChanged =
    input.localDispatch.latestUserMessageId !== input.latestUserMessageId;
  if (latestUserMessageChanged) return true;
  const latestTurnChanged =
    input.localDispatch.latestTurnTurnId !== (latestTurn?.turnId ?? null) ||
    input.localDispatch.latestTurnRequestedAt !== (latestTurn?.requestedAt ?? null) ||
    input.localDispatch.latestTurnStartedAt !== (latestTurn?.startedAt ?? null) ||
    input.localDispatch.latestTurnCompletedAt !== (latestTurn?.completedAt ?? null);

  if (input.phase === "running") {
    // Steering adds a user message to the current running turn without
    // necessarily changing any of the turn timestamps. Treat that projected
    // message as the server acknowledgment so the composer does not remain
    // stuck in its local "Sending" state until the turn settles.
    if (latestUserMessageChanged) {
      return true;
    }
    if (!latestTurnChanged) {
      return false;
    }
    if (latestTurn?.startedAt === null || latestTurn === null) {
      return false;
    }
    if (
      session?.activeTurnId !== null &&
      session?.activeTurnId !== undefined &&
      latestTurn?.turnId !== session.activeTurnId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestTurnChanged ||
    input.localDispatch.sessionStatus !== (session?.status ?? null) ||
    input.localDispatch.sessionUpdatedAt !== (session?.updatedAt ?? null)
  );
}

/**
 * Whether opening a thread should put the caret in the composer.
 *
 * With a real keyboard this is pure convenience — the thread opens and you can
 * type. With an on-screen one it is not: a programmatic focus summons the
 * keyboard, which covers half the viewport and pushes the conversation you
 * just opened out of view, before you have said you want to write anything.
 * Opening a thread is navigation; typing is a separate decision the user makes
 * by tapping the composer.
 *
 * Keyed on the pointer being coarse, not on a phone-sized portrait viewport.
 * Every device with a soft keyboard has the former; the latter also has to be
 * narrow and upright, so it silently let tablets and landscape phones through
 * — which is how this reached someone in the first place.
 */
export function shouldAutoFocusComposerOnThreadOpen(input: {
  hasThread: boolean;
  terminalSurfaceActive: boolean;
  previewFocused: boolean;
  usesOnScreenKeyboard: boolean;
}): boolean {
  if (!input.hasThread) return false;
  // The terminal owns the caret while it is the active surface.
  if (input.terminalSurfaceActive) return false;
  // So does the preview browser once the user has clicked into the page.
  if (input.previewFocused) return false;
  return !input.usesOnScreenKeyboard;
}

/**
 * Whether to put the caret back in the composer after a UI action.
 *
 * The app restores composer focus after all sorts of things settle — a mode
 * or model change, picking a branch, dropping files, leaving the terminal
 * surface, closing the command palette, opening a thread. With a hardware
 * keyboard that is a courtesy: the menu closes and you can keep typing.
 *
 * With an on-screen one it is an interruption. Dismissing a menu makes the
 * keyboard slide up over the conversation, and nothing the user did asked for
 * it. Focus the user requested outright — tapping the composer, quoting a
 * message, typing a character — does not come through here.
 */
export function shouldRestoreComposerFocus(input: {
  previewFocused: boolean;
  usesOnScreenKeyboard: boolean;
}): boolean {
  // The preview browser is a real focus owner, not a panel. Once the caret is
  // in the guest page, restoring it here sends the user's next keystroke or
  // paste to the composer instead of the page they are looking at — which is
  // indistinguishable from the browser ignoring their input.
  if (input.previewFocused) return false;
  return !input.usesOnScreenKeyboard;
}

/**
 * What to do about a send that cannot go through right now.
 *
 * Every one of these used to be a bare `return` at the top of `onSend`. The
 * button depressed, the message stayed in the box, and nothing said why —
 * reported from mobile Safari as "I pressed send and nothing happened", which
 * took killing the browser to clear. A dead control is worse than a refusal:
 * the user cannot tell a broken app from a busy one.
 *
 * The three outcomes are deliberate:
 *
 * - `"queue"` for blockers that clear on their own. Catching a conversation up
 *   can take ten seconds or more, and making someone watch a spinner before
 *   they may even start typing is the wrong trade — hold the message and send
 *   it the moment the wait ends.
 * - `"explain"` for blockers that need the user to do something, or that no
 *   amount of waiting will fix.
 * - `"silent"` for a send genuinely in flight. That state has a spinner and a
 *   disabled button, so repeating it on every impatient second tap is noise.
 */
export type BlockedSendOutcome =
  | { readonly kind: "silent" }
  | { readonly kind: "queue"; readonly message: string }
  | { readonly kind: "explain"; readonly message: string };

/**
 * Why the send button itself is disabled, or `null` to leave it pressable.
 *
 * Catching up is deliberately not a reason. A disabled button swallows the
 * press outright, so gating on catch-up meant tapping send during a ten-second
 * fast-forward did nothing and said nothing. Left pressable, the press reaches
 * the send path, which queues it via {@link resolveBlockedSend} and replays it
 * the moment the thread is live. Only a blocker the user must clear themselves
 * belongs here.
 */
export function resolveSendDisabledReason(input: {
  readonly providerAuthenticationPaused: boolean;
  readonly threadCatchingUp: boolean;
  /** Trimmed prompt length; see composerPromptLengthState for why trimmed. */
  readonly promptLength?: number;
  readonly maxPromptChars?: number;
}): string | null {
  if (input.providerAuthenticationPaused) return "Sign in to continue";
  // The provider rejects an oversized turn at validation, which surfaced as
  // "Provider validation failed in ProviderService.sendTurn: Expected a value
  // with a length of at most 120000". Say so here, before the send, and say
  // exactly how much has to go — a disabled button with no reason is worse
  // than the error it replaces.
  const max = input.maxPromptChars ?? PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  const length = input.promptLength ?? 0;
  if (length > max) {
    return `Message is ${(length - max).toLocaleString()} characters over the ${max.toLocaleString()} limit`;
  }
  return null;
}

export function resolveBlockedSend(input: {
  readonly hasThread: boolean;
  readonly sendInFlight: boolean;
  readonly providerAuthenticationPaused: boolean;
  readonly connecting: boolean;
  readonly threadCatchingUp: boolean;
  readonly environmentUnavailable: boolean;
  readonly canQueueLocalMessage: boolean;
  readonly environmentLabel: string | null;
}): BlockedSendOutcome {
  if (input.sendInFlight) return { kind: "silent" };
  if (input.providerAuthenticationPaused) {
    return {
      kind: "explain",
      message: "This provider needs you to sign in again before it can take a message.",
    };
  }
  if (input.environmentUnavailable && !input.canQueueLocalMessage) {
    const where = input.environmentLabel === null ? "That host" : input.environmentLabel;
    return {
      kind: "explain",
      message: `${where} is unreachable, so this message cannot be delivered or queued yet.`,
    };
  }
  if (input.connecting) {
    const where = input.environmentLabel === null ? "the host" : input.environmentLabel;
    return { kind: "queue", message: `Waiting to reconnect to ${where} — this will send itself.` };
  }
  if (input.threadCatchingUp) {
    return {
      kind: "queue",
      message: "Waiting for this conversation to finish catching up — this will send itself.",
    };
  }
  if (!input.hasThread) {
    return { kind: "explain", message: "There is no conversation to send to yet." };
  }
  return { kind: "silent" };
}
