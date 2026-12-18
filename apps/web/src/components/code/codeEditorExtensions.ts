import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  gutter,
  GutterMarker,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";

import type { CodeBlameDisplayMode, CodeBreakpoint } from "./codeIdeStore";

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

export interface FloatingSelectionState {
  readonly startLine: number;
  readonly endLine: number;
  readonly selectedText: string;
  readonly top: number;
  readonly left: number;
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

export function buildBreakpointGutterExtension(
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

export function buildGitDiffGutterExtension(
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

export function buildBlameExtension(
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

export function buildActiveDebugLineExtension(
  activeDebugLine: number | null | undefined,
): Extension {
  if (!activeDebugLine || activeDebugLine < 1) return [];
  return EditorView.decorations.compute(["doc"], (state): DecorationSet => {
    if (activeDebugLine > state.doc.lines) return Decoration.none;
    const lineObj = state.doc.line(activeDebugLine);
    const builder = new RangeSetBuilder<Decoration>();
    builder.add(lineObj.from, lineObj.from, Decoration.line({ class: "cm-debug-active-line" }));
    return builder.finish();
  });
}
