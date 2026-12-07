import { $getRoot, $getSelection, $isRangeSelection, type LexicalEditor } from "lexical";
import { useEffect, type RefObject } from "react";

import { clampCollapsedComposerCursor } from "~/composer-logic";
import {
  COMPOSER_DICTATION_SETTLE_MS,
  COMPOSER_REPLACING_INPUT_TYPES,
  resolveComposerBeforeInput,
} from "../composerDictationSync";
import {
  $readExpandedSelectionOffsetFromEditorState,
  $readSelectionOffsetFromEditorState,
  clampExpandedCursor,
  collectTerminalContextIds,
  getSelectionRangeForExpandedComposerOffsets,
} from "./composerLexicalUtils";

export interface ComposerEditorSnapshot {
  value: string;
  cursor: number;
  expandedCursor: number;
  expandedSelectionStart?: number;
  expandedSelectionEnd?: number;
  terminalContextIds: string[];
}

export function $readLexicalComposerSnapshot(
  fallback: ComposerEditorSnapshot,
): ComposerEditorSnapshot {
  const nextValue = $getRoot().getTextContent();
  const fallbackCursor = clampCollapsedComposerCursor(nextValue, fallback.cursor);
  const nextCursor = clampCollapsedComposerCursor(
    nextValue,
    $readSelectionOffsetFromEditorState(fallbackCursor),
  );
  const fallbackExpandedCursor = clampExpandedCursor(nextValue, fallback.expandedCursor);
  const nextExpandedCursor = clampExpandedCursor(
    nextValue,
    $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
  );
  const selectionRange = getSelectionRangeForExpandedComposerOffsets($getSelection());
  const expandedSelectionStart = clampExpandedCursor(
    nextValue,
    selectionRange?.start ?? nextExpandedCursor,
  );
  const expandedSelectionEnd = clampExpandedCursor(
    nextValue,
    selectionRange?.end ?? nextExpandedCursor,
  );
  const terminalContextIds = collectTerminalContextIds($getRoot());
  return {
    value: nextValue,
    cursor: nextCursor,
    expandedCursor: nextExpandedCursor,
    expandedSelectionStart,
    expandedSelectionEnd,
    terminalContextIds,
  };
}

/**
 * Tracks IME/dictation composition windows and intercepts capture-phase
 * replacement `beforeinput` events so dictation revisions do not wipe widened
 * selections when an event carries empty replacement text.
 */
export function useLexicalComposerDictationGuard(options: {
  readonly editor: LexicalEditor;
  readonly dictationRef: RefObject<{ composing: boolean; settleUntil: number }>;
  readonly onSettle: () => void;
}): void {
  const { editor, dictationRef, onSettle } = options;

  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const endSettleWindow = () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        // Re-run the controlled sync now that the input method has let go.
        onSettle();
      }, COMPOSER_DICTATION_SETTLE_MS);
    };

    const onCompositionStart = () => {
      dictationRef.current.composing = true;
    };
    const onCompositionEnd = () => {
      dictationRef.current.composing = false;
      dictationRef.current.settleUntil = performance.now() + COMPOSER_DICTATION_SETTLE_MS;
      endSettleWindow();
    };
    // macOS delivers dictation's post-processing pass as a replacement that can
    // land just after compositionend, so it extends the window too.
    const replacingInputTypes: ReadonlySet<string> = new Set(COMPOSER_REPLACING_INPUT_TYPES);
    const onBeforeInputReplacement = (event: Event) => {
      const inputEvent = event as InputEvent;
      const inputType = inputEvent.inputType;
      if (!replacingInputTypes.has(inputType)) return;
      if (inputType === "insertReplacementText" || inputType === "insertFromComposition") {
        dictationRef.current.settleUntil = performance.now() + COMPOSER_DICTATION_SETTLE_MS;
        endSettleWindow();
      }

      // Runs in the capture phase, ahead of Lexical. By then the selection has
      // been widened to whatever the input method is revising, so an event that
      // carries no replacement text deletes that whole span and leaves its
      // spaces behind.
      const decision = resolveComposerBeforeInput({
        inputType,
        dataTransferText:
          inputEvent.dataTransfer === null ? null : inputEvent.dataTransfer.getData("text/plain"),
        data: inputEvent.data,
      });
      if (decision.kind === "allow") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (decision.kind === "block") return;
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertText(decision.text);
      });
    };

    let attached: HTMLElement | null = null;
    const detach = (element: HTMLElement | null) => {
      element?.removeEventListener("compositionstart", onCompositionStart);
      element?.removeEventListener("compositionend", onCompositionEnd);
      element?.removeEventListener("beforeinput", onBeforeInputReplacement, true);
    };
    const unregister = editor.registerRootListener((rootElement, prevRootElement) => {
      detach(prevRootElement);
      rootElement?.addEventListener("compositionstart", onCompositionStart);
      rootElement?.addEventListener("compositionend", onCompositionEnd);
      rootElement?.addEventListener("beforeinput", onBeforeInputReplacement, true);
      attached = rootElement;
    });
    return () => {
      detach(attached);
      if (settleTimer !== null) clearTimeout(settleTimer);
      dictationRef.current = { composing: false, settleUntil: 0 };
      unregister();
    };
  }, [dictationRef, editor, onSettle]);
}
