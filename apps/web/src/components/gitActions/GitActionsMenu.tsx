import type { VcsStatusResult } from "@t3tools/contracts";
import {
  CloudDownloadIcon,
  CloudUploadIcon,
  GitBranchIcon,
  GitCommitIcon,
  InfoIcon,
} from "lucide-react";
import { RedactedInlineText } from "~/components/settings/RedactedSensitiveText";
import { MenuItem, MenuPopup, MenuSeparator } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { getSourceControlPresentation } from "~/sourceControlPresentation";
import type {
  GitActionIconName,
  GitActionMenuItem,
  GitQuickAction,
} from "../GitActionsControl.logic";

export type SourceControlIconComponent = ReturnType<typeof getSourceControlPresentation>["Icon"];

function getMenuActionDisabledReason({
  item,
  gitStatus,
  isBusy,
  hasPrimaryRemote,
}: {
  item: GitActionMenuItem;
  gitStatus: VcsStatusResult | null;
  isBusy: boolean;
  hasPrimaryRemote: boolean;
}): string | null {
  if (!item.disabled) return null;
  if (isBusy) return "Git action in progress.";
  if (!gitStatus) return "Git status is unavailable.";

  const hasBranch = gitStatus.refName !== null;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const hasOpenPr = gitStatus.pr?.state === "open";
  const isAhead = gitStatus.aheadCount > 0;
  const isBehind = gitStatus.behindCount > 0;
  const terminology = getSourceControlPresentation(gitStatus.sourceControlProvider).terminology;

  if (item.id === "commit") {
    if (!hasChanges) {
      return "Worktree is clean. Make changes before committing.";
    }
    return "Commit is currently unavailable.";
  }

  if (item.id === "push") {
    if (!hasBranch) {
      return "Detached HEAD: check out a branch before pushing.";
    }
    if (hasChanges) {
      return "Commit or stash local changes before pushing.";
    }
    if (isBehind) {
      return "Branch is behind upstream. Pull/rebase before pushing.";
    }
    if (!gitStatus.hasUpstream && !hasPrimaryRemote) {
      return 'Add an "origin" remote before pushing.';
    }
    if (!isAhead) {
      return "No local commits to push.";
    }
    return "Push is currently unavailable.";
  }

  if (hasOpenPr) {
    return `View ${terminology.singular} is currently unavailable.`;
  }
  if (!hasBranch) {
    return `Detached HEAD: check out a branch before creating a ${terminology.singular}.`;
  }
  if (!gitStatus.hasUpstream && !hasPrimaryRemote) {
    return `Add an "origin" remote before creating a ${terminology.singular}.`;
  }
  if ((gitStatus.aheadOfDefaultCount ?? gitStatus.aheadCount) <= 0) {
    return `No local commits to include in a ${terminology.singular}.`;
  }
  if (isBehind) {
    return `Branch is behind upstream. Pull/rebase before creating a ${terminology.singular}.`;
  }
  return `Create ${terminology.singular} is currently unavailable.`;
}

export function GitActionItemIcon({
  icon,
  SourceControlIcon,
}: {
  icon: GitActionIconName;
  SourceControlIcon: SourceControlIconComponent;
}) {
  if (icon === "commit") return <GitCommitIcon />;
  if (icon === "push") return <CloudUploadIcon />;
  return <SourceControlIcon />;
}

export function GitQuickActionIcon({
  quickAction,
  SourceControlIcon,
}: {
  quickAction: GitQuickAction;
  SourceControlIcon: SourceControlIconComponent;
}) {
  const iconClassName = "size-3.5";
  if (quickAction.kind === "open_pr") return <SourceControlIcon className={iconClassName} />;
  if (quickAction.kind === "open_publish") return <CloudUploadIcon className={iconClassName} />;
  if (quickAction.kind === "run_pull") return <CloudDownloadIcon className={iconClassName} />;
  if (quickAction.kind === "run_action") {
    if (quickAction.action === "commit") return <GitCommitIcon className={iconClassName} />;
    if (quickAction.action === "push" || quickAction.action === "commit_push") {
      return <CloudUploadIcon className={iconClassName} />;
    }
    return <SourceControlIcon className={iconClassName} />;
  }
  if (quickAction.label === "Commit") return <GitCommitIcon className={iconClassName} />;
  if (quickAction.label === "Push") return <CloudUploadIcon className={iconClassName} />;
  return <InfoIcon className={iconClassName} />;
}

export interface GitActionsMenuPopupProps {
  readonly quickAction: GitQuickAction;
  readonly menuItems: ReadonlyArray<GitActionMenuItem>;
  readonly gitStatus: VcsStatusResult | null;
  readonly gitStatusError: string | null;
  readonly isGitActionRunning: boolean;
  readonly hasPrimaryRemote: boolean;
  readonly canPublishRepository: boolean;
  readonly SourceControlIcon: SourceControlIconComponent;
  readonly showStatusSummary?: boolean;
  readonly onRunQuickAction: () => void;
  readonly onSelectMenuItem: (item: GitActionMenuItem) => void;
  readonly onOpenPublishDialog: () => void;
}

export function GitActionsMenuPopup({
  quickAction,
  menuItems,
  gitStatus,
  gitStatusError,
  isGitActionRunning,
  hasPrimaryRemote,
  canPublishRepository,
  SourceControlIcon,
  showStatusSummary = false,
  onRunQuickAction,
  onSelectMenuItem,
  onOpenPublishDialog,
}: GitActionsMenuPopupProps) {
  const changedFileCount = gitStatus?.workingTree.files.length ?? 0;
  const aheadCount = gitStatus?.aheadCount ?? 0;
  const behindCount = gitStatus?.behindCount ?? 0;
  return (
    <MenuPopup align="end" className="w-full min-w-48">
      {showStatusSummary && gitStatus?.isRepo ? (
        <>
          <div
            data-slot="git-actions-menu-summary"
            className="flex flex-col gap-0.5 px-2 py-1.5 text-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 truncate">
                {gitStatus.refName ? (
                  <RedactedInlineText text={gitStatus.refName} />
                ) : (
                  "Detached HEAD"
                )}
              </span>
              {aheadCount > 0 ? (
                <span className="shrink-0 text-caption font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
                  ↑{aheadCount}
                </span>
              ) : null}
              {behindCount > 0 ? (
                <span className="shrink-0 text-caption font-medium tabular-nums text-amber-700 dark:text-amber-400">
                  ↓{behindCount}
                </span>
              ) : null}
            </div>
            <div className="text-caption text-muted-foreground">
              {gitStatus.hasWorkingTreeChanges
                ? changedFileCount > 0
                  ? `${changedFileCount} changed ${changedFileCount === 1 ? "file" : "files"}`
                  : "Uncommitted changes"
                : gitStatus.hasUpstream
                  ? aheadCount === 0 && behindCount === 0
                    ? "Clean · up to date"
                    : "Working tree clean"
                  : hasPrimaryRemote
                    ? "Clean · no upstream"
                    : "Clean · local only"}
            </div>
          </div>
          <MenuSeparator />
        </>
      ) : null}
      {(quickAction.kind === "run_pull" || quickAction.kind === "open_diverged_help") &&
      !quickAction.disabled ? (
        <MenuItem
          disabled={isGitActionRunning}
          onClick={() => {
            onRunQuickAction();
          }}
        >
          <GitQuickActionIcon quickAction={quickAction} SourceControlIcon={SourceControlIcon} />
          {quickAction.kind === "open_diverged_help"
            ? `${quickAction.label} (diverged)`
            : quickAction.label}
        </MenuItem>
      ) : null}
      {menuItems.map((item) => {
        const disabledReason = getMenuActionDisabledReason({
          item,
          gitStatus,
          isBusy: isGitActionRunning,
          hasPrimaryRemote,
        });
        if (item.disabled && disabledReason) {
          return (
            <Popover key={`${item.id}-${item.label}`}>
              <PopoverTrigger
                openOnHover
                nativeButton={false}
                render={<span className="block w-max cursor-not-allowed" />}
              >
                <MenuItem className="w-full" disabled>
                  <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
                  {item.label}
                </MenuItem>
              </PopoverTrigger>
              <PopoverPopup tooltipStyle side="left" align="center">
                {disabledReason}
              </PopoverPopup>
            </Popover>
          );
        }

        return (
          <MenuItem
            key={`${item.id}-${item.label}`}
            disabled={item.disabled}
            onClick={() => {
              onSelectMenuItem(item);
            }}
          >
            <GitActionItemIcon icon={item.icon} SourceControlIcon={SourceControlIcon} />
            {item.label}
          </MenuItem>
        );
      })}
      {canPublishRepository ? (
        <MenuItem
          disabled={isGitActionRunning}
          onClick={() => {
            onOpenPublishDialog();
          }}
        >
          <CloudUploadIcon />
          Publish repository...
        </MenuItem>
      ) : null}
      {gitStatus?.refName === null && (
        <p className="px-2 py-1.5 text-xs text-warning">
          Detached HEAD: create and check out a branch to enable push and pull request actions.
        </p>
      )}
      {gitStatus &&
        gitStatus.refName !== null &&
        !gitStatus.hasWorkingTreeChanges &&
        gitStatus.behindCount > 0 &&
        gitStatus.aheadCount === 0 && (
          <p className="px-2 py-1.5 text-xs text-warning">Behind upstream. Pull/rebase first.</p>
        )}
      {gitStatusError && <p className="px-2 py-1.5 text-xs text-destructive">{gitStatusError}</p>}
    </MenuPopup>
  );
}
