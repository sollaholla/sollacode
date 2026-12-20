import type { ScopedThreadRef } from "@t3tools/contracts";
import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react";

import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../../composer-logic";
import type { DraftId } from "../../../composerDraftStore";
import {
  type TerminalContextDraft,
  removeInlineTerminalContextPlaceholder,
} from "../../../lib/terminalContext";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import { resolveActiveComposerTextTarget } from "../composerInputTarget";
import {
  type ChatComposerProps,
  type ComposerSnapshot,
  syncTerminalContextsByIds,
  terminalContextIdListsEqual,
} from "./composerTypes";

export interface UseComposerPromptEditingParams {
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly promptRef: RefObject<string>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly expandMobileComposerRef: RefObject<() => void>;
  readonly isComposerCollapsedMobile: boolean;
  readonly isComposerApprovalState: boolean;
  readonly isManualComposerLocked: boolean;
  readonly isConnecting: boolean;
  readonly projectSelectionRequired: boolean;
  readonly composerCursor: number;
  readonly composerTerminalContexts: TerminalContextDraft[];
  readonly pendingUserInputsCount: number;
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: Dispatch<SetStateAction<ComposerTrigger | null>>;
  readonly setComposerDraftPrompt: (target: ScopedThreadRef | DraftId, prompt: string) => void;
  readonly removeComposerDraftTerminalContext: (
    target: ScopedThreadRef | DraftId,
    contextId: string,
  ) => void;
  readonly setComposerDraftTerminalContexts: (
    target: ScopedThreadRef | DraftId,
    contexts: TerminalContextDraft[],
  ) => void;
  readonly onChangeActivePendingUserInputCustomAnswer: ChatComposerProps["onChangeActivePendingUserInputCustomAnswer"];
  readonly scheduleComposerFocus: () => void;
}

/**
 * Owns prompt text mutations, cursor/trigger updates, inline terminal-context
 * synchronization, snapshot reading, emoji insertion, and end-of-text insertion.
 */
export function useComposerPromptEditing(params: UseComposerPromptEditingParams) {
  const {
    composerDraftTarget,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    isComposerApprovalState,
    isManualComposerLocked,
    isConnecting,
    projectSelectionRequired,
    composerCursor,
    composerTerminalContexts,
    pendingUserInputsCount,
    activePendingProgress,
    setComposerCursor,
    setComposerTrigger,
    setComposerDraftPrompt,
    removeComposerDraftTerminalContext,
    setComposerDraftTerminalContexts,
    onChangeActivePendingUserInputCustomAnswer,
    scheduleComposerFocus,
  } = params;

  const setPrompt = useCallback(
    (nextPrompt: string) => {
      if (isManualComposerLocked) return;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    },
    [composerDraftTarget, isManualComposerLocked, setComposerDraftPrompt],
  );

  const setPromptFromTraits = useCallback(
    (nextPrompt: string) => {
      if (isManualComposerLocked) return;
      if (nextPrompt === promptRef.current) {
        scheduleComposerFocus();
        return;
      }
      promptRef.current = nextPrompt;
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
      scheduleComposerFocus();
    },
    [
      composerDraftTarget,
      isManualComposerLocked,
      promptRef,
      scheduleComposerFocus,
      setComposerCursor,
      setComposerDraftPrompt,
      setComposerTrigger,
    ],
  );

  const removeComposerTerminalContextFromDraft = useCallback(
    (contextId: string) => {
      if (isManualComposerLocked) return;
      const contextIndex = composerTerminalContexts.findIndex(
        (context) => context.id === contextId,
      );
      if (contextIndex < 0) return;
      const removal = removeInlineTerminalContextPlaceholder(promptRef.current, contextIndex);
      promptRef.current = removal.prompt;
      setPrompt(removal.prompt);
      removeComposerDraftTerminalContext(composerDraftTarget, contextId);
      const nextCursor = collapseExpandedComposerCursor(removal.prompt, removal.cursor);
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(removal.prompt, removal.cursor));
    },
    [
      composerDraftTarget,
      composerTerminalContexts,
      isManualComposerLocked,
      promptRef,
      removeComposerDraftTerminalContext,
      setComposerCursor,
      setComposerTrigger,
      setPrompt,
    ],
  );

  const onPromptChange = useCallback(
    (
      nextPrompt: string,
      nextCursor: number,
      expandedCursor: number,
      cursorAdjacentToMention: boolean,
      terminalContextIds: string[],
    ) => {
      if (activePendingProgress?.activeQuestion && pendingUserInputsCount > 0) {
        setComposerCursor(nextCursor);
        setComposerTrigger(
          cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
        );
        onChangeActivePendingUserInputCustomAnswer(
          activePendingProgress.activeQuestion.id,
          nextPrompt,
          nextCursor,
          expandedCursor,
          cursorAdjacentToMention,
        );
        return;
      }
      if (isManualComposerLocked) return;
      promptRef.current = nextPrompt;
      setPrompt(nextPrompt);
      if (!terminalContextIdListsEqual(composerTerminalContexts, terminalContextIds)) {
        setComposerDraftTerminalContexts(
          composerDraftTarget,
          syncTerminalContextsByIds(composerTerminalContexts, terminalContextIds),
        );
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(
        cursorAdjacentToMention ? null : detectComposerTrigger(nextPrompt, expandedCursor),
      );
    },
    [
      activePendingProgress?.activeQuestion,
      pendingUserInputsCount,
      onChangeActivePendingUserInputCustomAnswer,
      isManualComposerLocked,
      promptRef,
      setPrompt,
      composerDraftTarget,
      composerTerminalContexts,
      setComposerCursor,
      setComposerDraftTerminalContexts,
      setComposerTrigger,
    ],
  );

  const resolveTextTarget = useCallback(
    () =>
      resolveActiveComposerTextTarget({
        isApprovalState: isComposerApprovalState,
        activePendingQuestionId: activePendingProgress?.activeQuestion?.id ?? null,
        pendingUserInputCount: pendingUserInputsCount,
        pendingCustomAnswer: activePendingProgress?.customAnswer ?? "",
        draftPrompt: promptRef.current,
        editorText: composerEditorRef.current?.readSnapshot().value ?? null,
      }),
    [
      activePendingProgress?.activeQuestion?.id,
      activePendingProgress?.customAnswer,
      composerEditorRef,
      isComposerApprovalState,
      pendingUserInputsCount,
      promptRef,
    ],
  );

  const applyPromptReplacement = useCallback(
    (
      rangeStart: number,
      rangeEnd: number,
      replacement: string,
      options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
    ): boolean => {
      const target = resolveTextTarget();
      if (target.kind === "blocked") {
        return false;
      }
      if (target.kind === "draft" && isManualComposerLocked) {
        return false;
      }
      const currentText = target.currentText;
      const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
      const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
      if (
        options?.expectedText !== undefined &&
        currentText.slice(safeStart, safeEnd) !== options.expectedText
      ) {
        return false;
      }
      const next = replaceTextRange(currentText, rangeStart, rangeEnd, replacement);
      const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor);
      const nextExpandedCursor = expandCollapsedComposerCursor(next.text, nextCursor);
      promptRef.current = next.text;
      if (target.kind === "pending-user-input") {
        onChangeActivePendingUserInputCustomAnswer(
          target.questionId,
          next.text,
          nextCursor,
          nextExpandedCursor,
          false,
        );
      } else {
        setPrompt(next.text);
      }
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(next.text, nextExpandedCursor));
      if (options?.focusEditorAfterReplace !== false) {
        if (isComposerCollapsedMobile) {
          expandMobileComposerRef.current();
        } else {
          window.requestAnimationFrame(() => {
            composerEditorRef.current?.focusAt(nextCursor);
          });
        }
      }
      return true;
    },
    [
      composerEditorRef,
      expandMobileComposerRef,
      isComposerCollapsedMobile,
      isManualComposerLocked,
      onChangeActivePendingUserInputCustomAnswer,
      promptRef,
      resolveTextTarget,
      setComposerCursor,
      setComposerTrigger,
      setPrompt,
    ],
  );

  const readComposerSnapshot = useCallback((): ComposerSnapshot => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    const fallbackValue =
      !isComposerApprovalState && pendingUserInputsCount > 0 && activePendingProgress
        ? activePendingProgress.customAnswer
        : promptRef.current;
    return {
      value: fallbackValue,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(fallbackValue, composerCursor),
      terminalContextIds: composerTerminalContexts.map((context) => context.id),
    };
  }, [
    activePendingProgress,
    composerCursor,
    composerEditorRef,
    composerTerminalContexts,
    isComposerApprovalState,
    pendingUserInputsCount,
    promptRef,
  ]);

  const insertComposerEmoji = useCallback(
    (emoji: string) => {
      if (isManualComposerLocked) return;
      const snapshot = readComposerSnapshot();
      applyPromptReplacement(snapshot.expandedCursor, snapshot.expandedCursor, emoji, {
        focusEditorAfterReplace: false,
      });
    },
    [applyPromptReplacement, isManualComposerLocked, readComposerSnapshot],
  );

  const insertComposerTextAtEnd = (
    text: string,
    options?: { ensureLeadingBoundary?: boolean },
  ): boolean => {
    if (text.length === 0 || isConnecting || projectSelectionRequired || isManualComposerLocked) {
      return false;
    }
    const target = resolveTextTarget();
    if (target.kind === "blocked") {
      return false;
    }
    const currentText = target.currentText;
    const needsLeadingSpace =
      (options?.ensureLeadingBoundary ?? false) &&
      currentText.length > 0 &&
      !/\s$/.test(currentText);
    return applyPromptReplacement(
      currentText.length,
      currentText.length,
      needsLeadingSpace ? ` ${text}` : text,
    );
  };

  return {
    setPrompt,
    setPromptFromTraits,
    removeComposerTerminalContextFromDraft,
    onPromptChange,
    resolveTextTarget,
    applyPromptReplacement,
    readComposerSnapshot,
    insertComposerEmoji,
    insertComposerTextAtEnd,
  };
}
