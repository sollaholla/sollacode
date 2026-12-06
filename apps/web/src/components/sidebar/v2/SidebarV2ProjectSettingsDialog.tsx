import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { ChartColumnIcon, CopyIcon, FolderIcon, ServerIcon, Trash2Icon } from "lucide-react";
import { useCallback } from "react";
import { useRouter } from "@tanstack/react-router";

import { useLatestRef } from "~/hooks/useLatestRef";
import { cn } from "~/lib/utils";
import { useComposerDraftStore } from "../../../composerDraftStore";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useUpdateClientSettings } from "../../../hooks/useSettings";
import { readLocalApi } from "../../../localApi";
import {
  deriveProjectGroupingOverrideKey,
  type selectProjectGroupingSettings,
} from "../../../logicalProject";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../../sidebarProjectGrouping";
import { projectEnvironment } from "../../../state/projects";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { resolveThreadRouteTarget } from "../../../threadRoutes";
import { shouldNavigateAfterProjectRemoval } from "../../Sidebar.logic";
import { Button } from "../../ui/button";
import {
  Dialog,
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

export interface SidebarV2ProjectSettingsDialogProps {
  readonly target: SidebarProjectSnapshot | null;
  readonly onClose: () => void;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeTarget: ReturnType<typeof resolveThreadRouteTarget>;
  readonly projectGroupingSettings: ReturnType<typeof selectProjectGroupingSettings>;
}

export function SidebarV2ProjectSettingsDialog(props: SidebarV2ProjectSettingsDialogProps) {
  const { onClose, projectGroupingSettings, routeTarget, target, threads } = props;
  const router = useRouter();
  const deleteProject = useAtomCommand(projectEnvironment.delete, {
    reportFailure: false,
  });
  const updateProject = useAtomCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const updateSettings = useUpdateClientSettings();
  const routeTargetRef = useLatestRef(routeTarget);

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

  const handleRemoveProjectMembers = useCallback(
    async (projectGroup: SidebarProjectSnapshot, members: readonly SidebarProjectGroupMember[]) => {
      const api = readLocalApi();
      if (!api) return;

      const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
      const projectThreads = threads.filter((thread) =>
        memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
      );
      const isWholeGroup = members.length === projectGroup.memberProjects.length;
      const singleMember = members.length === 1 ? members[0]! : null;
      const targetLabel = singleMember?.title ?? projectGroup.displayName;
      const confirmed = await settlePromise(() =>
        api.dialogs.confirm(
          projectThreads.length > 0
            ? [
                `Remove project "${targetLabel}" and delete its ${projectThreads.length} thread${projectThreads.length === 1 ? "" : "s"}?`,
                ...(singleMember
                  ? [
                      `Path: ${singleMember.workspaceRoot}`,
                      ...(singleMember.environmentLabel
                        ? [`Environment: ${singleMember.environmentLabel}`]
                        : []),
                    ]
                  : [`This removes ${members.length} grouped project entries.`]),
                "This permanently clears conversation history for those threads.",
                isWholeGroup
                  ? "This removes only the project entries, not the files on disk."
                  : "Other entries in this grouped project are unaffected.",
                "This action cannot be undone.",
              ].join("\n")
            : [
                `Remove project "${targetLabel}"?`,
                ...(singleMember
                  ? [
                      `Path: ${singleMember.workspaceRoot}`,
                      ...(singleMember.environmentLabel
                        ? [`Environment: ${singleMember.environmentLabel}`]
                        : []),
                    ]
                  : [`This removes ${members.length} grouped project entries.`]),
                isWholeGroup
                  ? "This removes only the project entries, not the files on disk."
                  : "Other entries in this grouped project are unaffected.",
              ].join("\n"),
        ),
      );
      if (confirmed._tag === "Failure" || !confirmed.value) return;

      const draftStore = useComposerDraftStore.getState();
      let shouldNavigate = false;
      for (const project of members) {
        const memberThreads = projectThreads.filter(
          (thread) =>
            thread.environmentId === project.environmentId && thread.projectId === project.id,
        );
        const projectRef = scopeProjectRef(project.environmentId, project.id);
        const projectDraftThread = draftStore.getDraftThreadByProjectRef(projectRef);
        const memberRemovalNeedsNavigation = shouldNavigateAfterProjectRemoval({
          routeTarget: routeTargetRef.current,
          projectThreads: memberThreads,
          projectDraftId: projectDraftThread?.draftId ?? null,
        });

        const result = await deleteProject({
          environmentId: project.environmentId,
          input: {
            projectId: project.id,
            ...(memberThreads.length > 0 ? { force: true } : {}),
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: `Failed to remove "${project.title}"`,
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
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
      }

      if (shouldNavigate) {
        void router.navigate({ to: "/" });
      }
    },
    [deleteProject, router, threads],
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
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader className="gap-3 pb-1!">
          <DialogTitle className="text-balance">Project settings</DialogTitle>
          <DialogDescription className="sr-only">
            Manage project names, grouping rules, and environments.
          </DialogDescription>
          <div className="grid gap-1.5 text-base text-muted-foreground">
            {target?.memberProjects.map((member) => (
              <div key={member.physicalProjectKey} className="flex min-w-0 items-center gap-3">
                <span className="flex min-w-0 items-center gap-1">
                  <FolderIcon className="size-3.5 shrink-0 opacity-60" />
                  <span className="min-w-0 truncate font-mono">{member.workspaceRoot}</span>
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
                <span className="flex min-w-0 shrink-0 items-center gap-1">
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
                <div className="flex items-center justify-between gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="-ms-2"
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
                      className="text-destructive-foreground hover:bg-destructive/8 hover:text-destructive-foreground"
                      onClick={() => {
                        const projectGroup = target;
                        onClose();
                        void handleRemoveProjectMembers(projectGroup, [member]);
                      }}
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
                  Deletes all grouped entries and their conversation history.
                </p>
              </div>
              <Button
                size="sm"
                variant="destructive-outline"
                className="shrink-0"
                onClick={() => {
                  const projectGroup = target;
                  onClose();
                  void handleRemoveProjectMembers(projectGroup, projectGroup.memberProjects);
                }}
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
              onClick={() => {
                const projectGroup = target;
                onClose();
                void handleRemoveProjectMembers(projectGroup, projectGroup.memberProjects);
              }}
            >
              <Trash2Icon />
              Remove project
            </Button>
          ) : null}
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
