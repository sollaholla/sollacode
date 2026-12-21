import { useNavigate } from "@tanstack/react-router";
import { ArchiveIcon, ArchiveX, ExternalLinkIcon, LoaderIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { ARCHIVED_THREAD_DELETE_BATCH_SIZE, type ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { planArchivedThreadCleanup } from "@t3tools/client-runtime/state/threads";
import * as Arr from "effect/Array";
import { useThreadActions } from "../../../hooks/useThreadActions";
import { readLocalApi } from "../../../localApi";
import { sideChatDisplayTitle } from "../../../sideChat";
import { useProjects, useServerConfigs, useThreadShells } from "../../../state/entities";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { orchestrationEnvironment } from "../../../state/orchestration";
import { useArchivedThreadSnapshots } from "../../../lib/archivedThreadsState";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import { ProjectFavicon } from "../../ProjectFavicon";
import { useAtomCommand } from "../../../state/use-atom-command";
import { threadEnvironment } from "../../../state/threads";

/** What a person reads when one part of the archive cleanup fails. */
function describeArchiveCleanupFailure(interrupted: boolean, error: unknown): string {
  if (interrupted) return "The cleanup was interrupted. Try again for the rest.";
  return error instanceof Error && error.message.trim()
    ? error.message
    : "An archived chat could not be deleted.";
}

export function ArchivedThreadsPanel() {
  const navigate = useNavigate();
  const [isDeletingArchive, setIsDeletingArchive] = useState(false);
  const deleteArchivedThread = useAtomCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const deleteArchivedThreadsInBulk = useAtomCommand(
    orchestrationEnvironment.deleteArchivedThreads,
    { reportFailure: false },
  );
  const serverConfigs = useServerConfigs();
  const projects = useProjects();
  const activeThreadShells = useThreadShells();
  const { unarchiveThread, confirmAndDeleteThread } = useThreadActions();
  const environmentIds = useMemo(
    () => [...new Set(projects.map((project) => project.environmentId))],
    [projects],
  );
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(environmentIds);

  const archivedGroups = useMemo(() => {
    const projectsByEnvironmentAndId = new Map(
      archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
        snapshot.projects.map(
          (project) =>
            [
              `${environmentId}:${project.id}`,
              {
                id: project.id,
                environmentId,
                name: project.title,
                cwd: project.workspaceRoot,
              },
            ] as const,
        ),
      ),
    );
    const threads = archivedSnapshots.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => ({
        ...thread,
        environmentId,
      })),
    );

    const archivedProjects = Array.from(projectsByEnvironmentAndId.values());
    const groups: Array<{
      readonly project: (typeof archivedProjects)[number];
      readonly threads: Array<(typeof threads)[number]>;
    }> = [];
    for (const project of archivedProjects) {
      const projectThreads: Array<(typeof threads)[number]> = [];
      for (const thread of threads) {
        if (thread.projectId === project.id && thread.environmentId === project.environmentId) {
          projectThreads.push(thread);
        }
      }
      if (projectThreads.length > 0) {
        groups.push({
          project,
          threads: projectThreads.toSorted((left, right) => {
            const leftKey = left.archivedAt ?? left.createdAt;
            const rightKey = right.archivedAt ?? right.createdAt;
            return rightKey.localeCompare(leftKey) || right.id.localeCompare(left.id);
          }),
        });
      }
    }
    return groups;
  }, [archivedSnapshots]);

  const threadTitleByScopedKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const thread of activeThreadShells) {
      map.set(`${thread.environmentId}:${thread.id}`, thread.title);
    }
    for (const { environmentId, snapshot } of archivedSnapshots) {
      for (const thread of snapshot.threads) {
        map.set(`${environmentId}:${thread.id}`, thread.title);
      }
    }
    return map;
  }, [activeThreadShells, archivedSnapshots]);

  const openArchivedThread = useCallback(
    (threadRef: ScopedThreadRef) => {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    },
    [navigate],
  );

  const handleArchivedThreadContextMenu = useCallback(
    async (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          { id: "view", label: "View history" },
          { id: "unarchive", label: "Unarchive" },
          { id: "delete", label: "Delete", destructive: true },
        ],
        position,
      );

      if (clicked === "view") {
        openArchivedThread(threadRef);
        return;
      }

      if (clicked === "unarchive") {
        const result = await unarchiveThread(threadRef);
        if (result._tag === "Success") {
          refreshArchivedThreads();
        } else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to unarchive thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      if (clicked === "delete") {
        const result = await confirmAndDeleteThread(threadRef);
        if (result._tag === "Success") {
          refreshArchivedThreads();
        } else if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to delete thread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      }
    },
    [confirmAndDeleteThread, openArchivedThread, refreshArchivedThreads, unarchiveThread],
  );

  const deleteAllArchivedThreads = async () => {
    const plan = planArchivedThreadCleanup(archivedSnapshots);
    const total = plan.reduce((sum, group) => sum + group.threads.length, 0);
    const api = readLocalApi();
    if (!api || total === 0 || isDeletingArchive) return;
    setIsDeletingArchive(true);
    const outcome = await settlePromise(async () => {
      if (
        !(await api.dialogs.confirm(
          `Permanently delete all ${total} archived chats across connected environments? This clears their conversation history and cannot be undone.`,
        ))
      )
        return null;
      let deleted = 0;
      const problems: string[] = [];
      for (const group of plan) {
        const capabilities = serverConfigs.get(group.environmentId)?.environment.capabilities;
        if (capabilities?.archivedThreadBulkDeleteSnapshot === true) {
          let skipped = 0;
          const threadIds = group.threads.map((thread) => thread.threadId);
          for (const batch of Arr.chunksOf(threadIds, ARCHIVED_THREAD_DELETE_BATCH_SIZE)) {
            const result = await deleteArchivedThreadsInBulk({
              environmentId: group.environmentId,
              input: { snapshotSequence: group.snapshotSequence, threadIds: batch },
            });
            if (result._tag === "Success") {
              deleted += result.value.deleted;
              skipped += result.value.skipped;
            } else {
              problems.push(
                describeArchiveCleanupFailure(
                  isAtomCommandInterrupted(result),
                  squashAtomCommandFailure(result),
                ),
              );
              break;
            }
          }
          if (skipped > 0) {
            problems.push(
              `${skipped} could not be deleted because they changed after the archive was loaded.`,
            );
          }
          continue;
        }
        // An older server: one chat at a time, carrying on past any refusal.
        for (const thread of group.threads) {
          const result = await deleteArchivedThread({
            environmentId: group.environmentId,
            input: { threadId: thread.threadId, archivedBefore: thread.archivedAt },
          });
          if (result._tag === "Success") {
            deleted += 1;
          } else {
            problems.push(
              describeArchiveCleanupFailure(
                isAtomCommandInterrupted(result),
                squashAtomCommandFailure(result),
              ),
            );
          }
        }
      }
      return { deleted, problems };
    });
    setIsDeletingArchive(false);
    refreshArchivedThreads();
    if (outcome._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "Could not delete archived chats",
        description: describeArchiveCleanupFailure(false, squashAtomCommandFailure(outcome)),
      });
      return;
    }
    const summary = outcome.value;
    if (summary !== null && summary.problems.length > 0) {
      toastManager.add({
        type: "error",
        title: `Deleted ${summary.deleted} of ${total} archived chats`,
        description: summary.problems[0],
      });
    }
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title="Archive cleanup">
        <SettingsRow
          title="Delete all archived chats"
          description="Permanently clear archived conversations across connected environments."
          control={
            <Button
              variant="destructive"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              disabled={
                isDeletingArchive ||
                isLoadingArchive ||
                Boolean(archiveError) ||
                archivedGroups.length === 0
              }
              onClick={() => void deleteAllArchivedThreads()}
            >
              {isDeletingArchive ? "Deleting archived chats…" : "Delete all archived chats"}
            </Button>
          }
        />
      </SettingsSection>

      {archivedGroups.length === 0 ? (
        <SettingsSection id="setting-archived-threads" title="Archived threads">
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                {isLoadingArchive ? (
                  <LoaderIcon className="size-3.5 animate-spin text-muted-foreground" />
                ) : (
                  <ArchiveIcon className="size-3.5 text-muted-foreground" />
                )}
                {isLoadingArchive
                  ? "Loading archived threads"
                  : archiveError
                    ? "Could not load archived threads"
                    : "No archived threads"}
              </span>
            }
            description={
              isLoadingArchive
                ? "Checking connected environments."
                : (archiveError ?? "Archived threads will appear here.")
            }
          />
        </SettingsSection>
      ) : (
        archivedGroups.map(({ project, threads: projectThreads }) => (
          <SettingsSection
            key={project.id}
            title={project.name}
            icon={<ProjectFavicon environmentId={project.environmentId} cwd={project.cwd} />}
          >
            {projectThreads.map((thread) => {
              const parentTitle =
                thread.isSideChat === true && thread.sideChatParentThreadId != null
                  ? (threadTitleByScopedKey.get(
                      `${thread.environmentId}:${thread.sideChatParentThreadId}`,
                    ) ?? null)
                  : null;
              const displayTitle =
                thread.isSideChat === true ? sideChatDisplayTitle(thread.title) : thread.title;
              return (
                <SettingsRow
                  key={thread.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    void (async () => {
                      const result = await settlePromise(() =>
                        handleArchivedThreadContextMenu(
                          scopeThreadRef(thread.environmentId, thread.id),
                          {
                            x: event.clientX,
                            y: event.clientY,
                          },
                        ),
                      );
                      if (result._tag === "Failure") {
                        const error = squashAtomCommandFailure(result);
                        toastManager.add(
                          stackedThreadToast({
                            type: "error",
                            title: "Archived thread action failed",
                            description:
                              error instanceof Error ? error.message : "An error occurred.",
                          }),
                        );
                      }
                    })();
                  }}
                  title={
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span className="truncate">{displayTitle}</span>
                      {thread.isSideChat === true ? (
                        <span className="shrink-0 rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                          Side chat
                        </span>
                      ) : null}
                    </span>
                  }
                  description={
                    <>
                      {parentTitle ? `From ${parentTitle} · ` : ""}
                      Archived {formatRelativeTimeLabel(thread.archivedAt ?? thread.createdAt)}
                      {" \u00b7 Created "}
                      {formatRelativeTimeLabel(thread.createdAt)}
                    </>
                  }
                  control={
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 shrink-0 cursor-pointer gap-1.5 px-2"
                        onClick={() =>
                          openArchivedThread(scopeThreadRef(thread.environmentId, thread.id))
                        }
                      >
                        <ExternalLinkIcon className="size-3.5" />
                        <span>View</span>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 shrink-0 cursor-pointer gap-1.5 px-2.5"
                        onClick={() => {
                          void (async () => {
                            const result = await unarchiveThread(
                              scopeThreadRef(thread.environmentId, thread.id),
                            );
                            if (result._tag === "Success") {
                              refreshArchivedThreads();
                              return;
                            }
                            if (!isAtomCommandInterrupted(result)) {
                              const error = squashAtomCommandFailure(result);
                              toastManager.add(
                                stackedThreadToast({
                                  type: "error",
                                  title: "Failed to unarchive thread",
                                  description:
                                    error instanceof Error ? error.message : "An error occurred.",
                                }),
                              );
                            }
                          })();
                        }}
                      >
                        <ArchiveX className="size-3.5" />
                        <span>Unarchive</span>
                      </Button>
                    </div>
                  }
                />
              );
            })}
          </SettingsSection>
        ))
      )}
    </SettingsPageContainer>
  );
}
