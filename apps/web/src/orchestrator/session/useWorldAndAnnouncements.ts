import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EnvironmentId, type OrchestratorSpokenEvents } from "@t3tools/contracts";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { readPreparedConnection } from "../../state/session";
import { vmAgentEnvironment } from "../../state/vmAgents";
import {
  buildWorld,
  diffWorlds,
  shouldAnnounceEvent,
  type OrchestratorEvent,
  type OrchestratorWorld,
  type ProjectLookupEntry,
} from "../events";
import { type CallNews, isWorkOfCall } from "../callNews";
import { buildCompletionAnnouncement, describeEventFallback } from "../completionSummary";
import { buildWakeAnnouncement, decideWake, type AwaitedWorkState } from "../awaitedWork";
import { shouldForgetAwaitedWorkOnEvent } from "../voiceSessionLifecycle";
import type { VoiceSession } from "../realtimeSession";
import type { OrchestratorToolLogEntry } from "../toolRegistry";
import {
  reconcilePendingThreadTitles,
  rememberPendingThreadTitle,
  type PendingThreadTitles,
} from "../threadTitleOverrides";
import { useLatestRef } from "~/hooks/useLatestRef";
import { COMPLETION_MESSAGE_FETCH_TIMEOUT_MS, fetchRecentThreadHistory } from "./threadSnapshot";

/** Stands in for the agent registry until an environment is connected. */
const EMPTY_AGENT_REGISTRY_ATOM = Atom.make(null).pipe(
  Atom.withLabel("orchestrator-agent-registry:empty"),
);

export interface UseOrchestratorWorldInput {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly primaryEnvironmentId: EnvironmentId | null;
}

export interface OrchestratorWorldController {
  readonly world: OrchestratorWorld;
  readonly getWorld: () => OrchestratorWorld;
  readonly rememberRenamedThreadTitle: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly title: string;
  }) => void;
}

/**
 * Projects live thread shells, projects, named background agents, and
 * optimistic pending thread-title overrides into the orchestrator world map.
 */
export function useOrchestratorWorld(
  input: UseOrchestratorWorldInput,
): OrchestratorWorldController {
  const { shells, projects, primaryEnvironmentId } = input;

  // Keyed the same way threads reference them, so a thread can name its project
  // without a second lookup at every call site.
  const projectLookup = useMemo(() => {
    const lookup = new Map<string, ProjectLookupEntry>();
    for (const project of projects) {
      lookup.set(`${project.environmentId}:${project.id}`, {
        title: project.title,
        workspaceRoot: project.workspaceRoot,
      });
    }
    return lookup;
  }, [projects]);

  // Named background agents' chat threads, so the world can tell Scout the
  // agent apart from a chat that merely runs in agent mode. Primary host only —
  // that is where named agents live.
  const agentsRegistryAtom = useMemo(
    () =>
      primaryEnvironmentId === null
        ? EMPTY_AGENT_REGISTRY_ATOM
        : vmAgentEnvironment.agents({ environmentId: primaryEnvironmentId, input: {} }),
    [primaryEnvironmentId],
  );
  const agentsRegistryResult = useAtomValue(agentsRegistryAtom);
  const backgroundAgentNames = useMemo(() => {
    const names = new Map<string, string>();
    if (agentsRegistryResult === null || primaryEnvironmentId === null) return names;
    const latest = Option.getOrNull(AsyncResult.value(agentsRegistryResult));
    if (latest === null || latest.type !== "snapshot") return names;
    for (const agent of latest.agents) {
      if (agent.threadId !== null) {
        names.set(`${primaryEnvironmentId}:${agent.threadId}`, agent.name);
      }
    }
    return names;
  }, [agentsRegistryResult, primaryEnvironmentId]);

  const rawWorld = useMemo(
    () => buildWorld(shells, undefined, projectLookup, backgroundAgentNames),
    [backgroundAgentNames, projectLookup, shells],
  );
  const [pendingThreadTitles, setPendingThreadTitles] = useState<PendingThreadTitles>(
    () => new Map(),
  );
  const pendingThreadTitlesRef = useRef<PendingThreadTitles>(pendingThreadTitles);
  const reconciledThreadTitles = useMemo(
    () => reconcilePendingThreadTitles(rawWorld, pendingThreadTitles, Date.now()),
    [pendingThreadTitles, rawWorld],
  );
  useEffect(() => {
    pendingThreadTitlesRef.current = reconciledThreadTitles.pending;
    if (reconciledThreadTitles.pending !== pendingThreadTitles) {
      setPendingThreadTitles(reconciledThreadTitles.pending);
    }
  }, [pendingThreadTitles, reconciledThreadTitles.pending]);

  const world = reconciledThreadTitles.world;
  // Kept in a ref so the tool executor always sees the latest world without
  // tearing down and rebuilding the session on every shell tick.
  const worldForToolsRef = useLatestRef(world);

  const getWorld = useCallback(() => worldForToolsRef.current, []);

  const rememberRenamedThreadTitle = useCallback(
    (rename: {
      readonly environmentId: string;
      readonly threadId: string;
      readonly title: string;
    }) => {
      // The dispatch receipt precedes the shell broadcast. Remember the
      // accepted title immediately so another voice command can refer to the
      // name it just assigned instead of briefly falling back to the old one.
      const threadKey = `${rename.environmentId}:${rename.threadId}`;
      pendingThreadTitlesRef.current = rememberPendingThreadTitle(pendingThreadTitlesRef.current, {
        threadKey,
        title: rename.title,
        nowMs: Date.now(),
      });
      const reconciled = reconcilePendingThreadTitles(
        worldForToolsRef.current,
        pendingThreadTitlesRef.current,
        Date.now(),
      );
      pendingThreadTitlesRef.current = reconciled.pending;
      setPendingThreadTitles(reconciled.pending);
      worldForToolsRef.current = reconciled.world;
    },
    [],
  );

  return {
    world,
    getWorld,
    rememberRenamedThreadTitle,
  };
}

export interface UseWorldAnnouncementsInput {
  readonly world: OrchestratorWorld;
  readonly getWorld: () => OrchestratorWorld;
  readonly spokenEvents: OrchestratorSpokenEvents;
  readonly wakeOnAwaitedResult: boolean;
  readonly orchestratorEnabled: boolean;
  readonly getCurrentSession: () => VoiceSession | null;
  readonly getAwaitedWork: () => AwaitedWorkState;
  readonly forgetAwaited: (threadKey: string) => void;
  readonly markAwaitedWoke: (threadKey: string) => void;
  readonly deliverAnnouncement: (targetSession: VoiceSession, text: string) => void;
  readonly deliverWakeLine: (line: string) => void;
  readonly recordToolCall: (entry: OrchestratorToolLogEntry) => void;
  /** Decides when news of other chats may be spoken. */
  readonly callNews: CallNews;
}

/**
 * Diffs the world on every shell change and reads out what changed. The
 * baseline advances whether or not a session is live, so turning the mic on
 * does not replay history.
 *
 * Events for work the orchestrator promised to report on can reopen a session
 * that closed on the silence timeout.
 */
export function useWorldAnnouncements(input: UseWorldAnnouncementsInput): void {
  const {
    world,
    getWorld,
    spokenEvents,
    wakeOnAwaitedResult,
    orchestratorEnabled,
    getCurrentSession,
    getAwaitedWork,
    forgetAwaited,
    markAwaitedWoke,
    deliverAnnouncement,
    deliverWakeLine,
    recordToolCall,
    callNews,
  } = input;

  const worldRef = useRef<OrchestratorWorld>(new Map());
  // When each thread+kind was last spoken, for the flap rate limit.
  const announcedEventsRef = useRef(new Map<string, number>());
  // Read inside the world-diff effect, which must not re-subscribe every time a
  // setting changes — and must not close over a stale copy either.
  const wakeOnAwaitedResultRef = useLatestRef(wakeOnAwaitedResult);
  const orchestratorEnabledRef = useLatestRef(orchestratorEnabled);
  const sessionHooksRef = useLatestRef({
    getCurrentSession,
    getAwaitedWork,
    forgetAwaited,
    markAwaitedWoke,
    deliverAnnouncement,
    deliverWakeLine,
  });

  /**
   * Reads the finished thread's closing message so the announcement can say
   * what it actually did. Bounded and fallible: a slow or unreachable host
   * degrades to the plain "it finished" line rather than delaying the news.
   */
  const announceCompletion = useCallback(
    async (event: OrchestratorEvent, speak: (text: string) => void) => {
      const snapshot = getWorld().get(event.threadKey);
      const connection = readPreparedConnection(EnvironmentId.make(event.environmentId));
      let lastMessage: string | undefined;
      if (connection !== null) {
        const history = await fetchRecentThreadHistory(
          {
            httpBaseUrl: connection.httpBaseUrl,
            bearerToken: connection.httpAuthorization?.token ?? null,
          },
          event.threadId,
          COMPLETION_MESSAGE_FETCH_TIMEOUT_MS,
        );
        for (let index = history.length - 1; index >= 0; index -= 1) {
          const entry = history[index];
          if (entry?.role === "assistant" && entry.text.trim().length > 0) {
            lastMessage = entry.text;
            break;
          }
        }
      }
      speak(
        buildCompletionAnnouncement({
          event,
          ...(lastMessage === undefined ? {} : { lastMessage }),
          ...(snapshot === undefined ? {} : { waitingOn: snapshot.waitingOn }),
          // The provider's own words for the failure, so the announcement can
          // say why rather than only that.
          ...(snapshot?.lastError ? { error: snapshot.lastError } : {}),
          ...(snapshot?.failureKind ? { failureKind: snapshot.failureKind } : {}),
        }),
      );
    },
    [getWorld],
  );

  useEffect(() => {
    const previous = worldRef.current;
    worldRef.current = world;

    const sessionHooks = sessionHooksRef.current;
    const session = sessionHooks.getCurrentSession();
    for (const event of diffWorlds(previous, world, spokenEvents)) {
      // A provider at its usage cap fails and retries in a tight loop, so one
      // thread can produce the same transition several times a minute. Speaking
      // each one buried the user under near-identical sentences (2026-08-23:
      // four back-to-back replies for one side-chat creation). One per minute
      // per thread and kind, live session or wake path alike.
      if (!shouldAnnounceEvent(announcedEventsRef.current, event, Date.now())) {
        recordToolCall({
          name: `event:${event.kind}`,
          reason: event.title,
          outcome: "error",
          detail: `${event.title} — suppressed, same event announced under a minute ago`,
          durationMs: 0,
          at: new Date().toISOString(),
        });
        continue;
      }
      if (session !== null) {
        const isCallWork =
          sessionHooks.getAwaitedWork().items.some((work) => work.threadKey === event.threadKey) ||
          isWorkOfCall(world, event.threadKey, callNews.startedAtMs());
        /** Whether to say it now; otherwise it waits, or is left out of the call. */
        const mayBeSaid = () => {
          const verdict = callNews.take(event, isCallWork);
          if (verdict === "say") return true;
          recordToolCall({
            name: `event:${event.kind}`,
            reason: event.title,
            outcome: "ok",
            detail:
              verdict === "hold"
                ? `${event.title}: held until the conversation is quiet`
                : `${event.title}: not said, other news is off for this call`,
            durationMs: 0,
            at: new Date().toISOString(),
          });
          return false;
        };
        if (!mayBeSaid()) continue;
        // A thread ending is the event worth real detail; the rest are one-liners
        // whose whole content is already in the transition itself.
        if (event.kind === "thread-finished" || event.kind === "thread-failed") {
          const threadKey = event.threadKey;
          recordToolCall({
            name: `event:${event.kind}`,
            reason: event.title,
            outcome: "ok",
            detail: `${event.title} — summarizing to announce`,
            durationMs: 0,
            at: new Date().toISOString(),
          });
          void announceCompletion(event, (text) => {
            // The person may have asked something while this was being read.
            if (!mayBeSaid()) return;
            callNews.heard();
            // The summary fetch takes seconds, and the session can die inside
            // them — at which point announce() refuses the text. Marking it
            // delivered anyway was how "I'll let you know when it's done"
            // ended in silence. Hand it to whichever session next reaches
            // listening instead; a deliberate stop clears that queue, so
            // stopped-by-hand still means quiet until they start again.
            sessionHooksRef.current.deliverAnnouncement(session, text);
          });
          // The result is on its way to the user one way or the other, so the
          // promise is kept.
          if (shouldForgetAwaitedWorkOnEvent(event.kind)) {
            sessionHooks.forgetAwaited(threadKey);
          }
        } else {
          const delivered = session.announce(describeEventFallback(event));
          if (delivered) callNews.heard();
          // Every event becomes speech, so every event is worth a log line —
          // an honest one. "Announced" for a session still connecting was a
          // lie the log told about exactly the deliveries that failed.
          recordToolCall({
            name: `event:${event.kind}`,
            reason: event.title,
            outcome: delivered ? "ok" : "error",
            detail: delivered
              ? `${event.title} — announced`
              : `${event.title} — dropped, session not connected`,
            durationMs: 0,
            at: new Date().toISOString(),
          });
          // Deliberately NOT forgetting awaited work here: approval-needed and
          // input-needed are progress on the work, not its result. Forgetting
          // on them meant a thread that paused for approval could never wake
          // the session when it actually finished.
        }
        continue;
      }

      // No session. Only a finish or a failure on work the orchestrator was
      // actually waiting for is worth reopening the microphone for; every other
      // transition stays dropped, exactly as before.
      if (event.kind !== "thread-finished" && event.kind !== "thread-failed") continue;

      const decision = decideWake({
        state: sessionHooks.getAwaitedWork(),
        threadKey: event.threadKey,
        now: Date.now(),
        settingEnabled: wakeOnAwaitedResultRef.current,
        orchestratorEnabled: orchestratorEnabledRef.current,
        sessionLive: false,
      });
      if (!decision.wake) {
        recordToolCall({
          name: "wake_on_awaited_result",
          reason: `"${event.title}" finished while voice was closed`,
          outcome: "error",
          detail: `not woken: ${decision.reason}`,
          durationMs: 0,
          at: new Date().toISOString(),
        });
        continue;
      }

      const work = decision.work;
      sessionHooks.markAwaitedWoke(event.threadKey);
      recordToolCall({
        name: "wake_on_awaited_result",
        reason: `"${work.threadTitle}" finished what the user asked for`,
        outcome: "ok",
        detail: "reopening voice to report back",
        durationMs: 0,
        at: new Date().toISOString(),
      });

      // Build the completion line first, then start: a session that comes up
      // with nothing queued would sit there silently, which looks identical to
      // the bug this replaces.
      void announceCompletion(event, (completion) => {
        const line = buildWakeAnnouncement({ work, completion });
        // The user may have started voice themselves during the summary fetch.
        // A line queued behind an already-listening session waits for a
        // "listening" transition that never comes, then replays out of context
        // on some later reconnect — so deliver into the live session first.
        sessionHooksRef.current.deliverWakeLine(line);
      });
    }
  }, [announceCompletion, callNews, recordToolCall, spokenEvents, world]);
}
