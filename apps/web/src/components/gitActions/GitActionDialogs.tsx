import type { VcsStatusResult } from "@t3tools/contracts";
import { CheckIcon, CopyIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Textarea } from "~/components/ui/textarea";
import {
  buildDivergedSyncGuidance,
  type DefaultBranchActionDialogCopy,
} from "../GitActionsControl.logic";

const COMMIT_DIALOG_TITLE = "Commit changes";
const COMMIT_DIALOG_DESCRIPTION =
  "Review and confirm your commit. Leave the message blank to auto-generate one.";

export interface CommitDialogSubmitInput {
  readonly commitMessage?: string;
  readonly filePaths?: string[];
  readonly featureBranch: boolean;
}

export interface CommitChangesDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly gitStatus: VcsStatusResult | null;
  readonly isDefaultRef: boolean;
  readonly onOpenFileInEditor: (filePath: string) => void;
  readonly onSubmitCommit: (input: CommitDialogSubmitInput) => void;
}

export function CommitChangesDialog({
  open,
  onOpenChange,
  gitStatus,
  isDefaultRef,
  onOpenFileInEditor,
  onSubmitCommit,
}: CommitChangesDialogProps) {
  const [dialogCommitMessage, setDialogCommitMessage] = useState("");
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set());
  const [isEditingFiles, setIsEditingFiles] = useState(false);

  const allFiles = gitStatus?.workingTree.files ?? [];
  const selectedFiles = allFiles.filter((f) => !excludedFiles.has(f.path));
  const allSelected = excludedFiles.size === 0;
  const noneSelected = selectedFiles.length === 0;

  const resetAndClose = () => {
    onOpenChange(false);
    setDialogCommitMessage("");
    setExcludedFiles(new Set());
    setIsEditingFiles(false);
  };

  const submitCommit = (featureBranch: boolean) => {
    if (!open) return;
    const commitMessage = dialogCommitMessage.trim();
    const filePaths = !allSelected ? selectedFiles.map((f) => f.path) : undefined;
    resetAndClose();
    onSubmitCommit({
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      featureBranch,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          resetAndClose();
        }
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{COMMIT_DIALOG_TITLE}</DialogTitle>
          <DialogDescription>{COMMIT_DIALOG_DESCRIPTION}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <div className="space-y-3 rounded-xl bg-zinc-25 p-3 text-sm ring-1 ring-black/5 dark:bg-white/[0.035] dark:ring-white/5">
            <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1">
              <span className="text-muted-foreground">Branch</span>
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium">{gitStatus?.refName ?? "(detached HEAD)"}</span>
                {isDefaultRef && <span className="text-right text-warning">Default branch</span>}
              </span>
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {isEditingFiles && allFiles.length > 0 && (
                    <Checkbox
                      checked={allSelected}
                      indeterminate={!allSelected && !noneSelected}
                      onCheckedChange={() => {
                        setExcludedFiles(
                          allSelected ? new Set(allFiles.map((f) => f.path)) : new Set(),
                        );
                      }}
                    />
                  )}
                  <span className="text-muted-foreground">Files</span>
                  {!allSelected && !isEditingFiles && (
                    <span className="text-muted-foreground">
                      ({selectedFiles.length} of {allFiles.length})
                    </span>
                  )}
                </div>
                {allFiles.length > 0 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setIsEditingFiles((prev) => !prev)}
                  >
                    {isEditingFiles ? "Done" : "Edit"}
                  </Button>
                )}
              </div>
              {!gitStatus || allFiles.length === 0 ? (
                <p className="font-medium">none</p>
              ) : (
                <div className="space-y-2">
                  <ScrollArea className="h-44 rounded-lg bg-card ring-1 ring-black/5 dark:bg-white/[0.025] dark:ring-white/5">
                    <div className="space-y-1 p-1">
                      {allFiles.map((file) => {
                        const isExcluded = excludedFiles.has(file.path);
                        return (
                          <div
                            key={file.path}
                            className="flex w-full items-center gap-2 rounded-md px-2 py-1 font-mono hover:bg-accent/50"
                          >
                            {isEditingFiles && (
                              <Checkbox
                                checked={!excludedFiles.has(file.path)}
                                onCheckedChange={() => {
                                  setExcludedFiles((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(file.path)) {
                                      next.delete(file.path);
                                    } else {
                                      next.add(file.path);
                                    }
                                    return next;
                                  });
                                }}
                              />
                            )}
                            <button
                              type="button"
                              className="flex flex-1 items-center justify-between gap-3 text-left truncate"
                              onClick={() => onOpenFileInEditor(file.path)}
                            >
                              <span
                                className={`truncate${isExcluded ? " text-muted-foreground" : ""}`}
                              >
                                {file.path}
                              </span>
                              <span className="shrink-0">
                                {isExcluded ? (
                                  <span className="text-muted-foreground">Excluded</span>
                                ) : (
                                  <>
                                    <span className="text-success-foreground">
                                      +{file.insertions}
                                    </span>
                                    <span className="text-muted-foreground"> / </span>
                                    <span className="text-destructive">-{file.deletions}</span>
                                  </>
                                )}
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </ScrollArea>
                  <div className="flex justify-end font-mono">
                    <span className="text-success-foreground">
                      +{selectedFiles.reduce((sum, f) => sum + f.insertions, 0)}
                    </span>
                    <span className="text-muted-foreground"> / </span>
                    <span className="text-destructive">
                      -{selectedFiles.reduce((sum, f) => sum + f.deletions, 0)}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="space-y-1">
            <p className="text-sm font-medium">Commit message (optional)</p>
            <Textarea
              value={dialogCommitMessage}
              onChange={(event) => setDialogCommitMessage(event.target.value)}
              placeholder="Leave empty to auto-generate"
              size="sm"
            />
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" size="sm" onClick={resetAndClose}>
            Cancel
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={noneSelected}
            onClick={() => submitCommit(true)}
          >
            Commit on new branch
          </Button>
          <Button size="sm" disabled={noneSelected} onClick={() => submitCommit(false)}>
            Commit
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface DefaultBranchConfirmDialogProps {
  readonly open: boolean;
  readonly copy: DefaultBranchActionDialogCopy | null;
  readonly onAbort: () => void;
  readonly onContinue: () => void;
  readonly onCheckoutFeatureBranch: () => void;
}

export function DefaultBranchConfirmDialog({
  open,
  copy,
  onAbort,
  onContinue,
  onCheckoutFeatureBranch,
}: DefaultBranchConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onAbort();
        }
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{copy?.title ?? "Run action on default branch?"}</DialogTitle>
          <DialogDescription>{copy?.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="dark:border-transparent dark:bg-transparent sm:flex-wrap sm:items-center">
          <Button
            className="w-full sm:mr-auto sm:w-auto"
            variant="outline"
            size="sm"
            onClick={onAbort}
          >
            Abort
          </Button>
          <Button
            className="min-h-8 w-full max-w-full whitespace-normal py-1.5 leading-snug sm:min-h-7 sm:w-auto"
            variant="outline"
            size="sm"
            onClick={onContinue}
          >
            {copy?.continueLabel ?? "Continue"}
          </Button>
          <Button
            className="min-h-8 w-full max-w-full whitespace-normal py-1.5 leading-snug sm:min-h-7 sm:w-auto"
            size="sm"
            onClick={onCheckoutFeatureBranch}
          >
            Check out feature branch & continue
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export interface GitDivergedSyncDialogProps {
  readonly open: boolean;
  readonly gitStatus: VcsStatusResult | null;
  readonly isDefaultRef: boolean;
  readonly isRefreshing: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onRefreshStatus: () => void;
}

export function GitDivergedSyncDialog({
  open,
  gitStatus,
  isDefaultRef,
  isRefreshing,
  onOpenChange,
  onRefreshStatus,
}: GitDivergedSyncDialogProps) {
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const guidance = gitStatus
    ? buildDivergedSyncGuidance({
        refName: gitStatus.refName,
        upstreamRef: gitStatus.upstreamRef ?? null,
        aheadCount: gitStatus.aheadCount,
        behindCount: gitStatus.behindCount,
        hasWorkingTreeChanges: gitStatus.hasWorkingTreeChanges,
        isDefaultRef,
      })
    : null;

  const handleCopyCommand = (command: string) => {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      void clipboard.writeText(command).then(
        () => {
          setCopiedCommand(command);
          window.setTimeout(() => {
            setCopiedCommand((current) => (current === command ? null : current));
          }, 1800);
        },
        () => undefined,
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="git-diverged-sync-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitBranchIcon className="size-4 text-amber-600 dark:text-amber-400" aria-hidden />
            <span>Sync ref: branch has diverged</span>
          </DialogTitle>
          <DialogDescription>
            {guidance
              ? guidance.summary
              : "Local and upstream histories have diverged. Reconcile manually, then refresh status."}
          </DialogDescription>
        </DialogHeader>
        {guidance ? (
          <DialogPanel className="space-y-3 text-xs">
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-foreground">
              <span className="font-mono font-semibold">{guidance.branchLabel}</span>
              <span className="text-muted-foreground">vs</span>
              <span className="font-mono font-semibold">{guidance.upstreamLabel}</span>
              <span className="font-mono text-emerald-700 dark:text-emerald-400">
                ↑{guidance.aheadCount}
              </span>
              <span className="font-mono text-amber-700 dark:text-amber-400">
                ↓{guidance.behindCount}
              </span>
              <span className="text-muted-foreground">
                ·{" "}
                {guidance.hasWorkingTreeChanges
                  ? "Uncommitted changes present"
                  : "Working tree clean"}
              </span>
            </div>
            <p className="leading-relaxed text-muted-foreground">{guidance.impact}</p>
            <p className="leading-relaxed text-foreground">{guidance.policyNote}</p>
            <ol className="space-y-2.5">
              {guidance.steps.map((step) => (
                <li
                  key={step.id}
                  className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2"
                >
                  <div className="font-medium text-foreground">{step.title}</div>
                  <p className="mt-0.5 leading-relaxed text-muted-foreground">{step.description}</p>
                  <div className="mt-1.5 flex flex-col gap-1">
                    {step.commands.map((command) => {
                      const copied = copiedCommand === command;
                      return (
                        <div
                          key={command}
                          className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/80 px-2 py-1"
                        >
                          <code className="min-w-0 overflow-x-auto font-mono text-caption text-foreground">
                            {command}
                          </code>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            aria-label={`Copy command: ${command}`}
                            onClick={() => handleCopyCommand(command)}
                            className="h-6 shrink-0 px-1.5 text-caption"
                          >
                            {copied ? (
                              <>
                                <CheckIcon className="size-3 text-emerald-600" aria-hidden />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <CopyIcon className="size-3" aria-hidden />
                                <span>Copy</span>
                              </>
                            )}
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                </li>
              ))}
            </ol>
          </DialogPanel>
        ) : null}
        <DialogFooter className="dark:border-transparent dark:bg-transparent sm:flex-wrap sm:items-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isRefreshing}
            onClick={onRefreshStatus}
            className="w-full sm:mr-auto sm:w-auto"
          >
            <RefreshCwIcon
              className={isRefreshing ? "size-3.5 animate-spin" : "size-3.5"}
              aria-hidden
            />
            <span>{isRefreshing ? "Refreshing status..." : "Refresh status"}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="w-full sm:w-auto"
          >
            Close
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
