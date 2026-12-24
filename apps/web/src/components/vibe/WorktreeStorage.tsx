import type { VibeKeptWorktreeDetail, VibeStorageCleanupResult } from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { ChevronDownIcon, CopyIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";

type Usage = NonNullable<VibeStorageCleanupResult["usage"]>[number];
type Row = Omit<Usage, "bytes"> & { bytes: number | null; detail?: VibeKeptWorktreeDetail };

const tones = {
  clean: "bg-emerald-500",
  protected: "bg-sky-500",
  review: "bg-amber-500",
  unverified: "bg-muted-foreground/70",
};

export function statusLabel(row: Row) {
  if (row.detail?.keepWorktree) return "Kept by you";
  if (row.state === "protected") return "Protected";
  if (row.state === "clean") return "Ready to remove";
  const detail = row.detail;
  if (!detail || (!detail.itemId && !detail.deletedItemId)) return "Owner unknown";
  if (detail.reason === "unmerged-commits") return "Unmerged commits";
  if (detail.dirtyFileCount && detail.dirtyFileCount === detail.ignoredFileCount)
    return "Ignored files only";
  if (detail.reason === "uncommitted-changes") return "Uncommitted changes";
  // Cleanup never touches these; the row's detail says what to do by hand.
  if (detail.reason === "unregistered") return "Manual cleanup";
  if (detail.reason === "remove-failed") return "Cleanup deferred";
  return "Needs inspection";
}

// Usage can be truncated, and older servers only return the cleanup inspection.
// A size measurement alone is never permission to discard local changes.
export function storageRows(
  usage: readonly Usage[] | undefined,
  details: readonly VibeKeptWorktreeDetail[],
  protectedPaths: ReadonlySet<string>,
) {
  const rows = new Map<string, Row>();
  for (const row of usage ?? []) {
    rows.set(
      row.worktreePath,
      protectedPaths.has(row.worktreePath) ? { ...row, state: "protected" } : row,
    );
  }
  for (const detail of details) {
    const { worktreePath, title } = detail;
    const measurement = rows.get(worktreePath);
    if (protectedPaths.has(worktreePath) || measurement?.state === "protected") continue;
    rows.set(worktreePath, {
      worktreePath,
      title: title ?? measurement?.title ?? null,
      bytes: measurement?.bytes ?? null,
      detail,
      state: detail.keepWorktree
        ? "protected"
        : detail.removableCleanly
          ? "clean"
          : detail.discardable
            ? "review"
            : "unverified",
    });
  }
  return [...rows.values()].sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1));
}

export function KeepWorktreeSwitch({
  checked,
  disabled,
  onChange,
  children,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
}) {
  const hint = useId();
  return (
    <div className="flex w-full items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
      <div className="min-w-0">
        <div className="text-xs font-medium text-foreground">Keep worktree</div>
        <div id={hint} className="text-caption leading-relaxed text-muted-foreground">
          {children}
        </div>
      </div>
      <Switch
        aria-label="Keep worktree"
        aria-describedby={hint}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}

export function StorageSummary({
  rows,
  freeBytes,
  truncated,
}: {
  rows: readonly Row[];
  freeBytes: number | null | undefined;
  truncated: boolean;
}) {
  const totals = { clean: 0, review: 0, protected: 0, unverified: 0 };
  let measured = 0;
  let cleanSizeKnown = true;
  for (const row of rows) {
    if (row.bytes == null) {
      if (row.state === "clean") cleanSizeKnown = false;
      continue;
    }
    totals[row.state] += row.bytes;
    measured++;
  }
  const used = Object.values(totals).reduce((sum, n) => sum + n, 0);
  const ready = cleanSizeKnown ? totals.clean : null;
  const partial = truncated || measured < rows.length;
  const segments = (["clean", "review", "protected", "unverified"] as const).filter(
    (state) => totals[state] > 0,
  );
  const labels = {
    clean: "Removable",
    review: "Review",
    protected: "Protected",
    unverified: "Unverified",
  };
  return (
    <div className="space-y-3 rounded-xl bg-muted/40 p-3.5 ring-1 ring-inset ring-foreground/10">
      <dl className="grid grid-cols-3 divide-x divide-foreground/10">
        {[
          { label: partial ? "Measured" : "In worktrees", bytes: measured ? used : null },
          { label: "Removable", bytes: ready },
          { label: "Disk free", bytes: freeBytes },
        ].map(({ label, bytes }) => (
          <div key={label} className="min-w-0 px-2 first:pl-0 last:pr-0 sm:px-5">
            <dt className="text-caption text-muted-foreground sm:text-xs">{label}</dt>
            <dd
              className={cn(
                "mt-0.5 text-sm font-semibold tabular-nums tracking-tight sm:text-lg",
                label === "Removable" && !!bytes && "text-emerald-700 dark:text-emerald-400",
              )}
            >
              {bytes == null ? null : formatBytes(bytes)}
            </dd>
          </div>
        ))}
      </dl>
      {used > 0 ? (
        <div className="space-y-2">
          <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full bg-muted">
            {segments.map((state) => (
              <div
                key={state}
                className={tones[state]}
                style={{ width: String((totals[state] / used) * 100) + "%" }}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
            {segments.map((state) => (
              <span key={state} className="inline-flex items-center gap-1.5">
                <span className={cn("size-2 rounded-full", tones[state])} />
                {labels[state]}{" "}
                <span className="font-medium tabular-nums text-foreground">
                  {formatBytes(totals[state])}
                </span>
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {partial ? (
        <p className="text-caption text-muted-foreground">
          Some sizes are unavailable. Totals include only measured worktrees.
        </p>
      ) : null}
    </div>
  );
}

export function WorktreeRow({
  row,
  busy,
  onRemove,
  onCopy,
  onCollapse,
  children,
}: {
  row: Row;
  busy: boolean;
  onRemove: ((path: string) => void) | undefined;
  onCopy: (path: string) => void;
  onCollapse: () => void;
  children?: ReactNode;
}) {
  const { detail, worktreePath, state, bytes } = row;
  const folder = worktreePath.split(/[\\/]/u).at(-1) ?? worktreePath;
  const labelId = useId();
  const label =
    row.title ||
    folder
      .replace(/^vibe-/u, "")
      .replace(/-[a-f0-9]{8}$/iu, "")
      .replaceAll("-", " ");
  const sample = detail?.dirtyFiles?.slice(0, 4) ?? [];
  const remaining =
    Math.max(detail?.dirtyFileCount ?? 0, detail?.dirtyFiles?.length ?? 0) - sample.length;
  const ignoredOnly = detail?.ignoredFileCount && detail.ignoredFileCount === detail.dirtyFileCount;
  const flaggedOnly =
    detail?.reason === "remove-failed" &&
    !!detail.dirtyFiles?.length &&
    detail.dirtyFiles.every(
      (file) => file.startsWith("Assume-unchanged · ") || file.startsWith("Skip-worktree · "),
    );
  return (
    <details
      role="group"
      aria-labelledby={labelId}
      className="group/row min-w-0 open:bg-muted/25"
      onToggle={(event) => {
        if (!event.currentTarget.open) onCollapse();
      }}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1.5 py-3 hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <ChevronDownIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 -rotate-90 text-muted-foreground group-open/row:rotate-0"
        />
        <span className="min-w-0 flex-1 space-y-1">
          <span
            id={labelId}
            className="block truncate text-body font-medium leading-5 sm:text-sm group-open/row:whitespace-normal group-open/row:[overflow-wrap:anywhere] first-letter:uppercase"
          >
            <RedactedInlineText text={label} />
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption leading-4 text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className={cn("size-2 rounded-full", tones[state])} />
              {statusLabel(row)}
            </span>
            {detail?.deletedItemId ? (
              <span>{detail.leftByReset ? "Left by a reset" : "Orphaned"}</span>
            ) : detail?.mergedCommit ? (
              <span>Shipped</span>
            ) : null}
            {detail?.dirtyFileCount ? (
              <span>
                {detail.dirtyFileCount.toLocaleString()}{" "}
                {ignoredOnly ? "ignored" : flaggedOnly ? "flagged" : "local"}{" "}
                {detail.dirtyFileCount === 1 ? "file" : "files"}
              </span>
            ) : null}
          </span>
        </span>
        {bytes != null ? (
          <span className="shrink-0 text-xs font-semibold tabular-nums sm:text-body">
            {formatBytes(bytes)}
          </span>
        ) : null}
        {state === "clean" && onRemove ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              onRemove(worktreePath);
            }}
          >
            Remove
          </Button>
        ) : null}
      </summary>
      <div className="space-y-2 px-2 pb-3 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere] sm:pl-7">
        {state === "protected" && !detail?.keepWorktree ? (
          <p>Reserved for current work or deployment. Cleanup skips this checkout.</p>
        ) : null}
        {detail?.itemId === null && state !== "clean" ? (
          <p>
            {detail.leftByReset
              ? "Its item was reset and no longer uses this worktree. Cleanup tries to remove it again."
              : detail.deletedItemId
                ? "The owning item was deleted. Its worktree remains on disk."
                : "No verified ownership record. This directory is excluded from cleanup."}
          </p>
        ) : null}
        {detail?.detail ? (
          <p>
            <RedactedInlineText text={detail.detail} />
          </p>
        ) : null}
        <div className="space-y-1 rounded-md bg-muted/50 p-2 font-mono text-caption">
          <div>
            <RedactedInlineText text={worktreePath} />
          </div>
          {detail?.branch ? (
            <div>
              <RedactedInlineText text={detail.branch} />
            </div>
          ) : null}
        </div>
        {sample.length ? (
          <div className="font-mono text-caption">
            {sample.map((file) => (
              <div key={file}>
                <RedactedInlineText text={file} />
              </div>
            ))}
            {remaining > 0 ? <span>+{remaining.toLocaleString()} more</span> : null}
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" onClick={() => onCopy(worktreePath)}>
            <CopyIcon className="size-3" aria-hidden="true" />
            Copy path
          </Button>
          {children}
        </div>
      </div>
    </details>
  );
}
