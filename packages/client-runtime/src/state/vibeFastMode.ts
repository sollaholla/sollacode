import type { VibeBoard, VibeItem } from "@t3tools/contracts";
import { resolveVibeFastMode } from "@t3tools/shared/vibe";

/** How an item chooses its build-and-review mode. */
export type VibeFastModeChoice = "inherit" | "fast" | "standard";

export const VIBE_FAST_MODE_CHOICES: ReadonlyArray<{
  readonly value: VibeFastModeChoice;
  readonly label: string;
}> = [
  { value: "inherit", label: "Board default" },
  { value: "fast", label: "Fast" },
  { value: "standard", label: "Standard" },
];

/** The picker value for an item's stored override (`null`/missing inherits the board). */
export const vibeFastModeChoiceOf = (override: boolean | null | undefined): VibeFastModeChoice =>
  override == null ? "inherit" : override ? "fast" : "standard";

/** The stored override for a picker value: `null` inherits the board default. */
export const vibeFastModeOverrideOf = (choice: VibeFastModeChoice): boolean | null =>
  choice === "inherit" ? null : choice === "fast";

export interface VibeItemFastModeState {
  /** Whether the item runs in fast mode right now. */
  readonly fast: boolean;
  /** True when the item follows the board default instead of its own override. */
  readonly inherited: boolean;
  readonly choice: VibeFastModeChoice;
}

/** Effective fast mode for an item, and where it comes from. */
export const resolveVibeItemFastMode = (
  item: Pick<VibeItem, "fastMode">,
  board: Pick<VibeBoard, "fastMode"> | null | undefined,
): VibeItemFastModeState => ({
  fast: resolveVibeFastMode(item, board),
  inherited: item.fastMode == null,
  choice: vibeFastModeChoiceOf(item.fastMode),
});

/** Label for the "Board default" option, naming what the board currently uses. */
export const vibeFastModeInheritLabel = (
  board: Pick<VibeBoard, "fastMode"> | null | undefined,
): string => `Board default (${board?.fastMode ? "Fast" : "Standard"})`;
