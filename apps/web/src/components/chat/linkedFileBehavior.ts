import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceBrowserPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
} from "@t3tools/shared/filePreview";

import { resolveMarkdownFileLinkTarget } from "../../markdown-links";
import { detectCodeLanguage } from "../code/languageRegistry";
import { resolvePathLinkTarget } from "../../terminal-links";

const REVEAL_IN_FILE_EXPLORER_EXTENSIONS = new Set([
  "a",
  "aab",
  "aac",
  "aiff",
  "apk",
  "app",
  "avi",
  "bin",
  "class",
  "deb",
  "dll",
  "dmg",
  "doc",
  "docx",
  "dylib",
  "exe",
  "flac",
  "gz",
  "ipa",
  "iso",
  "jar",
  "lib",
  "m4a",
  "m4v",
  "mkv",
  "mov",
  "mp3",
  "mp4",
  "mpeg",
  "mpg",
  "msi",
  "o",
  "obj",
  "ogg",
  "opus",
  "pkg",
  "ppt",
  "pptx",
  "pyc",
  "rar",
  "rpm",
  "so",
  "tar",
  "tgz",
  "wav",
  "war",
  "wasm",
  "webm",
  "wma",
  "wmv",
  "xls",
  "xlsx",
  "xz",
  "zip",
  "7z",
]);

/**
 * Media, office documents, programs, packages, and archives cannot be
 * represented by the text file panel. On desktop, clicking one should locate
 * the file instead of opening a guaranteed-to-fail text preview.
 */
export function shouldRevealLinkedFileByDefault(filePath: string): boolean {
  const pathWithoutPosition = filePath
    .split(/[?#]/, 1)[0]
    ?.replace(/:\d+(?::\d+)?$/, "")
    .replace(/[\\/]+$/, "");
  const basename = pathWithoutPosition?.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  const extensionIndex = basename.lastIndexOf(".");
  if (extensionIndex < 0 || extensionIndex === basename.length - 1) return false;
  return REVEAL_IN_FILE_EXPLORER_EXTENSIONS.has(basename.slice(extensionIndex + 1));
}

/**
 * Whether a file outside the project opens in the panel's own viewer
 * (HostFilePreview) instead of a browser tab pointed at the host. That viewer
 * reads the file through its signed link, so it works the same on a phone or
 * another computer. Media and anything text-like qualify; HTML keeps the
 * browser, which renders it, and folders, 3D models, archives, office
 * documents and programs keep their existing routes.
 */
export function canPreviewHostFileNatively(filePath: string): boolean {
  const path = filePath
    .split(/[?#]/, 1)[0]!
    .replace(/:\d+(?::\d+)?$/, "")
    .trim();
  if (path.length === 0 || /[\\/]$/.test(path)) return false;
  if (
    isWorkspaceImagePreviewPath(path) ||
    isWorkspaceVideoPreviewPath(path) ||
    isWorkspaceAudioPreviewPath(path) ||
    isWorkspacePdfPreviewPath(path)
  ) {
    return true;
  }
  if (
    isWorkspaceBrowserPreviewPath(path) ||
    isWorkspaceModelPreviewPath(path) ||
    shouldRevealLinkedFileByDefault(path)
  ) {
    return false;
  }
  const basename = path.split(/[\\/]/).at(-1) ?? "";
  // No extension usually means a folder; known names (Makefile, Dockerfile,
  // LICENSE-style dotfiles) are files the code viewer recognises.
  return /\.[^.]+$/.test(basename) || detectCodeLanguage(path).id !== "plaintext";
}

export type LinkedFilePrimaryAction =
  | "image"
  | "browser"
  | "reveal"
  | "preview"
  | "editor"
  /** Hand the file to whatever application the OS has registered for it. */
  | "default-app"
  /** Open a file or folder outside the workspace in the in-app Preview tab via a signed host link. */
  | "host-preview"
  /** The chip's own link: the host's file viewer, in a browser tab on this device. */
  | "viewer"
  /** A short-lived link signed by the host, for a device its viewer's cookie can't reach. */
  | "host-link";

export function resolveLinkedFilePrimaryAction(input: {
  readonly filePath: string;
  readonly workspaceRelativePath: string | null;
  readonly hasImageAction: boolean;
  readonly hasBrowserAction: boolean;
  readonly canRevealOnThisDevice: boolean;
  readonly canOpenInDefaultApp?: boolean;
  readonly canOpenHostInPreview?: boolean;
  readonly canOpenViewerTab?: boolean;
  readonly canOpenHostLink?: boolean;
}): LinkedFilePrimaryAction {
  if (input.hasImageAction) return "image";
  if (input.workspaceRelativePath === null) {
    // Prefer the in-app Preview tab for files and folders outside the workspace
    // (local or remote) instead of opening Finder or an external browser.
    if (input.canOpenHostInPreview === true) return "host-preview";
    // The panel only reads inside the workspace, and "editor" opens the file on
    // the host, which shows nothing where a person on another device is looking.
    if (input.canOpenViewerTab === true) return "viewer";
    if (input.canOpenHostLink === true) return "host-link";
    if (input.canRevealOnThisDevice) return "reveal";
    return "editor";
  }
  // Stays ahead of the panel check: HTML and PDF render directly in the
  // integrated browser preview tab when available.
  if (input.hasBrowserAction) return "browser";
  // Inside the workspace, default to the in-app file editor/viewer panel
  // rather than handing off to native OS apps or Finder. Native app and
  // explorer actions remain available in the context menu.
  return "preview";
}

export function resolveLinkedFileAbsolutePath(
  filePath: string,
  workspaceRoot: string | undefined,
): string | null {
  return workspaceRoot
    ? resolvePathLinkTarget(filePath, workspaceRoot)
    : resolveMarkdownFileLinkTarget(filePath);
}

/**
 * What to do when this computer's filesystem could not produce the file.
 *
 * `revealFile` and `openPath` both answer for the LOCAL machine, and both
 * report plain failure when the path is not on it. A Solla workspace often is
 * not: a remote environment, WSL, or a worktree all put the file somewhere this
 * desktop cannot see. Telling the user "the file no longer exists on this
 * computer" was therefore wrong as often as it was right, and it ended the
 * click in a toast - which is what the owner reported as "sometimes it says
 * the file is not found".
 *
 * The panel reads through the environment that actually owns the file, so it
 * is the better next move whenever the thread gives us one.
 */
export function resolveLocalFileFallback(input: {
  readonly hasThreadRef: boolean;
  readonly workspaceRelativePath: string | null;
}): "preview" | "report" {
  return input.hasThreadRef && input.workspaceRelativePath !== null ? "preview" : "report";
}

/**
 * Whether a chip's link can open the host's file viewer in a tab here. The viewer
 * authenticates with the browser session cookie, so it works for a page on the same
 * origin (a relayed environment included) and not in the desktop app, which has none.
 */
export function canOpenFileViewerTab(input: {
  readonly viewHref: string | null;
  readonly pageOrigin: string | null;
  readonly isDesktopRuntime: boolean;
}): boolean {
  if (input.isDesktopRuntime || input.viewHref === null || input.pageOrigin === null) return false;
  return input.viewHref.startsWith(`${input.pageOrigin}/`);
}
