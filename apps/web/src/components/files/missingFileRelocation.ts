/**
 * Finding the file a project-relative link meant when it isn't where it says.
 *
 * Agents often `cd` into a subfolder and then name files relative to it:
 * `tests/deform_timing.rs` for `Engine/crates/heist_render/tests/deform_timing.rs`.
 * Joined to the project root that path is missing. The project index can
 * still find it by its tail, and when exactly one file ends that way it is
 * the file that was meant.
 *
 * Only a path confirmed missing is ever relocated. The index skips ignored
 * files, so "not in the index" proves nothing about a path that exists.
 */
import type { ProjectEntry } from "@t3tools/contracts";

/** Paths the index lists for a query; the server's own ceiling. */
export const RELOCATION_SEARCH_LIMIT = 200;

const MAX_QUERY_LENGTH = 256;

export type FileRelocation =
  | { readonly _tag: "None" }
  | { readonly _tag: "Unique"; readonly path: string }
  | { readonly _tag: "Several"; readonly paths: ReadonlyArray<string> };

/** The written path in the index's form: forward slashes, no leading `./`. */
export function normalizeWrittenPath(relativePath: string): string | null {
  let path = relativePath.trim().replaceAll("\\", "/");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/{2,}/gu, "/").replace(/\/$/u, "");
  if (path.length === 0 || path.startsWith("/")) return null;
  // A path that climbs out of where it was written can't be found by its tail.
  if (path.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  return path;
}

/**
 * What to ask the index for: the whole written path. The index matches paths
 * fuzzily, so every file ending with it still matches, and a common name like
 * `mod.rs` isn't drowned out by every other `mod.rs` before the limit.
 */
export function relocationQuery(relativePath: string): string | null {
  const path = normalizeWrittenPath(relativePath);
  return path === null || path.length > MAX_QUERY_LENGTH ? null : path;
}

/**
 * Files the index holds whose path ends with the written one at a folder
 * boundary, sorted shortest first so the nearest guess leads a list.
 */
export function relocationCandidates(
  entries: ReadonlyArray<ProjectEntry>,
  relativePath: string,
): ReadonlyArray<string> {
  const path = normalizeWrittenPath(relativePath);
  if (path === null) return [];
  const suffix = `/${path}`;
  const found = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "file" && entry.path.endsWith(suffix)) found.add(entry.path);
  }
  return [...found].sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/**
 * One match opens by itself. A truncated search may have cut off a rival, so
 * even one match is then offered rather than assumed.
 */
export function decideRelocation(
  candidates: ReadonlyArray<string>,
  truncated: boolean,
): FileRelocation {
  if (candidates.length === 0) return { _tag: "None" };
  const [only] = candidates;
  if (candidates.length === 1 && only !== undefined && !truncated) {
    return { _tag: "Unique", path: only };
  }
  return { _tag: "Several", paths: candidates };
}
