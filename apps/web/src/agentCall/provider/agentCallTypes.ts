import {
  ORCHESTRATOR_THREAD_ID,
  ORCHESTRATOR_THREAD_TITLE,
  type AgentCall,
  type AgentCallDirection,
  type AgentCallId,
  type AgentCallParticipant,
  type AgentCallRosterEntry,
  type EnvironmentId,
  type ThreadId,
  type VmAgent,
  type VmAgentId,
} from "@t3tools/contracts";
import type { AtomCommand, AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { agentCallEngineFor, type AgentCallEngine } from "@t3tools/shared/agentCallVoice";
import { isOrchestratorCaller } from "@t3tools/shared/orchestratorCaller";
import * as Cause from "effect/Cause";

import type { VoiceSessionState } from "../../orchestrator/realtimeSession";
import { fetchRecentThreadHistory } from "../../orchestrator/useOrchestratorSession";
import { awaitPreparedConnection } from "../../state/session";
import type { vmAgentEnvironment } from "../../state/vmAgents";
import type { AgentCallPhase } from "../agentCallLogic";

/** Who is on the other end, captured when the call starts. */
export interface AgentCallParty {
  readonly vmAgentId: VmAgentId;
  readonly name: string;
  readonly avatarColor: number | null;
  readonly threadId: ThreadId | null;
  /** What the call runs on, from the agent's voice: GPT-Live unless it was given a Grok voice. */
  readonly engine: AgentCallEngine;
}

/** The call this device is on, or just finished. */
export interface ActiveAgentCall {
  readonly environmentId: EnvironmentId;
  readonly agent: AgentCallParty;
  /** Null while an outgoing call is still being placed. */
  readonly callId: AgentCallId | null;
  readonly direction: AgentCallDirection;
  readonly topic: string | null;
  readonly phase: AgentCallPhase;
  /** Epoch ms the conversation started: the host's `answeredAt` once known. */
  readonly startedAt: number | null;
  readonly error: string | null;
  /** Chats on the call besides the agent, oldest first, as its host reports them. */
  readonly participants: ReadonlyArray<AgentCallParticipant>;
  /**
   * Who the call's voice can transfer to or add, fetched once the call is
   * live; null until then (or from a host too old to say).
   */
  readonly roster: ReadonlyArray<AgentCallRosterEntry> | null;
  /** The agent a spoken transfer is moving the call to, while the voice finishes. */
  readonly transferringTo: string | null;
  /**
   * The call a spoken transfer hung up to place this one, so a page showing
   * that call can follow the person here.
   */
  readonly transferredFrom: AgentCallId | null;
  /** Why adding or removing someone just failed; the next change that works clears it. */
  readonly participantError: string | null;
}

export interface AgentCallTranscriptLine {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/**
 * What changes while a call runs — who is speaking, the captions — kept apart
 * from {@link AgentCallApi} so the surfaces that only need to know a call
 * exists (sidebar rows, header buttons, the palette) do not re-render with it.
 */
export interface AgentCallLive {
  readonly sessionState: VoiceSessionState;
  /** The agent's chat is handling something said on the call. */
  readonly working: boolean;
  readonly muted: boolean;
  /** The last few lines said on the call. */
  readonly transcript: ReadonlyArray<AgentCallTranscriptLine>;
}

export interface AgentCallApi {
  readonly activeCall: ActiveAgentCall | null;
  /**
   * The incoming call ringing on this device, if any. Never inside the phone
   * app's WebViews: the native app rings and presents calls there.
   */
  readonly ringing: { readonly environmentId: EnvironmentId; readonly call: AgentCall } | null;
  readonly ringingInComposer: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => AgentCall | null;
  /** The call screen is folded into the floating pill. */
  readonly minimised: boolean;
  /** Calls the agent. Call from a tap: it opens the microphone and audio. */
  readonly place: (environmentId: EnvironmentId, agent: VmAgent) => void;
  /**
   * Connects this device to an existing call: answers an incoming ring, or
   * joins an outgoing call another surface of this device placed (the phone
   * app's call screen). Call from a tap.
   */
  readonly answer: (environmentId: EnvironmentId, call: AgentCall, agent: VmAgent | null) => void;
  readonly decline: (environmentId: EnvironmentId, callId: AgentCallId) => void;
  /** The call the person is writing a reply to instead of answering, if any. */
  readonly replyingTo: { readonly environmentId: EnvironmentId; readonly call: AgentCall } | null;
  /**
   * Answers a ringing call in writing: stops the ring at once, so a reply
   * that takes a while to type cannot be cut off by the ring running out,
   * and opens the reply composer.
   */
  readonly startReply: (environmentId: EnvironmentId, call: AgentCall) => void;
  /** Sends the reply to the caller's chat; resolves to an error message, or null once sent. */
  readonly sendReply: (text: string) => Promise<string | null>;
  readonly closeReply: () => void;
  /**
   * Hangs up this device's call: ends it on the host once this device has
   * connected, and before that only cancels its ring, so a call another
   * device answered meanwhile carries on.
   */
  readonly hangUp: () => void;
  /**
   * Ends a call on its host wherever it is held: the way out of a call another
   * device holds, or one a closed tab left open. For this device's own open
   * call it is `hangUp`, which only cancels the ring until this device connects.
   */
  readonly end: (environmentId: EnvironmentId, callId: AgentCallId) => void;
  readonly toggleMute: () => void;
  /** Adds a chat from the call's roster to this device's live call. */
  readonly addParticipant: (threadId: ThreadId) => void;
  /** Takes a chat off this device's call. */
  readonly removeParticipant: (threadId: ThreadId) => void;
  /** Moves a running call to this microphone (null: the system default) without dropping it. */
  readonly chooseMicrophone: (deviceId: string | null) => void;
  readonly setMinimised: (minimised: boolean) => void;
  /** Clears a finished call's screen. */
  readonly dismiss: () => void;
  /** Calls the agent again from a call that has ended here, such as one that dropped. */
  readonly callBack: () => void;
}

/**
 * The provider's record of the open call: which one it is, and how this
 * device got it. Until the host gives a transferred call an id, the phone app
 * still follows the one it replaced (`transferredFrom`), so a failure is
 * reported against that.
 */
export type HeldCall = ActiveAgentCall & {
  readonly generation: number;
  /** From this device's `place()`; false for a call it answered or joined. */
  readonly placedHere: boolean;
};

/**
 * What finishing a call tells its host: `end` hangs it up, `cancel` ends it
 * only while it still rings, `none` leaves it alone.
 */
export type HostRelease = "end" | "cancel" | "none";

/** A spoken transfer waiting for the voice to finish saying so. */
export interface PendingTransfer {
  readonly generation: number;
  /** From the roster; the host's agent record replaces it when loaded. */
  readonly party: AgentCallParty;
}

export interface AgentRegistrySnapshot {
  readonly environmentId: EnvironmentId;
  readonly agents: ReadonlyArray<VmAgent>;
}

export interface ToldParticipantsSnapshot {
  readonly generation: number;
  readonly participants: ReadonlyArray<AgentCallParticipant>;
}

type CommandRunner<C> =
  C extends AtomCommand<infer W, infer A, infer E>
    ? (value: W) => Promise<AtomCommandResult<A, E>>
    : never;

export interface AgentCallCommands {
  readonly placeCall: CommandRunner<typeof vmAgentEnvironment.placeCall>;
  readonly declineCall: CommandRunner<typeof vmAgentEnvironment.declineCall>;
  readonly replyToCall: CommandRunner<typeof vmAgentEnvironment.replyToCall>;
  readonly endCall: CommandRunner<typeof vmAgentEnvironment.endCall>;
  readonly callRoster: CommandRunner<typeof vmAgentEnvironment.callRoster>;
  readonly addCallParticipant: CommandRunner<typeof vmAgentEnvironment.addCallParticipant>;
  readonly removeCallParticipant: CommandRunner<typeof vmAgentEnvironment.removeCallParticipant>;
}

export type FinishAgentCall = (
  generation: number,
  outcome: { readonly phase: "ended" | "failed"; readonly error: string | null },
  release: HostRelease,
  options?: { readonly transferTo?: VmAgentId },
) => void;

export const IDLE_CALL: AgentCallLive = {
  sessionState: "idle",
  working: false,
  muted: false,
  transcript: [],
};

export const MAX_TRANSCRIPT_LINES = 6;
/** How long "Call ended" stays on screen before the call screen closes itself. */
export const ENDED_LINGER_MS = 2_000;
/** Opening history is best-effort and must never hold the call up. */
export const HISTORY_TIMEOUT_MS = 1_500;
/** How long answering waits for the host's connection, e.g. a phone app just woken by the ring. */
export const HOST_CONNECTION_TIMEOUT_MS = 15_000;

export const NO_PARTICIPANTS: ReadonlyArray<AgentCallParticipant> = [];

/** A hang-up ends a call this device holds; one it never connected only cancels its ring. */
export const hangUpRelease = (claimed: boolean): HostRelease => (claimed ? "end" : "cancel");

/**
 * An ending the person did not ask for (a failure, the session closing
 * itself) ends a call this device holds and cancels the ring of one it
 * placed. A failed answer or join leaves the ring for the other devices.
 */
export const failureRelease = (claimed: boolean, placedHere: boolean): HostRelease =>
  claimed ? "end" : placedHere ? "cancel" : "none";

export const commandFailureMessage = (cause: Cause.Cause<unknown>, fallback: string): string => {
  const squashed = Cause.squash(cause);
  return squashed instanceof Error && squashed.message.trim().length > 0
    ? squashed.message
    : fallback;
};

/**
 * Who is on a call, as this device shows and voices them. The orchestrator is
 * never in an agent registry: its name and chat are fixed, and its voice comes
 * with the call (`callerVoice`), which picks the engine to open.
 */
export const partyFor = (
  agent: VmAgent | null,
  vmAgentId: VmAgentId,
  callerVoice?: string | null,
): AgentCallParty => {
  if (isOrchestratorCaller(vmAgentId)) {
    return {
      vmAgentId,
      name: ORCHESTRATOR_THREAD_TITLE,
      avatarColor: null,
      threadId: ORCHESTRATOR_THREAD_ID,
      engine: agentCallEngineFor({ vmAgentId, voice: callerVoice ?? agent?.voice ?? null }),
    };
  }
  return {
    vmAgentId,
    name: agent?.name ?? "Agent",
    avatarColor: agent?.avatarColor ?? null,
    threadId: agent?.threadId ?? null,
    engine: agent === null ? "gpt-live" : agentCallEngineFor(agent),
  };
};

/** Best-effort recent chat turns sent when opening a call's voice session. */
export const readRecentCallHistory = async (
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
) => {
  if (threadId === null) return [];
  const prepared = await awaitPreparedConnection(environmentId, HISTORY_TIMEOUT_MS);
  if (prepared === null) return [];
  return fetchRecentThreadHistory(
    {
      httpBaseUrl: prepared.httpBaseUrl,
      bearerToken: prepared.httpAuthorization?.token ?? null,
    },
    threadId,
    HISTORY_TIMEOUT_MS,
  );
};
