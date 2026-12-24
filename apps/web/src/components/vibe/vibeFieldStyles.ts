/**
 * Shared, compact field styling tokens for Vibe controls, forms, and dialogs.
 *
 * Keeps single-line inputs, numeric controls, selects, inline editors, and
 * long-form textareas visually consistent across narrow and wide layouts
 * without inflating compact desktop fields or clipping placeholders.
 */

export const VIBE_FIELD_LABEL_CLASS =
  "text-caption font-medium leading-4 text-muted-foreground select-none";

export const VIBE_FIELD_HELPER_CLASS = "text-caption leading-relaxed text-muted-foreground";

export const VIBE_FIELD_ERROR_CLASS = "text-caption leading-snug text-destructive";

/** Compact single-line wrapper class for `<Input size="sm" />` in Vibe toolbars, settings, and forms. */
export const VIBE_COMPACT_INPUT_CLASS =
  "border-input/80 bg-background/90 text-base sm:text-xs pointer-coarse:text-base shadow-xs/4 dark:bg-input/32";

/** Inner `<input>` override ensuring clean 28px–30px desktop height, crisp placeholder alignment, and no clipping. */
export const VIBE_COMPACT_INPUT_INNER_CLASS =
  "h-8 sm:h-7.5 px-2.5 text-xs leading-5 placeholder:text-muted-foreground/75";

/** Compact numeric field (slots, counts, minutes) with tabular digits and centered alignment. */
export const VIBE_NUMERIC_INPUT_CLASS =
  "w-16 shrink-0 border-input/80 bg-background/90 text-xs shadow-xs/4 dark:bg-input/32";

export const VIBE_NUMERIC_INPUT_INNER_CLASS =
  "h-8 sm:h-7.5 px-1.5 text-center font-mono text-xs tabular-nums leading-5";

/** Compact native `<select>` aligned with `VIBE_COMPACT_INPUT_CLASS`. */
export const VIBE_SELECT_CLASS =
  "h-8 sm:h-7.5 rounded-lg border border-input/80 bg-background/90 px-2.5 text-xs text-foreground shadow-xs/4 outline-none transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-input/32";

/** Compact inline `<input>` (plain HTML input, e.g. date/time or small inline tag edit). */
export const VIBE_NATIVE_COMPACT_INPUT_CLASS =
  "h-8 sm:h-7.5 min-w-0 rounded-lg border border-input/80 bg-background/90 px-2.5 text-xs text-foreground shadow-xs/4 outline-none transition-colors placeholder:text-muted-foreground/75 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-input/32";

/** Shared inner class for compact `<Textarea textareaClassName={VIBE_TEXTAREA_CLASS} />` editors so they align cleanly without double borders. */
export const VIBE_TEXTAREA_CLASS =
  "text-xs leading-relaxed placeholder:text-muted-foreground/75 sm:max-md:text-base pointer-coarse:text-[length:max(1rem,1em)]";

/** Shared inner class for long-form `<Textarea />` editors (ticket descriptions, briefs, deploy prompts), keeping comfortable min-height even under CSS `field-sizing: content`. */
export const VIBE_LONG_FORM_TEXTAREA_INNER_CLASS =
  "min-h-28 max-sm:min-h-28 text-xs leading-relaxed placeholder:text-muted-foreground/75 sm:max-md:text-base pointer-coarse:text-[length:max(1rem,1em)]";

/** Compact short-form native `<textarea>` (notes, steering prompts, JSON commands). */
export const VIBE_COMPACT_TEXTAREA_CLASS =
  "w-full min-w-0 resize-y rounded-lg border border-input/80 bg-background/90 px-2.5 py-1.5 text-xs leading-5 text-foreground shadow-xs/4 outline-none transition-colors placeholder:text-muted-foreground/75 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-input/32";

/** Long-form comfortable textarea (item descriptions, Auto/Queue request composer, deploy instructions). */
export const VIBE_LONG_TEXTAREA_CLASS =
  "w-full min-w-0 resize-y rounded-lg border border-input/80 bg-background/90 px-3 py-2 text-sm leading-relaxed text-foreground shadow-xs/4 outline-none transition-colors placeholder:text-muted-foreground/75 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-input/32";
