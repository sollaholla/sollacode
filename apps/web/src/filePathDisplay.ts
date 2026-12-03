import { isWindowsAbsolutePath, normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";

import { splitPathAndPosition } from "./terminal-links";

function normalizePathSeparators(path: string): string {
  return path.replaceAll("\\", "/");
}

function canonicalizeWindowsDrivePath(path: string): string {
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
}

function trimTrailingPathSeparators(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

function basenameOfPath(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
}

function stripRelativePrefixes(path: string): string {
  return path.replace(/^\.\/+/, "").replace(/^\/+/, "");
}

export function formatWorkspaceRelativePath(
  pathWithPosition: string,
  workspaceRoot: string | undefined,
): string {
  const { path, line, column } = splitPathAndPosition(pathWithPosition);
  const normalizedPath = canonicalizeWindowsDrivePath(
    normalizePathSeparators(normalizeEmbeddedWindowsAbsolutePath(path)),
  );

  let displayPath = normalizedPath;
  if (workspaceRoot) {
    const normalizedWorkspaceRoot = canonicalizeWindowsDrivePath(
      normalizePathSeparators(
        trimTrailingPathSeparators(normalizeEmbeddedWindowsAbsolutePath(workspaceRoot)),
      ),
    );
    const workspaceLabel = basenameOfPath(normalizedWorkspaceRoot);
    const pathForCompare = normalizedPath.toLowerCase();
    const workspaceForCompare = normalizedWorkspaceRoot.toLowerCase();
    const workspaceWithSeparator = `${workspaceForCompare}/`;
    const workspaceLabelWithSeparator = `${workspaceLabel.toLowerCase()}/`;

    if (pathForCompare === workspaceForCompare) {
      displayPath = workspaceLabel;
    } else if (pathForCompare.startsWith(workspaceWithSeparator)) {
      const relativeSuffix = normalizedPath.slice(normalizedWorkspaceRoot.length + 1);
      displayPath = `${workspaceLabel}/${relativeSuffix}`;
    } else if (!normalizedPath.startsWith("/") && !isWindowsAbsolutePath(normalizedPath)) {
      const relativePath = stripRelativePrefixes(normalizedPath);
      displayPath = pathForCompare.startsWith(workspaceLabelWithSeparator)
        ? normalizedPath
        : `${workspaceLabel}/${relativePath}`;
    }
  }

  if (!line) return displayPath;
  return `${displayPath}:${line}${column ? `:${column}` : ""}`;
}

/**
 * Resolves a raw file path (absolute or relative, optionally with `:line[:col]`)
 * to a workspace-relative POSIX path suitable for `FilePreviewPanel`. Returns
 * `null` when the path escapes `workspaceRoot` or cannot be resolved safely.
 */
export function resolveWorkspaceRelativeFilePath(
  pathWithPosition: string,
  workspaceRoot: string | undefined,
): { readonly relativePath: string; readonly line: number | null } | null {
  const trimmed = pathWithPosition.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || /[\r\n]/.test(trimmed)) return null;
  if (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed) ||
    /^(?:file|data|javascript):/i.test(trimmed)
  ) {
    return null;
  }
  const { path, line } = splitPathAndPosition(trimmed);
  const normalizedPath = canonicalizeWindowsDrivePath(
    normalizePathSeparators(normalizeEmbeddedWindowsAbsolutePath(path)),
  );
  if (normalizedPath.length === 0) return null;
  if (
    normalizedPath === "~" ||
    normalizedPath.startsWith("~/") ||
    /^~[^/]+\//.test(normalizedPath)
  ) {
    return null;
  }

  let relativePath: string | null = null;
  const isWindowsAbs = isWindowsAbsolutePath(normalizedPath);
  if (!isWindowsAbs && /^[A-Za-z]:/.test(normalizedPath)) {
    // Reject Windows drive-relative paths like `C:foo/bar.ts`.
    return null;
  }
  if (normalizedPath.startsWith("/") || isWindowsAbs) {
    if (!workspaceRoot) return null;
    const normalizedRoot = canonicalizeWindowsDrivePath(
      normalizePathSeparators(
        trimTrailingPathSeparators(normalizeEmbeddedWindowsAbsolutePath(workspaceRoot)),
      ),
    );
    if (!normalizedRoot) return null;
    const caseInsensitive = isWindowsAbs || isWindowsAbsolutePath(normalizedRoot);
    const pathCompare = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
    const rootCompare = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
    if (!pathCompare.startsWith(`${rootCompare}/`)) return null;
    relativePath = normalizedPath.slice(normalizedRoot.length + 1);
  } else {
    relativePath = stripRelativePrefixes(normalizedPath);
  }

  if (!relativePath) return null;
  const segments = relativePath
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return null;
  }
  const parsedLine = line !== undefined ? Number(line) : null;
  return {
    relativePath: segments.join("/"),
    line: parsedLine !== null && Number.isFinite(parsedLine) ? parsedLine : null,
  };
}
