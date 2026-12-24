import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import type { EnvironmentId, ProjectId, VibeBoard, VibeItem } from "@t3tools/contracts";
import {
  VIBE_FAST_MODE_CHOICES,
  resolveVibeItemFastMode,
  vibeFastModeInheritLabel,
  vibeFastModeOverrideOf,
  type VibeFastModeChoice,
} from "@t3tools/client-runtime/state/vibe-fast-mode";
import { ZapIcon } from "lucide-react";
import { createContext, useContext, useId, useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** What fast mode changes, shown wherever the mode can be chosen. */
export const VIBE_FAST_MODE_SUMMARY =
  "Fast mode skips test runs and visual checks. The Builder delivers a direct one-shot change and the Reviewer grades it statically on every normal discipline.";

const VibeBoardFastModeContext = createContext(false);

/** Shares the board's fast-mode default with the cards and panels rendered inside it. */
export const VibeBoardFastModeProvider = VibeBoardFastModeContext.Provider;

/** The board default for fast mode, from the nearest board page. */
export const useVibeBoardFastMode = () => useContext(VibeBoardFastModeContext);

const SEGMENT_GROUP_CLASS =
  "inline-flex w-fit max-w-full flex-wrap items-center rounded-lg border border-border/80 bg-muted/40 p-0.5";
const SEGMENT_CLASS =
  "rounded-md px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50";
const SEGMENT_ACTIVE_CLASS = "bg-background text-foreground shadow-xs";
const SEGMENT_FAST_ACTIVE_CLASS = "bg-amber-500/15 text-amber-900 shadow-xs dark:text-amber-200";
const SEGMENT_IDLE_CLASS = "text-muted-foreground hover:text-foreground";

/**
 * Compact chip marking an item that runs in fast mode. Renders nothing for
 * standard items so cards stay unchanged.
 */
export function VibeFastModeBadge({
  fast,
  inherited,
  description: descriptionOverride,
  className,
}: {
  readonly fast: boolean;
  readonly inherited: boolean;
  /** Replaces the item wording, for example on a review round. */
  readonly description?: string | undefined;
  readonly className?: string | undefined;
}) {
  if (!fast) return null;
  const description =
    descriptionOverride ??
    (inherited ? "Fast mode, from the board default" : "Fast mode for this item");
  return (
    <span
      data-slot="vibe-fast-mode-badge"
      title={`${description}. ${VIBE_FAST_MODE_SUMMARY}`}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300",
        className,
      )}
    >
      <ZapIcon aria-hidden="true" className="size-2.5" />
      <span aria-hidden="true">Fast</span>
      <span className="sr-only">{description}</span>
    </span>
  );
}

/** Segmented Board default / Fast / Standard control for one item. */
export function VibeFastModePicker({
  value,
  onChange,
  board,
  disabled = false,
  labelId,
}: {
  readonly value: VibeFastModeChoice;
  readonly onChange: (choice: VibeFastModeChoice) => void;
  readonly board: Pick<VibeBoard, "fastMode"> | null | undefined;
  readonly disabled?: boolean;
  /** Id of the visible label naming this control. */
  readonly labelId: string;
}) {
  return (
    <RadioGroup
      aria-labelledby={labelId}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onChange(next as VibeFastModeChoice)}
      data-slot="vibe-fast-mode-picker"
      className={SEGMENT_GROUP_CLASS}
    >
      {VIBE_FAST_MODE_CHOICES.map((choice) => (
        <Radio.Root
          key={choice.value}
          render={<button type="button" />}
          nativeButton
          value={choice.value}
          className={cn(
            SEGMENT_CLASS,
            value !== choice.value
              ? SEGMENT_IDLE_CLASS
              : choice.value === "fast"
                ? SEGMENT_FAST_ACTIVE_CLASS
                : SEGMENT_ACTIVE_CLASS,
          )}
        >
          {choice.value === "inherit" ? vibeFastModeInheritLabel(board) : choice.label}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}

/** Board-level default for fast mode in the board settings panel. */
export function VibeBoardFastModeSetting({
  board,
  environmentId,
  projectId,
}: {
  readonly board: Pick<VibeBoard, "fastMode" | "updatedAt">;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const labelId = useId();
  const descriptionId = useId();
  const [pending, setPending] = useState<{ readonly fastMode: boolean } | null>(null);
  const [receipt, setReceipt] = useState<Pick<VibeBoard, "fastMode" | "updatedAt"> | null>(null);
  const saveTail = useRef(Promise.resolve());

  // The save response can arrive before the board subscription publishes its next snapshot.
  const saved = receipt && receipt.updatedAt >= board.updatedAt ? receipt : board;
  const fastMode = pending?.fastMode ?? saved.fastMode;

  function save(next: boolean) {
    const choice = { fastMode: next };
    setPending(choice);
    // Keep writes in input order when the user moves through the group during a save.
    saveTail.current = saveTail.current.then(async () => {
      const result = await updateBoard({ environmentId, input: { projectId, fastMode: next } });
      if (result._tag === "Success") {
        const { fastMode, updatedAt } = result.value.board;
        setReceipt({ fastMode, updatedAt });
      } else {
        toastManager.add({ type: "error", title: "Could not change the board's fast mode" });
      }
      setPending((current) => (current === choice ? null : current));
    });
  }

  return (
    <div
      data-slot="vibe-board-fast-mode-setting"
      className="flex flex-col gap-1.5 rounded-xl border border-border/65 bg-background/65 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span id={labelId} className="text-xs font-semibold text-foreground">
          Build &amp; review mode
        </span>
        <RadioGroup
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          value={fastMode ? "fast" : "standard"}
          onValueChange={(value) => save(value === "fast")}
          className={SEGMENT_GROUP_CLASS}
        >
          <Radio.Root
            render={<button type="button" />}
            nativeButton
            value="standard"
            className={cn(SEGMENT_CLASS, !fastMode ? SEGMENT_ACTIVE_CLASS : SEGMENT_IDLE_CLASS)}
          >
            Standard
          </Radio.Root>
          <Radio.Root
            render={<button type="button" />}
            nativeButton
            value="fast"
            className={cn(
              SEGMENT_CLASS,
              "inline-flex items-center gap-1",
              fastMode ? SEGMENT_FAST_ACTIVE_CLASS : SEGMENT_IDLE_CLASS,
            )}
          >
            <ZapIcon aria-hidden="true" className="size-3" />
            Fast
          </Radio.Root>
        </RadioGroup>
      </div>
      <p id={descriptionId} className="text-caption leading-snug text-muted-foreground">
        {fastMode
          ? `${VIBE_FAST_MODE_SUMMARY} Applies to new rounds of items that follow the board default.`
          : "Standard runs tests and visual checks before review passes. Items can still choose Fast on their own."}
      </p>
    </div>
  );
}

/** Item detail section for choosing the item's own build-and-review mode. */
export function VibeItemFastModeSection({
  environmentId,
  item,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly item: Pick<VibeItem, "itemId" | "fastMode" | "updatedAt">;
  readonly disabled?: boolean;
}) {
  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const board = { fastMode: useVibeBoardFastMode() };
  const labelId = useId();
  const [pending, setPending] = useState<VibeFastModeChoice | null>(null);
  const [receipt, setReceipt] = useState<Pick<VibeItem, "fastMode" | "updatedAt"> | null>(null);
  const saveTail = useRef(Promise.resolve());
  // The save response can arrive before the board subscription publishes the updated item.
  const saved = resolveVibeItemFastMode(
    receipt && receipt.updatedAt >= item.updatedAt ? receipt : item,
    board,
  );
  const choice = pending ?? saved.choice;
  const fast = resolveVibeItemFastMode({ fastMode: vibeFastModeOverrideOf(choice) }, board).fast;

  function save(next: VibeFastModeChoice) {
    setPending(next);
    // Keep writes in input order when the user moves through the group during a save.
    saveTail.current = saveTail.current.then(async () => {
      const result = await updateItem({
        environmentId,
        input: { itemId: item.itemId, fastMode: vibeFastModeOverrideOf(next) },
      });
      if (result._tag === "Success") {
        setReceipt({ fastMode: result.value.fastMode ?? null, updatedAt: result.value.updatedAt });
      } else {
        toastManager.add({ type: "error", title: "Could not change this item's mode" });
      }
      setPending((current) => (current === next ? null : current));
    });
  }

  return (
    <section data-slot="vibe-item-fast-mode-section" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <ZapIcon className="size-3 text-muted-foreground" aria-hidden="true" />
        <h3 id={labelId} className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
          Build &amp; review mode
        </h3>
      </div>
      <VibeFastModePicker
        value={choice}
        onChange={save}
        board={board}
        disabled={disabled}
        labelId={labelId}
      />
      <p className="text-caption leading-snug text-muted-foreground">
        {fast
          ? `${VIBE_FAST_MODE_SUMMARY} A review already running keeps the mode it started with.`
          : "Standard: tests and visual checks back the review before it passes."}
      </p>
    </section>
  );
}
