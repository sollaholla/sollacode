// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import type {
  AgentCallId,
  AgentCallRoster,
  OrchestrationThread,
  OrchestratorLiveWorkEvent,
  ThreadId,
} from "@t3tools/contracts";
import type { AgentCallEngine } from "@t3tools/shared/agentCallVoice";
import type * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";
import type { HttpClient } from "effect/unstable/http";

import type { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import type { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestratorLiveError } from "../../orchestrator/OrchestratorLive.ts";
import type { ThreadWorkObligationRepository } from "../../persistence/Services/ThreadWorkObligations.ts";
import type { VmAgentStore } from "../../persistence/Services/VmAgents.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import type { AgentCalls } from "../AgentCalls.ts";
import type { makeCallAgentLookup } from "../callAgent.ts";
import type { AgentCallWatchTarget } from "./workEvents.ts";

export const MAX_CALL_SESSIONS = 32;
export const SESSION_MAX_AGE_MS = 2 * 60 * 60_000;
/** How often a watch re-reads a steer its provider has not confirmed yet. */
export const UNCONFIRMED_STEER_RECHECK = "1500 millis";
/**
 * How long before a delegation reaches the host the device may already have
 * stopped reading the one before it: it switches as GPT-Live starts the new
 * delegation, then waits for trailing words (350 ms) and the network. What an
 * older delegation's stream sent in that window may never have been heard.
 */
export const HEARD_GRACE_MS = 2_500;

/** What the person said since a delegation, as `openQuestion` reads it. */
export interface SpokenReply {
  readonly words: string;
  readonly replies: ReadonlyArray<string>;
  readonly voiceSpoke: boolean;
}

/** What the person's words settle: a question, an action approval, or a provider approval. */
export type SpokenAnswer =
  | { readonly requestId: string; readonly questionIds: ReadonlyArray<string> }
  | { readonly requestId: string; readonly answers: Readonly<Record<string, string>> }
  | { readonly requestId: string; readonly decision: "accept" | "decline" };

/**
 * Something the call heard: when it went out, and on which delegation's
 * stream. It counts only while that delegation is the newest the host has
 * seen, and is taken back when a newer one arrives within HEARD_GRACE_MS:
 * the device may already have dropped that stream.
 */
export interface Hearing {
  readonly delegationId: string;
  /** That delegation's sequence: what is heard on it was heard after its words went out. */
  readonly sequence: number;
  readonly at: number;
}

/** One chat a delegation passed the person's words to. */
export interface DelegationTarget {
  readonly threadId: ThreadId;
  /** The agent's name or the chat's title, as the call names it. */
  readonly name: string;
  /** The agent called; false for a chat added to the call. */
  readonly primary: boolean;
  /** The work it watches, or its one event when the words never reached the chat. */
  readonly work: AgentCallWatchTarget | OrchestratorLiveWorkEvent;
  /** A finished answer overtaken by newer words to this same chat. */
  readonly previousReply?: string;
  /**
   * When its finished reply went out on the call; null until then, and a
   * later delegation keeps following it, so a reply is never dropped for
   * newer words.
   */
  reported: Hearing | null;
  /** Its question or approval the call already read out, never read twice. */
  heardRequest: (Hearing & { readonly text: string }) | null;
}

/** A delegation's answer: the chats it passed words to, or one event. */
export type DelegationAnswer = ReadonlyArray<DelegationTarget> | OrchestratorLiveWorkEvent;

export interface CallSession {
  readonly callId: AgentCallId;
  readonly threadId: ThreadId;
  /** Grok chooses its own lookups; GPT-Live's delegations try the host's fast path first. */
  readonly engine: AgentCallEngine;
  /** The agent called, as chats added to the call hear of it. */
  readonly agentName: string;
  /** The request this call rang about when it rang for an approval, as the voice was told it. */
  readonly approvalTopic: string | null;
  /** Who the voice was told it can transfer the person to or add. */
  readonly roster: AgentCallRoster;
  readonly createdAt: number;
  /** Transcript fragments already in the chat (see `extractCallDelta`). */
  forwardedFragments: ReadonlySet<string>;
  /** Questions this call answered whose resolution may not have landed yet. */
  readonly answeredRequestIds: Set<string>;
  lastSequence: number;
  /** The newest delegation to reach the host, as it arrives; the device reads only that one's stream. */
  newest: { readonly delegationId: string; readonly sequence: number } | null;
  active: ReadonlyArray<DelegationTarget> | null;
  /**
   * The delegation the person's last words went out on, and the chats they
   * went to: only those chats, and chats whose question the call read out
   * since, take unnamed words as an answer.
   */
  lastDelivery: { readonly sequence: number; readonly targets: ReadonlyArray<DelegationTarget> };
  /** Delegations answered quietly because the person's words had not arrived yet. */
  readonly awaitingWords: Set<string>;
  /** Per delegation id that passed chats something: the chats it watches. */
  readonly requests: Map<string, ReadonlyArray<DelegationTarget>>;
}

/** The turn running on a thread right now, if any. */
export const runningTurnOf = (shell: Pick<OrchestrationThread, "session" | "latestTurn">) =>
  shell.session?.status === "running" && shell.session.activeTurnId !== null
    ? shell.session.activeTurnId
    : shell.latestTurn?.state === "running"
      ? shell.latestTurn.turnId
      : null;

/** A delegation's message and command id: per call session, delegation and chat. */
export const forwardIdFor = (parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);

export const ended = (detail = "This call has ended.") =>
  new OrchestratorLiveError({ status: 409, detail });

export interface AgentCallLiveRuntime {
  readonly settingsService: ServerSettingsService["Service"];
  readonly secrets: ServerSecretStore["Service"];
  readonly agents: VmAgentStore["Service"];
  readonly agentById: ReturnType<typeof makeCallAgentLookup>;
  readonly calls: AgentCalls["Service"];
  readonly engine: OrchestrationEngineService["Service"];
  readonly projections: ProjectionSnapshotQuery["Service"];
  readonly obligations: ThreadWorkObligationRepository["Service"];
  readonly http: HttpClient.HttpClient;
  readonly semaphore: Semaphore.Semaphore;
  readonly sessions: Map<string, CallSession>;
  readonly claimAttempts: Map<AgentCallId, { attemptId: string; deviceLabel: string }>;
  readonly nowMs: Effect.Effect<number>;
}
