import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import type {
  EnvironmentId,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
import type { EditorState } from "lexical";
import type {
  ClipboardEvent as ReactClipboardEvent,
  ClipboardEventHandler,
  ReactNode,
  RefObject,
} from "react";

import {
  formatTerminalContextLabel,
  isTerminalContextExpired,
  type TerminalContextDraft,
} from "~/lib/terminalContext";
import { cn } from "~/lib/utils";
import {
  type projectNativeComposerPrompt,
  shouldUseNativeIOSComposer,
} from "../composerNativeInput";
import {
  ComposerProviderSlashCommandPlugin,
  type useNativeComposerSlashCommandOverlay,
} from "../ComposerProviderSlashCommands";
import {
  ComposerChipSelectionPlugin,
  ComposerCommandKeyPlugin,
  ComposerHomeEndKeyPlugin,
  ComposerInlineTokenArrowPlugin,
  ComposerInlineTokenBackspacePlugin,
  ComposerInlineTokenPastePlugin,
  ComposerInlineTokenSelectionNormalizePlugin,
  ComposerPasteInterceptPlugin,
  ComposerSurroundSelectionPlugin,
} from "./ComposerLexicalPlugins";
import { ComposerTerminalContextActionsContext } from "./composerNodes";

/**
 * Turns off Safari's inline predictions, the grey completion it paints inside
 * a field. Clearing the composer on send left that grey word behind on top of
 * the hint, and it sits exactly where the drafted follow-up shows. The
 * keyboard's suggestion bar is unaffected. Spread: the attribute has no React
 * typing yet.
 */
export const NO_INLINE_PREDICTIONS: Record<string, string> = { writingsuggestions: "false" };

export const NO_PROVIDER_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [];

export interface ComposerPromptEditorHandle {
  blur: () => void;
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    expandedSelectionStart?: number;
    expandedSelectionEnd?: number;
    terminalContextIds: string[];
  };
}

export type ComposerPromptPasteEvent = ClipboardEvent | ReactClipboardEvent<HTMLElement>;

export interface ComposerPromptEditorProps {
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
  onPaste: (event: ComposerPromptPasteEvent) => boolean | void;
  editorRef: RefObject<ComposerPromptEditorHandle | null>;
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

export function ComposerEditorViewport({ children }: { readonly children: ReactNode }) {
  return (
    <div
      className="max-h-50 touch-pan-y overflow-y-auto overscroll-y-contain"
      data-chat-composer-scroll-container="true"
    >
      <div className="relative grid grid-cols-1">{children}</div>
    </div>
  );
}

export function currentBrowserNeedsNativeComposer(): boolean {
  if (typeof navigator === "undefined") return false;
  return shouldUseNativeIOSComposer({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

export function NativeIOSComposerView({
  textareaRef,
  terminalContexts,
  displayedProjection,
  nativeText,
  hasInlineMentions,
  slashCommandOverlay,
  showsPlaceholder,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onRemoveTerminalContext,
  onInput,
  onCompositionEnd,
  onSelect,
  onCommandKeyDown,
  onPaste,
}: {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly displayedProjection: ReturnType<typeof projectNativeComposerPrompt>;
  readonly nativeText: string;
  readonly hasInlineMentions: boolean;
  readonly slashCommandOverlay: ReturnType<typeof useNativeComposerSlashCommandOverlay>;
  readonly showsPlaceholder: boolean;
  readonly disabled: boolean;
  readonly placeholder: string;
  readonly className: string | undefined;
  readonly ariaDescribedBy: string | undefined;
  readonly ariaInvalid: boolean | undefined;
  readonly onRemoveTerminalContext: (contextId: string) => void;
  readonly onInput: (element: HTMLTextAreaElement, isComposing: boolean) => void;
  readonly onCompositionEnd: (element: HTMLTextAreaElement) => void;
  readonly onSelect: (element: HTMLTextAreaElement) => void;
  readonly onCommandKeyDown:
    | ((key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab", event: KeyboardEvent) => boolean)
    | undefined;
  readonly onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
}) {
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
                disabled={disabled}
                className="relative inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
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
            render, so a tap could not move it. The layout effect in the
            controller writes `value`, which marks the field dirty. */}
        <textarea
          ref={textareaRef}
          disabled={disabled}
          aria-label="Message composer"
          aria-placeholder={placeholder || undefined}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid || undefined}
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
            onInput(
              event.currentTarget,
              "isComposing" in event.nativeEvent && event.nativeEvent.isComposing === true,
            )
          }
          onCompositionEnd={(event) => onCompositionEnd(event.currentTarget)}
          onClick={(event) => slashCommandOverlay.onClick(event)}
          onSelect={(event) => onSelect(event.currentTarget)}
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
          onPaste={onPaste}
        />
      </ComposerEditorViewport>
      {slashCommandOverlay.infoPopover}
    </div>
  );
}

export function LexicalComposerView({
  terminalContextActions,
  terminalContexts,
  skills,
  providerSlashCommands,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onVisibleEditorInput,
  onPaste,
  onEditorChange,
  onCommandKeyDown,
}: {
  readonly terminalContextActions: {
    readonly onRemoveTerminalContext: (contextId: string) => void;
  };
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly providerSlashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly disabled: boolean;
  readonly placeholder: string;
  readonly className: string | undefined;
  readonly ariaDescribedBy: string | undefined;
  readonly ariaInvalid: boolean | undefined;
  readonly onVisibleEditorInput: (element: HTMLElement) => void;
  readonly onPaste: (event: ClipboardEvent) => boolean | void;
  readonly onEditorChange: (editorState: EditorState) => void;
  readonly onCommandKeyDown:
    | ((key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab", event: KeyboardEvent) => boolean)
    | undefined;
}) {
  return (
    <ComposerTerminalContextActionsContext value={terminalContextActions}>
      <div className="relative" data-composer-prompt-editor="true">
        <ComposerEditorViewport>
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={cn(
                  "col-start-1 row-start-1 block min-h-17.5 w-full min-w-0 self-start whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground focus:outline-none sm:text-[14px]",
                  disabled && "cursor-not-allowed",
                  className,
                )}
                data-testid="composer-editor"
                {...NO_INLINE_PREDICTIONS}
                aria-label="Message composer"
                aria-disabled={disabled || undefined}
                aria-placeholder={placeholder}
                aria-describedby={ariaDescribedBy}
                aria-invalid={ariaInvalid || undefined}
                placeholder={() => null}
                onCompositionEnd={(event) => onVisibleEditorInput(event.currentTarget)}
                onCompositionUpdate={(event) => onVisibleEditorInput(event.currentTarget)}
                onInput={(event) => onVisibleEditorInput(event.currentTarget)}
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
        <OnChangePlugin onChange={onEditorChange} />
        <ComposerPasteInterceptPlugin onPaste={onPaste} />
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
