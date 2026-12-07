import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { workspaceAudioMimeType, workspaceVideoMimeType } from "@t3tools/shared/filePreview";
import { hasShellExecutableExtension } from "@t3tools/shared/fileView";
import { ExternalLink as ExternalLinkIcon, Link as LinkIcon, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

import { type AssetUrlState, useAssetUrlState } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { usePrimaryEnvironmentId } from "~/state/environments";

import { ZoomableImage } from "../../chat/ZoomableImage";
import { InlinePdfObject } from "../InlinePdfObject";

/** Tells the panel when the host has nothing at a media path, so it can look elsewhere. */
function useReportMissingAsset(assetUrl: AssetUrlState, onMissing: (() => void) | undefined) {
  const missing = assetUrl._tag === "Failure" && assetUrl.notFound === true;
  useEffect(() => {
    if (missing) onMissing?.();
  }, [missing, onMissing]);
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
export async function openPathInDefaultApp(absolutePath: string): Promise<void> {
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
export function UnsupportedFilePreview(props: {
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
  const absolutePath = props.absolutePath;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-xs leading-relaxed text-muted-foreground">{props.reason}</p>
      {canOpen && absolutePath ? (
        <Button
          size="sm"
          variant="outline"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => {
            void openPathInDefaultApp(absolutePath);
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
export function MediaLinkActions(props: {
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
              className="max-md:size-11 pointer-coarse:size-11"
              aria-label="Copy media link"
              onClick={() => {
                void writeTextToClipboard(url, "media link").then(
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
              className="max-md:size-11 pointer-coarse:size-11"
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

export function WorkspaceImagePreview(props: {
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

export function WorkspaceVideoPreview(props: {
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

export function WorkspaceAudioPreview(props: {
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

export function WorkspacePdfPreview(props: {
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
