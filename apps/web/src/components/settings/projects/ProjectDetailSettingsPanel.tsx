import { ProjectStorageBrowser } from "./ProjectStorageBrowser";
import {
  formatByteSize,
  formatTokenCount,
  formatUsdAmount,
  projectStorageBytes,
  totalTokens,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import { useNavigate, useParams } from "@tanstack/react-router";
import { CopyIcon, FoldersIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useProjectOverviews } from "../../../lib/projectStatisticsState";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { ProjectFavicon } from "../../ProjectFavicon";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { SettingsPageContainer, SettingsSection } from "../settingsLayout";
import { DeleteProjectDialog } from "./DeleteProjectDialog";
import { ChatsSection, StorageSection, TokenUsageSection } from "./ProjectDetailSections";
import {
  BackLink,
  DATE_LABEL,
  plural,
  RefreshButton,
  RenameForm,
  StatTile,
  useEnvironmentLabels,
  useProjectActions,
} from "./projectsSettingsShared";

export function ProjectDetailSettingsPanel() {
  const params = useParams({ strict: false });
  const navigate = useNavigate();
  const { overviews, environments, isLoading, tokenTrackingSince, refresh } = useProjectOverviews();
  const environmentLabels = useEnvironmentLabels();
  const { rename } = useProjectActions();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState<ProjectOverview | null>(null);
  const { copyToClipboard } = useCopyToClipboard<{ path: string }>({
    onCopy: ({ path }) =>
      toastManager.add({ type: "success", title: "Path copied", description: path }),
  });

  const entry =
    overviews.find(
      (candidate) =>
        candidate.project.environmentId === params.environmentId &&
        candidate.project.id === params.projectId,
    ) ?? null;
  const generatedAt =
    environments.find((environment) => environment.environmentId === params.environmentId)?.result
      ?.generatedAt ?? null;
  const backToList = () => void navigate({ to: "/settings/projects" });

  if (entry === null) {
    return (
      <SettingsPageContainer>
        <BackLink onClick={backToList} />
        <div className="rounded-2xl border border-dashed border-border px-6 py-10 text-center">
          <FoldersIcon className="mx-auto size-6 text-muted-foreground" />
          <p className="mt-3 text-sm font-medium">This project isn't here anymore</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
            It was removed, or its environment isn't connected right now.
          </p>
        </div>
      </SettingsPageContainer>
    );
  }

  const { project, statistics, builtIn } = entry;
  const environmentLabel = environmentLabels.multiple
    ? (environmentLabels.labels.get(project.environmentId) ?? null)
    : null;
  const providers = environmentLabels.providers.get(project.environmentId) ?? [];

  return (
    <SettingsPageContainer className="gap-10">
      <div className="space-y-5">
        <BackLink onClick={backToList} />
        <header className="flex items-start gap-4 px-3 sm:px-4">
          <ProjectFavicon
            environmentId={project.environmentId}
            cwd={project.workspaceRoot}
            className="mt-1 size-6"
          />
          <div className="min-w-0 flex-1 space-y-1">
            {renaming ? (
              <RenameForm
                initialTitle={project.title}
                label="Project name"
                onSubmit={async (title) => {
                  if (await rename(project, title)) setRenaming(false);
                }}
                onCancel={() => setRenaming(false)}
              />
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-2xl font-semibold tracking-[-0.03em] text-foreground">
                  {project.title}
                </h1>
                {builtIn ? <Badge variant="secondary">Built-in</Badge> : null}
                {builtIn ? null : (
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="max-md:size-11 pointer-coarse:size-11"
                    aria-label="Rename project"
                    title="Rename"
                    onClick={() => setRenaming(true)}
                  >
                    <PencilIcon />
                  </Button>
                )}
              </div>
            )}
            <div className="flex min-w-0 items-center gap-1 text-muted-foreground">
              <span className="truncate font-mono text-xs">{project.workspaceRoot}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                className="size-6 max-md:size-11 pointer-coarse:size-11 shrink-0"
                aria-label="Copy project path"
                title="Copy path"
                onClick={() =>
                  copyToClipboard(project.workspaceRoot, { path: project.workspaceRoot })
                }
              >
                <CopyIcon className="size-3" aria-hidden />
              </Button>
            </div>
            <div className="text-xs text-muted-foreground">
              {[
                environmentLabel,
                `Added ${DATE_LABEL.format(new Date(project.createdAt))}`,
                statistics?.lastActivityAt
                  ? `last active ${formatRelativeTimeLabel(statistics.lastActivityAt)}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
          <RefreshButton isLoading={isLoading} onRefresh={() => refresh([project.id])} />
        </header>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatTile
            label="Chats"
            value={statistics ? statistics.activeThreads.toLocaleString() : "—"}
            detail={
              statistics === null
                ? undefined
                : statistics.archivedThreads > 0
                  ? `+ ${statistics.archivedThreads.toLocaleString()} archived`
                  : "None archived"
            }
          />
          <StatTile
            label="Turns"
            value={statistics ? statistics.turns.toLocaleString() : "—"}
            detail={statistics ? plural(statistics.messages, "message") : undefined}
          />
          <StatTile
            label="Storage"
            value={
              statistics === null && entry.folder?.bytes == null
                ? "—"
                : formatByteSize(projectStorageBytes(entry))
            }
            detail={entry.folder?.measuring ? "Measuring the folder…" : "folder and chats"}
          />
          <StatTile
            label="Tokens · 30 days"
            value={statistics ? formatTokenCount(totalTokens(statistics.tokens.last30Days)) : "—"}
            detail={
              statistics && statistics.tokens.last30Days.costUsd > 0
                ? `${formatUsdAmount(statistics.tokens.last30Days.costUsd)} at API rates`
                : undefined
            }
          />
        </div>
      </div>

      {!builtIn && (
        <ProjectStorageBrowser
          key={JSON.stringify([project.environmentId, project.id])}
          project={project}
        />
      )}
      {statistics ? (
        <>
          <TokenUsageSection
            statistics={statistics}
            generatedAt={generatedAt}
            providers={providers}
            trackingSince={tokenTrackingSince}
          />
          <StorageSection statistics={statistics} folder={entry.folder} />
          <ChatsSection
            statistics={statistics}
            onOpenThread={(threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId: project.environmentId, threadId },
              })
            }
          />
        </>
      ) : (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          {isLoading ? "Loading this project's numbers…" : "No numbers for this project yet."}
        </p>
      )}

      <SettingsSection title={builtIn ? "Built-in project" : "Remove project"}>
        <div className="flex flex-col gap-3 rounded-xl border border-[var(--line)] bg-card px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="max-w-xl text-[13px] leading-[1.45] text-muted-foreground">
            {builtIn
              ? "Solla Code keeps the orchestrator's and agents' chats here, so this project can't be renamed or removed. Delete or archive its chats instead."
              : "Removes the project from Solla Code and deletes all of its chats, with their history, attachments, and artifacts. Nothing in its folder is deleted."}
          </p>
          {builtIn ? null : (
            <Button
              variant="destructive-outline"
              className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={() => setDeleting(entry)}
            >
              <Trash2Icon />
              Remove project…
            </Button>
          )}
        </div>
      </SettingsSection>

      <DeleteProjectDialog
        target={deleting}
        onClose={() => setDeleting(null)}
        onDeleted={backToList}
      />
    </SettingsPageContainer>
  );
}
