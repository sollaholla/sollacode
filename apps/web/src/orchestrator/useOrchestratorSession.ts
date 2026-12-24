import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type OrchestratorVoiceProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";

import { isAgentCallLive, sayVoiceWaitsForCall } from "../agentCall/agentCallActivity";
import {
  getClientSettings,
  usePrimarySettings,
  useUpdatePrimarySettings,
} from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";
import { useProjects, useThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { primaryServerProvidersAtom } from "../state/server";
import { readPreparedConnection } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  forgetAwaitedWork,
  initialAwaitedWorkState,
  noteSessionEnded,
  noteWoke,
  rememberAwaitedWork,
  resetWakeBudget,
  type AwaitedWork,
  type AwaitedWorkState,
} from "./awaitedWork";
import { createCallNews } from "./callNews";
import { isEchoProneDevice, resolveInterruptWhileSpeaking } from "./echoProneDevice";
import { buildHangUpHandoff } from "./hangUpHandoff";
import { useLiveUsageStore } from "./liveUsageStore";
import { readPreferredMicrophone } from "./microphones";
import { createVoiceSession, type VoiceSession, type VoiceSessionState } from "./realtimeSession";
import { decideReconnect } from "./reconnect";
import { createSpokenLines } from "./spokenLines";
import { MAX_TOOL_LOG_ENTRIES, type OrchestratorToolLogEntry } from "./toolRegistry";
import { executeOrchestratorTool } from "./tools";
import {
  isRepeatedAssistantLine,
  isRepeatedUserLine,
  type TranscriptLine,
} from "./transcriptDedupe";
import { appendUsage, clearUsage, loadUsageDays } from "./usageStore";
import type { UsageDay } from "./usageTracking";
import { useOrchestratorThread } from "./useOrchestratorThread";
import { resolveVoiceCuePolicy } from "./voiceCues";
import {
  cancelReconnectLifecycle,
  deliverOrQueueAnnouncement,
  deliverOrQueueWakeLine,
  shouldReconnectAfterBackoff,
  shouldStopForDisabledFeature,
} from "./voiceSessionLifecycle";
import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import {
  fetchRecentThreadHistory,
  MAX_TRANSCRIPT_ENTRIES,
  type ActiveVoiceSessionInfo,
  type RealtimeSettingPatch,
  type VoiceAudioLevels,
  type VoiceTranscriptEntry,
} from "./session/threadSnapshot";
import {
  useOrchestratorBubbleBridge,
  useVoiceDeviceEffects,
} from "./session/useSessionDeviceEffects";
import { useThreadToolActions } from "./session/useThreadToolActions";
import { useWorkspaceToolActions } from "./session/useWorkspaceToolActions";
import { useOrchestratorWorld, useWorldAnnouncements } from "./session/useWorldAndAnnouncements";

export { fetchRecentThreadHistory };

/**
 * Whether the last thing voice reported was a fault or just an explanation.
 * Both reach the user; only one should be dressed as a failure.
 */
export type VoiceIssueSeverity = "error" | "notice";

export interface VoiceIssue {
  readonly message: string;
  readonly severity: VoiceIssueSeverity;
}

export interface OrchestratorSessionApi {
  readonly state: VoiceSessionState;
  readonly error: string | null;
  /** Severity of `error`; null exactly when `error` is null. */
  readonly errorSeverity: VoiceIssueSeverity | null;
  readonly transcript: ReadonlyArray<VoiceTranscriptEntry>;
  /**
   * Live microphone and playback levels, 0..1.
   *
   * A subscription rather than state on purpose: these arrive at
   * animation-frame rate, and putting them through React would re-render the
   * whole overlay sixty times a second to move one shadow. Subscribers write
   * to a DOM node directly.
   *
   * Returns an unsubscribe function. Safe to call when no session is running —
   * the listener simply never fires.
   */
  readonly subscribeLevels: (listener: (levels: VoiceAudioLevels) => void) => () => void;
  /**
   * The assistant holds the floor while nothing is audible — the "let me check
   * that…" pause during a tool call.
   *
   * State rather than the ref the bubble publisher uses, because the overlay
   * renders from it: without this the mobile orb had no way to tell that pause
   * from an open microphone and showed both as an idle listening state, which
   * is the one moment the user most needs to know they cannot speak.
   */
  readonly working: boolean;
  /** Effective setting; may be safely forced off on an echo-prone handheld. */
  readonly canInterrupt: boolean;
  readonly canStart: boolean;
  readonly start: () => void;
  readonly stop: () => void;
  readonly toggle: () => void;
  /** Model the running session was minted with; null when nothing is running. */
  readonly activeModel: string | null;
  /**
   * Changes the realtime model the *voice* session speaks with, restarting a
   * live session so it applies now. Unrelated to the model the orchestrator
   * thread uses for typed chat, which is chosen in the composer.
   */
  readonly setOrchestratorModel: (model: string) => Promise<void>;
  readonly applyOrchestratorRealtime: (patch: {
    readonly provider?: OrchestratorVoiceProvider;
    readonly model?: string;
    readonly voice?: string;
  }) => Promise<void>;
  /** Most recent tool calls, newest first, for the settings pane. */
  readonly toolLog: ReadonlyArray<OrchestratorToolLogEntry>;
  /** Daily-per-model usage history, for the settings usage view. */
  readonly usageDays: ReadonlyArray<UsageDay>;
  readonly clearUsageHistory: () => void;
}

/**
 * Owns the single voice session and the proactive announcements.
 *
 * The world is diffed on every shell change; the resulting transitions are read
 * out only while a session is live. When no session is running the diff still
 * advances the baseline, so reconnecting does not replay everything that
 * happened while the mic was off.
 */
export function useOrchestratorSession(): OrchestratorSessionApi {
  const settings = usePrimarySettings();
  const updatePrimarySettings = useUpdatePrimarySettings();
  const shells = useThreadShells();
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const orchestratorTarget = useOrchestratorThread();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const startThreadTurn = useAtomCommand(threadEnvironment.enqueueTurn, { reportFailure: false });
  const recordVoiceTranscript = useAtomCommand(threadEnvironment.recordVoiceTranscript, {
    reportFailure: false,
  });

  const [state, setState] = useState<VoiceSessionState>("idle");
  // One piece of state rather than a message plus a parallel severity flag: the
  // two can never disagree, and every existing `setError` call site keeps its
  // shape. Severity exists because not everything reported here is a fault —
  // "stopped after N seconds of silence" is the session doing what it was told.
  const [issue, setIssue] = useState<VoiceIssue | null>(null);
  const setError = useCallback((message: string | null) => {
    setIssue(message === null ? null : { message, severity: "error" });
  }, []);
  const setNotice = useCallback((message: string) => {
    setIssue({ message, severity: "notice" });
  }, []);
  const error = issue?.message ?? null;
  const errorSeverity = issue?.severity ?? null;
  const [activeSession, setActiveSession] = useState<ActiveVoiceSessionInfo | null>(null);
  const [toolLog, setToolLog] = useState<ReadonlyArray<OrchestratorToolLogEntry>>([]);
  const [usageDays, setUsageDays] = useState<ReadonlyArray<UsageDay>>(() => loadUsageDays());
  const [transcript, setTranscript] = useState<ReadonlyArray<VoiceTranscriptEntry>>([]);

  const sessionRef = useRef<VoiceSession | null>(null);
  // A start() is asynchronous (it reads recent history first); this generation
  // counter cancels a stale start when stop() lands before the session exists.
  const startGenerationRef = useRef(0);
  // What the orchestrator owes the user an answer on, and whether the last
  // session closed in a way that permits reopening the microphone.
  const awaitedRef = useRef<AwaitedWorkState>(initialAwaitedWorkState);
  // Spoken once the woken session is actually listening; announce() is a no-op
  // before then, which would drop the very line the wake-up exists to deliver.
  const pendingWakeLinesRef = useRef<Array<string>>([]);
  /**
   * The pending reconnect, so turning voice off can actually turn it off.
   *
   * During the backoff `sessionRef.current` is null — that is what the backoff
   * means — so every "is a session running" check answers no while a new one is
   * seconds from being created. The handle is the only way to reach in and
   * stop it.
   */
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current === null) return;
    clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
  }, []);
  // `start` is declared below callbacks that need to invoke it asynchronously;
  // going through a ref avoids circular dependencies and effect churn.
  const startRef = useRef<(() => void) | null>(null);
  /** Live session state, readable from callbacks without re-creating them. */
  const stateRef = useLatestRef(state);
  /** The last line actually recorded, for the repeat guard below. */
  const lastTranscriptLineRef = useRef<TranscriptLine | null>(null);
  // For the hang-up handoff: whether this call said anything, and its last line.
  const callSpokeRef = useRef(false);
  const lastAssistantLineRef = useRef<string | null>(null);
  /** A voice/model change that arrived mid-answer and is waiting to apply. */
  const pendingRestartRef = useRef(false);
  /** Attempts made for the current drop; reset once a session comes up. */
  const reconnectAttemptsRef = useRef(0);
  /** False once the user deliberately stops, so a drop is not chased. */
  const sessionWantedRef = useRef(false);

  const orchestrator = settings.orchestrator;
  const canInterrupt = resolveInterruptWhileSpeaking({
    setting: orchestrator.interruptWhileSpeaking,
    echoProne: isEchoProneDevice(),
  });
  const orchestratorEnabledRef = useLatestRef(orchestrator.enabled);
  const authorityRef = useLatestRef(orchestrator.authority);
  const confirmDestructiveRef = useLatestRef(orchestrator.confirmDestructiveActions);
  const orchestratorTargetRef = useLatestRef(orchestratorTarget);
  const activeSessionRef = useLatestRef(activeSession);

  const { world, getWorld, rememberRenamedThreadTitle } = useOrchestratorWorld({
    shells,
    projects,
    primaryEnvironmentId,
  });

  /** Holds news of other chats while the person waits for an answer. */
  const [callNews] = useState(() =>
    createCallNews({
      say: (text) => sessionRef.current?.announce(text) ?? false,
      stillTrue: ({ kind, threadKey }) => {
        const waitingOn = getWorld().get(threadKey)?.waitingOn;
        if (kind === "approval-needed") return waitingOn === "approval";
        return kind !== "input-needed" || waitingOn === "user-input";
      },
    }),
  );

  const {
    working,
    isWorking,
    clearWorking,
    updateWorking,
    subscribeLevels,
    publishBubbleStatus,
    publishBubbleLevels,
  } = useOrchestratorBubbleBridge(orchestrator.floatingBubble);

  // ── Transcript persistence ─────────────────────────────────────
  // Every utterance becomes a real (turn-less) message in the orchestrator
  // thread, so typing there later continues the spoken conversation.
  const recordSpokenLine = useCallback(
    (entry: VoiceTranscriptEntry, at: Date) => {
      const target = orchestratorTargetRef.current;
      if (target === null || entry.text.trim().length === 0) return;
      void recordVoiceTranscript({
        environmentId: EnvironmentId.make(target.ref.environmentId),
        input: {
          threadId: ThreadId.make(target.ref.threadId),
          entries: [
            {
              messageId: MessageId.make(randomUUID()),
              role: entry.role,
              text: entry.text,
            },
          ],
          createdAt: at.toISOString(),
        },
      });
    },
    [recordVoiceTranscript],
  );
  const spokenLines = useMemo(() => createSpokenLines(recordSpokenLine), [recordSpokenLine]);

  // ── Tool call log ──────────────────────────────────────────────
  // Newest first. Mirrored to the console so a session can be debugged from
  // devtools without opening settings, and surfaced in the orchestrator
  // settings pane so "what did it just do, and why?" is answerable after the
  // fact rather than only while it is speaking.
  const recordToolCall = useCallback((entry: OrchestratorToolLogEntry) => {
    console.info(
      `[orchestrator] ${entry.name} — ${entry.reason ?? "no reason given"} → ${entry.outcome}: ${entry.detail} (${entry.durationMs}ms)`,
    );
    setToolLog((previous) => [entry, ...previous].slice(0, MAX_TOOL_LOG_ENTRIES));
  }, []);

  const onAwaitedWork = useCallback((work: AwaitedWork) => {
    awaitedRef.current = rememberAwaitedWork(awaitedRef.current, work);
  }, []);

  const {
    sendToThread,
    interruptThread,
    planThreadSettings,
    applyThreadSettings,
    readProposedPlans,
    createThread,
    readThread,
    setThreadSettled,
    closeProposedPlan,
    createSideChat,
    renameThread,
  } = useThreadToolActions({
    shells,
    projects,
    providers,
    settings,
    getWorld,
    onAwaitedWork,
    rememberRenamedThreadTitle,
  });

  const {
    describeSelf,
    describeRuntime,
    describeUsage,
    lookup,
    runCommand,
    openWebsite,
    listProjects,
    createProjectFromFolder,
    inspectProject,
    listTerminals,
    readTerminal,
    writeTerminal,
  } = useWorkspaceToolActions({
    orchestrator,
    activeSession,
    environments,
    primaryEnvironmentId,
    projects,
    providers,
    usageDays,
    getWorld,
  });

  /**
   * Tells the orchestrator's text chat the call ended with something still
   * open, so it carries on in writing. Only when the person ends the call: a
   * settings restart or the feature being switched off is not a hang-up.
   */
  const handOffToText = useCallback(() => {
    // The chat gets the spoken lines with this message.
    spokenLines.flush();
    const message = buildHangUpHandoff({
      awaited: awaitedRef.current.items,
      workingAtHangUp: isWorking(),
      lastAssistantLine: lastAssistantLineRef.current,
      spokeThisCall: callSpokeRef.current,
      nowMs: Date.now(),
    });
    callSpokeRef.current = false;
    lastAssistantLineRef.current = null;
    const target = orchestratorTargetRef.current;
    if (message === null || target === null) return;
    void startThreadTurn({
      environmentId: EnvironmentId.make(target.ref.environmentId),
      input: {
        threadId: ThreadId.make(target.ref.threadId),
        message: {
          messageId: MessageId.make(randomUUID()),
          role: "user",
          text: message,
          // The app wrote this, not the person.
          inputOrigin: "agent-loop",
          attachments: [],
        },
        modelSelection: target.shell.modelSelection,
        runtimeMode: target.shell.runtimeMode,
        interactionMode: target.shell.interactionMode,
        createdAt: new Date().toISOString(),
      },
    });
  }, [isWorking, spokenLines, startThreadTurn]);

  const stopSession = useCallback(
    (hangUp: boolean) => {
      if (hangUp && sessionRef.current !== null) handOffToText();
      // Deliberate stop: a later drop must not be chased.
      sessionWantedRef.current = false;
      reconnectAttemptsRef.current = 0;
      clearReconnectTimer();
      startGenerationRef.current += 1;
      sessionRef.current?.stop();
      sessionRef.current = null;
      // Stopping mid tool call would otherwise leave "working" latched: the
      // session that was going to report false is gone, and the next session's
      // report dedupe starts at false, so nobody ever says it again.
      clearWorking();
      // Stopping by hand is a decision, not a lull. Anything the orchestrator was
      // waiting on stays recorded, but nothing may reopen the microphone until
      // the user starts it again themselves.
      awaitedRef.current = noteSessionEnded(awaitedRef.current, "user");
      pendingWakeLinesRef.current = [];
      if (hangUp) callNews.end();
      setState("idle");
      setActiveSession(null);
      publishBubbleStatus("idle");
    },
    [callNews, clearReconnectTimer, clearWorking, handOffToText, publishBubbleStatus],
  );
  /** The person ending the call. */
  const stop = useCallback(() => stopSession(true), [stopSession]);
  /** Ending the session for a reason of the app's own, such as a restart. */
  const stopQuietly = useCallback(() => stopSession(false), [stopSession]);

  /**
   * The spoken "that's all" / "be quiet". Hands-free is the whole point of the
   * feature: someone walking with headphones cannot reach for a button, and
   * telling them to is not an answer.
   *
   * "stop" defers to `endAfterReply` so the goodbye is actually spoken — closing
   * the moment the tool is called cut the farewell in half and read as a crash.
   */
  const endVoiceSession = useCallback((mode: "stop" | "hush") => {
    const session = sessionRef.current;
    if (session === null) return;
    if (mode === "hush") {
      session.hush();
      return;
    }
    session.endAfterReply();
  }, []);

  /**
   * Persists a voice-session setting and puts it on the air immediately.
   *
   * Both the voice and the realtime model are minted with the session token, so
   * neither can genuinely change mid-conversation — but "it will apply next
   * time" is a strange answer to someone who just changed a setting, and next
   * time might be hours away. If a session is live it is torn down and
   * restarted, which is the only way the change can take effect at once.
   *
   * These settings belong to the *voice* session alone. Typing to the
   * orchestrator uses its thread's own model, chosen in the composer like any
   * other thread's.
   */
  const applyRealtimeSetting = useCallback(
    async (patch: RealtimeSettingPatch) => {
      await updatePrimarySettings({ orchestrator: patch });
      if (sessionRef.current === null) return;
      // Mid-answer, the restart waits. Tearing the session down while a reply
      // is playing cut the sentence off and left the user with a dead
      // microphone to restart by hand — the change is not urgent enough to be
      // worth that. `pendingRestartRef` is picked up the moment the session
      // goes quiet, so it still applies without anyone touching anything.
      if (stateRef.current === "speaking") {
        pendingRestartRef.current = true;
        return;
      }
      stopQuietly();
      // The settings write has resolved, so the restart mints its token against
      // the new value. Deferred a tick so the teardown's state updates land
      // first and `start` sees no session in flight.
      setTimeout(() => startRef.current?.(), 0);
    },
    [updatePrimarySettings, stopQuietly],
  );

  const setOrchestratorVoice = useCallback(
    (voice: string) => applyRealtimeSetting({ voice }),
    [applyRealtimeSetting],
  );

  const setOrchestratorModel = useCallback(
    (model: string) => applyRealtimeSetting({ model }),
    [applyRealtimeSetting],
  );

  const applyOrchestratorRealtime = applyRealtimeSetting;

  const start = useCallback(() => {
    if (sessionRef.current !== null) return;
    // One microphone per device: the keybinding, the bubble and the
    // awaited-work wake all land here, and none may cut into an agent call.
    if (isAgentCallLive()) return;
    // From here a drop is worth chasing; `stop` clears this again.
    sessionWantedRef.current = true;
    if (primaryEnvironmentId === null) {
      setError("No environment is connected.");
      return;
    }

    const prepared = readPreparedConnection(primaryEnvironmentId);
    if (prepared === null) {
      setError("The environment is still connecting.");
      return;
    }

    setError(null);
    callNews.begin();
    setState("connecting");
    publishBubbleStatus("connecting");
    callSpokeRef.current = false;
    lastAssistantLineRef.current = null;

    const generation = (startGenerationRef.current += 1);
    void (async () => {
      // Read the thread's recent exchanges from the environment that owns the
      // orchestrator thread; bounded so a slow server cannot hold the mic.
      // The orchestrator thread has a reserved literal id, so its history can be
      // fetched without waiting for the thread row to resolve. Keying this off
      // the resolved target meant that starting voice before the shell had
      // loaded silently produced an empty history, and the session opened with
      // no memory of the conversation the user was in the middle of.
      const target = orchestratorTargetRef.current;
      const historyConnection =
        (target === null ? null : readPreparedConnection(target.ref.environmentId)) ?? prepared;
      // Awaited before anything is created, so a rejection here would otherwise
      // escape into the `void` below and leave the UI stuck on "connecting"
      // forever with nothing to explain it — the silent stall this feature is
      // supposed to have stopped doing.
      let recentHistory: Awaited<ReturnType<typeof fetchRecentThreadHistory>>;
      try {
        recentHistory = await fetchRecentThreadHistory({
          httpBaseUrl: historyConnection.httpBaseUrl,
          bearerToken: historyConnection.httpAuthorization?.token ?? null,
        });
      } catch (cause) {
        if (generation !== startGenerationRef.current) return;
        setState("idle");
        publishBubbleStatus("idle");
        setError(
          `Voice could not start: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return;
      }
      if (generation !== startGenerationRef.current) return;

      const session = createVoiceSession(
        {
          model: orchestrator.model,
          httpBaseUrl: prepared.httpBaseUrl,
          bearerToken: prepared.httpAuthorization?.token ?? null,
          authority: orchestrator.authority,
          confirmDestructiveActions: orchestrator.confirmDestructiveActions,
          language: orchestrator.language,
          recentHistory,
          ...(orchestrator.autoDisableOnSilence
            ? { silenceTimeoutSeconds: orchestrator.silenceTimeoutSeconds }
            : {}),
          // Read at each play rather than captured here, so muting cues in
          // settings lands mid-session without restarting voice.
          cuePolicy: () => resolveVoiceCuePolicy(getClientSettings()),
          voiceIsolation: orchestrator.voiceIsolation === true,
          microphoneId: readPreferredMicrophone(),
          // Forced off on a phone: with the speaker centimetres from the
          // microphone the assistant's own voice comes back in, gets
          // transcribed as the user, and the conversation runs away by itself.
          // The setting is honoured everywhere it can be.
          interruptWhileSpeaking: canInterrupt,
        },
        {
          onStateChange: (next) => {
            if (generation !== startGenerationRef.current) return;
            setState(next);
            if (next === "error") callNews.end();
            else callNews.setSpeaking(next === "speaking");
            // Up and listening: the drop is over, so the next one starts its
            // own budget rather than inheriting a spent one.
            if (next === "listening") {
              reconnectAttemptsRef.current = 0;
            }
            publishBubbleStatus(next);
            // announce() is a no-op until the session is listening, so a wake-up
            // line handed over any earlier would be silently dropped — which is
            // the whole failure this feature exists to fix.
            if (next === "listening" && pendingWakeLinesRef.current.length > 0) {
              const lines = pendingWakeLinesRef.current;
              pendingWakeLinesRef.current = [];
              for (const line of lines) sessionRef.current?.announce(line);
            }
          },
          onError: (message) => {
            if (generation === startGenerationRef.current) setError(message);
          },
          onWorkingChange: (isWorkingNow) => {
            if (generation !== startGenerationRef.current) return;
            updateWorking(isWorkingNow, stateRef.current);
            callNews.setWorking(isWorkingNow);
          },
          onAwaitingAnswer: (awaiting) => {
            if (generation === startGenerationRef.current) callNews.setAwaitingAnswer(awaiting);
          },
          onOtherNews: (wanted) => {
            if (generation === startGenerationRef.current) callNews.setWanted(wanted);
          },
          onSessionReady: (info) => {
            if (generation === startGenerationRef.current) setActiveSession(info);
          },
          onEndedByVoice: () => {
            if (generation !== startGenerationRef.current) return;
            // Spoken "goodbye" is as deliberate as pressing stop, so nothing may
            // reopen the microphone afterwards.
            handOffToText();
            sessionRef.current = null;
            awaitedRef.current = noteSessionEnded(awaitedRef.current, "user");
            pendingWakeLinesRef.current = [];
            callNews.end();
            setState("idle");
            setActiveSession(null);
            publishBubbleStatus("idle");
          },
          onConnectionLost: () => {
            if (generation !== startGenerationRef.current) return;
            // The next session tells the chat what this one did not get to.
            spokenLines.flush();
            sessionRef.current = null;
            setState("idle");
            const decision = decideReconnect({
              attemptsMade: reconnectAttemptsRef.current,
              wanted: sessionWantedRef.current,
            });
            if (decision.kind === "give-up") {
              callNews.end();
              setError(
                decision.reason === "attempts-exhausted"
                  ? "The connection dropped and could not be restored. Start voice again when you are back online."
                  : null,
              );
              return;
            }
            reconnectAttemptsRef.current = decision.attempt;
            // A dropped WebRTC session cannot be resumed — the token is spent
            // and the transport is gone — so this mints a new one and carries
            // on, which is nearly invisible for a brief drop.
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = null;
              // Enabled is checked here and not only at the stop() chokepoint
              // because disabling during the backoff sees no session to stop:
              // this timer IS the session at that moment.
              if (
                !shouldReconnectAfterBackoff({
                  sessionWanted: sessionWantedRef.current,
                  orchestratorEnabled: orchestratorEnabledRef.current,
                  hasActiveSession: sessionRef.current !== null,
                })
              ) {
                return;
              }
              startRef.current?.();
            }, decision.delayMs);
          },
          onIdleTimeout: () => {
            if (generation !== startGenerationRef.current) return;
            // Not an error: say plainly why the microphone closed, so it does
            // not look like a dropped connection.
            setNotice(
              `Voice stopped after ${orchestrator.silenceTimeoutSeconds} seconds of silence.`,
            );
            // The session ended on its own, so work the orchestrator promised to
            // report on may still reopen it. `stop()` overwrites this whenever
            // the user is the one who ended the session.
            sessionRef.current = null;
            awaitedRef.current = noteSessionEnded(awaitedRef.current, "idle-timeout");
            callNews.end();
          },
          onUsage: (usage) => {
            // Priced against the model this session actually minted, not the
            // one settings currently names — they diverge after an edit.
            const model = activeSessionRef.current?.model ?? orchestrator.model;
            setUsageDays(appendUsage({ model, usage, now: new Date() }));
          },
          onLiveUsage: (usage) => useLiveUsageStore.getState().record(usage),
          onLevels: (levels) => {
            if (generation === startGenerationRef.current) publishBubbleLevels(levels);
          },
          onTranscript: (entry) => {
            callNews.heard();
            // The user is here and talking, so the app is demonstrably not
            // waking itself into an empty room; the wake budget resets.
            if (entry.role === "user") {
              awaitedRef.current = resetWakeBudget(awaitedRef.current);
            }
            // The session's own guards against a doubled response depend on
            // frame ordering; this catches whatever gets past them, before the
            // duplicate reaches the screen *or* the stored thread.
            const nowMs = Date.now();
            if (
              isRepeatedAssistantLine({
                role: entry.role,
                text: entry.text,
                previous: lastTranscriptLineRef.current,
                nowMs,
              }) ||
              isRepeatedUserLine({
                role: entry.role,
                text: entry.text,
                previous: lastTranscriptLineRef.current,
                nowMs,
              })
            ) {
              return;
            }
            lastTranscriptLineRef.current = { role: entry.role, text: entry.text, atMs: nowMs };
            callSpokeRef.current = true;
            if (entry.role === "assistant") lastAssistantLineRef.current = entry.text;
            setTranscript((previous) => [...previous, entry].slice(-MAX_TRANSCRIPT_ENTRIES));
            spokenLines.add(entry);
          },
          onToolCall: (call) =>
            executeOrchestratorTool(
              {
                world: getWorld(),
                authority: authorityRef.current,
                confirmDestructiveActions: confirmDestructiveRef.current,
                sendToThread,
                interruptThread,
                renameThread,
                listProjects,
                createThread,
                createProject: createProjectFromFolder,
                createSideChat,
                setThreadSettled,
                readThread,
                lookup,
                inspectProject,
                endVoiceSession,
                setOtherNews: callNews.setWanted,
                setOrchestratorVoice,
                describeSelf,
                describeRuntime,
                describeUsage,
                readProposedPlans,
                closeProposedPlan,
                openWebsite,
                runCommand,
                listTerminals,
                readTerminal,
                writeTerminal,
                planThreadSettings,
                applyThreadSettings,
                onToolCall: recordToolCall,
              },
              call,
            ),
        },
      );
      sessionRef.current = session;
      void session.start();
    })();
  }, [
    applyThreadSettings,
    callNews,
    canInterrupt,
    closeProposedPlan,
    createProjectFromFolder,
    createSideChat,
    createThread,
    describeRuntime,
    describeSelf,
    describeUsage,
    endVoiceSession,
    getWorld,
    handOffToText,
    inspectProject,
    interruptThread,
    listProjects,
    listTerminals,
    lookup,
    openWebsite,
    orchestrator.authority,
    orchestrator.autoDisableOnSilence,
    orchestrator.confirmDestructiveActions,
    orchestrator.language,
    orchestrator.model,
    orchestrator.silenceTimeoutSeconds,
    orchestrator.voiceIsolation,
    spokenLines,
    planThreadSettings,
    primaryEnvironmentId,
    publishBubbleLevels,
    publishBubbleStatus,
    readProposedPlans,
    readTerminal,
    readThread,
    recordToolCall,
    renameThread,
    runCommand,
    sendToThread,
    setError,
    setNotice,
    setOrchestratorVoice,
    setThreadSettled,
    updateWorking,
    writeTerminal,
  ]);
  // Published for callbacks and effects that need to reopen the session without
  // taking `start` as a reactive dependency.
  useIsomorphicLayoutEffect(() => {
    startRef.current = start;
  });

  const getCurrentSession = useCallback(() => sessionRef.current, []);
  const getAwaitedWork = useCallback(() => awaitedRef.current, []);
  const forgetAwaited = useCallback((threadKey: string) => {
    awaitedRef.current = forgetAwaitedWork(awaitedRef.current, threadKey);
  }, []);
  const markAwaitedWoke = useCallback((threadKey: string) => {
    awaitedRef.current = noteWoke(awaitedRef.current, threadKey);
  }, []);
  const deliverAnnouncement = useCallback((targetSession: VoiceSession, text: string) => {
    deliverOrQueueAnnouncement({
      currentSession: sessionRef.current,
      targetSession,
      text,
      pendingWakeLines: pendingWakeLinesRef.current,
    });
  }, []);
  const deliverWakeLine = useCallback((line: string) => {
    deliverOrQueueWakeLine({
      liveSession: sessionRef.current,
      line,
      pendingWakeLines: pendingWakeLinesRef.current,
      startSession: () => startRef.current?.(),
    });
  }, []);

  useWorldAnnouncements({
    world,
    getWorld,
    spokenEvents: orchestrator.spokenEvents,
    wakeOnAwaitedResult: orchestrator.wakeOnAwaitedResult,
    orchestratorEnabled: orchestrator.enabled,
    getCurrentSession,
    getAwaitedWork,
    forgetAwaited,
    markAwaitedWoke,
    deliverAnnouncement,
    deliverWakeLine,
    recordToolCall,
    callNews,
  });

  // Tear the session down when the feature is switched off or the component
  // unmounts, so the microphone never outlives its owner.
  useEffect(() => {
    // `sessionWantedRef` too: during a reconnect backoff there is no session,
    // but there is an intent to make one, and switching the feature off must
    // cancel that intent — not watch a timer reopen the microphone in a few
    // seconds with the setting already off.
    if (
      shouldStopForDisabledFeature({
        enabled: orchestrator.enabled,
        hasSession: sessionRef.current !== null,
        sessionWanted: sessionWantedRef.current,
      })
    ) {
      stopQuietly();
      callNews.end();
    }
  }, [callNews, orchestrator.enabled, stopQuietly]);

  useEffect(
    () => () => {
      startGenerationRef.current += 1;
      // Intent dies with the owner: a reconnect timer surviving unmount would
      // open a session no UI can see or stop.
      cancelReconnectLifecycle({
        sessionWantedRef,
        reconnectTimerRef,
      });
      callNews.end();
      sessionRef.current?.stop();
    },
    [callNews],
  );

  // Set when a settings change arrived mid-answer; performed once the reply has
  // finished playing so nothing is cut off and nothing has to be restarted by
  // hand.
  useEffect(() => {
    if (!pendingRestartRef.current) return;
    if (state === "speaking" || state === "connecting") return;
    pendingRestartRef.current = false;
    if (sessionRef.current === null) return;
    stopQuietly();
    setTimeout(() => startRef.current?.(), 0);
  }, [state, stopQuietly]);

  const toggle = useCallback(() => {
    if (sessionRef.current !== null || state === "connecting") {
      stop();
      return;
    }
    // Pressed on purpose (the sidebar, the orb), so being refused is said aloud.
    if (isAgentCallLive()) {
      sayVoiceWaitsForCall();
      return;
    }
    start();
  }, [start, state, stop]);

  useVoiceDeviceEffects({
    state,
    working,
    pushToTalkMutesSystemAudio: settings.pushToTalkMutesSystemAudio,
    toggle,
  });

  return {
    state,
    error,
    errorSeverity,
    transcript,
    subscribeLevels,
    working,
    canInterrupt,
    canStart:
      orchestrator.enabled &&
      (orchestrator.provider === "xai"
        ? orchestrator.xaiApiKeyConfigured
        : orchestrator.openAiApiKeyConfigured),
    start,
    stop,
    toggle,
    activeModel: activeSession?.model ?? null,
    setOrchestratorModel,
    applyOrchestratorRealtime,
    toolLog,
    usageDays,
    clearUsageHistory: () => {
      clearUsage();
      setUsageDays([]);
    },
  };
}
