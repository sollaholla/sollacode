// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  AgentCallError,
  DEFAULT_XAI_REALTIME_MODEL,
  OPENAI_LIVE_MODEL,
  type AgentCall,
  type AgentCallGrokSessionStartInput,
  type AgentCallGrokSessionStartResult,
  type AgentCallId,
  type AgentCallParticipantInput,
  type AgentCallRoster,
  type AgentCallSessionStartInput,
  type ThreadId,
  type VmAgent,
} from "@t3tools/contracts";
import { agentCallVoiceOn, type AgentCallEngine } from "@t3tools/shared/agentCallVoice";
import { pastConversationNote } from "@t3tools/shared/pastConversation";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpClient } from "effect/unstable/http";

import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import {
  describeMintFailure,
  isQuotaExhausted,
  mintRealtimeToken,
  quotaExhaustedMessage,
  resolveOrchestratorApiKey,
} from "../../orchestrator/OrchestratorCredentials.ts";
import {
  createGptLiveSession,
  OrchestratorLiveError,
} from "../../orchestrator/OrchestratorLive.ts";
import { agentCallKeyMissingMessage } from "../AgentCalls.ts";
import { callParticipantFor, callRoster } from "../agentCallGroup.ts";
import { agentCallInstructions } from "./instructionsAndSpeech.ts";
import {
  ended,
  MAX_CALL_SESSIONS,
  SESSION_MAX_AGE_MS,
  type AgentCallLiveRuntime,
} from "./sessionTypes.ts";

export function makeSessionLifecycle(rt: AgentCallLiveRuntime) {
  const {
    settingsService,
    secrets,
    agents,
    agentById,
    calls,
    projections,
    http,
    sessions,
    claimAttempts,
    nowMs,
  } = rt;

  /** Drops sessions whose call is over (hung up, lease lapsed) or that outlived the cap. */
  const prune = Effect.gen(function* () {
    const now = yield* nowMs;
    for (const [id, session] of sessions) {
      const call = yield* calls.get(session.callId);
      if (
        now - session.createdAt > SESSION_MAX_AGE_MS ||
        Option.isNone(call) ||
        call.value.status !== "active"
      )
        sessions.delete(id);
    }
    for (const callId of claimAttempts.keys()) {
      const call = yield* calls.get(callId);
      if (Option.isNone(call) || call.value.status !== "active") claimAttempts.delete(callId);
    }
  });

  /**
   * Fails a claimed call whose voice could not open. A start cut off midway
   * (the device's link dropped the request) leaves the claim for the
   * device's retry of the same attempt; the lease ends it if none comes.
   */
  const failUnlessCut =
    (callId: AgentCallId) =>
    <E>(cause: Cause.Cause<E>) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : calls.fail(callId);

  /** Who a call's voice can transfer to or add; empty when the workspace can't be read. */
  const readRoster = (agent: VmAgent) =>
    agents.list().pipe(
      Effect.map((all) => callRoster({ agent, agents: all })),
      Effect.orElseSucceed((): AgentCallRoster => ({ entries: [] })),
    );

  /**
   * Checks the call can open voice on `engine` and claims it for
   * `deviceLabel`: the agent, the engine's key, the session cap. A call that
   * can never connect is failed, so it stops ringing everywhere. A retry of
   * the attempt that already claimed it, from the same device, takes it over
   * again: the sessions that attempt opened are dropped, since their answers
   * never reached the device.
   */
  const claimFor = Effect.fnUntraced(function* (
    callId: AgentCallId,
    deviceLabel: string,
    engine: AgentCallEngine,
    attemptId: string | undefined,
  ) {
    const call = yield* calls.get(callId);
    if (Option.isNone(call)) return yield* ended();
    const agent = yield* agentById(call.value.vmAgentId).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(agent) || agent.value.threadId === null) {
      yield* calls.fail(callId);
      return yield* ended("That agent has no chat to call.");
    }
    const key = yield* resolveOrchestratorApiKey(engine === "grok" ? "xai" : "openai").pipe(
      Effect.provideService(ServerSecretStore, secrets),
    );
    if (Option.isNone(key)) {
      yield* calls.fail(callId);
      return yield* ended(agentCallKeyMissingMessage(engine));
    }
    const { orchestrator: settings } = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () => new OrchestratorLiveError({ status: 502, detail: "Could not read voice settings." }),
      ),
    );
    const held = claimAttempts.get(callId);
    const retried =
      attemptId !== undefined &&
      held?.attemptId === attemptId &&
      held.deviceLabel === deviceLabel &&
      call.value.status === "active";
    if (retried) {
      for (const [id, session] of sessions) if (session.callId === callId) sessions.delete(id);
      if (!(yield* calls.renew(callId))) return yield* ended();
    }
    yield* prune;
    if (sessions.size >= MAX_CALL_SESSIONS)
      return yield* new OrchestratorLiveError({
        status: 429,
        detail: "Too many live calls. End another call first.",
      });
    const claimed = retried
      ? call.value
      : yield* calls
          .claim(callId, deviceLabel)
          .pipe(Effect.mapError((error) => ended(error.detail)));
    if (attemptId !== undefined) claimAttempts.set(callId, { attemptId, deviceLabel });
    const roster = yield* readRoster(agent.value);
    const threadId = agent.value.threadId;
    return {
      agent: agent.value,
      threadId,
      key: key.value,
      settings,
      claimed,
      roster,
      // Each agent speaks with its own voice, chosen or from its character.
      voice: agentCallVoiceOn(agent.value, engine),
      instructions: agentCallInstructions({
        name: agent.value.name,
        purpose: agent.value.purpose,
        language: settings.language,
        direction: claimed.direction,
        topic: claimed.topic,
        forApproval: claimed.reason === "approval",
        engine,
      }),
    };
  });

  /** Holds a started voice session's call state; delegations and heartbeats find it by id. */
  const keepSession = Effect.fnUntraced(function* (
    sessionId: string,
    callId: AgentCallId,
    engine: AgentCallEngine,
    opened: {
      readonly threadId: ThreadId;
      readonly agent: VmAgent;
      readonly roster: AgentCallRoster;
      readonly claimed: Pick<AgentCall, "reason" | "topic">;
    },
  ) {
    sessions.set(sessionId, {
      callId,
      engine,
      threadId: opened.threadId,
      agentName: opened.agent.name,
      approvalTopic: opened.claimed.reason === "approval" ? opened.claimed.topic : null,
      roster: opened.roster,
      createdAt: yield* nowMs,
      forwardedFragments: new Set(),
      answeredRequestIds: new Set(),
      lastSequence: 0,
      newest: null,
      active: null,
      lastDelivery: { sequence: 0, targets: [] },
      speech: new Map(),
      awaitingWords: new Set(),
      requests: new Map(),
    });
  });

  /** Claims the call for `deviceLabel` and opens GPT-Live as the agent. */
  const start = Effect.fn("AgentCallLive.start")(function* (
    input: AgentCallSessionStartInput,
    deviceLabel: string,
  ) {
    const opened = yield* claimFor(input.callId, deviceLabel, "gpt-live", input.attemptId);
    const created = yield* createGptLiveSession(http, {
      key: opened.key,
      instructions: opened.instructions,
      voice: opened.voice,
      history: input.history,
      sdp: input.sdp,
    }).pipe(Effect.onError(failUnlessCut(input.callId)));
    yield* keepSession(created.sessionId, input.callId, "gpt-live", opened);
    yield* Effect.logInfo("agent call GPT-Live session created", {
      model: OPENAI_LIVE_MODEL,
      voice: opened.voice,
      agentId: opened.agent.vmAgentId,
      direction: opened.claimed.direction,
      rosterSize: opened.roster.entries.length,
    });
    return {
      sessionId: created.sessionId,
      sdp: created.sdp,
      model: OPENAI_LIVE_MODEL,
      voice: opened.voice,
      agentName: opened.agent.name,
    };
  });

  /**
   * Claims the call for `deviceLabel` and mints a short-lived xAI client
   * secret for the device's Grok Voice WebSocket. The device sends the
   * returned instructions itself; everything after that (delegation,
   * heartbeat, release) is the same as a GPT-Live call's.
   */
  const startGrok = Effect.fn("AgentCallLive.startGrok")(function* (
    input: AgentCallGrokSessionStartInput,
    deviceLabel: string,
  ): Effect.fn.Return<AgentCallGrokSessionStartResult, OrchestratorLiveError> {
    const opened = yield* claimFor(input.callId, deviceLabel, "grok", input.attemptId);
    const model = DEFAULT_XAI_REALTIME_MODEL;
    const token = yield* mintRealtimeToken({ provider: "xai", model, voice: opened.voice }).pipe(
      Effect.provideService(ServerSecretStore, secrets),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError((error) => {
        const detail = error._tag === "OrchestratorTokenMintError" ? (error.detail ?? "") : "";
        const status = error._tag === "OrchestratorTokenMintError" ? error.status : undefined;
        return new OrchestratorLiveError({
          status: 502,
          detail: isQuotaExhausted(status, detail)
            ? quotaExhaustedMessage("xai")
            : (describeMintFailure(detail) ?? "Grok Voice could not start the call."),
        });
      }),
      Effect.onError(failUnlessCut(input.callId)),
    );
    const past = pastConversationNote(
      input.history.at(-1)?.createdAt,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
    const sessionId = `grok-call-${NodeCrypto.randomUUID()}`;
    yield* keepSession(sessionId, input.callId, "grok", opened);
    yield* Effect.logInfo("agent call Grok Voice session created", {
      model,
      voice: opened.voice,
      agentId: opened.agent.vmAgentId,
      direction: opened.claimed.direction,
      rosterSize: opened.roster.entries.length,
    });
    return {
      sessionId,
      clientSecret: token.value,
      model,
      voice: opened.voice,
      agentName: opened.agent.name,
      instructions: [
        opened.instructions,
        // GPT-Live takes the start history as conversation items; here it is context.
        ...(input.history.length > 0
          ? [
              `Your recent conversation with the person, for context. ${past}`.trim(),
              ...input.history
                .slice(-12)
                .map((entry) => `${entry.role}: ${entry.text.slice(0, 600)}`),
            ]
          : []),
      ].join("\n"),
    };
  });

  /** The session of a call that is still live, its lease renewed; 409 once it is over. */
  const liveSession = Effect.fnUntraced(function* (sessionId: string) {
    yield* prune;
    const session = sessions.get(sessionId);
    if (!session || !(yield* calls.renew(session.callId))) return yield* ended();
    return session;
  });

  /** The chat a live call's voice speaks for; ended once the call is over. */
  const speaksFor = (sessionId: string) =>
    liveSession(sessionId).pipe(Effect.map((session) => session.threadId));

  /** The roster a live call's voice started with; ended once no session holds the call. */
  const roster = Effect.fn("AgentCallLive.roster")(function* (callId: AgentCallId) {
    yield* prune;
    for (const session of sessions.values()) if (session.callId === callId) return session.roster;
    return yield* new AgentCallError({ detail: "This call has ended." });
  });

  /**
   * Adds an agent to an active call by its main chat (see
   * `callParticipantFor`); plain chats are refused.
   */
  const addParticipant = Effect.fn("AgentCallLive.addParticipant")(function* (
    input: AgentCallParticipantInput,
  ) {
    const [thread, owner] = yield* Effect.all([
      projections.getThreadShellById(input.threadId),
      agents.getByThreadId(input.threadId),
    ]).pipe(Effect.mapError(() => new AgentCallError({ detail: "Could not look up that chat." })));
    const participant = callParticipantFor({
      threadId: input.threadId,
      thread: Option.getOrNull(thread),
      agent: Option.getOrNull(owner),
    });
    if ("refusal" in participant) return yield* new AgentCallError({ detail: participant.refusal });
    return yield* calls.addParticipant(input.callId, participant);
  });

  /** Takes a chat off a call. Idempotent. */
  const removeParticipant = (input: AgentCallParticipantInput) =>
    calls.removeParticipant(input.callId, input.threadId);

  /**
   * The device holding the call is still there; 409 once the call is over.
   * Never waits behind a delegation: the renewal is atomic in AgentCalls.
   */
  const heartbeat = (sessionId: string) => liveSession(sessionId).pipe(Effect.asVoid);

  /** Frees the voice session and hangs up its call. */
  const release = (sessionId: string) =>
    Effect.gen(function* () {
      const session = sessions.get(sessionId);
      sessions.delete(sessionId);
      if (session) yield* calls.end(session.callId);
    });

  return {
    start,
    startGrok,
    liveSession,
    speaksFor,
    roster,
    addParticipant,
    removeParticipant,
    heartbeat,
    release,
  };
}

export type SessionLifecycle = ReturnType<typeof makeSessionLifecycle>;
