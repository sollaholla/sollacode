import type { AgentCallId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { HttpClient } from "effect/unstable/http";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ThreadWorkObligationRepository } from "../persistence/Services/ThreadWorkObligations.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AgentCalls } from "./AgentCalls.ts";
import { makeCallDelegation } from "./agentCall/delegation.ts";
import {
  agentCallInstructions,
  agentCallRole,
  extractCallDelta,
  forwardedCallMessage,
  spokenReplies,
  spokenReply,
  type CallConversationDelta,
} from "./agentCall/instructionsAndSpeech.ts";
import {
  isActionApprovalRequest,
  isCredentialRequest,
  openRequest,
  requestText,
  spokenApprovalDecision,
  spokenApprovalDecisionAmong,
  voiceAnswerableRequest,
} from "./agentCall/requestsAndApprovals.ts";
import { makeSessionLifecycle } from "./agentCall/sessionLifecycle.ts";
import type { AgentCallLiveRuntime, CallSession } from "./agentCall/sessionTypes.ts";
import { makeCallWatchStream } from "./agentCall/watchStream.ts";
import {
  agentCallWorkEvent,
  callReplyShare,
  mergeCallWorkEvents,
  wakesCallWatch,
  type AgentCallThreadView,
  type AgentCallWatchTarget,
} from "./agentCall/workEvents.ts";
import { makeCallAgentLookup } from "./callAgent.ts";

export {
  agentCallInstructions,
  agentCallRole,
  agentCallWorkEvent,
  callReplyShare,
  extractCallDelta,
  forwardedCallMessage,
  isActionApprovalRequest,
  isCredentialRequest,
  mergeCallWorkEvents,
  openRequest,
  requestText,
  spokenApprovalDecision,
  spokenApprovalDecisionAmong,
  spokenReplies,
  spokenReply,
  voiceAnswerableRequest,
  wakesCallWatch,
};
export type { AgentCallThreadView, AgentCallWatchTarget, CallConversationDelta };

export const makeAgentCallLive = Effect.gen(function* () {
  const settingsService = yield* ServerSettingsService;
  const secrets = yield* ServerSecretStore;
  const agents = yield* VmAgentStore;
  const agentById = makeCallAgentLookup(agents, settingsService);
  const calls = yield* AgentCalls;
  const engine = yield* OrchestrationEngineService;
  const projections = yield* ProjectionSnapshotQuery;
  const obligations = yield* ThreadWorkObligationRepository;
  const http = yield* HttpClient.HttpClient;
  const semaphore = yield* Semaphore.make(1);
  const sessions = new Map<string, CallSession>();
  /**
   * The start attempt and device that claimed each active call. A retry of
   * that attempt from that device (its answer was lost on the way) reopens
   * voice instead of being refused as answered elsewhere.
   */
  const claimAttempts = new Map<AgentCallId, { attemptId: string; deviceLabel: string }>();
  const nowMs = Effect.map(DateTime.now, DateTime.toEpochMillis);

  const rt: AgentCallLiveRuntime = {
    settingsService,
    secrets,
    agents,
    agentById,
    calls,
    engine,
    projections,
    obligations,
    http,
    semaphore,
    sessions,
    claimAttempts,
    nowMs,
  };

  const lifecycle = makeSessionLifecycle(rt);
  const watchStream = makeCallWatchStream(rt);
  const delegation = makeCallDelegation(rt, lifecycle.liveSession, watchStream);

  return {
    start: lifecycle.start,
    startGrok: lifecycle.startGrok,
    quickRequest: delegation.quickRequest,
    spokenBeside: delegation.spokenBeside,
    speaksFor: lifecycle.speaksFor,
    delegate: delegation.delegate,
    roster: lifecycle.roster,
    addParticipant: lifecycle.addParticipant,
    removeParticipant: lifecycle.removeParticipant,
    heartbeat: lifecycle.heartbeat,
    release: lifecycle.release,
  };
});

export class AgentCallLive extends Context.Service<
  AgentCallLive,
  Effect.Success<typeof makeAgentCallLive>
>()("t3/vm/AgentCallLive") {}
export const AgentCallLiveLayer = Layer.effect(AgentCallLive, makeAgentCallLive);
