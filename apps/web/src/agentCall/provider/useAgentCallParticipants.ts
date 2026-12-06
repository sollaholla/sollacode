import type { ThreadId } from "@t3tools/contracts";
import { useCallback, type RefObject } from "react";

import type { VoiceSession } from "../../orchestrator/realtimeSession";
import { isAgentCallPhaseOpen } from "../agentCallLogic";
import { readCallDirectives, resolveSpokenNames, resolveTransferTarget } from "../callDirectives";
import {
  commandFailureMessage,
  type ActiveAgentCall,
  type AgentCallCommands,
  type HeldCall,
  type PendingTransfer,
} from "./agentCallTypes";

export interface UseAgentCallParticipantsInput {
  readonly activeRef: RefObject<HeldCall | null>;
  readonly sessionRef: RefObject<VoiceSession | null>;
  readonly transferRef: RefObject<PendingTransfer | null>;
  readonly commandsRef: RefObject<AgentCallCommands>;
  readonly updateActive: (generation: number, patch: Partial<ActiveAgentCall>) => void;
}

export interface AgentCallParticipantsController {
  readonly actOnDirective: (generation: number, session: VoiceSession, text: string) => void;
  readonly addParticipant: (threadId: ThreadId) => void;
  readonly removeParticipant: (threadId: ThreadId) => void;
}

/**
 * Handles adding/removing chats on a live call and acting on spoken transfer
 * or participant directives from the call's voice.
 */
export function useAgentCallParticipants(
  input: UseAgentCallParticipantsInput,
): AgentCallParticipantsController {
  const { activeRef, sessionRef, transferRef, commandsRef, updateActive } = input;

  /**
   * Shows why adding or removing someone failed, and tells the voice
   * silently: so it can answer truthfully if asked, or, with `correct`, so
   * it tells the person now (it said it added someone nobody could find).
   */
  const reportParticipantError = useCallback(
    (generation: number, error: string, options: { readonly correct?: boolean } = {}) => {
      updateActive(generation, { participantError: error });
      if (activeRef.current?.generation === generation) {
        sessionRef.current?.instruct?.(
          options.correct
            ? `${error} Tell the person now, and ask who they meant.`
            : `${error} Tell the person if they ask.`,
        );
      }
    },
    [activeRef, sessionRef, updateActive],
  );

  /** Adds a chat to the call or takes one off, on the call's host. */
  const changeParticipants = useCallback(
    async (
      call: HeldCall,
      change: "add" | "remove",
      target: { readonly threadId: ThreadId; readonly name: string },
    ) => {
      if (call.callId === null) return;
      const request = {
        environmentId: call.environmentId,
        input: { callId: call.callId, threadId: target.threadId },
      };
      const result =
        change === "add"
          ? await commandsRef.current.addCallParticipant(request)
          : await commandsRef.current.removeCallParticipant(request);
      // The participants themselves arrive with the host's snapshot.
      if (result._tag === "Success") {
        updateActive(call.generation, { participantError: null });
        return;
      }
      reportParticipantError(
        call.generation,
        commandFailureMessage(
          result.cause,
          change === "add"
            ? `${target.name} couldn't be added to the call.`
            : `${target.name} couldn't be taken off the call.`,
        ),
      );
    },
    [commandsRef, reportParticipantError, updateActive],
  );

  /**
   * Acts on what the voice just said it is doing: transferring the person
   * to another agent, or adding or removing people (each phrase, and each
   * name in "Adding Gregg and Nova to the call."). Names resolve against the
   * roster the voice was given, so a name it was never offered (or a reply
   * that only sounds like the phrase) transfers nobody; an add or remove
   * whose name fits nobody is reported, so the voice can put it right.
   */
  const actOnDirective = useCallback(
    (generation: number, session: VoiceSession, text: string) => {
      const directives = readCallDirectives(text);
      const call = activeRef.current;
      if (directives.length === 0 || call === null || call.generation !== generation) return;
      if (call.phase !== "live" || call.transferringTo !== null) return;
      const roster = call.roster ?? [];
      const [first] = directives;
      if (first?.kind === "transfer") {
        const target = resolveTransferTarget(first.name, roster);
        if (target === null || target.vmAgentId === null) {
          // The voice told the person the call is moving; staying silent here
          // would leave them waiting on a transfer that never comes.
          reportParticipantError(
            generation,
            `No agent called ${first.name} is on the transfer list, so the call stays here.`,
            { correct: true },
          );
          return;
        }
        if (target.vmAgentId === call.agent.vmAgentId) return;
        transferRef.current = {
          generation,
          party: {
            vmAgentId: target.vmAgentId,
            name: target.name,
            avatarColor: null,
            threadId: target.threadId,
            // The host's record, read when the transfer goes through, says if it is Grok.
            engine: "gpt-live",
          },
        };
        updateActive(generation, { transferringTo: target.name });
        // The call moves on once these last words are spoken (completeTransfer).
        session.endAfterReply();
        return;
      }
      const onCall = call.participants.map((participant) => ({
        name: participant.title,
        threadId: participant.threadId,
        vmAgentId: participant.vmAgentId,
      }));
      const missing: string[] = [];
      const changes: Array<Promise<void>> = [];
      for (const directive of directives) {
        if (directive.kind === "add") {
          const resolved = resolveSpokenNames(directive.name, roster, { agentsOnly: true });
          missing.push(
            ...resolved.missing.map((name) => `No one called ${name} is on the call list.`),
          );
          for (const target of resolved.found) {
            const present =
              target.threadId === call.agent.threadId ||
              onCall.some((participant) => participant.threadId === target.threadId);
            if (!present) changes.push(changeParticipants(call, "add", target));
          }
        } else if (directive.kind === "remove") {
          const resolved = resolveSpokenNames(directive.name, onCall);
          missing.push(...resolved.missing.map((name) => `${name} isn't on this call.`));
          for (const target of resolved.found)
            changes.push(changeParticipants(call, "remove", target));
        }
      }
      // Said once the others went through, so a success can't clear it from the screen.
      if (missing.length > 0)
        void Promise.all(changes).then(() =>
          reportParticipantError(generation, missing.join(" "), { correct: true }),
        );
    },
    [activeRef, changeParticipants, reportParticipantError, transferRef, updateActive],
  );

  const addParticipant = useCallback(
    (threadId: ThreadId) => {
      const call = activeRef.current;
      if (call === null || call.phase !== "live" || call.transferringTo !== null) return;
      const name = call.roster?.find((entry) => entry.threadId === threadId)?.name ?? "That chat";
      void changeParticipants(call, "add", { threadId, name });
    },
    [activeRef, changeParticipants],
  );

  const removeParticipant = useCallback(
    (threadId: ThreadId) => {
      const call = activeRef.current;
      if (call === null || !isAgentCallPhaseOpen(call.phase)) return;
      const name =
        call.participants.find((participant) => participant.threadId === threadId)?.title ??
        "That chat";
      void changeParticipants(call, "remove", { threadId, name });
    },
    [activeRef, changeParticipants],
  );

  return { actOnDirective, addParticipant, removeParticipant };
}
