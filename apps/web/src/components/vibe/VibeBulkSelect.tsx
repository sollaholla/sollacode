import {
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  type EnvironmentId,
  type VibeBoard,
  type VibeItem,
  type VibeItemResetPreview,
  type VibeTag,
} from "@t3tools/contracts";
import {
  VIBE_FAST_MODE_CHOICES,
  vibeFastModeChoiceOf,
  vibeFastModeInheritLabel,
  vibeFastModeOverrideOf,
  type VibeFastModeChoice,
} from "@t3tools/client-runtime/state/vibe-fast-mode";
import {
  describeVibePausedRoles,
  isVibeUsagePaused,
} from "@t3tools/client-runtime/state/vibe-model-switch";
import {
  createDefaultVibeScheduleDraft,
  draftToVibeSchedule,
  type VibeScheduleDraft,
} from "@t3tools/client-runtime/state/vibe-schedule";
import {
  describeVibeUnmeasured,
  normalizeVibeHumanTags,
  resolveVibeAllowedTags,
  sumVibeWorktreeSpace,
} from "@t3tools/shared/vibe";
import {
  CheckIcon,
  ChevronDownIcon,
  ListChecksIcon,
  MinusIcon,
  PlusIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useIsomorphicLayoutEffect } from "../../hooks/useLatestRef";
import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vibeEnvironment } from "../../state/vibe";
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
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { VibeInlineTagAdder } from "./VibeInlineTagAdder";
import {
  resetDiscardLabel,
  ResetFrees,
  ResetUnsavedWorkNotes,
  ResetUnsavedWorkSummary,
} from "./VibeItemReset";
import type { VibeItemRoleModelConfig } from "./VibeItemRoleModelChip";
import { useVibeLaneSearchView } from "./VibeLaneSearch";
import { VibeScheduleEditor } from "./VibeScheduleEditor";
import {
  useVibeSwitchDraft,
  VibeSwitchModelButton,
  VibeSwitchModelFields,
} from "./VibeSwitchModelDialog";
import { VibeTicketFailures, VibeTicketTitles } from "./VibeTicketLists";
import { vibeBulkToggleId, vibeCommandFailure, type VibeBulkSelect } from "./useVibeBulkSelect";
import {
  runVibeBulk,
  ticketCount,
  vibeBulkProgressLabel,
  vibeBulkTags,
  type VibeBulkActionKind,
  type VibeBulkLane,
  type VibeBulkTagState,
} from "./vibeBulkSelection";
import { VIBE_CARD_INTERACTIVE_CONTROL_CLASS } from "./vibeCardControls";
import {
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  vibeCustomTagClassName,
} from "./vibeTags";

const LANE_LABEL: Readonly<Record<VibeBulkLane, string>> = {
  queue: "Queue",
  "needs-you": "Needs you",
  done: "Staged",
};

const barId = (lane: VibeBulkLane) => `vibe-bulk-bar-${lane}`;

/** Compact button at the left of a lane's header that starts and ends selecting in that lane. */
export function VibeBulkSelectToggle({
  bulk,
  lane,
}: {
  readonly bulk: VibeBulkSelect;
  readonly lane: VibeBulkLane;
}) {
  const active = bulk.lane === lane;
  const label = active ? "Stop selecting tickets" : `Select tickets in ${LANE_LABEL[lane]}`;
  return (
    <Button
      id={vibeBulkToggleId(lane)}
      type="button"
      size="xs"
      variant="ghost"
      aria-label={label}
      aria-pressed={active}
      aria-controls={active ? barId(lane) : undefined}
      title={label}
      disabled={bulk.progress !== null}
      className={cn(
        VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
        // Taller than the lane name beside it, and lane headers line up across the board.
        "max-[399px]:w-6 max-[399px]:px-0 md:-my-1 md:-ml-1 md:w-6 md:px-0",
        active ? "bg-primary/12 text-primary" : "text-muted-foreground hover:text-foreground",
      )}
      onClick={() => (active ? bulk.exit() : bulk.enter(lane))}
    >
      <ListChecksIcon className="size-3.5" aria-hidden="true" />
      {/* Most phones need the room for the lane's search bar beside it. */}
      <span className="max-[399px]:hidden md:hidden">Select</span>
    </Button>
  );
}

/** The value every selected ticket shares, or `undefined` when they differ. */
function sharedValue<T>(items: ReadonlyArray<VibeItem>, read: (item: VibeItem) => T) {
  const [first, ...rest] = items;
  if (first === undefined) return undefined;
  const value = read(first);
  return rest.every((item) => read(item) === value) ? value : undefined;
}

const NO_VALUE = "none";

type BulkDialog = "switch-model" | "tags" | "schedule" | "reset" | "delete";

/**
 * The bar under a lane's header while its tickets are being selected: how many are selected, the
 * ways to select more or stop, and what can be done with them. On a phone, where the whole board
 * scrolls, it stays at the top of the screen.
 */
export function VibeBulkBar({
  bulk,
  lane,
  lists,
  environmentId,
  board,
  switchModelConfig,
}: {
  readonly bulk: VibeBulkSelect;
  readonly lane: VibeBulkLane;
  /** The lane's lists of tickets, from top to bottom. Keep the array the same while they are. */
  readonly lists: ReadonlyArray<ReadonlyArray<VibeItem>>;
  readonly environmentId: EnvironmentId;
  readonly board: VibeBoard | null | undefined;
  /** Left out when the server cannot switch the role a ticket ran out of usage on. */
  readonly switchModelConfig?: VibeItemRoleModelConfig | undefined;
}) {
  const { selectedItems, laneItems, progress, failures, setSearchView } = bulk;
  const [dialog, setDialog] = useState<BulkDialog | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const busy = progress !== null;
  const count = selectedItems.length;

  const searchView = useVibeLaneSearchView(lists);
  // Before the next paint, so a ticket the search hides is never counted or acted on.
  useIsomorphicLayoutEffect(() => {
    setSearchView(searchView);
  }, [searchView, setSearchView]);
  useIsomorphicLayoutEffect(() => () => setSearchView(null), [setSearchView]);
  const allSelected = searchView
    ? searchView.found.every((itemId) => bulk.selectedIn(lane, itemId))
    : count === laneItems.length;

  // A disabled control loses the focus, so it gets it back once the run is over.
  useEffect(() => {
    if (busy || !triggerRef.current?.isConnected) return;
    if (document.activeElement === document.body) triggerRef.current.focus();
  }, [busy]);

  const returnFocus = () =>
    triggerRef.current?.isConnected
      ? triggerRef.current
      : document.getElementById(vibeBulkToggleId(lane));

  const eligibleCount = (kind: VibeBulkActionKind) => bulk.eligible(kind).length;
  /** "Requeue", or "Requeue 2 of 3" when it does not fit every selected ticket. */
  const partLabel = (label: string, kind: VibeBulkActionKind, opensDialog = false) => {
    const fits = eligibleCount(kind);
    const part = fits === 0 || fits === count ? "" : ` ${fits} of ${count}`;
    return `${label}${part}${opensDialog ? "…" : ""}`;
  };
  const openDialog = (next: BulkDialog, trigger?: HTMLElement) => {
    if (trigger) triggerRef.current = trigger;
    setDialog(next);
  };

  const menu = (label: string, children: ReactNode) => (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
            onClick={(event) => {
              triggerRef.current = event.currentTarget;
            }}
          />
        }
      >
        {label}
        <ChevronDownIcon className="size-2.5 opacity-75" aria-hidden="true" />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" className="min-w-40">
        {children}
      </MenuPopup>
    </Menu>
  );
  const action = (
    label: string,
    onClick: (trigger: HTMLElement) => void,
    options?: { readonly unavailable?: string | undefined; readonly className?: string },
  ) => (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={busy || options?.unavailable !== undefined}
      title={options?.unavailable}
      className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, options?.className)}
      onClick={(event) => {
        triggerRef.current = event.currentTarget;
        onClick(event.currentTarget);
      }}
    >
      {label}
    </Button>
  );

  const actions = (
    <>
      {lane === "queue"
        ? menu(
            "Move",
            <>
              <MenuItem onClick={() => void bulk.run({ kind: "move", to: "top" })}>To top</MenuItem>
              <MenuItem onClick={() => void bulk.run({ kind: "move", to: "bottom" })}>
                To bottom
              </MenuItem>
            </>,
          )
        : null}
      {lane === "needs-you" && switchModelConfig
        ? action(
            partLabel("Switch model or account", "switch-model", true),
            (trigger) => openDialog("switch-model", trigger),
            {
              unavailable:
                eligibleCount("switch-model") === 0
                  ? "None of these tickets is out of usage"
                  : undefined,
            },
          )
        : null}
      {lane === "needs-you"
        ? action(partLabel("Requeue", "requeue"), () => void bulk.run({ kind: "requeue" }), {
            unavailable:
              eligibleCount("requeue") === 0
                ? "These tickets need an answer or a retry in their details"
                : undefined,
          })
        : null}
      {menu(
        "Priority",
        <MenuRadioGroup
          value={sharedValue(selectedItems, (item) => item.priority ?? NO_VALUE) ?? ""}
          onValueChange={(value: string) =>
            void bulk.run({
              kind: "priority",
              priority: VIBE_ITEM_PRIORITIES.find((entry) => entry === value) ?? null,
            })
          }
        >
          {VIBE_ITEM_PRIORITIES.map((priority) => (
            <MenuRadioItem key={priority} value={priority} closeOnClick>
              {resolvePriorityPresentation(priority, board?.tagStyles).label}
            </MenuRadioItem>
          ))}
          <MenuSeparator />
          <MenuRadioItem value={NO_VALUE} closeOnClick>
            No priority
          </MenuRadioItem>
        </MenuRadioGroup>,
      )}
      {menu(
        "Type",
        <MenuRadioGroup
          value={sharedValue(selectedItems, (item) => item.itemType ?? NO_VALUE) ?? ""}
          onValueChange={(value: string) =>
            void bulk.run({
              kind: "type",
              itemType: VIBE_ITEM_TYPES.find((entry) => entry === value) ?? null,
            })
          }
        >
          {VIBE_ITEM_TYPES.map((itemType) => (
            <MenuRadioItem key={itemType} value={itemType} closeOnClick>
              {resolveItemTypePresentation(itemType, board?.tagStyles).label}
            </MenuRadioItem>
          ))}
          <MenuSeparator />
          <MenuRadioItem value={NO_VALUE} closeOnClick>
            No type
          </MenuRadioItem>
        </MenuRadioGroup>,
      )}
      {action("Tags…", (trigger) => openDialog("tags", trigger))}
      {lane === "done" ? null : (
        <>
          {menu(
            "Fast mode",
            <MenuRadioGroup
              value={
                sharedValue(selectedItems, (item) => vibeFastModeChoiceOf(item.fastMode)) ?? ""
              }
              onValueChange={(value: VibeFastModeChoice) =>
                void bulk.run({ kind: "fast-mode", fastMode: vibeFastModeOverrideOf(value) })
              }
            >
              {VIBE_FAST_MODE_CHOICES.map((choice) => (
                <MenuRadioItem key={choice.value} value={choice.value} closeOnClick>
                  {choice.value === "inherit" ? vibeFastModeInheritLabel(board) : choice.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>,
          )}
          {menu(
            "Skip review",
            <MenuRadioGroup
              aria-label="Skip review"
              value={
                sharedValue(selectedItems, (item) => (item.skipReview === true ? "on" : "off")) ??
                ""
              }
              onValueChange={(value: string) =>
                void bulk.run({ kind: "skip-review", on: value === "on" })
              }
            >
              <MenuRadioItem value="on" closeOnClick>
                Skip review (straight to Staged)
              </MenuRadioItem>
              <MenuRadioItem value="off" closeOnClick>
                Review normally
              </MenuRadioItem>
            </MenuRadioGroup>,
          )}
          {menu(
            "Allocation",
            <MenuRadioGroup
              aria-label="Priority resource allocation"
              value={
                sharedValue(selectedItems, (item) =>
                  item.priorityResourceAllocation === true ? "on" : "off",
                ) ?? ""
              }
              onValueChange={(value: string) =>
                void bulk.run({ kind: "priority-allocation", on: value === "on" })
              }
            >
              <MenuRadioItem value="on" closeOnClick>
                Goes first
              </MenuRadioItem>
              <MenuRadioItem value="off" closeOnClick>
                Ordinary place in line
              </MenuRadioItem>
            </MenuRadioGroup>,
          )}
          {menu(
            "Schedule",
            <>
              <MenuItem
                disabled={eligibleCount("set-schedule") === 0}
                onClick={() => openDialog("schedule")}
              >
                {partLabel("Set", "set-schedule", true)}
              </MenuItem>
              <MenuSeparator />
              {(
                [
                  ["Pause", "pause-schedule"],
                  ["Resume", "resume-schedule"],
                  ["Clear", "clear-schedule"],
                ] as const
              ).map(([label, kind]) => (
                <MenuItem
                  key={kind}
                  disabled={eligibleCount(kind) === 0}
                  onClick={() => void bulk.run({ kind })}
                >
                  {partLabel(label, kind)}
                </MenuItem>
              ))}
            </>,
          )}
        </>
      )}
      {lane === "queue"
        ? action(partLabel("Reset", "reset", true), (trigger) => openDialog("reset", trigger), {
            unavailable:
              eligibleCount("reset") === 0
                ? "None of these tickets has a worktree to reset"
                : undefined,
          })
        : null}
      {action(partLabel("Delete", "delete", true), (trigger) => openDialog("delete", trigger), {
        unavailable:
          eligibleCount("delete") === 0
            ? "These tickets are being merged, or hold a failed deploy"
            : undefined,
        className: "text-destructive-foreground hover:border-destructive/40",
      })}
    </>
  );

  return (
    <div
      id={barId(lane)}
      role="group"
      aria-label={`Selected tickets in ${LANE_LABEL[lane]}`}
      aria-busy={busy || undefined}
      data-vibe-bulk-bar={lane}
      className="flex shrink-0 flex-col gap-1.5 border-b border-border/70 bg-background px-3 py-1.5 max-md:sticky max-md:top-0 max-md:z-20 md:bg-muted/25 md:px-3.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1">
        <span
          role="status"
          className="mr-auto min-w-0 truncate text-caption font-medium tabular-nums text-foreground"
        >
          {progress ? vibeBulkProgressLabel(progress) : `${count.toLocaleString()} selected`}
        </span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy || allSelected}
          className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "px-1.5")}
          onClick={bulk.selectAll}
        >
          Select all
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy || count === 0}
          className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "px-1.5")}
          onClick={bulk.clear}
        >
          Clear
        </Button>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={busy}
          className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
          onClick={() => {
            document.getElementById(vibeBulkToggleId(lane))?.focus();
            bulk.exit();
          }}
        >
          Done
        </Button>
      </div>
      {/* As tall as one row of actions, so the first tap does not push the cards away. */}
      {count === 0 && !busy ? (
        <p className="flex min-h-6 items-center text-caption leading-snug text-muted-foreground">
          <span>
            <span className="pointer-coarse:hidden">Click tickets to select them. </span>
            <span className="hidden pointer-coarse:inline">Tap tickets to select them.</span>
            <span className="pointer-coarse:hidden">Shift-click for a range.</span>
          </span>
        </p>
      ) : (
        <div
          role="toolbar"
          aria-label="Change the selected tickets"
          data-slot="vibe-bulk-actions"
          className="flex min-w-0 items-center gap-1 max-md:-mx-3 max-md:-my-1 max-md:py-1 max-md:flex-nowrap max-md:overflow-x-auto max-md:overflow-y-hidden max-md:overscroll-x-contain max-md:px-3 max-md:[scrollbar-width:none] md:flex-wrap max-md:[&::-webkit-scrollbar]:hidden"
        >
          {actions}
        </div>
      )}
      {failures.length > 0 ? (
        <div
          role="alert"
          data-slot="vibe-bulk-failures"
          className="flex items-start gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 py-1.5 pr-1 pl-2.5 text-caption leading-snug text-destructive-foreground"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              {ticketCount(failures.length)} failed and {failures.length === 1 ? "is" : "are"} still
              selected
            </p>
            <VibeTicketFailures failures={failures} />
          </div>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss"
            className="size-5 sm:size-5"
            onClick={bulk.dismissFailures}
          >
            <XIcon className="size-3" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      {switchModelConfig ? (
        <Dialog
          open={dialog === "switch-model"}
          onOpenChange={(open) => setDialog(open ? "switch-model" : null)}
        >
          <DialogPopup className="max-w-lg" finalFocus={returnFocus}>
            <BulkSwitchModelForm
              bulk={bulk}
              config={switchModelConfig}
              onDone={() => setDialog(null)}
            />
          </DialogPopup>
        </Dialog>
      ) : null}
      <Dialog open={dialog === "tags"} onOpenChange={(open) => setDialog(open ? "tags" : null)}>
        <DialogPopup className="max-w-md" finalFocus={returnFocus}>
          <BulkTagsForm bulk={bulk} board={board} onDone={() => setDialog(null)} />
        </DialogPopup>
      </Dialog>
      <Dialog
        open={dialog === "schedule"}
        onOpenChange={(open) => setDialog(open ? "schedule" : null)}
      >
        <DialogPopup className="max-w-md" finalFocus={returnFocus}>
          <BulkScheduleForm bulk={bulk} onDone={() => setDialog(null)} />
        </DialogPopup>
      </Dialog>
      <AlertDialog
        open={dialog === "reset"}
        onOpenChange={(open) => setDialog(open ? "reset" : null)}
      >
        <AlertDialogPopup data-testid="vibe-bulk-reset-dialog" finalFocus={returnFocus}>
          <BulkResetForm bulk={bulk} environmentId={environmentId} onDone={() => setDialog(null)} />
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={dialog === "delete"}
        onOpenChange={(open) => setDialog(open ? "delete" : null)}
      >
        <AlertDialogPopup finalFocus={returnFocus}>
          <BulkDeleteForm bulk={bulk} onDone={() => setDialog(null)} />
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

interface BulkFormProps {
  readonly bulk: VibeBulkSelect;
  readonly onDone: () => void;
}

/** One account and model for every selected ticket that ran out of usage. */
function BulkSwitchModelForm({
  bulk,
  config,
  onDone,
}: BulkFormProps & { readonly config: VibeItemRoleModelConfig }) {
  const { selectedItems } = bulk;
  const targets = useMemo(() => selectedItems.filter(isVibeUsagePaused), [selectedItems]);
  const leftAlone = selectedItems.length - targets.length;
  const draft = useVibeSwitchDraft(config, targets);
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">
          Switch {ticketCount(targets.length)} to another model or account
        </DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          {targets.length === 0
            ? "None of the selected tickets is out of usage any more."
            : `Out of usage: ${describeVibePausedRoles(targets)}. Only that role changes on each ticket, and they go on as slots allow.`}
          {leftAlone > 0 && targets.length > 0
            ? ` ${ticketCount(leftAlone)} of your selection ${leftAlone === 1 ? "is" : "are"} not out of usage and ${leftAlone === 1 ? "stays as it is" : "stay as they are"}.`
            : ""}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3">
        <VibeSwitchModelFields draft={draft} disabled={targets.length === 0} />
        {targets.length > 0 ? <VibeTicketTitles items={targets} /> : null}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <VibeSwitchModelButton
          draft={draft}
          label={`Switch ${ticketCount(targets.length)}`}
          disabled={targets.length === 0}
          onClick={() => {
            onDone();
            void bulk.run({
              kind: "switch-model",
              modelSelection: draft.selection,
              label: draft.label,
            });
          }}
        />
      </DialogFooter>
    </>
  );
}

const TAG_STATE_LABEL: Readonly<Record<VibeBulkTagState, "true" | "mixed" | "false">> = {
  all: "true",
  some: "mixed",
  none: "false",
};

/** Tags across the selected tickets. Nothing changes until Apply, and mixed tags stay mixed. */
function BulkTagsForm({
  bulk,
  board,
  onDone,
}: BulkFormProps & { readonly board: VibeBoard | null | undefined }) {
  const { selectedItems } = bulk;
  const [draft, setDraft] = useState<ReadonlyMap<string, "add" | "remove">>(() => new Map());
  const [created, setCreated] = useState<ReadonlyArray<VibeTag>>([]);
  const allowedTags = useMemo(() => resolveVibeAllowedTags(board?.allowedTags), [board]);
  const tags = useMemo(
    () => vibeBulkTags(selectedItems, [...allowedTags, ...created]),
    [allowedTags, created, selectedItems],
  );
  const changed = (change: "add" | "remove") =>
    tags.filter(({ tag }) => draft.get(tag.toLowerCase()) === change).map(({ tag }) => tag);
  const add = changed("add");
  const remove = changed("remove");

  const setChange = (tag: string, change: "add" | "remove" | undefined) =>
    setDraft((current) => {
      const next = new Map(current);
      if (change === undefined) next.delete(tag.toLowerCase());
      else next.set(tag.toLowerCase(), change);
      return next;
    });
  /** The state a press goes to. A mixed tag passes through both changes and back to untouched. */
  const cycle = (tag: string, state: VibeBulkTagState) => {
    const change = draft.get(tag.toLowerCase());
    if (state === "some") {
      setChange(tag, change === undefined ? "add" : change === "add" ? "remove" : undefined);
    } else {
      setChange(tag, change === undefined ? (state === "all" ? "remove" : "add") : undefined);
    }
  };
  const addNew = (raw: string) => {
    const [tag] = normalizeVibeHumanTags([raw], board?.allowedTags);
    if (tag === undefined) return;
    const known = tags.find((entry) => entry.tag.toLowerCase() === tag.toLowerCase());
    if (!known) setCreated((current) => [...current, tag]);
    setChange(tag, known?.state === "all" ? undefined : "add");
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Tags on {ticketCount(selectedItems.length)}</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          A check adds the tag to every selected ticket. A dash means only some have it, and they
          stay as they are.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-3">
        <div role="group" aria-label="Tags" className="flex flex-wrap items-center gap-1.5">
          {tags.map(({ tag, state, count }) => {
            const change = draft.get(tag.toLowerCase());
            const shown: VibeBulkTagState =
              change === "add" ? "all" : change === "remove" ? "none" : state;
            return (
              <button
                key={tag.toLowerCase()}
                type="button"
                role="checkbox"
                aria-checked={TAG_STATE_LABEL[shown]}
                title={`On ${count} of ${ticketCount(selectedItems.length)}`}
                onClick={() => cycle(tag, state)}
                className={cn(
                  "inline-flex h-6 min-w-0 max-w-full items-center gap-1 rounded-full border px-2 text-caption leading-none font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  shown === "none"
                    ? "border-dashed border-border bg-background/60 text-muted-foreground hover:text-foreground"
                    : vibeCustomTagClassName(tag, board?.tagStyles),
                )}
              >
                {shown === "all" ? (
                  <CheckIcon className="size-3 shrink-0" aria-hidden="true" />
                ) : shown === "some" ? (
                  <MinusIcon className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <PlusIcon className="size-3 shrink-0 opacity-60" aria-hidden="true" />
                )}
                <span className="min-w-0 truncate">{tag}</span>
              </button>
            );
          })}
          <VibeInlineTagAdder
            pillSize="sm"
            inputAriaLabel="New tag"
            triggerAriaLabel="Add another tag"
            onAddTag={addNew}
          />
        </div>
        <p role="status" className="min-h-8 wrap-anywhere text-caption text-muted-foreground">
          {[
            add.length > 0 ? `Adds ${add.join(", ")}.` : null,
            remove.length > 0 ? `Removes ${remove.join(", ")}.` : null,
          ]
            .filter((part) => part !== null)
            .join(" ") || "No changes yet."}
        </p>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button
          type="button"
          disabled={selectedItems.length === 0 || add.length + remove.length === 0}
          onClick={() => {
            onDone();
            void bulk.run({ kind: "tags", add, remove });
          }}
        >
          Apply to {ticketCount(selectedItems.length)}
        </Button>
      </DialogFooter>
    </>
  );
}

function BulkScheduleForm({ bulk, onDone }: BulkFormProps) {
  const targets = bulk.eligible("set-schedule");
  const [draft, setDraft] = useState<VibeScheduleDraft>(() => ({
    ...createDefaultVibeScheduleDraft(Date.now()),
    mode: "once",
  }));
  const [error, setError] = useState<string | null>(null);
  const scheduled = targets.filter((item) => item.schedule != null).length;
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Schedule {ticketCount(targets.length)}</DialogTitle>
        <DialogDescription className="text-xs leading-relaxed">
          Every selected ticket gets this schedule.
          {scheduled > 0
            ? ` It replaces the one ${ticketCount(scheduled)} already ${scheduled === 1 ? "has" : "have"}.`
            : ""}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-2">
        <VibeScheduleEditor
          draft={draft}
          onChange={(next) => {
            setDraft(next);
            setError(null);
          }}
          allowNoneMode={false}
          compact
        />
        {error ? (
          <p role="alert" className="text-caption text-destructive">
            {error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button
          type="button"
          disabled={targets.length === 0}
          onClick={() => {
            const converted = draftToVibeSchedule(draft, new Date().toISOString());
            if (!converted.ok) return setError(converted.error);
            if (converted.schedule === null) return;
            onDone();
            void bulk.run({ kind: "set-schedule", schedule: converted.schedule });
          }}
        >
          Set schedule
        </Button>
      </DialogFooter>
    </>
  );
}

function BulkDeleteForm({ bulk, onDone }: BulkFormProps) {
  const targets = bulk.eligible("delete");
  const leftAlone = bulk.selectedItems.length - targets.length;
  const withWorktree = targets.filter((item) => item.worktreePath !== null);
  const kept = withWorktree.filter((item) => item.keepWorktree === true).length;
  const removed = withWorktree.length - kept;
  return (
    <>
      <AlertDialogHeader className="pb-3">
        <AlertDialogTitle>Delete {ticketCount(targets.length)}?</AlertDialogTitle>
        <AlertDialogDescription>
          {targets.length === 1 ? "It is" : "They are"} removed from the board for good.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div className="space-y-3 overflow-y-auto px-6 pb-5 text-sm leading-relaxed">
        <VibeTicketTitles items={targets} />
        {removed > 0 ? (
          <p className="flex items-start gap-2">
            <TriangleAlertIcon
              className="mt-1 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
              aria-hidden="true"
            />
            <span>
              {removed}{" "}
              {removed === 1 ? "worktree and its branch are" : "worktrees and their branches are"}{" "}
              removed too, including commits that never merged.
            </span>
          </p>
        ) : null}
        {kept > 0 ? (
          <p>
            {kept}{" "}
            {kept === 1 ? "worktree you chose to keep stays" : "worktrees you chose to keep stay"}{" "}
            on disk.
          </p>
        ) : null}
        {leftAlone > 0 ? (
          <p className="text-muted-foreground">
            {ticketCount(leftAlone)} of your selection {leftAlone === 1 ? "is" : "are"} being merged
            or {leftAlone === 1 ? "holds" : "hold"} a failed deploy, so{" "}
            {leftAlone === 1 ? "it stays" : "they stay"}.
          </p>
        ) : null}
      </div>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button type="button" variant="outline" />}>
          Cancel
        </AlertDialogClose>
        <Button
          type="button"
          variant="destructive"
          disabled={targets.length === 0}
          onClick={() => {
            onDone();
            void bulk.run({ kind: "delete" }, targets);
          }}
        >
          <Trash2Icon className="size-3.5" aria-hidden="true" />
          Delete {ticketCount(targets.length)}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

interface ResetCheck {
  readonly ready: ReadonlyArray<{
    readonly item: VibeItem;
    readonly preview: VibeItemResetPreview;
  }>;
  readonly refused: ReadonlyArray<{ readonly item: VibeItem; readonly message: string }>;
}

function BulkResetForm({
  bulk,
  environmentId,
  onDone,
}: BulkFormProps & { readonly environmentId: EnvironmentId }) {
  const previewItemReset = useAtomCommand(vibeEnvironment.previewItemReset, {
    reportFailure: false,
  });
  // Settled when the dialog opens: what the person confirms is what was checked.
  const [targets] = useState(() => bulk.eligible("reset"));
  const [leftAlone] = useState(() => bulk.selectedItems.length - targets.length);
  const [checked, setChecked] = useState(0);
  const [check, setCheck] = useState<ResetCheck | null>(null);

  useEffect(() => {
    let current = true;
    const previews = new Map<VibeItem, VibeItemResetPreview>();
    void runVibeBulk({
      items: targets,
      concurrency: 3,
      run: async (item) => {
        const result = await previewItemReset({ environmentId, input: { itemId: item.itemId } });
        if (result._tag === "Success") {
          if (result.value.refusal !== null) return result.value.refusal;
          previews.set(item, result.value);
        }
        return vibeCommandFailure(result, "Could not check the worktree.");
      },
      onSettled: (settled) => {
        if (current) setChecked(settled);
      },
    }).then((refused) => {
      if (!current) return;
      setCheck({
        ready: targets.flatMap((item) => {
          const preview = previews.get(item);
          return preview ? [{ item, preview }] : [];
        }),
        refused,
      });
    });
    return () => {
      current = false;
    };
  }, [environmentId, previewItemReset, targets]);

  const ready = check?.ready ?? [];
  const total = (read: (preview: VibeItemResetPreview) => number | null) =>
    ready.reduce((sum, { preview }) => sum + (read(preview) ?? 0), 0);
  const space = sumVibeWorktreeSpace(
    ready.map(({ preview }) => ({
      bytes: preview.worktreeBytes,
      privateBytes: preview.worktreePrivateBytes,
    })),
  );
  const unmeasured = describeVibeUnmeasured(space.count, space.unmeasured);
  const kept = ready.filter(({ preview }) => preview.keepWorktree).length;
  const discarded = resetDiscardLabel({
    uncommittedFiles: total((preview) => preview.uncommittedFiles),
    unmergedCommits: total((preview) => preview.unmergedCommits),
  });
  const extraWorkNotes = ready.flatMap(({ item, preview }) =>
    preview.unsavedWorkNote
      ? [{ id: item.itemId, title: item.title, note: preview.unsavedWorkNote }]
      : [],
  );

  return (
    <>
      <AlertDialogHeader className="pb-3">
        <AlertDialogTitle>
          Reset {ticketCount(check === null ? targets.length : ready.length)}?
        </AlertDialogTitle>
        <AlertDialogDescription>
          They keep their place in the queue, their brief, your notes and their settings. The next
          start is a fresh checkout in a new chat.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <div
        aria-busy={check === null}
        className="min-h-32 space-y-3 overflow-y-auto px-6 pb-5 text-sm leading-relaxed"
      >
        {check === null ? (
          <p role="status" className="flex items-center gap-2 text-muted-foreground tabular-nums">
            <Spinner aria-hidden="true" className="size-3.5" />
            Checking worktrees, {checked} of {targets.length}…
          </p>
        ) : null}
        {ready.length > 0 ? (
          <>
            <VibeTicketTitles items={ready.map(({ item }) => item)} />
            {kept > 0 ? (
              <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] p-3">
                <TriangleAlertIcon
                  className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
                  aria-hidden="true"
                />
                You chose to keep {kept} of these worktrees. Reset removes{" "}
                {kept === 1 ? "it" : "them"} anyway.
              </p>
            ) : null}
            <ul className="list-disc space-y-1.5 pl-4 marker:text-muted-foreground">
              <li className="wrap-anywhere">
                {ready.length}{" "}
                {ready.length === 1
                  ? "worktree and its branch are"
                  : "worktrees and their branches are"}{" "}
                removed.
                {space.unmeasured < space.count ? (
                  <>
                    {" "}
                    <ResetFrees space={space} />
                  </>
                ) : null}
                {unmeasured === null ? null : ` ${unmeasured}`}
              </li>
              <li className="wrap-anywhere">
                <ResetUnsavedWorkSummary discarded={discarded} />
              </li>
              <li className="wrap-anywhere">
                Files Git ignores, such as .env and build output, are deleted too.
              </li>
              <li className="wrap-anywhere">Their chats are archived. You can restore them.</li>
            </ul>
            <ResetUnsavedWorkNotes items={extraWorkNotes} />
          </>
        ) : null}
        {check !== null && check.refused.length > 0 ? (
          <div
            role="alert"
            className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground"
          >
            <p className="font-medium">
              {ticketCount(check.refused.length)} cannot be reset now and{" "}
              {check.refused.length === 1 ? "stays as it is" : "stay as they are"}
            </p>
            <VibeTicketFailures
              failures={check.refused.map(({ item, message }) => ({
                itemId: item.itemId,
                title: item.title,
                message,
              }))}
            />
          </div>
        ) : null}
        {leftAlone > 0 ? (
          <p className="text-muted-foreground">
            {ticketCount(leftAlone)} of your selection {leftAlone === 1 ? "has" : "have"} no
            worktree to reset and {leftAlone === 1 ? "stays as it is" : "stay as they are"}.
          </p>
        ) : null}
      </div>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button type="button" variant="outline" />}>
          Cancel
        </AlertDialogClose>
        <Button
          type="button"
          variant="destructive"
          disabled={ready.length === 0}
          onClick={() => {
            onDone();
            void bulk.run(
              { kind: "reset" },
              ready.map(({ item }) => item),
            );
          }}
        >
          Reset {ticketCount(check === null ? targets.length : ready.length)}
        </Button>
      </AlertDialogFooter>
    </>
  );
}
