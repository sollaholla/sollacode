import {
  AGENT_CALL_DELEGATION_PATH,
  AGENT_CALL_GROK_SESSION_PATH,
  AGENT_CALL_HEARTBEAT_SECONDS,
  AGENT_CALL_LOOKUP_PATH,
  AGENT_CALL_SESSION_HEARTBEAT_PATH,
  AGENT_CALL_SESSION_PATH,
  AGENT_CALL_SESSION_RELEASE_PATH,
  type AgentCallId,
  type EnvironmentId,
  type VmAgentId,
} from "@t3tools/contracts";
import type { PreparedConnection } from "@t3tools/client-runtime/connection/model";
import { agentCallTransferDetail } from "@t3tools/shared/agentCallBridge";
import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import { createLiveVoiceSession } from "../../orchestrator/liveSession";
import { useLiveUsageStore } from "../../orchestrator/liveUsageStore";
import { readPreferredMicrophone } from "../../orchestrator/microphones";
import type { VoiceSession, VoiceSessionState } from "../../orchestrator/realtimeSession";
import { appendUsage } from "../../orchestrator/usageStore";
import { resolveVoiceCuePolicy } from "../../orchestrator/voiceCues";
import { awaitPreparedConnection } from "../../state/session";
import { setAgentCallLive } from "../agentCallActivity";
import {
  AGENT_CALL_DROPPED_MESSAGE,
  agentCallKey,
  agentCallSessionEnd,
  incomingCallOpening,
  isAgentCallPhaseOpen,
  outgoingCallGreeting,
  type AgentCallPhase,
} from "../agentCallLogic";
import { createGrokCallSession } from "../grokCallSession";
import { postAgentCallNativeMessage } from "../phoneAppBridge";
import { playHangUpTone } from "../ringtone";
import {
  HOST_CONNECTION_TIMEOUT_MS,
  MAX_TRANSCRIPT_LINES,
  NO_PARTICIPANTS,
  commandFailureMessage,
  failureRelease,
  hangUpRelease,
  partyFor,
  readRecentCallHistory,
  type ActiveAgentCall,
  type AgentCallCommands,
  type AgentCallParty,
  type AgentCallTranscriptLine,
  type AgentRegistrySnapshot,
  type FinishAgentCall,
  type HeldCall,
  type HostRelease,
  type PendingTransfer,
} from "./agentCallTypes";

export interface UseAgentCallLifecycleInput {
  readonly orchestratorRef: RefObject<{
    readonly state: VoiceSessionState;
    readonly stop: () => void;
  } | null>;
  readonly commandsRef: RefObject<AgentCallCommands>;
  readonly sessionRef: RefObject<VoiceSession | null>;
  readonly generationRef: RefObject<number>;
  readonly activeRef: RefObject<HeldCall | null>;
  readonly mutedRef: RefObject<boolean>;
  readonly claimedRef: RefObject<boolean>;
  readonly transferRef: RefObject<PendingTransfer | null>;
  readonly completeTransferRef: RefObject<(generation: number) => boolean>;
  readonly agentsRef: RefObject<AgentRegistrySnapshot | null>;
  readonly commitActive: (
    next: HeldCall | null | ((current: HeldCall | null) => HeldCall | null),
  ) => void;
  readonly updateActive: (generation: number, patch: Partial<ActiveAgentCall>) => void;
  readonly actOnDirective: (generation: number, session: VoiceSession, text: string) => void;
  readonly setSessionState: Dispatch<SetStateAction<VoiceSessionState>>;
  readonly setWorking: Dispatch<SetStateAction<boolean>>;
  readonly setMuted: Dispatch<SetStateAction<boolean>>;
  readonly setMinimised: Dispatch<SetStateAction<boolean>>;
  readonly setTranscript: Dispatch<SetStateAction<ReadonlyArray<AgentCallTranscriptLine>>>;
  readonly setDismissed: Dispatch<SetStateAction<ReadonlySet<string>>>;
}

export interface AgentCallLifecycleController {
  readonly finish: FinishAgentCall;
  readonly openSession: (
    call: HeldCall,
    startBody: () => Promise<Readonly<Record<string, unknown>>>,
  ) => void;
  readonly beginCall: (
    call: Pick<
      HeldCall,
      | "environmentId"
      | "agent"
      | "callId"
      | "direction"
      | "topic"
      | "placedHere"
      | "transferredFrom"
    >,
    phase: AgentCallPhase,
  ) => HeldCall;
  readonly placeParty: (
    environmentId: EnvironmentId,
    party: AgentCallParty,
    transferredFrom?: AgentCallId | null,
  ) => void;
}

/**
 * Owns voice session start/stop, call placement, host release, and spoken
 * transfer handoff for {@link AgentCallProvider}.
 */
export function useAgentCallLifecycle(
  input: UseAgentCallLifecycleInput,
): AgentCallLifecycleController {
  const {
    orchestratorRef,
    commandsRef,
    sessionRef,
    generationRef,
    activeRef,
    mutedRef,
    claimedRef,
    transferRef,
    completeTransferRef,
    agentsRef,
    commitActive,
    updateActive,
    actOnDirective,
    setSessionState,
    setWorking,
    setMuted,
    setMinimised,
    setTranscript,
    setDismissed,
  } = input;

  const releaseCall = useCallback(
    (call: ActiveAgentCall, release: "end" | "cancel") => {
      if (call.callId === null) return;
      void commandsRef.current.endCall({
        environmentId: call.environmentId,
        input:
          release === "cancel" ? { callId: call.callId, ifRinging: true } : { callId: call.callId },
      });
    },
    [commandsRef],
  );

  /**
   * Ends this device's side of the call, then tells the host what `release`
   * says: see {@link hangUpRelease} and {@link failureRelease}. Endings the
   * host reported pass `none`.
   */
  const finish = useCallback(
    (
      generation: number,
      outcome: { readonly phase: "ended" | "failed"; readonly error: string | null },
      release: HostRelease,
      /** A transfer: the person is moving on to this agent, not hanging up. */
      options: { readonly transferTo?: VmAgentId } = {},
    ) => {
      const current = activeRef.current;
      if (current === null || current.generation !== generation) return;
      if (!isAgentCallPhaseOpen(current.phase)) return;
      // Anything the closing session still reports belongs to no call.
      generationRef.current += 1;
      const session = sessionRef.current;
      sessionRef.current = null;
      session?.stop();
      setAgentCallLive(false);
      setSessionState("idle");
      setWorking(false);
      setMuted(false);
      mutedRef.current = false;
      commitActive({ ...current, phase: outcome.phase, error: outcome.error });
      // A connected call ending, from either side, sounds like a phone hanging up.
      if (current.phase === "live" && options.transferTo === undefined) {
        const cues = resolveVoiceCuePolicy(getClientSettings());
        if (cues.enabled) playHangUpTone(cues.volume);
      }
      if (
        current.callId === null &&
        current.transferredFrom !== null &&
        outcome.phase === "failed"
      ) {
        // A transfer that failed before the host placed the new call: the
        // phone app's screen stays open on the old call to show why.
        postAgentCallNativeMessage("failed", current.transferredFrom, outcome.error);
      }
      if (current.callId !== null) {
        // A transfer's release says where the call is going, so the phone
        // app's screen waits for the new call instead of closing.
        postAgentCallNativeMessage(
          outcome.phase === "failed" ? "failed" : "released",
          current.callId,
          options.transferTo === undefined
            ? outcome.error
            : agentCallTransferDetail(options.transferTo),
        );
        // A call this device finished never rings here again: a failed or
        // unclaimed answer leaves it ringing on the host for the other
        // devices, and a cancelled ring takes a moment to leave the snapshot.
        const key = agentCallKey(current.environmentId, current.callId);
        setDismissed((dismissed) => new Set(dismissed).add(key));
      }
      if (release !== "none") releaseCall(current, release);
    },
    [
      activeRef,
      commitActive,
      generationRef,
      mutedRef,
      releaseCall,
      sessionRef,
      setDismissed,
      setMuted,
      setSessionState,
      setWorking,
    ],
  );

  /**
   * Starts a GPT-Live session for the call. Callbacks only act while their
   * session is the current one, so a session that was hung up cannot touch
   * the call afterwards.
   */
  const startSession = useCallback(
    (
      call: HeldCall,
      prepared: PreparedConnection,
      startBody: () => Promise<Readonly<Record<string, unknown>>>,
    ) => {
      const { generation } = call;
      let announced = false;
      /** The model the Grok session opened with, to price its usage. */
      let grokModel: string | null = null;
      const grok = call.agent.engine === "grok";
      const markClaimed = () => {
        if (sessionRef.current !== session || claimedRef.current) return;
        claimedRef.current = true;
        const callId = activeRef.current?.callId;
        if (callId) postAgentCallNativeMessage("connected", callId);
      };
      const session: VoiceSession = (grok ? createGrokCallSession : createLiveVoiceSession)(
        {
          httpBaseUrl: prepared.httpBaseUrl,
          // Sent exactly as the orchestrator's GPT-Live requests are: bearer
          // for remote hosts, the session cookie otherwise.
          bearerToken: prepared.httpAuthorization?.token ?? null,
          // Read by the Realtime transport only; a call's persona and
          // language are set on the host.
          authority: "read-only",
          confirmDestructiveActions: true,
          language: "en",
          microphoneId: readPreferredMicrophone(),
          // Read as the call starts: a change lands on the next call.
          phoneLine: getClientSettings().callPhoneLine,
          cuePolicy: () => resolveVoiceCuePolicy(getClientSettings()),
          live: {
            sessionPath: grok ? AGENT_CALL_GROK_SESSION_PATH : AGENT_CALL_SESSION_PATH,
            releasePath: AGENT_CALL_SESSION_RELEASE_PATH,
            delegationPath: AGENT_CALL_DELEGATION_PATH,
            lookupPath: AGENT_CALL_LOOKUP_PATH,
            startBody,
            // The host ends a call whose device stops renewing it.
            heartbeat: {
              path: AGENT_CALL_SESSION_HEARTBEAT_PATH,
              everySeconds: AGENT_CALL_HEARTBEAT_SECONDS,
            },
          },
        },
        {
          onToolCall: async () => undefined,
          onStateChange: (next) => {
            if (sessionRef.current !== session) return;
            setSessionState(next);
            if (next === "listening" || next === "speaking") {
              commitActive((current) =>
                current === null || current.generation !== generation || current.phase === "live"
                  ? current
                  : { ...current, phase: "live", startedAt: current.startedAt ?? Date.now() },
              );
              // Whoever placed the call, the agent speaks first: why it rang,
              // or a hello when the person called it.
              if (!announced) {
                announced = true;
                session.announce(
                  call.direction === "incoming"
                    ? incomingCallOpening({ agentName: call.agent.name, topic: call.topic })
                    : outgoingCallGreeting({ agentName: call.agent.name }),
                );
              }
              return;
            }
            if (next !== "idle" && next !== "error") return;
            // The session ended itself: a failed start, the host or GPT-Live
            // closing it, a lost microphone. Settled after this tick, because
            // a failure's message is reported right after the state change.
            // One that ended before it was live never connected, so it fails
            // with whatever reason it reported.
            queueMicrotask(() => {
              if (sessionRef.current !== session) return;
              // The voice finished "Transferring you to …": the call moves on.
              if (completeTransferRef.current(generation)) return;
              finish(
                generation,
                agentCallSessionEnd({
                  sessionFailed: session.state === "error",
                  claimed: claimedRef.current,
                  connected: activeRef.current?.phase === "live",
                  error: activeRef.current?.error ?? null,
                }),
                failureRelease(claimedRef.current, call.placedHere),
              );
            });
          },
          onError: (message) => {
            if (sessionRef.current === session) updateActive(generation, { error: message });
          },
          onWorkingChange: (next) => {
            if (sessionRef.current === session) setWorking(next);
          },
          onTranscript: (entry) => {
            if (sessionRef.current !== session) return;
            setTranscript((current) => [...current, entry].slice(-MAX_TRANSCRIPT_LINES));
            if (entry.role === "assistant") actOnDirective(generation, session, entry.text);
          },
          onLiveUsage: (usage) => {
            // Bills the same OpenAI key as the orchestrator, so it lands in the
            // same usage ledger. A report also means the host accepted the claim.
            useLiveUsageStore.getState().record(usage);
            markClaimed();
          },
          // Grok: the session opens only once the host accepted the claim.
          onSessionReady: (ready) => {
            grokModel = ready.model;
            markClaimed();
          },
          // Grok bills the xAI key the orchestrator's Grok voice uses: same ledger.
          onUsage: (usage) => {
            if (grokModel !== null) appendUsage({ model: grokModel, usage, now: new Date() });
          },
          // No reconnect: the dropped session's release has already hung
          // the call up on the host, which never re-admits an answered call.
          onConnectionLost: () => {
            if (sessionRef.current !== session) return;
            finish(
              generation,
              { phase: "failed", error: AGENT_CALL_DROPPED_MESSAGE },
              failureRelease(claimedRef.current, call.placedHere),
            );
          },
          // The host refused a heartbeat or delegation: it already ended the
          // call (another device hung up, the lease ran out) or restarted.
          onSessionGone: () => {
            if (sessionRef.current !== session) return;
            finish(generation, { phase: "failed", error: AGENT_CALL_DROPPED_MESSAGE }, "none");
          },
          // The host refused the claim ("Answered on <device>") or had already
          // settled the call: it is not this device's to end.
          onStartRefused: (detail) => {
            if (sessionRef.current !== session) return;
            finish(generation, { phase: "failed", error: detail }, "none");
          },
        },
      );
      sessionRef.current = session;
      if (mutedRef.current) session.setMuted?.(true);
      void session.start();
    },
    [
      actOnDirective,
      activeRef,
      claimedRef,
      commitActive,
      completeTransferRef,
      finish,
      mutedRef,
      sessionRef,
      setSessionState,
      setTranscript,
      setWorking,
      updateActive,
    ],
  );

  /** Starts the call's voice once its host's connection is ready. */
  const openSession = useCallback(
    (call: HeldCall, startBody: () => Promise<Readonly<Record<string, unknown>>>) => {
      const { generation } = call;
      void awaitPreparedConnection(call.environmentId, HOST_CONNECTION_TIMEOUT_MS).then(
        (prepared) => {
          const current = activeRef.current;
          // Hung up, or replaced by another call, while the host connected.
          if (current?.generation !== generation || !isAgentCallPhaseOpen(current.phase)) return;
          if (prepared === null) {
            finish(
              generation,
              { phase: "failed", error: "This host is not connected." },
              failureRelease(false, call.placedHere),
            );
            return;
          }
          startSession(call, prepared, startBody);
        },
      );
    },
    [activeRef, finish, startSession],
  );

  /** Clears the way for a new call: the orchestrator's mic, any earlier call. */
  const beginCall = useCallback(
    (
      call: Pick<
        HeldCall,
        | "environmentId"
        | "agent"
        | "callId"
        | "direction"
        | "topic"
        | "placedHere"
        | "transferredFrom"
      >,
      phase: AgentCallPhase,
    ) => {
      const voice = orchestratorRef.current;
      if (voice !== null && voice.state !== "idle") voice.stop();
      const previous = activeRef.current;
      if (previous !== null && isAgentCallPhaseOpen(previous.phase)) {
        finish(
          previous.generation,
          { phase: "ended", error: null },
          hangUpRelease(claimedRef.current),
        );
      }
      generationRef.current += 1;
      claimedRef.current = false;
      transferRef.current = null;
      mutedRef.current = false;
      setMuted(false);
      setWorking(false);
      setTranscript([]);
      setMinimised(false);
      setSessionState("connecting");
      setAgentCallLive(true);
      const next: HeldCall = {
        ...call,
        phase,
        startedAt: null,
        error: null,
        participants: NO_PARTICIPANTS,
        roster: null,
        transferringTo: null,
        participantError: null,
        generation: generationRef.current,
      };
      commitActive(next);
      return next;
    },
    [
      activeRef,
      claimedRef,
      commitActive,
      finish,
      generationRef,
      mutedRef,
      orchestratorRef,
      setMinimised,
      setMuted,
      setSessionState,
      setTranscript,
      setWorking,
      transferRef,
    ],
  );

  const placeParty = useCallback(
    (
      environmentId: EnvironmentId,
      party: AgentCallParty,
      transferredFrom: AgentCallId | null = null,
    ) => {
      const current = activeRef.current;
      if (current !== null && isAgentCallPhaseOpen(current.phase)) {
        // Already on a call: bring it back rather than start a second one.
        setMinimised(false);
        return;
      }
      const call = beginCall(
        {
          environmentId,
          agent: party,
          callId: null,
          direction: "outgoing",
          topic: null,
          placedHere: true,
          transferredFrom,
        },
        "placing",
      );
      // Asked for as the session starts, so placing the call and reading the
      // chat's recent turns overlap the microphone opening.
      openSession(call, async () => {
        const history = readRecentCallHistory(environmentId, party.threadId);
        const result = await commandsRef.current.placeCall({
          environmentId,
          input: { vmAgentId: party.vmAgentId },
        });
        if (result._tag !== "Success") {
          const error = commandFailureMessage(result.cause, "The call could not be placed.");
          updateActive(call.generation, { error });
          // The phone app's screen is still on the call this replaced, and
          // closes on its own soon after that call ended: say why now, not
          // once the microphone and network have finished opening.
          if (transferredFrom !== null && call.generation === generationRef.current)
            postAgentCallNativeMessage("failed", transferredFrom, error);
          throw new Error(error);
        }
        const callId = result.value.callId;
        if (call.generation !== generationRef.current) {
          // Hung up while the host was still placing it: cancel the ring.
          void commandsRef.current.endCall({ environmentId, input: { callId, ifRinging: true } });
          throw new Error("The call was cancelled.");
        }
        updateActive(call.generation, { callId, phase: "connecting" });
        postAgentCallNativeMessage("held", callId);
        return { callId, history: await history };
      });
    },
    [activeRef, beginCall, commandsRef, generationRef, openSession, setMinimised, updateActive],
  );

  /**
   * Moves a call whose voice just said "Transferring you to <Name>." to that
   * agent: hangs this one up quietly (no tone, no "Call ended" in between)
   * and calls the agent from this device, as if the person had tapped Call.
   */
  const completeTransfer = useCallback(
    (generation: number): boolean => {
      const pending = transferRef.current;
      if (pending === null || pending.generation !== generation) return false;
      transferRef.current = null;
      const current = activeRef.current;
      if (current === null || current.generation !== generation) return false;
      if (!isAgentCallPhaseOpen(current.phase)) return false;
      const wasMuted = mutedRef.current;
      finish(generation, { phase: "ended", error: null }, hangUpRelease(claimedRef.current), {
        transferTo: pending.party.vmAgentId,
      });
      const registry = agentsRef.current;
      const agent =
        registry?.environmentId === current.environmentId
          ? registry.agents.find((candidate) => candidate.vmAgentId === pending.party.vmAgentId)
          : undefined;
      placeParty(
        current.environmentId,
        agent === undefined ? pending.party : partyFor(agent, agent.vmAgentId),
        current.callId,
      );
      // The new voice opens asynchronously and reads this before starting its microphone.
      mutedRef.current = wasMuted;
      setMuted(wasMuted);
      return true;
    },
    [activeRef, agentsRef, claimedRef, finish, mutedRef, placeParty, setMuted, transferRef],
  );
  useEffect(() => {
    completeTransferRef.current = completeTransfer;
  }, [completeTransfer, completeTransferRef]);

  return { finish, openSession, beginCall, placeParty };
}
