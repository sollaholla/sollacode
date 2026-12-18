import type { SplitDisplayFilePath } from "./types.ts";

export function sanitizeHeaderPath(rawPath: string): string {
  const cleaned = rawPath
    .replaceAll("\0", "")
    .replace(/[\r\n\t\u2028\u2029]/g, "")
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "file";
}

export function formatGitHeaderToken(prefix: "a" | "b", headerPath: string): string {
  if (/[\s"]/.test(headerPath)) {
    const escaped = headerPath.replaceAll('"', '\\"');
    return `"${prefix}/${escaped}"`;
  }
  return `${prefix}/${headerPath}`;
}

export function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/**
 * Splits a display file path (optionally carrying `:line[:col]`) into its
 * prioritized filename and muted parent directory so narrow viewports keep
 * the filename visible first.
 */
export function splitDisplayFilePath(displayPath: string): SplitDisplayFilePath {
  const trimmed = displayPath.trim();
  if (trimmed.length === 0) {
    return { fileName: "", directory: null, fullPath: "" };
  }
  const normalized = trimmed.replaceAll("\\", "/");
  // Keep a trailing `:line` or `:line:col` attached to the filename while
  // stripping trailing directory separators from the path portion.
  const positionMatch = /^(.*?)(:\d+(?::\d+)?)$/.exec(normalized);
  const pathPart = (positionMatch ? positionMatch[1]! : normalized).replace(/\/+$/, "");
  const positionSuffix = positionMatch ? positionMatch[2]! : "";
  if (pathPart.length === 0) {
    return { fileName: trimmed, directory: null, fullPath: trimmed };
  }
  const lastSlash = pathPart.lastIndexOf("/");
  if (lastSlash < 0) {
    return {
      fileName: `${pathPart}${positionSuffix}`,
      directory: null,
      fullPath: trimmed,
    };
  }
  const base = pathPart.slice(lastSlash + 1);
  const dir = lastSlash === 0 ? "/" : pathPart.slice(0, lastSlash);
  if (base.length === 0) {
    return { fileName: trimmed, directory: null, fullPath: trimmed };
  }
  return {
    fileName: `${base}${positionSuffix}`,
    directory: dir,
    fullPath: trimmed,
  };
}
