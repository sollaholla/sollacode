import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  GitActionProgressEvent,
  GitRunStackedActionResult,
  GitStackedAction,
  ScopedThreadRef,
  VcsStatusResult,
} from "@t3tools/contracts";
import { ChevronDownIcon, GitBranchPlusIcon } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Menu, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Group } from "~/components/ui/group";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  COMPACT_PROJECT_TRIGGER,
  HEADER_ACTION_LABEL,
  TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL,
  ToolbarControl,
  ToolbarControlSeparator,
} from "~/components/ui/toolbar-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useOpenInPreferredEditor } from "~/editorPreferences";
import { useLatestRef } from "~/hooks/useLatestRef";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { openPullRequestLink } from "~/lib/openPullRequestLink";
import {
  useGitStackedAction,
  useSourceControlActionRunning,
  useVcsInitAction,
  useVcsPullAction,
} from "~/lib/sourceControlActions";
import { cn, randomUUID } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { getSourceControlPresentation } from "~/sourceControlPresentation";
import { useThread } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { resolvePathLinkTarget } from "~/terminal-links";
import { useGitInitRequestStore } from "../gitInitRequest";
import {
  buildGitActionProgressStages,
  buildMenuItems,
  type DefaultBranchConfirmableAction,
  type GitActionMenuItem,
  requiresDefaultBranchConfirmation,
  resolveDefaultBranchActionDialogCopy,
  resolveLiveThreadBranchUpdate,
  resolveQuickAction,
  resolveThreadBranchMetadataPatch,
  resolveThreadBranchUpdate,
} from "./GitActionsControl.logic";
import { GitInitDialog } from "./GitInitDialog";
import {
  CommitChangesDialog,
  type CommitDialogSubmitInput,
  DefaultBranchConfirmDialog,
  GitDivergedSyncDialog,
} from "./gitActions/GitActionDialogs";
import { GitActionsMenuPopup, GitQuickActionIcon } from "./gitActions/GitActionsMenu";
import { PublishRepositoryDialog } from "./gitActions/PublishRepositoryDialog";
import {
  type ActiveGitActionProgress,
  applyGitActionProgressEvent,
  type GitActionToastId,
  presentGitActionErrorToast,
  presentGitActionSuccessToast,
  startGitActionProgressToast,
  updateGitActionProgressToast,
} from "./gitActions/gitActionProgress";

interface GitActionsControlProps {
  gitCwd: string | null;
  activeThreadRef: ScopedThreadRef | null;
  /**
   * Explicit environment for project-level views without an active thread
   * (e.g., Vibe board). Falls back to `activeThreadRef?.environmentId`.
   */
  environmentId?: EnvironmentId | null;
  draftId?: DraftId;
  /** Hide completely instead of showing "Initialize Git" when not a Git repo. */
  hideWhenNotRepo?: boolean;
  /** Hint from caller that `gitCwd` is already known to be a Git repo while status loads. */
  assumeRepo?: boolean;
  /** Compact sizing for dense headers (28px mobile icon trigger, icon-only desktop below 2xl). */
  compact?: boolean;
  /** Render a branch/sync/working-tree status summary header inside the dropdown menu. */
  showStatusSummary?: boolean;
}

interface PendingDefaultBranchAction {
  action: DefaultBranchConfirmableAction;
  branchName: string;
  includesCommit: boolean;
  commitMessage?: string;
  onConfirmed?: () => void;
  filePaths?: string[];
}

interface RunGitActionWithToastInput {
  action: GitStackedAction;
  commitMessage?: string;
  onConfirmed?: () => void;
  skipDefaultBranchPrompt?: boolean;
  statusOverride?: VcsStatusResult | null;
  featureBranch?: boolean;
  progressToastId?: GitActionToastId;
  filePaths?: string[];
}

const GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS = 250;
const RUNNING_SOURCE_CONTROL_ACTIONS = ["runStackedAction", "pull", "publishRepository"] as const;

type RefreshVcsStatus = (target: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly input: { readonly cwd: string };
}) => Promise<unknown>;

function requestVcsStatusRefresh(
  refresh: RefreshVcsStatus,
  environmentId: ScopedThreadRef["environmentId"] | null,
  cwd: string | null,
): void {
  if (environmentId === null || cwd === null) {
    return;
  }
  void refresh({ environmentId, input: { cwd } });
}

export default function GitActionsControl({
  gitCwd,
  activeThreadRef,
  environmentId,
  draftId,
  hideWhenNotRepo = false,
  assumeRepo = false,
  compact = false,
  showStatusSummary = false,
}: GitActionsControlProps) {
  const isMobile = useIsMobile();
  const updateThreadMetadata = useAtomCommand(
    threadEnvironment.updateMetadata,
    "thread branch metadata update",
  );
  const activeEnvironmentId = environmentId ?? activeThreadRef?.environmentId ?? null;
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(activeEnvironmentId));
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const threadToastData = useMemo(
    () => (activeThreadRef ? { threadRef: activeThreadRef } : undefined),
    [activeThreadRef],
  );
  const activeDraftThread = useComposerDraftStore((store) =>
    draftId
      ? store.getDraftSession(draftId)
      : activeThreadRef
        ? store.getDraftThreadByRef(activeThreadRef)
        : null,
  );
  const activeServerThread = useThread(activeThreadRef, {
    waitForShell: activeDraftThread !== null,
  });
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const [isCommitDialogOpen, setIsCommitDialogOpen] = useState(false);
  const [isPublishDialogOpen, setIsPublishDialogOpen] = useState(false);
  const [isDivergedDialogOpen, setIsDivergedDialogOpen] = useState(false);
  const [isRefreshingDivergedStatus, setIsRefreshingDivergedStatus] = useState(false);
  const [pendingDefaultBranchAction, setPendingDefaultBranchAction] =
    useState<PendingDefaultBranchAction | null>(null);
  const activeGitActionProgressRef = useRef<ActiveGitActionProgress | null>(null);
  const sourceControlScope = useMemo(
    () => ({ environmentId: activeEnvironmentId, cwd: gitCwd }),
    [activeEnvironmentId, gitCwd],
  );
  let runGitActionWithToast: (input: RunGitActionWithToastInput) => Promise<void>;

  const updateActiveProgressToast = useCallback(() => {
    const progress = activeGitActionProgressRef.current;
    if (!progress) {
      return;
    }
    updateGitActionProgressToast(progress);
  }, []);

  const persistThreadBranchSync = useCallback(
    (branch: string | null) => {
      if (!activeThreadRef) {
        return;
      }

      if (activeServerThread) {
        if (activeServerThread.branch === branch) {
          return;
        }

        void updateThreadMetadata({
          environmentId: activeThreadRef.environmentId,
          input: {
            threadId: activeThreadRef.threadId,
            ...resolveThreadBranchMetadataPatch(branch, activeServerThread.branch),
          },
        });

        return;
      }

      if (!activeDraftThread || activeDraftThread.branch === branch) {
        return;
      }

      setDraftThreadContext(draftId ?? activeThreadRef, {
        branch,
        worktreePath: activeDraftThread.worktreePath,
      });
    },
    [
      activeDraftThread,
      activeServerThread,
      activeThreadRef,
      draftId,
      setDraftThreadContext,
      updateThreadMetadata,
    ],
  );

  const syncThreadBranchAfterGitAction = useCallback(
    (result: GitRunStackedActionResult) => {
      const branchUpdate = resolveThreadBranchUpdate(result);
      if (!branchUpdate) {
        return;
      }

      persistThreadBranchSync(branchUpdate.branch);
    },
    [persistThreadBranchSync],
  );

  const gitStatusQuery = useEnvironmentQuery(
    activeEnvironmentId !== null && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: activeEnvironmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const { data: gitStatus, error: gitStatusError } = gitStatusQuery;
  const sourceControlPresentation = useMemo(
    () => getSourceControlPresentation(gitStatus?.sourceControlProvider),
    [gitStatus?.sourceControlProvider],
  );
  const changeRequestTerminology = sourceControlPresentation.terminology;
  const SourceControlIcon = sourceControlPresentation.Icon;
  // Default to true while loading in chat headers so we don't flash init controls;
  // when hidden for non-repos, only render optimistically if caller knows it's a repo.
  const isRepo = gitStatus?.isRepo ?? (hideWhenNotRepo ? assumeRepo : true);
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const gitStatusForActions = gitStatus;

  const initAction = useVcsInitAction(sourceControlScope);
  const [gitInitDialogOpen, setGitInitDialogOpen] = useState(false);
  const activeScopeKey = `${activeEnvironmentId ?? ""}:${activeThreadRef?.threadId ?? ""}:${gitCwd ?? ""}`;
  const activeScopeKeyRef = useLatestRef(activeScopeKey);
  useEffect(() => {
    setGitInitDialogOpen(false);
  }, [activeScopeKey]);

  /**
   * Runs `git init` and reports whether the repository now exists, so the
   * assisted path can decide whether it is worth handing anything to a
   * provider. Failures surface as a toast either way.
   */
  const runGitInit = useCallback(async () => {
    const result = await initAction.run();
    if (result._tag === "Success") return true;
    if (isAtomCommandInterrupted(result)) return false;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Git initialization failed",
        description: error instanceof Error ? error.message : "An error occurred.",
        ...(threadToastData !== undefined ? { data: threadToastData } : {}),
      }),
    );
    return false;
  }, [initAction, threadToastData]);

  const runImmediateGitAction = useGitStackedAction(sourceControlScope);
  const pullAction = useVcsPullAction(sourceControlScope);
  const isGitActionRunning = useSourceControlActionRunning(
    sourceControlScope,
    RUNNING_SOURCE_CONTROL_ACTIONS,
  );
  const isSelectingWorktreeBase =
    !activeServerThread &&
    activeDraftThread?.envMode === "worktree" &&
    activeDraftThread.worktreePath === null;

  useEffect(() => {
    if (isGitActionRunning || isSelectingWorktreeBase || activeServerThread) {
      return;
    }

    const branchUpdate = resolveLiveThreadBranchUpdate({
      threadBranch: activeDraftThread?.branch ?? null,
      gitStatus: gitStatusForActions,
    });
    if (!branchUpdate) {
      return;
    }

    persistThreadBranchSync(branchUpdate.branch);
  }, [
    activeServerThread,
    activeDraftThread?.branch,
    gitStatusForActions,
    isGitActionRunning,
    isSelectingWorktreeBase,
    persistThreadBranchSync,
  ]);

  const isDefaultRef = useMemo(() => {
    return gitStatusForActions?.isDefaultRef ?? false;
  }, [gitStatusForActions?.isDefaultRef]);

  const gitActionMenuItems = useMemo(
    () => buildMenuItems(gitStatusForActions, isGitActionRunning, hasPrimaryRemote),
    [gitStatusForActions, hasPrimaryRemote, isGitActionRunning],
  );
  const quickAction = useMemo(
    () =>
      resolveQuickAction(gitStatusForActions, isGitActionRunning, isDefaultRef, hasPrimaryRemote),
    [gitStatusForActions, hasPrimaryRemote, isDefaultRef, isGitActionRunning],
  );
  const quickActionDisabledReason = quickAction.disabled
    ? (quickAction.hint ?? "This action is currently unavailable.")
    : null;
  const pendingDefaultBranchActionCopy = pendingDefaultBranchAction
    ? resolveDefaultBranchActionDialogCopy({
        action: pendingDefaultBranchAction.action,
        branchName: pendingDefaultBranchAction.branchName,
        includesCommit: pendingDefaultBranchAction.includesCommit,
        terminology: changeRequestTerminology,
      })
    : null;

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!activeGitActionProgressRef.current) {
        return;
      }
      updateActiveProgressToast();
    }, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [updateActiveProgressToast]);

  useEffect(() => {
    if (gitCwd === null) {
      return;
    }

    let refreshTimeout: number | null = null;
    const scheduleRefreshCurrentGitStatus = () => {
      if (refreshTimeout !== null) {
        window.clearTimeout(refreshTimeout);
      }
      refreshTimeout = window.setTimeout(() => {
        refreshTimeout = null;
        requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
      }, GIT_STATUS_WINDOW_REFRESH_DEBOUNCE_MS);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        scheduleRefreshCurrentGitStatus();
      }
    };

    window.addEventListener("focus", scheduleRefreshCurrentGitStatus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      if (refreshTimeout !== null) {
        window.clearTimeout(refreshTimeout);
      }
      window.removeEventListener("focus", scheduleRefreshCurrentGitStatus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [activeEnvironmentId, gitCwd, refreshVcsStatus]);

  const openExistingPr = useCallback(async () => {
    const api = readLocalApi();
    if (!api) {
      toastManager.add({
        type: "error",
        title: "Link opening is unavailable.",
        data: threadToastData,
      });
      return;
    }
    const prUrl = gitStatusForActions?.pr?.state === "open" ? gitStatusForActions.pr.url : null;
    if (!prUrl) {
      toastManager.add({
        type: "error",
        title: "No open pull request found.",
        data: threadToastData,
      });
      return;
    }
    void openPullRequestLink(api.shell, prUrl).catch((err: unknown) => {
      console.error(err);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open pull request link",
          description: err instanceof Error ? err.message : "An error occurred.",
          ...(threadToastData !== undefined ? { data: threadToastData } : {}),
        }),
      );
    });
  }, [gitStatusForActions, threadToastData]);

  runGitActionWithToast = useEffectEvent(
    async ({
      action,
      commitMessage,
      onConfirmed,
      skipDefaultBranchPrompt = false,
      statusOverride,
      featureBranch = false,
      progressToastId,
      filePaths,
    }: RunGitActionWithToastInput) => {
      const actionStatus = statusOverride ?? gitStatusForActions;
      const actionBranch = actionStatus?.refName ?? null;
      const actionIsDefaultBranch = featureBranch ? false : isDefaultRef;
      const actionCanCommit =
        action === "commit" || action === "commit_push" || action === "commit_push_pr";
      const includesCommit =
        actionCanCommit &&
        (action === "commit" || !!actionStatus?.hasWorkingTreeChanges || featureBranch);
      if (
        !skipDefaultBranchPrompt &&
        requiresDefaultBranchConfirmation(action, actionIsDefaultBranch) &&
        actionBranch
      ) {
        if (
          action !== "push" &&
          action !== "create_pr" &&
          action !== "commit_push" &&
          action !== "commit_push_pr"
        ) {
          return;
        }
        setPendingDefaultBranchAction({
          action,
          branchName: actionBranch,
          includesCommit,
          ...(commitMessage ? { commitMessage } : {}),
          ...(onConfirmed ? { onConfirmed } : {}),
          ...(filePaths ? { filePaths } : {}),
        });
        return;
      }
      onConfirmed?.();

      const progressStages = buildGitActionProgressStages({
        action,
        hasCustomCommitMessage: !!commitMessage?.trim(),
        hasWorkingTreeChanges: !!actionStatus?.hasWorkingTreeChanges,
        featureBranch,
        terminology: changeRequestTerminology,
        shouldPushBeforePr:
          action === "create_pr" &&
          (!actionStatus?.hasUpstream || (actionStatus?.aheadCount ?? 0) > 0),
      });
      const scopedToastData = threadToastData ? { ...threadToastData } : undefined;
      const actionId = randomUUID();
      const activeProgress = startGitActionProgressToast({
        actionId,
        initialTitle: progressStages[0] ?? "Running git action...",
        scopedToastData,
        ...(progressToastId !== undefined ? { progressToastId } : {}),
      });
      activeGitActionProgressRef.current = activeProgress;

      const applyProgressEvent = (event: GitActionProgressEvent) => {
        const progress = activeGitActionProgressRef.current;
        if (!progress) {
          return;
        }
        if (applyGitActionProgressEvent(progress, event, gitCwd)) {
          updateActiveProgressToast();
        }
      };

      const result = await runImmediateGitAction.run({
        actionId,
        action,
        ...(commitMessage ? { commitMessage } : {}),
        ...(featureBranch ? { featureBranch } : {}),
        ...(filePaths ? { filePaths } : {}),
        onProgress: applyProgressEvent,
      });

      activeGitActionProgressRef.current = null;
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) {
          toastManager.close(activeProgress.toastId);
          return;
        }

        presentGitActionErrorToast({
          toastId: activeProgress.toastId,
          title: "Action failed",
          error: squashAtomCommandFailure(result),
          toastData: scopedToastData,
        });
        return;
      }

      const actionResult = result.value;
      syncThreadBranchAfterGitAction(actionResult);
      presentGitActionSuccessToast({
        toastId: activeProgress.toastId,
        actionResult,
        scopedToastData,
        onRunFollowUpAction: (nextAction) => {
          void runGitActionWithToast({ action: nextAction });
        },
      });
    },
  );

  const continuePendingDefaultBranchAction = () => {
    if (!pendingDefaultBranchAction) return;
    const { action, commitMessage, onConfirmed, filePaths } = pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      skipDefaultBranchPrompt: true,
    });
  };

  const checkoutFeatureBranchAndContinuePendingAction = () => {
    if (!pendingDefaultBranchAction) return;
    const { action, commitMessage, onConfirmed, filePaths } = pendingDefaultBranchAction;
    setPendingDefaultBranchAction(null);
    void runGitActionWithToast({
      action,
      ...(commitMessage ? { commitMessage } : {}),
      ...(onConfirmed ? { onConfirmed } : {}),
      ...(filePaths ? { filePaths } : {}),
      featureBranch: true,
      skipDefaultBranchPrompt: true,
    });
  };

  const handleCommitDialogSubmit = ({
    commitMessage,
    filePaths,
    featureBranch,
  }: CommitDialogSubmitInput) => {
    void runGitActionWithToast({
      action: "commit",
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      ...(featureBranch ? { featureBranch: true, skipDefaultBranchPrompt: true } : {}),
    });
  };

  const runQuickAction = () => {
    if (quickAction.kind === "open_pr") {
      void openExistingPr();
      return;
    }
    if (quickAction.kind === "open_publish") {
      setIsPublishDialogOpen(true);
      return;
    }
    if (quickAction.kind === "open_diverged_help") {
      setIsDivergedDialogOpen(true);
      return;
    }
    if (quickAction.kind === "run_pull") {
      const toastId = toastManager.add({
        type: "loading",
        title: "Pulling...",
        timeout: 0,
        data: threadToastData,
      });
      void (async () => {
        const result = await pullAction.run();
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) {
            toastManager.close(toastId);
            return;
          }
          presentGitActionErrorToast({
            toastId,
            title: "Pull failed",
            error: squashAtomCommandFailure(result),
            toastData: threadToastData,
          });
          return;
        }

        const pullResult = result.value;
        toastManager.update(toastId, {
          type: "success",
          title: pullResult.status === "pulled" ? "Pulled" : "Already up to date",
          description:
            pullResult.status === "pulled"
              ? `Updated ${pullResult.refName} from ${pullResult.upstreamRef ?? "upstream"}`
              : `${pullResult.refName} is already synchronized.`,
          data: threadToastData,
        });
      })();
      return;
    }
    if (quickAction.kind === "show_hint") {
      toastManager.add({
        type: "info",
        title: quickAction.label,
        description: quickAction.hint,
        data: threadToastData,
      });
      return;
    }
    if (quickAction.action) {
      void runGitActionWithToast({ action: quickAction.action });
    }
  };

  const openDialogForMenuItem = (item: GitActionMenuItem) => {
    if (item.disabled) return;
    if (item.kind === "open_pr") {
      void openExistingPr();
      return;
    }
    if (item.dialogAction === "push") {
      void runGitActionWithToast({ action: "push" });
      return;
    }
    if (item.dialogAction === "create_pr") {
      void runGitActionWithToast({ action: "create_pr" });
      return;
    }
    setIsCommitDialogOpen(true);
  };

  const openChangedFileInEditor = useCallback(
    (filePath: string) => {
      if (!gitCwd) {
        toastManager.add({
          type: "error",
          title: "Editor opening is unavailable.",
          data: threadToastData,
        });
        return;
      }
      const target = resolvePathLinkTarget(filePath, gitCwd);
      void (async () => {
        const result = await openInPreferredEditor(target);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: error instanceof Error ? error.message : "An error occurred.",
            ...(threadToastData !== undefined ? { data: threadToastData } : {}),
          }),
        );
      })();
    },
    [gitCwd, openInPreferredEditor, threadToastData],
  );

  const canPublishRepository = isRepo && gitStatusForActions !== null && !hasPrimaryRemote;

  if (!gitCwd || activeEnvironmentId === null) return null;
  if (hideWhenNotRepo && !isRepo) return null;

  const gitActionsMenuPopup = (
    <GitActionsMenuPopup
      quickAction={quickAction}
      menuItems={gitActionMenuItems}
      gitStatus={gitStatusForActions}
      gitStatusError={gitStatusError}
      isGitActionRunning={isGitActionRunning}
      hasPrimaryRemote={hasPrimaryRemote}
      canPublishRepository={canPublishRepository}
      SourceControlIcon={SourceControlIcon}
      showStatusSummary={showStatusSummary}
      onRunQuickAction={runQuickAction}
      onSelectMenuItem={openDialogForMenuItem}
      onOpenPublishDialog={() => setIsPublishDialogOpen(true)}
    />
  );

  const handleGitMenuOpenChange = (open: boolean) => {
    if (open) {
      requestVcsStatusRefresh(refreshVcsStatus, activeEnvironmentId, gitCwd);
    }
  };

  const quickActionButtonClassName = compact
    ? "max-2xl:w-7 max-2xl:px-0"
    : TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL;
  const quickActionLabelClassName = compact
    ? "sr-only 2xl:not-sr-only 2xl:ml-0.5"
    : HEADER_ACTION_LABEL;

  return (
    <>
      {!isRepo ? (
        <>
          <ToolbarControl
            className={cn(
              TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL,
              "max-sm:h-8 max-sm:w-8 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
            )}
            disabled={initAction.isPending}
            onClick={() => setGitInitDialogOpen(true)}
          >
            <span className="max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents">
              <GitBranchPlusIcon className="size-3.5" aria-hidden />
              {/* Same collapse as every sibling header control: the label is the
                  widest thing in this row, and at mobile widths keeping it
                  visible pushed the button under the absolutely-positioned panel
                  toggle. `sr-only` keeps it announced. */}
              <span className={HEADER_ACTION_LABEL}>
                {initAction.isPending ? "Initializing..." : "Initialize Git"}
              </span>
            </span>
          </ToolbarControl>
          <GitInitDialog
            open={gitInitDialogOpen}
            onOpenChange={setGitInitDialogOpen}
            environmentId={activeEnvironmentId}
            cwd={gitCwd}
            busy={initAction.isPending}
            canUseProvider={activeThreadRef !== null}
            onPlainInit={() => {
              setGitInitDialogOpen(false);
              void runGitInit();
            }}
            onAssistedInit={(input) => {
              const initiatedScopeKey = activeScopeKeyRef.current;
              setGitInitDialogOpen(false);
              void (async () => {
                // Create the repository first so the provider starts from a real
                // repo. A failed init leaves nothing to set up, so the request
                // is only queued once the repo exists and the same thread/repo is active.
                if (!(await runGitInit())) return;
                if (activeScopeKeyRef.current !== initiatedScopeKey) return;
                useGitInitRequestStore.getState().setRequest(input);
              })();
            }}
          />
        </>
      ) : isMobile ? (
        // On phone widths, combine the split quick-action + chevron into a
        // single compact menu trigger so header controls stay sleek without
        // crowding the thread title.
        <Menu onOpenChange={handleGitMenuOpenChange}>
          <MenuTrigger
            render={
              <ToolbarControl
                aria-label="Git actions"
                className={
                  compact
                    ? COMPACT_PROJECT_TRIGGER
                    : cn(
                        TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL,
                        "max-sm:h-8 max-sm:w-8 max-sm:border-0 max-sm:bg-transparent max-sm:px-0",
                      )
                }
              />
            }
            disabled={isGitActionRunning}
          >
            <span
              className={
                compact
                  ? "contents"
                  : "max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents"
              }
            >
              <GitQuickActionIcon quickAction={quickAction} SourceControlIcon={SourceControlIcon} />
            </span>
          </MenuTrigger>
          {gitActionsMenuPopup}
        </Menu>
      ) : (
        <Group aria-label="Git actions" className="shrink-0">
          {quickActionDisabledReason ? (
            <Popover>
              <PopoverTrigger
                openOnHover
                render={
                  <ToolbarControl
                    aria-disabled="true"
                    className={cn(
                      quickActionButtonClassName,
                      "cursor-not-allowed rounded-e-none border-e-0 opacity-64 before:rounded-e-none",
                    )}
                  />
                }
              >
                <GitQuickActionIcon
                  quickAction={quickAction}
                  SourceControlIcon={SourceControlIcon}
                />
                <span className={quickActionLabelClassName}>{quickAction.label}</span>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="bottom" align="start">
                {quickActionDisabledReason}
              </PopoverPopup>
            </Popover>
          ) : compact ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <ToolbarControl
                    className={quickActionButtonClassName}
                    disabled={isGitActionRunning || quickAction.disabled}
                    onClick={runQuickAction}
                  />
                }
              >
                <GitQuickActionIcon
                  quickAction={quickAction}
                  SourceControlIcon={SourceControlIcon}
                />
                <span className={quickActionLabelClassName}>{quickAction.label}</span>
              </TooltipTrigger>
              <TooltipPopup side="bottom">{quickAction.hint ?? quickAction.label}</TooltipPopup>
            </Tooltip>
          ) : (
            <ToolbarControl
              className={quickActionButtonClassName}
              disabled={isGitActionRunning || quickAction.disabled}
              onClick={runQuickAction}
            >
              <GitQuickActionIcon quickAction={quickAction} SourceControlIcon={SourceControlIcon} />
              <span className={quickActionLabelClassName}>{quickAction.label}</span>
            </ToolbarControl>
          )}
          <ToolbarControlSeparator {...(compact ? { className: "hidden 2xl:block" } : {})} />
          <Menu onOpenChange={handleGitMenuOpenChange}>
            <MenuTrigger
              render={<ToolbarControl aria-label="Git action options" size="icon-xs" />}
              disabled={isGitActionRunning}
            >
              <ChevronDownIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            {gitActionsMenuPopup}
          </Menu>
        </Group>
      )}

      <CommitChangesDialog
        open={isCommitDialogOpen}
        onOpenChange={setIsCommitDialogOpen}
        gitStatus={gitStatusForActions}
        isDefaultRef={isDefaultRef}
        onOpenFileInEditor={openChangedFileInEditor}
        onSubmitCommit={handleCommitDialogSubmit}
      />

      <PublishRepositoryDialog
        open={isPublishDialogOpen}
        onOpenChange={setIsPublishDialogOpen}
        environmentId={activeEnvironmentId}
        gitCwd={gitCwd}
      />

      <GitDivergedSyncDialog
        open={isDivergedDialogOpen}
        gitStatus={gitStatusForActions}
        isDefaultRef={isDefaultRef}
        isRefreshing={isRefreshingDivergedStatus}
        onOpenChange={setIsDivergedDialogOpen}
        onRefreshStatus={() => {
          if (activeEnvironmentId === null || gitCwd === null || isRefreshingDivergedStatus) {
            return;
          }
          setIsRefreshingDivergedStatus(true);
          void refreshVcsStatus({
            environmentId: activeEnvironmentId,
            input: { cwd: gitCwd },
          }).finally(() => {
            setIsRefreshingDivergedStatus(false);
          });
        }}
      />

      <DefaultBranchConfirmDialog
        open={pendingDefaultBranchAction !== null}
        copy={pendingDefaultBranchActionCopy}
        onAbort={() => setPendingDefaultBranchAction(null)}
        onContinue={continuePendingDefaultBranchAction}
        onCheckoutFeatureBranch={checkoutFeatureBranchAndContinuePendingAction}
      />
    </>
  );
}
