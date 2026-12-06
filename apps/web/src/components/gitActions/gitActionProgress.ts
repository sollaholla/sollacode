import type {
  GitActionProgressEvent,
  GitRunStackedActionResult,
  GitStackedAction,
} from "@t3tools/contracts";
import { stackedThreadToast, toastManager, type ThreadToastData } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";

export type GitActionToastId = ReturnType<typeof toastManager.add>;

export interface ActiveGitActionProgress {
  toastId: GitActionToastId;
  toastData: ThreadToastData | undefined;
  actionId: string;
  title: string;
  phaseStartedAtMs: number | null;
  hookStartedAtMs: number | null;
  hookName: string | null;
  lastOutputLine: string | null;
  currentPhaseLabel: string | null;
}

function formatElapsedDescription(startedAtMs: number | null): string | undefined {
  if (startedAtMs === null) {
    return undefined;
  }
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  if (elapsedSeconds < 60) {
    return `Running for ${elapsedSeconds}s`;
  }
  const minutes = Math.floor(elapsedSeconds / 60);
  const seconds = elapsedSeconds % 60;
  return `Running for ${minutes}m ${seconds}s`;
}

function resolveProgressDescription(progress: ActiveGitActionProgress): string | undefined {
  if (progress.lastOutputLine) {
    return progress.lastOutputLine;
  }
  return formatElapsedDescription(progress.hookStartedAtMs ?? progress.phaseStartedAtMs);
}

export function updateGitActionProgressToast(progress: ActiveGitActionProgress): void {
  toastManager.update(progress.toastId, {
    type: "loading",
    title: progress.title,
    description: resolveProgressDescription(progress),
    timeout: 0,
    data: progress.toastData,
  });
}

export function startGitActionProgressToast(input: {
  readonly actionId: string;
  readonly initialTitle: string;
  readonly scopedToastData: ThreadToastData | undefined;
  readonly progressToastId?: GitActionToastId;
}): ActiveGitActionProgress {
  const resolvedProgressToastId =
    input.progressToastId ??
    toastManager.add({
      type: "loading",
      title: input.initialTitle,
      description: "Waiting for Git...",
      timeout: 0,
      data: input.scopedToastData,
    });

  if (input.progressToastId) {
    toastManager.update(input.progressToastId, {
      type: "loading",
      title: input.initialTitle,
      description: "Waiting for Git...",
      timeout: 0,
      data: input.scopedToastData,
    });
  }

  return {
    toastId: resolvedProgressToastId,
    toastData: input.scopedToastData,
    actionId: input.actionId,
    title: input.initialTitle,
    phaseStartedAtMs: null,
    hookStartedAtMs: null,
    hookName: null,
    lastOutputLine: null,
    currentPhaseLabel: input.initialTitle,
  };
}

/**
 * Applies an incoming progress event to the active action state and reports
 * whether the loading toast should be refreshed.
 */
export function applyGitActionProgressEvent(
  progress: ActiveGitActionProgress,
  event: GitActionProgressEvent,
  gitCwd: string | null,
): boolean {
  if (gitCwd && event.cwd !== gitCwd) {
    return false;
  }
  if (progress.actionId !== event.actionId) {
    return false;
  }

  const now = Date.now();
  switch (event.kind) {
    case "action_started":
      progress.phaseStartedAtMs = now;
      progress.hookStartedAtMs = null;
      progress.hookName = null;
      progress.lastOutputLine = null;
      return true;
    case "phase_started":
      progress.title = event.label;
      progress.currentPhaseLabel = event.label;
      progress.phaseStartedAtMs = now;
      progress.hookStartedAtMs = null;
      progress.hookName = null;
      progress.lastOutputLine = null;
      return true;
    case "hook_started":
      progress.title = `Running ${event.hookName}...`;
      progress.hookName = event.hookName;
      progress.hookStartedAtMs = now;
      progress.lastOutputLine = null;
      return true;
    case "hook_output":
      progress.lastOutputLine = event.text;
      return true;
    case "hook_finished":
      progress.title = progress.currentPhaseLabel ?? "Committing...";
      progress.hookName = null;
      progress.hookStartedAtMs = null;
      progress.lastOutputLine = null;
      return true;
    case "action_finished":
      // Let the resolved mutation update the toast so we keep the
      // elapsed description visible until the final success state renders.
      return false;
    case "action_failed":
      // Let the settled mutation publish the error toast to avoid a
      // transient intermediate state before the final failure message.
      return false;
  }
}

export function presentGitActionErrorToast(input: {
  readonly toastId: GitActionToastId;
  readonly title: string;
  readonly error: unknown;
  readonly toastData: ThreadToastData | undefined;
}): void {
  toastManager.update(
    input.toastId,
    stackedThreadToast({
      type: "error",
      title: input.title,
      description: input.error instanceof Error ? input.error.message : "An error occurred.",
      ...(input.toastData !== undefined ? { data: input.toastData } : {}),
    }),
  );
}

export function presentGitActionSuccessToast(input: {
  readonly toastId: GitActionToastId;
  readonly actionResult: GitRunStackedActionResult;
  readonly scopedToastData: ThreadToastData | undefined;
  readonly onRunFollowUpAction: (action: GitStackedAction) => void;
}): void {
  const closeResultToast = () => {
    toastManager.close(input.toastId);
  };

  const toastCta = input.actionResult.toast.cta;
  let toastActionProps: {
    children: string;
    onClick: () => void;
  } | null = null;
  if (toastCta.kind === "run_action") {
    toastActionProps = {
      children: toastCta.label,
      onClick: () => {
        closeResultToast();
        input.onRunFollowUpAction(toastCta.action.kind);
      },
    };
  } else if (toastCta.kind === "open_pr") {
    toastActionProps = {
      children: toastCta.label,
      onClick: () => {
        const api = readLocalApi();
        if (!api) return;
        closeResultToast();
        void api.shell.openExternal(toastCta.url);
      },
    };
  }

  const successToastData = {
    ...input.scopedToastData,
    dismissAfterVisibleMs: 10_000,
  };

  if (toastActionProps) {
    toastManager.update(
      input.toastId,
      stackedThreadToast({
        type: "success",
        title: input.actionResult.toast.title,
        description: input.actionResult.toast.description,
        timeout: 0,
        actionProps: toastActionProps,
        data: successToastData,
      }),
    );
  } else {
    toastManager.update(input.toastId, {
      type: "success",
      title: input.actionResult.toast.title,
      description: input.actionResult.toast.description,
      timeout: 0,
      data: successToastData,
    });
  }
}
