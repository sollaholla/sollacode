import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH,
  type EnvironmentId,
  type VibeReleaseHistoryEntry,
} from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import { isVibeReleaseContentCompacted } from "@t3tools/shared/vibe";
import { useId, useState } from "react";

import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import {
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_TEXTAREA_CLASS,
} from "./vibeFieldStyles";

const COMMITS_SHOWN = 6;

/** The commit a deploy was pinned to, or what is known about it when it was not. */
function DeployedCommitDetails({ entry }: { readonly entry: VibeReleaseHistoryEntry }) {
  if (entry.deployedCommit) {
    return (
      <div>
        <dt className="text-xs font-medium text-foreground">Commit</dt>
        <dd className="mt-0.5 font-mono text-xs text-muted-foreground wrap-anywhere">
          {entry.deployedCommit}
        </dd>
      </div>
    );
  }
  const shown = entry.landedCommits.slice(0, COMMITS_SHOWN);
  const hidden = entry.landedCommits.length - shown.length;
  return (
    <div>
      <dt className="text-xs font-medium text-foreground">
        {shown.length > 0 ? "Landed commits" : "Commit"}
      </dt>
      {shown.length > 0 ? (
        <dd className="mt-1 flex flex-wrap gap-1.5 font-mono text-micro text-muted-foreground">
          {shown.map((commit) => (
            <span key={commit} className="rounded bg-muted/70 px-1.5 py-0.5">
              {commit.slice(0, 8)}
            </span>
          ))}
          {hidden > 0 ? (
            <span className="rounded bg-muted/50 px-1.5 py-0.5">+{hidden} more</span>
          ) : null}
        </dd>
      ) : null}
      <dd className={cn(VIBE_FIELD_HELPER_CLASS, "mt-1")}>
        The exact commit this deploy built from wasn't recorded.
        {isVibeReleaseContentCompacted(entry) && entry.itemIds.length > 0
          ? " Merge History lists the commits that landed."
          : null}
      </dd>
    </div>
  );
}

/**
 * Confirms recording a failed deploy as deployed, for the owner who checked that its release is
 * live. `entry` is the failed attempt as it was when this opened: the server refuses the change
 * if a newer attempt replaced it, and the reason shows here.
 */
export function VibeMarkDeployedDialog({
  environmentId,
  entry,
  finalFocus,
  onClose,
  onSettled,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: VibeReleaseHistoryEntry;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
  /** Runs after the server answered, whether it recorded the deploy or refused. */
  readonly onSettled?: (() => void) | undefined;
}) {
  const markReleaseDeployed = useAtomCommand(vibeEnvironment.markReleaseDeployed, {
    reportFailure: false,
  });
  const guard = usePendingActionGuard();
  const noteId = useId();
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pending = guard.hasAnyPending;
  const label = entry.releaseVersion ?? `merge ${entry.releaseId.slice(0, 8)}`;

  const confirm = () =>
    guard.run("mark-deployed", async () => {
      setError(null);
      const trimmedNote = note.trim();
      const result = await markReleaseDeployed({
        environmentId,
        input: {
          projectId: entry.projectId,
          releaseId: entry.releaseId,
          deployCompletedAt: entry.deployCompletedAt,
          deployThreadId: entry.deployThreadId,
          ...(trimmedNote ? { note: trimmedNote } : {}),
        },
      });
      onSettled?.();
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? redactSensitiveTextInline(failure.message)
            : "Could not record this deploy. Check your connection and try again.",
        );
        return;
      }
      onClose();
      toastManager.add({ type: "success", title: `Recorded ${label} as deployed` });
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        data-testid="vibe-mark-deployed-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <DialogHeader>
          <DialogTitle className="pr-8 text-base wrap-anywhere">
            Mark {label} as deployed?
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Do this only after checking that it is live. Nothing is deployed and no agent starts.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3.5">
          <dl>
            <DeployedCommitDetails entry={entry} />
          </dl>
          <p className="text-xs leading-relaxed text-muted-foreground">
            The failed deploy alert clears and any hold it put on the board is released. If it has
            an open recovery item, that is marked done and its agent stops. Merge History keeps the
            original failure.
          </p>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={noteId} className="text-xs font-medium text-foreground">
              Note (optional)
            </label>
            <Textarea
              id={noteId}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={VIBE_DEPLOY_ABANDON_NOTE_MAX_LENGTH}
              rows={2}
              disabled={pending}
              placeholder="How you know it is live"
              textareaClassName={VIBE_TEXTAREA_CLASS}
            />
          </div>
          <p role="alert" className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}>
            {error}
          </p>
        </DialogPanel>
        <DialogFooter className="flex-row items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending}
            aria-busy={pending || undefined}
            onClick={() => void confirm()}
          >
            {pending ? "Recording…" : "Mark as deployed"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
