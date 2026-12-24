/**
 * The small text sizes `src/index.css` adds to Tailwind's own scale. That file
 * says what each one is for.
 *
 * `cn` needs the names: without them it reads `text-caption` as a text color
 * and drops it beside a real one.
 */
export const TYPE_SCALE_SIZES = ["micro", "caption", "body"] as const;

/** Uppercase label above a group of rows, cards or fields. Add color and spacing beside it. */
export const SECTION_LABEL_CLASS = "text-caption font-semibold uppercase tracking-[0.08em]";

/** Column heads of a table or a grid laid out like one. */
export const TABLE_HEAD_CLASS = "text-caption font-medium uppercase tracking-[0.08em]";
