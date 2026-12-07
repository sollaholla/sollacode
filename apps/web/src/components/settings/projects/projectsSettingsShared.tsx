import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  tokenTrackingNote,
  type StorageSegmentKey,
  type TokenSegmentKey,
} from "@t3tools/client-runtime/state/project-statistics";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ArrowLeftIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useComposerDraftStore } from "../../../composerDraftStore";
import { cn } from "../../../lib/utils";
import { useEnvironments } from "../../../state/environments";
import { projectEnvironment } from "../../../state/projects";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { useSettingsMobileTabs } from "../SettingsMobileTabs";

export const STORAGE_SEGMENT_CLASS: Record<StorageSegmentKey, string> = {
  folder: "bg-gold-700",
  history: "bg-gold-500",
  attachments: "bg-gold-300",
  artifacts: "bg-[var(--text-3)]",
};

export const TOKEN_SEGMENT_CLASS: Record<TokenSegmentKey, string> = {
  input: "bg-gold-500",
  cached: "bg-gold-300",
  cacheWrite: "bg-gold-700",
  output: "bg-[var(--text-2)]",
};

export const DAY_LABEL = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

export const DATE_LABEL = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`;
}

function errorDescription(cause: unknown): string {
  return cause instanceof Error && cause.message.trim().length > 0
    ? cause.message
    : "An error occurred.";
}

/** Rename and remove, shared by the list and a project's own page. */
export function useProjectActions() {
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const removeWithFolder = useAtomCommand(projectEnvironment.removeWithFolder, {
    reportFailure: false,
  });

  const rename = useCallback(
    async (project: EnvironmentProject, nextTitle: string): Promise<boolean> => {
      const title = nextTitle.trim();
      if (title.length === 0) {
        toastManager.add({ type: "warning", title: "A project needs a name" });
        return false;
      }
      if (title === project.title) return true;
      const result = await updateProject({
        environmentId: project.environmentId,
        input: { projectId: project.id, title },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Couldn't rename the project",
              description: errorDescription(squashAtomCommandFailure(result)),
            }),
          );
        }
        return false;
      }
      return true;
    },
    [updateProject],
  );

  const remove = useCallback(
    async (project: EnvironmentProject, withFolder = false): Promise<boolean> => {
      const draftStore = useComposerDraftStore.getState();
      const projectRef = scopeProjectRef(project.environmentId, project.id);
      const draftThread = draftStore.getDraftThreadByProjectRef(projectRef);
      const result = withFolder
        ? await removeWithFolder({
            environmentId: project.environmentId,
            input: { projectId: project.id },
          })
        : await deleteProject({
            environmentId: project.environmentId,
            // Forced so chats created or unarchived since this page loaded go too;
            // the confirmation already said every chat would.
            input: { projectId: project.id, force: true },
          });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Couldn't remove “${project.title}”`,
              description: errorDescription(squashAtomCommandFailure(result)),
            }),
          );
        }
        return false;
      }
      if (draftThread) draftStore.clearDraftThread(draftThread.draftId);
      draftStore.clearProjectDraftThreadId(projectRef);
      const folder =
        withFolder && typeof result.value === "object" && "folder" in result.value
          ? result.value
          : null;
      if (folder?.folder === "kept") {
        toastManager.add({
          type: "warning",
          title: `Removed “${project.title}”, but its folder stayed`,
          description: folder.detail ?? undefined,
        });
      } else {
        toastManager.add({
          type: "success",
          title: folder
            ? `Removed “${project.title}” and moved its folder to the ${folder.trashName}`
            : `Removed “${project.title}”`,
        });
      }
      return true;
    },
    [deleteProject, removeWithFolder],
  );

  return { rename, remove };
}

export function useEnvironmentLabels() {
  const { environments } = useEnvironments();
  return useMemo(() => {
    const labels = new Map(
      environments.map((environment) => [environment.environmentId, environment.label]),
    );
    const providers = new Map(
      environments.map((environment) => [
        environment.environmentId,
        environment.serverConfig?.providers ?? [],
      ]),
    );
    return { labels, providers, multiple: environments.length > 1 };
  }, [environments]);
}

export function RefreshButton({
  isLoading,
  onRefresh,
}: {
  isLoading: boolean;
  onRefresh: () => void;
}) {
  // Only disables and spins: the numbers stay put until the new ones land.
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      className="max-md:size-11 pointer-coarse:size-11"
      aria-label="Refresh project statistics"
      title="Refresh"
      disabled={isLoading}
      onClick={onRefresh}
    >
      <RefreshCwIcon className={cn(isLoading && "animate-spin")} />
    </Button>
  );
}

export function StatTile({
  id,
  label,
  value,
  detail,
}: {
  id?: string;
  label: string;
  value: string;
  detail?: ReactNode;
}) {
  return (
    <div id={id} className="min-w-0 rounded-xl border border-[var(--line)] bg-card px-4 py-3">
      <div className="truncate text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1 truncate text-xl font-semibold tracking-[-0.02em] text-foreground tabular-nums">
        {value}
      </div>
      {detail ? (
        <div className="mt-0.5 text-xs leading-snug text-muted-foreground">{detail}</div>
      ) : null}
    </div>
  );
}

export function TrackingNote({ since }: { since: string | null }) {
  return (
    <p className="px-3 text-xs leading-relaxed text-muted-foreground sm:px-4">
      {tokenTrackingNote(since)}
    </p>
  );
}

export function RenameForm({
  initialTitle,
  label,
  onSubmit,
  onCancel,
  className,
}: {
  initialTitle: string;
  label: string;
  onSubmit: (title: string) => Promise<void>;
  onCancel: () => void;
  className?: string;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (saving) return;
    setSaving(true);
    await onSubmit(title);
    setSaving(false);
  };
  return (
    <form
      className={cn("flex min-w-0 flex-1 items-center gap-2", className)}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        autoFocus
        aria-label={label}
        value={title}
        disabled={saving}
        onChange={(event) => setTitle(event.target.value)}
        onFocus={(event) => event.currentTarget.select()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Cancel the rename; without this Escape would leave settings.
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        className="min-w-0 flex-1"
      />
      <Button
        type="submit"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        disabled={saving || title.trim().length === 0}
      >
        Save
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        disabled={saving}
        onClick={onCancel}
      >
        Cancel
      </Button>
    </form>
  );
}

export function BackLink({ onClick }: { onClick: () => void }) {
  const usesMobileSettingsHeader = useSettingsMobileTabs();
  // Portrait mobile already renders `< Projects` in MobileTopBar.
  if (usesMobileSettingsHeader) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex min-h-7 py-1 max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-md px-3 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background sm:px-4"
    >
      <ArrowLeftIcon className="size-3.5" />
      All projects
    </button>
  );
}

export function ShareBar({
  segments,
}: {
  segments: ReadonlyArray<{ key: string; fraction: number; className: string }>;
}) {
  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--line)]">
      {segments
        .filter((segment) => segment.fraction > 0)
        .map((segment) => (
          <div
            key={segment.key}
            className={cn("h-full", segment.className)}
            style={{ width: `${segment.fraction * 100}%` }}
          />
        ))}
    </div>
  );
}

export function Legend({
  items,
}: {
  items: ReadonlyArray<{ key: string; label: string; value: string; className: string }>;
}) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
      {items.map((item) => (
        <div key={item.key} className="min-w-0">
          <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className={cn("size-2 shrink-0 rounded-full", item.className)} />
            <span className="truncate">{item.label}</span>
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-foreground tabular-nums">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "space-y-5 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5",
        className,
      )}
    >
      {children}
    </div>
  );
}
