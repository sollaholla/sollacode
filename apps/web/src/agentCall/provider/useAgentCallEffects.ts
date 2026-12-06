import type { AgentCall, AgentCallParticipant, EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";

import { closeCallNotifications } from "../../browser/webPush";
import { getClientSettings } from "../../hooks/useSettings";
import type { VoiceSession } from "../../orchestrator/realtimeSession";
import { createScreenWakeLock, findWakeLockRequester } from "../../orchestrator/screenWakeLock";
import { resolveVoiceCuePolicy } from "../../orchestrator/voiceCues";
import { setAgentCallLive } from "../agentCallActivity";
import {
  AGENT_CALL_DROPPED_MESSAGE,
  agentCallKey,
  hostSettledCallOutcome,
  isAgentCallPhaseOpen,
  isRingingOut,
  isTerminalAgentCallStatus,
  nextRingExpiry,
  sameCallParticipants,
  trackRingingCalls,
  type AgentCallLocation,
  type EnvironmentAgentCalls,
} from "../agentCallLogic";
import { callParticipantNotice, callRosterInstructions } from "../callDirectives";
import { startRingback } from "../ringtone";
import {
  ENDED_LINGER_MS,
  NO_PARTICIPANTS,
  type ActiveAgentCall,
  type AgentCallCommands,
  type FinishAgentCall,
  type HeldCall,
  type PendingTransfer,
  type ToldParticipantsSnapshot,
} from "./agentCallTypes";

export interface UseAgentCallEffectsInput {
  readonly active: HeldCall | null;
  readonly callOpen: boolean;
  readonly callsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<AgentCall>>;
  readonly environmentCalls: ReadonlyArray<EnvironmentAgentCalls>;
  readonly clock: number;
  readonly setClock: Dispatch<SetStateAction<number>>;
  readonly activeRef: RefObject<HeldCall | null>;
  readonly sessionRef: RefObject<VoiceSession | null>;
  readonly generationRef: RefObject<number>;
  readonly seenCallRef: RefObject<string | null>;
  readonly ringingCallsRef: RefObject<ReadonlyMap<string, AgentCallLocation>>;
  readonly transferRef: RefObject<PendingTransfer | null>;
  readonly toldParticipantsRef: RefObject<ToldParticipantsSnapshot | null>;
  readonly commandsRef: RefObject<AgentCallCommands>;
  readonly commitActive: (
    next: HeldCall | null | ((current: HeldCall | null) => HeldCall | null),
  ) => void;
  readonly updateActive: (generation: number, patch: Partial<ActiveAgentCall>) => void;
  readonly finish: FinishAgentCall;
}

/**
 * Synchronises the open call with host snapshots, audio cues, wake lock,
 * roster/participant voice notices, and ringing notification cleanup.
 */
export function useAgentCallEffects(input: UseAgentCallEffectsInput): void {
  const {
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
  } = input;

  // A call the person placed rings out until the agent picks up.
  const ringingOut = isRingingOut(active);
  useEffect(() => {
    if (!ringingOut || !resolveVoiceCuePolicy(getClientSettings()).enabled) return;
    const ringback = startRingback({
      volume: () => resolveVoiceCuePolicy(getClientSettings()).volume,
    });
    return () => ringback.stop();
  }, [ringingOut]);

  // The host is the authority on the call: its answer time starts the timer,
  // and a call it has settled (another device hung up, the lease ran out, it
  // failed) or forgotten (the host restarted) ends here too.
  useEffect(() => {
    if (active === null || active.callId === null || !isAgentCallPhaseOpen(active.phase)) return;
    // No snapshot from this host right now (disconnected): nothing to judge.
    const calls = callsByEnvironment.get(active.environmentId);
    if (calls === undefined) return;
    const key = agentCallKey(active.environmentId, active.callId);
    const record = calls.find((candidate) => candidate.callId === active.callId);
    if (!record) {
      // An open call never leaves its host's snapshot, so one that vanished
      // after it was seen was forgotten by a restart. One not seen yet is a
      // snapshot that has not caught up with placeCall.
      if (seenCallRef.current === key) {
        finish(active.generation, { phase: "failed", error: AGENT_CALL_DROPPED_MESSAGE }, "none");
      }
      return;
    }
    seenCallRef.current = key;
    if (isTerminalAgentCallStatus(record.status)) {
      // Ended on the host (another device's End, the agent deleted, the time
      // cap): the person is not moving on, so a transfer still being
      // announced is dropped. This device's own transfer ends its call only
      // once its voice has gone quiet (completeTransfer), never through here.
      if (transferRef.current?.generation === active.generation) transferRef.current = null;
      finish(active.generation, hostSettledCallOutcome(record.status, active.error), "none");
      return;
    }
    const patch: { startedAt?: number; participants?: ReadonlyArray<AgentCallParticipant> } = {};
    if (record.answeredAt !== null) {
      const startedAt = Date.parse(record.answeredAt);
      if (Number.isFinite(startedAt) && startedAt !== active.startedAt) patch.startedAt = startedAt;
    }
    const participants = record.participants ?? NO_PARTICIPANTS;
    if (!sameCallParticipants(participants, active.participants)) patch.participants = participants;
    if (Object.keys(patch).length > 0) updateActive(active.generation, patch);
  }, [active, callsByEnvironment, finish, seenCallRef, transferRef, updateActive]);

  // Once the call is live, ask its host once who the voice can transfer to
  // or add, and teach the voice the phrases this device acts on. A host too
  // old to say leaves the roster empty and the voice untaught.
  const rosterAskedRef = useRef<number | null>(null);
  useEffect(() => {
    if (active === null || active.phase !== "live" || active.callId === null) return;
    if (rosterAskedRef.current === active.generation) return;
    rosterAskedRef.current = active.generation;
    const { generation, environmentId, callId } = active;
    void commandsRef.current.callRoster({ environmentId, input: { callId } }).then((result) => {
      const roster = result._tag === "Success" ? result.value.entries : [];
      updateActive(generation, { roster });
      const lines = callRosterInstructions(roster);
      const current = activeRef.current;
      if (lines.length === 0 || current?.generation !== generation || current.phase !== "live")
        return;
      // One append each: a long roster stays within an append's bound.
      for (const line of lines) sessionRef.current?.instruct?.(line);
    });
  }, [active, activeRef, commandsRef, sessionRef, updateActive]);

  // The voice hears who joined or left the call, once each: diffed by chat
  // against what it was last told, so a repeated snapshot says nothing.
  useEffect(() => {
    if (active === null || active.phase !== "live") return;
    const told = toldParticipantsRef.current;
    const known = told?.generation === active.generation ? told.participants : NO_PARTICIPANTS;
    if (known === active.participants) return;
    toldParticipantsRef.current = {
      generation: active.generation,
      participants: active.participants,
    };
    const notice = callParticipantNotice(known, active.participants);
    if (notice !== null) sessionRef.current?.instruct?.(notice);
  }, [active, sessionRef, toldParticipantsRef]);

  // "Call ended" says what happened, then gets out of the way. Failures stay
  // until dismissed: their reason has to be readable.
  useEffect(() => {
    if (active?.phase !== "ended") return;
    const generation = active.generation;
    const timer = setTimeout(() => {
      commitActive((current) =>
        current !== null && current.generation === generation && current.phase === "ended"
          ? null
          : current,
      );
    }, ENDED_LINGER_MS);
    return () => clearTimeout(timer);
  }, [active, commitActive]);

  // A phone that locks mid-call suspends the page and drops the call; holding
  // the screen awake is the only web remedy while a call is open.
  useEffect(() => {
    if (!callOpen) return;
    const lock = createScreenWakeLock(findWakeLockRequester());
    void lock.acquire();
    const onVisibility = () => {
      if (!document.hidden) void lock.acquire();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      lock.release();
    };
  }, [callOpen]);

  // The microphone never outlives the app shell.
  useEffect(
    () => () => {
      generationRef.current += 1;
      sessionRef.current?.stop();
      sessionRef.current = null;
      setAgentCallLive(false);
    },
    [generationRef, sessionRef],
  );

  // A call that stops ringing (answered anywhere, declined, missed) takes its
  // "is calling" notification with it, without waiting for the host's push.
  useEffect(() => {
    const { ringing: next, stopped } = trackRingingCalls(ringingCallsRef.current, environmentCalls);
    ringingCallsRef.current = next;
    for (const call of stopped) closeCallNotifications(call.callId);
  }, [environmentCalls, ringingCallsRef]);

  // Re-checked when a ring runs out, in case the host's "missed" is late.
  useEffect(() => {
    const expiry = nextRingExpiry(environmentCalls, clock);
    if (expiry === null) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, expiry - clock) + 50);
    return () => clearTimeout(timer);
  }, [clock, environmentCalls, setClock]);
}
