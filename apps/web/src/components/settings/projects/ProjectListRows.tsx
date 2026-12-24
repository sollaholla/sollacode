import {
  agentStorageBytes,
  formatByteSize,
  formatTokenCount,
  projectStorageBytes,
  projectWindowTokens,
  totalStorageBytes,
  totalTokens,
  type AgentOverview,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import { ChevronRightIcon, EllipsisIcon } from "lucide-react";
import { cn } from "../../../lib/utils";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { ProjectFavicon } from "../../ProjectFavicon";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../ui/menu";
import { plural, RenameForm } from "./projectsSettingsShared";

/**
 * Which computer a row lives on. The row's name keeps priority (see `rowTitleClass`): the badge
 * takes what is left, down to 4rem. Computer names tend to share a prefix ("Sam's MacBook Pro",
 * "SamsComputer"), so it cuts from the start and keeps the part that tells them apart.
 */
function ComputerLabel({ label }: { label: string }) {
  return (
    <Badge
      variant="outline"
      title={label}
      className="h-5 min-w-16 max-w-40 shrink justify-start text-xs sm:h-4.5 sm:min-w-16"
    >
      <span dir="rtl" className="min-w-0 truncate">
        <bdi dir="ltr">{label}</bdi>
      </span>
    </Badge>
  );
}

/** A row name beside a computer label never shrinks below its text unless the line is full. */
function rowTitleClass(hasComputerLabel: boolean) {
  return cn(
    "truncate text-body font-medium text-foreground",
    hasComputerLabel && "max-w-[calc(100%-4.5rem)] shrink-0",
  );
}

/** One agent's chats and folder. Agents are managed from their own screens, so it only reports. */
export function AgentListRow({
  entry,
  environmentLabel,
  largestStorage,
}: {
  entry: AgentOverview;
  environmentLabel: string | null;
  largestStorage: number;
}) {
  const { statistics, folder } = entry;
  const storage = agentStorageBytes(entry);
  const chats = statistics.activeThreads + statistics.archivedThreads;
  const storageDetail = [
    folder?.bytes != null ? `${formatByteSize(folder.bytes)} folder` : null,
    `${formatByteSize(totalStorageBytes(statistics.storage))} chats`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li className="flex items-center gap-3 rounded-xl border border-[var(--line)] bg-card px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className={rowTitleClass(Boolean(environmentLabel))}>{statistics.name}</span>
          {environmentLabel ? <ComputerLabel label={environmentLabel} /> : null}
        </div>
        <div className="mt-0.5 truncate text-xs text-muted-foreground">
          {[
            plural(chats, "chat"),
            statistics.lastActivityAt
              ? `active ${formatRelativeTimeLabel(statistics.lastActivityAt)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      </div>
      <div className="flex shrink-0 gap-4 text-right">
        <div className="w-16 min-w-0 sm:w-[5.5rem]">
          <div className="text-caption text-muted-foreground">
            {folder?.measuring ? "Measuring…" : "Storage"}
          </div>
          <div className="text-sm font-medium text-foreground tabular-nums" title={storageDetail}>
            {formatByteSize(storage)}
          </div>
          <div className="mt-1 ms-auto h-1 w-full overflow-hidden rounded-full bg-[var(--line)]">
            <div
              className="ms-auto h-full rounded-full bg-gold-500"
              style={{ width: `${(storage / largestStorage) * 100}%` }}
            />
          </div>
        </div>
        <div className="hidden w-[5.5rem] min-w-0 sm:block">
          <div className="text-caption text-muted-foreground">Tokens · 30d</div>
          <div className="text-sm font-medium text-foreground tabular-nums">
            {formatTokenCount(totalTokens(statistics.tokensLast30Days))}
          </div>
        </div>
      </div>
    </li>
  );
}

export function ProjectListRow({
  entry,
  environmentLabel,
  largestStorage,
  renaming,
  onOpen,
  onStartRename,
  onRename,
  onCancelRename,
  onDelete,
}: {
  entry: ProjectOverview;
  environmentLabel: string | null;
  largestStorage: number;
  renaming: boolean;
  onOpen: () => void;
  onStartRename: () => void;
  onRename: (title: string) => Promise<void>;
  onCancelRename: () => void;
  onDelete: () => void;
}) {
  const { project, statistics, folder, builtIn } = entry;
  const storage = statistics === null && folder?.bytes == null ? null : projectStorageBytes(entry);
  const storageDetail = [
    folder?.bytes != null ? `${formatByteSize(folder.bytes)} folder` : null,
    statistics ? `${formatByteSize(totalStorageBytes(statistics.storage))} chats` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const chats = statistics ? statistics.activeThreads + statistics.archivedThreads : null;

  if (renaming) {
    return (
      <li className="flex items-center gap-3 rounded-xl border border-[var(--gold-line)] bg-card px-4 py-3">
        <ProjectFavicon environmentId={project.environmentId} cwd={project.workspaceRoot} />
        <RenameForm
          initialTitle={project.title}
          onSubmit={onRename}
          onCancel={onCancelRename}
          label={`New name for ${project.title}`}
        />
      </li>
    );
  }

  return (
    <li className="group relative flex items-center rounded-xl border border-[var(--line)] bg-card transition-colors hover:border-[var(--gold-line)]">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ProjectFavicon environmentId={project.environmentId} cwd={project.workspaceRoot} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className={rowTitleClass(Boolean(environmentLabel))}>{project.title}</span>
            {environmentLabel ? <ComputerLabel label={environmentLabel} /> : null}
          </div>
          <div className="truncate font-mono text-caption text-muted-foreground">
            {project.workspaceRoot}
          </div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {chats === null || statistics === null
              ? "—"
              : [
                  plural(chats, "chat"),
                  statistics.archivedThreads > 0
                    ? `${statistics.archivedThreads.toLocaleString()} archived`
                    : null,
                  statistics.lastActivityAt
                    ? `active ${formatRelativeTimeLabel(statistics.lastActivityAt)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </div>
        </div>
        {/* Storage shows at every width; a phone has no room for tokens beside it. */}
        <div className="flex shrink-0 gap-4 text-right">
          <div className="w-16 min-w-0 sm:w-[5.5rem]">
            <div className="text-caption text-muted-foreground">
              {folder?.measuring ? "Measuring…" : "Storage"}
            </div>
            <div
              className="text-sm font-medium text-foreground tabular-nums"
              title={storageDetail || undefined}
            >
              {storage === null ? "—" : formatByteSize(storage)}
            </div>
            <div className="mt-1 ms-auto h-1 w-full overflow-hidden rounded-full bg-[var(--line)]">
              <div
                className="ms-auto h-full rounded-full bg-gold-500"
                style={{ width: `${storage === null ? 0 : (storage / largestStorage) * 100}%` }}
              />
            </div>
          </div>
          <div className="hidden w-[5.5rem] min-w-0 sm:block">
            <div className="text-caption text-muted-foreground">Tokens · 30d</div>
            {(() => {
              const tokens = statistics ? projectWindowTokens(statistics, "last30Days") : null;
              return (
                <div
                  className="text-sm font-medium text-foreground tabular-nums"
                  title={tokens && tokens.estimated > 0 ? "Includes estimated tokens" : undefined}
                >
                  {tokens ? formatTokenCount(tokens.total) : "—"}
                </div>
              );
            })()}
          </div>
        </div>
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
      </button>
      <div className="pe-2">
        <Menu>
          <MenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="max-md:size-11 pointer-coarse:size-11"
                aria-label={`Actions for ${project.title}`}
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end" className="min-w-40">
            <MenuItem onClick={onOpen}>Open details</MenuItem>
            {builtIn ? null : (
              <>
                <MenuItem onClick={onStartRename}>Rename</MenuItem>
                <MenuSeparator />
                <MenuItem variant="destructive" onClick={onDelete}>
                  Remove project…
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
      </div>
    </li>
  );
}
