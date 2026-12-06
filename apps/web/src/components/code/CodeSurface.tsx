import type {
  CodeDebugSessionSnapshot,
  CodeDiagnostic,
  EditorId,
  EnvironmentId,
  ProjectWriteFileResult,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  CompletionContext,
  CompletionResult,
  CompletionSource,
} from "@codemirror/autocomplete";
import type { Diagnostic } from "@codemirror/lint";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  ChevronRight,
  Code2,
  FolderOpen,
  GitBranch,
  History,
  LoaderCircle,
  MessageSquarePlus,
  PanelBottom,
  PanelLeft,
  RotateCcw,
  Search,
  Sparkles,
  Terminal as TerminalIcon,
  WrapText,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon";
import {
  FileSaveCoordinator,
  type FileSaveFailureClassification,
  type FileSaveStatus,
} from "~/components/files/fileSaveCoordinator";
import { nextFileCommentId } from "~/components/files/fileCommentAnnotations";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
  useProjectEntriesQuery,
  useProjectFileQuery,
} from "~/components/files/projectFilesQueryState";
import { confirmInApp } from "~/components/ui/appConfirm";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useTheme } from "~/hooks/useTheme";
import { cn, isMacPlatform } from "~/lib/utils";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { codeIdeRpc } from "~/state/code";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { resolvePathLinkTarget } from "~/terminal-links";

import { CodeDebugConsole, CodeDebugSidebar } from "./CodeDebugPanel";
import {
  CodeEditorViewport,
  type CodeBlameLineInfo,
  type CodeCursorInfo,
  type CodeEditorApi,
  type CodeSelectionReference,
} from "./CodeEditorViewport";
import { CodeExternalFolderDialog } from "./CodeExternalFolderDialog";
import {
  CodeGitHistorySidebar,
  CodeRevisionDiffViewer,
  formatRelativeGitTime,
} from "./CodeGitHistoryPanel";
import { CodeIdeSidebar } from "./CodeIdeSidebar";
import {
  resolveCodeSurfaceLayoutMode,
  resolveEffectiveBlameEnabled,
  resolveEffectiveCodeWordWrap,
} from "./codeLayoutMode";
import {
  CodeMobileAccessoryBar,
  CodeMobileDrawerSheet,
  type CodeMobileDrawerTab,
  CodeMobileEmptyState,
  CodeMobileHeader,
  CodeMobileStatusBar,
  useMobileCodeViewportState,
} from "./CodeMobileChrome";
import { CodeQuickOpenDialog, type CodeQuickOpenMode } from "./CodeQuickOpenDialog";
import {
  type CodeBreakpoint,
  isSameWorkspaceRoot,
  selectThreadCodeIdeState,
  useCodeIdeStore,
} from "./codeIdeStore";
import { extractDocumentSymbols, findEnclosingSymbol } from "./codeSymbols";
import { CODE_LANGUAGES, detectCodeLanguage, getCodeLanguageSpec } from "./languageRegistry";

export interface CodeDiagnosticItem {
  readonly filePath: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source?: string | undefined;
}

export interface CodeSurfaceSaveControlHandle {
  readonly pauseAutoSave: () => void;
  readonly resumeAutoSave: () => void;
  readonly discard: () => void;
}

export interface CodeSurfaceProps {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly onPendingChange?: ((relativePath: string, pending: boolean) => void) | undefined;
  readonly onReturnToChat?: (() => void) | undefined;
  readonly saveControlRef?: React.RefObject<CodeSurfaceSaveControlHandle | null> | undefined;
}

const CODE_SAVE_DEBOUNCE_MS = 500;
const EMPTY_BREAKPOINTS: ReadonlyArray<CodeBreakpoint> = [];
const EMPTY_DIAGNOSTICS: ReadonlyArray<Diagnostic> = [];
const EMPTY_DIAGNOSTIC_ITEMS: ReadonlyArray<CodeDiagnosticItem> = [];
const EMPTY_RECENT_FOLDERS: ReadonlyArray<string> = [];

function basename(pathValue: string): string {
  const slash = pathValue.lastIndexOf("/");
  return slash >= 0 ? pathValue.slice(slash + 1) : pathValue;
}

function fileMtimeKey(environmentId: EnvironmentId, cwd: string, relativePath: string): string {
  return `${environmentId}:${cwd}:${relativePath}`;
}

function lineColumnToDocOffset(normalizedContents: string, line: number, column: number): number {
  const lines = normalizedContents.split("\n");
  const clampedLine = Math.max(1, Math.min(line, lines.length));
  let offset = 0;
  for (let i = 0; i < clampedLine - 1; i += 1) {
    offset += (lines[i]?.length ?? 0) + 1;
  }
  const lineText = lines[clampedLine - 1] ?? "";
  return offset + Math.max(0, Math.min(column - 1, lineText.length));
}

function toCodeMirrorDiagnostics(
  contents: string,
  diagnostics: ReadonlyArray<CodeDiagnostic>,
): ReadonlyArray<Diagnostic> {
  if (diagnostics.length === 0) return EMPTY_DIAGNOSTICS;
  // CodeMirror normalizes CRLF to LF in its internal document representation.
  const normalized = contents.includes("\r") ? contents.replace(/\r\n?/g, "\n") : contents;
  const maxLen = normalized.length;
  return diagnostics.map((diag) => {
    const from = Math.min(maxLen, lineColumnToDocOffset(normalized, diag.line, diag.column));
    const rawTo = Math.min(maxLen, lineColumnToDocOffset(normalized, diag.endLine, diag.endColumn));
    const to = Math.max(from, rawTo === from ? Math.min(maxLen, from + 1) : rawTo);
    return {
      from,
      to,
      severity: diag.severity,
      message: diag.message,
      ...(diag.source ? { source: diag.source } : {}),
    };
  });
}

function isDebugSnapshotUnchanged(
  prev: CodeDebugSessionSnapshot | null,
  next: CodeDebugSessionSnapshot,
): boolean {
  if (!prev || prev.sessionId !== next.sessionId) return false;
  if (
    prev.status !== next.status ||
    prev.stopReason !== next.stopReason ||
    prev.errorMessage !== next.errorMessage ||
    prev.callFrames.length !== next.callFrames.length ||
    prev.scopes.length !== next.scopes.length ||
    prev.consoleEntries.length !== next.consoleEntries.length
  ) {
    return false;
  }
  const prevTop = prev.callFrames[0];
  const nextTop = next.callFrames[0];
  if (
    prevTop?.id !== nextTop?.id ||
    prevTop?.line !== nextTop?.line ||
    prevTop?.relativePath !== nextTop?.relativePath
  ) {
    return false;
  }
  const prevLastLog = prev.consoleEntries.at(-1)?.id;
  const nextLastLog = next.consoleEntries.at(-1)?.id;
  if (prevLastLog !== nextLastLog) return false;
  for (let i = 0; i < prev.scopes.length; i += 1) {
    if (prev.scopes[i]?.variables.length !== next.scopes[i]?.variables.length) return false;
  }
  return true;
}

function classifyWriteFileFailure(
  result: Extract<AtomCommandResult<ProjectWriteFileResult, unknown>, { _tag: "Failure" }>,
): FileSaveFailureClassification {
  const cause: unknown = squashAtomCommandFailure(result);
  if (typeof cause === "object" && cause !== null && "failure" in cause) {
    const failure = (cause as { failure?: unknown }).failure;
    if (failure === "file_conflict") {
      const diskMtimeMs =
        "diskMtimeMs" in cause &&
        typeof (cause as { diskMtimeMs?: unknown }).diskMtimeMs === "number"
          ? (cause as { diskMtimeMs: number }).diskMtimeMs
          : undefined;
      return {
        kind: "conflict",
        ...(diskMtimeMs !== undefined ? { diskMtimeMs } : {}),
        message: "This file changed on disk since you opened it.",
      };
    }
  }
  return {
    kind: "error",
    message: cause instanceof Error ? cause.message : "Failed to save file.",
  };
}

function isBinaryPreviewPath(relativePath: string): boolean {
  return (
    isWorkspaceImagePreviewPath(relativePath) ||
    isWorkspaceVideoPreviewPath(relativePath) ||
    isWorkspaceAudioPreviewPath(relativePath) ||
    isWorkspacePdfPreviewPath(relativePath) ||
    isWorkspaceModelPreviewPath(relativePath)
  );
}

function SaveStatusBadge({
  status,
  onSaveNow,
  onRetry,
}: {
  readonly status: FileSaveStatus;
  readonly onSaveNow: () => void;
  readonly onRetry: () => void;
}) {
  if (status.kind === "idle") return null;
  if (status.kind === "dirty") {
    return (
      <button
        type="button"
        onClick={onSaveNow}
        className="relative inline-flex min-h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-amber-700 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-amber-500/12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-amber-300"
        title="Save now (⌘S)"
      >
        <span className="size-1.5 rounded-full bg-amber-500" />
        Unsaved
      </button>
    );
  }
  if (status.kind === "saving") {
    return (
      <span className="inline-flex h-5 items-center gap-1 px-1.5 text-[11px] text-muted-foreground">
        <LoaderCircle className="size-3 animate-spin" />
        Saving…
      </span>
    );
  }
  if (status.kind === "saved") {
    return (
      <span className="inline-flex h-5 items-center gap-1 px-1.5 text-[11px] text-muted-foreground">
        <Check className="size-3 text-emerald-500" />
        Saved
      </span>
    );
  }
  if (status.kind === "conflict") {
    return (
      <span className="inline-flex h-5 items-center gap-1 rounded bg-amber-500/15 px-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
        <AlertTriangle className="size-3" />
        Conflict
      </span>
    );
  }
  return (
    <span className="inline-flex h-5 items-center gap-1 rounded bg-destructive/15 px-1.5 text-[11px] text-destructive">
      <AlertTriangle className="size-3" />
      <span>Save failed</span>
      <button type="button" onClick={onRetry} className="underline">
        Retry
      </button>
    </span>
  );
}

export default function CodeSurface({
  environmentId,
  cwd,
  projectName,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  onPendingChange,
  onReturnToChat,
  saveControlRef,
}: CodeSurfaceProps) {
  const { resolvedTheme } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const isNarrowViewport = useMediaQuery("(max-width: 639px)");
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const layoutMode = resolveCodeSurfaceLayoutMode({
    isNarrowViewport,
    containerWidth,
  });
  const isMobilePortrait = layoutMode === "mobile-portrait";
  const { keyboardInset, hasTouchKeyboardFocus } = useMobileCodeViewportState(
    isMobilePortrait,
    containerRef,
  );
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const [mobileDrawerTab, setMobileDrawerTab] = useState<CodeMobileDrawerTab | null>(null);
  const [selectionNoteMode, setSelectionNoteMode] = useState(false);

  // Close mobile-only overlay drawer if the user widens back into desktop IDE mode.
  useEffect(() => {
    if (!isMobilePortrait) {
      setMobileDrawerTab(null);
    }
  }, [isMobilePortrait]);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const composerRef = useComposerHandleContext();

  const returnToChatAndFocusComposer = useCallback(() => {
    if (onReturnToChat) {
      onReturnToChat();
      // Wait for Base UI Sheet close lifecycle to release focus before focusing composer.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          composerRef?.current?.focusAtEnd();
        });
      });
      return;
    }
    composerRef?.current?.focusAtEnd();
  }, [composerRef, onReturnToChat]);
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const threadKey = scopedThreadKey(threadRef);

  const ideState = useCodeIdeStore((state) =>
    selectThreadCodeIdeState(state.byThreadKey, threadRef),
  );
  const recentExternalFolders = useCodeIdeStore(
    (state) => state.recentExternalFoldersByEnvId[environmentId] ?? EMPTY_RECENT_FOLDERS,
  );
  const customRootPath = ideState.customRootPath ?? null;
  const isExternalRoot = customRootPath !== null && !isSameWorkspaceRoot(customRootPath, cwd);
  const effectiveCwd = isExternalRoot ? customRootPath : cwd;
  const effectiveWorkspaceName = isExternalRoot
    ? inferProjectTitleFromPath(effectiveCwd)
    : projectName;
  const workspaceKey = `${environmentId}:${effectiveCwd}`;

  const pendingReveal = useCodeIdeStore(
    (state) => state.pendingRevealByThreadKey[threadKey] ?? null,
  );
  const workspaceBreakpoints = useCodeIdeStore(
    (state) => state.breakpointsByWorkspaceKey[workspaceKey] ?? EMPTY_BREAKPOINTS,
  );

  const openFileAction = useCodeIdeStore((state) => state.openFile);
  const setCustomRootPathAction = useCodeIdeStore((state) => state.setCustomRootPath);
  const clearPendingRevealAction = useCodeIdeStore((state) => state.clearPendingReveal);
  const setActiveTabAction = useCodeIdeStore((state) => state.setActiveTab);
  const closeTabAction = useCodeIdeStore((state) => state.closeTab);
  const closeOtherTabsAction = useCodeIdeStore((state) => state.closeOtherTabs);
  const closeAllTabsAction = useCodeIdeStore((state) => state.closeAllTabs);
  const retargetPathAction = useCodeIdeStore((state) => state.retargetPath);
  const removePathAction = useCodeIdeStore((state) => state.removePath);
  const setSidebarOpenAction = useCodeIdeStore((state) => state.setSidebarOpen);
  const toggleSidebarViewAction = useCodeIdeStore((state) => state.toggleSidebarView);
  const setSidebarWidthAction = useCodeIdeStore((state) => state.setSidebarWidth);
  const setBottomPanelOpenAction = useCodeIdeStore((state) => state.setBottomPanelOpen);
  const setBottomPanelTabAction = useCodeIdeStore((state) => state.setBottomPanelTab);
  const setBottomPanelHeightAction = useCodeIdeStore((state) => state.setBottomPanelHeight);
  const toggleBlameAction = useCodeIdeStore((state) => state.toggleBlame);
  const setBlameDisplayModeAction = useCodeIdeStore((state) => state.setBlameDisplayMode);
  const setLanguageOverrideAction = useCodeIdeStore((state) => state.setLanguageOverride);
  const toggleBreakpointAction = useCodeIdeStore((state) => state.toggleBreakpoint);
  const setBreakpointConditionAction = useCodeIdeStore((state) => state.setBreakpointCondition);
  const toggleBreakpointEnabledAction = useCodeIdeStore((state) => state.toggleBreakpointEnabled);
  const removeBreakpointAction = useCodeIdeStore((state) => state.removeBreakpoint);
  const retargetWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.retargetWorkspaceBreakpoints,
  );
  const removeWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.removeWorkspaceBreakpoints,
  );
  const clearWorkspaceBreakpointsAction = useCodeIdeStore(
    (state) => state.clearWorkspaceBreakpoints,
  );

  const activeTabPath = ideState.activeTabPath;
  const isBinary = activeTabPath !== null && isBinaryPreviewPath(activeTabPath);
  const entriesQuery = useProjectEntriesQuery(environmentId, effectiveCwd);
  const fileQuery = useProjectFileQuery(
    environmentId,
    effectiveCwd,
    activeTabPath,
    activeTabPath !== null && !isBinary,
  );
  const vcsStatusQuery = useEnvironmentQuery(
    vcsEnvironment.status({ environmentId, input: { cwd: effectiveCwd } }),
  );
  const vcsStatus = vcsStatusQuery.data ?? null;
  const [externalFolderDialogOpen, setExternalFolderDialogOpen] = useState(false);

  const formatChatReferencePath = useCallback(
    (relativePath: string) =>
      isExternalRoot ? resolvePathLinkTarget(relativePath, effectiveCwd) : relativePath,
    [effectiveCwd, isExternalRoot],
  );

  const workspaceFilePaths = useMemo(
    () =>
      (entriesQuery.data?.entries ?? [])
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.path),
    [entriesQuery.data?.entries],
  );
  const workspaceFilePathsRef = useRef<ReadonlyArray<string>>(workspaceFilePaths);
  useEffect(() => {
    workspaceFilePathsRef.current = workspaceFilePaths;
  }, [workspaceFilePaths]);

  const [wordWrapOverride, setWordWrapOverride] = useState<boolean | null>(null);
  const [mobileBlameOverride, setMobileBlameOverride] = useState<boolean | null>(null);
  const effectiveWordWrap = resolveEffectiveCodeWordWrap({
    layoutMode,
    userOverride: wordWrapOverride,
  });
  const effectiveBlameEnabled = resolveEffectiveBlameEnabled({
    layoutMode,
    blameEnabled: ideState.blameEnabled,
    mobileBlameOverride,
  });
  const [quickOpenMode, setQuickOpenMode] = useState<CodeQuickOpenMode | null>(null);
  const [cursorInfo, setCursorInfo] = useState<CodeCursorInfo>({
    line: 1,
    column: 1,
    selectionLength: 0,
    selectedLines: 0,
  });
  const [editorReloadNonce, setEditorReloadNonce] = useState(0);
  const [saveStatusByPath, setSaveStatusByPath] = useState<ReadonlyMap<string, FileSaveStatus>>(
    () => new Map(),
  );
  const [dirtyPaths, setDirtyPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [conditionDialog, setConditionDialog] = useState<{
    readonly relativePath: string;
    readonly line: number;
    readonly value: string;
  } | null>(null);

  // -------------------------------------------------------------------------
  // Git Author Blame, Working Diff Gutter Markers & Revision History (M3)
  // -------------------------------------------------------------------------
  const [selectedRevisionHash, setSelectedRevisionHash] = useState<string | null>(null);
  useEffect(() => {
    setSelectedRevisionHash(null);
  }, [activeTabPath]);

  const blameQuery = useEnvironmentQuery(
    activeTabPath && !isBinary && effectiveBlameEnabled
      ? codeIdeRpc.gitBlame({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: activeTabPath },
        })
      : null,
  );
  const diffMarkersQuery = useEnvironmentQuery(
    activeTabPath && !isBinary
      ? codeIdeRpc.gitWorkingDiffMarkers({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: activeTabPath },
        })
      : null,
  );

  const blameLines = useMemo<ReadonlyMap<number, CodeBlameLineInfo> | undefined>(() => {
    const rawLines = blameQuery.data?.lines;
    if (!rawLines || rawLines.length === 0) return undefined;
    const map = new Map<number, CodeBlameLineInfo>();
    for (const entry of rawLines) {
      map.set(entry.line, {
        hash: entry.hash,
        shortHash: entry.shortHash,
        authorName: entry.authorName,
        relativeTime: entry.isUncommitted
          ? "Uncommitted"
          : formatRelativeGitTime(entry.authoredAtIso),
        summary: entry.summary,
        isUncommitted: entry.isUncommitted,
      });
    }
    return map;
  }, [blameQuery.data?.lines]);

  const gitDiffMarkers = useMemo<
    ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined
  >(() => {
    const rawMarkers = diffMarkersQuery.data?.markers;
    if (!rawMarkers || rawMarkers.length === 0) return undefined;
    return new Map(rawMarkers.map((m) => [m.line, m.kind] as const));
  }, [diffMarkersQuery.data?.markers]);

  // -------------------------------------------------------------------------
  // Language Intelligence: Built-in TypeScript Service + Host LSP Bridge (M4)
  // -------------------------------------------------------------------------
  const activeLanguageSpec = useMemo(() => {
    if (!activeTabPath) return getCodeLanguageSpec("plaintext");
    const override = ideState.languageOverrides[activeTabPath];
    return override ? getCodeLanguageSpec(override) : detectCodeLanguage(activeTabPath);
  }, [activeTabPath, ideState.languageOverrides]);

  const lspStatusQuery = useEnvironmentQuery(
    codeIdeRpc.lspStatus({
      environmentId,
      input: {
        cwd: effectiveCwd,
        ...(activeTabPath ? { languageId: activeLanguageSpec.lspLanguageId } : {}),
      },
    }),
  );
  const lspSyncDocumentCmd = useAtomCommand(codeIdeRpc.lspSyncDocument, { reportFailure: false });
  const lspCompleteCmd = useAtomCommand(codeIdeRpc.lspComplete, { reportFailure: false });
  const lspHoverCmd = useAtomCommand(codeIdeRpc.lspHover, { reportFailure: false });
  const lspDefinitionCmd = useAtomCommand(codeIdeRpc.lspDefinition, { reportFailure: false });

  const [lspDiagnosticsByPath, setLspDiagnosticsByPath] = useState<
    ReadonlyMap<string, ReadonlyArray<CodeDiagnostic>>
  >(() => new Map());
  const [liveLspEngine, setLiveLspEngine] = useState<string | null>(null);
  const docVersionRef = useRef(1);
  const activeContents = fileQuery.data?.contents ?? "";
  const activeContentsRef = useRef(activeContents);
  useEffect(() => {
    activeContentsRef.current = activeContents;
  }, [activeContents]);

  useEffect(() => {
    setLiveLspEngine(null);
  }, [activeLanguageSpec.id, activeTabPath, effectiveCwd]);

  const previousEffectiveCwdRef = useRef(effectiveCwd);
  const dirtyPathsRef = useRef(dirtyPaths);
  dirtyPathsRef.current = dirtyPaths;
  useEffect(() => {
    const previousCwd = previousEffectiveCwdRef.current;
    if (previousCwd === effectiveCwd) return;
    previousEffectiveCwdRef.current = effectiveCwd;
    if (dirtyPathsRef.current.size > 0) {
      for (const dirtyPath of dirtyPathsRef.current) {
        onPendingChange?.(dirtyPath, false);
      }
      setDirtyPaths(new Set());
    }
    setSaveStatusByPath(new Map());
    expectedMtimeMsByPathRef.current.clear();
    setLspDiagnosticsByPath(new Map());
    setSelectedRevisionHash(null);
    setConditionDialog(null);
    setMobileDrawerTab(null);
    setDebugSession(null);
    setDebugBusy(false);
  }, [effectiveCwd, onPendingChange]);

  useEffect(() => {
    if (!activeTabPath || isBinary || fileQuery.data === null) return;
    if (activeLanguageSpec.id === "plaintext") {
      setLiveLspEngine("Basic");
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      const version = docVersionRef.current++;
      void lspSyncDocumentCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          relativePath: activeTabPath,
          languageId: activeLanguageSpec.lspLanguageId,
          contents: activeContents,
          version,
        },
      }).then((result) => {
        if (cancelled || result._tag !== "Success") return;
        setLiveLspEngine(result.value.engine);
        setLspDiagnosticsByPath((prev) => {
          const next = new Map(prev);
          if (result.value.diagnostics.length === 0) next.delete(activeTabPath);
          else next.set(activeTabPath, result.value.diagnostics);
          return next;
        });
      });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    activeContents,
    activeLanguageSpec.id,
    activeLanguageSpec.lspLanguageId,
    activeTabPath,
    effectiveCwd,
    environmentId,
    fileQuery.data,
    isBinary,
    lspSyncDocumentCmd,
  ]);

  const diagnosticsItems = useMemo<ReadonlyArray<CodeDiagnosticItem>>(() => {
    if (lspDiagnosticsByPath.size === 0) return EMPTY_DIAGNOSTIC_ITEMS;
    const all: CodeDiagnosticItem[] = [];
    for (const [filePath, list] of lspDiagnosticsByPath.entries()) {
      for (const d of list) {
        all.push({
          filePath,
          line: d.line,
          column: d.column,
          endLine: d.endLine,
          endColumn: d.endColumn,
          severity: d.severity,
          message: d.message,
          ...(d.source ? { source: d.source } : {}),
        });
      }
    }
    return all;
  }, [lspDiagnosticsByPath]);

  const activeFileRawDiagnostics = activeTabPath
    ? lspDiagnosticsByPath.get(activeTabPath)
    : undefined;
  const editorDiagnostics = useMemo<ReadonlyArray<Diagnostic>>(() => {
    if (!activeFileRawDiagnostics || activeFileRawDiagnostics.length === 0) {
      return EMPTY_DIAGNOSTICS;
    }
    return toCodeMirrorDiagnostics(activeContents, activeFileRawDiagnostics);
  }, [activeContents, activeFileRawDiagnostics]);

  const lspEngineLabel = liveLspEngine ?? lspStatusQuery.data?.activeEngine ?? "Basic";

  const lspCompletionSource = useMemo<CompletionSource | null>(() => {
    if (!activeTabPath || isBinary || activeLanguageSpec.id === "plaintext") return null;
    const lspLanguageId = activeLanguageSpec.lspLanguageId;
    return async (context: CompletionContext): Promise<CompletionResult | null> => {
      const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]*/);
      const lineObj = context.state.doc.lineAt(context.pos);
      const beforeCursor = lineObj.text.slice(0, context.pos - lineObj.from);
      const isTrigger = beforeCursor.endsWith(".") || beforeCursor.endsWith("::");
      if (!context.explicit && !isTrigger && (!word || word.to - word.from < 2)) {
        return null;
      }
      const res = await lspCompleteCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          relativePath: activeTabPath,
          languageId: lspLanguageId,
          contents: context.state.doc.toString(),
          line: lineObj.number,
          column: context.pos - lineObj.from + 1,
        },
      });
      if (res._tag !== "Success" || res.value.items.length === 0) return null;
      return {
        from: word ? word.from : context.pos,
        options: res.value.items.map((item) => ({
          label: item.label,
          type: item.kind,
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.documentation ? { info: item.documentation } : {}),
          ...(item.insertText ? { apply: item.insertText } : {}),
          boost: 10,
        })),
        validFor: /^[A-Za-z0-9_$]*$/,
      };
    };
  }, [
    activeLanguageSpec.id,
    activeLanguageSpec.lspLanguageId,
    activeTabPath,
    effectiveCwd,
    environmentId,
    isBinary,
    lspCompleteCmd,
  ]);

  const lspHoverProvider = useMemo(
    () =>
      activeTabPath && !isBinary && activeLanguageSpec.id !== "plaintext"
        ? async (line: number, column: number): Promise<string | null> => {
            const res = await lspHoverCmd({
              environmentId,
              input: {
                cwd: effectiveCwd,
                relativePath: activeTabPath,
                languageId: activeLanguageSpec.lspLanguageId,
                contents: activeContentsRef.current,
                line,
                column,
              },
            });
            return res._tag === "Success" ? res.value.contents : null;
          }
        : null,
    [
      activeLanguageSpec.id,
      activeLanguageSpec.lspLanguageId,
      activeTabPath,
      effectiveCwd,
      environmentId,
      isBinary,
      lspHoverCmd,
    ],
  );

  // -------------------------------------------------------------------------
  // Integrated Live Debugger: Node V8 Inspector CDP + Python bdb (M5)
  // -------------------------------------------------------------------------
  const debugStartCmd = useAtomCommand(codeIdeRpc.debugStart, { reportFailure: false });
  const debugControlCmd = useAtomCommand(codeIdeRpc.debugControl, { reportFailure: false });
  const debugSetBreakpointsCmd = useAtomCommand(codeIdeRpc.debugSetBreakpoints, {
    reportFailure: false,
  });
  const debugEvaluateCmd = useAtomCommand(codeIdeRpc.debugEvaluate, { reportFailure: false });
  const debugGetStateCmd = useAtomCommand(codeIdeRpc.debugGetState, { reportFailure: false });

  const [debugSession, setDebugSession] = useState<CodeDebugSessionSnapshot | null>(null);
  const [debugBusy, setDebugBusy] = useState(false);
  const lastPausedFrameKeyRef = useRef<string | null>(null);

  const activeDebugSessionId =
    debugSession &&
    (debugSession.status === "starting" ||
      debugSession.status === "running" ||
      debugSession.status === "paused")
      ? debugSession.sessionId
      : null;

  const debugStartGenRef = useRef(0);
  const effectiveCwdRef = useRef(effectiveCwd);
  effectiveCwdRef.current = effectiveCwd;

  const activeDebugSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeDebugSessionIdRef.current = activeDebugSessionId;
  }, [activeDebugSessionId]);
  useEffect(
    () => () => {
      debugStartGenRef.current += 1;
      const sessionId = activeDebugSessionIdRef.current;
      if (sessionId) {
        void debugControlCmd({
          environmentId,
          input: { sessionId, action: "stop" },
        });
      }
    },
    [debugControlCmd, effectiveCwd, environmentId],
  );

  // Poll active debug session state only while alive; recursive timeout guarantees
  // non-overlapping requests even over high-latency remote links.
  useEffect(() => {
    if (!activeDebugSessionId) return;
    let cancelled = false;
    let consecutiveFailures = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timeoutId = setTimeout(poll, delayMs);
    };
    const poll = () => {
      if (cancelled) return;
      void debugGetStateCmd({
        environmentId,
        input: { sessionId: activeDebugSessionId },
      })
        .then((res) => {
          if (cancelled) return;
          if (res._tag === "Success") {
            consecutiveFailures = 0;
            setDebugSession((prev) =>
              isDebugSnapshotUnchanged(prev, res.value) ? prev : res.value,
            );
            scheduleNext(450);
            return;
          }
          consecutiveFailures += 1;
          if (consecutiveFailures >= 2) {
            const cause = squashAtomCommandFailure(res);
            const detail =
              cause instanceof Error ? cause.message : "Debug session is no longer reachable.";
            setDebugSession((prev) =>
              prev && prev.sessionId === activeDebugSessionId
                ? {
                    ...prev,
                    status: "stopped",
                    callFrames: [],
                    scopes: [],
                    errorMessage: detail,
                  }
                : prev,
            );
            return;
          }
          scheduleNext(1_500);
        })
        .catch(() => {
          if (cancelled) return;
          consecutiveFailures += 1;
          if (consecutiveFailures < 2) {
            scheduleNext(1_500);
          }
        });
    };
    scheduleNext(450);
    return () => {
      cancelled = true;
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, [activeDebugSessionId, debugGetStateCmd, environmentId]);

  // Sync breakpoints into active debug session whenever they change
  useEffect(() => {
    if (!activeDebugSessionId) return;
    const enabledBps = workspaceBreakpoints
      .filter((bp) => bp.enabled)
      .map((bp) => ({
        relativePath: bp.relativePath,
        line: bp.line,
        ...(bp.condition ? { condition: bp.condition } : {}),
      }));
    void debugSetBreakpointsCmd({
      environmentId,
      input: { sessionId: activeDebugSessionId, breakpoints: enabledBps },
    });
  }, [activeDebugSessionId, debugSetBreakpointsCmd, environmentId, workspaceBreakpoints]);

  // Jump editor to top workspace frame when a new pause lands
  useEffect(() => {
    if (debugSession?.status !== "paused") {
      lastPausedFrameKeyRef.current = null;
      return;
    }
    const topFrame = debugSession.callFrames.find((frame) => frame.relativePath !== null);
    if (!topFrame || !topFrame.relativePath) return;
    const key = `${debugSession.sessionId}:${topFrame.id}:${topFrame.relativePath}:${topFrame.line}`;
    if (lastPausedFrameKeyRef.current === key) return;
    lastPausedFrameKeyRef.current = key;
    setSelectedRevisionHash(null);
    openFileAction(threadRef, topFrame.relativePath, {
      line: topFrame.line,
      column: topFrame.column,
    });
  }, [debugSession, openFileAction, threadRef]);

  const activeDebugLine = useMemo(() => {
    if (debugSession?.status !== "paused" || !activeTabPath) return null;
    const frame = debugSession.callFrames.find((f) => f.relativePath === activeTabPath);
    return frame ? frame.line : null;
  }, [activeTabPath, debugSession]);

  const handleStartDebugSession = useCallback(
    (input: {
      readonly runtime: "node" | "python";
      readonly program?: string;
      readonly args?: ReadonlyArray<string>;
      readonly attachPort?: number;
    }) => {
      setDebugBusy(true);
      const launchGen = ++debugStartGenRef.current;
      const enabledBps = workspaceBreakpoints
        .filter((bp) => bp.enabled)
        .map((bp) => ({
          relativePath: bp.relativePath,
          line: bp.line,
          ...(bp.condition ? { condition: bp.condition } : {}),
        }));
      void debugStartCmd({
        environmentId,
        input: {
          cwd: effectiveCwd,
          runtime: input.runtime,
          ...(input.program ? { program: input.program } : {}),
          ...(input.args ? { args: [...input.args] } : {}),
          ...(input.attachPort !== undefined ? { attachPort: input.attachPort } : {}),
          breakpoints: enabledBps,
        },
      }).then((res) => {
        if (debugStartGenRef.current !== launchGen) {
          if (res._tag === "Success") {
            void debugControlCmd({
              environmentId,
              input: { sessionId: res.value.sessionId, action: "stop" },
            });
          }
          return;
        }
        setDebugBusy(false);
        if (res._tag === "Success") {
          setDebugSession(res.value);
          if (!isMobilePortrait) {
            setBottomPanelTabAction(threadRef, "console");
          }
        } else {
          const err = squashAtomCommandFailure(res);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to start debugger",
              description: err instanceof Error ? err.message : "Could not launch debug session.",
            }),
          );
        }
      });
    },
    [
      debugControlCmd,
      debugStartCmd,
      effectiveCwd,
      environmentId,
      isMobilePortrait,
      setBottomPanelTabAction,
      threadRef,
      workspaceBreakpoints,
    ],
  );

  const handleDebugControl = useCallback(
    (action: "continue" | "pause" | "stepOver" | "stepInto" | "stepOut" | "stop") => {
      if (!debugSession) return;
      void debugControlCmd({
        environmentId,
        input: { sessionId: debugSession.sessionId, action },
      }).then((res) => {
        if (res._tag === "Success") {
          setDebugSession(res.value);
        }
      });
    },
    [debugControlCmd, debugSession, environmentId],
  );

  const handleDebugEvaluate = useCallback(
    async (expression: string) => {
      if (!debugSession) return;
      const topFrameId = debugSession.callFrames[0]?.id;
      await debugEvaluateCmd({
        environmentId,
        input: {
          sessionId: debugSession.sessionId,
          expression,
          ...(topFrameId ? { callFrameId: topFrameId } : {}),
        },
      });
      const latest = await debugGetStateCmd({
        environmentId,
        input: { sessionId: debugSession.sessionId },
      });
      if (latest._tag === "Success") setDebugSession(latest.value);
    },
    [debugEvaluateCmd, debugGetStateCmd, debugSession, environmentId],
  );

  const handleSendDebugStateToChat = useCallback(() => {
    if (!debugSession || !composerRef?.current) return;
    const framesText = debugSession.callFrames
      .slice(0, 10)
      .map(
        (f, i) =>
          `  #${i} ${f.name} (${f.relativePath ? `${formatChatReferencePath(f.relativePath)}:${f.line}` : "internal"})`,
      )
      .join("\n");
    const varsText = debugSession.scopes
      .slice(0, 2)
      .map(
        (scope) =>
          `  [${scope.name}]\n` +
          scope.variables
            .slice(0, 15)
            .map((v) => `    ${v.name} = ${v.value}`)
            .join("\n"),
      )
      .join("\n");
    const summary = [
      `Debugger state (${debugSession.runtime}, ${debugSession.program || "attached"}, status: ${debugSession.status}${
        debugSession.stopReason ? `, reason: ${debugSession.stopReason}` : ""
      }):`,
      framesText ? `Call stack:\n${framesText}` : "",
      varsText ? `Variables:\n${varsText}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    composerRef.current.insertTextAtEnd(`${summary}\n`, { ensureLeadingBoundary: true });
    returnToChatAndFocusComposer();
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: "Debug state added to chat",
        description: "Stack frames and local variables inserted into composer.",
      }),
    );
  }, [composerRef, debugSession, formatChatReferencePath, returnToChatAndFocusComposer]);

  const handleGoToDefinition = useCallback(
    (line: number, column: number) => {
      if (!activeTabPath || isBinary || activeLanguageSpec.id === "plaintext") return;
      const requestCwd = effectiveCwd;
      void lspDefinitionCmd({
        environmentId,
        input: {
          cwd: requestCwd,
          relativePath: activeTabPath,
          languageId: activeLanguageSpec.lspLanguageId,
          contents: activeContentsRef.current,
          line,
          column,
        },
      }).then((res) => {
        if (effectiveCwdRef.current !== requestCwd) return;
        if (res._tag !== "Success" || res.value.locations.length === 0) return;
        const target = res.value.locations[0]!;
        setSelectedRevisionHash(null);
        openFileAction(threadRef, target.relativePath, {
          line: target.line,
          column: target.column,
        });
      });
    },
    [
      activeLanguageSpec.id,
      activeLanguageSpec.lspLanguageId,
      activeTabPath,
      effectiveCwd,
      environmentId,
      isBinary,
      lspDefinitionCmd,
      openFileAction,
      threadRef,
    ],
  );

  const handleAskChatToFixDiagnostic = useCallback(
    (diag: CodeDiagnosticItem) => {
      const composer = composerRef?.current;
      if (!composer) return;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(diag.filePath)}:L${diag.line}`,
      );
      composer.insertTextAtEnd(
        `Please fix this ${diag.severity} at ${mention} (${diag.source ?? "LSP"}): ${diag.message}\n`,
        { ensureLeadingBoundary: true },
      );
      returnToChatAndFocusComposer();
    },
    [composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceRevisionInChat = useCallback(
    (info: {
      readonly shortHash: string;
      readonly authorName: string;
      readonly subject: string;
      readonly diff: string;
    }) => {
      const composer = composerRef?.current;
      if (!composer || !activeTabPath) return;
      const snippet =
        info.diff.length > 2_000 ? `${info.diff.slice(0, 2_000)}\n...(truncated)` : info.diff;
      const text = [
        `Regarding commit \`${info.shortHash}\` on \`${formatChatReferencePath(activeTabPath)}\` by ${info.authorName}: "${info.subject}"`,
        snippet ? `\`\`\`diff\n${snippet}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
      composer.insertTextAtEnd(`${text}\n`, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Revision referenced in chat",
          description: `${info.shortHash} · ${info.subject}`,
        }),
      );
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const gitHistorySlot = (
    <CodeGitHistorySidebar
      environmentId={environmentId}
      cwd={effectiveCwd}
      activeTabPath={activeTabPath}
      selectedCommitHash={selectedRevisionHash}
      blameEnabled={effectiveBlameEnabled}
      blameDisplayMode={isMobilePortrait ? "inline" : ideState.blameDisplayMode}
      compactMobile={isMobilePortrait}
      onToggleBlame={() => {
        if (isMobilePortrait) {
          setMobileBlameOverride(!effectiveBlameEnabled);
        } else {
          toggleBlameAction(threadRef);
        }
      }}
      onSetBlameMode={(mode) => {
        if (isMobilePortrait) {
          setMobileBlameOverride(true);
          return;
        }
        setBlameDisplayModeAction(threadRef, mode);
      }}
      onSelectCommit={(commit) => {
        if (!activeTabPath) {
          toastManager.add({
            type: "info",
            title: "Open a file to inspect its revision diff",
            description: `${commit.shortHash} · ${commit.subject}`,
          });
          return;
        }
        setSelectedRevisionHash(commit.hash);
        setMobileDrawerTab(null);
      }}
    />
  );

  const debugSlot = (
    <CodeDebugSidebar
      key={effectiveCwd}
      environmentId={environmentId}
      cwd={effectiveCwd}
      activeTabPath={activeTabPath}
      breakpoints={workspaceBreakpoints}
      session={debugSession}
      busy={debugBusy}
      compactMobile={isMobilePortrait}
      onStartSession={handleStartDebugSession}
      onControl={handleDebugControl}
      onJumpToLocation={(relPath, line, column) => {
        setSelectedRevisionHash(null);
        setMobileDrawerTab(null);
        openFileAction(threadRef, relPath, {
          line,
          ...(column !== undefined ? { column } : {}),
        });
      }}
      onToggleBreakpointEnabled={(id) => toggleBreakpointEnabledAction(workspaceKey, id)}
      onRemoveBreakpoint={(id) => removeBreakpointAction(workspaceKey, id)}
      onClearBreakpoints={() => clearWorkspaceBreakpointsAction(workspaceKey)}
      onSendDebugStateToChat={handleSendDebugStateToChat}
    />
  );

  const debugConsoleSlot = (
    <CodeDebugConsole
      session={debugSession}
      compactMobile={isMobilePortrait}
      onEvaluate={handleDebugEvaluate}
    />
  );

  const expectedMtimeMsByPathRef = useRef(new Map<string, number>());
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });

  const handleSaveStatusChange = useCallback(
    (path: string, status: FileSaveStatus) => {
      const key = fileMtimeKey(environmentId, effectiveCwd, path);
      setSaveStatusByPath((current) => {
        const next = new Map(current);
        if (status.kind === "idle") next.delete(key);
        else next.set(key, status);
        return next;
      });
    },
    [effectiveCwd, environmentId],
  );

  const handlePendingChange = useCallback(
    (path: string, pending: boolean) => {
      setDirtyPaths((current) => {
        const has = current.has(path);
        if (has === pending) return current;
        const next = new Set(current);
        if (pending) next.add(path);
        else next.delete(path);
        return next;
      });
      onPendingChange?.(path, pending);
    },
    [onPendingChange],
  );

  const diffMarkersRefreshRef = useRef(diffMarkersQuery.refresh);
  const blameRefreshRef = useRef(blameQuery.refresh);
  useEffect(() => {
    diffMarkersRefreshRef.current = diffMarkersQuery.refresh;
    blameRefreshRef.current = blameQuery.refresh;
  });

  const editablePath =
    activeTabPath !== null && !isBinary && !fileQuery.data?.truncated ? activeTabPath : null;

  const saveCoordinator = useMemo(() => {
    if (editablePath === null) return null;
    const key = fileMtimeKey(environmentId, effectiveCwd, editablePath);
    return new FileSaveCoordinator<ProjectWriteFileResult, unknown>({
      debounceMs: CODE_SAVE_DEBOUNCE_MS,
      onPendingChange: (pending) => handlePendingChange(editablePath, pending),
      onStatusChange: (status) => handleSaveStatusChange(editablePath, status),
      classifyFailure: classifyWriteFileFailure,
      persist: (nextContents) => {
        const expectedMtimeMs = expectedMtimeMsByPathRef.current.get(key);
        return writeFile({
          environmentId,
          input: {
            cwd: effectiveCwd,
            relativePath: editablePath,
            contents: nextContents,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
          },
        });
      },
      persistForce: (nextContents) =>
        writeFile({
          environmentId,
          input: { cwd: effectiveCwd, relativePath: editablePath, contents: nextContents },
        }),
      onConfirmed: () => undefined,
      onSuccess: (confirmedContents, value) => {
        if (value.mtimeMs !== undefined) {
          expectedMtimeMsByPathRef.current.set(key, value.mtimeMs);
        }
        confirmProjectFileQueryData(
          environmentId,
          effectiveCwd,
          editablePath,
          confirmedContents,
          value.mtimeMs,
        );
        diffMarkersRefreshRef.current();
        blameRefreshRef.current();
      },
    });
  }, [
    editablePath,
    effectiveCwd,
    environmentId,
    handlePendingChange,
    handleSaveStatusChange,
    writeFile,
  ]);

  useEffect(() => {
    const coordinatorCwd = effectiveCwd;
    return () => {
      if (effectiveCwdRef.current !== coordinatorCwd) {
        saveCoordinator?.dispose({ flush: false });
      } else {
        saveCoordinator?.dispose();
      }
    };
  }, [effectiveCwd, saveCoordinator]);

  useEffect(() => {
    if (!saveControlRef) return;
    saveControlRef.current = {
      pauseAutoSave: () => saveCoordinator?.pauseAutoSave(),
      resumeAutoSave: () => saveCoordinator?.resumeAutoSave(),
      discard: () => saveCoordinator?.discard(),
    };
    return () => {
      saveControlRef.current = null;
    };
  }, [saveControlRef, saveCoordinator]);

  // Refresh active file on window focus to pick up agent/terminal edits
  const refreshFileRef = useRef(fileQuery.refresh);
  useEffect(() => {
    refreshFileRef.current = fileQuery.refresh;
  });
  useEffect(() => {
    if (!activeTabPath || isBinary) return;
    const onFocus = () => refreshFileRef.current();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [activeTabPath, isBinary]);

  // Track disk mtime and detect external conflicts cleanly
  useEffect(() => {
    if (
      activeTabPath === null ||
      isBinary ||
      fileQuery.diskData === null ||
      fileQuery.diskData.relativePath !== activeTabPath ||
      fileQuery.diskData.mtimeMs === undefined
    ) {
      return;
    }
    const key = fileMtimeKey(environmentId, effectiveCwd, activeTabPath);
    const knownMtimeMs = expectedMtimeMsByPathRef.current.get(key);
    const diskMtimeMs = fileQuery.diskData.mtimeMs;
    if (knownMtimeMs === undefined) {
      expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
      return;
    }
    if (diskMtimeMs <= knownMtimeMs + 1) return;
    const optimistic = getOptimisticProjectFileQueryData(
      environmentId,
      effectiveCwd,
      activeTabPath,
    );
    const hasDivergentLocalEdits =
      (optimistic !== null && optimistic.contents !== fileQuery.diskData.contents) ||
      ((saveCoordinator?.hasPendingEdits() ?? false) &&
        (optimistic === null || optimistic.contents !== fileQuery.diskData.contents));
    if (hasDivergentLocalEdits) {
      saveCoordinator?.markExternalConflict(
        "This file changed on disk while you had unsaved edits.",
        diskMtimeMs,
      );
      return;
    }
    expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
    clearProjectFileQueryData(environmentId, effectiveCwd, activeTabPath);
    setEditorReloadNonce((c) => c + 1);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.diskData, isBinary, saveCoordinator]);

  const clearTrackedMetadataForPrefix = useCallback(
    (targetPath: string) => {
      const exactKey = fileMtimeKey(environmentId, effectiveCwd, targetPath);
      const prefixKey = `${exactKey}/`;
      for (const candidate of expectedMtimeMsByPathRef.current.keys()) {
        if (candidate === exactKey || candidate.startsWith(prefixKey)) {
          expectedMtimeMsByPathRef.current.delete(candidate);
        }
      }
      setSaveStatusByPath((current) => {
        let changed = false;
        const next = new Map(current);
        for (const candidate of current.keys()) {
          if (candidate === exactKey || candidate.startsWith(prefixKey)) {
            next.delete(candidate);
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setDirtyPaths((current) => {
        const affected: string[] = [];
        for (const path of current) {
          if (path === targetPath || path.startsWith(`${targetPath}/`)) {
            affected.push(path);
          }
        }
        if (affected.length === 0) return current;
        const next = new Set(current);
        for (const path of affected) {
          next.delete(path);
          onPendingChange?.(path, false);
        }
        return next;
      });
    },
    [effectiveCwd, environmentId, onPendingChange],
  );

  const activeFileKey =
    activeTabPath !== null ? fileMtimeKey(environmentId, effectiveCwd, activeTabPath) : null;
  const activeSaveStatus: FileSaveStatus =
    activeFileKey !== null
      ? (saveStatusByPath.get(activeFileKey) ?? { kind: "idle" })
      : { kind: "idle" };

  // Rehydrate conflict pause when returning to a tab whose conflict is unresolved.
  const activeSaveStatusRef = useRef(activeSaveStatus);
  useEffect(() => {
    activeSaveStatusRef.current = activeSaveStatus;
  });
  useEffect(() => {
    if (!saveCoordinator) return;
    const status = activeSaveStatusRef.current;
    if (status.kind === "conflict" && !saveCoordinator.isConflicted()) {
      saveCoordinator.markExternalConflict(status.message, status.diskMtimeMs);
    }
  }, [saveCoordinator]);

  const totalLines = useMemo(
    () => (activeContents.length > 0 ? activeContents.split("\n").length : 1),
    [activeContents],
  );
  const documentSymbols = useMemo(
    () =>
      activeTabPath && !isBinary
        ? extractDocumentSymbols(activeContents, activeLanguageSpec.id)
        : [],
    [activeContents, activeLanguageSpec.id, activeTabPath, isBinary],
  );
  const enclosingSymbol = useMemo(
    () => findEnclosingSymbol(documentSymbols, cursorInfo.line),
    [cursorInfo.line, documentSymbols],
  );

  const activeFileBreakpoints = useMemo(
    () =>
      activeTabPath ? workspaceBreakpoints.filter((bp) => bp.relativePath === activeTabPath) : [],
    [activeTabPath, workspaceBreakpoints],
  );

  const handleContentsChange = useCallback(
    (nextContents: string) => {
      if (!activeTabPath || !saveCoordinator) return;
      setProjectFileQueryData(environmentId, effectiveCwd, activeTabPath, nextContents);
      saveCoordinator.change(nextContents);
    },
    [activeTabPath, effectiveCwd, environmentId, saveCoordinator],
  );

  const handleSaveNow = useCallback(() => {
    void saveCoordinator?.flushNow();
  }, [saveCoordinator]);

  const handleReloadFromDisk = useCallback(() => {
    if (!activeTabPath) return;
    saveCoordinator?.acceptExternalContents();
    clearProjectFileQueryData(environmentId, effectiveCwd, activeTabPath);
    expectedMtimeMsByPathRef.current.delete(
      fileMtimeKey(environmentId, effectiveCwd, activeTabPath),
    );
    setEditorReloadNonce((c) => c + 1);
    fileQuery.refresh();
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery, saveCoordinator]);

  const handleOverwriteDisk = useCallback(() => {
    if (!activeTabPath || !saveCoordinator) return;
    const latest =
      getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)?.contents ??
      fileQuery.data?.contents;
    void saveCoordinator.forceOverwrite(latest);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator]);

  const handleRetrySave = useCallback(() => {
    if (!activeTabPath || !saveCoordinator) return;
    const latest =
      getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)?.contents ??
      fileQuery.data?.contents;
    void saveCoordinator.retry(latest);
  }, [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator]);

  const handleSwitchWorkspaceFolder = useCallback(
    async (nextFolderPath: string | null) => {
      const targetRoot = nextFolderPath ?? cwd;
      if (isSameWorkspaceRoot(targetRoot, effectiveCwd)) return;
      if (dirtyPathsRef.current.size > 0) {
        saveCoordinator?.pauseAutoSave();
        const confirmed = await confirmInApp(
          "You have unsaved edits in the current folder. Switch folders and discard unsaved edits?",
          { confirmLabel: "Switch folder" },
        );
        if (!confirmed) {
          saveCoordinator?.resumeAutoSave();
          return;
        }
      }
      debugStartGenRef.current += 1;
      saveCoordinator?.discard();
      for (const dirtyPath of dirtyPathsRef.current) {
        clearProjectFileQueryData(environmentId, effectiveCwd, dirtyPath);
        onPendingChange?.(dirtyPath, false);
      }
      setDirtyPaths(new Set());
      setSaveStatusByPath(new Map());
      expectedMtimeMsByPathRef.current.clear();
      setLspDiagnosticsByPath(new Map());
      setSelectedRevisionHash(null);
      setConditionDialog(null);
      setMobileDrawerTab(null);
      const runningDebugId = activeDebugSessionIdRef.current;
      if (runningDebugId) {
        void debugControlCmd({
          environmentId,
          input: { sessionId: runningDebugId, action: "stop" },
        });
      }
      setDebugSession(null);
      setDebugBusy(false);
      setCustomRootPathAction(threadRef, environmentId, nextFolderPath, cwd);
    },
    [
      cwd,
      debugControlCmd,
      effectiveCwd,
      environmentId,
      onPendingChange,
      saveCoordinator,
      setCustomRootPathAction,
      threadRef,
    ],
  );

  const handleOpenFile = useCallback(
    (relativePath: string, reveal?: { line?: number; column?: number }) => {
      setSelectedRevisionHash(null);
      setMobileDrawerTab(null);
      openFileAction(threadRef, relativePath, reveal);
    },
    [openFileAction, threadRef],
  );

  const handleReferenceInChat = useCallback(
    (selection: CodeSelectionReference) => {
      if (!activeTabPath) return;
      const comment = buildFileReviewComment({
        id: nextFileCommentId(),
        filePath: formatChatReferencePath(activeTabPath),
        startLine: selection.startLine,
        endLine: selection.endLine,
        text: selection.note ?? "",
        contents: activeContents,
      });
      addReviewComment(composerDraftTarget, comment);
      returnToChatAndFocusComposer();
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Referenced in chat",
          description: `${basename(activeTabPath)} (${comment.rangeLabel})`,
        }),
      );
    },
    [
      activeContents,
      activeTabPath,
      addReviewComment,
      composerDraftTarget,
      formatChatReferencePath,
      returnToChatAndFocusComposer,
    ],
  );

  const handleInsertMentionInChat = useCallback(
    (selection: { readonly startLine: number; readonly endLine: number }) => {
      if (!activeTabPath) return;
      const composer = composerRef?.current;
      if (!composer) {
        toastManager.add({
          type: "error",
          title: "Unable to insert mention",
          description: "Open a chat composer and try again.",
        });
        return;
      }
      const lineSuffix =
        selection.startLine === selection.endLine
          ? `:L${selection.startLine}`
          : `:L${selection.startLine}-L${selection.endLine}`;
      const mention = serializeComposerFileLink(
        `${formatChatReferencePath(activeTabPath)}${lineSuffix}`,
      );
      composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
      returnToChatAndFocusComposer();
    },
    [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer],
  );

  const handleReferenceWholeFile = useCallback(() => {
    if (!activeTabPath) return;
    const composer = composerRef?.current;
    if (!composer) return;
    const mention = serializeComposerFileLink(formatChatReferencePath(activeTabPath));
    composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
    returnToChatAndFocusComposer();
  }, [activeTabPath, composerRef, formatChatReferencePath, returnToChatAndFocusComposer]);

  const handleToggleBreakpoint = useCallback(
    (line: number) => {
      if (!activeTabPath) return;
      toggleBreakpointAction(workspaceKey, activeTabPath, line);
    },
    [activeTabPath, toggleBreakpointAction, workspaceKey],
  );

  const handleEditBreakpointCondition = useCallback(
    (line: number) => {
      if (!activeTabPath) return;
      const existing = activeFileBreakpoints.find((bp) => bp.line === line);
      setConditionDialog({
        relativePath: activeTabPath,
        line,
        value: existing?.condition ?? "",
      });
    },
    [activeFileBreakpoints, activeTabPath],
  );

  const handleBeforeRenamePath = useCallback(
    async (targetPath: string): Promise<boolean> => {
      if (!activeTabPath || !saveCoordinator) return true;
      if (activeTabPath === targetPath || activeTabPath.startsWith(`${targetPath}/`)) {
        if (saveCoordinator.isConflicted() || activeSaveStatusRef.current.kind === "conflict") {
          return false;
        }
        if (activeSaveStatusRef.current.kind === "error") {
          const latest =
            getOptimisticProjectFileQueryData(environmentId, effectiveCwd, activeTabPath)
              ?.contents ?? fileQuery.data?.contents;
          await saveCoordinator.retry(latest);
        } else {
          await saveCoordinator.flushNow();
        }
        return (
          !saveCoordinator.hasPendingEdits() &&
          !saveCoordinator.isConflicted() &&
          saveCoordinator.getStatus().kind !== "error"
        );
      }
      return true;
    },
    [activeTabPath, effectiveCwd, environmentId, fileQuery.data?.contents, saveCoordinator],
  );

  const handleAfterCreatePath = useCallback(
    (createdPath: string) => {
      clearTrackedMetadataForPrefix(createdPath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const clearDiagnosticsForPrefix = useCallback((targetPath: string) => {
    setLspDiagnosticsByPath((current) => {
      let changed = false;
      const next = new Map(current);
      for (const key of current.keys()) {
        if (key === targetPath || key.startsWith(`${targetPath}/`)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  const handleAfterRenamePaths = useCallback(
    (fromPath: string, toPath: string) => {
      clearTrackedMetadataForPrefix(fromPath);
      clearTrackedMetadataForPrefix(toPath);
      clearDiagnosticsForPrefix(fromPath);
      retargetPathAction(threadRef, fromPath, toPath);
      retargetWorkspaceBreakpointsAction(workspaceKey, fromPath, toPath);
    },
    [
      clearDiagnosticsForPrefix,
      clearTrackedMetadataForPrefix,
      retargetPathAction,
      retargetWorkspaceBreakpointsAction,
      threadRef,
      workspaceKey,
    ],
  );

  const handleAfterDeletePath = useCallback(
    (deletedPath: string) => {
      if (
        activeTabPath &&
        (activeTabPath === deletedPath || activeTabPath.startsWith(`${deletedPath}/`))
      ) {
        saveCoordinator?.acceptExternalContents();
      }
      clearTrackedMetadataForPrefix(deletedPath);
      clearDiagnosticsForPrefix(deletedPath);
      removePathAction(threadRef, deletedPath);
      removeWorkspaceBreakpointsAction(workspaceKey, deletedPath);
    },
    [
      activeTabPath,
      clearDiagnosticsForPrefix,
      clearTrackedMetadataForPrefix,
      removePathAction,
      removeWorkspaceBreakpointsAction,
      saveCoordinator,
      threadRef,
      workspaceKey,
    ],
  );

  const bottomResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => bottomResizeCleanupRef.current?.(), []);

  const startBottomPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    bottomResizeCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = ideState.bottomPanelHeight;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      setBottomPanelHeightAction(threadRef, startHeight + (startY - moveEvent.clientY));
    };
    const cleanup = () => {
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (bottomResizeCleanupRef.current === cleanup) {
        bottomResizeCleanupRef.current = null;
      }
    };
    bottomResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  // Global keyboard shortcuts scoped to when focus is inside the Code IDE surface
  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.round(entry.contentRect.width);
      if (nextWidth > 0) {
        setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const isMac = isMacPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        handleSaveNow();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "g") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("line");
        return;
      }
      if (mod && key === "p" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("files");
        return;
      }
      if (mod && event.shiftKey && key === "o") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("symbols");
        return;
      }
      if (mod && key === "b" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "files" ? null : "files"));
        } else {
          setSidebarOpenAction(threadRef, !ideState.sidebarOpen);
        }
        return;
      }
      if (mod && key === "j" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "problems" ? null : "problems"));
        } else {
          setBottomPanelOpenAction(threadRef, !ideState.bottomPanelOpen);
        }
      }
    };
    root.addEventListener("keydown", handleKeyDown);
    return () => root.removeEventListener("keydown", handleKeyDown);
  }, [
    handleSaveNow,
    ideState.bottomPanelOpen,
    ideState.sidebarOpen,
    isMobilePortrait,
    setBottomPanelOpenAction,
    setSidebarOpenAction,
    threadRef,
  ]);

  const errorCount = diagnosticsItems.filter((item) => item.severity === "error").length;
  const warningCount = diagnosticsItems.filter((item) => item.severity === "warning").length;
  const activeReveal =
    pendingReveal && pendingReveal.relativePath === activeTabPath ? pendingReveal : null;
  const activeBlameLine = blameLines?.get(cursorInfo.line) ?? null;

  const conflictBanner =
    activeSaveStatus.kind === "conflict" ? (
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 text-amber-700 dark:text-amber-300">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{activeSaveStatus.message}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="outline" onClick={handleReloadFromDisk}>
            Reload from disk
          </Button>
          <Button type="button" size="xs" variant="default" onClick={handleOverwriteDisk}>
            Overwrite disk
          </Button>
        </div>
      </div>
    ) : null;

  const conditionBreakpointDialog = (
    <Dialog
      open={conditionDialog !== null}
      onOpenChange={(open) => {
        if (!open) setConditionDialog(null);
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Breakpoint Condition</DialogTitle>
          <DialogDescription>
            {conditionDialog
              ? `Break at ${basename(conditionDialog.relativePath)}:${conditionDialog.line} only when this expression evaluates truthy. Leave empty for an unconditional breakpoint.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!conditionDialog) return;
            setBreakpointConditionAction(
              workspaceKey,
              conditionDialog.relativePath,
              conditionDialog.line,
              conditionDialog.value,
            );
            setConditionDialog(null);
          }}
        >
          <Input
            autoFocus
            value={conditionDialog?.value ?? ""}
            onChange={(event) =>
              setConditionDialog((curr) => (curr ? { ...curr, value: event.target.value } : null))
            }
            placeholder="e.g. count > 10"
            className="font-mono text-xs"
          />
          <DialogFooter className="mt-4">
            <DialogClose render={<Button type="button" variant="ghost" size="sm" />}>
              Cancel
            </DialogClose>
            <Button type="submit" size="sm">
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );

  const canEditActiveFile =
    activeTabPath !== null &&
    !isBinary &&
    fileQuery.data !== null &&
    !fileQuery.data.truncated &&
    selectedRevisionHash === null;

  // Keep one unified outer container and center editor slot so ResizeObserver,
  // scoped shortcuts, and CodeMirror's EditorView (undo stack, cursor, scroll)
  // never unmount when crossing between desktop and mobile-portrait layouts.
  return (
    <div
      ref={containerRef}
      data-code-ide-panel={`${environmentId}:${effectiveCwd}`}
      data-code-ide-layout={layoutMode}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      style={
        isMobilePortrait && keyboardInset > 0 ? { paddingBottom: `${keyboardInset}px` } : undefined
      }
    >
      {/* Quick Open / Go to Symbol / Go to Line Palette (mounted only while open) */}
      {quickOpenMode !== null ? (
        <CodeQuickOpenDialog
          mode={quickOpenMode}
          environmentId={environmentId}
          cwd={effectiveCwd}
          theme={resolvedTheme}
          compactMobile={isMobilePortrait}
          symbols={documentSymbols}
          totalLines={totalLines}
          onClose={() => setQuickOpenMode(null)}
          onSelectFile={(path) => handleOpenFile(path)}
          onJumpToLine={(line) => {
            if (activeTabPath) handleOpenFile(activeTabPath, { line });
          }}
        />
      ) : null}

      {/* Main IDE body: optional Desktop Activity Rail + Sidebar | unified Center Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isMobilePortrait ? (
          <CodeIdeSidebar
            environmentId={environmentId}
            cwd={effectiveCwd}
            projectName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            threadRef={threadRef}
            theme={resolvedTheme}
            openTabs={ideState.openTabs}
            activeTabPath={activeTabPath}
            dirtyPaths={dirtyPaths}
            sidebarOpen={ideState.sidebarOpen}
            sidebarView={ideState.sidebarView}
            sidebarWidth={ideState.sidebarWidth}
            symbols={documentSymbols}
            vcsStatus={vcsStatus}
            gitHistorySlot={gitHistorySlot}
            debugSlot={debugSlot}
            breakpointCount={workspaceBreakpoints.length}
            problemCount={errorCount + warningCount}
            onToggleSidebarView={(view) => toggleSidebarViewAction(threadRef, view)}
            onSidebarWidthChange={(width) => setSidebarWidthAction(threadRef, width)}
            onOpenFile={handleOpenFile}
            onCloseTab={(path) => closeTabAction(threadRef, path)}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
            onBeforeRenamePath={handleBeforeRenamePath}
            onAfterCreatePath={handleAfterCreatePath}
            onAfterRenamePaths={handleAfterRenamePaths}
            onAfterDeletePath={handleAfterDeletePath}
          />
        ) : null}

        {/* Center workspace column (stable across layout transitions) */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {isMobilePortrait ? (
            <CodeMobileHeader
              activeTabPath={activeTabPath}
              openTabsCount={ideState.openTabs.length}
              hasAnyDirtyTab={dirtyPaths.size > 0}
              isExternalRoot={isExternalRoot}
              activeSaveStatus={activeSaveStatus}
              theme={resolvedTheme}
              wordWrap={effectiveWordWrap}
              blameEnabled={effectiveBlameEnabled}
              errorCount={errorCount}
              warningCount={warningCount}
              activeLanguageSpec={activeLanguageSpec}
              languageOverride={
                activeTabPath ? ideState.languageOverrides[activeTabPath] : undefined
              }
              onOpenDrawer={(tab) => setMobileDrawerTab(tab)}
              onOpenQuickOpen={() => setQuickOpenMode("files")}
              onOpenGoToLine={() => setQuickOpenMode("line")}
              onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
              onOpenFind={() => editorApiRef.current?.openFind()}
              onSaveNow={handleSaveNow}
              onRetrySave={handleRetrySave}
              onReferenceInChat={handleReferenceWholeFile}
              onToggleWordWrap={() => setWordWrapOverride(!effectiveWordWrap)}
              onToggleBlame={() => setMobileBlameOverride(!effectiveBlameEnabled)}
              onSelectLanguage={(langId) => {
                if (activeTabPath) {
                  setLanguageOverrideAction(threadRef, activeTabPath, langId);
                }
              }}
              onCloseCurrentTab={() => {
                if (activeTabPath) closeTabAction(threadRef, activeTabPath);
              }}
              onCloseOtherTabs={() => {
                if (activeTabPath) closeOtherTabsAction(threadRef, activeTabPath);
              }}
              onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
              onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
            />
          ) : (
            <>
              {/* Internal multi-file editor tab bar */}
              <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border bg-card/30 px-1.5">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={ideState.sidebarOpen ? "Hide sidebar" : "Show sidebar"}
                        onClick={() => setSidebarOpenAction(threadRef, !ideState.sidebarOpen)}
                      />
                    }
                  >
                    <PanelLeft className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipPopup>Toggle Sidebar (⌘B)</TooltipPopup>
                </Tooltip>

                <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {ideState.openTabs.map((tabPath) => {
                    const isActive = tabPath === activeTabPath;
                    const isDirty = dirtyPaths.has(tabPath);
                    const label = basename(tabPath);
                    return (
                      <div
                        key={tabPath}
                        title={tabPath}
                        onMouseDown={(event) => {
                          if (event.button === 1) event.preventDefault();
                        }}
                        onAuxClick={(event) => {
                          if (event.button === 1) {
                            event.preventDefault();
                            closeTabAction(threadRef, tabPath);
                          }
                        }}
                        className={cn(
                          "group flex h-6.5 max-w-44 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2 text-xs select-none",
                          isActive
                            ? "bg-background text-foreground shadow-[inset_0_-1.5px_0_var(--gold-500)]"
                            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => setActiveTabAction(threadRef, tabPath)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <PierreEntryIcon
                            pathValue={tabPath}
                            kind="file"
                            theme={resolvedTheme}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">{label}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Close ${label}`}
                          onClick={() => closeTabAction(threadRef, tabPath)}
                          className="relative flex size-6 shrink-0 items-center justify-center rounded pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {isDirty ? (
                            <>
                              <span
                                className="size-1.5 rounded-full bg-amber-500 group-hover:hidden pointer-coarse:hidden"
                                aria-hidden
                              />
                              <X
                                className="hidden size-3 group-hover:block pointer-coarse:block"
                                aria-hidden
                              />
                            </>
                          ) : (
                            <X className="size-3 opacity-60 group-hover:opacity-100" aria-hidden />
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label="Quick open file"
                          onClick={() => setQuickOpenMode("files")}
                        />
                      }
                    >
                      <Search className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup>Quick Open File (⌘P)</TooltipPopup>
                  </Tooltip>
                  {ideState.openTabs.length > 1 && activeTabPath ? (
                    <Menu>
                      <MenuTrigger
                        className="inline-flex h-6 items-center rounded px-1.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
                        aria-label="Tab actions"
                      >
                        •••
                      </MenuTrigger>
                      <MenuPopup align="end">
                        <MenuItem onClick={() => closeOtherTabsAction(threadRef, activeTabPath)}>
                          Close other tabs
                        </MenuItem>
                        <MenuItem onClick={() => closeAllTabsAction(threadRef)}>
                          Close all tabs
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={
                            ideState.bottomPanelOpen ? "Hide bottom panel" : "Show bottom panel"
                          }
                          onClick={() =>
                            setBottomPanelOpenAction(threadRef, !ideState.bottomPanelOpen)
                          }
                        />
                      }
                    >
                      <PanelBottom className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup>Toggle Problems & Console (⌘J)</TooltipPopup>
                  </Tooltip>
                </div>
              </div>

              {/* Active file breadcrumb & action bar */}
              {activeTabPath ? (
                <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-2.5 text-[11px]">
                  <div className="flex min-w-0 items-center gap-1 overflow-hidden text-muted-foreground">
                    {activeTabPath.split("/").map((segment, segmentPos, parts) => {
                      const prefixPath = parts.slice(0, segmentPos + 1).join("/");
                      return (
                        <span key={prefixPath} className="flex min-w-0 items-center gap-1">
                          {segmentPos > 0 ? (
                            <ChevronRight className="size-3 shrink-0 opacity-50" />
                          ) : null}
                          <span
                            className={cn(
                              "truncate",
                              segmentPos === parts.length - 1 && "font-medium text-foreground",
                            )}
                          >
                            {segment}
                          </span>
                        </span>
                      );
                    })}
                    {enclosingSymbol ? (
                      <>
                        <ChevronRight className="size-3 shrink-0 opacity-50" />
                        <button
                          type="button"
                          onClick={() => setQuickOpenMode("symbols")}
                          className="truncate rounded px-1 font-mono text-[10.5px] text-foreground/80 hover:bg-accent"
                          title="Go to symbol (⇧⌘O)"
                        >
                          {enclosingSymbol.name}
                        </button>
                      </>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <SaveStatusBadge
                      status={activeSaveStatus}
                      onSaveNow={handleSaveNow}
                      onRetry={handleRetrySave}
                    />
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            aria-label="Reference file in chat"
                            onClick={handleReferenceWholeFile}
                          />
                        }
                      >
                        <MessageSquarePlus className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup>
                        Mention file in chat (or highlight lines & press ⇧⌘L)
                      </TooltipPopup>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant={ideState.blameEnabled ? "secondary" : "ghost"}
                            aria-label="Toggle inline git blame"
                            onClick={() => toggleBlameAction(threadRef)}
                          />
                        }
                      >
                        <History className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup>
                        {ideState.blameEnabled ? "Hide inline Git blame" : "Show inline Git blame"}
                      </TooltipPopup>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-xs"
                            variant={effectiveWordWrap ? "secondary" : "ghost"}
                            aria-label="Toggle word wrap"
                            onClick={() => setWordWrapOverride(!effectiveWordWrap)}
                          />
                        }
                      >
                        <WrapText className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipPopup>
                        {effectiveWordWrap ? "Disable word wrap" : "Enable word wrap"}
                      </TooltipPopup>
                    </Tooltip>
                    {availableEditors.length > 0 && environmentId === primaryEnvironmentId ? (
                      <OpenInPicker
                        environmentId={environmentId}
                        openInCwd={resolvePathLinkTarget(activeTabPath, effectiveCwd)}
                        keybindings={keybindings}
                        availableEditors={availableEditors}
                        compact
                        enableShortcut={false}
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}
            </>
          )}

          {/* Disk conflict banner */}
          {conflictBanner}

          {/* Unified editor viewport / empty state (never unmounts on desktop <-> mobile transition) */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {!activeTabPath ? (
              isMobilePortrait ? (
                <CodeMobileEmptyState
                  cwd={effectiveCwd}
                  projectName={effectiveWorkspaceName}
                  isExternalRoot={isExternalRoot}
                  theme={resolvedTheme}
                  vcsStatus={vcsStatus}
                  onOpenQuickOpen={() => setQuickOpenMode("files")}
                  onOpenExplorer={() => setMobileDrawerTab("files")}
                  onOpenSearch={() => setMobileDrawerTab("search")}
                  onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
                  onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
                  onOpenFile={(path) => handleOpenFile(path)}
                />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 p-6 text-center">
                  <div className="flex size-11 items-center justify-center rounded-xl border border-border bg-card">
                    <Code2 className="size-5 text-gold-500" />
                  </div>
                  <div className="max-w-sm space-y-1.5">
                    <h3 className="text-sm font-medium text-foreground">Code IDE</h3>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      Open any file from the explorer or press{" "}
                      <kbd className="rounded border border-border bg-card px-1 py-0.5 font-mono text-[10.5px]">
                        ⌘P
                      </kbd>{" "}
                      to jump straight in. Highlight code anytime to reference it directly in chat.
                    </p>
                  </div>
                  {isExternalRoot ? (
                    <div className="flex max-w-md items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs">
                      <FolderOpen className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
                      <span className="truncate font-mono text-[11px] text-foreground">
                        {effectiveCwd}
                      </span>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => void handleSwitchWorkspaceFolder(null)}
                        title="Reset to project folder"
                      >
                        <RotateCcw className="mr-1 size-3" />
                        Reset
                      </Button>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setQuickOpenMode("files")}
                    >
                      <Search className="mr-1.5 size-3.5" />
                      Quick Open File (⌘P)
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => toggleSidebarViewAction(threadRef, "search")}
                    >
                      Search in Files
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setExternalFolderDialogOpen(true)}
                    >
                      <FolderOpen className="mr-1.5 size-3.5" />
                      {isExternalRoot ? "Switch Folder…" : "Open Folder…"}
                    </Button>
                  </div>
                  {(vcsStatus?.workingTree.files.length ?? 0) > 0 ? (
                    <div className="w-full max-w-sm rounded-lg border border-border bg-card/50 p-2.5 text-left">
                      <div className="mb-1.5 text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
                        Modified in Workspace
                      </div>
                      <div className="flex flex-col gap-0.5">
                        {vcsStatus!.workingTree.files.slice(0, 6).map((file) => (
                          <button
                            key={file.path}
                            type="button"
                            onClick={() => handleOpenFile(file.path)}
                            className="flex items-center gap-1.5 rounded px-1.5 py-1 text-left font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <PierreEntryIcon
                              pathValue={file.path}
                              kind="file"
                              theme={resolvedTheme}
                              className="size-3.5 shrink-0"
                            />
                            <span className="truncate">{file.path}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            ) : isBinary ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                <p>
                  <span className="font-mono text-foreground">{activeTabPath}</span> is a binary or
                  media asset and cannot be edited as source code.
                </p>
              </div>
            ) : fileQuery.data === null && fileQuery.isPending ? (
              <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
                <LoaderCircle className="size-5 animate-spin" />
              </div>
            ) : fileQuery.data === null ? (
              <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-destructive">
                {fileQuery.error ?? "Unable to open this file."}
              </div>
            ) : selectedRevisionHash ? (
              <CodeRevisionDiffViewer
                environmentId={environmentId}
                cwd={effectiveCwd}
                relativePath={activeTabPath}
                commitHash={selectedRevisionHash}
                canRestore={!fileQuery.data.truncated}
                compactMobile={isMobilePortrait}
                onClose={() => setSelectedRevisionHash(null)}
                onRestoreRevision={(contents, shortHash) => {
                  handleContentsChange(contents);
                  setSelectedRevisionHash(null);
                  setEditorReloadNonce((c) => c + 1);
                  toastManager.add(
                    stackedThreadToast({
                      type: "success",
                      title: "Restored file from revision",
                      description: `${basename(activeTabPath)} restored to ${shortHash}`,
                    }),
                  );
                }}
                onReferenceRevisionInChat={handleReferenceRevisionInChat}
              />
            ) : (
              <CodeEditorViewport
                key={effectiveCwd}
                relativePath={activeTabPath}
                referencePath={formatChatReferencePath(activeTabPath)}
                contents={fileQuery.data.contents}
                reloadNonce={editorReloadNonce}
                languageId={activeLanguageSpec.id}
                theme={resolvedTheme}
                wordWrap={effectiveWordWrap}
                compactMobile={isMobilePortrait}
                editorApiRef={editorApiRef}
                onSelectionNoteModeChange={setSelectionNoteMode}
                readOnly={fileQuery.data.truncated}
                revealLine={activeReveal?.line ?? null}
                revealColumn={activeReveal?.column ?? null}
                revealRequestId={activeReveal?.requestId ?? 0}
                breakpoints={activeFileBreakpoints}
                activeDebugLine={activeDebugLine}
                gitDiffMarkers={gitDiffMarkers}
                blameLines={blameLines}
                blameEnabled={effectiveBlameEnabled}
                blameDisplayMode={isMobilePortrait ? "inline" : ideState.blameDisplayMode}
                diagnostics={editorDiagnostics}
                extraCompletionSource={lspCompletionSource}
                hoverProvider={lspHoverProvider}
                onGoToDefinition={handleGoToDefinition}
                getWorkspaceFiles={() => workspaceFilePathsRef.current}
                onChange={handleContentsChange}
                onSaveNow={handleSaveNow}
                onCursorChange={setCursorInfo}
                onToggleBreakpoint={handleToggleBreakpoint}
                onEditBreakpointCondition={handleEditBreakpointCondition}
                onReferenceInChat={handleReferenceInChat}
                onInsertMentionInChat={handleInsertMentionInChat}
                onBlameCommitClick={(hash) => setSelectedRevisionHash(hash)}
                onOpenQuickOpen={() => setQuickOpenMode("files")}
                onOpenGoToSymbol={() => setQuickOpenMode("symbols")}
                onOpenGoToLine={() => setQuickOpenMode("line")}
                onRevealHandled={(requestId) => clearPendingRevealAction(threadRef, requestId)}
              />
            )}
          </div>

          {isMobilePortrait ? (
            canEditActiveFile && !selectionNoteMode ? (
              <CodeMobileAccessoryBar
                editorApiRef={editorApiRef}
                showDismissKeyboard={keyboardInset > 0 || hasTouchKeyboardFocus}
              />
            ) : null
          ) : ideState.bottomPanelOpen ? (
            <div
              className="relative flex shrink-0 flex-col border-t border-border bg-background"
              style={{ height: `${ideState.bottomPanelHeight}px` }}
              data-code-bottom-panel
            >
              <div
                role="separator"
                aria-orientation="horizontal"
                onPointerDown={startBottomPanelResize}
                className="absolute inset-x-0 -top-1 z-20 h-2 cursor-row-resize hover:bg-primary/20"
              />
              <div className="flex h-7 shrink-0 items-center justify-between border-b border-border px-2 text-[11px]">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setBottomPanelTabAction(threadRef, "problems")}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-medium",
                      ideState.bottomPanelTab === "problems"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <AlertCircle className="size-3" />
                    <span>Problems</span>
                    {errorCount + warningCount > 0 ? (
                      <span className="rounded-full bg-muted px-1.5 font-mono text-[10px]">
                        {errorCount + warningCount}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBottomPanelTabAction(threadRef, "console")}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-medium",
                      ideState.bottomPanelTab === "console"
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <TerminalIcon className="size-3" />
                    <span>Debug Console</span>
                  </button>
                </div>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="Close bottom panel"
                  onClick={() => setBottomPanelOpenAction(threadRef, false)}
                >
                  <X className="size-3.5" />
                </Button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2 text-xs">
                {ideState.bottomPanelTab === "problems" ? (
                  diagnosticsItems.length === 0 ? (
                    <div className="py-4 text-center text-muted-foreground">
                      No problems detected in open files.
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {diagnosticsItems.map((diag) => (
                        <div
                          key={`${diag.filePath}:${diag.line}:${diag.column}:${diag.source ?? ""}:${diag.message}`}
                          className="group flex items-start gap-2 rounded px-2 py-1 hover:bg-accent/60"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              handleOpenFile(diag.filePath, {
                                line: diag.line,
                                column: diag.column,
                              })
                            }
                            className="flex min-w-0 flex-1 items-start gap-2 text-left"
                          >
                            <AlertCircle
                              className={cn(
                                "mt-0.5 size-3.5 shrink-0",
                                diag.severity === "error"
                                  ? "text-destructive"
                                  : diag.severity === "warning"
                                    ? "text-amber-700 dark:text-amber-400"
                                    : "text-blue-500",
                              )}
                            />
                            <span className="min-w-0 flex-1">{diag.message}</span>
                            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
                              {basename(diag.filePath)}:{diag.line}:{diag.column}
                            </span>
                          </button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="h-5 shrink-0 gap-1 px-1.5 text-[10.5px] opacity-70 hover:opacity-100"
                            onClick={() => handleAskChatToFixDiagnostic(diag)}
                          >
                            <Sparkles className="size-3 text-gold-500" />
                            Fix
                          </Button>
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  (debugConsoleSlot ?? (
                    <div className="py-4 text-center text-muted-foreground">
                      Start a debug session from the Run & Debug sidebar to inspect output and
                      evaluate expressions.
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Status bar: compact mobile strip (hidden while touch keyboard is active) or full desktop status bar */}
      {isMobilePortrait ? (
        keyboardInset === 0 && !hasTouchKeyboardFocus ? (
          <CodeMobileStatusBar
            workspaceName={effectiveWorkspaceName}
            isExternalRoot={isExternalRoot}
            vcsBranch={vcsStatus?.refName ?? null}
            errorCount={errorCount}
            warningCount={warningCount}
            cursorInfo={cursorInfo}
            activeTabPath={activeTabPath}
            activeLanguageLabel={activeLanguageSpec.label}
            onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
            onOpenGit={() => setMobileDrawerTab("git")}
            onOpenProblems={() => setMobileDrawerTab("problems")}
            onOpenGoToLine={() => setQuickOpenMode("line")}
          />
        ) : null
      ) : (
        <div
          className="flex h-6 shrink-0 items-center justify-between gap-2 border-t border-border bg-card/50 px-2.5 text-[11px] text-muted-foreground select-none"
          data-code-status-bar
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setExternalFolderDialogOpen(true)}
              className={cn(
                "inline-flex min-w-0 items-center gap-1 rounded px-1 hover:bg-accent hover:text-foreground",
                isExternalRoot && "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300",
              )}
              title={
                isExternalRoot
                  ? `External folder: ${effectiveCwd} (click to switch or reset)`
                  : `Project folder: ${effectiveCwd} (click to open an external folder for this thread)`
              }
            >
              <FolderOpen className="size-3 shrink-0" />
              <span className="max-w-36 truncate">
                {isExternalRoot ? `External: ${effectiveWorkspaceName}` : effectiveWorkspaceName}
              </span>
            </button>
            {vcsStatus?.refName ? (
              <button
                type="button"
                onClick={() => toggleSidebarViewAction(threadRef, "git")}
                className="inline-flex items-center gap-1 hover:text-foreground"
                title="Open Git & Revision History"
              >
                <GitBranch className="size-3" />
                <span className="max-w-32 truncate">{vcsStatus.refName}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                if (ideState.bottomPanelOpen && ideState.bottomPanelTab === "problems") {
                  setBottomPanelOpenAction(threadRef, false);
                } else {
                  setBottomPanelTabAction(threadRef, "problems");
                }
              }}
              className="inline-flex items-center gap-1 hover:text-foreground"
              title="Toggle Problems panel"
            >
              <AlertCircle className={cn("size-3", errorCount > 0 && "text-destructive")} />
              <span>{errorCount}</span>
              <AlertTriangle
                className={cn(
                  "ml-0.5 size-3",
                  warningCount > 0 && "text-amber-700 dark:text-amber-400",
                )}
              />
              <span>{warningCount}</span>
            </button>
            {workspaceBreakpoints.length > 0 ? (
              <button
                type="button"
                onClick={() => toggleSidebarViewAction(threadRef, "debug")}
                className="inline-flex items-center gap-1 text-red-500 hover:text-red-400"
                title="View Breakpoints"
              >
                <Bug className="size-3" />
                <span>{workspaceBreakpoints.length}</span>
              </button>
            ) : null}
            {activeBlameLine ? (
              <span className="hidden truncate text-[10.5px] opacity-80 xl:inline">
                {activeBlameLine.isUncommitted
                  ? "Uncommitted"
                  : `${activeBlameLine.authorName} · ${activeBlameLine.relativeTime}`}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {activeTabPath ? (
              <>
                <button
                  type="button"
                  onClick={() => setQuickOpenMode("line")}
                  className="font-mono hover:text-foreground"
                  title="Go to Line (Ctrl+G)"
                >
                  Ln {cursorInfo.line}, Col {cursorInfo.column}
                  {cursorInfo.selectionLength > 0
                    ? ` (${cursorInfo.selectionLength} sel${
                        cursorInfo.selectedLines > 1 ? `, ${cursorInfo.selectedLines}L` : ""
                      })`
                    : ""}
                </button>
                <Menu>
                  <MenuTrigger
                    className="rounded px-1 hover:bg-accent hover:text-foreground"
                    title="Change syntax language mode"
                  >
                    {activeLanguageSpec.label}
                  </MenuTrigger>
                  <MenuPopup align="end" side="top" className="max-h-72 overflow-y-auto">
                    <MenuItem
                      onClick={() => setLanguageOverrideAction(threadRef, activeTabPath, null)}
                    >
                      <span className="flex-1">
                        Auto-detect ({detectCodeLanguage(activeTabPath).label})
                      </span>
                      {ideState.languageOverrides[activeTabPath] === undefined ? (
                        <Check className="size-3.5" />
                      ) : null}
                    </MenuItem>
                    {CODE_LANGUAGES.map((lang) => (
                      <MenuItem
                        key={lang.id}
                        onClick={() => setLanguageOverrideAction(threadRef, activeTabPath, lang.id)}
                      >
                        <span className="flex-1">{lang.label}</span>
                        {ideState.languageOverrides[activeTabPath] === lang.id ? (
                          <Check className="size-3.5" />
                        ) : null}
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
                <Menu>
                  <MenuTrigger
                    className="inline-flex items-center gap-1 rounded px-1 font-mono text-[10.5px] opacity-85 hover:bg-accent hover:text-foreground"
                    title="Detected host language servers"
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        lspEngineLabel !== "Basic" ? "bg-emerald-500" : "bg-muted-foreground/60",
                      )}
                    />
                    <span>{lspEngineLabel}</span>
                  </MenuTrigger>
                  <MenuPopup align="end" side="top" className="w-72 p-2 text-xs">
                    <div className="mb-1.5 font-semibold text-foreground">
                      Host Language Intelligence
                    </div>
                    <div className="mb-2 text-[11px] text-muted-foreground">
                      Uses language servers already installed on the workspace host — zero extra app
                      bloat.
                    </div>
                    <div className="flex flex-col gap-1">
                      {(lspStatusQuery.data?.engines ?? []).map((eng) => (
                        <div
                          key={eng.serverName}
                          className="flex flex-col rounded border border-border/60 px-2 py-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">{eng.serverName}</span>
                            <span
                              className={cn(
                                "font-mono text-[10px]",
                                eng.running
                                  ? "text-emerald-500"
                                  : eng.available
                                    ? "text-sky-500"
                                    : "text-muted-foreground",
                              )}
                            >
                              {eng.running ? "Active" : eng.available ? "Ready" : "Not installed"}
                            </span>
                          </div>
                          {!eng.available && eng.installHint ? (
                            <span className="mt-0.5 text-[10px] text-muted-foreground">
                              {eng.installHint}
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </MenuPopup>
                </Menu>
              </>
            ) : (
              <span className="max-w-64 truncate font-mono text-[10.5px] opacity-80">
                {effectiveCwd}
              </span>
            )}
          </div>
        </div>
      )}

      {isMobilePortrait && mobileDrawerTab !== null ? (
        <CodeMobileDrawerSheet
          openTab={mobileDrawerTab}
          keyboardInset={keyboardInset}
          environmentId={environmentId}
          cwd={effectiveCwd}
          projectName={effectiveWorkspaceName}
          isExternalRoot={isExternalRoot}
          threadRef={threadRef}
          theme={resolvedTheme}
          openTabs={ideState.openTabs}
          activeTabPath={activeTabPath}
          dirtyPaths={dirtyPaths}
          symbols={documentSymbols}
          vcsStatus={vcsStatus}
          diagnosticsItems={diagnosticsItems}
          gitHistorySlot={gitHistorySlot}
          debugSlot={debugSlot}
          debugConsoleSlot={debugConsoleSlot}
          onSelectDrawerTab={(tab) => setMobileDrawerTab(tab)}
          onClose={() => setMobileDrawerTab(null)}
          onOpenFile={handleOpenFile}
          onCloseTab={(path) => closeTabAction(threadRef, path)}
          onOpenExternalFolder={() => setExternalFolderDialogOpen(true)}
          onResetExternalFolder={() => void handleSwitchWorkspaceFolder(null)}
          onAskChatToFixDiagnostic={handleAskChatToFixDiagnostic}
          onBeforeRenamePath={handleBeforeRenamePath}
          onAfterCreatePath={handleAfterCreatePath}
          onAfterRenamePaths={handleAfterRenamePaths}
          onAfterDeletePath={handleAfterDeletePath}
        />
      ) : null}

      <CodeExternalFolderDialog
        open={externalFolderDialogOpen}
        environmentId={environmentId}
        projectCwd={cwd}
        projectName={projectName}
        activeCwd={effectiveCwd}
        isExternalRoot={isExternalRoot}
        recentFolders={recentExternalFolders}
        onOpenChange={setExternalFolderDialogOpen}
        onSelectFolder={(nextFolder) => void handleSwitchWorkspaceFolder(nextFolder)}
      />

      {/* Conditional Breakpoint Dialog */}
      {conditionBreakpointDialog}
    </div>
  );
}
