import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { selectThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  resolveThreadProviderDriverKind,
  type ProviderDescriptorLike,
} from "@t3tools/shared/providerDriver";
import { terminalCommandProviderDriver } from "@t3tools/shared/terminalProvider";
import { useEffect, useMemo } from "react";

import { useConnectionLossShown } from "../../../hooks/useConnectionLossShown";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import type { WorkingSideChatActivity } from "../../../sideChat";
import { useEnvironment } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { useSharedBackendSnapshot } from "../../../state/sharedBackend";
import {
  formatSharedBackendSidebarQueueLabel,
  formatSharedBackendThreadQueueLabel,
} from "~/lib/sharedBackendPresentation";
import { useKnownTerminalSessions } from "../../../state/terminalSessions";
import { vcsEnvironment } from "../../../state/vcs";
import { deriveWorkingTerminalActivity } from "../../../terminalActivity";
import {
  selectThreadTerminalUiState,
  useTerminalUiStateStore,
} from "../../../terminalUiStateStore";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import { parseTimestampDate } from "../../../timestampFormat";
import type { SidebarThreadSummary } from "../../../types";
import { useUiStateStore } from "../../../uiStateStore";
import { resolveLocalCheckoutBranchMismatch } from "../../BranchToolbar.logic";
import { getTriggerDisplayModelLabel } from "../../chat/providerIconUtils";
import {
  hasUnseenCompletion,
  resolveAutoResumeStartedAt,
  resolveSidebarV2Status,
  resolveWorkingStartedAt,
} from "../../Sidebar.logic";
import {
  prStatusIndicator,
  resolveThreadPr,
  settledPrHoverColorClass,
} from "../../ThreadStatusIndicators";

export interface UseSidebarV2RowModelInput {
  readonly thread: SidebarThreadSummary;
  readonly wokeAt: string | null;
  readonly isActive: boolean;
  readonly currentEnvironmentId: string | null;
  readonly projectCwd: string | null;
  readonly providerEntryByInstanceId: ReadonlyMap<string, ProviderInstanceEntry>;
  readonly fallbackProviders: ReadonlyArray<ProviderDescriptorLike>;
  readonly onChangeRequestState: (
    threadKey: string,
    state: "open" | "closed" | "merged" | null,
  ) => void;
  readonly onTerminalWorkingChange: (threadKey: string, working: boolean) => void;
  readonly sideChatActivity: WorkingSideChatActivity | null;
  readonly startupResumeStartedAt: string | null;
  readonly sharedBackendMode?: boolean;
}

export function useSidebarV2RowModel(input: UseSidebarV2RowModelInput) {
  const {
    currentEnvironmentId,
    fallbackProviders,
    isActive,
    onChangeRequestState,
    onTerminalWorkingChange,
    projectCwd,
    providerEntryByInstanceId,
    sideChatActivity,
    startupResumeStartedAt,
    sharedBackendMode = false,
    thread,
    wokeAt,
  } = input;

  const sharedBackendSnapshot = useSharedBackendSnapshot(thread.environmentId, sharedBackendMode);
  const sharedBackendThreadState = useMemo(
    () =>
      sharedBackendMode ? selectThreadSharedBackendState(sharedBackendSnapshot, thread.id) : null,
    [sharedBackendMode, sharedBackendSnapshot, thread.id],
  );
  const isQueuedForSharedBackend = sharedBackendThreadState?.phase === "queued";
  const sharedBackendQueueLabel =
    isQueuedForSharedBackend && sharedBackendThreadState
      ? formatSharedBackendThreadQueueLabel(sharedBackendThreadState)
      : null;

  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const lastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));

  // Same semantics as v1 (never-visited counts as read): flipping the beta
  // flag must not light up every historical thread as unread.
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  // Connection actions still use live reachability; activity uses the retained snapshot.
  const rowEnvironment = useEnvironment(thread.environmentId);
  // Display only: a brief reconnect does not flash the row as unreachable.
  const environmentUnreachable = useConnectionLossShown(rowEnvironment?.connection);
  const knownTerminals = useKnownTerminalSessions({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalActivity = useMemo(
    () => deriveWorkingTerminalActivity(knownTerminals),
    [knownTerminals],
  );
  const hasWorkingTerminal = terminalActivity !== null;
  useEffect(() => {
    onTerminalWorkingChange(threadKey, hasWorkingTerminal);
  }, [hasWorkingTerminal, onTerminalWorkingChange, threadKey]);

  const ownStatus = resolveSidebarV2Status({ ...thread, environmentUnreachable });
  // A turn that backgrounds a task settles, and the server parks the
  // continuation until the task exits. The conversation keeps reading
  // "Working" through that wait, but the sidebar had no signal for it — the
  // turn is complete and the session is idle — so the row went blank on a
  // thread that was plainly still in motion. The parked obligation is that
  // signal.
  const hasParkedContinuation = thread.pendingWork?.kind === "agent-continuation";
  const promotedStatus =
    ownStatus === "ready" &&
    (sideChatActivity !== null ||
      startupResumeStartedAt !== null ||
      hasParkedContinuation ||
      terminalActivity !== null)
      ? "working"
      : ownStatus;
  const status = promotedStatus;
  // Only a row promoted to working by queued server work may call itself
  // auto-resuming; a thread running its own turn is just working.
  const autoResumeStartedAt = resolveAutoResumeStartedAt({
    ownStatus,
    startupResumeStartedAt,
    nowMs: Date.now(),
  });
  const ownWorkingStartedAt = ownStatus === "working" ? resolveWorkingStartedAt(thread) : null;
  const workingStartedAt =
    [
      ownWorkingStartedAt,
      sideChatActivity?.startedAt ?? null,
      terminalActivity?.startedAt ?? null,
      autoResumeStartedAt,
    ]
      .filter((value): value is string => value !== null && !Number.isNaN(Date.parse(value)))
      .toSorted((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;

  // A woken thread reappears at its original position (the sort is
  // deliberately static), so the pill has to carry the weight. Snoozing is
  // an explicit act, so unlike Done, a never-visited woke thread still
  // shows the pill; visiting clears it. An unparseable visit timestamp
  // counts as never-visited — corrupt local data must not eat the wake
  // signal.
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const isWoke = wokeAtDate !== null && (lastVisitedDate === null || lastVisitedDate < wokeAtDate);

  // In-flight rows (working, or waiting on approval/input) fade as a whole:
  // there is nothing for the user to do yet, so prominence is reserved for
  // rows that need a human — done (unread), read-but-unsettled, failed, and
  // freshly woken. The status label keeps its hue, so waiting rows stay
  // findable. In-flight rows recede the same as read-ready ones (inbox-zero:
  // working threads aren't your problem yet) — only the colored status label
  // stands out.
  const isInFlight = status === "working" || status === "approval" || status === "input";
  const shouldRecede =
    (status === "ready" || isInFlight) && !isUnread && !isWoke && !isActive && !isSelected;

  // Status hues follow the system-wide convention set by sidebar v1 and the
  // mobile Live Activity/widgets (amber approval, indigo input, sky working)
  // so a thread reads the same color everywhere it surfaces.
  const topStatus =
    isQueuedForSharedBackend && sharedBackendThreadState
      ? {
          label: formatSharedBackendSidebarQueueLabel(sharedBackendThreadState),
          icon: "queued" as const,
          className: "text-amber-700 dark:text-amber-300",
        }
      : status === "working"
        ? {
            label: autoResumeStartedAt !== null ? "Auto-resuming" : "Working",
            icon: "working" as const,
            className:
              "animate-sidebar-working-text text-gold-700 motion-reduce:animate-none dark:text-gold-400",
          }
        : status === "approval"
          ? {
              label: "Approval",
              icon: null,
              className: "text-amber-700 dark:text-amber-300",
            }
          : status === "input"
            ? {
                label: "Input",
                icon: null,
                className: "text-blue-600 dark:text-blue-300",
              }
            : status === "paused" || status === "failed"
              ? {
                  label: "Paused",
                  icon: status === "paused" ? ("pause" as const) : null,
                  className: "text-amber-700 dark:text-amber-300",
                }
              : isWoke
                ? {
                    label: "Woke",
                    icon: "woke" as const,
                    className: "text-amber-700 dark:text-amber-300",
                  }
                : isUnread
                  ? {
                      label: "Done",
                      icon: "done" as const,
                      className: "text-emerald-700 dark:text-emerald-300",
                    }
                  : null;

  const gitCwd = thread.worktreePath ?? projectCwd;
  const gitStatus = useEnvironmentQuery(
    (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: gitStatus.data?.refName ?? null,
  });
  const pr = resolveThreadPr({
    threadBranch: thread.branch,
    gitStatus: gitStatus.data,
  });
  const prStatus = prStatusIndicator(pr, gitStatus.data?.sourceControlProvider);
  const settledPrHoverClass = pr ? settledPrHoverColorClass(pr.state) : undefined;
  // Report the PR state up: the parent partitions rows with effectiveSettled,
  // and a merged/closed PR auto-settles a thread — data only rows have.
  const prState = pr?.state ?? null;
  useEffect(() => {
    onChangeRequestState(threadKey, prState);
  }, [onChangeRequestState, prState, threadKey]);

  const modelInstanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const driverKind =
    providerEntry?.driverKind ??
    resolveThreadProviderDriverKind({
      instanceId: modelInstanceId,
      fallbackProviders,
      sessionProviderName: thread.session?.providerName,
      model: thread.modelSelection.model,
    });
  // A terminal-mode thread's trailing icon describes the terminal surface,
  // not the chat model: one agent-CLI pane wears that agent's logo, anything
  // else (several panes, a plain shell) wears the terminal glyph. Chat-mode
  // threads keep the provider icon.
  const threadTerminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef),
  );
  const isTerminalSurface = threadTerminalUiState.mainSurface === "terminal";
  const soleTerminalSession = knownTerminals.length === 1 ? knownTerminals[0] : null;
  const soleTerminalDriverKind = soleTerminalSession
    ? terminalCommandProviderDriver(soleTerminalSession.state.summary?.label)
    : null;
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelLabel(selectedModel)
    : thread.modelSelection.model;

  const isRemote = currentEnvironmentId !== null && thread.environmentId !== currentEnvironmentId;

  return {
    threadRef,
    threadKey,
    isSelected,
    isUnread,
    terminalActivity,
    status,
    workingStartedAt,
    isWoke,
    isInFlight,
    shouldRecede,
    topStatus,
    isQueuedForSharedBackend,
    sharedBackendQueueLabel,
    gitStatus,
    branchMismatch,
    pr,
    prStatus,
    settledPrHoverClass,
    modelInstanceId,
    driverKind,
    isTerminalSurface,
    soleTerminalSession,
    soleTerminalDriverKind,
    modelLabel,
    isRemote,
  };
}
