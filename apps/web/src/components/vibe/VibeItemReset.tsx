import type { EnvironmentId, VibeItem, VibeItemResetPreview } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  describeVibeSpaceCameBack,
  describeVibeWorktreeFreed,
  vibeItemCanReset,
  type VibeWorktreeSpace,
} from "@t3tools/shared/vibe";
import { RotateCcwIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

type Check =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly preview: VibeItemResetPreview };

const countLabel = (count: number, one: string, many: string) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

/** What a reset throws away, in words: "3 uncommitted files and 1 unmerged commit". */
export function resetDiscardLabel(
  preview: Pick<VibeItemResetPreview, "uncommittedFiles" | "unmergedCommits">,
): string | null {
  const parts = [
    preview.uncommittedFiles
      ? countLabel(preview.uncommittedFiles, "uncommitted file", "uncommitted files")
      : null,
    preview.unmergedCommits
      ? countLabel(preview.unmergedCommits, "unmerged commit", "unmerged commits")
      : null,
  ].filter((part) => part !== null);
  return parts.length > 0 ? parts.join(" and ") : null;
}

/** Describes what happens to uncommitted files and unmerged commits in a reset dialog. */
export function ResetUnsavedWorkSummary({ discarded }: { readonly discarded: string | null }) {
  if (discarded === null) {
    return <>There are no uncommitted files or unmerged commits to lose.</>;
  }
  return (
    <>
      <span className="font-medium tabular-nums">{discarded}</span> will be deleted for good.
    </>
  );
}

/** Names extra unsaved work (such as nested Git repositories or merge conflicts) before deletion. */
export function ResetUnsavedWorkNotes({
  note,
  items,
}: {
  readonly note?: string | null | undefined;
  readonly items?:
    | ReadonlyArray<{ readonly id: string; readonly title: string; readonly note: string }>
    | undefined;
}) {
  if (!note && (!items || items.length === 0)) return null;
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3">
      <TriangleAlertIcon
        className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
        aria-hidden="true"
      />
      {note ? (
        <p className="min-w-0 wrap-anywhere">
          <RedactedInlineText text={note} />
        </p>
      ) : (
        <div className="min-w-0 space-y-1 text-xs leading-relaxed">
          <p className="font-medium">Extra work deleted with these worktrees</p>
          <ul className="max-h-28 list-disc space-y-1 overflow-y-auto overscroll-contain pl-4 marker:text-amber-700/70 dark:marker:text-amber-300/70">
            {items!.map((entry) => (
              <li key={entry.id} className="wrap-anywhere">
                <span className="font-medium">
                  <RedactedInlineText text={entry.title} />
                </span>
                : <RedactedInlineText text={entry.note} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const failureMessage = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

/** What a reset gives back: "This frees at least 11 GB. The folder is …" */
export function ResetFrees({ space }: { readonly space: VibeWorktreeSpace }) {
  const { frees, note } = describeVibeWorktreeFreed(space);
  return (
    <>
      This <span className="font-medium tabular-nums">{frees}</span>.
      {note === null ? null : ` ${note}`}
    </>
  );
}

function ResetConsequences({ preview }: { readonly preview: VibeItemResetPreview }) {
  const discarded = resetDiscardLabel(preview);
  return (
    <>
      {preview.keepWorktree ? (
        <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3">
          <TriangleAlertIcon
            className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
            aria-hidden="true"
          />
          You chose to keep this worktree. Reset removes it anyway.
        </p>
      ) : null}
      <ul className="list-disc space-y-1.5 pl-4 marker:text-muted-foreground">
        <li className="wrap-anywhere">
          The worktree and its branch are removed.
          {preview.worktreeBytes === null ? null : (
            <>
              {" "}
              <ResetFrees
                space={{
                  bytes: preview.worktreeBytes,
                  privateBytes: preview.worktreePrivateBytes,
                }}
              />
            </>
          )}
        </li>
        <li className="wrap-anywhere">
          <ResetUnsavedWorkSummary discarded={discarded} />
        </li>
        <li className="wrap-anywhere">
          Files Git ignores, such as .env and build output, are deleted too.
        </li>
        <li className="wrap-anywhere">Its chats are archived. You can restore them.</li>
      </ul>
      <ResetUnsavedWorkNotes note={preview.unsavedWorkNote} />
    </>
  );
}

/**
 * Reset for a queued item that holds a worktree, with its confirmation. Keep it mounted
 * while the item can change under it: the button hides itself when Reset does not apply,
 * but a reset that is already running keeps its dialog.
 */
export function VibeItemReset({
  environmentId,
  item,
  disabled = false,
  className,
  returnFocusRef,
  onReset,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: Pick<VibeItem, "itemId" | "title" | "status" | "workspaceKind" | "worktreePath">;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  /** Takes the focus after a reset, when the button is gone. */
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly onReset?: (() => void) | undefined;
}) {
  const previewItemReset = useAtomCommand(vibeEnvironment.previewItemReset, {
    reportFailure: false,
  });
  const resetItem = useAtomCommand(vibeEnvironment.resetItem, { reportFailure: false });
  const [open, setOpen] = useState(false);
  const [check, setCheck] = useState<Check>({ state: "loading" });
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const checkSeqRef = useRef(0);
  const resettingRef = useRef(false);
  const openRef = useRef(false);

  const changeOpen = (next: boolean) => {
    openRef.current = next;
    setOpen(next);
  };
  useEffect(
    () => () => {
      openRef.current = false;
    },
    [],
  );

  const loadPreview = async () => {
    const seq = ++checkSeqRef.current;
    setResetError(null);
    setCheck({ state: "loading" });
    const result = await previewItemReset({ environmentId, input: { itemId: item.itemId } });
    if (seq !== checkSeqRef.current) return;
    setCheck(
      result._tag === "Success"
        ? { state: "ready", preview: result.value }
        : {
            state: "failed",
            message: failureMessage(
              squashAtomCommandFailure(result),
              "Could not check the worktree.",
            ),
          },
    );
  };

  const confirmReset = async () => {
    if (resettingRef.current) return;
    resettingRef.current = true;
    setResetting(true);
    setResetError(null);
    try {
      const result = await resetItem({ environmentId, input: { itemId: item.itemId } });
      if (result._tag === "Failure") {
        const message = failureMessage(
          squashAtomCommandFailure(result),
          "Could not reset the item. Try again in a moment.",
        );
        if (openRef.current) setResetError(message);
        else toastManager.add({ type: "error", title: "Item not reset", description: message });
        return;
      }
      changeOpen(false);
      toastManager.add(
        result.value.worktreeRemoved
          ? {
              type: "success",
              title: "Item reset",
              description: [
                result.value.freedBytes === undefined
                  ? null
                  : describeVibeSpaceCameBack(result.value.freedBytes),
                "Its next start is a fresh checkout in a new chat.",
              ]
                .filter((sentence) => sentence !== null)
                .join(" "),
            }
          : {
              type: "warning",
              title: "Item reset, but its old worktree is still on disk",
              description: "Vibe tries again later. Until then it is listed under Storage.",
            },
      );
      onReset?.();
    } finally {
      resettingRef.current = false;
      setResetting(false);
    }
  };

  const refusal =
    check.state === "failed"
      ? check.message
      : check.state === "ready"
        ? check.preview.refusal
        : null;
  const problem = resetError ?? refusal;
  const ready = check.state === "ready" && check.preview.refusal === null;

  return (
    <>
      {vibeItemCanReset(item) ? (
        <Button
          ref={buttonRef}
          type="button"
          size="xs"
          variant="outline"
          className={className}
          disabled={disabled || resetting}
          title="Discard this item's worktree and chats and start over from the queue."
          onClick={() => {
            changeOpen(true);
            void loadPreview();
          }}
        >
          <RotateCcwIcon className="size-3 text-muted-foreground" aria-hidden="true" />
          {resetting ? "Resetting…" : "Reset…"}
        </Button>
      ) : null}
      <AlertDialog open={open} onOpenChange={changeOpen}>
        <AlertDialogPopup
          data-testid="vibe-item-reset-dialog"
          finalFocus={() =>
            buttonRef.current?.isConnected && !buttonRef.current.disabled
              ? buttonRef.current
              : (returnFocusRef?.current ?? true)
          }
        >
          <AlertDialogHeader className="pb-3">
            <AlertDialogTitle>Reset this item?</AlertDialogTitle>
            <AlertDialogDescription>
              “<RedactedInlineText text={item.title} />” keeps its place in the queue, its brief,
              your notes and its settings. The next start is a fresh checkout in a new chat.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div
            aria-busy={check.state === "loading" || resetting}
            className="min-h-32 space-y-3 overflow-y-auto px-6 pb-5 text-sm leading-relaxed"
          >
            {check.state === "loading" ? (
              <p role="status" className="flex items-center gap-2 text-muted-foreground">
                <Spinner aria-hidden="true" className="size-3.5" />
                Checking the worktree…
              </p>
            ) : null}
            {ready ? <ResetConsequences preview={check.preview} /> : null}
            {problem ? (
              <p
                role="alert"
                className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-destructive wrap-anywhere"
              >
                <RedactedInlineText text={problem} />
              </p>
            ) : null}
          </div>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button type="button" variant="outline" />}>
              {resetting ? "Close" : "Cancel"}
            </AlertDialogClose>
            {refusal !== null ? (
              <Button type="button" onClick={() => void loadPreview()}>
                Check again
              </Button>
            ) : (
              <Button
                type="button"
                variant="destructive"
                disabled={!ready || resetting}
                onClick={() => void confirmReset()}
              >
                {resetting ? <Spinner aria-hidden="true" className="size-3.5" /> : null}
                {resetting ? "Resetting…" : "Reset item"}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
