import {
  formatByteSize,
  totalStorageBytes,
  type ProjectOverview,
} from "@t3tools/client-runtime/state/project-statistics";
import type { ProjectFolderRemovalCheck } from "@t3tools/contracts";
import { FolderCheckIcon, Trash2Icon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../../lib/utils";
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
  const [alsoFolder, setAlsoFolder] = useState(false);
  // Stays null on a computer too old to answer: no box, nothing offered.
  const [folderCheck, setFolderCheck] = useState<ProjectFolderRemovalCheck | null>(null);
  const project = target?.project ?? null;
  const environmentId = project?.environmentId ?? null;
  const projectId = project?.id ?? null;
  useEffect(() => {
    setAlsoFolder(false);
    setFolderCheck(null);
    if (environmentId === null || projectId === null) return;
    let cancelled = false;
    void checkFolderRemoval({ environmentId, input: { projectId } }).then((result) => {
      if (!cancelled && result._tag === "Success") setFolderCheck(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, [checkFolderRemoval, environmentId, projectId]);
  const movingFolder = alsoFolder && folderCheck?.removable === true;
  const folderSize =
    target?.folder?.bytes != null ? ` (${formatByteSize(target.folder.bytes)} on disk)` : "";
  const statistics = target?.statistics ?? null;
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
          <DialogDescription>This can't be undone.</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-3 text-sm">
          {/* First, because the path above a destructive button reads like
              the thing being destroyed. */}
          {movingFolder ? (
            <p className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-foreground">
              <Trash2Icon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
              <span>
                <span className="font-mono text-xs break-all">{project?.workspaceRoot}</span>
                {folderSize} and everything in it moves to the {folderCheck?.trashName}. You can put
                it back from there until it's emptied.
              </span>
            </p>
          ) : (
            <p className="flex items-start gap-2 rounded-lg border border-[var(--line)] bg-surface-tile px-3 py-2.5 text-foreground">
              <FolderCheckIcon
                className="mt-0.5 size-4 shrink-0 text-success-foreground"
                aria-hidden
              />
              <span>
                Nothing in{" "}
                <span className="font-mono text-xs break-all">{project?.workspaceRoot}</span>
                {folderSize} is deleted. The folder and your files stay where they are.
              </span>
            </p>
          )}
          {folderCheck ? (
            <label
              className={cn(
                "flex items-start gap-2.5 rounded-lg px-1 py-0.5",
                folderCheck.removable ? "cursor-pointer" : "cursor-not-allowed",
              )}
            >
              <Checkbox
                className="mt-0.5"
                checked={movingFolder}
                disabled={!folderCheck.removable || deleting}
                onCheckedChange={(checked) => setAlsoFolder(checked === true)}
              />
              <span className="min-w-0">
                <span
                  className={folderCheck.removable ? "text-foreground" : "text-muted-foreground"}
                >
                  Also move the folder to the {folderCheck.trashName}
                </span>
                {folderCheck.reason ? (
                  <span className="block text-xs text-muted-foreground">{folderCheck.reason}</span>
                ) : null}
              </span>
            </label>
          ) : null}
          <ul className="space-y-2 text-muted-foreground">
            <li>
              {chats > 0 ? (
                <>
                  Its <span className="font-medium text-foreground">{plural(chats, "chat")}</span>
                  {statistics && statistics.archivedThreads > 0
                    ? `, ${statistics.archivedThreads.toLocaleString()} of them archived,`
                    : ""}{" "}
                  will be deleted with their history, attachments, and artifacts
                  {statistics ? ` (${formatByteSize(totalStorageBytes(statistics.storage))})` : ""}.
                </>
              ) : (
                "It has no chats, so only the project entry goes."
              )}
            </li>
            {working > 0 ? (
              <li className="text-warning-foreground">
                {plural(working, "chat")} {working === 1 ? "is" : "are"} working right now and will
                be stopped.
              </li>
            ) : null}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={deleting} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
            <Trash2Icon />
            {deleting ? "Removing…" : movingFolder ? "Remove project and folder" : "Remove project"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
