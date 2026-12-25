import {
  VIBE_MERGE_AFTER_MAX_TARGETS,
  VIBE_MERGE_WAIT_REASON_MAX_LENGTH,
  type EnvironmentId,
  type VibeItem,
  type VibeItemId,
  type VibeItemSetMergeAfterInput,
  type VibeMergeAfter,
  type VibeMergeHeldItem,
  type VibeReleaseApprovalMode,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  getDefaultVibeScheduleTimezone,
  localDateTimeInputToUtcIso,
  utcIsoToLocalDateTimeInput,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  formatVibeActor,
  formatVibeItemStatusLabel,
  formatVibeMergeAfterLabel,
  isKnownVibeItemStatus,
  isVibeMergeAfterBroken,
  isVibeMergeHeld,
  vibeMergeAfterWaitingTargets,
  vibeItemEndsMergeWaits,
} from "@t3tools/shared/vibe";
import { EllipsisIcon, GitMergeIcon } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
import { getTimestampFormatOptions, parseTimestampDate } from "../../timestampFormat";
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
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Radio, RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VIBE_CARD_INTERACTIVE_CONTROL_CLASS } from "./vibeCardControls";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
  VIBE_NATIVE_COMPACT_INPUT_CLASS,
} from "./vibeFieldStyles";

/** When a hold ends, on the viewer's clock, such as "Mon, Dec 28, 9:00 AM". */
export function formatVibeMergeTime(
  iso: string,
  timestampFormat: TimestampFormat,
  now = new Date(Date.now()),
): string {
  const date = parseTimestampDate(iso);
  if (date === null) return "at a set time";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
    ...getTimestampFormatOptions(timestampFormat, false),
  }).format(date);
}

type VibeHeldItem = Pick<VibeItem, "status"> & Pick<VibeMergeHeldItem, "mergeAfter">;

/** What holds a merge and why, in one line, such as "Merges after Add shared schema: needs it". */
export function describeVibeMergeHold(
  item: VibeHeldItem,
  timestampFormat: TimestampFormat,
): string {
  const label = formatVibeMergeAfterLabel(item, (iso) => formatVibeMergeTime(iso, timestampFormat));
  return item.mergeAfter.reason ? `${label}: ${item.mergeAfter.reason}` : label;
}

const TITLE_LIST = new Intl.ListFormat("en", { type: "conjunction" });

/**
 * What a held ticket waits for and why, to follow its title: "waits for Add shared schema: needs
 * the new field." Names every ticket, because someone decides on it.
 */
export function describeVibeHoldReason(
  { condition, reason }: VibeMergeAfter,
  timestampFormat: TimestampFormat,
): string {
  const open =
    condition.kind === "items"
      ? condition.targets.filter((target) => target.state !== "landed").map(({ title }) => title)
      : [];
  const what =
    condition.kind === "time"
      ? `is held until ${formatVibeMergeTime(condition.at, timestampFormat)}`
      : condition.kind === "release"
        ? "is held until someone releases it"
        : open.length > 0
          ? `waits for ${TITLE_LIST.format(open)}`
          : "is held on purpose";
  const text = reason ? `${what}: ${reason}` : what;
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/** Says which held tickets a release leaves out, or `null` when it leaves none. */
export function describeVibeHeldItems(
  heldItems: ReadonlyArray<Pick<VibeMergeHeldItem, "title" | "mergeAfter">> | undefined,
  timestampFormat: TimestampFormat,
): string | null {
  if (!heldItems || heldItems.length === 0) return null;
  const items = heldItems.map(
    ({ title, mergeAfter }) =>
      `"${title}" (${describeVibeMergeHold({ status: "ready-to-release", mergeAfter }, timestampFormat)})`,
  );
  return `Left out, held on purpose: ${items.join("; ")}.`;
}

/** Whether a ticket still has a merge that can be held. The board adds its own conditions. */
export function vibeItemCanHoldMerge(item: VibeItem): boolean {
  return (
    isKnownVibeItemStatus(item.status) &&
    item.workspaceKind !== "folder" &&
    !vibeItemEndsMergeWaits(item) &&
    !(item.deployRecovery && item.mergePriority)
  );
}

/**
 * Whether lifting does anything Retry merge would not. A staged ticket whose hold is met already
 * merges as soon as its board runs.
 */
function canLiftVibeMergeHold(item: VibeItem): boolean {
  return (
    item.mergeAfter != null &&
    !isVibeMergeAfterBroken(item) &&
    (isVibeMergeHeld(item) || item.status !== "ready-to-release")
  );
}

/** Whether a ticket has nothing left but a merge that is held, so it can be merged anyway. */
export function canMergeVibeAnyway(item: VibeHeldItem): boolean {
  return item.status === "ready-to-release" && isVibeMergeHeld(item);
}

/** The quiet line a card shows while its merge is held. */
export function VibeMergeHoldLine({ item }: { readonly item: VibeItem }) {
  const { timestampFormat } = useClientSettings();
  if (item.mergeAfter == null || isVibeMergeAfterBroken(item)) return null;
  const text = describeVibeMergeHold({ ...item, mergeAfter: item.mergeAfter }, timestampFormat);
  return (
    <span
      data-testid={`vibe-item-merge-hold-${item.itemId}`}
      title={text}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-relaxed text-muted-foreground"
    >
      <GitMergeIcon className="mt-1 size-3 shrink-0" aria-hidden="true" />
      <span className="line-clamp-2 min-w-0 wrap-anywhere tabular-nums">{text}</span>
    </span>
  );
}

/** Held tickets a release leaves out, each with what holds it. */
export function VibeHeldItemList({
  heldItems,
  blockerTitle,
  onMergeAnyway,
}: {
  readonly heldItems: ReadonlyArray<VibeMergeHeldItem>;
  /** The priority ticket that holds a running board, which a ticket whose hold is over waits for. */
  readonly blockerTitle?: string | undefined;
  /** Absent when this board's computer cannot merge a held ticket. */
  readonly onMergeAnyway?: ((held: VibeMergeHeldItem, trigger: HTMLElement) => void) | undefined;
}) {
  const { timestampFormat } = useClientSettings();
  return (
    <ul className="flex flex-col divide-y divide-border/60 rounded-xl border border-border/75 bg-muted/20">
      {heldItems.map((held) => {
        const item = { status: "ready-to-release", mergeAfter: held.mergeAfter } as const;
        return (
          <li
            key={held.itemId}
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2"
          >
            <div className="flex min-w-0 flex-[1_1_12rem] flex-col gap-0.5">
              <span className="wrap-anywhere text-xs font-medium leading-snug text-foreground">
                {held.title}
              </span>
              <span className="wrap-anywhere text-xs leading-relaxed tabular-nums text-muted-foreground">
                {blockerTitle !== undefined && !isVibeMergeHeld(item)
                  ? `Waiting to merge behind ${blockerTitle}`
                  : describeVibeMergeHold(item, timestampFormat)}
              </span>
            </div>
            {onMergeAnyway && canMergeVibeAnyway(item) ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="shrink-0"
                aria-label={`Merge ${held.title} anyway`}
                onClick={(event) => onMergeAnyway(held, event.currentTarget)}
              >
                Merge anyway
              </Button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/** What a card can do about its merge hold. */
export interface VibeMergeHoldHandlers {
  readonly edit: (itemId: VibeItemId) => void;
  readonly lift: (item: VibeItem) => void;
  /** Absent when this board's computer cannot merge a held ticket. */
  readonly mergeAnyway?: ((held: VibeMergeHeldItem) => void) | undefined;
}

export interface VibeMergeHoldAction {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void;
}

/** The hold entries for a card's menu. */
export function vibeMergeHoldActions(
  item: VibeItem,
  handlers: {
    readonly edit: () => void;
    readonly lift: () => void;
    readonly mergeAnyway?: ((held: VibeMergeHeldItem) => void) | undefined;
  },
): ReadonlyArray<VibeMergeHoldAction> {
  const { itemId, title, mergeAfter } = item;
  const { mergeAnyway } = handlers;
  if (mergeAfter == null) {
    return [{ id: "merge-after", label: "Merge after…", onSelect: handlers.edit }];
  }
  return [
    { id: "merge-after", label: "Change merge hold…", onSelect: handlers.edit },
    ...(canLiftVibeMergeHold(item)
      ? [{ id: "lift-merge-hold", label: "Lift merge hold", onSelect: handlers.lift }]
      : []),
    ...(mergeAnyway && canMergeVibeAnyway({ ...item, mergeAfter })
      ? [
          {
            id: "merge-anyway",
            label: "Merge anyway…",
            onSelect: () => mergeAnyway({ itemId, title, mergeAfter }),
          },
        ]
      : []),
  ];
}

export function VibeCardMoreMenu({
  item,
  actions,
  className,
}: {
  readonly item: VibeItem;
  readonly actions: ReadonlyArray<VibeMergeHoldAction>;
  readonly className?: string | undefined;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={`More actions for ${item.title}`}
            title="More actions"
            data-testid={`vibe-item-more-${item.itemId}`}
            className={cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "w-6 shrink-0 px-0 text-muted-foreground sm:w-6",
              className,
            )}
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        <EllipsisIcon className="size-3.5" aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="end" side="bottom" className="min-w-44">
        {actions.map((action) => (
          <MenuItem key={action.id} onClick={action.onSelect}>
            <GitMergeIcon className="size-4" aria-hidden="true" />
            <span>{action.label}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** The hold in a ticket's details: what it waits for, who set it, and what happens after. */
export function VibeMergeHoldSection({
  item,
  releaseApproval,
  disabled,
  behindTicket = false,
  onEdit,
  onLift,
  onMergeAnyway,
}: {
  readonly item: VibeItem;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly disabled: boolean;
  /** The board runs, but a priority ticket holds it, which the details name elsewhere. */
  readonly behindTicket?: boolean | undefined;
  /** Absent when this board's computer cannot change holds. */
  readonly onEdit?: ((trigger: HTMLElement) => void) | undefined;
  readonly onLift?: (() => void) | undefined;
  readonly onMergeAnyway?: ((held: VibeMergeHeldItem, trigger: HTMLElement) => void) | undefined;
}) {
  const { timestampFormat } = useClientSettings();
  const { itemId, title, mergeAfter } = item;
  if (mergeAfter == null) return null;
  const { reason: _reason, ...withoutReason } = mergeAfter;
  const mergesByItself =
    releaseApproval === "auto" ||
    item.releaseApprovedAt != null ||
    item.mergePriority === true ||
    mergeAfter.mergeWhenMet;
  const broken = isVibeMergeAfterBroken(item);
  // The hold is over and the merge could not start, which its attention message explains.
  if (broken && mergeAfter.metAt !== undefined) return null;
  const staged = item.status === "ready-to-release";
  const over = staged && mergeAfter.metAt !== undefined && behindTicket;
  return (
    <section
      aria-label="Merge hold"
      data-testid="vibe-detail-merge-hold"
      className="space-y-2 rounded-xl border border-border/75 bg-muted/30 p-3"
    >
      <div className="flex items-start gap-2">
        <GitMergeIcon
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="wrap-anywhere text-xs font-medium leading-relaxed text-foreground">
            {over
              ? "The merge hold has ended"
              : describeVibeMergeHold(
                  { status: item.status, mergeAfter: withoutReason },
                  timestampFormat,
                )}
          </p>
          {mergeAfter.reason ? (
            <p className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
              {mergeAfter.reason}
            </p>
          ) : null}
          <p className="wrap-anywhere text-caption leading-relaxed text-muted-foreground">
            {mergeAfter.setBy ? `Set by ${formatVibeActor(mergeAfter.setBy, "you")}. ` : null}
            {broken
              ? "Retry merge goes on without it."
              : over
                ? "It merges by itself once nothing else holds the board."
                : `${staged ? "" : "Its work and review carry on. "}${
                    mergesByItself
                      ? "Once the hold ends, it merges by itself."
                      : "Once the hold ends, it waits in Staged for your approval."
                  }`}
          </p>
        </div>
      </div>
      {onEdit || onLift || onMergeAnyway ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {onEdit ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={(event) => onEdit(event.currentTarget)}
            >
              Change
            </Button>
          ) : null}
          {onLift && canLiftVibeMergeHold(item) ? (
            <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onLift}>
              Lift hold
            </Button>
          ) : null}
          {onMergeAnyway && canMergeVibeAnyway({ ...item, mergeAfter }) ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={(event) => onMergeAnyway({ itemId, title, mergeAfter }, event.currentTarget)}
            >
              Merge anyway
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

type HoldKind = VibeItemSetMergeAfterInput["condition"]["kind"];

const HOLD_KINDS: ReadonlyArray<{ readonly kind: HoldKind; readonly label: string }> = [
  { kind: "items", label: "After other tickets land" },
  { kind: "time", label: "At a date and time" },
  { kind: "release", label: "When someone releases it" },
];

/** Tickets on the board that `item` could merge after, in board order. */
export function vibeMergeAfterCandidates(
  item: Pick<VibeItem, "itemId" | "projectId">,
  items: ReadonlyArray<VibeItem>,
): ReadonlyArray<VibeItem> {
  return items.filter(
    (other) =>
      other.itemId !== item.itemId &&
      other.projectId === item.projectId &&
      !vibeItemEndsMergeWaits(other),
  );
}

/** Sets, changes or lifts a merge hold. Mount it with a `key` per ticket while it is open. */
export function VibeMergeAfterDialog({
  environmentId,
  item,
  items,
  releaseApproval,
  finalFocus,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
  /** Every ticket on the board. */
  readonly items: ReadonlyArray<VibeItem>;
  readonly releaseApproval: VibeReleaseApprovalMode;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
}) {
  const setMergeAfter = useAtomCommand(vibeEnvironment.setMergeAfter, { reportFailure: false });
  const liftMergeAfter = useAtomCommand(vibeEnvironment.liftMergeAfter, { reportFailure: false });
  const guard = usePendingActionGuard();
  const id = useId();
  const timezone = getDefaultVibeScheduleTimezone();
  const current = item.mergeAfter ?? null;
  const [kind, setKind] = useState<HoldKind>(
    () => HOLD_KINDS.find((entry) => entry.kind === current?.condition.kind)?.kind ?? "items",
  );
  const [targets, setTargets] = useState<ReadonlySet<VibeItemId>>(
    () => new Set(vibeMergeAfterWaitingTargets(current).map((target) => target.itemId)),
  );
  const [time, setTime] = useState(() =>
    current?.condition.kind === "time"
      ? utcIsoToLocalDateTimeInput(current.condition.at, timezone)
      : "",
  );
  const [reason, setReason] = useState(current?.reason ?? "");
  const [mergeWhenMet, setMergeWhenMet] = useState(current?.mergeWhenMet ?? false);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const candidates = useMemo(() => vibeMergeAfterCandidates(item, items), [item, items]);
  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? candidates.filter((candidate) => candidate.title.toLowerCase().includes(needle))
    : candidates;
  const chosen = candidates.filter((candidate) => targets.has(candidate.itemId));
  const needsApproval =
    releaseApproval === "manual" && item.releaseApprovedAt == null && !item.mergePriority;

  const condition = (): VibeItemSetMergeAfterInput["condition"] | string => {
    if (kind === "release") return { kind };
    if (kind === "time") {
      const at = localDateTimeInputToUtcIso(time, timezone);
      if (at === null) return "Pick a date and time first.";
      return Date.parse(at) <= Date.now() ? "Pick a time in the future." : { kind, at };
    }
    if (chosen.length === 0) return "Choose at least one ticket.";
    if (chosen.length > VIBE_MERGE_AFTER_MAX_TARGETS) {
      return `Choose at most ${VIBE_MERGE_AFTER_MAX_TARGETS} tickets.`;
    }
    return { kind, itemIds: chosen.map((candidate) => candidate.itemId) };
  };

  const finish = (result: Awaited<ReturnType<typeof setMergeAfter>>, fallback: string) => {
    if (result._tag !== "Failure") {
      onClose();
      return;
    }
    const failure = squashAtomCommandFailure(result);
    setError(
      failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback,
    );
    errorRef.current?.scrollIntoView({ block: "nearest" });
  };
  const save = () => {
    const next = condition();
    if (typeof next === "string") {
      setError(next);
      return;
    }
    void guard.run("save", async () => {
      setError(null);
      const trimmed = reason.trim();
      finish(
        await setMergeAfter({
          environmentId,
          input: {
            itemId: item.itemId,
            condition: next,
            ...(trimmed ? { reason: trimmed } : {}),
            ...(needsApproval ? { mergeWhenMet } : {}),
          },
        }),
        "Could not hold this merge. Check your connection and try again.",
      );
    });
  };
  const lift = () =>
    void guard.run("save", async () => {
      setError(null);
      finish(
        await liftMergeAfter({ environmentId, input: { itemId: item.itemId } }),
        "Could not lift the hold. Check your connection and try again.",
      );
    });

  const toggleTarget = (itemId: VibeItemId, checked: boolean) => {
    const next = new Set(targets);
    if (checked) next.add(itemId);
    else next.delete(itemId);
    setTargets(next);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !guard.hasAnyPending) onClose();
      }}
    >
      <DialogPopup
        data-testid="vibe-merge-after-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <DialogHeader>
          <DialogTitle className="text-base leading-snug">
            {current ? "Change merge hold" : "Merge after…"}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            Hold the merge of <span className="font-medium text-foreground">“{item.title}”</span>.
            {item.status === "merging"
              ? " The merge under way stops, and the ticket goes back to Staged."
              : item.status === "ready-to-release"
                ? " It waits in Staged without using an agent slot."
                : " Its work and review carry on. Once only the merge is left, it waits without using an agent slot."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
        >
          <DialogPanel className="flex flex-col gap-4">
            <RadioGroup
              aria-label="When it merges"
              className="gap-2"
              value={kind}
              disabled={guard.hasAnyPending}
              onValueChange={(value) => {
                setKind(value as HoldKind);
                setError(null);
              }}
            >
              {HOLD_KINDS.map((entry) => (
                <label
                  key={entry.kind}
                  className="flex w-fit max-w-full items-center gap-2 py-0.5 text-xs text-foreground"
                >
                  <Radio value={entry.kind} />
                  {entry.label}
                </label>
              ))}
            </RadioGroup>

            {kind === "items" ? (
              candidates.length === 0 ? (
                <p className={VIBE_FIELD_HELPER_CLASS}>
                  There is no other open ticket on this board to wait for.
                </p>
              ) : (
                <div className="flex min-w-0 flex-col gap-1.5">
                  <span id={`${id}-targets`} className={VIBE_FIELD_LABEL_CLASS}>
                    Tickets{chosen.length > 0 ? ` (${chosen.length} chosen)` : ""}
                  </span>
                  {candidates.length > 6 ? (
                    <Input
                      size="sm"
                      type="search"
                      aria-label="Filter tickets"
                      placeholder="Filter tickets"
                      value={filter}
                      onChange={(event) => setFilter(event.target.value)}
                      className={VIBE_COMPACT_INPUT_CLASS}
                      inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                    />
                  ) : null}
                  <div
                    role="group"
                    aria-labelledby={`${id}-targets`}
                    className="flex max-h-52 min-w-0 flex-col overflow-x-hidden overflow-y-auto rounded-lg border border-border/75 p-1"
                  >
                    {shown.map((candidate) => (
                      <label
                        key={candidate.itemId}
                        className="flex min-w-0 shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/60"
                      >
                        <Checkbox
                          className="max-md:after:-inset-1 pointer-coarse:after:-inset-1"
                          checked={targets.has(candidate.itemId)}
                          disabled={guard.hasAnyPending}
                          onCheckedChange={(checked) =>
                            toggleTarget(candidate.itemId, checked === true)
                          }
                        />
                        <span className="min-w-0 flex-1 wrap-anywhere leading-snug text-foreground">
                          {candidate.title}
                        </span>
                        <span className="shrink-0 text-caption leading-snug text-muted-foreground">
                          {formatVibeItemStatusLabel(candidate.status)}
                        </span>
                      </label>
                    ))}
                    {shown.length === 0 ? (
                      <p className={cn(VIBE_FIELD_HELPER_CLASS, "px-2 py-1.5")}>
                        No ticket matches “{filter.trim()}”.
                      </p>
                    ) : null}
                  </div>
                </div>
              )
            ) : null}

            {kind === "time" ? (
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={`${id}-time`} className={VIBE_FIELD_LABEL_CLASS}>
                  Not before
                </label>
                <input
                  id={`${id}-time`}
                  type="datetime-local"
                  value={time}
                  disabled={guard.hasAnyPending}
                  aria-describedby={`${id}-time-help`}
                  onChange={(event) => setTime(event.target.value)}
                  className={cn(VIBE_NATIVE_COMPACT_INPUT_CLASS, "w-full")}
                />
                <p id={`${id}-time-help`} className={VIBE_FIELD_HELPER_CLASS}>
                  Your time zone, {timezone.replaceAll("_", " ")}. A time that passes while Solla
                  Code is closed still counts.
                </p>
              </div>
            ) : null}

            {kind === "release" ? (
              <p className={VIBE_FIELD_HELPER_CLASS}>
                It stays held until you, or a chat that manages this board, lifts the hold.
              </p>
            ) : null}

            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${id}-reason`} className={VIBE_FIELD_LABEL_CLASS}>
                Reason (optional)
              </label>
              <Input
                id={`${id}-reason`}
                size="sm"
                value={reason}
                maxLength={VIBE_MERGE_WAIT_REASON_MAX_LENGTH}
                placeholder="Needs the new field"
                disabled={guard.hasAnyPending}
                onChange={(event) => setReason(event.target.value)}
                className={VIBE_COMPACT_INPUT_CLASS}
                inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
              />
            </div>

            {needsApproval ? (
              <label className="flex items-start gap-2 text-xs text-foreground">
                <Checkbox
                  checked={mergeWhenMet}
                  disabled={guard.hasAnyPending}
                  aria-describedby={`${id}-approve-help`}
                  onCheckedChange={(checked) => setMergeWhenMet(checked === true)}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="leading-snug">Merge by itself when the hold ends</span>
                  <span id={`${id}-approve-help`} className={VIBE_FIELD_HELPER_CLASS}>
                    This approves the release now. Otherwise it waits in Staged for your approval.
                  </span>
                </span>
              </label>
            ) : null}

            <p
              ref={errorRef}
              role="alert"
              className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}
            >
              {error}
            </p>
          </DialogPanel>
          <DialogFooter>
            {canLiftVibeMergeHold(item) ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="sm:me-auto"
                disabled={guard.hasAnyPending}
                onClick={lift}
              >
                Lift hold
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={guard.hasAnyPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={guard.hasAnyPending}>
              {current ? "Save" : "Hold merge"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Asks before a held ticket is merged without waiting, showing why it was held. Mount it while it
 * is open. It confirms the hold it shows: when that one is replaced meanwhile, nobody can merge
 * before they have seen the new one.
 */
export function VibeMergeAnywayDialog({
  environmentId,
  held,
  live,
  boardPaused,
  blockerTitle,
  finalFocus,
  onClose,
  onSettled,
}: {
  readonly environmentId: EnvironmentId;
  /** The ticket and its hold as they were when this was opened. */
  readonly held: VibeMergeHeldItem;
  /** The same ticket now, from the board. */
  readonly live: VibeItem | undefined;
  readonly boardPaused: boolean;
  /** The priority ticket that holds the board, if there is one. */
  readonly blockerTitle?: string | undefined;
  readonly finalFocus?: (() => HTMLElement | null) | undefined;
  readonly onClose: () => void;
  /** Runs after the server answered, whether it merged or refused. */
  readonly onSettled?: (() => void) | undefined;
}) {
  const mergeAnyway = useAtomCommand(vibeEnvironment.mergeAnyway, { reportFailure: false });
  const { timestampFormat } = useClientSettings();
  const guard = usePendingActionGuard();
  const [shown, setShown] = useState(held.mergeAfter);
  const [error, setError] = useState<string | null>(null);
  const pending = guard.hasAnyPending;

  const liveHold = live?.mergeAfter && isVibeMergeHeld(live) ? live.mergeAfter : null;
  const ended = live !== undefined && liveHold === null;
  const replacement = liveHold !== null && liveHold.setAt !== shown.setAt ? liveHold : null;
  const latestReplacement = useLatestRef(replacement);

  const showReplacement = (next: VibeMergeAfter) => {
    setShown(next);
    setError(null);
  };
  const confirm = () =>
    void guard.run("merge", async () => {
      setError(null);
      const result = await mergeAnyway({
        environmentId,
        input: { itemId: held.itemId, expectedSetAt: shown.setAt },
      });
      onSettled?.();
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        if (latestReplacement.current) setShown(latestReplacement.current);
        setError(
          failure instanceof Error && failure.message.trim().length > 0
            ? failure.message
            : "Could not merge this ticket. Check your connection and try again.",
        );
        return;
      }
      onClose();
      toastManager.add({
        type: "success",
        title:
          result.value.status === "ready-to-release"
            ? `Approved "${held.title}"`
            : `Merging "${held.title}"`,
        description:
          result.value.status === "ready-to-release"
            ? "It merges by itself as soon as the board lets it."
            : "It goes through its normal release check first.",
      });
    });

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !guard.hasAnyPending) onClose();
      }}
    >
      <AlertDialogPopup
        data-testid="vibe-merge-anyway-dialog"
        className="sm:max-w-md"
        {...(finalFocus ? { finalFocus: () => finalFocus() ?? true } : {})}
      >
        <AlertDialogHeader className="pb-3">
          <AlertDialogTitle className="text-base leading-snug">
            Merge without waiting?
          </AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere text-sm leading-relaxed">
            <span className="font-medium text-foreground">{held.title}</span>{" "}
            {ended
              ? "was held, but its hold has ended."
              : describeVibeHoldReason(shown, timestampFormat)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2 overflow-y-auto px-6 pb-5 text-xs leading-relaxed text-muted-foreground">
          <p>
            This approves its release. The normal release check still runs, and a failed check or a
            conflict stops the merge.
          </p>
          {boardPaused ? (
            <p>The board is paused, so it merges once the board runs again.</p>
          ) : blockerTitle !== undefined ? (
            <p className="wrap-anywhere">
              {blockerTitle} holds the board, so it merges after that ticket.
            </p>
          ) : null}
          <p role="alert" className={cn(VIBE_FIELD_ERROR_CLASS, "wrap-anywhere empty:hidden")}>
            {error ??
              (replacement
                ? "This hold was changed while you were reading. See what it waits for now before you merge."
                : null)}
          </p>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose
            render={<Button type="button" size="sm" variant="outline" />}
            disabled={pending}
          >
            Cancel
          </AlertDialogClose>
          <Button
            type="button"
            size="sm"
            disabled={pending}
            onClick={(event) => {
              // The second click of a double click must not confirm what the first one revealed.
              if (event.detail > 1) return;
              if (replacement) showReplacement(replacement);
              else confirm();
            }}
          >
            {replacement ? "Show new hold" : pending ? "Merging…" : "Merge anyway"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
