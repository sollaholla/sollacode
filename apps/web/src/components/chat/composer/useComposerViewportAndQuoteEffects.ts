import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
} from "../../../composer-logic";
import type { DraftId } from "../../../composerDraftStore";
import {
  buildQuotedPrompt,
  composerQuoteTargetKey,
  useComposerQuoteStore,
} from "../../../composerQuote";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import {
  type ComposerFooterLayoutMode,
  resolveComposerFooterLayoutMode,
  shouldUseCompactComposerPrimaryActions,
} from "../../composerFooterLayout";
import type { ActiveComposerTextTarget } from "../composerInputTarget";
import { shouldDismissMobileKeyboardOnSubmit } from "../mobileComposerViewport";
import type { ChatComposerProps } from "./composerTypes";

/** Observes composer form width to keep footer layout and compact primary actions synced. */
export function useComposerFooterLayout(options: {
  readonly composerFormRef: RefObject<HTMLFormElement | null>;
  readonly activeThreadId: ThreadId | null;
  readonly composerFooterActionLayoutKey: string;
  readonly composerFooterHasWideActions: boolean;
}) {
  const {
    composerFormRef,
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
  } = options;
  const [composerFooterLayoutMode, setComposerFooterLayoutMode] =
    useState<ComposerFooterLayoutMode>("full");
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);

  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureComposerFormWidth = () => composerForm.clientWidth;
    const measureFooterLayout = () => {
      const composerFormWidth = measureComposerFormWidth();
      const footerLayoutMode = resolveComposerFooterLayoutMode(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      const primaryActionsCompact = shouldUseCompactComposerPrimaryActions(composerFormWidth, {
        hasWideActions: composerFooterHasWideActions,
      });
      return {
        primaryActionsCompact,
        footerLayoutMode,
      };
    };

    const initialLayout = measureFooterLayout();
    setIsComposerPrimaryActionsCompact(initialLayout.primaryActionsCompact);
    setComposerFooterLayoutMode(initialLayout.footerLayoutMode);
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      const nextLayout = measureFooterLayout();
      setIsComposerPrimaryActionsCompact((previous) =>
        previous === nextLayout.primaryActionsCompact ? previous : nextLayout.primaryActionsCompact,
      );
      setComposerFooterLayoutMode((previous) =>
        previous === nextLayout.footerLayoutMode ? previous : nextLayout.footerLayoutMode,
      );
    });

    observer.observe(composerForm);
    return () => {
      observer.disconnect();
    };
  }, [
    activeThreadId,
    composerFooterActionLayoutKey,
    composerFooterHasWideActions,
    composerFormRef,
  ]);

  return {
    composerFooterLayoutMode,
    isComposerPrimaryActionsCompact,
  };
}

/** Handles guarded mobile virtual keyboard dismissal after a composer submission. */
export function useComposerMobileKeyboardDismiss(options: {
  readonly isMobileViewport: boolean;
  readonly isSendBusy: boolean;
  readonly isSendDisabled: boolean;
  readonly isConnecting: boolean;
  readonly noProviderAvailable: boolean;
  readonly environmentUnavailable: ChatComposerProps["environmentUnavailable"];
  readonly activePendingProgress: ChatComposerProps["activePendingProgress"];
  readonly activePendingResolvedAnswers: Record<string, unknown> | null;
  readonly showPlanFollowUpPrompt: boolean;
  readonly hasCurrentSendableContent: boolean;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly composerFormRef: RefObject<HTMLFormElement | null>;
  readonly composerBlurFrameRef: RefObject<number | null>;
  readonly setIsComposerFocused: Dispatch<SetStateAction<boolean>>;
}) {
  const {
    isMobileViewport,
    isSendBusy,
    isSendDisabled,
    isConnecting,
    noProviderAvailable,
    environmentUnavailable,
    activePendingProgress,
    activePendingResolvedAnswers,
    showPlanFollowUpPrompt,
    hasCurrentSendableContent,
    composerEditorRef,
    composerFormRef,
    composerBlurFrameRef,
    setIsComposerFocused,
  } = options;
  const mobileKeyboardDismissFrameRef = useRef<number | null>(null);

  const blurFocusedComposerElement = useCallback(() => {
    if (!isMobileViewport) return;
    composerEditorRef.current?.blur();
    const composerForm = composerFormRef.current;
    const activeElement = document.activeElement;
    if (
      composerForm &&
      activeElement instanceof HTMLElement &&
      composerForm.contains(activeElement)
    ) {
      activeElement.blur();
    }
    setIsComposerFocused(false);
  }, [composerEditorRef, composerFormRef, isMobileViewport, setIsComposerFocused]);

  const dismissMobileKeyboardOnSubmit = shouldDismissMobileKeyboardOnSubmit({
    isMobileViewport,
    submitBlocked:
      isSendBusy ||
      isSendDisabled ||
      isConnecting ||
      noProviderAvailable ||
      environmentUnavailable !== null,
    hasSubmitAction: activePendingProgress
      ? activePendingProgress.isLastQuestion && Boolean(activePendingResolvedAnswers)
      : showPlanFollowUpPrompt || hasCurrentSendableContent,
  });

  const dismissMobileKeyboardAfterSend = useCallback(() => {
    if (!dismissMobileKeyboardOnSubmit) return;
    if (composerBlurFrameRef.current !== null) {
      window.cancelAnimationFrame(composerBlurFrameRef.current);
      composerBlurFrameRef.current = null;
    }
    if (mobileKeyboardDismissFrameRef.current !== null) {
      window.cancelAnimationFrame(mobileKeyboardDismissFrameRef.current);
    }

    const virtualKeyboard = (
      navigator as Navigator & {
        virtualKeyboard?: { hide: () => void };
      }
    ).virtualKeyboard;
    try {
      virtualKeyboard?.hide();
    } catch {
      // WebKit has no VirtualKeyboard API; the explicit editor blur remains
      // the portable path and is guarded through the post-submit rerenders.
    }
    blurFocusedComposerElement();
    let remainingFrames = 2;
    const guardAgainstFocusRestoration = () => {
      mobileKeyboardDismissFrameRef.current = null;
      blurFocusedComposerElement();
      remainingFrames -= 1;
      if (remainingFrames > 0) {
        mobileKeyboardDismissFrameRef.current = window.requestAnimationFrame(
          guardAgainstFocusRestoration,
        );
      }
    };
    mobileKeyboardDismissFrameRef.current = window.requestAnimationFrame(
      guardAgainstFocusRestoration,
    );
  }, [blurFocusedComposerElement, composerBlurFrameRef, dismissMobileKeyboardOnSubmit]);

  useEffect(() => {
    return () => {
      if (mobileKeyboardDismissFrameRef.current !== null) {
        window.cancelAnimationFrame(mobileKeyboardDismissFrameRef.current);
      }
    };
  }, []);

  return {
    dismissMobileKeyboardOnSubmit,
    dismissMobileKeyboardAfterSend,
  };
}

/**
 * Applies a "Quote" from the transcript context menu. The store names the
 * chat pane that owned the selection so a side-chat quote cannot land in the
 * main composer, and the store clears on read so a remount cannot duplicate it.
 */
export function useComposerPendingQuote(options: {
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly acceptUntargetedQuotes: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly promptRef: RefObject<string>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly expandMobileComposerRef: RefObject<() => void>;
  readonly resolveTextTarget: () => ActiveComposerTextTarget;
  readonly onChangeActivePendingUserInputCustomAnswer: ChatComposerProps["onChangeActivePendingUserInputCustomAnswer"];
  readonly setComposerDraftPrompt: (threadRef: ScopedThreadRef | DraftId, prompt: string) => void;
  readonly setComposerCursor: Dispatch<SetStateAction<number>>;
  readonly setComposerTrigger: Dispatch<SetStateAction<ComposerTrigger | null>>;
  readonly clearComposerHighlightedItem: () => void;
}): void {
  const {
    composerDraftTarget,
    acceptUntargetedQuotes,
    isComposerCollapsedMobile,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    resolveTextTarget,
    onChangeActivePendingUserInputCustomAnswer,
    setComposerDraftPrompt,
    setComposerCursor,
    setComposerTrigger,
    clearComposerHighlightedItem,
  } = options;
  const pendingQuote = useComposerQuoteStore((state) => state.pending);
  const quoteTargetKey = composerQuoteTargetKey(composerDraftTarget);

  useEffect(() => {
    if (pendingQuote === null) return;
    const selection = useComposerQuoteStore.getState().takeQuote({
      targetKey: quoteTargetKey,
      acceptUntargeted: acceptUntargetedQuotes,
    });
    if (selection === null) return;
    const target = resolveTextTarget();
    const current = target.kind === "blocked" ? promptRef.current : target.currentText;
    const { prompt: nextPrompt } = buildQuotedPrompt({ prompt: current, selection });
    if (nextPrompt === current) return;
    const nextExpandedCursor = nextPrompt.length;
    const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextExpandedCursor);
    promptRef.current = nextPrompt;
    if (target.kind === "pending-user-input") {
      onChangeActivePendingUserInputCustomAnswer(
        target.questionId,
        nextPrompt,
        nextCursor,
        nextExpandedCursor,
        false,
      );
      setComposerCursor(nextCursor);
      setComposerTrigger(detectComposerTrigger(nextPrompt, nextExpandedCursor));
      clearComposerHighlightedItem();
    } else {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    }
    // Let the draft render reach the editor before moving the caret, otherwise
    // focus lands on the stale value. The quote always ends with a blank line,
    // so the end of the prompt is exactly where the reply should start.
    if (isComposerCollapsedMobile && target.kind !== "blocked") {
      expandMobileComposerRef.current();
    } else if (target.kind !== "blocked") {
      window.requestAnimationFrame(() => {
        composerEditorRef.current?.focusAtEnd();
      });
    }
  }, [
    acceptUntargetedQuotes,
    clearComposerHighlightedItem,
    composerDraftTarget,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    onChangeActivePendingUserInputCustomAnswer,
    pendingQuote,
    promptRef,
    quoteTargetKey,
    resolveTextTarget,
    setComposerCursor,
    setComposerDraftPrompt,
    setComposerTrigger,
  ]);
}
