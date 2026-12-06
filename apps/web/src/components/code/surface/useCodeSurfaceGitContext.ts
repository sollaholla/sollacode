import type { EnvironmentId } from "@t3tools/contracts";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { codeIdeRpc } from "~/state/code";
import { useEnvironmentQuery } from "~/state/query";

import type { CodeBlameLineInfo } from "../CodeEditorViewport";
import { formatRelativeGitTime } from "../CodeGitHistoryPanel";

export interface UseCodeSurfaceGitContextOptions {
  readonly environmentId: EnvironmentId;
  readonly effectiveCwd: string;
  readonly activeTabPath: string | null;
  readonly isBinary: boolean;
  readonly effectiveBlameEnabled: boolean;
}

export interface UseCodeSurfaceGitContextResult {
  readonly selectedRevisionHash: string | null;
  readonly setSelectedRevisionHash: Dispatch<SetStateAction<string | null>>;
  readonly clearSelectedRevision: () => void;
  readonly blameLines: ReadonlyMap<number, CodeBlameLineInfo> | undefined;
  readonly gitDiffMarkers: ReadonlyMap<number, "added" | "modified" | "deleted"> | undefined;
  readonly refreshBlame: () => void;
  readonly refreshDiffMarkers: () => void;
}

export function useCodeSurfaceGitContext({
  environmentId,
  effectiveCwd,
  activeTabPath,
  isBinary,
  effectiveBlameEnabled,
}: UseCodeSurfaceGitContextOptions): UseCodeSurfaceGitContextResult {
  const [selectedRevisionHash, setSelectedRevisionHash] = useState<string | null>(null);
  const clearSelectedRevision = useCallback(() => {
    setSelectedRevisionHash(null);
  }, []);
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

  return {
    selectedRevisionHash,
    setSelectedRevisionHash,
    clearSelectedRevision,
    blameLines,
    gitDiffMarkers,
    refreshBlame: blameQuery.refresh,
    refreshDiffMarkers: diffMarkersQuery.refresh,
  };
}
