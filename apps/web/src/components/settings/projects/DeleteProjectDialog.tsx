import {
  formatByteSize,
  totalStorageBytes,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import type { ProjectFolderRemovalCheck } from "@t3tools/contracts";
import { AlertTriangleIcon, FolderCheckIcon, HardDriveIcon, Trash2Icon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../../lib/typeScale";
import { useThreadShells } from "../../../state/entities";
import { projectEnvironment } from "../../../state/projects";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { plural, useProjectActions } from "./projectsSettingsShared";

export function DeleteProjectDialog({
  target,
  onClose,
  onDeleted,
}: {
  target: ProjectOverview | null;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const { remove } = useProjectActions();
  const threadShells = useThreadShells();
  const checkFolderRemoval = useAtomCommand(projectEnvironment.checkFolderRemoval, {
    reportFailure: false,
  });
  const [deleting, setDeleting] = useState(false);
  const [checkingFolder, setCheckingFolder] = useState(false);
  const [alsoFolder, setAlsoFolder] = useState(false);
  // Stays null on a computer too old to answer: no box, nothing offered.
  const [folderCheck, setFolderCheck] = useState<ProjectFolderRemovalCheck | null>(null);
  const project = target?.project ?? null;
  const environmentId = project?.environmentId ?? null;
  const projectId = project?.id ?? null;
  useEffect(() => {
    setAlsoFolder(false);
    setFolderCheck(null);
    if (environmentId === null || projectId === null) {
      setCheckingFolder(false);
      return;
    }
    let cancelled = false;
    setCheckingFolder(true);
    void checkFolderRemoval({ environmentId, input: { projectId } }).then((result) => {
      if (cancelled) return;
      setCheckingFolder(false);
      if (result._tag === "Success") setFolderCheck(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, [checkFolderRemoval, environmentId, projectId]);
  const movingFolder = alsoFolder && folderCheck?.removable === true;
  const resolvedFolderBytes = target?.folder?.bytes ?? folderCheck?.folderBytes ?? null;
  const folderSizeLabel =
    resolvedFolderBytes != null
      ? formatByteSize(resolvedFolderBytes)
      : checkingFolder
        ? "Measuring…"
        : null;
  const statistics = target?.statistics ?? null;
  const chatStorageBytes = statistics ? totalStorageBytes(statistics.storage) : null;
  const totalRemovalBytes =
    (chatStorageBytes ?? 0) +
    (movingFolder && resolvedFolderBytes != null ? resolvedFolderBytes : 0);
  const hasKnownRemovalSize =
    chatStorageBytes != null || (movingFolder && resolvedFolderBytes != null);
  const liveThreads = useMemo(
    () =>
      project === null
        ? []
        : threadShells.filter(
            (thread) =>
              thread.environmentId === project.environmentId && thread.projectId === project.id,
          ),
    [project, threadShells],
  );
  const working = liveThreads.filter((thread) => thread.session?.status === "running").length;
  const chats = statistics
    ? statistics.activeThreads + statistics.archivedThreads
    : liveThreads.length;

  const confirm = async () => {
    if (project === null || deleting) return;
    setDeleting(true);
    const deleted = await remove(project, movingFolder);
    setDeleting(false);
    if (deleted) {
      onClose();
      onDeleted?.();
    }
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !deleting) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-balance">Remove “{project?.title}”?</DialogTitle>
          <DialogDescription>Choose what to remove. This cannot be undone.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3 text-sm">
          {/* First, because the path above a destructive button reads like
              the thing being destroyed. */}
          {movingFolder ? (
            <div className="flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/8 px-3.5 py-3 text-foreground">
              <Trash2Icon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
              <div className="min-w-0 space-y-1">
                <p className="font-mono text-xs break-all text-foreground">
                  {project?.workspaceRoot}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {folderSizeLabel ? `${folderSizeLabel} on disk ` : "This folder "}and everything
                  inside it moves to the {folderCheck?.trashName}. You can restore it from there
                  until emptied.
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--line)] bg-surface-tile px-3.5 py-3 text-foreground">
              <FolderCheckIcon
                className="mt-0.5 size-4 shrink-0 text-success-foreground"
                aria-hidden
              />
              <div className="min-w-0 space-y-1">
                <p className="font-mono text-xs break-all text-foreground">
                  {project?.workspaceRoot}
                </p>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Nothing on disk{folderSizeLabel ? ` (${folderSizeLabel})` : ""} is deleted. The
                  folder and your files stay where they are.
                </p>
              </div>
            </div>
          )}

          {folderCheck ? (
            <label
              className={cn(
                "flex min-h-11 items-start gap-3 rounded-xl border px-3.5 py-3 transition-colors",
                movingFolder
                  ? "border-destructive/40 bg-destructive/5"
                  : "border-[var(--line)] bg-card",
                folderCheck.removable
                  ? "cursor-pointer hover:border-foreground/20"
                  : "cursor-not-allowed opacity-75",
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={movingFolder}
                disabled={!folderCheck.removable || deleting}
                onCheckedChange={(checked) => setAlsoFolder(checked === true)}
              />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <span
                    className={cn(
                      "font-medium",
                      folderCheck.removable ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    Also move files on disk to {folderCheck.trashName}
                  </span>
                  {folderCheck.removable && folderSizeLabel ? (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 text-caption font-medium text-muted-foreground tabular-nums">
                      {folderSizeLabel}
                    </span>
                  ) : null}
                </span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  {folderCheck.reason ??
                    `Moves the project folder and its files to ${folderCheck.trashName} instead of keeping them on disk.`}
                </span>
              </span>
            </label>
          ) : checkingFolder ? (
            <div className="flex items-center gap-2 rounded-xl border border-[var(--line)] bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
              <HardDriveIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
              <span>Checking folder size and disk removal eligibility…</span>
            </div>
          ) : null}

          <div className="rounded-xl border border-[var(--line)] bg-muted/25 px-3.5 py-3">
            <div className={cn(SECTION_LABEL_CLASS, "mb-2 text-muted-foreground")}>
              Removal summary
            </div>
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">
                  Solla chats &amp; temp data ({plural(chats, "chat")}
                  {statistics && statistics.archivedThreads > 0
                    ? `, ${statistics.archivedThreads.toLocaleString()} archived`
                    : ""}
                  )
                </dt>
                <dd className="shrink-0 font-medium text-foreground tabular-nums">
                  {chatStorageBytes != null ? formatByteSize(chatStorageBytes) : "Entry only"}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">Project folder on disk</dt>
                <dd
                  className={cn(
                    "shrink-0 font-medium tabular-nums",
                    movingFolder ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {movingFolder
                    ? `${folderSizeLabel ?? "Unknown size"} → ${folderCheck?.trashName}`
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

          {working > 0 ? (
            <div className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2.5 text-xs text-warning-foreground">
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                {plural(working, "chat")} {working === 1 ? "is" : "are"} working right now and will
                be stopped.
              </span>
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            className="max-sm:min-h-11 max-sm:w-full"
            disabled={deleting}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            className="max-sm:min-h-11 max-sm:w-full"
            disabled={deleting}
            onClick={() => void confirm()}
          >
            <Trash2Icon />
            {deleting ? "Removing…" : movingFolder ? "Remove project & files" : "Remove project"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
