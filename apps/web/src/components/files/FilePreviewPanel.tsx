import type {
  EditorId,
  EnvironmentId,
  ProjectWriteFileResult,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  isWorkspaceModelPreviewPath,
  isWorkspacePdfPreviewPath,
  isWorkspaceVideoPreviewPath,
  workspaceAudioMimeType,
  workspaceVideoMimeType,
} from "@t3tools/shared/filePreview";
import { hasShellExecutableExtension } from "@t3tools/shared/fileView";
import { VirtualizedFile, type SelectedLineRange } from "@pierre/diffs";
import { Editor } from "@pierre/diffs/editor";
import { EditProvider, File, type FileOptions, Virtualizer } from "@pierre/diffs/react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  ExternalLink as ExternalLinkIcon,
  Eye,
  File as FileIcon,
  FileCode2,
  Folder as FolderIcon,
  FolderTree,
  Globe2,
  Link as LinkIcon,
  LoaderCircle,
  Search,
} from "lucide-react";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { isBrowserPreviewFile, openFileInPreview } from "~/browser/openFileInPreview";
import { InlinePdfObject } from "./InlinePdfObject";
import { type AssetUrlState, useAssetUrlState } from "~/assets/assetUrls";
import ChatMarkdown from "~/components/ChatMarkdown";
import { OpenInPicker } from "~/components/chat/OpenInPicker";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "~/hooks/useLocalStorage";
import type { DiffThemeName } from "~/lib/diffRendering";
import { syncFileTokenContrast } from "~/lib/diffTokenContrast";
import { cn } from "~/lib/utils";
import { isPreviewSupportedInRuntime } from "~/previewStateStore";
import { resolvePathLinkTarget } from "~/terminal-links";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Toggle } from "~/components/ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";
import { assetEnvironment } from "~/state/assets";
import { useEnvironmentHttpBaseUrl, usePrimaryEnvironmentId } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { projectEnvironment } from "~/state/projects";
import { useProjectPathSearch } from "~/state/queries";
import { useRightPanelStore } from "~/rightPanelStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import FileBrowserPanel from "./FileBrowserPanel";
import { FileFindReplaceBar } from "./FileFindReplaceBar";
import {
  type FileCommentAnnotationEntry,
  type FileCommentAnnotationGroup,
  type FileCommentLineAnnotation,
  formatFileCommentRange,
  nextFileCommentId,
  normalizeFileCommentRange,
  remapFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { installFileEditorDismissal } from "./fileEditorDismissal";
import {
  findFileMatches,
  findNextMatchIndexAfterReplacement,
  replaceAllFileMatches,
  replaceFileMatch,
  toPierreTextEdit,
} from "./fileFindReplace";
import { resolveCenteredFileLineScrollTop } from "./fileLineReveal";
import { LocalCommentAnnotation } from "./LocalCommentAnnotation";
import { projectFileCacheKey, projectFileEditorCacheKey } from "./fileContentRevision";
import { fileBreadcrumbs } from "./filePath";
import {
  DEFAULT_RENDER_MARKDOWN,
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_STORAGE_KEY,
  setMarkdownTaskChecked,
} from "./filePreviewMode";
import {
  FileSaveCoordinator,
  type FileSaveFailureClassification,
  type FileSaveStatus,
} from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  setProjectFileQueryData,
  useProjectEntriesQuery,
  useProjectFileQuery,
} from "./projectFilesQueryState";
import { directChildEntries, entryName, parentFolderPath } from "./folderEntries";
import {
  decideRelocation,
  type FileRelocation,
  RELOCATION_SEARCH_LIMIT,
  relocationCandidates,
  relocationQuery,
} from "./missingFileRelocation";
import { ZoomableImage } from "../chat/ZoomableImage";
import { WorkspaceGlbPreview } from "./WorkspaceGlbPreview";

interface FilePreviewPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  relativePath: string | null;
  threadRef: ScopedThreadRef;
  composerDraftTarget: ScopedThreadRef | DraftId;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  revealLine: number | null;
  revealRequestId: number;
  onOpenFile: (relativePath: string) => void;
  onOpenInCode?: ((relativePath: string, line?: number) => void) | undefined;
  onPendingChange: (relativePath: string, pending: boolean) => void;
}

const FILE_EXPLORER_STORAGE_KEY = "t3code.fileExplorerOpen";
const FILE_SAVE_DEBOUNCE_MS = 500;
const FILE_LINK_REVEAL_ATTRIBUTE = "data-file-link-reveal";
const FILE_LINK_REVEAL_UNSAFE_CSS = `
  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-line] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 82%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-override, var(--diffs-selection-base))
      )
    ) !important;
  }

  [${FILE_LINK_REVEAL_ATTRIBUTE}][data-column-number] {
    background-color: light-dark(
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 75%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      ),
      color-mix(
        in lab,
        var(--diffs-computed-diff-line-bg) 60%,
        var(--diffs-bg-selection-number-override, var(--diffs-selection-base))
      )
    ) !important;
    color: var(--diffs-selection-number-fg) !important;
  }
`;
type FilePostRender = NonNullable<FileOptions<unknown>["onPostRender"]>;

/** Tells the panel when the host has nothing at a media path, so it can look elsewhere. */
function useReportMissingAsset(assetUrl: AssetUrlState, onMissing: (() => void) | undefined) {
  const missing = assetUrl._tag === "Failure" && assetUrl.notFound === true;
  useEffect(() => {
    if (missing) onMissing?.();
  }, [missing, onMissing]);
}

function WorkspaceImagePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
  readonly alt: string;
  readonly onMissing?: (() => void) | undefined;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, {
    _tag: "workspace-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
  });
  useReportMissingAsset(assetUrl, props.onMissing);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (assetUrl._tag === "Failure" || (assetUrl._tag === "Success" && failedUrl === assetUrl.url)) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs leading-relaxed text-destructive">
        Unable to load workspace image.
      </div>
    );
  }

  return assetUrl._tag === "Success" ? (
    <ZoomableImage
      key={assetUrl.url}
      src={assetUrl.url}
      alt={props.alt}
      className="max-h-full max-w-full object-contain"
      surfaceClassName="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4"
      onError={() => setFailedUrl(assetUrl.url)}
    />
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircle className="size-5 animate-spin" />
    </div>
  );
}

/**
 * Hand a file to the system's default application.
 *
 * Only the desktop build can do this - a browser tab has no way to launch
 * another program - so the caller is responsible for offering it only where
 * `window.desktopBridge` exists. Reports the OS's own reason on failure rather
 * than a generic apology, because "no application is registered for .foo" and
 * "the file is gone" ask the user for different things.
 */
async function openPathInDefaultApp(absolutePath: string): Promise<void> {
  const bridge = window.desktopBridge;
  if (!bridge?.openPath) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Unable to open file",
        description: "Opening files in another app needs the Solla Code desktop app.",
      }),
    );
    return;
  }
  try {
    const failure = await bridge.openPath(absolutePath);
    if (failure === "") return;
    toastManager.add(
      stackedThreadToast({ type: "error", title: "Unable to open file", description: failure }),
    );
  } catch (cause) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Unable to open file",
        description: cause instanceof Error ? cause.message : "An error occurred.",
      }),
    );
  }
}

/**
 * What the panel shows for a file it cannot render itself.
 *
 * The old behaviour was to open the panel and then say the format is not
 * supported, which spends a click to reach a dead end. The file's own
 * application can almost always open it, so that is offered as the action
 * instead of presented as an error.
 */
/**
 * A folder opened where a file was expected.
 *
 * Chat links point at folders as readily as files, and the file query answers
 * `path_not_file` for one. That used to end in "Unable to open file"; the
 * folder's contents are the answer the user actually wanted. Entries come
 * from the same listing the explorer uses, narrowed to one level, and each
 * row reopens the panel on that entry — so a folder row lists in turn.
 */
function WorkspaceFolderPreview(props: {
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

type RelocationState = { readonly _tag: "Idle" | "Searching" } | FileRelocation;

/**
 * For a path confirmed missing, the file it most likely meant: the index's
 * files ending with it. Agents name files relative to the folder they `cd`'d
 * into, and joined to the project root those paths miss.
 */
function useMissingFileRelocation(input: {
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

function RelocatedFileChoices(props: {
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

function UnsupportedFilePreview(props: {
  readonly environmentId: EnvironmentId;
  readonly absolutePath: string | null;
  readonly relativePath: string;
  readonly reason: string;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canOpen =
    props.environmentId === primaryEnvironmentId &&
    typeof window !== "undefined" &&
    Boolean(window.desktopBridge?.openPath) &&
    !hasShellExecutableExtension(props.relativePath);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-xs leading-relaxed text-muted-foreground">{props.reason}</p>
      {canOpen && props.absolutePath ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void openPathInDefaultApp(props.absolutePath as string);
          }}
        >
          Open in default app
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Hand the user the media's own URL, so it can be opened outside the panel.
 *
 * The asset URL is already absolute against the connection's base, so on a
 * device reached over Tailscale it is a tailnet URL, and its token is a signed
 * capability in the URL rather than a cookie - which means it travels. Copying
 * it, or opening it in a new tab, is what lets a phone hand a video to the
 * system player, AirDrop it, or keep watching after the panel is closed.
 */
function MediaLinkActions(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, {
    _tag: "workspace-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
  });
  if (assetUrl._tag !== "Success") return null;
  const url = assetUrl.url;
  return (
    <div className="flex items-center gap-1">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Copy media link"
              onClick={() => {
                void navigator.clipboard.writeText(url).then(
                  () =>
                    toastManager.add(
                      stackedThreadToast({ type: "success", title: "Media link copied" }),
                    ),
                  () =>
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: "Unable to copy the media link",
                      }),
                    ),
                );
              }}
            >
              <LinkIcon className="size-4" />
            </Button>
          }
        />
        <TooltipPopup side="bottom">Copy a link that opens this on any device</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Open media in a new tab"
              onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
            >
              <ExternalLinkIcon className="size-4" />
            </Button>
          }
        />
        <TooltipPopup side="bottom">Open outside the panel</TooltipPopup>
      </Tooltip>
    </div>
  );
}

function WorkspaceVideoPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly onMissing?: (() => void) | undefined;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, {
    _tag: "workspace-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
  });
  useReportMissingAsset(assetUrl, props.onMissing);
  const [undecodable, setUndecodable] = useState(false);
  const mimeType = workspaceVideoMimeType(props.relativePath);

  if (assetUrl._tag === "Failure") {
    return (
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="Unable to load this video from the workspace."
      />
    );
  }

  // The container is previewable but its codec is not - a ProRes .mov, say.
  // Nothing in the browser can play it, so hand it to something that can
  // rather than leaving a black rectangle on screen.
  if (undecodable) {
    return (
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="This video uses a codec the preview cannot play."
      />
    );
  }

  return assetUrl._tag === "Success" ? (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/80 p-4">
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- a workspace file has no track */}
      <video
        className="max-h-full max-w-full object-contain"
        controls
        playsInline
        preload="metadata"
        onError={() => setUndecodable(true)}
      >
        <source src={assetUrl.url} {...(mimeType ? { type: mimeType } : {})} />
      </video>
    </div>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircle className="size-5 animate-spin" />
    </div>
  );
}

function WorkspaceAudioPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly onMissing?: (() => void) | undefined;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, {
    _tag: "workspace-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
  });
  useReportMissingAsset(assetUrl, props.onMissing);
  const [undecodable, setUndecodable] = useState(false);
  const mimeType = workspaceAudioMimeType(props.relativePath);
  const fileName = props.relativePath.split("/").at(-1) ?? props.relativePath;

  if (assetUrl._tag === "Failure") {
    return (
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="Unable to load this audio from the workspace."
      />
    );
  }

  if (undecodable) {
    return (
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="This audio uses a codec the preview cannot play."
      />
    );
  }

  return assetUrl._tag === "Success" ? (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto p-4">
      <p className="max-w-full truncate text-sm text-muted-foreground" title={props.relativePath}>
        {fileName}
      </p>
      <audio
        className="w-full max-w-md"
        controls
        preload="metadata"
        onError={() => setUndecodable(true)}
      >
        <source src={assetUrl.url} {...(mimeType ? { type: mimeType } : {})} />
      </audio>
    </div>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircle className="size-5 animate-spin" />
    </div>
  );
}

function WorkspacePdfPreview(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly onMissing?: (() => void) | undefined;
}) {
  const assetUrl = useAssetUrlState(props.environmentId, {
    _tag: "workspace-file",
    threadId: props.threadRef.threadId,
    path: props.absolutePath,
  });
  useReportMissingAsset(assetUrl, props.onMissing);

  if (assetUrl._tag === "Failure") {
    return (
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="Unable to load this PDF from the workspace."
      />
    );
  }

  // An <object> rather than an <iframe>: it renders through the same built-in
  // viewer, and its children are the documented fallback when no PDF plugin is
  // available, which is exactly where the open-in-app action belongs.
  return assetUrl._tag === "Success" ? (
    <InlinePdfObject
      className="min-h-0 flex-1"
      url={assetUrl.url}
      ariaLabel={props.relativePath}
      loadingFallback={
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      }
    >
      <UnsupportedFilePreview
        environmentId={props.environmentId}
        absolutePath={props.absolutePath}
        relativePath={props.relativePath}
        reason="This PDF cannot be displayed here."
      />
    </InlinePdfObject>
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
      <LoaderCircle className="size-5 animate-spin" />
    </div>
  );
}

function clampFileLine(contents: string, requestedLine: number): number {
  let lineCount = 1;
  for (let index = 0; index < contents.length; index += 1) {
    const character = contents.charCodeAt(index);
    if (character === 10) {
      lineCount += 1;
    } else if (character === 13) {
      lineCount += 1;
      if (contents.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return Math.min(Math.max(1, requestedLine), lineCount);
}

function updateFileLinkReveal(fileContainer: HTMLElement, line: number | null): void {
  const root = fileContainer.shadowRoot ?? fileContainer;
  for (const element of root.querySelectorAll<HTMLElement>(`[${FILE_LINK_REVEAL_ATTRIBUTE}]`)) {
    element.removeAttribute(FILE_LINK_REVEAL_ATTRIBUTE);
  }
  if (line === null) return;

  root
    .querySelector<HTMLElement>(`[data-line="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
  root
    .querySelector<HTMLElement>(`[data-column-number="${line}"]`)
    ?.setAttribute(FILE_LINK_REVEAL_ATTRIBUTE, "");
}

/**
 * Frames to keep retrying while the file contents or line metrics are not
 * available yet (fresh mounts hydrate asynchronously).
 */
const REVEAL_MAX_ATTEMPTS = 30;
/**
 * After scrolling to the target, hold it for a short window so late
 * programmatic scroll resets (editable-editor focus and state restoration)
 * cannot silently snap the file back to the top. Real user input cancels the
 * guard immediately.
 */
const REVEAL_GUARD_FRAMES = 20;
const REVEAL_GUARD_TOLERANCE_PX = 2;

interface FileRevealState {
  frameId: number | null;
  cancelGuard: (() => void) | null;
  handledRequestId: number | null;
  latestRequestId: number | null;
}

function useFileLineReveal(
  relativePath: string | null,
  revealLine: number | null,
  revealRequestId: number,
): FilePostRender {
  const [revealStatesByPath] = useState(() => new Map<string, FileRevealState>());

  return useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      if (relativePath === null) return;

      const existingState = revealStatesByPath.get(relativePath);
      const state: FileRevealState = existingState ?? {
        frameId: null,
        cancelGuard: null,
        handledRequestId: null,
        latestRequestId: null,
      };
      if (!existingState) revealStatesByPath.set(relativePath, state);

      const cancelPendingReveal = () => {
        if (state.frameId !== null) {
          cancelAnimationFrame(state.frameId);
          state.frameId = null;
        }
        state.cancelGuard?.();
      };

      if (phase === "unmount") {
        cancelPendingReveal();
        return;
      }

      const contents = instance.file?.contents;
      const targetLine =
        revealLine === null || contents === undefined ? null : clampFileLine(contents, revealLine);
      updateFileLinkReveal(fileContainer, targetLine);

      if (!(instance instanceof VirtualizedFile)) return;

      if (state.latestRequestId !== revealRequestId) {
        cancelPendingReveal();
        state.latestRequestId = revealRequestId;
        state.handledRequestId = null;
      }

      if (revealLine === null) {
        fileContainer.style.minHeight = "";
        return;
      }

      const scrollContainer = fileContainer.closest<HTMLElement>(".file-preview-virtualizer");
      if (!scrollContainer) return;
      fileContainer.style.minHeight = `${Math.ceil(
        Math.max(instance.height, scrollContainer.clientHeight),
      )}px`;

      if (state.handledRequestId === revealRequestId || state.frameId !== null) {
        return;
      }

      const resolveScrollTarget = (line: number): number | null => {
        const linePosition = instance.getLinePosition(line);
        if (!linePosition) return null;

        const scrollContainerRect = scrollContainer.getBoundingClientRect();
        const fileTop =
          scrollContainer.scrollTop +
          fileContainer.getBoundingClientRect().top -
          scrollContainerRect.top;
        const root = fileContainer.shadowRoot ?? fileContainer;
        const renderedLineElement = root.querySelector<HTMLElement>(`[data-line="${line}"]`);
        const renderedLineRect = renderedLineElement?.getBoundingClientRect();

        return resolveCenteredFileLineScrollTop({
          scrollTop: scrollContainer.scrollTop,
          scrollHeight: scrollContainer.scrollHeight,
          viewportTop: scrollContainerRect.top,
          viewportHeight: scrollContainer.clientHeight,
          fileTop,
          estimatedLine: linePosition,
          ...(renderedLineRect && renderedLineRect.height > 0
            ? {
                renderedLine: {
                  top: renderedLineRect.top,
                  height: renderedLineRect.height,
                },
              }
            : {}),
        });
      };

      const guardScrollTarget = (line: number) => {
        let framesLeft = REVEAL_GUARD_FRAMES;
        let guardFrameId: number | null = null;
        const cancelGuard = () => {
          if (guardFrameId !== null) {
            cancelAnimationFrame(guardFrameId);
            guardFrameId = null;
          }
          scrollContainer.removeEventListener("wheel", cancelGuard);
          scrollContainer.removeEventListener("touchstart", cancelGuard);
          scrollContainer.removeEventListener("pointerdown", cancelGuard, true);
          window.removeEventListener("keydown", cancelGuard, true);
          if (state.cancelGuard === cancelGuard) state.cancelGuard = null;
        };
        scrollContainer.addEventListener("wheel", cancelGuard, { passive: true });
        scrollContainer.addEventListener("touchstart", cancelGuard, { passive: true });
        // Pierre stops gutter pointer events from bubbling. Listen in capture
        // so starting a comment cancels the reveal guard before the row expands.
        scrollContainer.addEventListener("pointerdown", cancelGuard, {
          passive: true,
          capture: true,
        });
        window.addEventListener("keydown", cancelGuard, true);
        const holdTarget = () => {
          guardFrameId = null;
          framesLeft -= 1;
          if (framesLeft <= 0 || !scrollContainer.isConnected) {
            cancelGuard();
            return;
          }
          const targetTop = resolveScrollTarget(line);
          if (
            targetTop !== null &&
            Math.abs(scrollContainer.scrollTop - targetTop) > REVEAL_GUARD_TOLERANCE_PX
          ) {
            scrollContainer.scrollTop = targetTop;
          }
          guardFrameId = requestAnimationFrame(holdTarget);
        };
        guardFrameId = requestAnimationFrame(holdTarget);
        state.cancelGuard = cancelGuard;
      };

      const scheduleReveal = (attempt: number) => {
        state.frameId = requestAnimationFrame(() => {
          state.frameId = null;
          if (state.latestRequestId !== revealRequestId || !fileContainer.isConnected) {
            return;
          }

          // Contents and line metrics can lag the first post-render on fresh
          // mounts; clamping against missing contents would scroll to line 1
          // and wrongly mark the request handled.
          const currentContents = instance.file?.contents;
          const line =
            currentContents === undefined ? null : clampFileLine(currentContents, revealLine);
          const targetTop = line === null ? null : resolveScrollTarget(line);
          if (line === null || targetTop === null) {
            if (attempt < REVEAL_MAX_ATTEMPTS) scheduleReveal(attempt + 1);
            return;
          }
          updateFileLinkReveal(fileContainer, line);

          scrollContainer.scrollTop = targetTop;
          state.handledRequestId = revealRequestId;
          guardScrollTarget(line);
        });
      };

      scheduleReveal(0);
    },
    [revealStatesByPath, relativePath, revealLine, revealRequestId],
  );
}

interface EditableFileSurfaceProps {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  contents: string;
  resolvedTheme: "light" | "dark";
  diffThemeName: DiffThemeName;
  revealRequestId: number;
  wordWrap: boolean;
  editorRef: React.RefObject<Editor<FileCommentAnnotationGroup> | null>;
  onPostRender: FilePostRender;
  onContentsChange: (nextContents: string) => void;
}

interface FileSelectionOverride {
  revealRequestId: number;
  range: SelectedLineRange | null;
}

function classifyWriteFileFailure(
  result: Extract<AtomCommandResult<ProjectWriteFileResult, unknown>, { _tag: "Failure" }>,
): FileSaveFailureClassification {
  const cause: unknown = squashAtomCommandFailure(result);
  if (typeof cause === "object" && cause !== null && "failure" in cause) {
    const failure = (cause as { failure?: unknown }).failure;
    if (failure === "file_conflict") {
      const diskMtimeMs =
        "diskMtimeMs" in cause &&
        typeof (cause as { diskMtimeMs?: unknown }).diskMtimeMs === "number"
          ? (cause as { diskMtimeMs: number }).diskMtimeMs
          : undefined;
      return {
        kind: "conflict",
        ...(diskMtimeMs !== undefined ? { diskMtimeMs } : {}),
        message: "This file changed on disk since you opened it.",
      };
    }
  }
  return {
    kind: "error",
    message: cause instanceof Error ? cause.message : "Failed to save file.",
  };
}

function fileMtimeKey(environmentId: EnvironmentId, cwd: string, relativePath: string): string {
  return `${environmentId}:${cwd}:${relativePath}`;
}

function useFileSaveCoordinator({
  environmentId,
  cwd,
  relativePath,
  expectedMtimeMsByPathRef,
  onPendingChange,
  onStatusChange,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string | null;
  expectedMtimeMsByPathRef: React.RefObject<Map<string, number>>;
  onPendingChange: (relativePath: string, pending: boolean) => void;
  onStatusChange: (relativePath: string, status: FileSaveStatus) => void;
}): FileSaveCoordinator<ProjectWriteFileResult, unknown> | null {
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  const coordinator = useMemo(() => {
    if (relativePath === null) return null;
    const key = fileMtimeKey(environmentId, cwd, relativePath);
    return new FileSaveCoordinator<ProjectWriteFileResult, unknown>({
      debounceMs: FILE_SAVE_DEBOUNCE_MS,
      onPendingChange: (pending) => onPendingChange(relativePath, pending),
      onStatusChange: (status) => onStatusChange(relativePath, status),
      classifyFailure: classifyWriteFileFailure,
      persist: (nextContents) => {
        const expectedMtimeMs = expectedMtimeMsByPathRef.current.get(key);
        return writeFile({
          environmentId,
          input: {
            cwd,
            relativePath,
            contents: nextContents,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
          },
        });
      },
      persistForce: (nextContents) =>
        writeFile({
          environmentId,
          input: {
            cwd,
            relativePath,
            contents: nextContents,
          },
        }),
      onConfirmed: () => undefined,
      onSuccess: (confirmedContents, value) => {
        if (value.mtimeMs !== undefined) {
          expectedMtimeMsByPathRef.current.set(key, value.mtimeMs);
        }
        confirmProjectFileQueryData(
          environmentId,
          cwd,
          relativePath,
          confirmedContents,
          value.mtimeMs,
        );
      },
    });
  }, [
    cwd,
    environmentId,
    expectedMtimeMsByPathRef,
    onPendingChange,
    onStatusChange,
    relativePath,
    writeFile,
  ]);

  useEffect(() => () => coordinator?.dispose(), [coordinator]);
  return coordinator;
}

function EditableFileSurface({
  environmentId,
  cwd,
  relativePath,
  composerDraftTarget,
  contents,
  resolvedTheme,
  diffThemeName,
  revealRequestId,
  wordWrap,
  editorRef,
  onPostRender,
  onContentsChange,
}: EditableFileSurfaceProps) {
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const [lineAnnotations, setLineAnnotations] = useState<FileCommentLineAnnotation[]>([]);
  const [selectionOverride, setSelectionOverride] = useState<FileSelectionOverride | null>(null);
  const selectedRange =
    selectionOverride?.revealRequestId === revealRequestId ? selectionOverride.range : null;
  const setSelectedRange = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectionOverride({ revealRequestId, range });
    },
    [revealRequestId],
  );
  const surfaceRef = useRef<HTMLDivElement>(null);
  const selectionFrameRef = useRef<number | null>(null);
  const onContentsChangeRef = useRef(onContentsChange);
  useEffect(() => {
    onContentsChangeRef.current = onContentsChange;
  });
  const editor = useMemo(
    () =>
      new Editor<FileCommentAnnotationGroup>({
        persistState: true,
        persistStateStorage: "inMemory",
        onChange: (file, nextLineAnnotations) => {
          onContentsChangeRef.current(file.contents);
          if (nextLineAnnotations) {
            const remapped = remapFileCommentAnnotations(
              nextLineAnnotations as FileCommentLineAnnotation[],
            );
            setLineAnnotations(remapped);
            for (const annotation of remapped) {
              for (const entry of annotation.metadata.entries) {
                if (entry.kind !== "comment") continue;
                addReviewComment(
                  composerDraftTarget,
                  buildFileReviewComment({
                    id: entry.id,
                    filePath: relativePath,
                    startLine: entry.startLine,
                    endLine: entry.endLine,
                    text: entry.text,
                    contents: file.contents,
                  }),
                );
              }
            }
          }
        },
      }),
    [addReviewComment, composerDraftTarget, relativePath],
  );

  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) {
        editorRef.current = null;
      }
      editor.cleanUp();
    };
  }, [editor, editorRef]);

  const removeAnnotationEntry = useCallback(
    (entryId: string) => {
      setSelectedRange(null);
      removeReviewComment(composerDraftTarget, entryId);
      setLineAnnotations((current) => {
        return current.flatMap((annotation) => {
          const entries = annotation.metadata.entries.filter((entry) => entry.id !== entryId);
          return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
        });
      });
    },
    [composerDraftTarget, removeReviewComment, setSelectedRange],
  );

  const submitAnnotationEntry = useCallback(
    (entryId: string, text: string) => {
      setSelectedRange(null);
      const entry = lineAnnotations
        .flatMap((annotation) => annotation.metadata.entries)
        .find((candidate) => candidate.id === entryId);
      if (entry) {
        addReviewComment(
          composerDraftTarget,
          buildFileReviewComment({
            id: entry.id,
            filePath: relativePath,
            startLine: entry.startLine,
            endLine: entry.endLine,
            text,
            contents,
          }),
        );
      }
      setLineAnnotations((current) =>
        current.map((annotation) => ({
          ...annotation,
          metadata: {
            entries: annotation.metadata.entries.map((annotationEntry) =>
              annotationEntry.id === entryId
                ? { ...annotationEntry, kind: "comment", text }
                : annotationEntry,
            ),
          },
        })),
      );
    },
    [
      addReviewComment,
      composerDraftTarget,
      contents,
      lineAnnotations,
      relativePath,
      setSelectedRange,
    ],
  );

  const beginComment = useCallback((range: SelectedLineRange) => {
    const { startLine, endLine } = normalizeFileCommentRange(range);
    const draftEntry: FileCommentAnnotationEntry = {
      id: nextFileCommentId(),
      kind: "draft",
      startLine,
      endLine,
      text: "",
    };
    setLineAnnotations((current) => {
      const withoutDraft = current.flatMap((annotation) => {
        const entries = annotation.metadata.entries.filter((entry) => entry.kind !== "draft");
        return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
      });
      const existingIndex = withoutDraft.findIndex(
        (annotation) => annotation.lineNumber === endLine,
      );
      if (existingIndex < 0) {
        return [
          ...withoutDraft,
          {
            lineNumber: endLine,
            metadata: { entries: [draftEntry] },
          },
        ];
      }
      return withoutDraft.map((annotation, index) =>
        index === existingIndex
          ? {
              ...annotation,
              metadata: { entries: [...annotation.metadata.entries, draftEntry] },
            }
          : annotation,
      );
    });
  }, []);
  const hasOpenCommentForm = lineAnnotations.some((annotation) =>
    annotation.metadata.entries.some((entry) => entry.kind === "draft"),
  );
  useEffect(() => {
    const root = surfaceRef.current;
    if (!root) return;
    return installFileEditorDismissal({
      root,
      editor,
      isBlocked: () => hasOpenCommentForm,
      onDismiss: () => setSelectedRange(null),
    });
  }, [editor, hasOpenCommentForm, setSelectedRange]);
  const handleLineSelectionEnd = useCallback(
    (range: SelectedLineRange | null) => {
      setSelectedRange(range);
      if (range) {
        beginComment(range);
      }
    },
    [beginComment, setSelectedRange],
  );

  const handlePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onPostRender(fileContainer, instance, phase);

      if (selectionFrameRef.current !== null) {
        cancelAnimationFrame(selectionFrameRef.current);
        selectionFrameRef.current = null;
      }
      if (phase === "unmount") return;

      selectionFrameRef.current = requestAnimationFrame(() => {
        selectionFrameRef.current = null;
        if (!fileContainer.isConnected) return;
        instance.setSelectedLines(selectedRange, { notify: false });
      });
    },
    [onPostRender, selectedRange],
  );

  return (
    <EditProvider editor={editor}>
      <div ref={surfaceRef} className="flex min-h-0 flex-1">
        <Virtualizer
          className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
          config={{
            overscrollSize: 600,
            intersectionObserverMargin: 1200,
          }}
        >
          <File<FileCommentAnnotationGroup>
            file={{
              name: relativePath,
              contents,
              cacheKey: projectFileEditorCacheKey(
                environmentId,
                cwd,
                relativePath,
                contents,
                editor.getFile(),
                diffThemeName,
              ),
            }}
            options={{
              disableFileHeader: true,
              enableGutterUtility: !hasOpenCommentForm,
              enableLineSelection: !hasOpenCommentForm,
              onGutterUtilityClick: setSelectedRange,
              onLineSelectionChange: setSelectedRange,
              onLineSelectionEnd: handleLineSelectionEnd,
              overflow: wordWrap ? "wrap" : "scroll",
              theme: diffThemeName,
              themeType: resolvedTheme,
              unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
              onPostRender: handlePostRender,
            }}
            selectedLines={selectedRange}
            lineAnnotations={lineAnnotations}
            renderAnnotation={(annotation) => (
              <div className="py-1">
                {annotation.metadata.entries.map((entry) => (
                  <LocalCommentAnnotation
                    key={entry.id}
                    kind={entry.kind}
                    rangeLabel={formatFileCommentRange(entry.startLine, entry.endLine)}
                    text={entry.text}
                    onCancel={() => removeAnnotationEntry(entry.id)}
                    onComment={(text) => submitAnnotationEntry(entry.id, text)}
                    onDelete={() => removeAnnotationEntry(entry.id)}
                  />
                ))}
              </div>
            )}
            className="min-h-full"
            contentEditable
          />
        </Virtualizer>
      </div>
    </EditProvider>
  );
}

function RenderedMarkdownSurface({
  environmentId,
  cwd,
  relativePath,
  contents,
  threadRef,
  onContentsChange,
}: {
  environmentId: EnvironmentId;
  cwd: string;
  relativePath: string;
  contents: string;
  threadRef: ScopedThreadRef;
  onContentsChange: (nextContents: string) => void;
}) {
  return (
    <ScrollArea className="min-h-0 flex-1">
      <ChatMarkdown
        text={contents}
        cwd={cwd}
        threadRef={threadRef}
        className="mx-auto max-w-4xl px-6 py-5"
        onTaskListChange={({ markerOffset, checked }) => {
          const currentContents =
            getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
            contents;
          const nextContents = setMarkdownTaskChecked(currentContents, markerOffset, checked);
          if (nextContents === currentContents) return;
          onContentsChange(nextContents);
        }}
      />
    </ScrollArea>
  );
}

function SaveStatusPill({
  status,
  onSaveNow,
  onRetry,
}: {
  readonly status: FileSaveStatus;
  readonly onSaveNow: () => void;
  readonly onRetry: () => void;
}) {
  if (status.kind === "idle") return null;
  if (status.kind === "dirty") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={onSaveNow}
              data-file-save-status="dirty"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/12 dark:text-amber-300"
            >
              <span className="size-1.5 rounded-full bg-amber-500" />
              Unsaved
            </button>
          }
        />
        <TooltipPopup>Save now (⌘S)</TooltipPopup>
      </Tooltip>
    );
  }
  if (status.kind === "saving") {
    return (
      <span
        data-file-save-status="saving"
        className="inline-flex h-6 shrink-0 items-center gap-1 px-1.5 text-[11px] text-muted-foreground"
      >
        <LoaderCircle className="size-3 animate-spin" />
        Saving…
      </span>
    );
  }
  if (status.kind === "saved") {
    return (
      <span
        data-file-save-status="saved"
        className="inline-flex h-6 shrink-0 items-center gap-1 px-1.5 text-[11px] text-muted-foreground"
      >
        <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
        Saved
      </span>
    );
  }
  if (status.kind === "conflict") {
    return (
      <span
        data-file-save-status="conflict"
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-amber-500/15 px-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
      >
        <AlertTriangle className="size-3" />
        Conflict
      </span>
    );
  }
  return (
    <div
      data-file-save-status="error"
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-destructive/12 px-1.5 text-[11px] text-destructive"
      title={status.message}
    >
      <AlertTriangle className="size-3" />
      <span>Save failed</span>
      <button
        type="button"
        onClick={onRetry}
        className="ml-0.5 rounded px-1 font-medium underline underline-offset-2 hover:bg-destructive/15"
      >
        Retry
      </button>
    </div>
  );
}

/**
 * Collapsed by default.
 *
 * The right panel is a split, and the explorer took a large share of it before
 * the user had asked for any file — leaving little room for the file actually
 * being viewed. An explicit stored preference still wins, so opening it once
 * keeps it open; only the unset default changed.
 */
function initialExplorerOpen(): boolean {
  try {
    return getLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, Schema.Boolean) ?? false;
  } catch (error) {
    console.error(error);
    return false;
  }
}

export default function FilePreviewPanel({
  environmentId,
  cwd,
  projectName,
  relativePath,
  threadRef,
  composerDraftTarget,
  keybindings,
  availableEditors,
  revealLine,
  revealRequestId,
  onOpenFile,
  onOpenInCode,
  onPendingChange,
}: FilePreviewPanelProps) {
  const { resolvedTheme, diffThemeName } = useTheme();
  const wordWrap = useClientSettings((settings) => settings.wordWrap);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const isImage = relativePath !== null && isWorkspaceImagePreviewPath(relativePath);
  const isVideo = relativePath !== null && isWorkspaceVideoPreviewPath(relativePath);
  const isAudio = relativePath !== null && isWorkspaceAudioPreviewPath(relativePath);
  const isPdf = relativePath !== null && isWorkspacePdfPreviewPath(relativePath);
  const isModel = relativePath !== null && isWorkspaceModelPreviewPath(relativePath);
  // Media and 3D models are fetched as asset URLs, never as text. Reading binary
  // media through the text file query would fail or pull large blobs as strings.
  const isMedia = isImage || isVideo || isAudio || isPdf || isModel;
  const file = useProjectFileQuery(environmentId, cwd, relativePath, !isMedia);
  // Media never runs the text query, so its previews say when the host had
  // nothing at the path. Keyed by path so the next file starts clean.
  const [missingMediaPath, setMissingMediaPath] = useState<string | null>(null);
  const reportMediaMissing = useCallback(() => setMissingMediaPath(relativePath), [relativePath]);
  const missing =
    relativePath !== null && (isMedia ? missingMediaPath === relativePath : file.missing);
  const relocation = useMissingFileRelocation({ environmentId, cwd, relativePath, missing });
  const retargetFile = useCallback(
    (path: string) => {
      if (relativePath) useRightPanelStore.getState().retargetFile(threadRef, relativePath, path);
    },
    [relativePath, threadRef],
  );
  // A lone match is the file that was meant: open it in this tab. Each hop
  // only lengthens the path, so a stale index can't send it round in circles.
  useEffect(() => {
    if (relocation._tag === "Unique") retargetFile(relocation.path);
  }, [relocation, retargetFile]);

  const panelRef = useRef<HTMLDivElement>(null);
  const activeEditorRef = useRef<Editor<FileCommentAnnotationGroup> | null>(null);
  const expectedMtimeMsByPathRef = useRef(new Map<string, number>());
  const [saveStatusByPath, setSaveStatusByPath] = useState<ReadonlyMap<string, FileSaveStatus>>(
    () => new Map(),
  );
  const [editorReloadNonce, setEditorReloadNonce] = useState(0);

  const handleSaveStatusChange = useCallback(
    (path: string, status: FileSaveStatus) => {
      const key = fileMtimeKey(environmentId, cwd, path);
      setSaveStatusByPath((current) => {
        const next = new Map(current);
        if (status.kind === "idle") {
          next.delete(key);
        } else {
          next.set(key, status);
        }
        return next;
      });
    },
    [cwd, environmentId],
  );

  const clearTrackedMetadataForPrefix = useCallback(
    (targetPath: string) => {
      const exactKey = fileMtimeKey(environmentId, cwd, targetPath);
      const prefixKey = `${exactKey}/`;
      for (const candidate of expectedMtimeMsByPathRef.current.keys()) {
        if (candidate === exactKey || candidate.startsWith(prefixKey)) {
          expectedMtimeMsByPathRef.current.delete(candidate);
        }
      }
      setSaveStatusByPath((current) => {
        let changed = false;
        const next = new Map(current);
        for (const candidate of current.keys()) {
          if (candidate === exactKey || candidate.startsWith(prefixKey)) {
            next.delete(candidate);
            changed = true;
          }
        }
        return changed ? next : current;
      });
    },
    [cwd, environmentId],
  );

  const editableRelativePath =
    relativePath !== null && !isMedia && !file.data?.truncated ? relativePath : null;
  const saveCoordinator = useFileSaveCoordinator({
    environmentId,
    cwd,
    relativePath: editableRelativePath,
    expectedMtimeMsByPathRef,
    onPendingChange,
    onStatusChange: handleSaveStatusChange,
  });

  const activeFileKey =
    relativePath !== null ? fileMtimeKey(environmentId, cwd, relativePath) : null;
  const activeSaveStatus: FileSaveStatus =
    activeFileKey !== null
      ? (saveStatusByPath.get(activeFileKey) ?? { kind: "idle" })
      : { kind: "idle" };

  // Rehydrate conflict pause when returning to a tab whose conflict was not yet resolved.
  const activeSaveStatusRef = useRef(activeSaveStatus);
  useEffect(() => {
    activeSaveStatusRef.current = activeSaveStatus;
  });
  useEffect(() => {
    if (!saveCoordinator) return;
    const status = activeSaveStatusRef.current;
    if (status.kind === "conflict" && !saveCoordinator.isConflicted()) {
      saveCoordinator.markExternalConflict(status.message, status.diskMtimeMs);
    }
  }, [saveCoordinator]);

  // Refresh the active text file when the app window regains focus so external
  // edits from agents, terminals, or another editor surface immediately.
  const refreshFileRef = useRef(file.refresh);
  useEffect(() => {
    refreshFileRef.current = file.refresh;
  });
  useEffect(() => {
    if (relativePath === null || isMedia) return;
    const handleWindowFocus = () => {
      refreshFileRef.current();
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [isMedia, relativePath]);

  // Track loaded disk mtimeMs and detect newer external disk changes.
  useEffect(() => {
    if (
      relativePath === null ||
      isMedia ||
      file.diskData === null ||
      file.diskData.relativePath !== relativePath ||
      file.diskData.mtimeMs === undefined
    ) {
      return;
    }
    const key = fileMtimeKey(environmentId, cwd, relativePath);
    const knownMtimeMs = expectedMtimeMsByPathRef.current.get(key);
    const diskMtimeMs = file.diskData.mtimeMs;
    if (knownMtimeMs === undefined) {
      expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
      return;
    }
    // Ignore matching or stale out-of-order read responses older than our last
    // confirmed write so an older query never regresses mtime or triggers a false conflict.
    if (diskMtimeMs <= knownMtimeMs + 1) {
      return;
    }

    const optimistic = getOptimisticProjectFileQueryData(environmentId, cwd, relativePath);
    const hasDivergentOptimistic =
      optimistic !== null && optimistic.contents !== file.diskData.contents;
    const hasDivergentLocalEdits =
      hasDivergentOptimistic ||
      ((saveCoordinator?.hasPendingEdits() ?? false) &&
        (optimistic === null || optimistic.contents !== file.diskData.contents));
    if (hasDivergentLocalEdits) {
      saveCoordinator?.markExternalConflict(
        "This file changed on disk while you had unsaved edits.",
        diskMtimeMs,
      );
      return;
    }

    // Clean buffer: silently accept the fresh disk contents, advance expected mtime,
    // and bump reload nonce so Pierre's internal document cache never serves a stale hash.
    expectedMtimeMsByPathRef.current.set(key, diskMtimeMs);
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    setEditorReloadNonce((current) => current + 1);
  }, [cwd, environmentId, file.diskData, isMedia, relativePath, saveCoordinator]);

  const applyEditableContents = useCallback(
    (nextContents: string) => {
      if (relativePath === null || !saveCoordinator) return;
      setProjectFileQueryData(environmentId, cwd, relativePath, nextContents);
      saveCoordinator.change(nextContents);
    },
    [cwd, environmentId, relativePath, saveCoordinator],
  );

  const handleReloadFromDisk = useCallback(() => {
    if (relativePath === null) return;
    saveCoordinator?.acceptExternalContents();
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    expectedMtimeMsByPathRef.current.delete(fileMtimeKey(environmentId, cwd, relativePath));
    setEditorReloadNonce((current) => current + 1);
    file.refresh();
  }, [cwd, environmentId, file, relativePath, saveCoordinator]);

  const handleOverwriteDisk = useCallback(() => {
    if (relativePath === null || !saveCoordinator) return;
    const latestContents =
      getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
      file.data?.contents;
    void saveCoordinator.forceOverwrite(latestContents);
  }, [cwd, environmentId, file.data?.contents, relativePath, saveCoordinator]);

  const handleRetrySave = useCallback(() => {
    if (relativePath === null || !saveCoordinator) return;
    const latestContents =
      getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
      file.data?.contents;
    void saveCoordinator.retry(latestContents);
  }, [cwd, environmentId, file.data?.contents, relativePath, saveCoordinator]);

  const handleBeforeRenamePath = useCallback(
    async (targetPath: string): Promise<boolean> => {
      if (!relativePath || !saveCoordinator) return true;
      if (relativePath === targetPath || relativePath.startsWith(`${targetPath}/`)) {
        if (saveCoordinator.isConflicted() || activeSaveStatusRef.current.kind === "conflict") {
          return false;
        }
        if (activeSaveStatusRef.current.kind === "error") {
          const latestContents =
            getOptimisticProjectFileQueryData(environmentId, cwd, relativePath)?.contents ??
            file.data?.contents;
          await saveCoordinator.retry(latestContents);
        } else {
          await saveCoordinator.flushNow();
        }
        return (
          !saveCoordinator.hasPendingEdits() &&
          !saveCoordinator.isConflicted() &&
          saveCoordinator.getStatus().kind !== "error"
        );
      }
      return true;
    },
    [cwd, environmentId, file.data?.contents, relativePath, saveCoordinator],
  );

  const handleAfterCreatePath = useCallback(
    (createdPath: string) => {
      clearTrackedMetadataForPrefix(createdPath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const handleAfterRenamePaths = useCallback(
    (fromRelativePath: string, toRelativePath: string) => {
      clearTrackedMetadataForPrefix(fromRelativePath);
      clearTrackedMetadataForPrefix(toRelativePath);
    },
    [clearTrackedMetadataForPrefix],
  );

  const handleAfterDeletePath = useCallback(
    (deletedPath: string) => {
      if (
        relativePath &&
        saveCoordinator &&
        (relativePath === deletedPath || relativePath.startsWith(`${deletedPath}/`))
      ) {
        saveCoordinator.acceptExternalContents();
      }
      clearTrackedMetadataForPrefix(deletedPath);
    },
    [clearTrackedMetadataForPrefix, relativePath, saveCoordinator],
  );

  const [explorerOpen, setExplorerOpen] = useState(initialExplorerOpen);
  // Reading markdown rendered is a preference, not a property of one file. Keeping
  // it on the panel meant a thread switch dropped it and forced source back.
  const [renderMarkdownPreferred, setRenderMarkdownPreferred] = useLocalStorage(
    RENDER_MARKDOWN_STORAGE_KEY,
    DEFAULT_RENDER_MARKDOWN,
    Schema.Boolean,
  );
  // Paired with the path on purpose: each file surface counts its reveals from
  // one, so a bare id would let a dismissed reveal on one file swallow the first
  // reveal on the next.
  const [handledReveal, setHandledReveal] = useState<{ path: string; requestId: number } | null>(
    null,
  );
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const isMarkdown = relativePath ? isMarkdownPreviewFile(relativePath) : false;
  // A reveal still wins over the preference: the line only exists in the source.
  const renderMarkdown =
    isMarkdown &&
    renderMarkdownPreferred &&
    (revealLine === null ||
      (handledReveal?.path === relativePath && handledReveal.requestId === revealRequestId));
  const canOpenInBrowser =
    relativePath !== null && isPreviewSupportedInRuntime() && isBrowserPreviewFile(relativePath);
  const absolutePath = relativePath ? resolvePathLinkTarget(relativePath, cwd) : null;
  const breadcrumbs = useMemo(
    () => (relativePath ? fileBreadcrumbs(projectName, relativePath) : []),
    [projectName, relativePath],
  );

  // In-file Find & Replace state.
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

  const canSearchFile = relativePath !== null && !isMedia && file.data !== null;
  const canReplaceFile = canSearchFile && !file.data?.truncated && !renderMarkdown;
  const findResult = useMemo(() => {
    if (!findOpen || !canSearchFile || !file.data) {
      return { matches: [], truncated: false };
    }
    return findFileMatches(file.data.contents, findQuery, {
      caseSensitive: findCaseSensitive,
    });
  }, [canSearchFile, file.data, findCaseSensitive, findOpen, findQuery]);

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
      if (nextQuery.length === 0 || !file.data) {
        setLocalFindReveal(null);
        return;
      }
      const nextMatches = findFileMatches(file.data.contents, nextQuery, {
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
    [file.data, findCaseSensitive, revealFindLine],
  );

  const handleToggleCaseSensitive = useCallback(() => {
    const nextCaseSensitive = !findCaseSensitive;
    setFindCaseSensitive(nextCaseSensitive);
    setFindActiveIndex(0);
    if (findQuery.length === 0 || !file.data) {
      setLocalFindReveal(null);
      return;
    }
    const nextMatches = findFileMatches(file.data.contents, findQuery, {
      caseSensitive: nextCaseSensitive,
      maxMatches: 1,
    });
    const first = nextMatches.matches[0];
    if (first) {
      revealFindLine(first.lineNumber);
    } else {
      setLocalFindReveal(null);
    }
  }, [file.data, findCaseSensitive, findQuery, revealFindLine]);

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
    if (!canReplaceFile || !file.data) return;
    const match = findResult.matches[clampedFindActiveIndex];
    if (!match) return;
    const nextContents = replaceFileMatch(file.data.contents, match, findReplacement);
    const activeEditor = activeEditorRef.current;
    if (activeEditor?.getFile()) {
      activeEditor.applyEdits([toPierreTextEdit(match, findReplacement)], false);
    } else {
      applyEditableContents(nextContents);
      setEditorReloadNonce((current) => current + 1);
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
    applyEditableContents,
    canReplaceFile,
    clampedFindActiveIndex,
    file.data,
    findCaseSensitive,
    findQuery,
    findReplacement,
    findResult.matches,
    revealFindLine,
  ]);

  const handleReplaceAll = useCallback(() => {
    if (!canReplaceFile || !file.data) return;
    const allMatches = findFileMatches(file.data.contents, findQuery, {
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
        file.data.contents,
        findQuery,
        findReplacement,
        { caseSensitive: findCaseSensitive },
      );
      applyEditableContents(nextContents);
      setEditorReloadNonce((current) => current + 1);
    }
    setFindActiveIndex(0);
    setLocalFindReveal(null);
  }, [
    applyEditableContents,
    canReplaceFile,
    file.data,
    findCaseSensitive,
    findQuery,
    findReplacement,
  ]);

  const openFindBar = useCallback(
    (withReplace: boolean) => {
      if (!canSearchFile) return;
      if (isMarkdown && renderMarkdown) {
        setRenderMarkdownPreferred(false);
      }
      const allowReplace = withReplace && !file.data?.truncated;
      setFindOpen(true);
      setFindReplaceOpen(allowReplace);
      setFindFocusReplace(allowReplace);
      setFindFocusRequestId((current) => current + 1);
      if (findQuery.length > 0 && file.data) {
        const currentMatches = findFileMatches(file.data.contents, findQuery, {
          caseSensitive: findCaseSensitive,
        }).matches;
        const target =
          currentMatches[Math.min(findActiveIndex, Math.max(0, currentMatches.length - 1))];
        if (target) revealFindLine(target.lineNumber);
      }
    },
    [
      canSearchFile,
      file.data,
      findActiveIndex,
      findCaseSensitive,
      findQuery,
      isMarkdown,
      renderMarkdown,
      revealFindLine,
      setRenderMarkdownPreferred,
    ],
  );

  // Scoped Cmd+S (save immediately instead of composer stash), Cmd+F (Find),
  // and Cmd+Option+F / Cmd+H (Find & Replace) capture inside the file panel.
  // Checks both logical key and physical `event.code` because macOS Option+F
  // produces "ƒ" while `code` stays "KeyF".
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = (event.metaKey || event.ctrlKey) && !event.shiftKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      const isS = key === "s" || event.code === "KeyS";
      const isF = key === "f" || event.code === "KeyF";
      const isH = key === "h" || event.code === "KeyH";
      if (!event.altKey && isS) {
        event.preventDefault();
        event.stopPropagation();
        void saveCoordinator?.flushNow();
        return;
      }
      if (!event.altKey && isF) {
        if (!canSearchFile) return;
        event.preventDefault();
        event.stopPropagation();
        openFindBar(false);
        return;
      }
      if ((event.altKey && isF) || (!event.altKey && isH)) {
        if (!canSearchFile) return;
        event.preventDefault();
        event.stopPropagation();
        openFindBar(!file.data?.truncated);
      }
    };
    panel.addEventListener("keydown", onKeyDown, true);
    return () => panel.removeEventListener("keydown", onKeyDown, true);
  }, [canSearchFile, file.data?.truncated, openFindBar, saveCoordinator]);

  const effectiveRevealLine =
    localFindReveal?.path === relativePath ? localFindReveal.line : revealLine;
  const effectiveRevealRequestId =
    localFindReveal?.path === relativePath
      ? 1_000_000 + localFindReveal.requestId
      : revealRequestId;
  const onFileLineReveal = useFileLineReveal(
    relativePath,
    effectiveRevealLine,
    effectiveRevealRequestId,
  );
  const onFilePostRender = useCallback<FilePostRender>(
    (fileContainer, instance, phase) => {
      onFileLineReveal(fileContainer, instance, phase);
      syncFileTokenContrast(fileContainer, instance, phase);
    },
    [onFileLineReveal],
  );

  useEffect(() => {
    const currentCrumb = breadcrumbRef.current?.querySelector<HTMLElement>(
      "[data-current-file-crumb='true']",
    );
    currentCrumb?.scrollIntoView({ block: "nearest", inline: "end" });
  }, [relativePath]);

  const toggleExplorer = () => {
    setExplorerOpen((current) => {
      const next = !current;
      try {
        setLocalStorageItem(FILE_EXPLORER_STORAGE_KEY, next, Schema.Boolean);
      } catch (error) {
        console.error(error);
      }
      return next;
    });
  };

  const handleOpenInBrowser = useCallback(() => {
    if (!absolutePath || !environmentHttpBaseUrl) return;
    void (async () => {
      const result = await openFileInPreview({
        threadRef,
        filePath: absolutePath,
        httpBaseUrl: environmentHttpBaseUrl,
        createAssetUrl,
        openPreview,
      });
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file in browser",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    })();
  }, [absolutePath, createAssetUrl, environmentHttpBaseUrl, openPreview, threadRef]);

  return (
    <div
      ref={panelRef}
      data-file-preview-panel="true"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {relativePath ? (
        <div
          className="surface-subheader @container/file-toolbar gap-2 max-md:gap-3 pointer-coarse:gap-3 px-3"
          data-surface-subheader
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  className="shrink-0"
                  pressed={explorerOpen}
                  onPressedChange={toggleExplorer}
                  aria-label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
                  variant="ghost"
                  size="sm"
                >
                  <FolderTree className="size-3.5" />
                </Toggle>
              }
            />
            <TooltipPopup>
              {explorerOpen ? "Hide file explorer" : "Show file explorer"}
            </TooltipPopup>
          </Tooltip>
          <ScrollArea
            ref={breadcrumbRef}
            hideScrollbars
            scrollFade={breadcrumbs.length > 2}
            className="min-w-0 flex-1 rounded-none"
            data-file-breadcrumbs
          >
            <div
              className={cn(
                "flex h-full min-w-0 items-center text-xs",
                breadcrumbs.length > 2 ? "w-max min-w-full" : "w-full",
              )}
            >
              {breadcrumbs.length > 2 ? (
                <div
                  className="flex shrink-0 items-center text-muted-foreground @sm/file-toolbar:hidden"
                  title={breadcrumbs
                    .slice(0, -2)
                    .map((crumb) => crumb.label)
                    .join(" / ")}
                >
                  <span>…</span>
                  <ChevronRight className="mx-1 size-3.5 shrink-0 text-muted-foreground" />
                </div>
              ) : null}
              {breadcrumbs.map((crumb, index) => {
                const collapseOnNarrow = breadcrumbs.length > 2 && index < breadcrumbs.length - 2;
                const firstVisibleOnNarrow =
                  breadcrumbs.length > 2 && index === breadcrumbs.length - 2;
                const allowShrink = breadcrumbs.length <= 2 && crumb.kind !== "file";
                return (
                  <div
                    key={crumb.path || "project"}
                    className={cn(
                      "min-w-0 items-center",
                      allowShrink ? "shrink" : "shrink-0",
                      collapseOnNarrow ? "hidden @sm/file-toolbar:flex" : "flex",
                    )}
                    data-current-file-crumb={crumb.kind === "file"}
                  >
                    {index > 0 ? (
                      <ChevronRight
                        className={cn(
                          "mx-1 size-3.5 shrink-0 text-muted-foreground",
                          firstVisibleOnNarrow && "hidden @sm/file-toolbar:inline-block",
                        )}
                      />
                    ) : null}
                    <span
                      className={cn(
                        allowShrink ? "truncate" : "max-w-40 truncate",
                        crumb.kind === "file"
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                      title={crumb.path || projectName}
                    >
                      {crumb.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </ScrollArea>
          <SaveStatusPill
            status={activeSaveStatus}
            onSaveNow={() => void saveCoordinator?.flushNow()}
            onRetry={handleRetrySave}
          />
          {canSearchFile ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0"
                    pressed={findOpen}
                    onPressedChange={(pressed) => {
                      if (pressed) {
                        openFindBar(false);
                      } else {
                        closeFindBar();
                      }
                    }}
                    aria-label={findOpen ? "Close find in file" : "Find in file"}
                    variant="ghost"
                    size="sm"
                  >
                    <Search className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup>Find in file (⌘F)</TooltipPopup>
            </Tooltip>
          ) : null}
          {relativePath && onOpenInCode && !isMedia && file.failure !== "path_not_file" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Open file in Code IDE"
                    onClick={() => onOpenInCode(relativePath, revealLine ?? undefined)}
                  />
                }
              >
                <Code2 className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup>Open in Code IDE</TooltipPopup>
            </Tooltip>
          ) : null}
          {absolutePath && environmentId === primaryEnvironmentId ? (
            <OpenInPicker
              environmentId={environmentId}
              keybindings={keybindings}
              availableEditors={availableEditors}
              openInCwd={absolutePath}
              compact
              enableShortcut={false}
            />
          ) : null}
          {isMarkdown ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0"
                    pressed={renderMarkdown}
                    onPressedChange={(pressed) => {
                      setRenderMarkdownPreferred(pressed);
                      setHandledReveal(
                        pressed && relativePath !== null
                          ? { path: relativePath, requestId: revealRequestId }
                          : null,
                      );
                    }}
                    aria-label={renderMarkdown ? "Show markdown source" : "Show rendered markdown"}
                    variant="ghost"
                    size="sm"
                  >
                    {renderMarkdown ? (
                      <FileCode2 className="size-3.5" />
                    ) : (
                      <Eye className="size-3.5" />
                    )}
                  </Toggle>
                }
              />
              <TooltipPopup>
                {renderMarkdown ? "Show markdown source" : "Show rendered markdown"}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          {isMedia && absolutePath ? (
            <MediaLinkActions
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
            />
          ) : null}
          {canOpenInBrowser ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className="shrink-0"
                    pressed={false}
                    onPressedChange={handleOpenInBrowser}
                    aria-label="Open file in preview browser"
                    variant="ghost"
                    size="sm"
                  >
                    <Globe2 className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup>Open file in preview browser</TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
      {relativePath && activeSaveStatus.kind === "conflict" ? (
        <div
          data-file-conflict-banner
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          role="alert"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="truncate">{activeSaveStatus.message}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" onClick={handleReloadFromDisk}>
              Reload from disk
            </Button>
            <Button type="button" variant="destructive" size="xs" onClick={handleOverwriteDisk}>
              Overwrite disk
            </Button>
          </div>
        </div>
      ) : null}
      {relativePath && file.data?.truncated ? (
        <div className="shrink-0 border-b border-amber-500/20 bg-amber-500/8 px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          Preview limited to the first 1 MB of a {file.data.byteLength.toLocaleString()} byte file.
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {explorerOpen || relativePath === null ? (
          <aside
            data-file-explorer-aside
            className={cn(
              "flex min-h-0 shrink-0 bg-background",
              relativePath
                ? "w-[min(20rem,42%)] min-w-56 border-r border-border/60"
                : "min-w-0 flex-1",
            )}
          >
            <FileBrowserPanel
              key={`${environmentId}:${cwd}`}
              environmentId={environmentId}
              cwd={cwd}
              projectName={projectName}
              threadRef={threadRef}
              selectedPath={relativePath}
              selectedPathRevealId={revealRequestId}
              onOpenFile={onOpenFile}
              onBeforeRenamePath={handleBeforeRenamePath}
              onAfterCreatePath={handleAfterCreatePath}
              onAfterRenamePaths={handleAfterRenamePaths}
              onAfterDeletePath={handleAfterDeletePath}
            />
          </aside>
        ) : null}
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            relativePath ? "flex" : "hidden",
          )}
        >
          {findOpen && canSearchFile ? (
            <FileFindReplaceBar
              query={findQuery}
              replacement={findReplacement}
              caseSensitive={findCaseSensitive}
              replaceOpen={findReplaceOpen}
              canReplace={canReplaceFile}
              activeIndex={clampedFindActiveIndex}
              matchCount={findResult.matches.length}
              truncated={findResult.truncated}
              focusRequestId={findFocusRequestId}
              focusReplace={findFocusReplace}
              onQueryChange={handleFindQueryChange}
              onReplacementChange={setFindReplacement}
              onToggleCaseSensitive={handleToggleCaseSensitive}
              onToggleReplaceOpen={() => setFindReplaceOpen((current) => !current)}
              onNext={handleFindNext}
              onPrevious={handleFindPrevious}
              onReplaceOne={handleReplaceOne}
              onReplaceAll={handleReplaceAll}
              onClose={closeFindBar}
            />
          ) : null}
          {relativePath && missing && relocation._tag === "Several" ? (
            <RelocatedFileChoices
              relativePath={relativePath}
              paths={relocation.paths}
              onChoose={retargetFile}
            />
          ) : relativePath &&
            missing &&
            (relocation._tag === "Searching" || relocation._tag === "Unique") ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
              <LoaderCircle className="size-5 animate-spin" />
            </div>
          ) : relativePath && isImage && absolutePath ? (
            <WorkspaceImagePreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              alt={relativePath}
            />
          ) : relativePath && isVideo && absolutePath ? (
            <WorkspaceVideoPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isAudio && absolutePath ? (
            <WorkspaceAudioPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isPdf && absolutePath ? (
            <WorkspacePdfPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              onMissing={reportMediaMissing}
              relativePath={relativePath}
            />
          ) : relativePath && isModel && absolutePath ? (
            <WorkspaceGlbPreview
              key={absolutePath}
              environmentId={environmentId}
              threadRef={threadRef}
              absolutePath={absolutePath}
              relativePath={relativePath}
              canOpenInDefaultApp={
                environmentId === primaryEnvironmentId &&
                typeof window !== "undefined" &&
                Boolean(window.desktopBridge?.openPath)
              }
              onOpenInDefaultApp={() => {
                void openPathInDefaultApp(absolutePath);
              }}
              onMissing={reportMediaMissing}
            />
          ) : relativePath && file.failure === "path_not_file" && file.data === null ? (
            <WorkspaceFolderPreview
              key={relativePath}
              environmentId={environmentId}
              cwd={cwd}
              relativePath={relativePath}
              onOpenFile={onOpenFile}
            />
          ) : relativePath && file.error && file.data === null ? (
            // A file the text view cannot decode is not an error to report, it
            // is a file that belongs to another application. Offer that instead
            // of ending on a message the user can do nothing with.
            <UnsupportedFilePreview
              environmentId={environmentId}
              absolutePath={absolutePath}
              relativePath={relativePath}
              reason={file.error}
            />
          ) : relativePath && file.data === null ? (
            <div
              role="status"
              aria-label={`Loading ${relativePath}`}
              className="flex min-h-0 flex-1 flex-col gap-3 p-5"
            >
              <div className="h-3.5 w-2/5 rounded bg-muted" />
              <div className="h-3 w-4/5 rounded bg-muted/80" />
              <div className="h-3 w-3/4 rounded bg-muted/80" />
              <div className="h-3 w-5/6 rounded bg-muted/80" />
              <div className="h-3 w-1/2 rounded bg-muted/60" />
            </div>
          ) : relativePath && file.data ? (
            isMarkdown && renderMarkdown ? (
              // Markdown reconciles in place across text updates, so a file
              // switch needs a new key or the previous file's disclosure and
              // wrap state carries into the next document.
              <RenderedMarkdownSurface
                key={relativePath}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                threadRef={threadRef}
                contents={file.data.contents}
                onContentsChange={applyEditableContents}
              />
            ) : file.data.truncated ? (
              <Virtualizer
                key={`${relativePath}:${diffThemeName}:${file.data.byteLength}`}
                className="file-preview-virtualizer min-h-0 flex-1 overflow-auto"
                config={{
                  overscrollSize: 600,
                  intersectionObserverMargin: 1200,
                }}
              >
                <File
                  file={{
                    name: relativePath,
                    contents: file.data.contents,
                    cacheKey: projectFileCacheKey(
                      cwd,
                      relativePath,
                      file.data.contents,
                      diffThemeName,
                    ),
                  }}
                  options={{
                    disableFileHeader: true,
                    overflow: wordWrap ? "wrap" : "scroll",
                    theme: diffThemeName,
                    themeType: resolvedTheme,
                    unsafeCSS: FILE_LINK_REVEAL_UNSAFE_CSS,
                    onPostRender: onFilePostRender,
                  }}
                  className="min-h-full"
                />
              </Virtualizer>
            ) : (
              <EditableFileSurface
                key={`${relativePath}:${diffThemeName}:${editorReloadNonce}`}
                environmentId={environmentId}
                cwd={cwd}
                relativePath={relativePath}
                composerDraftTarget={composerDraftTarget}
                contents={file.data.contents}
                resolvedTheme={resolvedTheme}
                diffThemeName={diffThemeName}
                revealRequestId={effectiveRevealRequestId}
                wordWrap={wordWrap}
                editorRef={activeEditorRef}
                onPostRender={onFilePostRender}
                onContentsChange={applyEditableContents}
              />
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
