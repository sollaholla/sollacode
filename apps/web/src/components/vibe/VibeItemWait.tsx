import type {
  EnvironmentId,
  VibeItem,
  VibeItemWait as VibeWait,
  VibeItemWaitCriterion,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  describeVibeStuckWait,
  describeVibeWaitTarget,
  formatVibeActor,
  formatVibeItemStatusLabel,
  formatVibeMergeWaitLabel,
  formatVibeWaitLabel,
  isVibeItemWaiting,
} from "@t3tools/shared/vibe";
import { ClockIcon, GitMergeIcon, type LucideIcon, MessageSquareIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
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
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VIBE_CARD_STATUS_BADGE_CLASS } from "./vibeCardControls";
import { VIBE_FIELD_ERROR_CLASS } from "./vibeFieldStyles";
import { formatVibeMergeTime } from "./VibeMergeHold";
import type { VibeStuckCardWait } from "./VibeStuckWait";

/**
 * What a ticket waits for, or `null`. A computer that has not been updated yet knows only the wait
 * for another ticket, and sends that one in its older form.
 */
export function vibeItemWait(item: VibeItem): VibeWait | null {
  if (item.wait) return item.wait;
  const older = item.status === "waiting-merge" ? item.mergeWait : null;
  if (!older) return null;
  return {
    target: { kind: "item", itemId: older.targetItemId, title: older.targetItemTitle },
    sentence: older.reason,
    setAt: older.requestedAt,
    criteria: [],
    state: older.state,
  };
}

/** The short text of a waiting ticket's badge. Its card and details say the rest. */
export function vibeWaitBadgeLabel(item: VibeItem): string {
  const wait = vibeItemWait(item);
  if (wait?.target.kind === "item" && item.mergeWait) {
    return formatVibeMergeWaitLabel(item.mergeWait);
  }
  if (wait?.state === "ready") return formatVibeWaitLabel(wait, (iso) => iso);
  return formatVibeItemStatusLabel("waiting-merge");
}

/** What ends a wait now, without skipping any check. */
export function vibeEndWaitLabel(wait: VibeWait | null): string {
  return wait?.target.kind === "item" ? "Resume without it" : "End the wait";
}

/** What ending the wait gives up, for the button's tooltip and the message that follows it. */
export function describeVibeEndedWait(item: VibeItem): string {
  const wait = vibeItemWait(item);
  const next = item.status === "queued" ? "when its turn comes" : "on the next free slot";
  return wait?.target.kind === "item"
    ? `It goes on without the work from "${wait.target.title}", ${next}.`
    : `It goes on ${next}, and no check is skipped.`;
}

function waitIcon(wait: VibeWait): LucideIcon {
  switch (wait.target.kind) {
    case "chat":
      return MessageSquareIcon;
    case "item":
      return GitMergeIcon;
    default:
      return ClockIcon;
  }
}

/** Who set the wait and since when, such as "Set by the Builder · Sat, Dec 26, 2:02 PM". */
function describeVibeWaitOrigin(wait: VibeWait, timestampFormat: TimestampFormat): string {
  const since = `Since ${formatVibeMergeTime(wait.setAt, timestampFormat)}`;
  return wait.setBy ? `${since} · set by ${formatVibeActor(wait.setBy, "you")}` : since;
}

export function VibeWaitBadge({ item }: { readonly item: VibeItem }) {
  const wait = vibeItemWait(item);
  const Icon = wait ? waitIcon(wait) : ClockIcon;
  const label = vibeWaitBadgeLabel(item);
  return (
    <span
      data-testid={`vibe-item-merge-wait-${item.itemId}`}
      title={label}
      className={cn(
        VIBE_CARD_STATUS_BADGE_CLASS,
        "min-w-0 max-w-full border border-amber-500/35 bg-amber-500/12 font-semibold text-amber-800 dark:text-amber-200",
      )}
    >
      <Icon className="size-2.5 shrink-0" aria-hidden="true" />
      <span className="-my-px truncate py-px">{label}</span>
    </span>
  );
}

/**
 * The lines a card shows while its ticket waits: for whom or what, why, since when and who said so.
 * The badge names a ticket it waits for already, so only the reason follows there.
 */
export function VibeWaitLine({ item }: { readonly item: VibeItem }) {
  const { timestampFormat } = useClientSettings();
  const wait = vibeItemWait(item);
  if (wait === null || wait.state !== "waiting") return null;
  const Icon = waitIcon(wait);
  const text =
    wait.target.kind === "item"
      ? wait.sentence
      : formatVibeWaitLabel(wait, (iso) => formatVibeMergeTime(iso, timestampFormat));
  return (
    <div
      data-testid={`vibe-item-wait-${item.itemId}`}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-relaxed"
    >
      <Icon className="mt-1 size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0">
        {text ? (
          <p className="line-clamp-4 wrap-anywhere tabular-nums text-foreground/90">
            <RedactedInlineText text={text} />
          </p>
        ) : null}
        <p className="wrap-anywhere text-caption leading-relaxed tabular-nums text-muted-foreground">
          {describeVibeWaitOrigin(wait, timestampFormat)}
        </p>
      </div>
    </div>
  );
}

/** What ends the wait and what the ticket does until then, in plain words. */
function describeVibeWaitOutcome(
  item: VibeItem,
  wait: VibeWait,
  stuck: boolean,
  timestampFormat: TimestampFormat,
): string {
  const queued = item.status === "queued";
  if (wait.state === "ready") {
    return stuck
      ? "After that, this item resumes ahead of queued items as soon as a slot is free."
      : "This item's wait is over and it will resume ahead of queued items as soon as a concurrency slot is free.";
  }
  const goesOn = queued ? "this item can start" : "this item goes on by itself";
  const ends =
    wait.target.kind === "chat"
      ? `Once that chat writes to this item, ${goesOn}.`
      : wait.target.kind === "time"
        ? `Once that time comes, ${goesOn}.`
        : wait.target.kind === "item"
          ? `Once "${wait.target.title}" lands, ${goesOn}.`
          : `Once that is there, ${goesOn}.`;
  const meanwhile = queued
    ? "It keeps its place in the queue, and items behind it may start first."
    : "It uses no agent slot until then.";
  const limit = wait.latestAt
    ? ` If nothing comes by ${formatVibeMergeTime(wait.latestAt, timestampFormat)}, it goes to Needs you.`
    : "";
  return `${ends} ${meanwhile}${limit}`;
}

function VibeWaitChecks({ criteria }: { readonly criteria: ReadonlyArray<VibeItemWaitCriterion> }) {
  return (
    <ul className="list-disc space-y-1 pl-4">
      {criteria.map(({ id, text }) => (
        <li key={id} className="wrap-anywhere text-foreground">
          <RedactedInlineText text={text} />
        </li>
      ))}
    </ul>
  );
}

/** The wait in a ticket's details: what it is for, who set it, what ends it, and how to end it now. */
export function VibeWaitSection({
  item,
  stuckWait,
  unblock,
  disabled,
  onEnd,
  onContinueAnyway,
}: {
  readonly item: VibeItem;
  /** Set while nothing on the board will end the wait by itself. */
  readonly stuckWait?: VibeStuckCardWait | undefined;
  /** The button that gets the ticket it is stuck on moving. */
  readonly unblock?: ReactNode;
  readonly disabled: boolean;
  readonly onEnd: () => void;
  /** Absent when this board's computer cannot skip what a wait names. */
  readonly onContinueAnyway?: ((wait: VibeWait, trigger: HTMLElement) => void) | undefined;
}) {
  const { timestampFormat } = useClientSettings();
  const wait = vibeItemWait(item);
  if (wait === null) return null;
  const Icon = waitIcon(wait);
  const waiting = wait.state === "waiting";
  const headline = stuckWait
    ? describeVibeStuckWait(item, stuckWait)
    : wait.target.kind === "item" && item.mergeWait
      ? formatVibeMergeWaitLabel(item.mergeWait)
      : formatVibeWaitLabel({ ...wait, sentence: null }, (iso) =>
          formatVibeMergeTime(iso, timestampFormat),
        );
  return (
    <section
      aria-label="Waiting"
      data-testid="vibe-detail-merge-wait"
      className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3"
    >
      <div className="flex items-start gap-2">
        <Icon
          className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="wrap-anywhere text-xs font-medium leading-relaxed tabular-nums text-foreground">
            {headline}
          </p>
          {wait.sentence ? (
            <p className="wrap-anywhere text-xs leading-relaxed text-foreground/90">
              <RedactedInlineText text={wait.sentence} />
            </p>
          ) : null}
          <p className="wrap-anywhere text-caption leading-relaxed tabular-nums text-muted-foreground">
            {describeVibeWaitOrigin(wait, timestampFormat)}
          </p>
          {waiting && wait.criteria.length > 0 ? (
            <div className="space-y-1 pt-1 text-xs leading-relaxed">
              <p className="text-muted-foreground">
                {wait.criteria.length === 1 ? "Check that needs it:" : "Checks that need it:"}
              </p>
              <VibeWaitChecks criteria={wait.criteria} />
            </div>
          ) : null}
          <p className="wrap-anywhere text-caption leading-relaxed tabular-nums text-muted-foreground">
            {describeVibeWaitOutcome(item, wait, stuckWait !== undefined, timestampFormat)}
          </p>
        </div>
      </div>
      {unblock || waiting ? (
        <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
          {unblock}
          {waiting ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="vibe-detail-clear-merge-wait"
              disabled={disabled}
              onClick={onEnd}
            >
              {vibeEndWaitLabel(wait)}
            </Button>
          ) : null}
          {waiting && onContinueAnyway ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="vibe-detail-continue-anyway"
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={(event) => onContinueAnyway(wait, event.currentTarget)}
            >
              Continue anyway…
            </Button>
          ) : null}
        </div>
      ) : null}
      {waiting ? (
        <p className="wrap-anywhere text-caption leading-relaxed text-muted-foreground">
          {wait.target.kind === "item"
            ? `Resume without it ends the wait: this item goes on without the work from "${wait.target.title}". No check is skipped.`
            : "End the wait, and this item goes on with every check still to pass."}
          {onContinueAnyway && wait.criteria.length > 0
            ? ` Continue anyway skips ${wait.criteria.length === 1 ? "the check" : "the checks"} above.`
            : null}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Asks the owner before a ticket goes on without what it waits for, naming every check that is
 * skipped by it. Mount it while it is open. It confirms the wait it shows: when that one is
 * replaced meanwhile, nobody can go on before they have seen the new one.
 */
export function VibeContinueAnywayDialog({
  environmentId,
  item,
  opened,
  finalFocus,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  /** The ticket as it is now. */
  readonly item: VibeItem;
  /** Its wait when this was opened. */
  readonly opened: VibeWait;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
}) {
  const continueAnyway = useAtomCommand(vibeEnvironment.continueAnyway, { reportFailure: false });
  const { timestampFormat } = useClientSettings();
  const guard = usePendingActionGuard();
  const [shown, setShown] = useState(opened);
  const [error, setError] = useState<string | null>(null);
  const pending = guard.hasAnyPending;

  const live = isVibeItemWaiting(item) ? (item.wait ?? null) : null;
  const ended = live === null;
  const replacement = live !== null && live.setAt !== shown.setAt ? live : null;
  const latestReplacement = useLatestRef(replacement);

  const confirm = () =>
    void guard.run("continue", async () => {
      setError(null);
      const result = await continueAnyway({
        environmentId,
        input: {
          itemId: item.itemId,
          expectedSetAt: shown.setAt,
          criteria: shown.criteria.map(({ id }) => id),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        if (latestReplacement.current) setShown(latestReplacement.current);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : "Could not continue this ticket. Check your connection and try again.",
        );
        return;
      }
      onClose();
      const skipped = shown.criteria.length;
      toastManager.add({
        type: "success",
        title: `Continuing "${item.title}"`,
        description:
          skipped === 0
            ? "No check is skipped."
            : `${skipped === 1 ? "1 check is" : `${skipped} checks are`} skipped, as you decided.`,
      });
    });

  const target = describeVibeWaitTarget(shown.target, (iso) =>
    formatVibeMergeTime(iso, timestampFormat),
  );
  const lead = `waits ${shown.target.kind === "time" ? "until" : "for"} ${target}`;
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !guard.hasAnyPending) onClose();
      }}
    >
      <AlertDialogPopup
        data-testid="vibe-continue-anyway-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <AlertDialogHeader className="pb-3">
          <AlertDialogTitle className="text-base leading-snug">
            Continue without waiting?
          </AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere text-sm leading-relaxed tabular-nums">
            <span className="font-medium text-foreground">{item.title}</span>{" "}
            {ended && !pending ? (
              "was waiting, but its wait has ended."
            ) : shown.sentence ? (
              <>
                {lead}: <RedactedInlineText text={shown.sentence} />
              </>
            ) : (
              `${lead}.`
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3 overflow-y-auto px-6 pb-5 text-xs leading-relaxed text-muted-foreground">
          {ended && !pending ? null : shown.criteria.length > 0 ? (
            <>
              <div className="space-y-1.5">
                <p className="font-medium text-foreground">
                  {shown.criteria.length === 1
                    ? "This check will be skipped:"
                    : `These ${shown.criteria.length} checks will be skipped:`}
                </p>
                <VibeWaitChecks criteria={shown.criteria} />
              </div>
              <p>
                {shown.criteria.length === 1 ? "It is" : "They are"} recorded as skipped by you, and
                the Reviewer is told. To go on without skipping anything, cancel and choose{" "}
                {vibeEndWaitLabel(shown)}.
              </p>
            </>
          ) : (
            <p>This wait names no checks, so none is skipped. The ticket goes on without it.</p>
          )}
          <p role="alert" className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}>
            {error ??
              (replacement
                ? "This wait was changed while you were reading. See what the ticket waits for now before you go on."
                : null)}
          </p>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose
            render={<Button type="button" size="sm" variant="outline" />}
            disabled={pending}
          >
            {ended && !pending ? "Close" : "Cancel"}
          </AlertDialogClose>
          {ended && !pending ? null : (
            <Button
              type="button"
              size="sm"
              disabled={pending}
              onClick={(event) => {
                // The second click of a double click must not confirm what the first one revealed.
                if (event.detail > 1) return;
                if (replacement) {
                  setShown(replacement);
                  setError(null);
                } else confirm();
              }}
            >
              {replacement ? "Show new wait" : pending ? "Continuing…" : "Continue anyway"}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
