export interface MobileTextSelection {
  readonly start: number;
  readonly end: number;
}

export interface MobileUndoState {
  readonly undoStack: ReadonlyArray<string>;
  readonly redoStack: ReadonlyArray<string>;
}

export interface MobileCodeQuickSnippet {
  readonly label: string;
  readonly insert: string;
  readonly accessibilityLabel: string;
}

const MAX_UNDO_HISTORY = 60;
export const UNDO_COALESCE_WINDOW_MS = 900;

export const MOBILE_CODE_QUICK_SNIPPETS: ReadonlyArray<MobileCodeQuickSnippet> = [
  { label: "Tab", insert: "  ", accessibilityLabel: "Insert indentation" },
  { label: "{", insert: "{", accessibilityLabel: "Insert opening brace" },
  { label: "}", insert: "}", accessibilityLabel: "Insert closing brace" },
  { label: "(", insert: "(", accessibilityLabel: "Insert opening parenthesis" },
  { label: ")", insert: ")", accessibilityLabel: "Insert closing parenthesis" },
  { label: "[", insert: "[", accessibilityLabel: "Insert opening bracket" },
  { label: "]", insert: "]", accessibilityLabel: "Insert closing bracket" },
  { label: "=>", insert: " => ", accessibilityLabel: "Insert arrow operator" },
  { label: ";", insert: ";", accessibilityLabel: "Insert semicolon" },
  { label: ":", insert: ":", accessibilityLabel: "Insert colon" },
  { label: '"', insert: '"', accessibilityLabel: "Insert double quote" },
  { label: "'", insert: "'", accessibilityLabel: "Insert single quote" },
  { label: "`", insert: "`", accessibilityLabel: "Insert backtick" },
  { label: "/", insert: "/", accessibilityLabel: "Insert slash" },
  { label: "_", insert: "_", accessibilityLabel: "Insert underscore" },
  { label: "=", insert: "=", accessibilityLabel: "Insert equals sign" },
];

export const EMPTY_MOBILE_UNDO_STATE: MobileUndoState = {
  undoStack: [],
  redoStack: [],
};

/**
 * Records an undo checkpoint, coalescing continuous rapid typing inside
 * `UNDO_COALESCE_WINDOW_MS` so multi-character bursts undo cleanly as one step
 * without copying the full document on every keystroke.
 */
export function pushMobileUndoSnapshot(
  state: MobileUndoState,
  previousText: string,
  options?: {
    readonly nowMs?: number;
    readonly lastPushMs?: number;
    readonly force?: boolean;
  },
): { readonly state: MobileUndoState; readonly pushed: boolean } {
  const force = options?.force === true;
  if (
    !force &&
    state.undoStack.length > 0 &&
    options?.nowMs !== undefined &&
    options?.lastPushMs !== undefined &&
    options.nowMs - options.lastPushMs < UNDO_COALESCE_WINDOW_MS
  ) {
    return {
      state: state.redoStack.length === 0 ? state : { undoStack: state.undoStack, redoStack: [] },
      pushed: false,
    };
  }
  if (state.undoStack.at(-1) === previousText) {
    return {
      state: state.redoStack.length === 0 ? state : { undoStack: state.undoStack, redoStack: [] },
      pushed: false,
    };
  }
  const nextUndo =
    state.undoStack.length >= MAX_UNDO_HISTORY
      ? [...state.undoStack.slice(state.undoStack.length - MAX_UNDO_HISTORY + 1), previousText]
      : [...state.undoStack, previousText];
  return { state: { undoStack: nextUndo, redoStack: [] }, pushed: true };
}

export function stepMobileUndo(
  state: MobileUndoState,
  currentText: string,
): { readonly text: string; readonly state: MobileUndoState } | null {
  if (state.undoStack.length === 0) return null;
  const previous = state.undoStack.at(-1)!;
  return {
    text: previous,
    state: {
      undoStack: state.undoStack.slice(0, -1),
      redoStack: [...state.redoStack, currentText],
    },
  };
}

export function stepMobileRedo(
  state: MobileUndoState,
  currentText: string,
): { readonly text: string; readonly state: MobileUndoState } | null {
  if (state.redoStack.length === 0) return null;
  const next = state.redoStack.at(-1)!;
  return {
    text: next,
    state: {
      undoStack: [...state.undoStack, currentText],
      redoStack: state.redoStack.slice(0, -1),
    },
  };
}

export function clampMobileSelection(
  text: string,
  selection: MobileTextSelection,
): MobileTextSelection {
  const max = text.length;
  const start = Math.max(0, Math.min(max, Math.min(selection.start, selection.end)));
  const end = Math.max(start, Math.min(max, Math.max(selection.start, selection.end)));
  return { start, end };
}

export function insertSnippetAtSelection(
  text: string,
  selection: MobileTextSelection,
  snippet: string,
): { readonly text: string; readonly selection: MobileTextSelection } {
  const clamped = clampMobileSelection(text, selection);
  const nextText = `${text.slice(0, clamped.start)}${snippet}${text.slice(clamped.end)}`;
  const nextCursor = clamped.start + snippet.length;
  return {
    text: nextText,
    selection: { start: nextCursor, end: nextCursor },
  };
}

export function formatComposerFileMentionAppend(
  existingText: string,
  mentionToken: string,
): string {
  const needsLeadingSpace = existingText.length > 0 && !/\s$/.test(existingText);
  return `${needsLeadingSpace ? " " : ""}${mentionToken} `;
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 1;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export function computeCursorLine(text: string, cursorOffset: number): number {
  const clamped = Math.max(0, Math.min(text.length, cursorOffset));
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function isWriteFileConflictFailure(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "failure" in cause &&
    (cause as { failure?: unknown }).failure === "file_conflict"
  );
}
