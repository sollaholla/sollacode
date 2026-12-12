import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import {
  ThreadId,
  type EnvironmentId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type VibeBoard,
  type VibeBoardSnapshot,
} from "@t3tools/contracts";
import { scriptsForThread } from "@t3tools/shared/projectScripts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { sameVibeWorkspacePath } from "@t3tools/shared/vibe";
import { GitBranchIcon } from "lucide-react";
import { memo, useMemo } from "react";

import { useProjectScriptMutations } from "../../hooks/useProjectScriptMutations";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";
import type { Project } from "../../types";
import GitActionsControl from "../GitActionsControl";
import { ProjectScriptsControlForProject } from "../ProjectScriptsControl";
import { TerminalSessionIcon } from "../chat/TerminalSessionIcon";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { ToolbarControl } from "../ui/toolbar-control";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Stable terminal session namespace for project scripts launched from a Vibe board. */
export function vibeBoardTerminalThreadId(projectId: ProjectId): ThreadId {
  return ThreadId.make(`vibe-board-${projectId}`);
}

/**
 * Resolve the Git working directory for a project's Vibe board: prefer the
 * board's resolved `repositoryRoot` or explicit `gitRepoPath` when configured,
 * falling back to the project's workspace root.
 */
export function resolveVibeProjectGitCwd(input: {
  readonly snapshot: Pick<VibeBoardSnapshot, "repositoryRoot" | "gitRepoPath"> | null | undefined;
  readonly board: Pick<VibeBoard, "gitRepoPath"> | null | undefined;
  readonly project: Pick<Project, "workspaceRoot"> | null | undefined;
}): string | null {
  return (
    input.snapshot?.repositoryRoot ??
    input.snapshot?.gitRepoPath ??
    input.board?.gitRepoPath ??
    input.project?.workspaceRoot ??
    null
  );
}

export interface VibeGitInfoChipProps {
  readonly environmentId: EnvironmentId;
  readonly gitCwd: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly className?: string;
}

/**
 * Compact read-only Git status chip showing the active branch, ahead/behind
 * counts, and dirty indicator for the Vibe project's repository root.
 */
export const VibeGitInfoChip = memo(function VibeGitInfoChip({
  environmentId,
  gitCwd,
  projectWorkspaceRoot,
  className,
}: VibeGitInfoChipProps) {
  const gitStatusQuery = useEnvironmentQuery(
    gitCwd !== null
      ? vcsEnvironment.status({
          environmentId,
          input: { cwd: gitCwd },
        })
      : null,
  );
  const gitStatus = gitStatusQuery.data;
  if (!gitStatus?.isRepo) {
    return null;
  }

  const redactedBranchName = gitStatus.refName
    ? redactSensitiveTextInline(gitStatus.refName)
    : null;
  const redactedBranchLabel = redactedBranchName ?? "Detached HEAD";
  const aheadCount = gitStatus.aheadCount;
  const behindCount = gitStatus.behindCount;
  const changedFileCount = gitStatus.workingTree.files.length;
  const insertions = gitStatus.workingTree.insertions;
  const deletions = gitStatus.workingTree.deletions;
  const hasChanges = gitStatus.hasWorkingTreeChanges;
  const openPrNumber = gitStatus.pr?.state === "open" ? gitStatus.pr.number : null;
  const showLinkedRepoPath =
    gitCwd !== null &&
    projectWorkspaceRoot !== null &&
    !sameVibeWorkspacePath(gitCwd, projectWorkspaceRoot);

  const syncSummary =
    aheadCount > 0 || behindCount > 0
      ? [
          aheadCount > 0 ? `${aheadCount} ahead` : null,
          behindCount > 0 ? `${behindCount} behind` : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : gitStatus.hasUpstream
        ? "Up to date"
        : gitStatus.hasPrimaryRemote
          ? "No upstream"
          : "Local repository";

  const workingTreeSummary = hasChanges
    ? changedFileCount > 0
      ? `${changedFileCount} changed ${changedFileCount === 1 ? "file" : "files"}${
          insertions > 0 || deletions > 0 ? ` (+${insertions} −${deletions})` : ""
        }`
      : "Uncommitted changes"
    : "Working tree clean";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            role="group"
            tabIndex={0}
            data-slot="vibe-git-info-chip"
            aria-label={`Git branch ${redactedBranchLabel}, ${workingTreeSummary}, ${syncSummary}`}
            className={cn(
              "inline-flex h-7 min-w-0 max-w-40 shrink-0 cursor-default items-center gap-1 rounded-[10px] border border-[var(--line-strong)] bg-transparent px-2 text-xs text-foreground transition-[background-color,border-color,color] duration-150 hover:border-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-500/40 focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              className,
            )}
          />
        }
      >
        <GitBranchIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 max-w-24 truncate font-medium">
          {redactedBranchName ?? "Detached"}
        </span>
        {aheadCount > 0 ? (
          <span className="shrink-0 text-[11px] font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
            <span aria-hidden="true">↑{aheadCount}</span>
            <span className="sr-only">, {aheadCount} ahead</span>
          </span>
        ) : null}
        {behindCount > 0 ? (
          <span className="shrink-0 text-[11px] font-medium tabular-nums text-amber-700 dark:text-amber-400">
            <span aria-hidden="true">↓{behindCount}</span>
            <span className="sr-only">, {behindCount} behind</span>
          </span>
        ) : null}
        {hasChanges ? (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium tabular-nums text-amber-700 dark:text-amber-400">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
            {changedFileCount > 0 ? <span aria-hidden="true">{changedFileCount}</span> : null}
            <span className="sr-only">, {workingTreeSummary}</span>
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup
        side="bottom"
        align="end"
        className="max-w-xs space-y-0.5 text-[11px] leading-snug"
      >
        <div className="font-medium text-foreground">
          {gitStatus.refName ? <RedactedInlineText text={gitStatus.refName} /> : "Detached HEAD"}
          {openPrNumber !== null ? ` · PR #${openPrNumber}` : ""}
        </div>
        <div className="text-muted-foreground">{workingTreeSummary}</div>
        <div className="text-muted-foreground">{syncSummary}</div>
        {showLinkedRepoPath ? (
          <div className="truncate font-mono text-[10px] text-muted-foreground">
            <RedactedInlineText text={gitCwd} />
          </div>
        ) : null}
      </TooltipPopup>
    </Tooltip>
  );
});

export interface VibeBoardProjectControlsProps {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "id" | "title" | "workspaceRoot" | "scripts"> | null;
  readonly snapshot: Pick<VibeBoardSnapshot, "repositoryRoot" | "gitRepoPath"> | null;
  readonly board: Pick<VibeBoard, "gitRepoPath"> | null | undefined;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly preferredScriptId: string | null;
  readonly onRunScript: (script: ProjectScript) => void;
  readonly terminalSessionCount: number;
  readonly terminalWorking: boolean;
  readonly terminalDrawerOpen: boolean;
  readonly onToggleTerminalDrawer: () => void;
  readonly showGitInfoChip?: boolean;
  readonly className?: string;
}

/**
 * Project-level quick controls rendered in the Vibe board header: project
 * actions/scripts, optional active terminal toggle, compact Git branch/status
 * chip, and Git actions control.
 */
export const VibeBoardProjectControls = memo(function VibeBoardProjectControls({
  environmentId,
  project,
  snapshot,
  board,
  keybindings,
  preferredScriptId,
  onRunScript,
  terminalSessionCount,
  terminalWorking,
  terminalDrawerOpen,
  onToggleTerminalDrawer,
  showGitInfoChip = true,
  className,
}: VibeBoardProjectControlsProps) {
  const { saveProjectScript, updateProjectScript, deleteProjectScript } = useProjectScriptMutations(
    {
      environmentId,
      project,
    },
  );

  const visibleProjectScripts = useMemo(() => {
    if (!project) return [];
    return scriptsForThread(project.scripts ?? [], project.id, null);
  }, [project]);

  const gitCwd = useMemo(
    () => resolveVibeProjectGitCwd({ snapshot, board, project }),
    [board, project, snapshot],
  );

  if (!project || isBuiltInProject(project)) {
    return null;
  }

  const showTerminalToggle = terminalSessionCount > 0 || terminalDrawerOpen;

  return (
    <div
      data-slot="vibe-board-project-controls"
      className={cn("flex shrink-0 items-center gap-1", className)}
    >
      <ProjectScriptsControlForProject
        environmentId={environmentId}
        cwd={project.workspaceRoot}
        scripts={visibleProjectScripts}
        keybindings={keybindings}
        preferredScriptId={preferredScriptId}
        onRunScript={onRunScript}
        onAddScript={saveProjectScript}
        onUpdateScript={updateProjectScript}
        onDeleteScript={deleteProjectScript}
        compact
      />

      {showTerminalToggle ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <ToolbarControl
                size="icon-xs"
                aria-label={terminalDrawerOpen ? "Hide project terminal" : "Show project terminal"}
                aria-pressed={terminalDrawerOpen}
                className={cn(
                  "max-md:h-7 max-md:w-7 max-md:min-h-7 max-md:min-w-7 max-md:rounded-[8px] max-sm:h-7 max-sm:w-7 max-sm:min-h-7 max-sm:min-w-7 pointer-coarse:max-md:min-h-7 pointer-coarse:max-md:min-w-7",
                  terminalDrawerOpen && "border-primary/45 bg-primary/[0.08] text-foreground",
                )}
                onClick={onToggleTerminalDrawer}
              />
            }
          >
            <TerminalSessionIcon
              className="size-3.5"
              working={terminalWorking}
              workingLabel="Project terminal running"
            />
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {terminalDrawerOpen ? "Hide project terminal" : "Show project terminal"}
          </TooltipPopup>
        </Tooltip>
      ) : null}

      {showGitInfoChip && gitCwd !== null ? (
        <VibeGitInfoChip
          environmentId={environmentId}
          gitCwd={gitCwd}
          projectWorkspaceRoot={project.workspaceRoot}
          className="hidden lg:inline-flex"
        />
      ) : null}

      {gitCwd !== null ? (
        <GitActionsControl
          environmentId={environmentId}
          gitCwd={gitCwd}
          activeThreadRef={null}
          hideWhenNotRepo
          assumeRepo={Boolean(snapshot?.repositoryRoot)}
          compact
          showStatusSummary
        />
      ) : null}
    </div>
  );
});
