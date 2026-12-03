import type { ProjectEntry } from "@t3tools/contracts";

import type { RightPanelSurface } from "~/rightPanelStore";

/** Normalize a user-entered workspace-relative path (POSIX separators, trimmed edges). */
export function normalizeWorkspaceEntryInput(raw: string): string {
  return raw
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

/**
 * Validate a relative path entered in New File / New Folder / Rename dialogs.
 * Returns an error string when invalid, or `null` when safe to send to the server.
 */
export function validateWorkspaceEntryPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "Enter a path.";
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    return "Path must be relative to the project root.";
  }
  const normalized = normalizeWorkspaceEntryInput(trimmed);
  if (normalized.length === 0) {
    return "Enter a path.";
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "Path cannot contain '.' or '..' segments.";
  }
  if (segments.some((segment) => segment.toLowerCase() === ".git")) {
    return "Paths inside '.git' are protected.";
  }
  if (normalized.length > 512) {
    return "Path is too long (maximum 512 characters).";
  }
  return null;
}

/**
 * Compute the folder prefix (`"src/components/"` or `""`) for creating a new
 * entry given the currently targeted path and its kind.
 */
export function creationParentPrefix(
  targetPath: string | null,
  targetKind: ProjectEntry["kind"] | undefined,
): string {
  if (!targetPath) return "";
  const cleaned = targetPath.replace(/\/+$/, "");
  if (!cleaned) return "";
  if (targetKind === "directory") {
    return `${cleaned}/`;
  }
  const slashIndex = cleaned.lastIndexOf("/");
  return slashIndex >= 0 ? `${cleaned.slice(0, slashIndex + 1)}` : "";
}

/**
 * Compute open right-panel file tabs affected by renaming a file or folder.
 */
export function resolveRenamedFileTabTargets(
  surfaces: readonly RightPanelSurface[],
  fromRelativePath: string,
  toRelativePath: string,
): ReadonlyArray<{ readonly from: string; readonly to: string }> {
  const prefix = `${fromRelativePath}/`;
  const updates: Array<{ from: string; to: string }> = [];
  for (const surface of surfaces) {
    if (surface.kind !== "file") continue;
    if (surface.relativePath === fromRelativePath) {
      updates.push({ from: surface.relativePath, to: toRelativePath });
    } else if (surface.relativePath.startsWith(prefix)) {
      updates.push({
        from: surface.relativePath,
        to: `${toRelativePath}/${surface.relativePath.slice(prefix.length)}`,
      });
    }
  }
  return updates;
}

/**
 * Compute open right-panel file tabs affected by deleting a file or folder.
 */
export function resolveDeletedFileSurfaces(
  surfaces: readonly RightPanelSurface[],
  deletedRelativePath: string,
): ReadonlyArray<{ readonly surfaceId: string; readonly relativePath: string }> {
  const prefix = `${deletedRelativePath}/`;
  const affected: Array<{ surfaceId: string; relativePath: string }> = [];
  for (const surface of surfaces) {
    if (surface.kind !== "file") continue;
    if (surface.relativePath === deletedRelativePath || surface.relativePath.startsWith(prefix)) {
      affected.push({ surfaceId: surface.id, relativePath: surface.relativePath });
    }
  }
  return affected;
}
