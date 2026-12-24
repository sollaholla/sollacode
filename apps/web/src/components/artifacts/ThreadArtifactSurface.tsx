import {
  isPendingThreadArtifact,
  isRevisingThreadArtifact,
  threadArtifactIconResource,
} from "@t3tools/client-runtime/state/thread-artifacts";
import {
  ThreadArtifactId,
  type AssetResource,
  type ScopedThreadRef,
  type ThreadArtifactDetail,
  type ThreadArtifactKind,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  Clock3Icon,
  PackageIcon,
  PencilLineIcon,
  RefreshCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";

import { holdArtifactUrl, type HeldArtifactUrl } from "@t3tools/client-runtime/state/assets";
import { type AssetUrlState, useAssetUrl, useAssetUrlState } from "~/assets/assetUrls";
import type { RightPanelSurface } from "~/rightPanelStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { threadArtifactEnvironment } from "~/state/threadArtifacts";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQuery } from "~/state/query";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { ThreadArtifactRequestDialog } from "./ThreadArtifactRequestDialog";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";

type ArtifactSurface = Extract<RightPanelSurface, { kind: "artifact" }>;

export const ARTIFACT_FRAME_ALLOW = "autoplay; fullscreen; picture-in-picture";

export function artifactFrameSandbox(kind: ThreadArtifactKind): string {
  return kind === "web" ? "allow-scripts" : "";
}

export function resolveArtifactContentResource(input: {
  readonly threadId: ScopedThreadRef["threadId"];
  readonly artifactId: ThreadArtifactId;
  readonly displayedRevision: number;
  readonly summary:
    | (Pick<ThreadArtifactSummary, "entryResource" | "revision"> & {
        readonly artifact?: Pick<ThreadArtifactSummary["artifact"], "threadId"> | undefined;
      })
    | null;
  readonly detail:
    | (Pick<ThreadArtifactDetail, "entryResource" | "revisions"> & {
        readonly artifact?: Pick<ThreadArtifactDetail["artifact"], "threadId"> | undefined;
      })
    | null;
}): AssetResource | null {
  if (input.displayedRevision < 1) return null;
  if (input.summary?.entryResource?.revision === input.displayedRevision) {
    return input.summary.entryResource;
  }
  if (input.detail?.entryResource?.revision === input.displayedRevision) {
    return input.detail.entryResource;
  }
  const revision =
    input.detail?.revisions.find((entry) => entry.revision === input.displayedRevision) ??
    (input.summary?.revision?.revision === input.displayedRevision ? input.summary.revision : null);
  const ownerThreadId =
    input.detail?.artifact?.threadId ?? input.summary?.artifact?.threadId ?? input.threadId;
  return revision
    ? {
        _tag: "artifact-revision",
        threadId: ownerThreadId,
        artifactId: input.artifactId,
        revision: input.displayedRevision,
        path: revision.entryPath,
      }
    : null;
}

function errorMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
}

function ResolvedSurfaceIcon(props: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly resource: AssetResource;
}) {
  const iconUrl = useAssetUrl(props.environmentId, props.resource);
  return iconUrl ? (
    <img src={iconUrl} alt="" aria-hidden className="size-7 shrink-0 rounded-md" />
  ) : (
    <PackageIcon className="size-7 shrink-0 text-muted-foreground" aria-hidden />
  );
}

function ArtifactPreview(props: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly resource: AssetResource | null;
  readonly kind: ThreadArtifactKind;
  readonly title: string;
  readonly revisionKey: string;
}) {
  if (props.resource === null) {
    return (
      <div className="m-3 rounded-lg border p-3 text-sm text-muted-foreground">
        Loading artifact…
      </div>
    );
  }
  return <ResolvedArtifactPreview {...props} resource={props.resource} />;
}

/** The link an open page keeps; see `holdArtifactUrl`. */
function useHeldArtifactUrl(content: AssetUrlState, revisionKey: string): string | null {
  const [held, setHeld] = useState<(HeldArtifactUrl & { revisionKey: string }) | null>(null);
  const next = content._tag === "Success" ? content : null;
  const nextUrl = next?.url ?? null;
  const nextExpiresAt = next?.expiresAt ?? 0;
  const nextBaseUrl = next?.baseUrl ?? null;
  useEffect(() => {
    if (nextUrl === null) return;
    const candidate = {
      url: nextUrl,
      expiresAt: nextExpiresAt,
      scope: `${revisionKey}\u0000${nextBaseUrl}`,
      revisionKey,
    };
    setHeld((current) => {
      const kept = holdArtifactUrl(current, candidate, Date.now());
      return kept === current ? current : candidate;
    });
  }, [nextBaseUrl, nextExpiresAt, nextUrl, revisionKey]);
  if (held !== null && held.revisionKey === revisionKey) return held.url;
  return nextUrl;
}

function ResolvedArtifactPreview(props: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly resource: AssetResource;
  readonly kind: ThreadArtifactKind;
  readonly title: string;
  readonly revisionKey: string;
}) {
  const content = useAssetUrlState(props.environmentId, props.resource, "artifact");
  // Only the first look at a page waits on the link. Once open it keeps playing
  // through a re-signed link or a dropped socket: its files come over HTTP.
  const url = useHeldArtifactUrl(content, props.revisionKey);
  if (url === null) {
    return (
      <div className="m-3 rounded-lg border p-3 text-sm text-muted-foreground">
        {content._tag === "Failure"
          ? "The signed artifact URL could not be created. Refresh the connection and try again."
          : "Loading artifact…"}
      </div>
    );
  }
  if (props.kind === "image") {
    return (
      <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
        <img
          src={url}
          alt={props.title}
          className="mx-auto block h-auto max-w-full rounded-lg object-contain"
        />
      </div>
    );
  }
  if (props.kind === "markdown") {
    return <MarkdownArtifactPreview key={props.revisionKey} url={url} />;
  }
  return (
    <iframe
      key={props.revisionKey}
      src={url}
      title={props.title}
      sandbox={artifactFrameSandbox(props.kind)}
      // Lets a video in the page go full screen and start when it is tapped.
      allow={ARTIFACT_FRAME_ALLOW}
      allowFullScreen
      referrerPolicy="no-referrer"
      className="min-h-0 min-w-0 flex-1 border-0 bg-background"
    />
  );
}

type MarkdownArtifactState =
  | { readonly _tag: "loading" }
  | { readonly _tag: "ready"; readonly text: string }
  | { readonly _tag: "failed" };

/**
 * Markdown artifacts render as actual markdown — the same renderer chat
 * messages use — instead of an iframe showing the raw source. The bytes are
 * decoded as UTF-8 explicitly (artifact publishes are declared UTF-8), so a
 * stale response without a charset can't mojibake em dashes.
 */
function MarkdownArtifactPreview(props: { readonly url: string }) {
  const [state, setState] = useState<MarkdownArtifactState>({ _tag: "loading" });

  useEffect(() => {
    let disposed = false;
    const controller = new AbortController();
    setState({ _tag: "loading" });
    void fetch(props.url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Artifact fetch failed with HTTP ${response.status}.`);
        return new TextDecoder("utf-8").decode(await response.arrayBuffer());
      })
      .then((text) => {
        if (!disposed) setState({ _tag: "ready", text });
      })
      .catch(() => {
        if (!disposed) setState({ _tag: "failed" });
      });
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [props.url]);

  if (state._tag === "loading") {
    return (
      <div className="m-3 rounded-lg border p-3 text-sm text-muted-foreground">
        Loading artifact…
      </div>
    );
  }
  if (state._tag === "failed") {
    return (
      <div className="m-3 rounded-lg border p-3 text-sm text-muted-foreground">
        The artifact content could not be loaded. Refresh the connection and try again.
      </div>
    );
  }
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto w-full max-w-3xl px-4 py-4">
        <ChatMarkdown text={state.text} cwd={undefined} />
      </div>
    </div>
  );
}

export function ThreadArtifactSurface(props: {
  readonly threadRef: ScopedThreadRef;
  readonly surface: ArtifactSurface;
  readonly onCloseSurface?: () => void;
}) {
  const artifactId = ThreadArtifactId.make(props.surface.resourceId);
  const [busyAction, setBusyAction] = useState<"archive" | "delete" | "cancel" | null>(null);
  const busy = busyAction !== null;
  const [mutationError, setMutationError] = useState<string | null>(null);
  const listAtom = useMemo(
    () =>
      threadArtifactEnvironment.list({
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId, includeArchived: true },
      }),
    [props.threadRef.environmentId, props.threadRef.threadId],
  );
  const detailAtom = useMemo(
    () =>
      threadArtifactEnvironment.detail({
        environmentId: props.threadRef.environmentId,
        input: { threadId: props.threadRef.threadId, artifactId },
      }),
    [artifactId, props.threadRef.environmentId, props.threadRef.threadId],
  );
  const listQuery = useEnvironmentQuery(listAtom);
  const detailQuery = useEnvironmentQuery(detailAtom);
  const summary = listQuery.data?.artifacts.find(
    (entry) => entry.artifact.artifactId === artifactId,
  );
  // The subscription is authoritative for current metadata. Detail may be an
  // older cached revision while a publish snapshot is already on screen.
  const artifact = summary?.artifact ?? detailQuery.data?.artifact ?? null;
  const isPending = artifact ? isPendingThreadArtifact(artifact) : props.surface.revision === 0;
  const isRevising = artifact !== null && isRevisingThreadArtifact(artifact);
  const revision =
    props.surface.revision >= 1
      ? (detailQuery.data?.revisions.find((entry) => entry.revision === props.surface.revision) ??
        (summary?.revision?.revision === props.surface.revision ? summary.revision : null))
      : null;
  const contentResource = useMemo<AssetResource | null>(
    () =>
      resolveArtifactContentResource({
        threadId: props.threadRef.threadId,
        artifactId,
        displayedRevision: props.surface.revision,
        summary: summary ?? null,
        detail: detailQuery.data ?? null,
      }),
    [artifactId, detailQuery.data, props.surface.revision, props.threadRef.threadId, summary],
  );
  const iconResource = useMemo<AssetResource | null>(() => {
    if (isPending || props.surface.revision < 1) return null;
    const summaryIcon = summary ? threadArtifactIconResource(summary) : null;
    if (summaryIcon && summaryIcon.revision === props.surface.revision) {
      return summaryIcon;
    }
    const detailIcon = detailQuery.data?.iconResource ?? null;
    if (detailIcon && detailIcon.revision === props.surface.revision) {
      return detailIcon;
    }
    return {
      _tag: "artifact-icon",
      threadId: artifact?.threadId ?? props.threadRef.threadId,
      artifactId,
      revision: props.surface.revision,
    };
  }, [
    artifact?.threadId,
    artifactId,
    detailQuery.data?.iconResource,
    isPending,
    props.surface.revision,
    props.threadRef.threadId,
    summary,
  ]);
  const archive = useAtomCommand(threadArtifactEnvironment.archive, { reportFailure: false });
  const restore = useAtomCommand(threadArtifactEnvironment.restore, { reportFailure: false });
  const deleteArtifact = useAtomCommand(threadArtifactEnvironment.delete, {
    reportFailure: false,
  });
  const cancelRequest = useAtomCommand(threadArtifactEnvironment.cancelRequest, {
    reportFailure: false,
  });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [reviseDialogOpen, setReviseDialogOpen] = useState(false);
  const revisingBaseRevisionRef = useRef<number | null>(null);
  const latestRevision = artifact?.currentRevision ?? props.surface.revision;
  const updateAvailable =
    !isPending && props.surface.revision >= 1 && latestRevision > props.surface.revision;

  const closeCurrentSurface = () => {
    if (props.onCloseSurface) {
      props.onCloseSurface();
      return;
    }
    useRightPanelStore.getState().closeSurface(props.threadRef, props.surface.id);
  };

  useEffect(() => {
    revisingBaseRevisionRef.current = null;
  }, [artifactId]);

  useEffect(() => {
    if (!artifact) return;
    if (isRevisingThreadArtifact(artifact) && props.surface.revision === artifact.currentRevision) {
      revisingBaseRevisionRef.current = artifact.currentRevision;
    }
  }, [artifact, props.surface.revision]);

  useEffect(() => {
    if (!artifact) return;
    const store = useRightPanelStore.getState();
    // Pending placeholder -> Revision 1 renders automatically once published.
    if (props.surface.revision === 0 && artifact.currentRevision >= 1) {
      revisingBaseRevisionRef.current = null;
      store.updateArtifactRevision?.(
        props.threadRef,
        artifact.artifactId,
        artifact.currentRevision,
        artifact.title,
      );
      detailQuery.refresh();
      return;
    }
    // Requested revision -> latest renders automatically only once a strictly newer
    // revision than the one active at request time lands.
    const revisingBase = revisingBaseRevisionRef.current;
    if (
      revisingBase !== null &&
      props.surface.revision === revisingBase &&
      artifact.currentRevision > revisingBase &&
      !isRevisingThreadArtifact(artifact)
    ) {
      revisingBaseRevisionRef.current = null;
      store.updateArtifactRevision?.(
        props.threadRef,
        artifact.artifactId,
        artifact.currentRevision,
        artifact.title,
      );
      detailQuery.refresh();
      return;
    }
    // Keep the tab title in sync if the agent assigned or updated it on the displayed revision.
    if (
      props.surface.revision === artifact.currentRevision &&
      artifact.title !== props.surface.title
    ) {
      store.updateArtifactRevision?.(
        props.threadRef,
        artifact.artifactId,
        artifact.currentRevision,
        artifact.title,
      );
    }
  }, [artifact, detailQuery, props.surface.revision, props.surface.title, props.threadRef]);

  const mutateArchiveState = async () => {
    if (!artifact || busy) return;
    setBusyAction("archive");
    setMutationError(null);
    const command = artifact.archivedAt === null ? archive : restore;
    const result = await command({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, artifactId },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setMutationError(
        errorMessage(
          result.cause,
          artifact.archivedAt === null
            ? "The artifact could not be archived."
            : "The artifact could not be restored.",
        ),
      );
      return;
    }
    detailQuery.refresh();
  };

  const performDelete = async () => {
    if (busy) return;
    setBusyAction("delete");
    setMutationError(null);
    const result = await deleteArtifact({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, artifactId },
    });
    setBusyAction(null);
    setConfirmingDelete(false);
    if (result._tag === "Failure") {
      setMutationError(errorMessage(result.cause, "The artifact could not be deleted."));
      return;
    }
    // The artifact no longer exists, so the tab showing it goes with it.
    closeCurrentSurface();
  };

  const performCancelRequest = async () => {
    if (busy) return;
    setBusyAction("cancel");
    setMutationError(null);
    const wasPendingCreate = isPending;
    const result = await cancelRequest({
      environmentId: props.threadRef.environmentId,
      input: { threadId: props.threadRef.threadId, artifactId },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      setMutationError(
        errorMessage(
          result.cause,
          wasPendingCreate
            ? "The artifact request could not be cancelled."
            : "The revision request could not be dismissed.",
        ),
      );
      return;
    }
    revisingBaseRevisionRef.current = null;
    // Close only when the server actually removed an unpublished placeholder.
    // If revision 1 published concurrently, stay open and let the finished
    // artifact render instead of slamming the tab shut.
    if (result.value.removedArtifact) {
      closeCurrentSurface();
      return;
    }
    detailQuery.refresh();
  };

  const pendingRequestPrompt = artifact?.pendingRequest?.prompt ?? artifact?.description ?? null;
  const displayTitle = artifact?.title ?? props.surface.title;
  const agentWillAssignTitle =
    isPending && (artifact?.pendingRequest?.requestedTitle ?? null) === null;
  const unavailable = Boolean(detailQuery.error || listQuery.error);

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      {updateAvailable && artifact ? (
        <div
          role="status"
          className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/70 bg-muted/35 px-3 py-2 text-xs"
        >
          <span className="min-w-0 flex-1 break-words">
            Revision {artifact.currentRevision} is available. You are viewing revision{" "}
            {props.surface.revision}.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pointer-coarse:min-h-11"
            onClick={() =>
              useRightPanelStore
                .getState()
                .updateArtifactRevision(
                  props.threadRef,
                  artifact.artifactId,
                  artifact.currentRevision,
                  artifact.title,
                )
            }
          >
            <RefreshCwIcon /> Use latest
          </Button>
        </div>
      ) : null}

      <header className="@container/artifact-header flex min-w-0 flex-col gap-2 border-b border-border/70 px-3 py-2 @[34rem]/artifact-header:flex-row @[34rem]/artifact-header:items-center @[34rem]/artifact-header:justify-between @[34rem]/artifact-header:gap-3">
        <div className="flex min-w-0 items-center gap-2.5 @[34rem]/artifact-header:flex-1">
          {isPending ? (
            <Clock3Icon className="size-7 shrink-0 text-muted-foreground" aria-hidden />
          ) : iconResource ? (
            <ResolvedSurfaceIcon
              environmentId={props.threadRef.environmentId}
              resource={iconResource}
            />
          ) : (
            <PackageIcon className="size-7 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-medium">{displayTitle}</h2>
            <p className="truncate text-caption text-muted-foreground">
              {isPending ? (
                "Waiting for agent"
              ) : (
                <>
                  {artifact?.kind ?? "artifact"} · revision {props.surface.revision}
                  {revision
                    ? ` · ${revision.fileCount} ${revision.fileCount === 1 ? "file" : "files"}`
                    : ""}
                </>
              )}
            </p>
          </div>
        </div>
        {!unavailable ? (
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-1.5 @[34rem]/artifact-header:flex-nowrap @[34rem]/artifact-header:justify-end">
            {isPending ? (
              <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                Work in progress
              </Badge>
            ) : null}
            {!isPending && isRevising ? (
              <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                Revising
              </Badge>
            ) : null}
            {artifact?.archivedAt ? (
              <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                Archived
              </Badge>
            ) : null}
            {isPending ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="ms-auto shrink-0 whitespace-nowrap pointer-coarse:min-h-10 text-muted-foreground hover:bg-destructive/10 hover:text-destructive @[34rem]/artifact-header:ms-0"
                disabled={busy}
                onClick={() => void performCancelRequest()}
              >
                <XIcon />
                {busyAction === "cancel" ? "Cancelling…" : "Cancel request"}
              </Button>
            ) : null}
            {!isPending && artifact && artifact.archivedAt === null ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0 whitespace-nowrap pointer-coarse:min-h-10"
                disabled={busy}
                onClick={() => setReviseDialogOpen(true)}
              >
                <PencilLineIcon />
                Revise
              </Button>
            ) : null}
            {!isPending && artifact ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="shrink-0 whitespace-nowrap pointer-coarse:min-h-10"
                disabled={busy}
                onClick={() => void mutateArchiveState()}
              >
                {artifact.archivedAt === null ? <ArchiveIcon /> : <ArchiveRestoreIcon />}
                {busyAction === "archive"
                  ? "Saving…"
                  : artifact.archivedAt === null
                    ? "Archive"
                    : "Restore"}
              </Button>
            ) : null}
            {!isPending && artifact ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="shrink-0 whitespace-nowrap pointer-coarse:min-h-10 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                <Trash2Icon />
                Delete
              </Button>
            ) : null}
          </div>
        ) : artifact?.archivedAt ? (
          <Badge
            variant="secondary"
            className="shrink-0 self-start whitespace-nowrap @[34rem]/artifact-header:self-auto"
          >
            Archived
          </Badge>
        ) : null}
      </header>

      {isRevising && artifact?.pendingRequest && !unavailable ? (
        <div
          role="status"
          data-testid="artifact-revision-in-progress"
          className="flex min-w-0 flex-wrap items-center gap-2 border-b border-border/70 bg-muted/35 px-3 py-2 text-xs"
        >
          <Clock3Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="line-clamp-2 break-words" title={artifact.pendingRequest.prompt}>
              <span className="font-medium text-foreground">Revision in progress.</span>{" "}
              <span className="text-muted-foreground">
                Will update automatically when ready: “{artifact.pendingRequest.prompt}”
              </span>
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="pointer-coarse:min-h-11 shrink-0"
            disabled={busy}
            onClick={() => void performCancelRequest()}
          >
            {busyAction === "cancel" ? "Dismissing…" : "Dismiss"}
          </Button>
        </div>
      ) : null}

      {!isPending && artifact ? (
        <ThreadArtifactRequestDialog
          mode="revise"
          threadRef={props.threadRef}
          artifact={artifact}
          open={reviseDialogOpen}
          onOpenChange={setReviseDialogOpen}
          onRequested={(detail) => {
            revisingBaseRevisionRef.current = detail.artifact.currentRevision;
            detailQuery.refresh();
          }}
        />
      ) : null}

      <Dialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <DialogPopup className="w-full max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete artifact</DialogTitle>
            <DialogDescription>
              “{displayTitle}” and every revision of it will be removed from this computer. Unlike
              archiving, this cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => setConfirmingDelete(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy}
              onClick={() => void performDelete()}
            >
              {busyAction === "delete" ? "Deleting…" : "Delete artifact"}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {mutationError ? (
        <p
          role="alert"
          className="break-words border-b border-border/70 px-3 py-2 text-xs text-destructive"
        >
          {mutationError}
        </p>
      ) : null}
      {unavailable ? (
        <div className="m-3 rounded-lg border border-destructive/40 p-3 text-sm text-destructive">
          This artifact is unavailable from the connected host.
        </div>
      ) : isPending ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="artifact-work-in-progress"
          className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-auto p-6"
        >
          <div className="w-full max-w-md rounded-xl border border-border/80 bg-card/60 p-5 shadow-xs">
            <div className="flex items-center gap-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-muted-foreground">
                <Clock3Icon className="size-4" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">Building your artifact</p>
                <p className="text-xs text-muted-foreground">
                  {agentWillAssignTitle
                    ? "The agent will assign a title and render this artifact here as soon as it is ready."
                    : "This artifact will render here automatically as soon as the agent finishes it."}
                </p>
              </div>
            </div>
            {pendingRequestPrompt ? (
              <div className="mt-4 rounded-lg border border-border/60 bg-background/70 px-3 py-2.5">
                <p className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Request</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
                  {pendingRequestPrompt}
                </p>
              </div>
            ) : null}
            <p className="mt-3 text-xs text-muted-foreground">
              If any prerequisite work in this chat is still unfinished, the agent will complete it
              first before publishing. Cancelling removes this placeholder without stopping an
              already running turn.
            </p>
          </div>
        </div>
      ) : (
        <ArtifactPreview
          environmentId={props.threadRef.environmentId}
          resource={contentResource}
          kind={artifact?.kind ?? "structured"}
          title={displayTitle}
          revisionKey={`${artifactId}:${props.surface.revision}`}
        />
      )}
    </section>
  );
}
