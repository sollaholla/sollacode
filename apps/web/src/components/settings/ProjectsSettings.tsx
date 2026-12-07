import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  agentStorageBytes,
  filterAgentOverviews,
  filterProjectOverviews,
  formatByteSize,
  formatTokenCount,
  formatUsdAmount,
  PROJECT_SORT_OPTIONS,
  projectStorageBytes,
  sollaOwnStorageBytes,
  sortProjectOverviews,
  summarizeProjectOverviews,
  type ProjectOverview,
  type ProjectSortKey,
} from "@t3tools/client-runtime/state/project-statistics";
import { useNavigate } from "@tanstack/react-router";
import { FoldersIcon, SearchIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { useProjectOverviews } from "../../lib/projectStatisticsState";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { UsageAnalyticsSection } from "./UsageAnalyticsSection";
import { DeleteProjectDialog } from "./projects/DeleteProjectDialog";
import { ProjectDetailSettingsPanel } from "./projects/ProjectDetailSettingsPanel";
import { AgentListRow, ProjectListRow } from "./projects/ProjectListRows";
import {
  RefreshButton,
  StatTile,
  TrackingNote,
  useEnvironmentLabels,
  useProjectActions,
} from "./projects/projectsSettingsShared";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

export { ProjectDetailSettingsPanel };

export function ProjectsSettingsPanel() {
  const navigate = useNavigate();
  const {
    overviews,
    agents,
    environments: statisticsEnvironments,
    isLoading,
    error,
    tokenTrackingSince,
    refresh,
  } = useProjectOverviews();
  const environments = useEnvironmentLabels();
  const { rename } = useProjectActions();
  const [query, setQuery] = useState("");
  const [sortKey, setSortKey] = useState<ProjectSortKey>("recent");
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProjectOverview | null>(null);

  const listed = useMemo(() => overviews.filter((entry) => !entry.builtIn), [overviews]);
  const visible = useMemo(
    () => sortProjectOverviews(filterProjectOverviews(listed, query), sortKey),
    [listed, query, sortKey],
  );
  const visibleAgents = useMemo(() => filterAgentOverviews(agents, query), [agents, query]);
  const summary = useMemo(() => summarizeProjectOverviews(overviews), [overviews]);
  const hasStatistics = overviews.some((entry) => entry.statistics !== null);
  const largestStorage = useMemo(
    () =>
      Math.max(
        1,
        ...listed.map((entry) => projectStorageBytes(entry)),
        ...agents.map((entry) => agentStorageBytes(entry)),
      ),
    [agents, listed],
  );
  const ownStorage = useMemo(() => sollaOwnStorageBytes(overviews), [overviews]);

  const openProject = (project: EnvironmentProject) =>
    void navigate({
      to: "/settings/projects/$environmentId/$projectId",
      params: { environmentId: project.environmentId, projectId: project.id },
    });

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="setting-projects"
        title="Projects"
        icon={<FoldersIcon className="size-5" />}
        headerAction={<RefreshButton isLoading={isLoading} onRefresh={() => refresh()} />}
      >
        <p className="mb-3 max-w-2xl px-1 text-[13px] leading-relaxed text-muted-foreground">
          Rename or remove projects, and see what each one keeps on disk and how many tokens its
          chats have used. Removing a project deletes its chats; its folder stays unless you choose
          to move it to the Trash.
        </p>

        <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatTile label="Projects" value={summary.projects.toLocaleString()} />
          <StatTile
            id="setting-project-storage"
            label="Storage"
            value={hasStatistics ? formatByteSize(summary.storageBytes) : "—"}
            detail="Folders and chats"
          />
          <StatTile
            id="setting-project-tokens"
            label="Tokens · 30 days"
            value={hasStatistics ? formatTokenCount(summary.tokensLast30Days) : "—"}
            detail={
              hasStatistics && summary.tokensLast30DaysIncludesEstimate
                ? "Incl. estimated"
                : undefined
            }
          />
          <StatTile
            label="Cost · 30 days"
            value={hasStatistics ? formatUsdAmount(summary.costLast30DaysUsd) : "—"}
            detail="At API rates"
          />
        </div>

        {hasStatistics ? (
          <UsageAnalyticsSection
            environments={statisticsEnvironments}
            overviews={overviews}
            onOpenProject={({ environmentId, projectId }) =>
              void navigate({
                to: "/settings/projects/$environmentId/$projectId",
                params: { environmentId, projectId },
              })
            }
          />
        ) : null}

        {error && !hasStatistics ? (
          <div className="mb-3 rounded-xl border border-[var(--line)] bg-card px-4 py-3 text-sm text-muted-foreground">
            {error} The projects are listed below without their numbers.{" "}
            <Button
              type="button"
              size="sm"
              variant="link"
              className="h-auto px-0 max-md:min-h-11 max-md:px-2 pointer-coarse:min-h-11 pointer-coarse:px-2 font-medium text-foreground underline"
              onClick={() => refresh()}
            >
              Try again
            </Button>
          </div>
        ) : null}

        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
          <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--line)] bg-surface-row px-2.5 text-base text-foreground focus-within:border-[var(--gold-line)] sm:min-h-0 sm:h-8 sm:px-2 sm:text-[13px] pointer-coarse:min-h-11 pointer-coarse:text-base">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query.length > 0) {
                  // Clear the filter instead of leaving settings.
                  event.preventDefault();
                  setQuery("");
                }
              }}
              placeholder="Filter by name or folder"
              aria-label="Filter projects"
              className="min-h-11 min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground sm:min-h-0 pointer-coarse:min-h-11 [&::-webkit-search-cancel-button]:hidden"
            />
            {query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setQuery("")}
                className="relative flex size-6 max-md:size-11 pointer-coarse:size-11 items-center justify-center rounded-md text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-3" aria-hidden />
              </button>
            ) : null}
          </label>
          <Select
            value={sortKey}
            onValueChange={(value) => {
              const option = PROJECT_SORT_OPTIONS.find((candidate) => candidate.key === value);
              if (option) setSortKey(option.key);
            }}
          >
            <SelectTrigger className="w-full sm:w-48" aria-label="Sort projects">
              <SelectValue>
                {`Sort: ${PROJECT_SORT_OPTIONS.find((option) => option.key === sortKey)?.label ?? ""}`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {PROJECT_SORT_OPTIONS.map((option) => (
                <SelectItem key={option.key} hideIndicator value={option.key}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>

        {listed.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border px-6 py-10 text-center">
            <FoldersIcon className="mx-auto size-6 text-muted-foreground" />
            <p className="mt-3 text-sm font-medium">No projects yet</p>
            <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
              Add a project from the sidebar and it will show up here with its storage and token
              usage.
            </p>
          </div>
        ) : visible.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground sm:px-4">
            No projects match “{query.trim()}”.
          </p>
        ) : (
          <ul id="setting-project-list" className="space-y-2" aria-label="Projects">
            {visible.map((entry) => {
              const key = `${entry.project.environmentId}:${entry.project.id}`;
              return (
                <ProjectListRow
                  key={key}
                  entry={entry}
                  environmentLabel={
                    environments.multiple
                      ? (environments.labels.get(entry.project.environmentId) ?? null)
                      : null
                  }
                  largestStorage={largestStorage}
                  renaming={renamingKey === key}
                  onOpen={() => openProject(entry.project)}
                  onStartRename={() => setRenamingKey(key)}
                  onRename={async (title) => {
                    if (await rename(entry.project, title)) setRenamingKey(null);
                  }}
                  onCancelRename={() => setRenamingKey(null)}
                  onDelete={() => setDeleting(entry)}
                />
              );
            })}
          </ul>
        )}
        {visibleAgents.length > 0 ? (
          <div className="pt-4">
            <h3 className="mb-2 px-1 text-xs font-medium text-muted-foreground">Agents</h3>
            <ul className="space-y-2" aria-label="Agents">
              {visibleAgents.map((entry) => (
                <AgentListRow
                  key={`${entry.environmentId}:${entry.statistics.threadId}`}
                  entry={entry}
                  environmentLabel={
                    environments.multiple
                      ? (environments.labels.get(entry.environmentId) ?? null)
                      : null
                  }
                  largestStorage={largestStorage}
                />
              ))}
            </ul>
          </div>
        ) : null}
        <div className="space-y-1 pt-2">
          {ownStorage > 0 ? (
            <p className="text-xs text-muted-foreground">
              Total storage includes {formatByteSize(ownStorage)} for the Orchestrator and Storage
              cleanup.
            </p>
          ) : null}
          <TrackingNote since={tokenTrackingSince} />
        </div>
      </SettingsSection>
      <DeleteProjectDialog target={deleting} onClose={() => setDeleting(null)} />
    </SettingsPageContainer>
  );
}
