import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  formatByteSize,
  totalStorageBytes,
} from "@t3tools/client-runtime/state/project-statistics";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectFolderRemovalCheck, SidebarProjectGroupingMode } from "@t3tools/contracts";
import {
  AlertTriangleIcon,
  ChartColumnIcon,
  CopyIcon,
  FolderCheckIcon,
  FolderIcon,
  HardDriveIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from "react";
import { useParams, useRouter } from "@tanstack/react-router";

import { useLatestRef } from "~/hooks/useLatestRef";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { useComposerDraftStore } from "../../../composerDraftStore";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useUpdateClientSettings } from "../../../hooks/useSettings";
import { useProjectOverviews } from "../../../lib/projectStatisticsState";
import {
  deriveProjectGroupingOverrideKey,
  type selectProjectGroupingSettings,
} from "../../../logicalProject";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../../sidebarProjectGrouping";
import { useThreadShells } from "../../../state/entities";
import { projectEnvironment } from "../../../state/projects";
import { useAtomCommand } from "../../../state/use-atom-command";
import { resolveThreadRouteTarget } from "../../../threadRoutes";
import { shouldNavigateAfterProjectRemoval } from "../../Sidebar.logic";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { stackedThreadToast, toastManager } from "../../ui/toast";

const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string> = {
  repository: "Group by repository",
  repository_path: "Group by repository path",
  separate: "Keep separate",
};

type DialogFinalFocus = ComponentProps<typeof DialogPopup>["finalFocus"];

interface PendingProjectRemoval {
  readonly projectGroup: SidebarProjectSnapshot;
  readonly members: readonly SidebarProjectGroupMember[];
}

function pluralCount(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`;
}

function RemoveProjectMembersDialog({
  pending,
  finalFocus,
  onClose,
}: {
  readonly pending: PendingProjectRemoval;
  readonly finalFocus: DialogFinalFocus;
  readonly onClose: () => void;
}) {
  const router = useRouter();
  const threads = useThreadShells();
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeTargetRef = useLatestRef(routeTarget);
  const { overviews } = useProjectOverviews();
  const deleteProject = useAtomCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const removeWithFolder = useAtomCommand(projectEnvironment.removeWithFolder, {
    reportFailure: false,
  });
  const checkFolderRemoval = useAtomCommand(projectEnvironment.checkFolderRemoval, {
    reportFailure: false,
  });

  const [alsoFolder, setAlsoFolder] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [checkingFolders, setCheckingFolders] = useState(true);
  const [folderChecks, setFolderChecks] = useState<ReadonlyMap<string, ProjectFolderRemovalCheck>>(
    () => new Map(),
  );

  const { members, projectGroup } = pending;

  useEffect(() => {
    let cancelled = false;
    setAlsoFolder(false);
    setCheckingFolders(true);
    setFolderChecks(new Map());
    void Promise.all(
      members.map(async (member) => {
        const result = await checkFolderRemoval({
          environmentId: member.environmentId,
          input: { projectId: member.id },
        });
        return [
          member.physicalProjectKey,
          result._tag === "Success" ? result.value : null,
        ] as const;
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next = new Map<string, ProjectFolderRemovalCheck>();
      for (const [key, value] of entries) {
        if (value) next.set(key, value);
      }
      setFolderChecks(next);
      setCheckingFolders(false);
    });
    return () => {
      cancelled = true;
    };
  }, [checkFolderRemoval, members]);

  const overviewByKey = useMemo(() => {
    const map = new Map<string, (typeof overviews)[number]>();
    for (const overview of overviews) {
      map.set(`${overview.project.environmentId}:${overview.project.id}`, overview);
    }
    return map;
  }, [overviews]);

  const memberDetails = useMemo(() => {
    return members.map((member) => {
      const check = folderChecks.get(member.physicalProjectKey) ?? null;
      const overview = overviewByKey.get(`${member.environmentId}:${member.id}`) ?? null;
      const liveThreads = threads.filter(
        (thread) => thread.environmentId === member.environmentId && thread.projectId === member.id,
      );
      const workingCount = liveThreads.filter(
        (thread) => thread.session?.status === "running",
      ).length;
      const chatCount = overview?.statistics
        ? overview.statistics.activeThreads + overview.statistics.archivedThreads
        : liveThreads.length;
      const archivedCount = overview?.statistics?.archivedThreads ?? 0;
      const chatStorageBytes = overview?.statistics
        ? totalStorageBytes(overview.statistics.storage)
        : null;
      const folderBytes = overview?.folder?.bytes ?? check?.folderBytes ?? null;
      return {
        member,
        check,
        liveThreads,
        workingCount,
        chatCount,
        archivedCount,
        chatStorageBytes,
        folderBytes,
      };
    });
  }, [folderChecks, members, overviewByKey, threads]);

  const removableMembers = memberDetails.filter((detail) => detail.check?.removable === true);
  const blockedMembers = memberDetails.filter(
    (detail) => detail.check !== null && !detail.check.removable,
  );
  const canRemoveAnyFolder = removableMembers.length > 0;
  const movingFolders = alsoFolder && canRemoveAnyFolder;

  const trashNames = [
    ...new Set(
      memberDetails
        .map((detail) => detail.check?.trashName)
        .filter((name): name is string => Boolean(name)),
    ),
  ];
  const trashLabel =
    trashNames.length === 1
      ? trashNames[0]!
      : trashNames.length > 1
        ? trashNames.join(" / ")
        : "Trash";

  const totalChats = memberDetails.reduce((sum, detail) => sum + detail.chatCount, 0);
  const totalArchived = memberDetails.reduce((sum, detail) => sum + detail.archivedCount, 0);
  const totalWorking = memberDetails.reduce((sum, detail) => sum + detail.workingCount, 0);
  const knownChatStorage = memberDetails.filter((detail) => detail.chatStorageBytes !== null);
  const totalChatStorageBytes =
    knownChatStorage.length > 0
      ? knownChatStorage.reduce((sum, detail) => sum + (detail.chatStorageBytes ?? 0), 0)
      : null;

  const removableKnownDisk = removableMembers.filter((detail) => detail.folderBytes !== null);
  const totalRemovableDiskBytes =
    removableKnownDisk.length > 0
      ? removableKnownDisk.reduce((sum, detail) => sum + (detail.folderBytes ?? 0), 0)
      : null;

  const totalRemovalBytes =
    (totalChatStorageBytes ?? 0) +
    (movingFolders && totalRemovableDiskBytes !== null ? totalRemovableDiskBytes : 0);
  const hasKnownRemovalSize =
    totalChatStorageBytes !== null || (movingFolders && totalRemovableDiskBytes !== null);

  const isWholeGroup = members.length === projectGroup.memberProjects.length;
  const singleMember = members.length === 1 ? members[0]! : null;
  const titleText = singleMember
    ? `Remove “${singleMember.title}”?`
    : `Remove ${members.length} entries for “${projectGroup.displayName}”?`;

  const handleConfirm = async () => {
    if (removing) return;
    setRemoving(true);
    const draftStore = useComposerDraftStore.getState();
    let shouldNavigate = false;

    for (const detail of memberDetails) {
      const { check, liveThreads, member } = detail;
      const projectRef = scopeProjectRef(member.environmentId, member.id);
      const projectDraftThread = draftStore.getDraftThreadByProjectRef(projectRef);
      const memberRemovalNeedsNavigation = shouldNavigateAfterProjectRemoval({
        routeTarget: routeTargetRef.current,
        projectThreads: liveThreads,
        projectDraftId: projectDraftThread?.draftId ?? null,
      });

      const removeMemberFolder = movingFolders && check?.removable === true;
      const result = removeMemberFolder
        ? await removeWithFolder({
            environmentId: member.environmentId,
            input: { projectId: member.id },
          })
        : await deleteProject({
            environmentId: member.environmentId,
            input: {
              projectId: member.id,
              force: true,
            },
          });

      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Failed to remove “${member.title}”`,
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        setRemoving(false);
        if (shouldNavigate) {
          void router.navigate({ to: "/" });
        }
        return;
      }

      shouldNavigate ||= memberRemovalNeedsNavigation;
      if (projectDraftThread) {
        draftStore.clearDraftThread(projectDraftThread.draftId);
      }
      draftStore.clearProjectDraftThreadId(projectRef);

      const folderResult =
        removeMemberFolder && typeof result.value === "object" && "folder" in result.value
          ? result.value
          : null;
      if (folderResult?.folder === "kept") {
        toastManager.add({
          type: "warning",
          title: `Removed “${member.title}”, but its folder stayed`,
          description: folderResult.detail ?? undefined,
        });
      } else if (singleMember) {
        toastManager.add({
          type: "success",
          title: folderResult
            ? `Removed “${member.title}” and moved its folder to ${folderResult.trashName}`
            : `Removed “${member.title}”`,
        });
      }
    }

    if (!singleMember) {
      toastManager.add({
        type: "success",
        title: movingFolders
          ? `Removed ${members.length} project entries and moved eligible folders to ${trashLabel}`
          : `Removed ${members.length} project entries`,
      });
    }

    setRemoving(false);
    onClose();
    if (shouldNavigate) {
      void router.navigate({ to: "/" });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !removing) onClose();
      }}
    >
      <DialogPopup className="max-w-md" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle className="text-balance">{titleText}</DialogTitle>
          <DialogDescription>
            {isWholeGroup
              ? "Choose whether to remove only Solla project data or also move files on disk."
              : "Other entries in this grouped project will stay untouched."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3 text-sm">
          <div className="space-y-2">
            {memberDetails.map((detail) => {
              const memberMoving = movingFolders && detail.check?.removable === true;
              const sizeText =
                detail.folderBytes != null
                  ? formatByteSize(detail.folderBytes)
                  : checkingFolders
                    ? "Measuring…"
                    : null;
              return (
                <div
                  key={detail.member.physicalProjectKey}
                  className={cn(
                    "flex items-start gap-2.5 rounded-xl border px-3.5 py-3 transition-colors",
                    memberMoving
                      ? "border-destructive/40 bg-destructive/8"
                      : "border-[var(--line)] bg-surface-tile",
                  )}
                >
                  {memberMoving ? (
                    <Trash2Icon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
                  ) : (
                    <FolderCheckIcon
                      className="mt-0.5 size-4 shrink-0 text-success-foreground"
                      aria-hidden
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                      <span className="inline-flex min-w-0 items-center gap-1 text-xs font-medium text-muted-foreground">
                        <ServerIcon className="size-3 shrink-0 opacity-70" aria-hidden />
                        <span className="truncate">
                          {detail.member.environmentLabel ?? "Current environment"}
                        </span>
                      </span>
                      {sizeText ? (
                        <span
                          className={cn(
                            "rounded-md px-1.5 py-0.5 text-caption font-medium tabular-nums",
                            memberMoving
                              ? "bg-destructive/15 text-destructive"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {sizeText} on disk
                        </span>
                      ) : null}
                    </div>
                    <p className="font-mono text-xs break-all text-foreground">
                      {detail.member.workspaceRoot}
                    </p>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {memberMoving
                        ? `This folder and everything inside it moves to ${detail.check?.trashName}.`
                        : "The folder and your files on disk stay untouched."}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>

          {checkingFolders ? (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--line)] bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
              <HardDriveIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
              <span>Checking folder size and disk removal eligibility…</span>
            </div>
          ) : folderChecks.size > 0 ? (
            <label
              className={cn(
                "flex min-h-11 items-start gap-3 rounded-xl border px-3.5 py-3 transition-colors",
                movingFolders
                  ? "border-destructive/40 bg-destructive/5"
                  : "border-[var(--line)] bg-card",
                canRemoveAnyFolder
                  ? "cursor-pointer hover:border-foreground/20"
                  : "cursor-not-allowed opacity-75",
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={movingFolders}
                disabled={!canRemoveAnyFolder || removing}
                onCheckedChange={(checked) => setAlsoFolder(checked === true)}
              />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <span
                    className={cn(
                      "font-medium",
                      canRemoveAnyFolder ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    Also move files on disk to {trashLabel}
                  </span>
                  {canRemoveAnyFolder && totalRemovableDiskBytes !== null ? (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 text-caption font-medium text-muted-foreground tabular-nums">
                      {formatByteSize(totalRemovableDiskBytes)}
                    </span>
                  ) : null}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {canRemoveAnyFolder
                    ? blockedMembers.length > 0
                      ? `Moves ${pluralCount(removableMembers.length, "eligible folder")} to ${trashLabel}. ${pluralCount(blockedMembers.length, "protected folder")} will stay on disk.`
                      : `Moves the project folder and all files inside it to ${trashLabel}. You can restore it until emptied.`
                    : (blockedMembers[0]?.check?.reason ??
                      "This folder cannot be moved automatically.")}
                </span>
              </span>
            </label>
          ) : null}

          <div className="rounded-xl border border-[var(--line)] bg-muted/25 px-3.5 py-3">
            <div className={cn(SECTION_LABEL_CLASS, "mb-2 text-muted-foreground")}>
              Removal summary
            </div>
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">
                  Solla chats &amp; temp data ({pluralCount(totalChats, "chat")}
                  {totalArchived > 0 ? `, ${totalArchived.toLocaleString()} archived` : ""})
                </dt>
                <dd className="shrink-0 font-medium text-foreground tabular-nums">
                  {totalChatStorageBytes !== null
                    ? formatByteSize(totalChatStorageBytes)
                    : totalChats > 0
                      ? "Cleared"
                      : "Entry only"}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">
                  {members.length > 1 ? "Project folders on disk" : "Project folder on disk"}
                </dt>
                <dd
                  className={cn(
                    "shrink-0 font-medium tabular-nums",
                    movingFolders ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {movingFolders
                    ? `${totalRemovableDiskBytes !== null ? formatByteSize(totalRemovableDiskBytes) : "Selected"} → ${trashLabel}`
                    : "Kept"}
                </dd>
              </div>
              {hasKnownRemovalSize ? (
                <div className="mt-1.5 flex items-baseline justify-between gap-3 border-t border-[var(--line)] pt-2">
                  <dt className="font-medium text-foreground">Total to remove</dt>
                  <dd className="shrink-0 font-semibold text-foreground tabular-nums">
                    {formatByteSize(totalRemovalBytes)}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>

          {totalWorking > 0 ? (
            <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2.5 text-xs text-warning-foreground">
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                {pluralCount(totalWorking, "chat")} {totalWorking === 1 ? "is" : "are"} working
                right now and will be stopped.
              </span>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose
            disabled={removing}
            render={<Button variant="outline" className="max-sm:min-h-11 max-sm:w-full" />}
          >
            Cancel
          </DialogClose>
          <Button
            variant="destructive"
            className="max-sm:min-h-11 max-sm:w-full"
            disabled={removing}
            onClick={() => void handleConfirm()}
          >
            <Trash2Icon />
            {removing
              ? "Removing…"
              : movingFolders
                ? "Remove project & files"
                : members.length > 1
                  ? "Remove all entries"
                  : "Remove project"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface SidebarV2ProjectSettingsDialogProps {
  readonly target: SidebarProjectSnapshot | null;
  readonly onClose: () => void;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
  /** What to focus once the dialog, or the removal confirmation it opened, has closed. */
  readonly finalFocus?: DialogFinalFocus;
}

export function SidebarV2ProjectSettingsDialog(props: SidebarV2ProjectSettingsDialogProps) {
  const { finalFocus, onClose, projectGroupingSettings, target } = props;
  const router = useRouter();
  const updateProject = useAtomCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const updateSettings = useUpdateClientSettings();
  const [pendingRemoval, setPendingRemoval] = useState<PendingProjectRemoval | null>(null);

  const { copyToClipboard: copyProjectPath } = useCopyToClipboard<{ path: string }>({
    onCopy: ({ path }) => {
      toastManager.add({
        type: "success",
        title: "Path copied",
        description: path,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });

  const requestRemoveProjectMembers = useCallback(
    (projectGroup: SidebarProjectSnapshot, members: readonly SidebarProjectGroupMember[]) => {
      onClose();
      setPendingRemoval({ projectGroup, members });
    },
    [onClose],
  );

  const renameProjectMember = useCallback(
    async (member: SidebarProjectGroupMember, nextTitle: string) => {
      const title = nextTitle.trim();
      if (!title) {
        toastManager.add({ type: "warning", title: "Project title cannot be empty" });
        return;
      }
      if (title === member.title) return;
      const result = await updateProject({
        environmentId: member.environmentId,
        input: { projectId: member.id, title },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to rename project",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    },
    [updateProject],
  );

  const updateProjectGroupingPreference = useCallback(
    (member: SidebarProjectGroupMember, selection: SidebarProjectGroupingMode | "inherit") => {
      const overrideKey = deriveProjectGroupingOverrideKey(member);
      const nextOverrides = { ...projectGroupingSettings.sidebarProjectGroupingOverrides };
      if (selection === "inherit") {
        delete nextOverrides[overrideKey];
      } else {
        nextOverrides[overrideKey] = selection;
      }
      updateSettings({ sidebarProjectGroupingOverrides: nextOverrides });
    },
    [projectGroupingSettings.sidebarProjectGroupingOverrides, updateSettings],
  );

  return (
    <>
      <Dialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogPopup
          className="max-w-xl"
          // The confirmation opens as this closes, and must keep the focus it takes.
          finalFocus={pendingRemoval ? false : finalFocus}
        >
          <DialogHeader className="gap-3 pb-1!">
            <DialogTitle className="text-balance">Project settings</DialogTitle>
            <DialogDescription className="sr-only">
              Manage project names, grouping rules, and environments.
            </DialogDescription>
            <div className="grid gap-1.5 text-base text-muted-foreground">
              {target?.memberProjects.map((member) => (
                <div
                  key={member.physicalProjectKey}
                  className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
                >
                  <span className="flex min-w-0 items-center gap-1">
                    <FolderIcon className="size-3.5 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate font-mono text-sm sm:text-base">
                      {member.workspaceRoot}
                    </span>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="size-6 shrink-0 rounded-sm"
                      aria-label="Copy project path"
                      title="Copy project path"
                      onClick={() =>
                        copyProjectPath(member.workspaceRoot, { path: member.workspaceRoot })
                      }
                    >
                      <CopyIcon className="size-3.5" aria-hidden />
                    </Button>
                  </span>
                  <span className="flex min-w-0 shrink-0 items-center gap-1 text-sm sm:text-base">
                    <ServerIcon className="size-3.5 shrink-0 opacity-60" />
                    <span className="min-w-0 truncate">
                      {member.environmentLabel ?? "Current environment"}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </DialogHeader>
          <DialogPanel className="p-0">
            <div className="divide-y divide-border">
              {target?.memberProjects.map((member) => (
                <section
                  key={member.physicalProjectKey}
                  className="grid min-w-0 gap-5 px-6 pb-5 pt-2 sm:gap-4 sm:pb-4 sm:pt-2"
                >
                  <div className="grid gap-4 sm:grid-cols-2 sm:gap-3">
                    <label className="grid min-w-0 gap-1.5">
                      <span className="font-medium text-foreground">Project name</span>
                      <Input
                        key={`${member.physicalProjectKey}:${member.title}`}
                        aria-label={`Project name in ${member.environmentLabel ?? "current environment"}`}
                        defaultValue={member.title}
                        onBlur={(event) => {
                          void renameProjectMember(member, event.currentTarget.value);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") event.currentTarget.blur();
                        }}
                      />
                    </label>
                    <label className="grid min-w-0 gap-1.5">
                      <span className="font-medium text-foreground">Grouping rule</span>
                      <Select
                        value={
                          projectGroupingSettings.sidebarProjectGroupingOverrides?.[
                            deriveProjectGroupingOverrideKey(member)
                          ] ?? "inherit"
                        }
                        onValueChange={(value) => {
                          if (
                            value === "inherit" ||
                            value === "repository" ||
                            value === "repository_path" ||
                            value === "separate"
                          ) {
                            updateProjectGroupingPreference(member, value);
                          }
                        }}
                      >
                        <SelectTrigger
                          className="w-full sm:min-h-7.5"
                          aria-label={`Grouping rule for ${member.environmentLabel ?? "current environment"}`}
                        >
                          <SelectValue>
                            {(() => {
                              const selection =
                                projectGroupingSettings.sidebarProjectGroupingOverrides?.[
                                  deriveProjectGroupingOverrideKey(member)
                                ] ?? "inherit";
                              return selection === "inherit"
                                ? `Default (${PROJECT_GROUPING_MODE_LABELS[projectGroupingSettings.sidebarProjectGroupingMode]})`
                                : PROJECT_GROUPING_MODE_LABELS[selection];
                            })()}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup align="start" alignItemWithTrigger={false}>
                          <SelectItem hideIndicator value="inherit">
                            Use global default
                          </SelectItem>
                          <SelectItem hideIndicator value="repository">
                            {PROJECT_GROUPING_MODE_LABELS.repository}
                          </SelectItem>
                          <SelectItem hideIndicator value="repository_path">
                            {PROJECT_GROUPING_MODE_LABELS.repository_path}
                          </SelectItem>
                          <SelectItem hideIndicator value="separate">
                            {PROJECT_GROUPING_MODE_LABELS.separate}
                          </SelectItem>
                        </SelectPopup>
                      </Select>
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="-ms-2 max-sm:min-h-10"
                      onClick={() => {
                        onClose();
                        void router.navigate({
                          to: "/settings/projects/$environmentId/$projectId",
                          params: { environmentId: member.environmentId, projectId: member.id },
                        });
                      }}
                    >
                      <ChartColumnIcon />
                      Usage and storage
                    </Button>
                    {target.memberProjects.length > 1 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive-foreground hover:bg-destructive/8 hover:text-destructive-foreground max-sm:min-h-10"
                        onClick={() => requestRemoveProjectMembers(target, [member])}
                      >
                        <Trash2Icon />
                        Remove project
                      </Button>
                    ) : null}
                  </div>
                </section>
              ))}
            </div>
            {target && target.memberProjects.length > 1 ? (
              <div className="flex flex-col gap-3 border-t border-border bg-muted/32 px-6 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-base font-medium text-foreground sm:text-sm">
                    Remove this project everywhere
                  </p>
                  <p className="text-base text-pretty text-muted-foreground sm:text-sm">
                    Deletes all grouped entries, chat history, and optionally files on disk.
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="destructive-outline"
                  className="shrink-0 max-sm:min-h-11 max-sm:w-full"
                  onClick={() => requestRemoveProjectMembers(target, target.memberProjects)}
                >
                  <Trash2Icon />
                  Remove all entries
                </Button>
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter
            variant="bare"
            className={cn(target?.memberProjects.length === 1 && "sm:justify-between")}
          >
            {target?.memberProjects.length === 1 ? (
              <Button
                variant="destructive-outline"
                className="max-sm:min-h-11 max-sm:w-full"
                onClick={() => requestRemoveProjectMembers(target, target.memberProjects)}
              >
                <Trash2Icon />
                Remove project
              </Button>
            ) : null}
            <DialogClose render={<Button className="max-sm:min-h-11 max-sm:w-full" />}>
              Close
            </DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {pendingRemoval ? (
        <RemoveProjectMembersDialog
          pending={pendingRemoval}
          finalFocus={finalFocus}
          onClose={() => setPendingRemoval(null)}
        />
      ) : null}
    </>
  );
}
