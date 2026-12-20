import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot, type EditorState } from "lexical";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
} from "~/composer-logic";
import { readClipboardFiles } from "../composerTransferClipboard";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "../state/threads";
import {
  isComposerStaleEcho,
  NO_EMITTED_ECHOES,
  rememberComposerEmittedValue,
  resolveComposerControlledSync,
  resolveComposerDictationFlush,
  type ComposerEmittedEcho,
} from "./composerDictationSync";
import {
  $readExpandedSelectionOffsetFromEditorState,
  $readSelectionOffsetFromEditorState,
  $setComposerEditorPrompt,
  $setSelectionAtComposerOffset,
  clampExpandedCursor,
  collectTerminalContextIds,
} from "./composerEditor/composerLexicalUtils";
import {
  ComposerMentionNode,
  ComposerReferenceEnvironmentContext,
  ComposerSkillNode,
  ComposerTerminalContextNode,
  skillMetadataByName,
  skillSignature,
  terminalContextSignature,
} from "./composerEditor/composerNodes";
import {
  type ComposerPromptEditorProps,
  currentBrowserNeedsNativeComposer,
  LexicalComposerView,
  NativeIOSComposerView,
  NO_PROVIDER_SLASH_COMMANDS,
} from "./composerEditor/ComposerPromptEditorChrome";
import {
  $readLexicalComposerSnapshot,
  useLexicalComposerDictationGuard,
} from "./composerEditor/useLexicalComposerDictationGuard";
import {
  mergeNativeComposerText,
  nativeComposerOffsetToPromptOffset,
  projectNativeComposerPrompt,
  promptOffsetToNativeComposerOffset,
} from "./composerNativeInput";
import { useNativeComposerSlashCommandOverlay } from "./ComposerProviderSlashCommands";

export {
  ComposerFollowUpSuggestion,
  type ComposerPromptEditorHandle,
  type ComposerPromptPasteEvent,
} from "./composerEditor/ComposerPromptEditorChrome";

const COMPOSER_EDITOR_HMR_KEY = `composer-editor-${Math.random().toString(36).slice(2)}`;
const NATIVE_COMPOSER_MIN_HEIGHT_PX = 70;

/**
 * Mobile WebKit does not expose iOS keyboard dictation as a composition and
 * Lexical's contenteditable event interception also takes ownership away from
 * Safari's native selection gestures. Keep this input DOM-owned: React never
 * writes a controlled `value` during typing, dictation, autocorrect, selection,
 * long-press paste, or caret dragging.
 */
function NativeIOSComposerPromptEditor(props: ComposerPromptEditorProps) {
  const {
    value,
    cursor,
    terminalContexts,
    providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
    disabled,
    placeholder,
    className,
    onRemoveTerminalContext,
    onChange,
    onTextPresenceChange,
    onCommandKeyDown,
    onPaste,
    editorRef,
  } = props;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const nativeProjection = useMemo(() => projectNativeComposerPrompt(value), [value]);
  // Use the accepted draft for the overlays even when an older prop echo arrives.
  const [displayedProjection, setDisplayedProjection] = useState(nativeProjection);
  const nativeText = displayedProjection.text;
  const hasInlineMentions = displayedProjection.spans.some(
    (span) => span.kind === "chat" || span.kind === "project",
  );
  const slashCommandOverlay = useNativeComposerSlashCommandOverlay({
    text: nativeText,
    commands: providerSlashCommands,
  });
  const onChangeRef = useRef(onChange);
  const emittedEchoesRef = useRef<readonly ComposerEmittedEcho[]>([]);
  const snapshotRef = useRef({
    value,
    cursor: clampCollapsedComposerCursor(value, cursor),
    expandedCursor: expandCollapsedComposerCursor(
      value,
      clampCollapsedComposerCursor(value, cursor),
    ),
    terminalContextIds: terminalContexts.map((context) => context.id),
  });
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const showsPlaceholder = nativeText.length === 0 && terminalContexts.length === 0;

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const resizeTextarea = useCallback((element: HTMLTextAreaElement) => {
    element.style.height = "auto";
    const nextHeight = Math.max(NATIVE_COMPOSER_MIN_HEIGHT_PX, element.scrollHeight);
    element.style.height = `${String(nextHeight)}px`;
  }, []);

  const readSelectionExpandedOffset = useCallback(
    (element: HTMLTextAreaElement, prompt: string): number => {
      const nativeOffset =
        element.selectionDirection === "backward"
          ? (element.selectionStart ?? 0)
          : (element.selectionEnd ?? element.value.length);
      return nativeComposerOffsetToPromptOffset(prompt, nativeOffset);
    },
    [],
  );

  const emitTextareaSnapshot = useCallback(
    (element: HTMLTextAreaElement, textChanged: boolean, isComposing = false) => {
      const previous = snapshotRef.current;
      const edit = textChanged
        ? mergeNativeComposerText(previous.value, element.value, element.selectionEnd)
        : null;
      const nextValue = edit?.prompt ?? previous.value;
      if (edit?.correction) {
        // Let the IME finish before replacing an edit that crosses a chip.
        if (isComposing) return;
        element.value = edit.correction.text;
        element.setSelectionRange(edit.correction.cursor, edit.correction.cursor);
      }
      if (textChanged) {
        resizeTextarea(element);
        if (nextValue !== previous.value)
          setDisplayedProjection(projectNativeComposerPrompt(nextValue));
      }
      const nextExpandedCursor = readSelectionExpandedOffset(element, nextValue);
      const nextCursor = collapseExpandedComposerCursor(nextValue, nextExpandedCursor);
      const terminalContextIds = terminalContexts.map((context) => context.id);
      if (
        previous.value === nextValue &&
        previous.cursor === nextCursor &&
        previous.expandedCursor === nextExpandedCursor &&
        previous.terminalContextIds.length === terminalContextIds.length &&
        previous.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      if (textChanged) {
        emittedEchoesRef.current = rememberComposerEmittedValue(
          emittedEchoesRef.current,
          nextValue,
          performance.now(),
        );
      }
      onTextPresenceChange?.(element.value.trim().length > 0);
      const cursorAdjacentToMention =
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "right");
      onChangeRef.current(
        nextValue,
        nextCursor,
        nextExpandedCursor,
        cursorAdjacentToMention,
        terminalContextIds,
      );
    },
    [onTextPresenceChange, readSelectionExpandedOffset, resizeTextarea, terminalContexts],
  );

  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    const previous = snapshotRef.current;
    const normalizedCursor = clampCollapsedComposerCursor(value, cursor);
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const staleEcho = isComposerStaleEcho({
      history: emittedEchoesRef.current,
      incomingValue: value,
      snapshotValue: previous.value,
      now: performance.now(),
    });

    if (staleEcho && !contextsChanged) return;
    if (value !== previous.value) emittedEchoesRef.current = NO_EMITTED_ECHOES;

    const nextExpandedCursor = expandCollapsedComposerCursor(value, normalizedCursor);
    const nextNativeText = nativeProjection.text;
    const visibleTextChanged = element.value !== nextNativeText;
    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: nextExpandedCursor,
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;

    setDisplayedProjection(nativeProjection);
    if (visibleTextChanged) {
      element.value = nextNativeText;
      const nativeCursor = promptOffsetToNativeComposerOffset(value, nextExpandedCursor);
      element.setSelectionRange(nativeCursor, nativeCursor);
    }
    onTextPresenceChange?.(nextNativeText.trim().length > 0);
    // Selection updates also render this effect. Toggling height to "auto"
    // during a native selection drag changes the geometry under Safari's
    // handles, even though the text has not changed.
    if (visibleTextChanged || element.style.height === "") resizeTextarea(element);
  }, [
    cursor,
    nativeProjection,
    onTextPresenceChange,
    resizeTextarea,
    terminalContexts,
    terminalContextsSignature,
    value,
  ]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      resizeTextarea(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  const focusAt = useCallback((nextCursor: number) => {
    const element = textareaRef.current;
    if (!element) return;
    const snapshot = snapshotRef.current;
    const boundedCursor = clampCollapsedComposerCursor(snapshot.value, nextCursor);
    const expandedCursor = expandCollapsedComposerCursor(snapshot.value, boundedCursor);
    const nativeCursor = promptOffsetToNativeComposerOffset(snapshot.value, expandedCursor);
    element.focus({ preventScroll: true });
    element.setSelectionRange(nativeCursor, nativeCursor);
    snapshotRef.current = { ...snapshot, cursor: boundedCursor, expandedCursor };
  }, []);

  const readSnapshot = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return snapshotRef.current;
    const snapshot = snapshotRef.current;
    const edit = mergeNativeComposerText(snapshot.value, element.value, element.selectionEnd);
    const nextValue = edit.prompt;
    const expandedCursor = edit.correction
      ? nativeComposerOffsetToPromptOffset(nextValue, edit.correction.cursor)
      : readSelectionExpandedOffset(element, nextValue);
    const expandedSelectionStart = edit.correction
      ? expandedCursor
      : nativeComposerOffsetToPromptOffset(nextValue, element.selectionStart ?? 0);
    const expandedSelectionEnd = edit.correction
      ? expandedCursor
      : nativeComposerOffsetToPromptOffset(nextValue, element.selectionEnd ?? element.value.length);
    const nextSnapshot = {
      value: nextValue,
      cursor: collapseExpandedComposerCursor(nextValue, expandedCursor),
      expandedCursor,
      expandedSelectionStart: Math.min(expandedSelectionStart, expandedSelectionEnd),
      expandedSelectionEnd: Math.max(expandedSelectionStart, expandedSelectionEnd),
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    snapshotRef.current = nextSnapshot;
    return nextSnapshot;
  }, [readSelectionExpandedOffset, terminalContexts]);

  useImperativeHandle(
    editorRef,
    () => ({
      blur: () => textareaRef.current?.blur(),
      focus: () => focusAt(snapshotRef.current.cursor),
      focusAt,
      focusAtEnd: () => {
        const snapshot = snapshotRef.current;
        focusAt(collapseExpandedComposerCursor(snapshot.value, snapshot.value.length));
      },
      readSnapshot,
    }),
    [focusAt, readSnapshot],
  );

  const handleNativePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const handled = onPaste(event);
      if (
        handled === true ||
        event.defaultPrevented ||
        readClipboardFiles(event.clipboardData).length > 0 ||
        !props.environmentId
      ) {
        return;
      }
      // A copied chat id pastes as that chat's mention, as in the
      // desktop editor.
      const link = environmentThreadShells.chatLinkForPastedId(
        appAtomRegistry,
        props.environmentId,
        event.clipboardData.getData("text/plain"),
      );
      if (link === null) return;
      event.preventDefault();
      const element = event.currentTarget;
      const prompt = readSnapshot().value;
      const start = nativeComposerOffsetToPromptOffset(prompt, element.selectionStart);
      const end = nativeComposerOffsetToPromptOffset(prompt, element.selectionEnd);
      const precedingChar = prompt.slice(start - 1, start);
      const inserted = `${precedingChar.length > 0 && !/\s/.test(precedingChar) ? " " : ""}${link} `;
      const nextPrompt = prompt.slice(0, start) + inserted + prompt.slice(end);
      const nextCursor = start + inserted.length;
      // echo-exempt: the paste was cancelled, so the textarea does not
      // hold this text yet. The prop coming back must rewrite it.
      onChangeRef.current(
        nextPrompt,
        collapseExpandedComposerCursor(nextPrompt, nextCursor),
        nextCursor,
        true,
        snapshotRef.current.terminalContextIds,
      );
    },
    [onPaste, props.environmentId, readSnapshot],
  );

  return (
    <NativeIOSComposerView
      textareaRef={textareaRef}
      terminalContexts={terminalContexts}
      displayedProjection={displayedProjection}
      nativeText={nativeText}
      hasInlineMentions={hasInlineMentions}
      slashCommandOverlay={slashCommandOverlay}
      showsPlaceholder={showsPlaceholder}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      ariaDescribedBy={props.ariaDescribedBy}
      ariaInvalid={props.ariaInvalid}
      onRemoveTerminalContext={onRemoveTerminalContext}
      onInput={(element, isComposing) => emitTextareaSnapshot(element, true, isComposing)}
      onCompositionEnd={(element) => emitTextareaSnapshot(element, true)}
      onSelect={(element) => emitTextareaSnapshot(element, false)}
      onCommandKeyDown={onCommandKeyDown}
      onPaste={handleNativePaste}
    />
  );
}

function ComposerPromptEditorInner({
  value,
  cursor,
  terminalContexts,
  skills,
  providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onRemoveTerminalContext,
  onChange,
  onTextPresenceChange,
  onCommandKeyDown,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const [editor] = useLexicalComposerContext();
  const onChangeRef = useRef(onChange);
  const initialCursor = clampCollapsedComposerCursor(value, cursor);
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const skillsSignature = skillSignature(skills);
  const skillsSignatureRef = useRef(skillsSignature);
  const skillMetadataRef = useRef(skillMetadataByName(skills));
  const snapshotRef = useRef({
    value,
    cursor: initialCursor,
    expandedCursor: expandCollapsedComposerCursor(value, initialCursor),
    terminalContextIds: terminalContexts.map((context) => context.id),
  });
  const isApplyingControlledUpdateRef = useRef(false);
  // Tracks whether an input method (macOS dictation, an IME, autocorrect) is
  // currently mid-edit. See composerDictationSync for why that blocks
  // controlled write-backs.
  const dictationRef = useRef({ composing: false, settleUntil: 0 });
  // Values this editor recently sent upward. iOS keyboard dictation commits
  // words directly instead of opening a composition, so there is no event that
  // marks it as in flight; recognising our own echo does not need one.
  const emittedEchoesRef = useRef<readonly ComposerEmittedEcho[]>([]);
  // Set when a controlled write-back was skipped because dictation was active,
  // so the settle-window re-run knows to resolve the divergence rather than
  // blindly applying a stale value.
  const dictationFlushPendingRef = useRef(false);
  const [dictationSettleEpoch, setDictationSettleEpoch] = useState(0);
  const terminalContextActions = useMemo(
    () => ({ onRemoveTerminalContext }),
    [onRemoveTerminalContext],
  );

  const isDictating = useCallback(
    () => dictationRef.current.composing || performance.now() < dictationRef.current.settleUntil,
    [],
  );

  /** Push the editor's live content up to the parent, making it authoritative. */
  const adoptEditorStateUpward = useCallback(() => {
    editor.getEditorState().read(() => {
      const nextValue = $getRoot().getTextContent();
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(snapshotRef.current.cursor),
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(snapshotRef.current.expandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        nextValue,
        performance.now(),
      );
      onChangeRef.current(nextValue, nextCursor, nextExpandedCursor, false, terminalContextIds);
    });
  }, [editor]);

  const handleDictationSettle = useCallback(() => {
    setDictationSettleEpoch((epoch) => epoch + 1);
  }, []);

  useLexicalComposerDictationGuard({
    editor,
    dictationRef,
    onSettle: handleDictationSettle,
  });

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    skillMetadataRef.current = skillMetadataByName(skills);
  }, [skills]);

  useEffect(() => {
    editor.setEditable(!disabled);
    if (disabled) {
      const rootElement = editor.getRootElement();
      if (rootElement && document.activeElement === rootElement) {
        rootElement.blur();
      }
    }
  }, [disabled, editor]);

  useLayoutEffect(() => {
    const normalizedCursor = clampCollapsedComposerCursor(value, cursor);
    const previousSnapshot = snapshotRef.current;
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const skillsChanged = skillsSignatureRef.current !== skillsSignature;
    const rootElement = editor.getRootElement();
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);

    const decision = resolveComposerControlledSync({
      incomingValue: value,
      incomingCursor: normalizedCursor,
      snapshotValue: previousSnapshot.value,
      snapshotCursor: previousSnapshot.cursor,
      contextsChanged,
      skillsChanged,
      isFocused,
      isDictating: isDictating(),
      isStaleEcho: isComposerStaleEcho({
        history: emittedEchoesRef.current,
        incomingValue: value,
        snapshotValue: previousSnapshot.value,
        now: performance.now(),
      }),
    });

    if (decision.kind === "skip") {
      return;
    }

    // An input method is mid-edit. Leave the editor and the snapshot alone so
    // the settle-window re-run re-evaluates against the real editor content.
    if (decision.kind === "defer") {
      dictationFlushPendingRef.current = true;
      return;
    }

    // Reaching here after dictation means props and editor diverged while the
    // input method held the text. The spoken text wins over the lagging echo.
    if (dictationFlushPendingRef.current) {
      dictationFlushPendingRef.current = false;
      const flush = resolveComposerDictationFlush({
        contextsChanged,
        skillsChanged,
        valueDiverged: previousSnapshot.value !== value,
      });
      if (flush.kind === "adopt-editor") {
        terminalContextsSignatureRef.current = terminalContextsSignature;
        skillsSignatureRef.current = skillsSignature;
        adoptEditorStateUpward();
        return;
      }
    }

    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: expandCollapsedComposerCursor(value, normalizedCursor),
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;
    skillsSignatureRef.current = skillsSignature;

    if (decision.rewrite && previousSnapshot.value !== value) {
      emittedEchoesRef.current = NO_EMITTED_ECHOES;
    }
    isApplyingControlledUpdateRef.current = true;
    editor.update(() => {
      if (decision.rewrite) {
        $setComposerEditorPrompt(value, terminalContexts, skillMetadataRef.current);
      }
      if (decision.setSelection) {
        $setSelectionAtComposerOffset(normalizedCursor);
      }
    });
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    adoptEditorStateUpward,
    cursor,
    dictationSettleEpoch,
    editor,
    isDictating,
    skillsSignature,
    terminalContexts,
    terminalContextsSignature,
    value,
  ]);

  const focusAt = useCallback(
    (nextCursor: number) => {
      if (disabled) return;
      const rootElement = editor.getRootElement();
      if (!rootElement) return;
      const boundedCursor = clampCollapsedComposerCursor(snapshotRef.current.value, nextCursor);
      rootElement.focus({ preventScroll: true });
      editor.update(() => {
        $setSelectionAtComposerOffset(boundedCursor);
      });
      snapshotRef.current = {
        value: snapshotRef.current.value,
        cursor: boundedCursor,
        expandedCursor: expandCollapsedComposerCursor(snapshotRef.current.value, boundedCursor),
        terminalContextIds: snapshotRef.current.terminalContextIds,
      };
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        snapshotRef.current.value,
        performance.now(),
      );
      onChangeRef.current(
        snapshotRef.current.value,
        boundedCursor,
        snapshotRef.current.expandedCursor,
        false,
        snapshotRef.current.terminalContextIds,
      );
    },
    [disabled, editor],
  );

  const readSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    expandedSelectionStart?: number;
    expandedSelectionEnd?: number;
    terminalContextIds: string[];
  } => {
    let snapshot = snapshotRef.current;
    editor.getEditorState().read(() => {
      snapshot = $readLexicalComposerSnapshot(snapshotRef.current);
    });
    snapshotRef.current = snapshot;
    emittedEchoesRef.current = rememberComposerEmittedValue(
      emittedEchoesRef.current,
      snapshot.value,
      performance.now(),
    );
    return snapshot;
  }, [editor]);

  useImperativeHandle(
    editorRef,
    () => ({
      blur: () => {
        editor.getRootElement()?.blur();
      },
      focus: () => {
        focusAt(snapshotRef.current.cursor);
      },
      focusAt,
      focusAtEnd: () => {
        focusAt(
          collapseExpandedComposerCursor(
            snapshotRef.current.value,
            snapshotRef.current.value.length,
          ),
        );
      },
      readSnapshot,
    }),
    [editor, focusAt, readSnapshot],
  );

  const handleEditorChange = useCallback((editorState: EditorState) => {
    editorState.read(() => {
      const nextSnapshot = $readLexicalComposerSnapshot(snapshotRef.current);
      const previousSnapshot = snapshotRef.current;
      if (
        previousSnapshot.value === nextSnapshot.value &&
        previousSnapshot.cursor === nextSnapshot.cursor &&
        previousSnapshot.expandedCursor === nextSnapshot.expandedCursor &&
        previousSnapshot.terminalContextIds.length === nextSnapshot.terminalContextIds.length &&
        previousSnapshot.terminalContextIds.every(
          (id, index) => id === nextSnapshot.terminalContextIds[index],
        )
      ) {
        return;
      }
      if (isApplyingControlledUpdateRef.current) {
        return;
      }
      snapshotRef.current = nextSnapshot;
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        nextSnapshot.value,
        performance.now(),
      );
      const cursorAdjacentToMention =
        isCollapsedCursorAdjacentToInlineToken(nextSnapshot.value, nextSnapshot.cursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextSnapshot.value, nextSnapshot.cursor, "right");
      onChangeRef.current(
        nextSnapshot.value,
        nextSnapshot.cursor,
        nextSnapshot.expandedCursor,
        cursorAdjacentToMention,
        nextSnapshot.terminalContextIds,
      );
    });
  }, []);
  const handleVisibleEditorInput = useCallback(
    (element: HTMLElement) => {
      onTextPresenceChange?.((element.textContent ?? "").trim().length > 0);
    },
    [onTextPresenceChange],
  );

  return (
    <LexicalComposerView
      terminalContextActions={terminalContextActions}
      terminalContexts={terminalContexts}
      skills={skills}
      providerSlashCommands={providerSlashCommands}
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      ariaDescribedBy={ariaDescribedBy}
      ariaInvalid={ariaInvalid}
      onVisibleEditorInput={handleVisibleEditorInput}
      onPaste={onPaste}
      onEditorChange={handleEditorChange}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

function LexicalComposerPromptEditor({
  value,
  cursor,
  terminalContexts,
  skills,
  providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onRemoveTerminalContext,
  onChange,
  onTextPresenceChange,
  onCommandKeyDown,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const initialValueRef = useRef(value);
  const initialTerminalContextsRef = useRef(terminalContexts);
  const initialSkillMetadataRef = useRef(skillMetadataByName(skills));
  const initialConfig = useMemo<InitialConfigType>(
    () => ({
      namespace: "t3tools-composer-editor",
      editable: true,
      nodes: [ComposerMentionNode, ComposerSkillNode, ComposerTerminalContextNode],
      editorState: () => {
        $setComposerEditorPrompt(
          initialValueRef.current,
          initialTerminalContextsRef.current,
          initialSkillMetadataRef.current,
        );
      },
      onError: (error) => {
        throw error;
      },
    }),
    [],
  );

  return (
    <LexicalComposer key={COMPOSER_EDITOR_HMR_KEY} initialConfig={initialConfig}>
      <ComposerPromptEditorInner
        value={value}
        cursor={cursor}
        terminalContexts={terminalContexts}
        skills={skills}
        providerSlashCommands={providerSlashCommands}
        disabled={disabled}
        placeholder={placeholder}
        ariaDescribedBy={ariaDescribedBy}
        ariaInvalid={ariaInvalid}
        onRemoveTerminalContext={onRemoveTerminalContext}
        onChange={onChange}
        onPaste={onPaste}
        editorRef={editorRef}
        {...(onTextPresenceChange ? { onTextPresenceChange } : {})}
        {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
        {...(className ? { className } : {})}
      />
    </LexicalComposer>
  );
}

export function ComposerPromptEditor(props: ComposerPromptEditorProps) {
  return (
    <ComposerReferenceEnvironmentContext value={props.environmentId ?? null}>
      {currentBrowserNeedsNativeComposer() ? (
        <NativeIOSComposerPromptEditor {...props} />
      ) : (
        <LexicalComposerPromptEditor {...props} />
      )}
    </ComposerReferenceEnvironmentContext>
  );
}
