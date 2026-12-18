import type { AgentCall, AgentCallId, EnvironmentId, ThreadId, VmAgent } from "@t3tools/contracts";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { getClientSettings } from "../hooks/useSettings";
import { useLatestRef } from "~/hooks/useLatestRef";
import { useOrchestratorSessionContext } from "../orchestrator/OrchestratorSessionProvider";
import type { VoiceSession, VoiceSessionState } from "../orchestrator/realtimeSession";
import { resolveVoiceCuePolicy } from "../orchestrator/voiceCues";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { vmAgentEnvironment } from "../state/vmAgents";
import {
  agentCallKey,
  isAgentCallPhaseOpen,
  ringingCallForDevice,
  type AgentCallLocation,
  type EnvironmentAgentCalls,
} from "./agentCallLogic";
import { isPhoneAppWebView, postAgentCallNativeMessage } from "./phoneAppBridge";
import { playMuteTone } from "./ringtone";
import { AgentCallsObserver, AgentsObserver } from "./provider/agentCallObservers";
import {
  IDLE_CALL,
  commandFailureMessage,
  hangUpRelease,
  partyFor,
  readRecentCallHistory,
  type ActiveAgentCall,
  type AgentCallApi,
  type AgentCallCommands,
  type AgentCallLive,
  type AgentCallParty,
  type AgentCallTranscriptLine,
  type AgentRegistrySnapshot,
  type HeldCall,
  type PendingTransfer,
  type ToldParticipantsSnapshot,
} from "./provider/agentCallTypes";
import { useAgentCallEffects } from "./provider/useAgentCallEffects";
import { useAgentCallLifecycle } from "./provider/useAgentCallLifecycle";
import { useAgentCallParticipants } from "./provider/useAgentCallParticipants";

export type {
  ActiveAgentCall,
  AgentCallApi,
  AgentCallLive,
  AgentCallParty,
  AgentCallTranscriptLine,
};

const AgentCallContext = createContext<AgentCallApi | null>(null);
const AgentCallLiveContext = createContext<AgentCallLive>(IDLE_CALL);

/** Returns null outside the provider (isolated component tests). */
export function useAgentCallContext(): AgentCallApi | null {
  return useContext(AgentCallContext);
}

/** The running call's live state; idle when there is none. */
export function useAgentCallLive(): AgentCallLive {
  return useContext(AgentCallLiveContext);
}

/**
 * Hosts agent calls for the whole app, beside the orchestrator's session, so a
 * call survives navigation.
 *
 * Watches every connected host's calls so an agent's ring reaches this device
 * wherever the person is in the app, and owns the one GPT-Live session a call
 * runs on. A call and the orchestrator never hold the microphone together:
 * starting a call stops the orchestrator, and the orchestrator refuses to
 * start during one.
 */
export function AgentCallProvider({ children }: { readonly children: ReactNode }) {
  // Held in a ref: the orchestrator's session object changes on every one of
  // its renders, and depending on it would re-render every call surface too.
  const orchestrator = useOrchestratorSessionContext();
  const orchestratorRef = useRef(orchestrator);
  useEffect(() => {
    orchestratorRef.current = orchestrator;
  }, [orchestrator]);
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  // Commands through a ref too, so the actions handed to every call surface
  // keep their identity across renders.
  const placeCall = useAtomCommand(vmAgentEnvironment.placeCall, { reportFailure: false });
  const declineCall = useAtomCommand(vmAgentEnvironment.declineCall, { reportFailure: false });
  const replyToCall = useAtomCommand(vmAgentEnvironment.replyToCall, { reportFailure: false });
  const endCall = useAtomCommand(vmAgentEnvironment.endCall, { reportFailure: false });
  const callRoster = useAtomCommand(vmAgentEnvironment.callRoster, { reportFailure: false });
  const addCallParticipant = useAtomCommand(vmAgentEnvironment.addCallParticipant, {
    reportFailure: false,
  });
  const removeCallParticipant = useAtomCommand(vmAgentEnvironment.removeCallParticipant, {
    reportFailure: false,
  });
  const commandsRef = useRef<AgentCallCommands>({
    placeCall,
    declineCall,
    replyToCall,
    endCall,
    callRoster,
    addCallParticipant,
    removeCallParticipant,
  });
  useEffect(() => {
    commandsRef.current = {
      placeCall,
      declineCall,
      replyToCall,
      endCall,
      callRoster,
      addCallParticipant,
      removeCallParticipant,
    };
  }, [
    addCallParticipant,
    callRoster,
    declineCall,
    endCall,
    placeCall,
    removeCallParticipant,
    replyToCall,
  ]);

  const [callsByEnvironment, setCallsByEnvironment] = useState<
    ReadonlyMap<EnvironmentId, ReadonlyArray<AgentCall>>
  >(() => new Map());
  const [active, setActive] = useState<HeldCall | null>(null);
  const [sessionState, setSessionState] = useState<VoiceSessionState>("idle");
  const [working, setWorking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [minimised, setMinimised] = useState(false);
  const [replyingTo, setReplyingTo] = useState<AgentCallApi["replyingTo"]>(null);
  const replyingToRef = useLatestRef(replyingTo);
  const [transcript, setTranscript] = useState<ReadonlyArray<AgentCallTranscriptLine>>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [clock, setClock] = useState(() => Date.now());

  const sessionRef = useRef<VoiceSession | null>(null);
  /** Identifies the call `active` describes; bumps when a call starts or finishes. */
  const generationRef = useRef(0);
  const activeRef = useRef<HeldCall | null>(null);
  const mutedRef = useRef(false);
  /** Whether the host accepted this device's claim on the call (a session exists). */
  const claimedRef = useRef(false);
  /** The open call (agentCallKey) last seen in its host's snapshot. */
  const seenCallRef = useRef<string | null>(null);
  /** Calls seen ringing, to clear their notifications once they stop. */
  const ringingCallsRef = useRef<ReadonlyMap<string, AgentCallLocation>>(new Map());
  const transferRef = useRef<PendingTransfer | null>(null);
  /** Moves the call on once the voice finished announcing a transfer; false when none waits. */
  const completeTransferRef = useRef<(generation: number) => boolean>(() => false);
  /** The open call's host's agents, to call a transfer's agent as its own record. */
  const agentsRef = useRef<AgentRegistrySnapshot | null>(null);
  /** The participants the voice was last told about, and the call they were on. */
  const toldParticipantsRef = useRef<ToldParticipantsSnapshot | null>(null);
  // The phone app's bridge is injected before the page loads; it never comes or goes.
  const [inPhoneApp] = useState(isPhoneAppWebView);

  const commitActive = useCallback(
    (next: HeldCall | null | ((current: HeldCall | null) => HeldCall | null)) => {
      const value = typeof next === "function" ? next(activeRef.current) : next;
      activeRef.current = value;
      setActive(value);
    },
    [],
  );

  const updateActive = useCallback(
    (generation: number, patch: Partial<ActiveAgentCall>) => {
      commitActive((current) =>
        current !== null && current.generation === generation ? { ...current, ...patch } : current,
      );
    },
    [commitActive],
  );

  const { actOnDirective, addParticipant, removeParticipant } = useAgentCallParticipants({
    activeRef,
    sessionRef,
    transferRef,
    commandsRef,
    updateActive,
  });

  const { finish, openSession, beginCall, placeParty } = useAgentCallLifecycle({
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
  });

  const place = useCallback(
    (environmentId: EnvironmentId, agent: VmAgent) =>
      placeParty(environmentId, partyFor(agent, agent.vmAgentId)),
    [placeParty],
  );

  const answer = useCallback(
    (environmentId: EnvironmentId, call: AgentCall, agent: VmAgent | null) => {
      const current = activeRef.current;
      if (
        current !== null &&
        isAgentCallPhaseOpen(current.phase) &&
        current.environmentId === environmentId &&
        current.callId === call.callId
      ) {
        setMinimised(false);
        return;
      }
      const next = beginCall(
        {
          environmentId,
          agent: partyFor(agent, call.vmAgentId, call.callerVoice),
          callId: call.callId,
          direction: call.direction,
          topic: call.topic,
          placedHere: false,
          transferredFrom: null,
        },
        "connecting",
      );
      // Said before the host confirms, so the phone app never mistakes this
      // answer for one taken on another device; a refused claim says "failed".
      postAgentCallNativeMessage("held", call.callId);
      openSession(next, async () => ({
        callId: call.callId,
        history: await readRecentCallHistory(environmentId, agent?.threadId ?? null),
      }));
    },
    [beginCall, openSession],
  );

  const decline = useCallback((environmentId: EnvironmentId, callId: AgentCallId) => {
    const key = agentCallKey(environmentId, callId);
    // Closed here at once; the host's snapshot follows.
    setDismissed((current) => new Set(current).add(key));
    void commandsRef.current.declineCall({ environmentId, input: { callId } });
  }, []);

  const startReply = useCallback(
    (environmentId: EnvironmentId, call: AgentCall) => {
      decline(environmentId, call.callId);
      setReplyingTo({ environmentId, call });
    },
    [decline],
  );

  const closeReply = useCallback(() => setReplyingTo(null), []);

  const sendReply = useCallback(async (text: string): Promise<string | null> => {
    const target = replyingToRef.current;
    if (target === null) return null;
    const result = await commandsRef.current.replyToCall({
      environmentId: target.environmentId,
      input: { callId: target.call.callId, text },
    });
    if (result._tag !== "Success") {
      return commandFailureMessage(result.cause, "The reply could not be sent.");
    }
    setReplyingTo((current) => (current === target ? null : current));
    return null;
  }, []);

  const hangUp = useCallback(() => {
    const current = activeRef.current;
    if (current === null) return;
    finish(current.generation, { phase: "ended", error: null }, hangUpRelease(claimedRef.current));
  }, [finish]);

  const end = useCallback(
    (environmentId: EnvironmentId, callId: AgentCallId) => {
      const current = activeRef.current;
      if (
        current !== null &&
        isAgentCallPhaseOpen(current.phase) &&
        current.environmentId === environmentId &&
        current.callId === callId
      ) {
        finish(
          current.generation,
          { phase: "ended", error: null },
          hangUpRelease(claimedRef.current),
        );
        return;
      }
      void commandsRef.current.endCall({ environmentId, input: { callId } });
    },
    [finish],
  );

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    sessionRef.current?.setMuted?.(next);
    const cues = resolveVoiceCuePolicy(getClientSettings());
    if (cues.enabled) playMuteTone(next, cues.volume);
  }, []);

  const chooseMicrophone = useCallback((deviceId: string | null) => {
    sessionRef.current?.setMicrophone?.(deviceId);
  }, []);

  const dismiss = useCallback(() => {
    const current = activeRef.current;
    if (current !== null && !isAgentCallPhaseOpen(current.phase)) commitActive(null);
  }, [commitActive]);

  const callBack = useCallback(() => {
    const current = activeRef.current;
    if (current === null || isAgentCallPhaseOpen(current.phase)) return;
    const registry = agentsRef.current;
    const agent =
      registry?.environmentId === current.environmentId
        ? registry.agents.find((candidate) => candidate.vmAgentId === current.agent.vmAgentId)
        : undefined;
    placeParty(
      current.environmentId,
      agent === undefined ? current.agent : partyFor(agent, agent.vmAgentId),
    );
  }, [placeParty]);

  const reportCalls = useCallback(
    (environmentId: EnvironmentId, calls: ReadonlyArray<AgentCall> | null) => {
      setCallsByEnvironment((current) => {
        if ((current.get(environmentId) ?? null) === calls) return current;
        const next = new Map(current);
        if (calls === null) next.delete(environmentId);
        else next.set(environmentId, calls);
        return next;
      });
      setClock(Date.now());
    },
    [],
  );

  const callOpen = active !== null && isAgentCallPhaseOpen(active.phase);
  const environmentCalls = useMemo<ReadonlyArray<EnvironmentAgentCalls>>(
    () =>
      [...callsByEnvironment.entries()].map(([environmentId, calls]) => ({ environmentId, calls })),
    [callsByEnvironment],
  );

  useAgentCallEffects({
    active,
    callOpen,
    callsByEnvironment,
    environmentCalls,
    clock,
    setClock,
    activeRef,
    sessionRef,
    generationRef,
    seenCallRef,
    ringingCallsRef,
    transferRef,
    toldParticipantsRef,
    commandsRef,
    commitActive,
    updateActive,
    finish,
  });

  const activeCallKey =
    active !== null && active.callId !== null && isAgentCallPhaseOpen(active.phase)
      ? agentCallKey(active.environmentId, active.callId)
      : null;
  const ringing = useMemo(
    () =>
      inPhoneApp
        ? null
        : ringingCallForDevice({
            environments: environmentCalls,
            activeCallKey,
            dismissed,
            now: clock,
          }),
    [activeCallKey, clock, dismissed, environmentCalls, inPhoneApp],
  );
  const ringingInComposer = useCallback(
    (environmentId: EnvironmentId, threadId: ThreadId) =>
      ringingCallForDevice({
        environments: [{ environmentId, calls: callsByEnvironment.get(environmentId) ?? [] }],
        composerThreadId: threadId,
        activeCallKey,
        dismissed,
        now: clock,
      })?.call ?? null,
    [activeCallKey, callsByEnvironment, clock, dismissed],
  );

  const observedEnvironmentIds = useMemo(() => {
    const ids = environments.map((environment) => environment.environmentId);
    if (primaryEnvironmentId !== null && !ids.includes(primaryEnvironmentId)) {
      ids.push(primaryEnvironmentId);
    }
    return ids;
  }, [environments, primaryEnvironmentId]);

  const reportAgents = useCallback(
    (environmentId: EnvironmentId, agents: ReadonlyArray<VmAgent> | null) => {
      agentsRef.current = agents === null ? null : { environmentId, agents };
    },
    [],
  );

  const activeCall = useMemo<ActiveAgentCall | null>(() => {
    if (active === null) return null;
    const { generation: _generation, placedHere: _placedHere, ...call } = active;
    return call;
  }, [active]);

  const value = useMemo<AgentCallApi>(
    () => ({
      activeCall,
      ringing,
      ringingInComposer,
      minimised,
      place,
      answer,
      decline,
      replyingTo,
      startReply,
      sendReply,
      closeReply,
      hangUp,
      end,
      toggleMute,
      addParticipant,
      removeParticipant,
      chooseMicrophone,
      setMinimised,
      dismiss,
      callBack,
    }),
    [
      activeCall,
      addParticipant,
      answer,
      decline,
      replyingTo,
      startReply,
      sendReply,
      closeReply,
      dismiss,
      callBack,
      end,
      hangUp,
      minimised,
      place,
      removeParticipant,
      ringing,
      ringingInComposer,
      toggleMute,
      chooseMicrophone,
    ],
  );
  const live = useMemo<AgentCallLive>(
    () => ({ sessionState, working, muted, transcript }),
    [muted, sessionState, transcript, working],
  );

  return (
    <AgentCallContext.Provider value={value}>
      <AgentCallLiveContext.Provider value={live}>
        {observedEnvironmentIds.map((environmentId) => (
          <AgentCallsObserver
            key={environmentId}
            environmentId={environmentId}
            onCalls={reportCalls}
          />
        ))}
        {callOpen ? (
          <AgentsObserver
            key={active.environmentId}
            environmentId={active.environmentId}
            onAgents={reportAgents}
          />
        ) : null}
        {children}
      </AgentCallLiveContext.Provider>
    </AgentCallContext.Provider>
  );
}
