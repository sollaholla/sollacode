import {
  EnvironmentAuthorizationError,
  VIBE_MAX_WORKTREE_RESERVE_BYTES,
  type EnvironmentId,
  type ProjectId,
  type VibeBoard,
  type VibeItem,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { describeVibeFinishedWorktrees, describeVibeWorktreeFreed } from "@t3tools/shared/vibe";
import * as Schema from "effect/Schema";
import { HardDriveIcon } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { VIBE_CARD_META_PILL_CLASS } from "./vibeCardControls";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
} from "./vibeFieldStyles";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const GB = 1024 ** 3;
const MAX_RESERVE_GB = VIBE_MAX_WORKTREE_RESERVE_BYTES / GB;

/** Adds what finished tickets' worktrees would give back to the text of a wait for disk space. */
export function withVibeFinishedWorktrees(
  text: string,
  wait: NonNullable<VibeItem["spaceWait"]>,
): string {
  if (!wait.finishedWorktrees) return text;
  return [text, describeVibeFinishedWorktrees(wait.finishedWorktrees)]
    .map((sentence) => sentence.replace(/\.?$/u, "."))
    .join(" ");
}

/** The card's short reason why an item, or its review, has not started. */
export function formatVibeSpaceWait(wait: NonNullable<VibeItem["spaceWait"]>): string {
  if (wait.neededBytes === null) return wait.message;
  const free =
    wait.freeBytes === null ? "free space unknown" : `${formatBytes(wait.freeBytes)} free`;
  const promised =
    wait.promisedBytes === undefined
      ? ""
      : `, ${formatBytes(wait.promisedBytes)} of it for another checkout`;
  return withVibeFinishedWorktrees(
    `Waiting for disk space: needs ${formatBytes(wait.neededBytes)}, ${free}${promised}`,
    wait,
  );
}

/** What a manual start leads to. An item without a worktree may still have to wait for room. */
export function describeVibeStart(
  item: Pick<VibeItem, "worktreePath">,
  replaced?: { readonly title: string },
  addedSlotFrom?: number,
): string {
  if (replaced) return `Paused "${replaced.title}" and returned it to the front of the queue.`;
  const started = item.worktreePath
    ? "Moved from Queue into In progress."
    : "Work begins as soon as its workspace is ready.";
  return addedSlotFrom === undefined
    ? started
    : `The board now runs up to ${addedSlotFrom + 1} agents. ${started}`;
}

/** What removing an item's kept worktree gives back. Nothing while its size is unknown. */
export function VibeWorktreeSizePill({
  item,
}: {
  readonly item: Pick<VibeItem, "worktreeBytes" | "worktreePrivateBytes">;
}) {
  if (item.worktreeBytes === undefined) return null;
  const { frees, note } = describeVibeWorktreeFreed({
    bytes: item.worktreeBytes,
    privateBytes: item.worktreePrivateBytes,
  });
  return (
    <span
      data-slot="vibe-worktree-size"
      title={[`Removing this item's worktree ${frees}.`, note].filter(Boolean).join(" ")}
      className={cn(VIBE_CARD_META_PILL_CLASS, "gap-0.5")}
    >
      <HardDriveIcon className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="sr-only">Removing the worktree </span>
      <span className="inline-block first-letter:uppercase">{frees}</span>
      {note === null ? null : <span className="sr-only">. {note}</span>}
    </span>
  );
}

/** Reads the reserve field: `null` for empty, `undefined` when it is not a usable amount. */
export function parseReserveGb(draft: string): number | null | undefined {
  const text = draft.trim().replace(",", ".");
  if (text === "") return null;
  if (!/^\d+(?:\.\d+)?$/u.test(text)) return undefined;
  const bytes = Math.round(Number(text) * GB);
  return bytes <= VIBE_MAX_WORKTREE_RESERVE_BYTES ? bytes || null : undefined;
}

const reserveText = (bytes: number | null | undefined) =>
  bytes ? String(Number((bytes / GB).toFixed(2))) : "";

type WorktreeBoard = Pick<
  VibeBoard,
  "worktreesDir" | "worktreeReserveBytes" | "useBackupWorktrees" | "updatedAt"
>;

/**
 * Where a project's new worktrees go and how much space they must leave free.
 * Saved with a button, not on blur: saving creates the folder.
 */
export function VibeWorktreeSettings({
  board,
  environmentId,
  projectId,
}: {
  readonly board: WorktreeBoard;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const id = useId();
  const [receipt, setReceipt] = useState<WorktreeBoard | null>(null);
  const [folderDraft, setFolderDraft] = useState<string | null>(null);
  const [reserveDraft, setReserveDraft] = useState<string | null>(null);
  const [backupDraft, setBackupDraft] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The save response can arrive before the board's next snapshot.
  const saved = receipt && receipt.updatedAt >= board.updatedAt ? receipt : board;
  const savedFolder = saved.worktreesDir ?? "";
  const savedReserve = reserveText(saved.worktreeReserveBytes);
  const folder = folderDraft ?? savedFolder;
  const reserve = reserveDraft ?? savedReserve;
  const folderChanged = folder.trim() !== savedFolder;
  const reserveChanged = reserve.trim() !== savedReserve;
  // Unknown on an older server, which would ignore the choice.
  const savedBackup = saved.useBackupWorktrees;
  const useBackup = backupDraft ?? savedBackup ?? true;
  const backupChanged = savedBackup !== undefined && useBackup !== savedBackup;
  const ownFolder = folder.trim() !== "";
  const changed = folderChanged || reserveChanged || backupChanged;

  function discard() {
    setFolderDraft(null);
    setReserveDraft(null);
    setBackupDraft(null);
    setError(null);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || !changed) return;
    const worktreeReserveBytes = parseReserveGb(reserve);
    if (worktreeReserveBytes === undefined) {
      setError(`Enter the space to keep free as a number of GB, up to ${MAX_RESERVE_GB}.`);
      return;
    }
    setSaving(true);
    setError(null);
    const result = await updateBoard({
      environmentId,
      input: {
        projectId,
        ...(folderChanged ? { worktreesDir: folder.trim() || null } : {}),
        ...(reserveChanged ? { worktreeReserveBytes } : {}),
        ...(backupChanged ? { useBackupWorktrees: useBackup } : {}),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setReceipt(result.value.board);
      discard();
      return;
    }
    const failure = squashAtomCommandFailure(result);
    setError(
      isAuthorizationError(failure)
        ? "This device isn't allowed to change worktree storage. It needs terminal access."
        : failure instanceof Error && failure.message
          ? failure.message
          : "Could not save the worktree settings.",
    );
  }

  return (
    <form
      data-slot="vibe-board-worktree-settings"
      aria-label="Worktree storage"
      onSubmit={(event) => void save(event)}
      className="flex flex-col gap-2 rounded-xl border border-border/65 bg-background/65 px-3 py-2"
    >
      <span className="text-xs font-semibold text-foreground">Worktree storage</span>
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1">
          <label htmlFor={`${id}-folder`} className={VIBE_FIELD_LABEL_CLASS}>
            Folder for new worktrees
          </label>
          <Input
            id={`${id}-folder`}
            type="text"
            size="sm"
            value={folder}
            disabled={saving}
            placeholder="Default folder"
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-describedby={`${id}-help`}
            onChange={(event) => {
              setFolderDraft(event.target.value);
              setError(null);
            }}
            className={cn(VIBE_COMPACT_INPUT_CLASS, "w-full")}
            inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
          />
        </div>
        <div className="flex w-32 flex-col gap-1">
          <label htmlFor={`${id}-reserve`} className={VIBE_FIELD_LABEL_CLASS}>
            Keep free (GB)
          </label>
          <Input
            id={`${id}-reserve`}
            type="text"
            size="sm"
            inputMode="decimal"
            value={reserve}
            disabled={saving}
            placeholder="Minimum"
            autoComplete="off"
            aria-describedby={`${id}-help`}
            onChange={(event) => {
              setReserveDraft(event.target.value);
              setError(null);
            }}
            className={cn(VIBE_COMPACT_INPUT_CLASS, "w-full")}
            inputClassName={cn(VIBE_COMPACT_INPUT_INNER_CLASS, "tabular-nums")}
          />
        </div>
        {/* Always in place, so typing does not move the fields. */}
        <div className="flex h-8 items-center gap-1.5 sm:h-7.5">
          <Button type="submit" size="xs" disabled={saving || !changed}>
            {saving ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={saving || !changed}
            onClick={discard}
          >
            Cancel
          </Button>
        </div>
      </div>
      {savedBackup !== undefined ? (
        <div className="flex flex-col gap-0.5">
          <label className="flex w-fit items-center gap-2 text-xs text-foreground has-data-disabled:text-muted-foreground">
            <Checkbox
              checked={useBackup && !ownFolder}
              disabled={saving || ownFolder}
              aria-describedby={`${id}-backup-help`}
              onCheckedChange={(checked) => {
                setBackupDraft(checked === true);
                setError(null);
              }}
            />
            Use the backup drive when this computer is low on space
          </label>
          <p id={`${id}-backup-help`} className={VIBE_FIELD_HELPER_CLASS}>
            {ownFolder
              ? "A project with its own folder never uses the backup drive."
              : "The backup folder is set in Settings, under Storage. When this is off, items wait until there is room here."}
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere")}>
          <RedactedInlineText text={error} />
        </p>
      ) : null}
      <p id={`${id}-help`} className={VIBE_FIELD_HELPER_CLASS}>
        A folder you choose here is used by this project&rsquo;s builders, reviewers and checks. If
        its drive is unplugged or full, items wait and no other drive is used. Existing worktrees
        stay where they are. The space to keep free can&rsquo;t go below this computer&rsquo;s
        minimum.
      </p>
    </form>
  );
}
