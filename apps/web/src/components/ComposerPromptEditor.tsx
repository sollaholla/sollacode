import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import {
  type EnvironmentId,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { $getRoot, $getSelection, $isRangeSelection, type EditorState } from "lexical";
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
import {
  formatTerminalContextLabel,
  isTerminalContextExpired,
  type TerminalContextDraft,
} from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "../state/threads";
import {
  COMPOSER_DICTATION_SETTLE_MS,
  COMPOSER_REPLACING_INPUT_TYPES,
  isComposerStaleEcho,
  NO_EMITTED_ECHOES,
  rememberComposerEmittedValue,
  resolveComposerBeforeInput,
  resolveComposerControlledSync,
  resolveComposerDictationFlush,
  type ComposerEmittedEcho,
} from "./composerDictationSync";
import {
  ComposerChipSelectionPlugin,
  ComposerCommandKeyPlugin,
  ComposerHomeEndKeyPlugin,
  ComposerInlineTokenArrowPlugin,
  ComposerInlineTokenBackspacePlugin,
  ComposerInlineTokenPastePlugin,
  ComposerInlineTokenSelectionNormalizePlugin,
  ComposerSurroundSelectionPlugin,
} from "./composerEditor/ComposerLexicalPlugins";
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
  ComposerTerminalContextActionsContext,
  ComposerTerminalContextNode,
  skillMetadataByName,
  skillSignature,
  terminalContextSignature,
} from "./composerEditor/composerNodes";
import {
  mergeNativeComposerText,
  nativeComposerOffsetToPromptOffset,
  projectNativeComposerPrompt,
  promptOffsetToNativeComposerOffset,
  shouldUseNativeIOSComposer,
} from "./composerNativeInput";
import {
  ComposerProviderSlashCommandPlugin,
  useNativeComposerSlashCommandOverlay,
} from "./ComposerProviderSlashCommands";

const COMPOSER_EDITOR_HMR_KEY = `composer-editor-${Math.random().toString(36).slice(2)}`;

/**
 * Turns off Safari's inline predictions, the grey completion it paints inside
 * a field. Clearing the composer on send left that grey word behind on top of
 * the hint, and it sits exactly where the drafted follow-up shows. The
 * keyboard's suggestion bar is unaffected. Spread: the attribute has no React
 * typing yet.
 */
const NO_INLINE_PREDICTIONS: Record<string, string> = { writingsuggestions: "false" };

export interface ComposerPromptEditorHandle {
  blur: () => void;
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  };
}

interface ComposerPromptEditorProps {
  value: string;
  cursor: number;
  /** Where the chat being written in lives; chat and project mentions resolve here. */
  environmentId?: EnvironmentId | null;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  skills: ReadonlyArray<ServerProviderSkill>;
  /** The provider's slash commands; a message that opens with one shows it as a link. */
  providerSlashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  disabled: boolean;
  placeholder: string;
  className?: string;
  ariaDescribedBy?: string | undefined;
  ariaInvalid?: boolean | undefined;
  onRemoveTerminalContext: (contextId: string) => void;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
  ) => void;
  onTextPresenceChange?: (hasText: boolean) => void;
  onCommandKeyDown?: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => boolean;
  onPaste: React.ClipboardEventHandler<HTMLElement>;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export function ComposerFollowUpSuggestion(props: { suggestion: string; onAccept: () => void }) {
  return (
    <div
      data-testid="composer-follow-up-suggestion"
      className="mb-2 flex min-w-0 items-start gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2"
    >
      <div
        role="region"
        aria-label="Suggested reply"
        tabIndex={0}
        data-chat-composer-scroll-container="true"
        className="max-h-24 min-w-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain whitespace-pre-wrap wrap-break-word text-[14px] leading-relaxed text-muted-foreground select-text [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {props.suggestion}
      </div>
      <button
        type="button"
        aria-label="Use this suggestion"
        title="Use this suggestion (Tab from the end of the draft)"
        className="relative inline-flex min-h-6 shrink-0 items-center rounded-md border border-border/80 px-2 py-0.5 text-xs font-medium text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onAccept}
      >
        Use suggestion
      </button>
    </div>
  );
}

const NO_PROVIDER_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [];
const NATIVE_COMPOSER_MIN_HEIGHT_PX = 70;

function ComposerEditorViewport({ children }: { readonly children: React.ReactNode }) {
  return (
    <div
      className="max-h-50 touch-pan-y overflow-y-auto overscroll-y-contain"
      data-chat-composer-scroll-container="true"
    >
      <div className="relative grid grid-cols-1">{children}</div>
    </div>
  );
}

function currentBrowserNeedsNativeComposer(): boolean {
  if (typeof navigator === "undefined") return false;
  return shouldUseNativeIOSComposer({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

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
    const nextSnapshot = {
      value: nextValue,
      cursor: collapseExpandedComposerCursor(nextValue, expandedCursor),
      expandedCursor,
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

  return (
    <div className="relative" data-composer-prompt-editor="true" data-native-ios-editor="true">
      {terminalContexts.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-1.5" data-native-composer-contexts="true">
          {terminalContexts.map((context) => (
            <span
              key={context.id}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-accent/40 px-1.5 py-0.5 text-[12px] font-medium leading-tight text-foreground",
                isTerminalContextExpired(context) &&
                  "border-destructive/35 bg-destructive/8 text-destructive",
              )}
            >
              <span className="truncate">{formatTerminalContextLabel(context)}</span>
              <button
                type="button"
                className="relative inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Remove ${formatTerminalContextLabel(context)}`}
                onClick={() => onRemoveTerminalContext(context.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {/* Keep the native input for keyboard and selection, but pan the whole
          editor viewport so WebKit scrolls the text and its overlays together. */}
      <ComposerEditorViewport>
        {hasInlineMentions ? (
          <div
            aria-hidden="true"
            data-native-composer-inline-mentions="true"
            className={cn(
              "pointer-events-none absolute inset-x-0 top-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-transparent select-none",
              className,
            )}
          >
            {displayedProjection.spans.map((span) => {
              const text = nativeText.slice(span.nativeStart, span.nativeEnd);
              if (span.kind === "text" || span.kind === "terminal") return text;
              return (
                <span
                  key={span.start}
                  data-composer-reference-kind={span.kind}
                  className="box-decoration-clone rounded bg-accent/60"
                >
                  {text}
                </span>
              );
            })}
            {/* Retain the textarea's final blank line when it ends in a newline. */}
            {"​"}
          </div>
        ) : null}
        {slashCommandOverlay.overlay(className)}
        {showsPlaceholder ? (
          // Drawn here rather than through the textarea's placeholder: Safari
          // on iOS can leave the box blank after a sent message clears it.
          <div
            aria-hidden="true"
            data-testid="composer-placeholder"
            className={cn(
              "pointer-events-none col-start-1 row-start-1 min-w-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-muted-foreground select-none",
              className,
              "pe-8",
            )}
          >
            {placeholder}
          </div>
        ) : null}
        {/* No `defaultValue`. React rewrites a textarea's default text on
            every update, and text filled into a box nobody has typed in yet
            (a used suggestion) arrived that way, so the field stayed "not
            dirty". iOS WebKit then reset the caret to the start on every
            render, so a tap could not move it. The layout effect above
            writes `value`, which marks the field dirty. */}
        <textarea
          ref={textareaRef}
          disabled={disabled}
          aria-label="Message composer"
          aria-placeholder={placeholder || undefined}
          aria-describedby={props.ariaDescribedBy}
          aria-invalid={props.ariaInvalid || undefined}
          data-testid="composer-editor"
          autoCapitalize="sentences"
          autoCorrect="on"
          spellCheck
          {...NO_INLINE_PREDICTIONS}
          rows={1}
          className={cn(
            "relative col-start-1 row-start-1 block min-h-17.5 w-full min-w-0 self-start resize-none overflow-hidden whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground outline-none touch-auto",
            slashCommandOverlay.active && "text-transparent caret-foreground",
            className,
            // Keeps the hint clear of the emoji button floating at the top right.
            nativeText.length === 0 && "pe-8",
          )}
          onInput={(event) =>
            emitTextareaSnapshot(
              event.currentTarget,
              true,
              "isComposing" in event.nativeEvent && event.nativeEvent.isComposing === true,
            )
          }
          onCompositionEnd={(event) => emitTextareaSnapshot(event.currentTarget, true)}
          onClick={(event) => slashCommandOverlay.onClick(event)}
          onSelect={(event) => emitTextareaSnapshot(event.currentTarget, false)}
          onKeyDown={(event) => {
            if (
              event.key !== "ArrowDown" &&
              event.key !== "ArrowUp" &&
              event.key !== "Enter" &&
              event.key !== "Tab"
            ) {
              return;
            }
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (onCommandKeyDown?.(event.key, event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onPaste={(event) => {
            onPaste(event);
            if (
              event.defaultPrevented ||
              event.clipboardData.files.length > 0 ||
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
          }}
        />
      </ComposerEditorViewport>
      {slashCommandOverlay.infoPopover}
    </div>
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

  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const endSettleWindow = () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        // Re-run the controlled sync now that the input method has let go.
        setDictationSettleEpoch((epoch) => epoch + 1);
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
  }, [editor]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    skillMetadataRef.current = skillMetadataByName(skills);
  }, [skills]);

  useEffect(() => {
    editor.setEditable(!disabled);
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
    [editor],
  );

  const readSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  } => {
    let snapshot = snapshotRef.current;
    editor.getEditorState().read(() => {
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshot = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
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
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      const previousSnapshot = snapshotRef.current;
      if (
        previousSnapshot.value === nextValue &&
        previousSnapshot.cursor === nextCursor &&
        previousSnapshot.expandedCursor === nextExpandedCursor &&
        previousSnapshot.terminalContextIds.length === terminalContextIds.length &&
        previousSnapshot.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      if (isApplyingControlledUpdateRef.current) {
        return;
      }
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
    });
  }, []);
  const handleVisibleEditorInput = useCallback(
    (element: HTMLElement) => {
      onTextPresenceChange?.((element.textContent ?? "").trim().length > 0);
    },
    [onTextPresenceChange],
  );

  return (
    <ComposerTerminalContextActionsContext value={terminalContextActions}>
      <div className="relative" data-composer-prompt-editor="true">
        <ComposerEditorViewport>
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={cn(
                  "col-start-1 row-start-1 block min-h-17.5 w-full min-w-0 self-start whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground focus:outline-none sm:text-[14px]",
                  className,
                )}
                data-testid="composer-editor"
                {...NO_INLINE_PREDICTIONS}
                aria-label="Message composer"
                aria-placeholder={placeholder}
                aria-describedby={ariaDescribedBy}
                aria-invalid={ariaInvalid || undefined}
                placeholder={() => null}
                onCompositionEnd={(event) => handleVisibleEditorInput(event.currentTarget)}
                onCompositionUpdate={(event) => handleVisibleEditorInput(event.currentTarget)}
                onInput={(event) => handleVisibleEditorInput(event.currentTarget)}
                onPaste={onPaste}
              />
            }
            placeholder={
              terminalContexts.length > 0 ? null : (
                <div
                  aria-hidden="true"
                  data-testid="composer-placeholder"
                  className={cn(
                    "pointer-events-none absolute inset-x-0 top-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-muted-foreground select-none sm:text-[14px]",
                    className,
                    // Stays clear of the emoji button floating at the top right,
                    // which hid words of the hint on phones.
                    "pe-8",
                  )}
                >
                  {placeholder}
                </div>
              )
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
        </ComposerEditorViewport>
        <OnChangePlugin onChange={handleEditorChange} />
        <ComposerCommandKeyPlugin {...(onCommandKeyDown ? { onCommandKeyDown } : {})} />
        <ComposerSurroundSelectionPlugin terminalContexts={terminalContexts} skills={skills} />
        <ComposerHomeEndKeyPlugin />
        <ComposerInlineTokenArrowPlugin />
        <ComposerInlineTokenSelectionNormalizePlugin />
        <ComposerInlineTokenBackspacePlugin />
        <ComposerInlineTokenPastePlugin />
        <ComposerChipSelectionPlugin />
        <ComposerProviderSlashCommandPlugin commands={providerSlashCommands} />
        <HistoryPlugin />
      </div>
    </ComposerTerminalContextActionsContext>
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
