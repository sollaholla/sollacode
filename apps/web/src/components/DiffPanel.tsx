import { useAtomValue } from "@effect/atom-react";
import { useParams } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import type { FileDiffMetadata } from "@pierre/diffs/types";
import type { EnvironmentId, ScopedThreadRef, TurnId } from "@t3tools/contracts";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  FileCodeIcon,
  PanelLeftIcon,
  PilcrowIcon,
  Rows3Icon,
  SearchIcon,
  TextWrapIcon,
  Undo2Icon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { type DraftId } from "../composerDraftStore";
import { openDiffFilePrimaryAction, resolveDiffPathForWorkspace } from "../diffFileActions";
import { useCheckpointDiff } from "~/lib/checkpointDiffState";
import { cn, isMacPlatform } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  clearProjectFileQueryData,
  getProjectEntriesQueryAtom,
  getProjectFileQueryAtom,
} from "./files/projectFilesQueryState";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "../diffPanelStore";
import { useTheme } from "../hooks/useTheme";
import {
  buildFileDiffRenderKey,
  getDiffCollapseIconClassName,
  getDiffLineStat,
  getRenderablePatch,
  resolveFileDiffPath,
} from "../lib/diffRendering";
import { syncDiffTokenContrast } from "../lib/diffTokenContrast";
import { areAllDiffFilesCollapsed, toggleAllDiffFiles } from "../lib/diffCollapse";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { useProject, useThread } from "../state/entities";
import { resolveThreadRouteRef } from "../threadRoutes";
import { useClientSettings } from "../hooks/useSettings";
import { formatShortTimestamp } from "../timestampFormat";
import { DiffPanelLoadingState, DiffPanelShell, type DiffPanelMode } from "./DiffPanelShell";
import { DiffStatLabel } from "./chat/DiffStatLabel";
import { AnnotatableCodeView, type AnnotatableCodeViewHandle } from "./diffs/AnnotatableCodeView";
import { DiffFileListRail } from "./diffs/DiffFileListRail";
import { DiffFindBar } from "./diffs/DiffFindBar";
import { findDiffMatches } from "./diffs/diffFind";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { ToggleGroup, Toggle } from "./ui/toggle-group";
import { Switch } from "./ui/switch";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxTrigger,
} from "./ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { useEnvironmentQuery } from "../state/query";
import { serverEnvironment } from "../state/server";
import { reviewEnvironment } from "../state/review";
import { vcsEnvironment } from "../state/vcs";
import { buildBaseRefChoices, filterBaseRefChoices } from "../lib/baseRefChoices";
import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

type DiffThemeType = "light" | "dark";
const AUTOMATIC_BASE_REF = "__automatic_base_ref__";

interface CollapsedDiffFilesState {
  readonly scopeKey: string | null;
  readonly fileKeys: ReadonlySet<string>;
}

const EMPTY_COLLAPSED_DIFF_FILE_KEYS: ReadonlySet<string> = new Set();

const DIFF_PANEL_UNSAFE_CSS = `
[data-diffs-header],
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans) !important;
  --diffs-font-family: var(--font-mono) !important;
  --diffs-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-light-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-dark-bg: color-mix(in srgb, var(--card) 90%, var(--background)) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  --diffs-bg-context-override: color-mix(in srgb, var(--background) 97%, var(--foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--background) 94%, var(--foreground));
  --diffs-bg-separator-override: color-mix(in srgb, var(--background) 95%, var(--foreground));
  --diffs-bg-buffer-override: color-mix(in srgb, var(--background) 90%, var(--foreground));

  --diffs-bg-addition-override: color-mix(in srgb, var(--background) 92%, var(--success));
  --diffs-bg-addition-number-override: color-mix(in srgb, var(--background) 88%, var(--success));
  --diffs-bg-addition-hover-override: color-mix(in srgb, var(--background) 85%, var(--success));
  --diffs-bg-addition-emphasis-override: color-mix(in srgb, var(--background) 80%, var(--success));

  --diffs-bg-deletion-override: color-mix(in srgb, var(--background) 92%, var(--destructive));
  --diffs-bg-deletion-number-override: color-mix(in srgb, var(--background) 88%, var(--destructive));
  --diffs-bg-deletion-hover-override: color-mix(in srgb, var(--background) 85%, var(--destructive));
  --diffs-bg-deletion-emphasis-override: color-mix(
    in srgb,
    var(--background) 80%,
    var(--destructive)
  );

  background-color: var(--diffs-bg) !important;
}

[data-file-info] {
  background-color: color-mix(in srgb, var(--card) 94%, var(--foreground)) !important;
  border-block-color: var(--border) !important;
  color: var(--foreground) !important;
}

[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 4;
  background-color: color-mix(in srgb, var(--card) 94%, var(--foreground)) !important;
  border-bottom: 1px solid var(--border) !important;
  align-items: center !important;
  font-family: var(--font-sans) !important;
  font-size: 12px !important;
  line-height: 1 !important;
  min-height: 32px !important;
  padding-block: 6px !important;
}

[data-diffs-header] [data-header-content] {
  align-items: center !important;
  line-height: 1 !important;
}

[data-diffs-header] [data-metadata] {
  align-items: center !important;
  line-height: 1 !important;
  font-variant-numeric: tabular-nums;
}

[data-diffs-header] [data-additions-count],
[data-diffs-header] [data-deletions-count] {
  font-family: var(--font-mono) !important;
  font-size: 11px !important;
  font-variant-numeric: tabular-nums;
  line-height: 1 !important;
}

[data-diffs-header] [data-change-icon],
[data-diffs-header] [data-rename-icon] {
  display: block;
  flex-shrink: 0;
}

[data-title] {
  cursor: pointer;
  transition:
    color 120ms ease,
    text-decoration-color 120ms ease;
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 2px;
  font-family: var(--font-sans) !important;
}

[data-title]:hover {
  color: color-mix(in srgb, var(--foreground) 84%, var(--primary)) !important;
  text-decoration-color: currentColor;
}
`;

interface DiffPanelProps {
  mode?: DiffPanelMode;
  threadRef?: ScopedThreadRef | null;
  composerDraftTarget: ScopedThreadRef | DraftId;
  initialGitScope: "branch" | "unstaged";
}

export function resolveDiffPanelThreadRef(
  explicitThreadRef: ScopedThreadRef | null | undefined,
  routeThreadRef: ScopedThreadRef | null,
): ScopedThreadRef | null {
  return explicitThreadRef ?? routeThreadRef;
}

export { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";

export default function DiffPanel({
  mode = "inline",
  threadRef: explicitThreadRef,
  composerDraftTarget,
  initialGitScope: initialGitScopeProp,
}: DiffPanelProps) {
  const { resolvedTheme, diffThemeName } = useTheme();
  const settings = useClientSettings();
  const [initialGitScope] = useState(initialGitScopeProp);
  const diffRenderMode = useDiffPanelStore((state) => state.diffRenderMode);
  const setDiffRenderMode = useDiffPanelStore((state) => state.setDiffRenderMode);
  const [wordWrap, setWordWrap] = useState(settings.wordWrap);
  const [diffIgnoreWhitespace, setDiffIgnoreWhitespace] = useState(settings.diffIgnoreWhitespace);
  const [baseRefQuery, setBaseRefQuery] = useState("");
  const [fileRailOpen, setFileRailOpen] = useState(false);
  const [activeFileKey, setActiveFileKey] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [pendingDiscardTarget, setPendingDiscardTarget] = useState<{
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly workspaceCwd: string | undefined;
    readonly repositoryRoot: string | undefined;
    readonly filePath: string;
    readonly previousPath?: string;
    readonly fileType: FileDiffMetadata["type"];
  } | null>(null);
  const [discardingFilePath, setDiscardingFilePath] = useState<string | null>(null);
  const [pendingScrollTarget, setPendingScrollTarget] = useState<
    | { readonly kind: "item"; readonly fileKey: string; readonly nonce: number }
    | {
        readonly kind: "line";
        readonly fileKey: string;
        readonly lineNumber: number;
        readonly side: "additions" | "deletions";
        readonly nonce: number;
      }
    | null
  >(null);
  const scrollNonceRef = useRef(0);
  const lastAutoJumpedSearchKeyRef = useRef<string | null>(null);
  const lastHandledSelectedFileRevealRef = useRef<string | null>(null);
  const previousScopeKeyRef = useRef<string | null>(null);
  const hasFindableDiffRef = useRef(false);
  const discardingFilePathRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    discardingFilePathRef.current = discardingFilePath;
  });
  const discardFileCommand = useAtomCommand(vcsEnvironment.discardFile, {
    reportFailure: false,
  });
  const [collapsedDiffFiles, setCollapsedDiffFiles] = useState<CollapsedDiffFilesState>(() => ({
    scopeKey: null,
    fileKeys: EMPTY_COLLAPSED_DIFF_FILE_KEYS,
  }));
  const codeViewRef = useRef<AnnotatableCodeViewHandle>(null);
  const diffContainerRef = useRef<HTMLDivElement>(null);

  const routeThreadRef = useParams({
    strict: false,
    select: (params) => resolveThreadRouteRef(params),
  });
  const activeThreadRef = resolveDiffPanelThreadRef(explicitThreadRef, routeThreadRef);
  const activeThreadId = activeThreadRef?.threadId ?? null;
  const activeThread = useThread(activeThreadRef);
  const activeProjectId = activeThread?.projectId ?? null;
  const activeProject = useProject(
    activeThread && activeProjectId
      ? {
          environmentId: activeThread.environmentId,
          projectId: activeProjectId,
        }
      : null,
  );
  const activeCwd = activeThread?.worktreePath ?? activeProject?.workspaceRoot;
  const activeRepositoryRoot = activeThread?.worktreePath
    ? undefined
    : activeProject?.repositoryIdentity?.rootPath;
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(activeThread?.environmentId ?? null),
  );
  const openInPreferredEditor = useOpenInPreferredEditor(
    activeThread?.environmentId ?? null,
    serverConfig?.availableEditors ?? [],
  );
  const gitStatusQuery = useEnvironmentQuery(
    activeThread !== null && activeThread !== undefined && activeCwd != null
      ? vcsEnvironment.status({
          environmentId: activeThread.environmentId,
          input: { cwd: activeCwd },
        })
      : null,
  );
  const diffSelection = useDiffPanelStore((state) =>
    selectThreadDiffPanelSelection(
      state.byThreadKey,
      activeThreadRef,
      initialGitScope === "unstaged",
    ),
  );
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const orderedTurnDiffSummaries = useMemo(
    () =>
      [...turnDiffSummaries].toSorted((left, right) => {
        const leftTurnCount =
          left.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[left.turnId] ?? 0;
        const rightTurnCount =
          right.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[right.turnId] ?? 0;
        if (leftTurnCount !== rightTurnCount) {
          return rightTurnCount - leftTurnCount;
        }
        return right.completedAt.localeCompare(left.completedAt);
      }),
    [inferredCheckpointTurnCountByTurnId, turnDiffSummaries],
  );

  useEffect(() => {
    if (!activeThreadRef || diffSelection.kind !== "turn") return;
    useDiffPanelStore.getState().reconcileTurnSelection(
      activeThreadRef,
      orderedTurnDiffSummaries.map((summary) => summary.turnId),
    );
  }, [activeThreadRef, diffSelection, orderedTurnDiffSummaries]);

  const selectedTurnId = diffSelection.kind === "turn" ? diffSelection.turnId : null;
  const selectedGitScope = diffSelection.kind === "unstaged" ? "unstaged" : "branch";
  const selectedBaseRef = diffSelection.kind === "branch" ? diffSelection.baseRef : null;
  const selectedFilePath = diffSelection.kind === "turn" ? diffSelection.filePath : null;
  const selectedFileRevealRequestId =
    diffSelection.kind === "turn" ? diffSelection.revealRequestId : 0;
  const selectedTurn =
    selectedTurnId === null
      ? undefined
      : (orderedTurnDiffSummaries.find((summary) => summary.turnId === selectedTurnId) ??
        orderedTurnDiffSummaries[0]);
  const selectedCheckpointTurnCount =
    selectedTurn &&
    (selectedTurn.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[selectedTurn.turnId]);
  const latestTurn = orderedTurnDiffSummaries[0];
  const selectedScopeLabel =
    selectedTurnId === null
      ? selectedGitScope === "unstaged"
        ? "Working tree"
        : "Branch changes"
      : selectedTurn?.turnId === latestTurn?.turnId
        ? "Latest turn"
        : `Turn ${selectedCheckpointTurnCount ?? "?"}`;
  const reviewSectionId = selectedTurn ? `turn:${selectedTurn.turnId}` : selectedGitScope;
  const collapseScopeKey = activeThreadRef
    ? `${activeThreadRef.environmentId}:${activeThreadRef.threadId}:${reviewSectionId}`
    : null;
  const collapsedDiffFileKeys =
    collapsedDiffFiles.scopeKey === collapseScopeKey
      ? collapsedDiffFiles.fileKeys
      : EMPTY_COLLAPSED_DIFF_FILE_KEYS;
  const reviewSectionTitle = selectedTurn
    ? `Turn ${selectedCheckpointTurnCount ?? "?"}`
    : selectedGitScope === "unstaged"
      ? "Working tree"
      : "Branch changes";
  const selectedCheckpointRange = useMemo(
    () =>
      typeof selectedCheckpointTurnCount === "number"
        ? {
            fromTurnCount: Math.max(0, selectedCheckpointTurnCount - 1),
            toTurnCount: selectedCheckpointTurnCount,
          }
        : null,
    [selectedCheckpointTurnCount],
  );
  const activeCheckpointDiff = useCheckpointDiff(
    {
      environmentId: activeThread?.environmentId ?? null,
      threadId: activeThreadId,
      fromTurnCount: selectedCheckpointRange?.fromTurnCount ?? null,
      toTurnCount: selectedCheckpointRange?.toTurnCount ?? null,
      ignoreWhitespace: diffIgnoreWhitespace,
      cacheScope: selectedTurn ? `turn:${selectedTurn.turnId}` : null,
    },
    { enabled: isGitRepo && selectedTurn !== undefined },
  );
  const primaryBranchDiffPreview = useEnvironmentQuery(
    selectedTurnId === null && activeThread && activeCwd
      ? reviewEnvironment.diffPreview({
          environmentId: activeThread.environmentId,
          input: {
            cwd: activeCwd,
            ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
            ignoreWhitespace: diffIgnoreWhitespace,
          },
        })
      : null,
  );
  const shouldRetryBranchDiffAtEnvironmentCwd =
    selectedTurnId === null &&
    primaryBranchDiffPreview.error?.includes("configured workspace root") === true &&
    serverConfig?.cwd !== undefined &&
    serverConfig.cwd !== activeCwd;
  const fallbackBranchDiffPreview = useEnvironmentQuery(
    shouldRetryBranchDiffAtEnvironmentCwd && activeThread && serverConfig
      ? reviewEnvironment.diffPreview({
          environmentId: activeThread.environmentId,
          input: {
            cwd: serverConfig.cwd,
            ...(selectedBaseRef ? { baseRef: selectedBaseRef } : {}),
            ignoreWhitespace: diffIgnoreWhitespace,
          },
        })
      : null,
  );
  const branchDiffPreview = shouldRetryBranchDiffAtEnvironmentCwd
    ? fallbackBranchDiffPreview
    : primaryBranchDiffPreview;
  const selectedGitSource = branchDiffPreview.data?.sources.find(
    (source) => source.kind === (selectedGitScope === "unstaged" ? "working-tree" : "branch-range"),
  );
  const localBranchRefs = useEnvironmentQuery(
    selectedTurnId === null &&
      selectedGitScope === "branch" &&
      activeThread &&
      branchDiffPreview.data?.cwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchDiffPreview.data.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "local",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const remoteBranchRefs = useEnvironmentQuery(
    selectedTurnId === null &&
      selectedGitScope === "branch" &&
      activeThread &&
      branchDiffPreview.data?.cwd
      ? vcsEnvironment.listRefs({
          environmentId: activeThread.environmentId,
          input: {
            cwd: branchDiffPreview.data.cwd,
            includeMatchingRemoteRefs: true,
            refKind: "remote",
            ...(baseRefQuery.trim().length > 0 ? { query: baseRefQuery.trim() } : {}),
            limit: 100,
          },
        })
      : null,
  );
  const baseRefChoices = buildBaseRefChoices(
    localBranchRefs.data?.refs.filter((ref) => ref.name !== selectedGitSource?.headRef) ?? [],
    remoteBranchRefs.data?.refs ?? [],
  );
  const matchingBaseRefChoices = filterBaseRefChoices(baseRefChoices, baseRefQuery);
  const valueForBaseRefChoice = (choice: (typeof baseRefChoices)[number]) =>
    selectedBaseRef && selectedBaseRef === choice.remote?.name
      ? selectedBaseRef
      : (choice.local?.name ?? choice.remote?.name ?? choice.id);
  const baseRefItems = [AUTOMATIC_BASE_REF, ...baseRefChoices.map(valueForBaseRefChoice)];
  const filteredBaseRefItems = [
    ...(baseRefQuery.trim().length === 0 ? [AUTOMATIC_BASE_REF] : []),
    ...matchingBaseRefChoices.map(valueForBaseRefChoice),
  ];
  const gitDiff = selectedGitSource?.diff;

  const selectedPatch = selectedTurn ? activeCheckpointDiff.data?.diff : gitDiff;
  const isSelectedPatchTruncated = !selectedTurn && selectedGitSource?.truncated === true;
  const isLoadingSelectedPatch = selectedTurn
    ? activeCheckpointDiff.isPending
    : branchDiffPreview.isPending;
  const selectedPatchError = selectedTurn ? activeCheckpointDiff.error : branchDiffPreview.error;
  const hasResolvedPatch = typeof selectedPatch === "string";
  const hasNoNetChanges = hasResolvedPatch && selectedPatch.trim().length === 0;
  const renderablePatch = useMemo(
    () =>
      getRenderablePatch(selectedPatch, `diff-panel:${resolvedTheme}`, {
        compactPartialHunkOffsets: selectedTurnId === null,
      }),
    [resolvedTheme, selectedPatch, selectedTurnId],
  );
  const renderableFiles = useMemo(() => {
    if (!renderablePatch || renderablePatch.kind !== "files") {
      return [];
    }
    return renderablePatch.files.toSorted((left, right) =>
      resolveFileDiffPath(left).localeCompare(resolveFileDiffPath(right), undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    );
  }, [renderablePatch]);
  const codeViewFiles = useMemo(
    () =>
      renderableFiles.map((fileDiff) => {
        const fileKey = buildFileDiffRenderKey(fileDiff);
        return {
          fileDiff,
          filePath: resolveFileDiffPath(fileDiff),
          fileKey,
          collapsed: collapsedDiffFileKeys.has(fileKey),
        };
      }),
    [collapsedDiffFileKeys, renderableFiles],
  );
  const diffFileKeys = useMemo(() => codeViewFiles.map((file) => file.fileKey), [codeViewFiles]);
  const allDiffFilesCollapsed = areAllDiffFilesCollapsed(diffFileKeys, collapsedDiffFileKeys);
  const diffLineStat = useMemo(() => getDiffLineStat(renderableFiles), [renderableFiles]);
  const canDiscardWorkingTreeFiles =
    selectedTurnId === null &&
    selectedGitScope === "unstaged" &&
    activeThread !== null &&
    activeThread !== undefined &&
    (branchDiffPreview.data?.cwd ?? activeCwd) != null;

  const findResult = useMemo(
    () =>
      findOpen
        ? findDiffMatches(codeViewFiles, findQuery, { caseSensitive: findCaseSensitive })
        : { matches: [], truncated: false },
    [codeViewFiles, findCaseSensitive, findOpen, findQuery],
  );
  const diffMatches = findResult.matches;
  const boundedFindMatchIndex =
    diffMatches.length === 0
      ? 0
      : ((findMatchIndex % diffMatches.length) + diffMatches.length) % diffMatches.length;
  const activeFindMatch = findOpen ? (diffMatches[boundedFindMatchIndex] ?? null) : null;
  const findHighlightedLine = useMemo(
    () =>
      activeFindMatch
        ? {
            id: activeFindMatch.fileKey,
            range: {
              start: activeFindMatch.lineNumber,
              end: activeFindMatch.lineNumber,
              side: activeFindMatch.side,
            },
          }
        : null,
    [activeFindMatch],
  );

  useIsomorphicLayoutEffect(() => {
    hasFindableDiffRef.current = renderablePatch?.kind === "files" && codeViewFiles.length > 0;
  });

  const scopeChangedThisRender = previousScopeKeyRef.current !== collapseScopeKey;

  useEffect(() => {
    previousScopeKeyRef.current = collapseScopeKey;
    setActiveFileKey(null);
    setFindOpen(false);
    setFindMatchIndex(0);
    setPendingScrollTarget(null);
    lastHandledSelectedFileRevealRef.current = null;
    if (discardingFilePathRef.current === null) {
      setPendingDiscardTarget(null);
    }
  }, [collapseScopeKey]);

  const expandFileIfCollapsed = useCallback(
    (fileKey: string) => {
      setCollapsedDiffFiles((current) => {
        if (current.scopeKey !== collapseScopeKey || !current.fileKeys.has(fileKey)) {
          return current;
        }
        const next = new Set(current.fileKeys);
        next.delete(fileKey);
        return { scopeKey: collapseScopeKey, fileKeys: next };
      });
    },
    [collapseScopeKey],
  );

  const jumpToDiffFile = useCallback(
    (fileKey: string) => {
      setActiveFileKey(fileKey);
      expandFileIfCollapsed(fileKey);
      scrollNonceRef.current += 1;
      setPendingScrollTarget({ kind: "item", fileKey, nonce: scrollNonceRef.current });
    },
    [expandFileIfCollapsed],
  );

  const jumpToDiffMatch = useCallback(
    (index: number) => {
      if (diffMatches.length === 0) return;
      const wrapped = ((index % diffMatches.length) + diffMatches.length) % diffMatches.length;
      setFindMatchIndex(wrapped);
      const match = diffMatches[wrapped];
      if (!match) return;
      setActiveFileKey(match.fileKey);
      expandFileIfCollapsed(match.fileKey);
      scrollNonceRef.current += 1;
      setPendingScrollTarget({
        kind: "line",
        fileKey: match.fileKey,
        lineNumber: match.lineNumber,
        side: match.side,
        nonce: scrollNonceRef.current,
      });
    },
    [diffMatches, expandFileIfCollapsed],
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    lastAutoJumpedSearchKeyRef.current = null;
    requestAnimationFrame(() => {
      diffContainerRef.current?.focus({ preventScroll: true });
    });
  }, []);

  useEffect(() => {
    if (scopeChangedThisRender) {
      lastAutoJumpedSearchKeyRef.current = null;
      return;
    }
    const searchKey =
      findOpen && findQuery.trim().length > 0
        ? `${findCaseSensitive ? "1" : "0"}:${findQuery}`
        : null;
    if (searchKey === lastAutoJumpedSearchKeyRef.current) return;
    lastAutoJumpedSearchKeyRef.current = searchKey;
    setFindMatchIndex(0);
    if (!searchKey) return;
    const firstMatch = diffMatches[0];
    if (!firstMatch) return;
    setActiveFileKey(firstMatch.fileKey);
    expandFileIfCollapsed(firstMatch.fileKey);
    scrollNonceRef.current += 1;
    setPendingScrollTarget({
      kind: "line",
      fileKey: firstMatch.fileKey,
      lineNumber: firstMatch.lineNumber,
      side: firstMatch.side,
      nonce: scrollNonceRef.current,
    });
  }, [
    diffMatches,
    expandFileIfCollapsed,
    findCaseSensitive,
    findOpen,
    findQuery,
    scopeChangedThisRender,
  ]);

  useEffect(() => {
    if (!pendingScrollTarget) return;
    const targetFile = codeViewFiles.find((file) => file.fileKey === pendingScrollTarget.fileKey);
    if (!targetFile) {
      setPendingScrollTarget(null);
      return;
    }
    if (targetFile.collapsed) {
      // Wait for the React commit that propagates collapsed: false into CodeView.
      return;
    }
    if (pendingScrollTarget.kind === "item") {
      codeViewRef.current?.scrollTo({
        type: "item",
        id: pendingScrollTarget.fileKey,
        align: "start",
      });
    } else {
      codeViewRef.current?.scrollTo({
        type: "line",
        id: pendingScrollTarget.fileKey,
        lineNumber: pendingScrollTarget.lineNumber,
        side: pendingScrollTarget.side,
        align: "center",
      });
    }
    setPendingScrollTarget(null);
  }, [codeViewFiles, pendingScrollTarget]);

  useEffect(() => {
    const container = diffContainerRef.current;
    if (!container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      if (!hasFindableDiffRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(true);
      setFindFocusNonce((nonce) => nonce + 1);
    };
    container.addEventListener("keydown", onKeyDown, true);
    return () => container.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const confirmDiscardFile = useCallback(async () => {
    const target = pendingDiscardTarget;
    const currentCwd = branchDiffPreview.data?.cwd ?? activeCwd;
    if (
      !target ||
      !canDiscardWorkingTreeFiles ||
      !activeThread ||
      target.environmentId !== activeThread.environmentId ||
      target.cwd !== currentCwd
    ) {
      return;
    }
    setDiscardingFilePath(target.filePath);
    try {
      const result = await discardFileCommand({
        environmentId: target.environmentId,
        input: {
          cwd: target.cwd,
          relativePath: target.filePath,
          ...(target.previousPath && target.previousPath !== target.filePath
            ? { previousPath: target.previousPath }
            : {}),
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to discard file changes",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      setPendingDiscardTarget(null);
      branchDiffPreview.refresh();

      // Clear any optimistic buffer and refresh file/directory caches so an open
      // FilePreviewPanel reflects the reverted or deleted file immediately.
      const fileCacheCwd = target.workspaceCwd ?? target.cwd;
      const affectedDiffPaths = [
        target.filePath,
        ...(target.previousPath && target.previousPath !== target.filePath
          ? [target.previousPath]
          : []),
      ];
      for (const diffPath of affectedDiffPaths) {
        const workspaceRelPath =
          resolveDiffPathForWorkspace({
            filePath: diffPath,
            workspaceRoot: fileCacheCwd,
            repositoryRoot: target.repositoryRoot,
          }) ?? diffPath;
        clearProjectFileQueryData(target.environmentId, fileCacheCwd, workspaceRelPath);
        appAtomRegistry.refresh(
          getProjectFileQueryAtom(target.environmentId, fileCacheCwd, workspaceRelPath),
        );
      }
      appAtomRegistry.refresh(getProjectEntriesQueryAtom(target.environmentId, fileCacheCwd));
    } finally {
      setDiscardingFilePath(null);
    }
  }, [
    activeCwd,
    activeThread,
    branchDiffPreview,
    canDiscardWorkingTreeFiles,
    discardFileCommand,
    pendingDiscardTarget,
  ]);

  useEffect(() => {
    if (!selectedFilePath) {
      lastHandledSelectedFileRevealRef.current = null;
      return;
    }
    const revealKey = `${collapseScopeKey ?? ""}:${selectedFilePath}:${selectedFileRevealRequestId}`;
    if (lastHandledSelectedFileRevealRef.current === revealKey) return;
    const file = codeViewFiles.find((candidate) => candidate.filePath === selectedFilePath);
    if (!file) return;
    lastHandledSelectedFileRevealRef.current = revealKey;
    setActiveFileKey(file.fileKey);
    expandFileIfCollapsed(file.fileKey);
    scrollNonceRef.current += 1;
    setPendingScrollTarget({ kind: "item", fileKey: file.fileKey, nonce: scrollNonceRef.current });
  }, [
    codeViewFiles,
    collapseScopeKey,
    expandFileIfCollapsed,
    selectedFilePath,
    selectedFileRevealRequestId,
  ]);

  const openDiffFile = useCallback(
    (filePath: string) => {
      openDiffFilePrimaryAction({
        threadRef: activeThreadRef,
        filePath,
        activeCwd,
        repositoryRoot: activeRepositoryRoot,
        openInEditor: (targetPath) => {
          void (async () => {
            const result = await openInPreferredEditor(targetPath);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              console.warn("Failed to open diff file in editor.", {
                operation: "open-diff-file",
                ...(activeThreadRef
                  ? {
                      environmentId: activeThreadRef.environmentId,
                      threadId: activeThreadRef.threadId,
                    }
                  : {}),
                ...safeErrorLogAttributes(squashAtomCommandFailure(result)),
              });
            }
          })();
        },
      });
    },
    [activeCwd, activeRepositoryRoot, activeThreadRef, openInPreferredEditor],
  );
  const toggleDiffFileCollapsed = useCallback(
    (fileKey: string) => {
      setCollapsedDiffFiles((current) => {
        const next = new Set(current.scopeKey === collapseScopeKey ? current.fileKeys : []);
        if (next.has(fileKey)) {
          next.delete(fileKey);
        } else {
          next.add(fileKey);
        }
        return { scopeKey: collapseScopeKey, fileKeys: next };
      });
    },
    [collapseScopeKey],
  );

  const toggleDiffFileCollapse = useCallback(() => {
    setCollapsedDiffFiles((current) => {
      const currentKeys =
        current.scopeKey === collapseScopeKey ? current.fileKeys : EMPTY_COLLAPSED_DIFF_FILE_KEYS;

      return {
        scopeKey: collapseScopeKey,
        fileKeys: toggleAllDiffFiles(diffFileKeys, currentKeys),
      };
    });
  }, [collapseScopeKey, diffFileKeys]);

  const selectTurn = (turnId: TurnId) => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(activeThreadRef, turnId);
  };
  const selectGitScope = (scope: "branch" | "unstaged") => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectGitScope(activeThreadRef, scope);
  };
  const selectBranchBaseRef = (baseRef: string | null) => {
    if (!activeThreadRef) return;
    useDiffPanelStore.getState().selectBranchBaseRef(activeThreadRef, baseRef);
  };

  const headerRow = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-3 [-webkit-app-region:no-drag]">
        <DropdownMenu>
          <DropdownMenuTrigger
            className="inline-flex h-6 max-w-full items-center gap-1 rounded-md bg-muted/70 px-2 text-xs font-medium text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`Diff scope: ${selectedScopeLabel}`}
          >
            <span className="truncate">{selectedScopeLabel}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            <DropdownMenuItem
              className={
                selectedTurnId === null && selectedGitScope === "unstaged"
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => selectGitScope("unstaged")}
            >
              <span>Working tree</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={
                selectedTurnId === null && selectedGitScope === "branch"
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => selectGitScope("branch")}
            >
              <span>Branch changes</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={
                selectedTurnId !== null && selectedTurn?.turnId === latestTurn?.turnId
                  ? "bg-foreground/[0.08]"
                  : undefined
              }
              onClick={() => {
                if (latestTurn) selectTurn(latestTurn.turnId);
              }}
            >
              <span>Latest turn</span>
            </DropdownMenuItem>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>Turn</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-64">
                {orderedTurnDiffSummaries.map((summary) => {
                  const turnCount =
                    summary.checkpointTurnCount ??
                    inferredCheckpointTurnCountByTurnId[summary.turnId] ??
                    "?";
                  return (
                    <DropdownMenuItem
                      key={summary.turnId}
                      className={
                        summary.turnId === selectedTurn?.turnId ? "bg-foreground/[0.08]" : undefined
                      }
                      onClick={() => selectTurn(summary.turnId)}
                    >
                      <span>Turn {turnCount}</span>
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {formatShortTimestamp(summary.completedAt, settings.timestampFormat)}
                      </span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
        {selectedTurnId === null && selectedGitScope === "branch" && selectedGitSource?.baseRef && (
          <div
            className="flex min-w-0 max-w-full items-center gap-2 overflow-hidden text-xs text-muted-foreground"
            title={`${selectedGitSource.headRef ?? "HEAD"} → ${selectedGitSource.baseRef}`}
            aria-label={`Comparing ${selectedGitSource.headRef ?? "HEAD"} against ${selectedGitSource.baseRef}`}
          >
            <span className="min-w-0 max-w-48 truncate">{selectedGitSource.headRef ?? "HEAD"}</span>
            <ArrowRightIcon className="size-3.5 shrink-0 opacity-70" />
            <Combobox
              items={baseRefItems}
              filteredItems={filteredBaseRefItems}
              value={selectedBaseRef ?? AUTOMATIC_BASE_REF}
              onOpenChange={(open) => {
                if (!open) setBaseRefQuery("");
              }}
              onValueChange={(value) => {
                if (!value) return;
                selectBranchBaseRef(value === AUTOMATIC_BASE_REF ? null : value);
              }}
            >
              <ComboboxTrigger
                className="inline-flex min-w-0 max-w-48 items-center gap-1 overflow-hidden rounded-md px-1.5 py-1 outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Change comparison target. Currently ${selectedGitSource.baseRef}`}
              >
                <span className="min-w-0 truncate">{selectedGitSource.baseRef}</span>
                <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
              </ComboboxTrigger>
              <ComboboxPopup
                align="start"
                className="w-72 min-w-0 max-w-[calc(100vw-1rem)] overflow-hidden [&>[data-slot=combobox-popup]]:min-w-0 [&>[data-slot=combobox-popup]]:overflow-hidden"
              >
                <div className="min-w-0 shrink-0 px-3 pt-2.5">
                  <div className="relative -translate-y-px border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
                    <SearchIcon
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1.5 left-0 size-4 shrink-0 text-muted-foreground/55"
                    />
                    <ComboboxInput
                      className="[&_input]:h-6.5 [&_input]:ps-5 [&_input]:font-sans [&_input]:leading-6.5"
                      inputClassName="rounded-none bg-transparent text-sm"
                      placeholder="Search refs..."
                      showTrigger={false}
                      size="sm"
                      unstyled
                      value={baseRefQuery}
                      onChange={(event) => setBaseRefQuery(event.target.value)}
                    />
                  </div>
                </div>
                <div className="grid shrink-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-2 border-b border-border/70 ps-3 pe-6.5 pt-2 pb-1.5 font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
                  <span aria-hidden="true" />
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center">
                    <span>Branch</span>
                    <span className="text-right">Remote</span>
                  </div>
                </div>
                <ComboboxEmpty>No matching refs.</ComboboxEmpty>
                <ComboboxList className="max-h-64 min-w-0 overflow-x-hidden">
                  <ComboboxItem
                    className="h-8 w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)] py-0"
                    contentClassName="w-full min-w-0 overflow-hidden"
                    value={AUTOMATIC_BASE_REF}
                  >
                    <span className="block min-w-0 truncate">Automatic</span>
                  </ComboboxItem>
                  {baseRefChoices.map((choice) => {
                    const item = valueForBaseRefChoice(choice);
                    const hasBoth = choice.local !== null && choice.remote !== null;
                    const useRemote = choice.remote?.name === item;
                    return (
                      <ComboboxItem
                        key={choice.id}
                        className="h-8 w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)] py-0"
                        contentClassName="w-full min-w-0 overflow-hidden"
                        value={item}
                      >
                        <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-center overflow-hidden">
                          <span className="block min-w-0 truncate pe-2">{choice.label}</span>
                          {hasBoth ? (
                            <div
                              className="flex justify-end"
                              onClick={(event) => event.stopPropagation()}
                              onPointerDown={(event) => event.stopPropagation()}
                            >
                              <Switch
                                aria-label={`Use remote version of ${choice.label}`}
                                checked={useRemote}
                                className="[--thumb-size:--spacing(3)]"
                                onCheckedChange={(checked) => {
                                  const nextRef = checked
                                    ? choice.remote?.name
                                    : choice.local?.name;
                                  if (nextRef) selectBranchBaseRef(nextRef);
                                }}
                              />
                            </div>
                          ) : choice.remote ? (
                            <span
                              className="flex justify-end text-muted-foreground"
                              title="Remote only"
                            >
                              <CheckIcon aria-hidden="true" className="size-3" />
                            </span>
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  })}
                </ComboboxList>
              </ComboboxPopup>
            </Combobox>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {codeViewFiles.length > 0 && (
          <DiffStatLabel
            additions={diffLineStat.additions}
            deletions={diffLineStat.deletions}
            className="mr-1 text-[11px]"
            layout="inline"
          />
        )}
        {codeViewFiles.length > 0 && (
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    aria-label={
                      fileRailOpen ? "Hide changed files list" : "Show changed files list"
                    }
                    variant="outline"
                    size="xs"
                    pressed={fileRailOpen}
                    onPressedChange={(pressed) => setFileRailOpen(Boolean(pressed))}
                  />
                }
              >
                <PanelLeftIcon className="size-3" />
                <span className="ml-1 hidden font-mono text-[10px] tabular-nums sm:inline">
                  {codeViewFiles.length}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">
                {fileRailOpen ? "Hide changed files list" : "Show changed files list"}
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    aria-label={findOpen ? "Close find in diff" : "Find in diff"}
                    variant="outline"
                    size="xs"
                    pressed={findOpen}
                    onPressedChange={(pressed) => {
                      const next = Boolean(pressed);
                      if (next) {
                        setFindOpen(true);
                        setFindFocusNonce((nonce) => nonce + 1);
                      } else {
                        closeFindBar();
                      }
                    }}
                  />
                }
              >
                <SearchIcon className="size-3" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                Find in diff (
                {typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
                  ? "⌘F"
                  : "Ctrl+F"}
                )
              </TooltipPopup>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="outline"
                    aria-label={allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
                    onClick={toggleDiffFileCollapse}
                  />
                }
              >
                {allDiffFilesCollapsed ? (
                  <ChevronsUpDownIcon className="size-3" />
                ) : (
                  <ChevronsDownUpIcon className="size-3" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {allDiffFilesCollapsed ? "Expand all files" : "Collapse all files"}
              </TooltipPopup>
            </Tooltip>
          </>
        )}
        <ToggleGroup
          className="shrink-0"
          variant="outline"
          size="xs"
          value={[diffRenderMode]}
          onValueChange={(value) => {
            const next = value[0];
            if (next === "stacked" || next === "split") {
              setDiffRenderMode(next);
            }
          }}
        >
          <Toggle aria-label="Stacked diff view" value="stacked">
            <Rows3Icon className="size-3" />
          </Toggle>
          <Toggle aria-label="Split diff view" value="split">
            <Columns2Icon className="size-3" />
          </Toggle>
        </ToggleGroup>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={wordWrap ? "Disable diff line wrapping" : "Enable diff line wrapping"}
                variant="outline"
                size="xs"
                pressed={wordWrap}
                onPressedChange={(pressed) => {
                  setWordWrap(Boolean(pressed));
                }}
              />
            }
          >
            <TextWrapIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
          </TooltipPopup>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Toggle
                aria-label={
                  diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"
                }
                variant="outline"
                size="xs"
                pressed={diffIgnoreWhitespace}
                onPressedChange={(pressed) => {
                  setDiffIgnoreWhitespace(Boolean(pressed));
                }}
              />
            }
          >
            <PilcrowIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">
            {diffIgnoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
          </TooltipPopup>
        </Tooltip>
      </div>
    </>
  );

  return (
    <DiffPanelShell mode={mode} header={headerRow} containerRef={diffContainerRef}>
      {!activeThread ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Select a thread to inspect turn diffs.
        </div>
      ) : !isGitRepo ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          Turn diffs are unavailable because this project is not a git repository.
        </div>
      ) : selectedTurnId !== null && orderedTurnDiffSummaries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs text-muted-foreground/70">
          No completed turns yet.
        </div>
      ) : (
        <>
          <div className="diff-panel-viewport flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {isSelectedPatchTruncated && (
              <p className="shrink-0 border-b border-border/70 bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
                This diff was truncated because it exceeded the preview limit. The changes shown are
                incomplete.
              </p>
            )}
            {findOpen && renderablePatch?.kind === "files" && (
              <DiffFindBar
                query={findQuery}
                caseSensitive={findCaseSensitive}
                matches={diffMatches}
                truncated={findResult.truncated}
                activeIndex={boundedFindMatchIndex}
                focusNonce={findFocusNonce}
                onQueryChange={(nextQuery) => {
                  setFindQuery(nextQuery);
                }}
                onToggleCaseSensitive={() => {
                  setFindCaseSensitive((current) => !current);
                }}
                onPrev={() => jumpToDiffMatch(boundedFindMatchIndex - 1)}
                onNext={() => jumpToDiffMatch(boundedFindMatchIndex + 1)}
                onClose={closeFindBar}
              />
            )}
            {selectedPatchError && !renderablePatch && (
              <div className="px-3">
                <p className="mb-2 text-[11px] text-red-500/80">{selectedPatchError}</p>
              </div>
            )}
            {!renderablePatch ? (
              isLoadingSelectedPatch ? (
                <DiffPanelLoadingState
                  label={
                    selectedTurn
                      ? "Loading checkpoint diff..."
                      : selectedGitScope === "unstaged"
                        ? "Loading working tree diff..."
                        : "Loading branch diff..."
                  }
                />
              ) : (
                <div className="flex h-full items-center justify-center px-3 py-2 text-xs text-muted-foreground/70">
                  <p>
                    {hasNoNetChanges
                      ? "No net changes in this selection."
                      : "No patch available for this selection."}
                  </p>
                </div>
              )
            ) : renderablePatch.kind === "files" ? (
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {fileRailOpen && codeViewFiles.length > 0 ? (
                  <DiffFileListRail
                    key={collapseScopeKey ?? reviewSectionId}
                    files={codeViewFiles}
                    activeFileKey={activeFileKey}
                    onSelectFile={jumpToDiffFile}
                  />
                ) : null}
                <div
                  className="min-h-0 min-w-0 flex-1"
                  onClickCapture={(event) => {
                    const composedPath = event.nativeEvent.composedPath?.() ?? [];
                    const title = composedPath.find(
                      (node): node is HTMLElement =>
                        node instanceof HTMLElement && node.hasAttribute("data-title"),
                    );
                    const filePath = title?.textContent?.trim();
                    if (filePath) openDiffFile(filePath);
                  }}
                >
                  <AnnotatableCodeView
                    viewerRef={codeViewRef}
                    key={collapseScopeKey ?? reviewSectionId}
                    className="diff-render-surface h-full min-h-0 overflow-auto"
                    files={codeViewFiles}
                    highlightedLine={findHighlightedLine}
                    sectionId={reviewSectionId}
                    sectionTitle={reviewSectionTitle}
                    composerDraftTarget={composerDraftTarget}
                    renderHeaderPrefix={(fileDiff, fileKey, collapsed) => {
                      const filePath = resolveFileDiffPath(fileDiff);
                      return (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <button
                                type="button"
                                className={cn(
                                  "relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  getDiffCollapseIconClassName(fileDiff),
                                )}
                                aria-label={
                                  collapsed ? `Expand ${filePath}` : `Collapse ${filePath}`
                                }
                                aria-expanded={!collapsed}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleDiffFileCollapsed(fileKey);
                                }}
                              />
                            }
                          >
                            {collapsed ? (
                              <ChevronRightIcon className="size-4" />
                            ) : (
                              <ChevronDownIcon className="size-4" />
                            )}
                          </TooltipTrigger>
                          <TooltipPopup side="top">
                            {collapsed ? "Expand diff" : "Collapse diff"}
                          </TooltipPopup>
                        </Tooltip>
                      );
                    }}
                    renderHeaderMetadata={(fileDiff) => {
                      const filePath = resolveFileDiffPath(fileDiff);
                      const previousPath = fileDiff.prevName?.trim();
                      const discardCwd = branchDiffPreview.data?.cwd ?? activeCwd;
                      return (
                        <div
                          className="ml-1 inline-flex items-center gap-1 pointer-coarse:gap-5"
                          onClick={(event) => event.stopPropagation()}
                          onPointerDown={(event) => event.stopPropagation()}
                        >
                          {fileDiff.type !== "deleted" ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    aria-label={`Open ${filePath}`}
                                    className="relative inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      openDiffFile(filePath);
                                    }}
                                  />
                                }
                              >
                                <FileCodeIcon className="size-3.5" aria-hidden />
                              </TooltipTrigger>
                              <TooltipPopup side="top">Open file</TooltipPopup>
                            </Tooltip>
                          ) : null}
                          {canDiscardWorkingTreeFiles && activeThread && discardCwd ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    aria-label={`Discard changes to ${filePath}`}
                                    disabled={discardingFilePath === filePath}
                                    className="relative inline-flex size-6 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setPendingDiscardTarget({
                                        environmentId: activeThread.environmentId,
                                        cwd: discardCwd,
                                        workspaceCwd: activeCwd,
                                        repositoryRoot: activeRepositoryRoot,
                                        filePath,
                                        fileType: fileDiff.type,
                                        ...(previousPath && previousPath !== filePath
                                          ? { previousPath }
                                          : {}),
                                      });
                                    }}
                                  />
                                }
                              >
                                <Undo2Icon className="size-3.5" />
                              </TooltipTrigger>
                              <TooltipPopup side="top">Discard file changes</TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                      );
                    }}
                    options={{
                      diffStyle: diffRenderMode === "split" ? "split" : "unified",
                      lineDiffType: "word-alt",
                      overflow: wordWrap ? "wrap" : "scroll",
                      theme: diffThemeName,
                      themeType: resolvedTheme as DiffThemeType,
                      unsafeCSS: DIFF_PANEL_UNSAFE_CSS,
                      onPostRender: syncDiffTokenContrast,
                      stickyHeaders: true,
                      itemMetrics: { diffHeaderHeight: 33 },
                      layout: { paddingTop: 0, paddingBottom: 8, gap: 8 },
                    }}
                  />
                </div>
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <div className="space-y-2">
                  <p className="text-[11px] text-muted-foreground/75">{renderablePatch.reason}</p>
                  <pre
                    className={cn(
                      "max-h-[72vh] rounded-md border border-border/70 bg-background/70 p-3 font-mono text-[11px] leading-relaxed text-muted-foreground/90",
                      wordWrap
                        ? "overflow-auto whitespace-pre-wrap wrap-break-word"
                        : "overflow-auto",
                    )}
                  >
                    {renderablePatch.text}
                  </pre>
                </div>
              </div>
            )}
          </div>
          <AlertDialog
            open={pendingDiscardTarget !== null}
            onOpenChange={(open) => {
              if (!open && discardingFilePath === null) {
                setPendingDiscardTarget(null);
              }
            }}
          >
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {pendingDiscardTarget?.fileType === "new"
                    ? "Delete new file?"
                    : "Discard file changes?"}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {pendingDiscardTarget?.fileType === "new" ? (
                    <>
                      New file{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.filePath}
                      </code>{" "}
                      will be permanently deleted from disk.
                    </>
                  ) : pendingDiscardTarget?.previousPath &&
                    (pendingDiscardTarget.fileType === "rename-pure" ||
                      pendingDiscardTarget.fileType === "rename-changed") ? (
                    <>
                      Rename from{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.previousPath}
                      </code>{" "}
                      to{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.filePath}
                      </code>{" "}
                      will be reverted, restoring{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.previousPath}
                      </code>{" "}
                      and removing{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.filePath}
                      </code>
                      .
                    </>
                  ) : pendingDiscardTarget?.fileType === "deleted" ? (
                    <>
                      Deleted file{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget.filePath}
                      </code>{" "}
                      will be restored from HEAD.
                    </>
                  ) : (
                    <>
                      Uncommitted changes to{" "}
                      <code className="font-mono text-xs text-foreground">
                        {pendingDiscardTarget?.filePath ?? ""}
                      </code>{" "}
                      will be permanently reverted.
                    </>
                  )}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={<Button variant="outline" disabled={discardingFilePath !== null} />}
                >
                  Cancel
                </AlertDialogClose>
                <Button
                  variant="destructive"
                  disabled={discardingFilePath !== null}
                  onClick={() => void confirmDiscardFile()}
                >
                  {discardingFilePath !== null
                    ? "Discarding…"
                    : pendingDiscardTarget?.fileType === "new"
                      ? "Delete file"
                      : "Discard changes"}
                </Button>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      )}
    </DiffPanelShell>
  );
}
