import { useAtomValue } from "@effect/atom-react";
import { resolveReadImagePreview } from "@t3tools/client-runtime/state/read-image-preview";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { workLogImageId } from "@t3tools/client-runtime/state/work-log-images";
import { EventId, type ScopedThreadRef } from "@t3tools/contracts";
import { LoaderCircleIcon } from "lucide-react";
import { type MouseEvent, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  displayAssetThumbnailUrl,
  useAssetUrlState,
  withAssetRevision,
} from "../../../../assets/assetUrls";
import { useOpenInPreferredEditor } from "../../../../editorPreferences";
import { formatWorkspaceRelativePath } from "../../../../filePathDisplay";
import { writeTextToClipboard } from "../../../../hooks/useCopyToClipboard";
import { readLocalApi } from "../../../../localApi";
import { useRightPanelOwnerRef } from "../../../../rightPanelOwner";
import { useRightPanelStore } from "../../../../rightPanelStore";
import { useEnvironment } from "../../../../state/environments";
import { isIosWebKit } from "../../../../browser/isIosWebKit";
import { useReleaseImageOnUnmount } from "../../../../lib/useReleaseImageOnUnmount";
import { serverEnvironment } from "../../../../state/server";
import { revealInFileExplorerLabel } from "../../../preview/fileExplorerLabel";
import { stackedThreadToast, toastManager } from "../../../ui/toast";
import { resolveLinkedFileAbsolutePath, resolveLocalFileFallback } from "../../linkedFileBehavior";
import { rememberDrawnImage, TimelineRowCtx } from "../timelineContexts";
import { stopRowToggle } from "./workEntryHelpers";

export function TokenOptimizerPages(props: {
  readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly revision: string;
}) {
  return (
    <div className="mt-2 grid max-w-2xl grid-cols-1 gap-2 sm:grid-cols-2">
      {props.attachments.map((attachment) => (
        <TokenOptimizerPage key={attachment.id} attachment={attachment} revision={props.revision} />
      ))}
    </div>
  );
}

function TokenOptimizerPage(props: {
  readonly attachment: { readonly id: string; readonly name: string };
  readonly revision: string;
}) {
  const ctx = use(TimelineRowCtx);
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, {
    _tag: "attachment",
    attachmentId: props.attachment.id,
  });
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = asset._tag === "Failure" || (previewUrl !== null && failedUrl === previewUrl);
  const imgRef = useRef<HTMLImageElement>(null);
  const thumbSrc = previewUrl === null ? null : displayAssetThumbnailUrl(previewUrl, "bubble");
  useReleaseImageOnUnmount(imgRef, thumbSrc);

  useEffect(() => setFailedUrl(null), [previewUrl]);

  // A page whose picture is gone or undecodable leaves the grid.
  if (failed) return null;
  const canOpen = previewUrl !== null;
  return (
    <button
      type="button"
      className="overflow-hidden rounded-md border border-border bg-black/10 text-left disabled:cursor-default"
      aria-label={`Open optimized page: ${props.attachment.name}`}
      onClick={(event) => {
        event.stopPropagation();
        if (!canOpen || previewUrl === null) return;
        ctx.onOpenTimelineImage(workLogImageId.attachment(props.attachment.id), {
          images: [{ src: previewUrl, name: props.attachment.name }],
          index: 0,
        });
      }}
      onPointerDown={stopRowToggle}
      disabled={!canOpen}
    >
      <span className="flex h-32 w-full items-center justify-center text-muted-foreground">
        {canOpen && thumbSrc !== null ? (
          <img
            ref={imgRef}
            src={thumbSrc}
            onLoad={rememberDrawnImage}
            alt={props.attachment.name}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => setFailedUrl(previewUrl)}
          />
        ) : (
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading optimized page" />
        )}
      </span>
      <span className="block truncate border-t border-border px-2 py-1 text-[10px] text-muted-foreground">
        {props.attachment.name}
      </span>
    </button>
  );
}

/** A snapshot stored as an attachment: fetched only when its row is opened. */
export function ToolSnapshotAttachmentPreview(props: {
  readonly attachmentId: string;
  /** Read images: the file name and gallery id, and what to do once the copy has expired. */
  readonly readImage?: {
    readonly name: string;
    readonly imageId: string;
    readonly onFailed: () => void;
  };
}) {
  const ctx = use(TimelineRowCtx);
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: props.attachmentId }),
    [props.attachmentId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const imageId = props.readImage?.imageId ?? workLogImageId.attachment(props.attachmentId);
  const onFailed = props.readImage?.onFailed;
  const { onMarkImageUnavailable } = ctx;
  const assetFailed = asset._tag === "Failure";
  useEffect(() => {
    if (!assetFailed) return;
    if (onFailed) {
      onFailed();
    } else {
      onMarkImageUnavailable(imageId);
    }
  }, [assetFailed, imageId, onFailed, onMarkImageUnavailable]);
  if (asset._tag === "Success") {
    return (
      <ToolSnapshotImagePreview
        src={asset.url}
        imageId={imageId}
        {...(props.readImage
          ? { name: props.readImage.name, onFailed: props.readImage.onFailed }
          : {})}
      />
    );
  }
  // Its picture is no longer stored: nothing to show.
  if (asset._tag === "Failure" && !onFailed) return null;
  return (
    <div
      className="mt-1 ms-7 flex h-48 max-w-xl items-center justify-center rounded-lg border border-border bg-background/55 px-4 py-3 text-center text-[11px] text-muted-foreground sm:h-64"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading snapshot preview" />
    </div>
  );
}

/** The page a browser snapshot captured. */
export function ToolSnapshotImagePreview(props: {
  readonly src: string;
  readonly imageId: string;
  readonly name?: string;
  readonly onFailed?: () => void;
}) {
  const ctx = use(TimelineRowCtx);
  const [failed, setFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const name = props.name ?? "Browser snapshot";
  const thumbSrc = displayAssetThumbnailUrl(props.src, isIosWebKit() ? "bubble" : "wide");
  useReleaseImageOnUnmount(imgRef, failed ? null : thumbSrc);
  // A stored picture that can't be decoded shows nothing.
  if (failed) return null;
  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label="Browser snapshot preview"
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      <button
        type="button"
        className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
        aria-label="Open browser snapshot"
        onClick={(event) => {
          event.stopPropagation();
          ctx.onOpenTimelineImage(props.imageId, {
            images: [{ src: props.src, name }],
            index: 0,
          });
        }}
        onPointerDown={stopRowToggle}
      >
        <img
          ref={imgRef}
          src={thumbSrc}
          onLoad={rememberDrawnImage}
          alt={name}
          className="block size-full object-contain"
          loading="lazy"
          decoding="async"
          onError={() => {
            if (props.onFailed) {
              props.onFailed();
            } else {
              setFailed(true);
              ctx.onMarkImageUnavailable(props.imageId);
            }
          }}
        />
      </button>
    </div>
  );
}

export function ToolReadImagePreview(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly attachmentId: string | undefined;
  readonly workspaceRoot: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  // The stored copy is the picture the agent saw and needs no file lookup on
  // the host; the file is the fallback once the copy has expired.
  const [storedCopyFailed, setStoredCopyFailed] = useState(false);
  const onStoredCopyFailed = useCallback(() => setStoredCopyFailed(true), []);
  if (props.attachmentId && !storedCopyFailed) {
    return (
      <ToolSnapshotAttachmentPreview
        attachmentId={props.attachmentId}
        readImage={{
          name: props.path.replaceAll("\\", "/").split("/").at(-1) || "Image",
          imageId: workLogImageId.file(props.sourceActivityId, props.path),
          onFailed: onStoredCopyFailed,
        }}
      />
    );
  }
  const threadRef = ctx.threadRef;
  // Bailing out with null made the row silently drop its image: no preview, no
  // spinner, no error, indistinguishable from a tool that produced nothing.
  // Say it plainly instead so an unparseable route key is visible.
  if (!threadRef) {
    return (
      <div className="mt-1 ms-7 max-w-xl rounded-lg border border-border bg-background/55 px-4 py-3 text-[11px] text-muted-foreground">
        Image preview unavailable in this view.
      </div>
    );
  }
  return (
    <ToolReadImagePreviewWithThread
      path={props.path}
      revision={props.revision}
      sourceActivityId={props.sourceActivityId}
      inlineSrc={props.inlineSrc}
      workspaceRoot={props.workspaceRoot}
      threadRef={threadRef}
    />
  );
}

function ToolReadImagePreviewWithThread(props: {
  readonly path: string;
  readonly revision: string;
  readonly sourceActivityId: string;
  readonly inlineSrc: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  const ctx = use(TimelineRowCtx);
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(ctx.activeThreadEnvironmentId),
  );
  const openInPreferredEditor = useOpenInPreferredEditor(
    ctx.activeThreadEnvironmentId,
    serverConfig?.availableEditors ?? [],
  );
  const environment = useEnvironment(ctx.activeThreadEnvironmentId);
  const panelThreadRef = useRightPanelOwnerRef(props.threadRef);
  const resource = useMemo(
    () => ({
      _tag: "workspace-file" as const,
      threadId: props.threadRef.threadId,
      path: props.path,
      sourceActivityId: EventId.make(props.sourceActivityId),
    }),
    [props.path, props.sourceActivityId, props.threadRef.threadId],
  );
  const asset = useAssetUrlState(ctx.activeThreadEnvironmentId, resource);
  const previewUrl = asset._tag === "Success" ? withAssetRevision(asset.url, props.revision) : null;
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(() => new Set());
  const markSrcFailed = useCallback(
    (src: string) => setFailedSrcs((previous) => new Set(previous).add(src)),
    [],
  );
  const displayPath = formatWorkspaceRelativePath(props.path, props.workspaceRoot);
  const resolvedFilePath = useMemo(
    () => resolveLinkedFileAbsolutePath(props.path, props.workspaceRoot),
    [props.path, props.workspaceRoot],
  );
  const workspaceRelativePath = useMemo(() => {
    if (!props.workspaceRoot || !resolvedFilePath) return null;
    const normalizedPath = resolvedFilePath.replaceAll("\\", "/");
    const normalizedRoot = props.workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
    const pathForCompare = normalizedPath.toLowerCase();
    const rootForCompare = normalizedRoot.toLowerCase();
    return pathForCompare.startsWith(`${rootForCompare}/`)
      ? normalizedPath.slice(normalizedRoot.length + 1)
      : null;
  }, [props.workspaceRoot, resolvedFilePath]);
  const preview = resolveReadImagePreview({
    assetFailed: asset._tag === "Failure",
    assetUrl: previewUrl,
    storedSrc: props.inlineSrc ?? null,
    failedSrcs,
  });
  const previewSrc = preview._tag === "Image" ? preview.src : null;
  const showingStoredCopy = preview._tag === "Image" && preview.stored;
  const failed = preview._tag === "Unavailable";
  const readImageId = workLogImageId.file(props.sourceActivityId, props.path);
  const { onMarkImageUnavailable } = ctx;
  useEffect(() => {
    if (failed) onMarkImageUnavailable(readImageId);
  }, [failed, onMarkImageUnavailable, readImageId]);
  const canRevealOnThisDevice =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    environment?.entry.target._tag === "PrimaryConnectionTarget" &&
    resolvedFilePath !== null;

  useEffect(() => {
    setFailedSrcs(new Set());
  }, [previewUrl]);

  const handleOpenFile = useCallback(() => {
    if (workspaceRelativePath) {
      useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      return;
    }
    void openInPreferredEditor(resolvedFilePath ?? props.path).then((result) => {
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to open file",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    });
  }, [openInPreferredEditor, panelThreadRef, props.path, resolvedFilePath, workspaceRelativePath]);

  const handleRevealFile = useCallback(() => {
    if (!canRevealOnThisDevice || !window.desktopBridge || !resolvedFilePath) return;
    void window.desktopBridge.revealFile(resolvedFilePath).then(
      (revealed) => {
        if (revealed) return;
        // Reveal answers for THIS computer only. A workspace on a remote host,
        // in WSL, or in a worktree has the file even when this filesystem does
        // not, so the old wording was wrong and the click dead-ended. The panel
        // reads through the environment that owns the file, so try it first.
        if (
          resolveLocalFileFallback({
            hasThreadRef: props.threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          props.threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: "This computer has no file at that path.",
          }),
        );
      },
      (cause) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [
    canRevealOnThisDevice,
    panelThreadRef,
    props.threadRef,
    resolvedFilePath,
    workspaceRelativePath,
  ]);

  const handleCopyPath = useCallback((path: string, label: string) => {
    void writeTextToClipboard(path, label.toLowerCase()).then(
      () =>
        toastManager.add({
          type: "success",
          title: `${label} copied`,
          description: path,
        }),
      (cause) =>
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Unable to copy ${label.toLowerCase()}`,
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        ),
    );
  }, []);

  const handlePathContextMenu = useCallback(
    async (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          ...(workspaceRelativePath ? ([{ id: "preview", label: "Open preview" }] as const) : []),
          { id: "editor", label: "Open in editor" },
          ...(canRevealOnThisDevice
            ? ([
                {
                  id: "reveal",
                  label: revealInFileExplorerLabel(navigator.platform),
                },
              ] as const)
            : []),
          ...(workspaceRelativePath
            ? ([{ id: "copy-relative", label: "Copy relative path" }] as const)
            : []),
          { id: "copy-full", label: "Copy full path" },
        ],
        { x: event.clientX, y: event.clientY },
      );
      if (clicked === "preview" && workspaceRelativePath) {
        useRightPanelStore.getState().openFile(panelThreadRef, workspaceRelativePath, undefined);
      } else if (clicked === "editor") {
        void openInPreferredEditor(resolvedFilePath ?? props.path);
      } else if (clicked === "reveal") {
        handleRevealFile();
      } else if (clicked === "copy-relative" && workspaceRelativePath) {
        handleCopyPath(workspaceRelativePath, "Relative path");
      } else if (clicked === "copy-full") {
        handleCopyPath(props.path, "Full path");
      }
    },
    [
      canRevealOnThisDevice,
      handleCopyPath,
      handleRevealFile,
      openInPreferredEditor,
      props.path,
      panelThreadRef,
      resolvedFilePath,
      workspaceRelativePath,
    ],
  );

  // Nothing readable at the path and no copy kept: show nothing rather than
  // a frame announcing an image that isn't there.
  const imgRef = useRef<HTMLImageElement>(null);
  const thumbSrc =
    previewSrc === null
      ? null
      : displayAssetThumbnailUrl(previewSrc, isIosWebKit() ? "bubble" : "wide");
  useReleaseImageOnUnmount(imgRef, failed ? null : thumbSrc);
  if (failed) return null;

  return (
    <div
      className="mt-1 ms-7 max-w-xl cursor-default overflow-hidden rounded-lg border border-border bg-background/55"
      aria-label={`Image read preview: ${displayPath}`}
      onClick={stopRowToggle}
      onPointerDown={stopRowToggle}
    >
      {previewSrc !== null ? (
        <button
          type="button"
          className="block h-48 w-full cursor-zoom-in bg-black/10 sm:h-64"
          aria-label={`Open image preview: ${displayPath}`}
          onClick={(event) => {
            event.stopPropagation();
            ctx.onOpenTimelineImage(workLogImageId.file(props.sourceActivityId, props.path), {
              images: [{ src: previewSrc, name: displayPath }],
              index: 0,
            });
          }}
          onPointerDown={stopRowToggle}
        >
          <img
            ref={imgRef}
            src={thumbSrc!}
            onLoad={rememberDrawnImage}
            alt={displayPath}
            className="block size-full object-contain"
            loading="lazy"
            decoding="async"
            onError={() => markSrcFailed(previewSrc)}
          />
        </button>
      ) : (
        <div className="flex h-48 items-center justify-center text-muted-foreground sm:h-64">
          <LoaderCircleIcon className="size-4 animate-spin" aria-label="Loading image preview" />
        </div>
      )}
      {showingStoredCopy ? (
        <p className="border-t border-border px-2.5 py-1 text-[10px] text-muted-foreground">
          Stored copy — this path holds no readable image now.
        </p>
      ) : null}
      <a
        href={props.path}
        className="block truncate border-t border-border px-2.5 py-1.5 font-mono text-[10px] text-muted-foreground transition-colors hover:bg-accent/20 hover:text-foreground hover:underline"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          handleOpenFile();
        }}
        onContextMenu={handlePathContextMenu}
      >
        {displayPath}
      </a>
    </div>
  );
}
