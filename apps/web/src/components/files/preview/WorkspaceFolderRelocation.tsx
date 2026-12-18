import type { EnvironmentId } from "@t3tools/contracts";
import { File as FileIcon, Folder as FolderIcon, LoaderCircle } from "lucide-react";
import { useMemo } from "react";

import { useProjectPathSearch } from "~/state/queries";

import { directChildEntries, entryName, parentFolderPath } from "../folderEntries";
import {
  decideRelocation,
  type FileRelocation,
  RELOCATION_SEARCH_LIMIT,
  relocationCandidates,
  relocationQuery,
} from "../missingFileRelocation";
import { useProjectEntriesQuery } from "../projectFilesQueryState";

/**
 * A folder opened where a file was expected.
 *
 * Chat links point at folders as readily as files, and the file query answers
 * `path_not_file` for one. That used to end in "Unable to open file"; the
 * folder's contents are the answer the user actually wanted. Entries come
 * from the same listing the explorer uses, narrowed to one level, and each
 * row reopens the panel on that entry — so a folder row lists in turn.
 */
export function WorkspaceFolderPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly onOpenFile: (relativePath: string) => void;
}) {
  const entries = useProjectEntriesQuery(props.environmentId, props.cwd);
  const children = useMemo(
    () => directChildEntries(entries.data?.entries ?? [], props.relativePath),
    [entries.data, props.relativePath],
  );
  const parent = parentFolderPath(props.relativePath);
  if (entries.data === null && entries.isPending) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" />
      </div>
    );
  }
  if (entries.data === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">
        {entries.error ?? "Unable to list this folder."}
      </div>
    );
  }
  const rowClassName =
    "flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none";
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-testid="workspace-folder-preview"
    >
      <ul className="divide-y divide-border/60">
        {parent !== null && parent.length > 0 ? (
          <li>
            <button type="button" className={rowClassName} onClick={() => props.onOpenFile(parent)}>
              <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-mono">..</span>
            </button>
          </li>
        ) : null}
        {children.map((entry) => (
          <li key={entry.path}>
            <button
              type="button"
              className={rowClassName}
              onClick={() => props.onOpenFile(entry.path)}
            >
              {entry.kind === "directory" ? (
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <FileIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 truncate font-mono">
                {entryName(entry.path)}
                {entry.kind === "directory" ? "/" : ""}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {children.length === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground">
          This folder has no listed files.
        </p>
      ) : null}
      {entries.data.truncated ? (
        <p className="px-3 py-3 text-center text-[11px] text-muted-foreground">
          The workspace listing was cut short, so some entries may be missing.
        </p>
      ) : null}
    </div>
  );
}

export type RelocationState = { readonly _tag: "Idle" | "Searching" } | FileRelocation;

/**
 * For a path confirmed missing, the file it most likely meant: the index's
 * files ending with it. Agents name files relative to the folder they `cd`'d
 * into, and joined to the project root those paths miss.
 */
export function useMissingFileRelocation(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string | null;
  readonly missing: boolean;
}): RelocationState {
  const query =
    input.missing && input.relativePath !== null ? relocationQuery(input.relativePath) : null;
  const search = useProjectPathSearch(
    { environmentId: input.environmentId, cwd: input.cwd, query, kind: "file" },
    RELOCATION_SEARCH_LIMIT,
  );
  return useMemo((): RelocationState => {
    if (query === null || input.relativePath === null) return { _tag: "Idle" };
    if (search.isPending || search.searchedQuery !== query) return { _tag: "Searching" };
    if (search.error) return { _tag: "None" };
    return decideRelocation(
      relocationCandidates(search.entries, input.relativePath),
      search.truncated,
    );
  }, [
    input.relativePath,
    query,
    search.entries,
    search.error,
    search.isPending,
    search.searchedQuery,
    search.truncated,
  ]);
}

export function RelocatedFileChoices(props: {
  readonly relativePath: string;
  readonly paths: ReadonlyArray<string>;
  readonly onChoose: (path: string) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Nothing at <span className="font-mono">{props.relativePath}</span> from the project root.
        Files ending with that path:
      </p>
      <ul className="flex w-full max-w-md flex-col gap-1">
        {props.paths.map((path) => (
          <li key={path}>
            <button
              type="button"
              className="w-full truncate rounded-md px-2 py-1.5 text-left font-mono text-xs hover:bg-accent"
              title={path}
              onClick={() => props.onChoose(path)}
            >
              {path}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
