import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectFileFailure,
  ProjectListEntriesResult,
  ProjectReadFileResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useCallback } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useProjectPathSearch } from "~/state/queries";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

const EMPTY_PROJECT_FILE_PATH = "";
const EMPTY_PROJECT_FILE_QUERY_ATOM = Atom.make(
  AsyncResult.initial<ProjectReadFileResult, never>(false),
).pipe(Atom.withLabel("project-file-query:empty"));
function optimisticFileAtom(environmentId: EnvironmentId, cwd: string, relativePath: string) {
  return projectEnvironment.optimisticFile({ environmentId, cwd, relativePath });
}

interface ProjectQueryState<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

export function getProjectEntriesQueryAtom(environmentId: EnvironmentId, cwd: string) {
  return projectEnvironment.listEntries({ environmentId, input: { cwd } });
}

export function getProjectFileQueryAtom(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
) {
  return projectEnvironment.readFile({
    environmentId,
    input: { cwd, relativePath: relativePath ?? EMPTY_PROJECT_FILE_PATH },
  });
}

export function setProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  mtimeMs?: number,
): void {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const existingMtimeMs = appAtomRegistry.get(atom)?.data.mtimeMs;
  const resolvedMtimeMs = mtimeMs ?? existingMtimeMs;
  appAtomRegistry.set(atom, {
    confirmedAgainst: undefined,
    data: {
      relativePath,
      contents,
      byteLength: new TextEncoder().encode(contents).byteLength,
      truncated: false,
      ...(resolvedMtimeMs !== undefined ? { mtimeMs: resolvedMtimeMs } : {}),
    },
  });
}

export function getOptimisticProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): ProjectReadFileResult | null {
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? null;
}

export function confirmProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
  contents: string,
  mtimeMs?: number,
): boolean {
  const atom = optimisticFileAtom(environmentId, cwd, relativePath);
  const optimisticFile = appAtomRegistry.get(atom);
  if (optimisticFile?.data.contents !== contents) return false;

  const queryAtom = getProjectFileQueryAtom(environmentId, cwd, relativePath);
  const confirmed = {
    ...optimisticFile,
    data: mtimeMs !== undefined ? { ...optimisticFile.data, mtimeMs } : optimisticFile.data,
    confirmedAgainst: appAtomRegistry.get(queryAtom),
  };
  appAtomRegistry.set(atom, confirmed);
  appAtomRegistry.refresh(queryAtom);
  void executeAtomQuery(appAtomRegistry, queryAtom, {
    reportDefect: false,
    reportFailure: false,
  }).then((result) => {
    if (result._tag === "Success" && appAtomRegistry.get(atom) === confirmed) {
      appAtomRegistry.set(atom, null);
    }
  });
  return true;
}

export function resolveProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  data: ProjectReadFileResult | null,
): ProjectReadFileResult | null {
  if (relativePath === null) return data;
  return appAtomRegistry.get(optimisticFileAtom(environmentId, cwd, relativePath))?.data ?? data;
}

export function clearProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  appAtomRegistry.set(optimisticFileAtom(environmentId, cwd, relativePath), null);
}

/**
 * Clear any optimistic draft and force the cached `projects.readFile` query
 * atom to refetch on next access so newly created, renamed, or recreated files
 * never display stale 30-second cached contents.
 */
export function invalidateProjectFileQueryData(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string,
): void {
  appAtomRegistry.set(optimisticFileAtom(environmentId, cwd, relativePath), null);
  appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
}

function errorMessage<A>(result: AsyncResult.AsyncResult<A, unknown>): string | null {
  if (result._tag !== "Failure") return null;
  const cause = Cause.squash(result.cause);
  return cause instanceof Error ? cause.message : "Workspace query failed.";
}

const PROJECT_FILE_FAILURES: ReadonlySet<string> = new Set<ProjectFileFailure>([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "path_not_file",
  "binary_file",
  "file_conflict",
  "protected_path",
  "target_exists",
  "not_found",
  "directory_not_empty",
  "operation_failed",
]);

/**
 * The server's classification of a failed read, when it gave one. The panel
 * branches on this rather than on message text: a folder is not an error to
 * apologise for, it is something to list.
 */
function projectFileFailure<A>(
  result: AsyncResult.AsyncResult<A, unknown>,
): ProjectFileFailure | null {
  if (result._tag !== "Failure") return null;
  const cause: unknown = Cause.squash(result.cause);
  if (typeof cause !== "object" || cause === null || !("failure" in cause)) return null;
  const failure = cause.failure;
  return typeof failure === "string" && PROJECT_FILE_FAILURES.has(failure)
    ? (failure as ProjectFileFailure)
    : null;
}

/**
 * Whether the read failed because nothing is at the path: the server could
 * not resolve it at all. Kept apart from `failure` so an older server, which
 * sends the same fields, answers the same way.
 */
function projectFileMissing<A>(result: AsyncResult.AsyncResult<A, unknown>): boolean {
  if (result._tag !== "Failure") return false;
  const cause: unknown = Cause.squash(result.cause);
  return (
    typeof cause === "object" &&
    cause !== null &&
    "failure" in cause &&
    cause.failure === "operation_failed" &&
    "operation" in cause &&
    cause.operation === "realpath-target"
  );
}

export interface ProjectFileQueryState extends ProjectQueryState<ProjectReadFileResult> {
  /** Latest server-backed file read result (ignoring unsaved optimistic edits). */
  readonly diskData: ProjectReadFileResult | null;
  readonly failure: ProjectFileFailure | null;
  /** Nothing exists at the path, as opposed to a file that can't be read. */
  readonly missing: boolean;
}

export function useProjectEntriesQuery(
  environmentId: EnvironmentId,
  cwd: string,
): ProjectQueryState<ProjectListEntriesResult> {
  const atom = getProjectEntriesQueryAtom(environmentId, cwd);
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = useCallback(() => refreshAtom(), [refreshAtom]);
  return {
    data: Option.getOrNull(AsyncResult.value(result)),
    error: errorMessage(result),
    isPending: result.waiting,
    refresh,
  };
}

/**
 * Backing query for the project file picker: a debounced, bounded, file-only
 * server search. An empty query is a valid request — the index answers it
 * with frecency-ordered files, so the picker's initial view is recent files
 * without transferring the full workspace listing. `matchedQuery` is the
 * query the returned entries were computed for, so the caller can highlight
 * against results instead of half-typed input.
 */
export function useProjectFilePickerQuery(
  environmentId: EnvironmentId,
  cwd: string,
  query: string,
  limit: number,
) {
  const search = useProjectPathSearch({ environmentId, cwd, query, kind: "file" }, limit, {
    allowEmptyQuery: true,
  });

  return {
    entries: search.isPending ? [] : search.entries,
    error: search.error,
    isPending: search.isPending,
    matchedQuery: search.searchedQuery,
  };
}

export function useProjectFileQuery(
  environmentId: EnvironmentId,
  cwd: string,
  relativePath: string | null,
  enabled = true,
): ProjectFileQueryState {
  const atom = enabled
    ? getProjectFileQueryAtom(environmentId, cwd, relativePath)
    : EMPTY_PROJECT_FILE_QUERY_ATOM;
  const result = useAtomValue(atom);
  const refreshAtom = useAtomRefresh(atom);
  const refresh = useCallback(() => refreshAtom(), [refreshAtom]);
  const data = Option.getOrNull(AsyncResult.value(result));
  const optimisticResult = useAtomValue(
    optimisticFileAtom(environmentId, cwd, relativePath ?? EMPTY_PROJECT_FILE_PATH),
  );
  const optimisticFile = relativePath === null ? null : optimisticResult;

  return {
    data: optimisticFile?.data ?? data,
    diskData: data,
    error: errorMessage(result),
    failure: projectFileFailure(result),
    missing: projectFileMissing(result),
    isPending: result.waiting,
    refresh,
  };
}
