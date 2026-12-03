import { describe, expect, it } from "vite-plus/test";

import {
  clampMobileSelection,
  computeCursorLine,
  countTextLines,
  EMPTY_MOBILE_UNDO_STATE,
  formatComposerFileMentionAppend,
  insertSnippetAtSelection,
  isWriteFileConflictFailure,
  MOBILE_CODE_QUICK_SNIPPETS,
  pushMobileUndoSnapshot,
  stepMobileRedo,
  stepMobileUndo,
  UNDO_COALESCE_WINDOW_MS,
} from "./editableSourceHelpers";

describe("editableSourceHelpers", () => {
  it("supports undo and redo snapshots, coalesces rapid keystrokes, and clears redo on new edits", () => {
    let history = EMPTY_MOBILE_UNDO_STATE;
    const step1 = pushMobileUndoSnapshot(history, "const a = 1;", { nowMs: 1000, lastPushMs: 0 });
    expect(step1.pushed).toBe(true);
    history = step1.state;

    // Rapid follow-up within coalesce window does not copy full doc again
    const rapid = pushMobileUndoSnapshot(history, "const a = 12;", {
      nowMs: 1000 + UNDO_COALESCE_WINDOW_MS - 100,
      lastPushMs: 1000,
    });
    expect(rapid.pushed).toBe(false);
    expect(rapid.state.undoStack).toEqual(["const a = 1;"]);

    // After coalesce window expires, pushes new snapshot
    const step2 = pushMobileUndoSnapshot(history, "const a = 2;", {
      nowMs: 1000 + UNDO_COALESCE_WINDOW_MS + 50,
      lastPushMs: 1000,
    });
    expect(step2.pushed).toBe(true);
    history = step2.state;

    const undone1 = stepMobileUndo(history, "const a = 3;");
    expect(undone1?.text).toBe("const a = 2;");
    expect(undone1?.state.redoStack).toEqual(["const a = 3;"]);

    const redone = stepMobileRedo(undone1!.state, undone1!.text);
    expect(redone?.text).toBe("const a = 3;");

    const afterNewEdit = pushMobileUndoSnapshot(undone1!.state, undone1!.text, { force: true });
    expect(afterNewEdit.state.redoStack).toEqual([]);
  });

  it("clamps selections safely so shorter post-undo documents never exceed bounds", () => {
    expect(clampMobileSelection("short", { start: 20, end: 40 })).toEqual({ start: 5, end: 5 });
    expect(clampMobileSelection("hello", { start: 4, end: 1 })).toEqual({ start: 1, end: 4 });
  });

  it("inserts code snippets at cursor or replaces active selection cleanly", () => {
    const inserted = insertSnippetAtSelection("const fn = () ", { start: 14, end: 14 }, " => ");
    expect(inserted.text).toBe("const fn = ()  => ");
    expect(inserted.selection).toEqual({ start: 18, end: 18 });

    const replaced = insertSnippetAtSelection("let x = foo;", { start: 8, end: 11 }, "bar");
    expect(replaced.text).toBe("let x = bar;");
    expect(replaced.selection).toEqual({ start: 11, end: 11 });
  });

  it("formats file mention appends with clean leading word boundaries", () => {
    expect(formatComposerFileMentionAppend("", "@src/a.ts")).toBe("@src/a.ts ");
    expect(formatComposerFileMentionAppend("fix this", "@src/a.ts")).toBe(" @src/a.ts ");
    expect(formatComposerFileMentionAppend("fix this ", "@src/a.ts")).toBe("@src/a.ts ");
  });

  it("computes line counts and active cursor line accurately", () => {
    const src = "line 1\nline 2\nline 3";
    expect(countTextLines(src)).toBe(3);
    expect(computeCursorLine(src, 0)).toBe(1);
    expect(computeCursorLine(src, 7)).toBe(2);
    expect(computeCursorLine(src, 18)).toBe(3);
  });

  it("detects file_conflict write failures cleanly", () => {
    expect(isWriteFileConflictFailure({ failure: "file_conflict", diskMtimeMs: 123 })).toBe(true);
    expect(isWriteFileConflictFailure({ failure: "permission_denied" })).toBe(false);
    expect(isWriteFileConflictFailure(new Error("boom"))).toBe(false);
    expect(MOBILE_CODE_QUICK_SNIPPETS.some((s) => s.label === "=>")).toBe(true);
  });
});
