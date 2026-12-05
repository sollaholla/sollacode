import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createTaskCompletionTrackerState,
  stepTaskCompletionTracker,
} from "@t3tools/client-runtime/state/task-completion-sound";
import { liveBackgroundTasks } from "@t3tools/shared/threadWorking";
import { useLocation, useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useClientSettings, useSidebarV2Enabled } from "../hooks/useSettings";
import { playTaskCompletionChime, unlockTaskCompletionAudio } from "../lib/taskCompletionSound";
import { useHeldDownloadThreadKeys } from "../previewStateStore";
import { deriveWorkingSideChatsByParent } from "../sideChat";
import { useStartupResumeStore } from "../startupResumeStore";
import { useAllEnvironmentShellsBootstrapped, useThreadShells } from "../state/entities";
import { environmentServerConfigsAtom } from "../state/server";
import { useUiStateStore } from "../uiStateStore";
import { collectCompletedCheckmarkTargets } from "./sidebarReadState";

/**
 * Watches active thread shells and plays a gentle chime when a turn completes.
 *
 * Subscribes to `threadShellsAtom` only while `taskCompletionSound` is enabled
 * so turning the setting off incurs zero store overhead.
 */
export function TaskCompletionSoundCoordinator() {
  const enabled = useClientSettings((settings) => settings.taskCompletionSound);
  return enabled ? <EnabledTaskCompletionSoundCoordinator /> : null;
}

function EnabledTaskCompletionSoundCoordinator() {
  const volume = useClientSettings((settings) => settings.taskCompletionSoundVolume);
  const when = useClientSettings((settings) => settings.taskCompletionSoundWhen);
  const includeAgents = useClientSettings((settings) => settings.agentStackEnabled);
  const autoSettleAfterDays = useClientSettings((settings) => settings.sidebarAutoSettleAfterDays);
  const sidebarV2Enabled = useSidebarV2Enabled();
  const isSettings = useLocation({
    select: ({ pathname }) => /^\/settings(?:\/|$)/.test(pathname),
  });
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const threadShells = useThreadShells();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const lastVisited = useUiStateStore((state) => state.threadLastVisitedAtById);
  const heldDownloads = useHeldDownloadThreadKeys();
  const startupResumes = useStartupResumeStore((state) => state.pendingStartedAtByThreadKey);
  const workingSideChats = useMemo(
    () => deriveWorkingSideChatsByParent(threadShells, startupResumes),
    [threadShells, startupResumes],
  );
  const routeParams = useParams({ strict: false });
  const focusedThreadKey =
    typeof routeParams.environmentId === "string" && typeof routeParams.threadId === "string"
      ? `${routeParams.environmentId}:${routeParams.threadId}`
      : null;

  const trackerRef = useRef(createTaskCompletionTrackerState());
  const [settleTick, setSettleTick] = useState(0);

  // Unlock the shared Web Audio context on the first interaction while enabled
  // so chimes play reliably even if a task finishes minutes later.
  useEffect(() => {
    const handleGesture = () => {
      unlockTaskCompletionAudio();
    };
    window.addEventListener("pointerdown", handleGesture, { passive: true, once: true });
    window.addEventListener("keydown", handleGesture, { passive: true, once: true });
    return () => {
      window.removeEventListener("pointerdown", handleGesture);
      window.removeEventListener("keydown", handleGesture);
    };
  }, []);

  useEffect(() => {
    const nowMs = Date.now();
    const checkmarkKeys = new Set(
      collectCompletedCheckmarkTargets({
        threads: threadShells,
        threadLastVisitedAtById: lastVisited,
        workingSideChatsByParent: workingSideChats,
        startupResumePendingByThreadKey: startupResumes,
        sidebarV2Enabled: sidebarV2Enabled && !isSettings,
        includeAgents,
        serverConfigs,
        autoSettleAfterDays,
        nowMs,
      }).map(({ threadId }) => threadId),
    );
    const snapshots = threadShells.map((thread) => {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      return {
        threadKey,
        environmentId: thread.environmentId,
        archivedAt: thread.archivedAt,
        isOrchestrator: isOrchestratorThreadId(thread.id),
        hasCompletionCheckmark:
          checkmarkKeys.has(threadKey) &&
          !heldDownloads.has(threadKey) &&
          !startupResumes[threadKey],
        sessionStatus: thread.session?.status ?? null,
        pendingWork: thread.pendingWork,
        hasRunningBackgroundTasks: liveBackgroundTasks(thread, nowMs) !== null,
        latestTurn: thread.latestTurn,
      };
    });
    const result = stepTaskCompletionTracker({
      state: trackerRef.current,
      threads: snapshots,
      bootstrapped,
      enabled: true,
      when,
      focusedThreadKey,
      isWindowVisible:
        typeof document === "undefined" ? true : document.visibilityState === "visible",
      nowMs,
    });
    trackerRef.current = result.nextState;
    if (result.shouldPlay) {
      playTaskCompletionChime(volume);
    }
    if (result.nextCheckAtMs === null) {
      return;
    }
    const delayMs = Math.max(0, result.nextCheckAtMs - nowMs);
    const timer = window.setTimeout(() => {
      setSettleTick((tick) => tick + 1);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    autoSettleAfterDays,
    bootstrapped,
    focusedThreadKey,
    heldDownloads,
    includeAgents,
    isSettings,
    lastVisited,
    serverConfigs,
    settleTick,
    sidebarV2Enabled,
    startupResumes,
    threadShells,
    volume,
    when,
    workingSideChats,
  ]);

  return null;
}
