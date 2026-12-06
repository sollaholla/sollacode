import type { Editor } from "@pierre/diffs/editor";
import type { ProjectReadFileResult } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { FileCommentAnnotationGroup } from "../fileCommentAnnotations";
import {
  findFileMatches,
  findNextMatchIndexAfterReplacement,
  replaceAllFileMatches,
  replaceFileMatch,
  toPierreTextEdit,
} from "../fileFindReplace";

export interface UseFileFindReplaceOptions {
  readonly relativePath: string | null;
  readonly isMedia: boolean;
  readonly isMarkdown: boolean;
  readonly renderMarkdown: boolean;
  readonly fileData: ProjectReadFileResult | null;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly activeEditorRef: React.RefObject<Editor<FileCommentAnnotationGroup> | null>;
  readonly applyEditableContents: (nextContents: string) => void;
  readonly onBumpEditorReloadNonce: () => void;
  readonly onDisableRenderedMarkdown: () => void;
}

export function useFileFindReplace({
  relativePath,
  isMedia,
  isMarkdown,
  renderMarkdown,
  fileData,
  revealLine,
  revealRequestId,
  activeEditorRef,
  applyEditableContents,
  onBumpEditorReloadNonce,
  onDisableRenderedMarkdown,
}: UseFileFindReplaceOptions) {
  const [findOpen, setFindOpen] = useState(false);
  const [findReplaceOpen, setFindReplaceOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findReplacement, setFindReplacement] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findActiveIndex, setFindActiveIndex] = useState(0);
  const [findFocusRequestId, setFindFocusRequestId] = useState(0);
  const [findFocusReplace, setFindFocusReplace] = useState(false);
  const localFindRevealCounterRef = useRef(0);
  const [localFindReveal, setLocalFindReveal] = useState<{
    path: string;
    line: number;
    requestId: number;
  } | null>(null);

  const canSearchFile = relativePath !== null && !isMedia && fileData !== null;
  const canReplaceFile = canSearchFile && !fileData?.truncated && !renderMarkdown;
  const findResult = useMemo(() => {
    if (!findOpen || !canSearchFile || !fileData) {
      return { matches: [], truncated: false };
    }
    return findFileMatches(fileData.contents, findQuery, {
      caseSensitive: findCaseSensitive,
    });
  }, [canSearchFile, fileData, findCaseSensitive, findOpen, findQuery]);

  const clampedFindActiveIndex =
    findResult.matches.length > 0 ? Math.min(findActiveIndex, findResult.matches.length - 1) : 0;

  const revealFindLine = useCallback(
    (line: number) => {
      if (relativePath === null) return;
      localFindRevealCounterRef.current += 1;
      setLocalFindReveal({
        path: relativePath,
        line,
        requestId: localFindRevealCounterRef.current,
      });
    },
    [relativePath],
  );

  // Reset find index and clear local find reveal when switching files or receiving an external reveal.
  useEffect(() => {
    setLocalFindReveal(null);
    setFindActiveIndex(0);
  }, [relativePath, revealLine, revealRequestId]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setLocalFindReveal(null);
  }, []);

  const handleFindQueryChange = useCallback(
    (nextQuery: string) => {
      setFindQuery(nextQuery);
      setFindActiveIndex(0);
      if (nextQuery.length === 0 || !fileData) {
        setLocalFindReveal(null);
        return;
      }
      const nextMatches = findFileMatches(fileData.contents, nextQuery, {
        caseSensitive: findCaseSensitive,
        maxMatches: 1,
      });
      const first = nextMatches.matches[0];
      if (first) {
        revealFindLine(first.lineNumber);
      } else {
        setLocalFindReveal(null);
      }
    },
    [fileData, findCaseSensitive, revealFindLine],
  );

  const handleToggleCaseSensitive = useCallback(() => {
    const nextCaseSensitive = !findCaseSensitive;
    setFindCaseSensitive(nextCaseSensitive);
    setFindActiveIndex(0);
    if (findQuery.length === 0 || !fileData) {
      setLocalFindReveal(null);
      return;
    }
    const nextMatches = findFileMatches(fileData.contents, findQuery, {
      caseSensitive: nextCaseSensitive,
      maxMatches: 1,
    });
    const first = nextMatches.matches[0];
    if (first) {
      revealFindLine(first.lineNumber);
    } else {
      setLocalFindReveal(null);
    }
  }, [fileData, findCaseSensitive, findQuery, revealFindLine]);

  const handleToggleReplaceOpen = useCallback(() => {
    setFindReplaceOpen((current) => !current);
  }, []);

  const handleFindNext = useCallback(() => {
    const count = findResult.matches.length;
    if (count === 0) return;
    const nextIndex = (clampedFindActiveIndex + 1) % count;
    setFindActiveIndex(nextIndex);
    const match = findResult.matches[nextIndex];
    if (match) revealFindLine(match.lineNumber);
  }, [clampedFindActiveIndex, findResult.matches, revealFindLine]);

  const handleFindPrevious = useCallback(() => {
    const count = findResult.matches.length;
    if (count === 0) return;
    const nextIndex = (clampedFindActiveIndex - 1 + count) % count;
    setFindActiveIndex(nextIndex);
    const match = findResult.matches[nextIndex];
    if (match) revealFindLine(match.lineNumber);
  }, [clampedFindActiveIndex, findResult.matches, revealFindLine]);

  const handleReplaceOne = useCallback(() => {
    if (!canReplaceFile || !fileData) return;
    const match = findResult.matches[clampedFindActiveIndex];
    if (!match) return;
    const nextContents = replaceFileMatch(fileData.contents, match, findReplacement);
    const activeEditor = activeEditorRef.current;
    if (activeEditor?.getFile()) {
      activeEditor.applyEdits([toPierreTextEdit(match, findReplacement)], false);
    } else {
      applyEditableContents(nextContents);
      onBumpEditorReloadNonce();
    }
    const remaining = findFileMatches(nextContents, findQuery, {
      caseSensitive: findCaseSensitive,
    }).matches;
    if (remaining.length > 0) {
      const nextIndex = findNextMatchIndexAfterReplacement(
        remaining,
        match.start + findReplacement.length,
      );
      setFindActiveIndex(nextIndex);
      const nextMatch = remaining[nextIndex];
      if (nextMatch) revealFindLine(nextMatch.lineNumber);
    } else {
      setFindActiveIndex(0);
      setLocalFindReveal(null);
    }
  }, [
    activeEditorRef,
    applyEditableContents,
    canReplaceFile,
    clampedFindActiveIndex,
    fileData,
    findCaseSensitive,
    findQuery,
    findReplacement,
    findResult.matches,
    onBumpEditorReloadNonce,
    revealFindLine,
  ]);

  const handleReplaceAll = useCallback(() => {
    if (!canReplaceFile || !fileData) return;
    const allMatches = findFileMatches(fileData.contents, findQuery, {
      caseSensitive: findCaseSensitive,
      maxMatches: Number.MAX_SAFE_INTEGER,
    }).matches;
    if (allMatches.length === 0) return;
    const activeEditor = activeEditorRef.current;
    if (activeEditor?.getFile()) {
      activeEditor.applyEdits(
        allMatches.map((match) => toPierreTextEdit(match, findReplacement)),
        false,
      );
    } else {
      const { contents: nextContents } = replaceAllFileMatches(
        fileData.contents,
        findQuery,
        findReplacement,
        { caseSensitive: findCaseSensitive },
      );
      applyEditableContents(nextContents);
      onBumpEditorReloadNonce();
    }
    setFindActiveIndex(0);
    setLocalFindReveal(null);
  }, [
    activeEditorRef,
    applyEditableContents,
    canReplaceFile,
    fileData,
    findCaseSensitive,
    findQuery,
    findReplacement,
    onBumpEditorReloadNonce,
  ]);

  const openFindBar = useCallback(
    (withReplace: boolean) => {
      if (!canSearchFile) return;
      if (isMarkdown && renderMarkdown) {
        onDisableRenderedMarkdown();
      }
      const allowReplace = withReplace && !fileData?.truncated;
      setFindOpen(true);
      setFindReplaceOpen(allowReplace);
      setFindFocusReplace(allowReplace);
      setFindFocusRequestId((current) => current + 1);
      if (findQuery.length > 0 && fileData) {
        const currentMatches = findFileMatches(fileData.contents, findQuery, {
          caseSensitive: findCaseSensitive,
        }).matches;
        const target =
          currentMatches[Math.min(findActiveIndex, Math.max(0, currentMatches.length - 1))];
        if (target) revealFindLine(target.lineNumber);
      }
    },
    [
      canSearchFile,
      fileData,
      findActiveIndex,
      findCaseSensitive,
      findQuery,
      isMarkdown,
      onDisableRenderedMarkdown,
      renderMarkdown,
      revealFindLine,
    ],
  );

  const effectiveRevealLine =
    localFindReveal?.path === relativePath ? localFindReveal.line : revealLine;
  const effectiveRevealRequestId =
    localFindReveal?.path === relativePath
      ? 1_000_000 + localFindReveal.requestId
      : revealRequestId;

  return {
    findOpen,
    findReplaceOpen,
    findQuery,
    findReplacement,
    findCaseSensitive,
    findFocusRequestId,
    findFocusReplace,
    canSearchFile,
    canReplaceFile,
    findResult,
    clampedFindActiveIndex,
    effectiveRevealLine,
    effectiveRevealRequestId,
    setFindReplacement,
    openFindBar,
    closeFindBar,
    handleFindQueryChange,
    handleToggleCaseSensitive,
    handleToggleReplaceOpen,
    handleFindNext,
    handleFindPrevious,
    handleReplaceOne,
    handleReplaceAll,
  };
}
