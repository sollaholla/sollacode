import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type CompletionSource,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  redo,
  undo,
} from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
import { linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import {
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  selectNextOccurrence,
} from "@codemirror/search";
import { Compartment, EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  drawSelection,
  dropCursor,
  EditorView,
  gutter,
  GutterMarker,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  hoverTooltip,
  keymap,
  lineNumbers,
  rectangularSelection,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import { AtSign, Copy, MessageCircle, MessageSquarePlus, Send, X } from "lucide-react";
import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { toastManager } from "~/components/ui/toast";

import type { CodeBlameDisplayMode, CodeBreakpoint } from "./codeIdeStore";
import { createLocalCompletionSource } from "./codeSymbols";
import { getCodeEditorThemeExtension } from "./codeTheme";
import { type CodeLanguageId, loadCodeLanguageExtension } from "./languageRegistry";
import { useLatestRef, useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

export interface CodeBlameLineInfo {
  readonly hash: string;
  readonly shortHash: string;
  readonly authorName: string;
  readonly relativeTime: string;
  readonly summary: string;
  readonly isUncommitted: boolean;
}

export interface CodeCursorInfo {
  readonly line: number;
  readonly column: number;
  readonly selectionLength: number;
  readonly selectedLines: number;
}

export interface CodeSelectionReference {
  readonly startLine: number;
  readonly endLine: number;
  readonly selectedText: string;
  readonly note?: string | undefined;
}

export interface CodeEditorApi {
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly indentMore: () => boolean;
  readonly indentLess: () => boolean;
  readonly insertText: (text: string) => void;
  readonly openFind: () => void;
  readonly blur: () => void;
}

export interface CodeEditorViewportProps {
  readonly relativePath: string;
  /** Optional display/reference path (e.g. absolute path when editing inside an external folder). */
  readonly referencePath?: string;
  readonly contents: string;
  readonly reloadNonce: number;
  readonly languageId: CodeLanguageId;
  readonly theme: "light" | "dark";
  readonly wordWrap: boolean;
  readonly compactMobile?: boolean;
  readonly editorApiRef?: MutableRefObject<CodeEditorApi | null>;
  readonly onSelectionNoteModeChange?: (active: boolean) => void;
  readonly readOnly?: boolean;
  readonly revealLine?: number | null;
  readonly revealColumn?: number | null;
  readonly revealRequestId?: number;
  readonly breakpoints: ReadonlyArray<CodeBreakpoint>;
  readonly activeDebugLine?: number | null;
  readonly gitDiffMarkers?: ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined;
  readonly blameLines?: ReadonlyMap<number, CodeBlameLineInfo> | undefined;
  readonly blameEnabled?: boolean;
  readonly blameDisplayMode?: CodeBlameDisplayMode;
  readonly diagnostics?: ReadonlyArray<Diagnostic> | undefined;
  readonly extraCompletionSource?: CompletionSource | null;
  readonly hoverProvider?: ((line: number, column: number) => Promise<string | null>) | null;
  readonly onGoToDefinition?: ((line: number, column: number) => void) | null;
  readonly getWorkspaceFiles: () => ReadonlyArray<string>;
  readonly onChange: (nextContents: string) => void;
  readonly onSaveNow: () => void;
  readonly onCursorChange?: (cursor: CodeCursorInfo) => void;
  readonly onToggleBreakpoint: (line: number) => void;
  readonly onEditBreakpointCondition?: (line: number) => void;
  readonly onReferenceInChat: (selection: CodeSelectionReference) => void;
  readonly onInsertMentionInChat: (selection: {
    readonly startLine: number;
    readonly endLine: number;
  }) => void;
  readonly onBlameCommitClick?: (hash: string) => void;
  readonly onOpenQuickOpen?: () => void;
  readonly onOpenGoToSymbol?: () => void;
  readonly onOpenGoToLine?: () => void;
  readonly onRevealHandled?: (requestId: number) => void;
}

class BreakpointMarker extends GutterMarker {
  constructor(
    private readonly enabled: boolean,
    private readonly conditional: boolean,
  ) {
    super();
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = !this.enabled
      ? "cm-breakpoint-dot-disabled"
      : this.conditional
        ? "cm-breakpoint-dot-conditional"
        : "cm-breakpoint-dot";
    span.title = this.conditional
      ? "Conditional breakpoint (click to remove, right-click to edit)"
      : this.enabled
        ? "Breakpoint (click to remove, right-click to add condition)"
        : "Disabled breakpoint";
    return span;
  }
}

class GitDiffGutterMarker extends GutterMarker {
  constructor(private readonly kind: "added" | "modified" | "deleted") {
    super();
  }

  override toDOM(): HTMLElement {
    const bar = document.createElement("span");
    bar.className = `cm-git-diff-bar cm-git-diff-${this.kind}`;
    bar.title =
      this.kind === "added"
        ? "Added line"
        : this.kind === "modified"
          ? "Modified line"
          : "Deleted lines";
    return bar;
  }
}

class BlameGutterMarker extends GutterMarker {
  constructor(
    private readonly info: CodeBlameLineInfo,
    private readonly onCommitClick?: (hash: string) => void,
  ) {
    super();
  }

  override toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.textContent = this.info.isUncommitted
      ? "Uncommitted"
      : `${this.info.authorName} · ${this.info.relativeTime}`;
    el.title = this.info.isUncommitted
      ? "Not committed yet"
      : `${this.info.shortHash} · ${this.info.authorName} · ${this.info.relativeTime}\n${this.info.summary}`;
    if (!this.info.isUncommitted && this.onCommitClick) {
      el.style.cursor = "pointer";
      el.addEventListener("click", (event) => {
        event.stopPropagation();
        this.onCommitClick?.(this.info.hash);
      });
    }
    return el;
  }
}

class InlineBlameWidget extends WidgetType {
  constructor(
    private readonly info: CodeBlameLineInfo,
    private readonly onCommitClick?: (hash: string) => void,
  ) {
    super();
  }

  override eq(other: InlineBlameWidget): boolean {
    return (
      other.info.hash === this.info.hash &&
      other.info.authorName === this.info.authorName &&
      other.info.relativeTime === this.info.relativeTime &&
      other.info.summary === this.info.summary
    );
  }

  override toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-inline-blame-widget";
    const summaryPreview =
      this.info.summary.length > 52 ? `${this.info.summary.slice(0, 52)}…` : this.info.summary;
    span.textContent = this.info.isUncommitted
      ? "You · Uncommitted changes"
      : `${this.info.authorName}, ${this.info.relativeTime} · ${summaryPreview}`;
    span.title = this.info.isUncommitted
      ? "Uncommitted local changes"
      : `${this.info.shortHash} — ${this.info.authorName} (${this.info.relativeTime})\n${this.info.summary}\nClick to view revision diff`;
    if (!this.info.isUncommitted && this.onCommitClick) {
      span.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.onCommitClick?.(this.info.hash);
      });
    }
    return span;
  }
}

interface FloatingSelectionState {
  readonly startLine: number;
  readonly endLine: number;
  readonly selectedText: string;
  readonly top: number;
  readonly left: number;
}

function buildBreakpointGutterExtension(
  breakpoints: ReadonlyArray<CodeBreakpoint>,
  onToggle: (line: number) => void,
  onEditCondition?: (line: number) => void,
): Extension {
  const byLine = new Map<number, CodeBreakpoint>();
  for (const bp of breakpoints) {
    byLine.set(bp.line, bp);
  }
  return gutter({
    class: "cm-breakpoint-gutter",
    lineMarker(view, lineBlock) {
      const lineNo = view.state.doc.lineAt(lineBlock.from).number;
      const bp = byLine.get(lineNo);
      if (!bp) return null;
      return new BreakpointMarker(bp.enabled, Boolean(bp.condition));
    },
    initialSpacer: () => new BreakpointMarker(true, false),
    domEventHandlers: {
      mousedown(view, lineBlock, event) {
        const mouseEvent = event as MouseEvent;
        if (mouseEvent.button === 0) {
          mouseEvent.preventDefault();
          const lineNo = view.state.doc.lineAt(lineBlock.from).number;
          onToggle(lineNo);
          return true;
        }
        return false;
      },
      contextmenu(view, lineBlock, event) {
        event.preventDefault();
        const lineNo = view.state.doc.lineAt(lineBlock.from).number;
        onEditCondition?.(lineNo);
        return true;
      },
    },
  });
}

function buildGitDiffGutterExtension(
  markers: ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined,
): Extension {
  if (!markers || markers.size === 0) return [];
  return gutter({
    class: "cm-git-diff-gutter",
    lineMarker(view, lineBlock) {
      const lineNo = view.state.doc.lineAt(lineBlock.from).number;
      const kind = markers.get(lineNo);
      return kind ? new GitDiffGutterMarker(kind) : null;
    },
  });
}

function buildBlameExtension(
  blameLines: ReadonlyMap<number, CodeBlameLineInfo> | undefined,
  enabled: boolean,
  mode: CodeBlameDisplayMode,
  activeLine: number,
  onCommitClick?: (hash: string) => void,
): Extension {
  if (!enabled || !blameLines || blameLines.size === 0) return [];
  if (mode === "gutter") {
    return gutter({
      class: "cm-blame-gutter",
      lineMarker(view, lineBlock) {
        const lineNo = view.state.doc.lineAt(lineBlock.from).number;
        const info = blameLines.get(lineNo);
        return info ? new BlameGutterMarker(info, onCommitClick) : null;
      },
    });
  }
  const activeInfo = blameLines.get(activeLine);
  if (!activeInfo) return [];
  return EditorView.decorations.compute(["doc"], (state): DecorationSet => {
    if (activeLine < 1 || activeLine > state.doc.lines) return Decoration.none;
    const lineObj = state.doc.line(activeLine);
    const builder = new RangeSetBuilder<Decoration>();
    builder.add(
      lineObj.to,
      lineObj.to,
      Decoration.widget({
        widget: new InlineBlameWidget(activeInfo, onCommitClick),
        side: 1,
      }),
    );
    return builder.finish();
  });
}

function buildActiveDebugLineExtension(activeDebugLine: number | null | undefined): Extension {
  if (!activeDebugLine || activeDebugLine < 1) return [];
  return EditorView.decorations.compute(["doc"], (state): DecorationSet => {
    if (activeDebugLine > state.doc.lines) return Decoration.none;
    const lineObj = state.doc.line(activeDebugLine);
    const builder = new RangeSetBuilder<Decoration>();
    builder.add(lineObj.from, lineObj.from, Decoration.line({ class: "cm-debug-active-line" }));
    return builder.finish();
  });
}

export function CodeEditorViewport({
  relativePath,
  referencePath,
  contents,
  reloadNonce,
  languageId,
  theme,
  wordWrap,
  compactMobile = false,
  editorApiRef,
  onSelectionNoteModeChange,
  readOnly = false,
  revealLine = null,
  revealColumn = null,
  revealRequestId = 0,
  breakpoints,
  activeDebugLine = null,
  gitDiffMarkers,
  blameLines,
  blameEnabled = true,
  blameDisplayMode = "inline",
  diagnostics,
  extraCompletionSource = null,
  hoverProvider = null,
  onGoToDefinition = null,
  getWorkspaceFiles,
  onChange,
  onSaveNow,
  onCursorChange,
  onToggleBreakpoint,
  onEditBreakpointCondition,
  onReferenceInChat,
  onInsertMentionInChat,
  onBlameCommitClick,
  onOpenQuickOpen,
  onOpenGoToSymbol,
  onOpenGoToLine,
  onRevealHandled,
}: CodeEditorViewportProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compactMobileRef = useLatestRef(compactMobile);
  const interactingWithSelectionBarRef = useRef(false);
  const applyingExternalRef = useRef(false);
  const lastEmittedContentsRef = useRef(contents);
  const lastCursorRef = useRef<CodeCursorInfo>({
    line: 1,
    column: 1,
    selectionLength: 0,
    selectedLines: 0,
  });
  const [activeCursorLine, setActiveCursorLine] = useState(1);
  const [floatingSelection, setFloatingSelection] = useState<FloatingSelectionState | null>(null);
  const [noteMode, setNoteMode] = useState(false);
  const noteModeRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    noteModeRef.current = noteMode;
  });
  const [noteText, setNoteText] = useState("");

  useEffect(() => {
    onSelectionNoteModeChange?.(Boolean(floatingSelection && noteMode));
    return () => onSelectionNoteModeChange?.(false);
  }, [floatingSelection, noteMode, onSelectionNoteModeChange]);

  // Expose imperative actions for touch accessory bars without recreating EditorView
  useEffect(() => {
    if (!editorApiRef) return;
    editorApiRef.current = {
      undo: () => {
        const view = viewRef.current;
        if (!view) return false;
        const ran = undo(view);
        view.focus();
        return ran;
      },
      redo: () => {
        const view = viewRef.current;
        if (!view) return false;
        const ran = redo(view);
        view.focus();
        return ran;
      },
      indentMore: () => {
        const view = viewRef.current;
        if (!view) return false;
        const ran = indentMore(view);
        view.focus();
        return ran;
      },
      indentLess: () => {
        const view = viewRef.current;
        if (!view) return false;
        const ran = indentLess(view);
        view.focus();
        return ran;
      },
      insertText: (text: string) => {
        const view = viewRef.current;
        if (!view) return;
        const range = view.state.selection.main;
        const nextAnchor = range.from + text.length;
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: text },
          selection: { anchor: nextAnchor },
          scrollIntoView: true,
        });
        view.focus();
      },
      openFind: () => {
        const view = viewRef.current;
        if (!view) return;
        openSearchPanel(view);
      },
      blur: () => {
        viewRef.current?.contentDOM.blur();
      },
    };
    return () => {
      editorApiRef.current = null;
    };
  }, [editorApiRef]);

  // Stable refs for callbacks called inside CodeMirror listeners
  const callbacksRef = useRef({
    onChange,
    onSaveNow,
    onCursorChange,
    onToggleBreakpoint,
    onEditBreakpointCondition,
    onReferenceInChat,
    onBlameCommitClick,
    onGoToDefinition,
    onOpenQuickOpen,
    onOpenGoToSymbol,
    onOpenGoToLine,
    onRevealHandled,
    getWorkspaceFiles,
    hoverProvider,
  });
  useEffect(() => {
    callbacksRef.current = {
      onChange,
      onSaveNow,
      onCursorChange,
      onToggleBreakpoint,
      onEditBreakpointCondition,
      onReferenceInChat,
      onBlameCommitClick,
      onGoToDefinition,
      onOpenQuickOpen,
      onOpenGoToSymbol,
      onOpenGoToLine,
      onRevealHandled,
      getWorkspaceFiles,
      hoverProvider,
    };
  });

  // Dynamic CodeMirror compartments so updates never recreate EditorView
  const compartments = useMemo(
    () => ({
      theme: new Compartment(),
      language: new Compartment(),
      wordWrap: new Compartment(),
      readOnly: new Compartment(),
      completion: new Compartment(),
      breakpoints: new Compartment(),
      foldGutter: new Compartment(),
      lintGutter: new Compartment(),
      gitDiff: new Compartment(),
      blame: new Compartment(),
      debugLine: new Compartment(),
      lint: new Compartment(),
    }),
    [],
  );

  const computeFloatingSelection = useCallback(
    (view: EditorView): FloatingSelectionState | null => {
      const host = hostRef.current;
      if (!host) return null;
      const range = view.state.selection.main;
      if (range.empty) return null;
      const startLine = view.state.doc.lineAt(range.from).number;
      const endPos =
        range.to > range.from && view.state.doc.lineAt(range.to).from === range.to
          ? range.to - 1
          : range.to;
      const endLine = Math.max(startLine, view.state.doc.lineAt(endPos).number);
      const selectedText = view.state.sliceDoc(range.from, range.to);
      if (selectedText.trim().length === 0) return null;

      // Mobile renders a docked bottom selection bar so coords aren't required
      // (and selections scrolled partially off-screen still keep their actions).
      if (compactMobileRef.current) {
        return { startLine, endLine, selectedText, top: 0, left: 0 };
      }

      const coords = view.coordsAtPos(range.from) ?? view.coordsAtPos(range.to);
      if (!coords) return null;
      const hostRect = host.getBoundingClientRect();
      const rawTop = coords.top - hostRect.top - 38;
      const top =
        rawTop < 6 ? Math.min(hostRect.height - 46, coords.bottom - hostRect.top + 6) : rawTop;
      const left = Math.max(12, Math.min(hostRect.width - 310, coords.left - hostRect.left));
      return { startLine, endLine, selectedText, top, left };
    },
    [],
  );

  const triggerReferenceActiveSelection = useCallback(() => {
    const view = viewRef.current;
    if (!view) return false;
    const range = view.state.selection.main;
    const startLine = view.state.doc.lineAt(range.from).number;
    const endPos =
      !range.empty && view.state.doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to;
    const endLine = Math.max(startLine, view.state.doc.lineAt(endPos).number);
    const selectedText = range.empty
      ? view.state.doc.line(startLine).text
      : view.state.sliceDoc(range.from, range.to);
    callbacksRef.current.onReferenceInChat({
      startLine,
      endLine,
      selectedText,
    });
    return true;
  }, []);

  // Mount CodeMirror 6 once per active file path
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    lastEmittedContentsRef.current = contents;
    setFloatingSelection(null);
    setNoteMode(false);
    setNoteText("");
    setActiveCursorLine(1);
    const resetCursor: CodeCursorInfo = {
      line: 1,
      column: 1,
      selectionLength: 0,
      selectedLines: 0,
    };
    lastCursorRef.current = resetCursor;
    callbacksRef.current.onCursorChange?.(resetCursor);

    const localSource = createLocalCompletionSource({
      languageId,
      relativePath,
      getWorkspaceFiles: () => callbacksRef.current.getWorkspaceFiles(),
    });

    const hoverExt = hoverTooltip(async (view, pos) => {
      const provider = callbacksRef.current.hoverProvider;
      if (!provider) return null;
      const lineObj = view.state.doc.lineAt(pos);
      const col = pos - lineObj.from + 1;
      const markdown = await provider(lineObj.number, col).catch(() => null);
      if (!markdown || markdown.trim().length === 0) return null;
      return {
        pos,
        above: true,
        create() {
          const dom = document.createElement("div");
          dom.className =
            "max-w-md whitespace-pre-wrap break-words px-2.5 py-2 font-mono text-[11.5px] leading-relaxed";
          dom.textContent = markdown.trim();
          return { dom };
        },
      };
    });

    const cmdClickDefExt = EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
        const goToDef = callbacksRef.current.onGoToDefinition;
        if (!goToDef) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return false;
        const lineObj = view.state.doc.lineAt(pos);
        event.preventDefault();
        goToDef(lineObj.number, pos - lineObj.from + 1);
        return true;
      },
    });

    const customKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onSaveNow();
          return true;
        },
      },
      {
        key: "Mod-d",
        preventDefault: true,
        run: selectNextOccurrence,
      },
      {
        key: "Mod-Shift-l",
        preventDefault: true,
        run: () => triggerReferenceActiveSelection(),
      },
      {
        key: "Mod-p",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onOpenQuickOpen?.();
          return true;
        },
      },
      {
        key: "Mod-Shift-o",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onOpenGoToSymbol?.();
          return true;
        },
      },
      {
        key: "Ctrl-g",
        preventDefault: true,
        run: () => {
          callbacksRef.current.onOpenGoToLine?.();
          return true;
        },
      },
      {
        key: "F12",
        preventDefault: true,
        run: (view) => {
          const goToDef = callbacksRef.current.onGoToDefinition;
          if (!goToDef) return false;
          const head = view.state.selection.main.head;
          const lineObj = view.state.doc.lineAt(head);
          goToDef(lineObj.number, head - lineObj.from + 1);
          return true;
        },
      },
      {
        key: "Mod-f",
        preventDefault: true,
        run: openSearchPanel,
      },
      indentWithTab,
    ]);

    const updateListener = EditorView.updateListener.of((update) => {
      if (update.docChanged && !applyingExternalRef.current) {
        const nextText = update.state.doc.toString();
        lastEmittedContentsRef.current = nextText;
        callbacksRef.current.onChange(nextText);
      }
      if (update.selectionSet || update.docChanged || update.geometryChanged) {
        const range = update.state.selection.main;
        const headLine = update.state.doc.lineAt(range.head);
        setActiveCursorLine(headLine.number);
        const startLine = update.state.doc.lineAt(range.from).number;
        const endPos =
          !range.empty && update.state.doc.lineAt(range.to).from === range.to
            ? range.to - 1
            : range.to;
        const endLine = Math.max(startLine, update.state.doc.lineAt(endPos).number);
        const nextCursor: CodeCursorInfo = {
          line: headLine.number,
          column: range.head - headLine.from + 1,
          selectionLength: range.to - range.from,
          selectedLines: range.empty ? 0 : endLine - startLine + 1,
        };
        const prev = lastCursorRef.current;
        if (
          prev.line !== nextCursor.line ||
          prev.column !== nextCursor.column ||
          prev.selectionLength !== nextCursor.selectionLength ||
          prev.selectedLines !== nextCursor.selectedLines
        ) {
          lastCursorRef.current = nextCursor;
          callbacksRef.current.onCursorChange?.(nextCursor);
        }
        if (range.empty) {
          // On touch Safari/Chrome, tapping the docked selection toolbar or opening the
          // keyboard to type in the Note input can collapse DOM selection or trigger a
          // geometryChanged resize; never unmount while the user is tapping or typing a note.
          if (
            (update.selectionSet || update.docChanged) &&
            !interactingWithSelectionBarRef.current &&
            !noteModeRef.current
          ) {
            setFloatingSelection(null);
            setNoteMode(false);
          }
        } else {
          setFloatingSelection(computeFloatingSelection(update.view));
        }
      }
    });

    const state = EditorState.create({
      doc: contents,
      extensions: [
        compartments.breakpoints.of(
          compactMobile
            ? []
            : buildBreakpointGutterExtension(
                breakpoints,
                (line) => callbacksRef.current.onToggleBreakpoint(line),
                (line) => callbacksRef.current.onEditBreakpointCondition?.(line),
              ),
        ),
        compartments.gitDiff.of(buildGitDiffGutterExtension(gitDiffMarkers)),
        lineNumbers(),
        highlightActiveLineGutter(),
        compartments.foldGutter.of(compactMobile ? [] : foldGutter()),
        compartments.blame.of(
          buildBlameExtension(blameLines, blameEnabled, blameDisplayMode, 1, (hash) =>
            callbacksRef.current.onBlameCommitClick?.(hash),
          ),
        ),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        compartments.lintGutter.of(compactMobile ? [] : lintGutter()),
        compartments.lint.of(linter(() => [])),
        compartments.completion.of(
          autocompletion({
            override: extraCompletionSource ? [extraCompletionSource, localSource] : [localSource],
            activateOnTyping: true,
            maxRenderedOptions: 40,
          }),
        ),
        compartments.theme.of(getCodeEditorThemeExtension(theme, compactMobile)),
        compartments.language.of([]),
        compartments.wordWrap.of(wordWrap ? EditorView.lineWrapping : []),
        compartments.readOnly.of(EditorState.readOnly.of(readOnly)),
        compartments.debugLine.of(buildActiveDebugLineExtension(activeDebugLine)),
        hoverExt,
        cmdClickDefExt,
        customKeymap,
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
        ]),
        updateListener,
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      if (viewRef.current === view) {
        viewRef.current = null;
      }
    };
    // Intentionally recreate EditorView only when switching files or forcing an explicit reload
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relativePath, reloadNonce]);

  // Sync external document updates (e.g. file finished loading after initial empty mount)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (contents === lastEmittedContentsRef.current) return;
    const currentText = view.state.doc.toString();
    if (currentText === contents) {
      lastEmittedContentsRef.current = contents;
      return;
    }
    applyingExternalRef.current = true;
    lastEmittedContentsRef.current = contents;
    view.dispatch({
      changes: { from: 0, to: currentText.length, insert: contents },
    });
    applyingExternalRef.current = false;
  }, [contents]);

  // Lazily load and swap the syntax grammar when language changes
  useEffect(() => {
    let cancelled = false;
    void loadCodeLanguageExtension(languageId).then((langExt) => {
      if (cancelled) return;
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: compartments.language.reconfigure(langExt) });
    });
    return () => {
      cancelled = true;
    };
  }, [compartments.language, languageId, relativePath, reloadNonce]);

  // Theme compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.theme.reconfigure(getCodeEditorThemeExtension(theme, compactMobile)),
    });
  }, [compactMobile, compartments.theme, theme]);

  // Fold & lint gutter compartments (stripped on mobile portrait for wider code viewport)
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        compartments.foldGutter.reconfigure(compactMobile ? [] : foldGutter()),
        compartments.lintGutter.reconfigure(compactMobile ? [] : lintGutter()),
      ],
    });
  }, [compactMobile, compartments.foldGutter, compartments.lintGutter]);

  // Word wrap compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.wordWrap.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [compartments.wordWrap, wordWrap]);

  // Read-only compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.readOnly.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [compartments.readOnly, readOnly]);

  // Completion compartment (merges LSP source + local Tier-1 source)
  useEffect(() => {
    const localSource = createLocalCompletionSource({
      languageId,
      relativePath,
      getWorkspaceFiles: () => callbacksRef.current.getWorkspaceFiles(),
    });
    viewRef.current?.dispatch({
      effects: compartments.completion.reconfigure(
        autocompletion({
          override: extraCompletionSource ? [extraCompletionSource, localSource] : [localSource],
          activateOnTyping: true,
          maxRenderedOptions: 40,
        }),
      ),
    });
  }, [compartments.completion, extraCompletionSource, languageId, relativePath]);

  // Breakpoint gutter compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.breakpoints.reconfigure(
        compactMobile
          ? []
          : buildBreakpointGutterExtension(
              breakpoints,
              (line) => callbacksRef.current.onToggleBreakpoint(line),
              (line) => callbacksRef.current.onEditBreakpointCondition?.(line),
            ),
      ),
    });
  }, [breakpoints, compactMobile, compartments.breakpoints]);

  // Git diff gutter compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.gitDiff.reconfigure(buildGitDiffGutterExtension(gitDiffMarkers)),
    });
  }, [compartments.gitDiff, gitDiffMarkers]);

  // Blame compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.blame.reconfigure(
        buildBlameExtension(blameLines, blameEnabled, blameDisplayMode, activeCursorLine, (hash) =>
          callbacksRef.current.onBlameCommitClick?.(hash),
        ),
      ),
    });
  }, [activeCursorLine, blameDisplayMode, blameEnabled, blameLines, compartments.blame]);

  // Active debug line highlight compartment
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.debugLine.reconfigure(buildActiveDebugLineExtension(activeDebugLine)),
    });
  }, [activeDebugLine, compartments.debugLine]);

  // Diagnostics / lint compartment
  useEffect(() => {
    const nextDiagnostics = diagnostics ?? [];
    viewRef.current?.dispatch({
      effects: compartments.lint.reconfigure(linter(() => nextDiagnostics, { delay: 50 })),
    });
  }, [compartments.lint, diagnostics, relativePath, reloadNonce]);

  // Jump & center on requested line/column
  useEffect(() => {
    if (!revealLine || revealLine < 1) return;
    const view = viewRef.current;
    if (!view) return;
    const targetLine = Math.min(revealLine, view.state.doc.lines);
    const lineObj = view.state.doc.line(targetLine);
    const offset =
      revealColumn && revealColumn > 1 ? Math.min(lineObj.length, revealColumn - 1) : 0;
    const pos = lineObj.from + offset;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
    if (revealRequestId > 0) {
      callbacksRef.current.onRevealHandled?.(revealRequestId);
    }
  }, [revealColumn, revealLine, revealRequestId]);

  const selectionRangeLabel = floatingSelection
    ? floatingSelection.startLine === floatingSelection.endLine
      ? `L${floatingSelection.startLine}`
      : `L${floatingSelection.startLine}-${floatingSelection.endLine}`
    : "";

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      data-code-editor-viewport
    >
      <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />
      {floatingSelection && compactMobile ? (
        <div
          data-code-selection-toolbar="mobile-docked"
          className="z-20 flex shrink-0 flex-col gap-1.5 border-t border-border bg-popover/95 px-2 py-2 shadow-sm backdrop-blur-sm"
          onTouchStart={() => {
            // React attaches onTouchStart passively; flag interaction without preventDefault.
            interactingWithSelectionBarRef.current = true;
            window.setTimeout(() => {
              interactingWithSelectionBarRef.current = false;
            }, 350);
          }}
          onPointerDown={(event) => {
            interactingWithSelectionBarRef.current = true;
            window.setTimeout(() => {
              interactingWithSelectionBarRef.current = false;
            }, 350);
            if (
              !(
                event.target instanceof HTMLInputElement ||
                event.target instanceof HTMLTextAreaElement
              )
            ) {
              event.preventDefault();
            }
          }}
          onMouseDown={(event) => {
            if (
              !(
                event.target instanceof HTMLInputElement ||
                event.target instanceof HTMLTextAreaElement
              )
            ) {
              event.preventDefault();
            }
          }}
        >
          <div className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
              {selectionRangeLabel}
            </span>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-8 gap-1 px-2 text-xs font-medium touch-manipulation"
              onClick={() => {
                interactingWithSelectionBarRef.current = false;
                onReferenceInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                  selectedText: floatingSelection.selectedText,
                });
                setFloatingSelection(null);
                setNoteMode(false);
              }}
            >
              <MessageSquarePlus className="size-3.5 text-gold-500" />
              Quote
            </Button>
            <Button
              type="button"
              size="sm"
              variant={noteMode ? "default" : "ghost"}
              className="h-8 gap-1 px-2 text-xs touch-manipulation"
              onClick={() => {
                setNoteMode((prev) => !prev);
                setNoteText("");
              }}
            >
              <MessageCircle className="size-3.5" />
              Note
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-8 touch-manipulation"
              aria-label="Insert @file:line mention into chat"
              onClick={() => {
                interactingWithSelectionBarRef.current = false;
                onInsertMentionInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                });
                setFloatingSelection(null);
                setNoteMode(false);
              }}
            >
              <AtSign className="size-4" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-8 touch-manipulation"
              aria-label="Copy file:line reference"
              onClick={() => {
                const ref = `${referencePath ?? relativePath}:${floatingSelection.startLine}${
                  floatingSelection.endLine !== floatingSelection.startLine
                    ? `-${floatingSelection.endLine}`
                    : ""
                }`;
                void writeTextToClipboard(ref).then(() => {
                  toastManager.add({
                    type: "success",
                    title: "Copied reference",
                    description: ref,
                  });
                });
              }}
            >
              <Copy className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="ml-auto size-8 touch-manipulation"
              aria-label="Dismiss selection actions"
              onClick={() => {
                interactingWithSelectionBarRef.current = false;
                const view = viewRef.current;
                if (view) {
                  view.dispatch({ selection: { anchor: view.state.selection.main.head } });
                }
                setFloatingSelection(null);
                setNoteMode(false);
              }}
            >
              <X className="size-4" />
            </Button>
          </div>
          {noteMode ? (
            <div className="flex items-center gap-1.5 border-t border-border/70 pt-1.5">
              <input
                type="text"
                autoFocus
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                placeholder={`Ask or request change on ${selectionRangeLabel}…`}
                className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-base text-foreground outline-none focus:border-primary"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setNoteMode(false);
                    return;
                  }
                  if (event.key === "Enter" && noteText.trim().length > 0) {
                    event.preventDefault();
                    interactingWithSelectionBarRef.current = false;
                    onReferenceInChat({
                      startLine: floatingSelection.startLine,
                      endLine: floatingSelection.endLine,
                      selectedText: floatingSelection.selectedText,
                      note: noteText.trim(),
                    });
                    setFloatingSelection(null);
                    setNoteMode(false);
                    setNoteText("");
                  }
                }}
              />
              <Button
                type="button"
                size="icon"
                variant="default"
                className="size-9 shrink-0 touch-manipulation"
                disabled={noteText.trim().length === 0}
                aria-label="Send note to chat"
                onClick={() => {
                  if (!noteText.trim()) return;
                  interactingWithSelectionBarRef.current = false;
                  onReferenceInChat({
                    startLine: floatingSelection.startLine,
                    endLine: floatingSelection.endLine,
                    selectedText: floatingSelection.selectedText,
                    note: noteText.trim(),
                  });
                  setFloatingSelection(null);
                  setNoteMode(false);
                  setNoteText("");
                }}
              >
                <Send className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : floatingSelection ? (
        <div
          data-code-selection-toolbar
          className="absolute z-30 flex flex-col gap-1.5 rounded-lg border border-border bg-popover/95 p-1 shadow-lg backdrop-blur-sm"
          style={{ top: floatingSelection.top, left: floatingSelection.left }}
          onMouseDown={(event) => {
            // Keep CodeMirror selection intact when clicking toolbar buttons
            if (
              !(
                event.target instanceof HTMLInputElement ||
                event.target instanceof HTMLTextAreaElement
              )
            ) {
              event.preventDefault();
            }
          }}
        >
          <div className="flex items-center gap-0.5">
            <span className="px-1.5 font-mono text-[10px] text-muted-foreground">
              {selectionRangeLabel}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 gap-1 px-2 text-[11px] font-medium"
              onClick={() => {
                onReferenceInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                  selectedText: floatingSelection.selectedText,
                });
                setFloatingSelection(null);
                setNoteMode(false);
              }}
            >
              <MessageSquarePlus className="size-3.5 text-gold-500" />
              Reference in Chat
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 gap-1 px-1.5 text-[11px]"
              title="Add a note about this code for the chat"
              onClick={() => {
                setNoteMode((prev) => !prev);
                setNoteText("");
              }}
            >
              <MessageCircle className="size-3.5" />
              Note
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-6"
              title="Insert @file:line mention into chat"
              aria-label="Insert @file:line mention into chat"
              onClick={() => {
                onInsertMentionInChat({
                  startLine: floatingSelection.startLine,
                  endLine: floatingSelection.endLine,
                });
                setFloatingSelection(null);
                setNoteMode(false);
              }}
            >
              <AtSign className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              className="size-6"
              title="Copy file:line reference"
              aria-label="Copy file:line reference"
              onClick={() => {
                const ref = `${referencePath ?? relativePath}:${floatingSelection.startLine}${
                  floatingSelection.endLine !== floatingSelection.startLine
                    ? `-${floatingSelection.endLine}`
                    : ""
                }`;
                void writeTextToClipboard(ref).then(() => {
                  toastManager.add({
                    type: "success",
                    title: "Copied reference",
                    description: ref,
                  });
                });
              }}
            >
              <Copy className="size-3" />
            </Button>
          </div>
          {noteMode ? (
            <div className="flex items-center gap-1 border-t border-border/70 px-1 pt-1">
              <input
                type="text"
                autoFocus
                value={noteText}
                onChange={(event) => setNoteText(event.target.value)}
                placeholder={`Ask or request change on ${selectionRangeLabel}…`}
                className="h-6 w-60 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setNoteMode(false);
                    return;
                  }
                  if (event.key === "Enter" && noteText.trim().length > 0) {
                    event.preventDefault();
                    onReferenceInChat({
                      startLine: floatingSelection.startLine,
                      endLine: floatingSelection.endLine,
                      selectedText: floatingSelection.selectedText,
                      note: noteText.trim(),
                    });
                    setFloatingSelection(null);
                    setNoteMode(false);
                    setNoteText("");
                  }
                }}
              />
              <Button
                type="button"
                size="icon-xs"
                variant="default"
                className="size-6"
                disabled={noteText.trim().length === 0}
                aria-label="Send note to chat"
                onClick={() => {
                  if (!noteText.trim()) return;
                  onReferenceInChat({
                    startLine: floatingSelection.startLine,
                    endLine: floatingSelection.endLine,
                    selectedText: floatingSelection.selectedText,
                    note: noteText.trim(),
                  });
                  setFloatingSelection(null);
                  setNoteMode(false);
                  setNoteText("");
                }}
              >
                <Send className="size-3" />
              </Button>
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="size-6"
                aria-label="Cancel note"
                onClick={() => setNoteMode(false)}
              >
                <X className="size-3" />
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
