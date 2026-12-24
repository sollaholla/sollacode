import { withLoadAttempt } from "@t3tools/client-runtime/state/assets";
import {
  isPendingThreadArtifact,
  isRevisingThreadArtifact,
} from "@t3tools/client-runtime/state/thread-artifacts";
import type { ThreadImage } from "@t3tools/client-runtime/state/thread-images";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatPreviewTitle } from "@t3tools/client-runtime/preview/title";
import type {
  AssetResource,
  DiscoveredLocalServer,
  EnvironmentId,
  PreviewSessionSnapshot,
  ScopedThreadRef,
  ThreadArtifactSummary,
  VcsStatusResult,
} from "@t3tools/contracts";
import { useAtomRefresh } from "@effect/atom-react";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import { formatPreviousThreadTitlesTooltip } from "@t3tools/shared/threadTitleAliases";
import * as Option from "effect/Option";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  ClipboardListIcon,
  CloudIcon,
  FileDiffIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  Globe2Icon,
  ImageIcon,
  ImageOffIcon,
  MessagesSquareIcon,
  PackagePlusIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  PinIcon,
  PlusIcon,
  RadioIcon,
  TerminalSquareIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  displayAssetThumbnailUrl,
  markDisplayedImage,
  useAssetUrlState,
  withAssetRevision,
} from "~/assets/assetUrls";
import { resolvePreviewTabAgentIndicator } from "~/components/preview/previewTabAgentIndicator";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import { useReleaseImageOnUnmount } from "~/lib/useReleaseImageOnUnmount";
import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { useThreadDiscoveredPorts } from "~/portDiscoveryState";
import type { DesktopPreviewOverlay } from "~/previewStateStore";
import type { ProviderTask } from "~/providerTasks";
import { sideChatDisplayTitle, sideChatParentActivityKey } from "~/sideChat";
import { useStartupResumeStore } from "~/startupResumeStore";
import { assetEnvironment } from "~/state/assets";
import { useEnvironmentThread } from "~/state/threads";
import type { ThreadShell } from "~/types";
import { useUiStateStore } from "~/uiStateStore";
import { EnvironmentArtifactIcon, useArtifactList } from "../artifacts/ThreadArtifactShelf";
import { prStatusIndicator } from "../ThreadStatusIndicators";
import { changedFileName } from "./changedFilesPresentation";
import {
  computeDiffBarPercents,
  extractSideChatLastOutputPreview,
  formatCompactDiffCount,
  formatCompactOverviewRelativeTime,
  resolveSideChatOverviewStatus,
  selectOverviewTaskSteps,
  selectTopChangedFiles,
  sortSideChatsForOverview,
  type OverviewTaskStep,
  type SideChatOutputPreview,
  type SideChatOverviewStatus,
} from "./ChatOverviewPanel.logic";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { TerminalSessionIcon } from "./TerminalSessionIcon";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ImageThumbnailLoading } from "./ImageThumbnailLoading";
import { expandedImageItem } from "./timelineImageGallery";

const INITIAL_VISIBLE_SIDE_CHATS = 6;
const MAX_OVERVIEW_FILES = 4;
const MAX_OVERVIEW_ARTIFACTS = 4;
const MAX_OVERVIEW_TASKS = 3;
const OVERVIEW_IMAGE_RETRY_DELAYS_MS = [1_000, 4_000] as const;
const EMPTY_OVERVIEW_IMAGES: ReadonlyArray<ThreadImage> = [];

export interface ChatOverviewTerminalEntry {
  readonly terminalId: string;
  readonly label: string;
  readonly running: boolean;
}

export interface ChatOverviewPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly isServerThread: boolean;
  readonly resolvedTheme: "light" | "dark";
  readonly panelWidth: number;
  readonly offsetForTopBanner?: boolean;
  readonly reserveBottomForMiniPlayer?: boolean;
  readonly gitStatus: VcsStatusResult | null;
  readonly isGitRepo: boolean;
  readonly isWorktree: boolean;
  readonly sideChats: ReadonlyArray<ThreadShell>;
  readonly archivedSideChats?: ReadonlyArray<ThreadShell>;
  readonly sideChatAvailable: boolean;
  readonly taskList: { readonly steps: ReadonlyArray<OverviewTaskStep> } | null;
  readonly hasProposedPlan: boolean;
  readonly planSidebarLabel: string;
  readonly runningBackgroundTasks: ReadonlyArray<ProviderTask>;
  readonly images?: ReadonlyArray<ThreadImage>;
  readonly terminals: ReadonlyArray<ChatOverviewTerminalEntry>;
  readonly browserTabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly browserControllerByTabId?: Readonly<
    Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>
  >;
  readonly filesAvailable: boolean;
  readonly diffAvailable: boolean;
  readonly remoteEnvironmentLabel: string | null;
  readonly messageCount: number;
  readonly checkpointCount: number;
  readonly onCollapse: () => void;
  readonly onOpenDiff: () => void;
  readonly onOpenFile: (relativePath: string) => void;
  readonly onOpenFiles: () => void;
  readonly onOpenSideChat: (sideChat: ThreadShell) => void;
  readonly onOpenArchivedSideChat?: (sideChat: ThreadShell) => void;
  readonly onRestoreArchivedSideChat?: (sideChat: ThreadShell) => void;
  readonly onAddSideChat: () => void;
  /** Omitted where the plan can't be shown (a side chat's, in its parent's panel). */
  readonly onOpenPlan?: () => void;
  readonly onOpenArtifact: (target: { readonly summary: ThreadArtifactSummary }) => void;
  readonly onRequestArtifact?: () => void;
  readonly onOpenTerminal: (terminalId: string) => void;
  readonly onOpenNewTerminal?: () => void;
  readonly onOpenPort: (port: DiscoveredLocalServer) => void;
  readonly onOpenBrowserTab: (tabId: string) => void;
  readonly onOpenImage?: (imageId: string, fallback: ExpandedImagePreview) => void;
  readonly onImageUnavailable?: (imageId: string) => void;
  /** Optional overrides for deterministic rendering in tests without live subscriptions. */
  readonly sideChatPreviewOverrides?: Readonly<Record<string, SideChatOutputPreview>>;
  readonly artifactsOverride?: ReadonlyArray<ThreadArtifactSummary>;
  readonly discoveredPortsOverride?: ReadonlyArray<DiscoveredLocalServer>;
}

export interface ChatOverviewCollapsedToggleProps {
  readonly offsetForTopBanner?: boolean;
  readonly hasActiveIndicator?: boolean;
  readonly onExpand: () => void;
}

export const ChatOverviewCollapsedToggle = memo(function ChatOverviewCollapsedToggle(
  props: ChatOverviewCollapsedToggleProps,
) {
  return (
    <button
      type="button"
      data-chat-overview-restore="true"
      aria-label="Show chat overview"
      title="Show chat overview"
      onClick={props.onExpand}
      className={cn(
        "absolute right-4 z-20 inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-card/85 px-2 py-1 text-caption font-medium text-muted-foreground shadow-xs backdrop-blur-sm transition-colors hover:bg-accent/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        props.offsetForTopBanner ? "top-12" : "top-3",
      )}
    >
      <PanelRightOpenIcon className="size-3.5 shrink-0" aria-hidden />
      <span>Overview</span>
      {props.hasActiveIndicator ? (
        <span className="size-1.5 shrink-0 rounded-full bg-amber-400" aria-hidden />
      ) : null}
    </button>
  );
});

const SideChatOverviewItem = memo(function SideChatOverviewItem(props: {
  readonly sideChat: ThreadShell;
  readonly status: SideChatOverviewStatus;
  readonly previewOverride?: SideChatOutputPreview;
  readonly onOpen: (sideChat: ThreadShell) => void;
}) {
  const { sideChat, status, previewOverride, onOpen } = props;
  const threadState = useEnvironmentThread(
    previewOverride ? null : sideChat.environmentId,
    previewOverride ? null : sideChat.id,
  );
  const threadDetail = Option.getOrNull(threadState.data);
  const isThreadLoading =
    threadDetail === null &&
    (threadState.status === "empty" || threadState.status === "synchronizing");
  const preview = useMemo(
    () =>
      previewOverride ??
      extractSideChatLastOutputPreview(threadDetail, {
        isLoading: isThreadLoading,
      }),
    [isThreadLoading, previewOverride, threadDetail],
  );
  const displayTitle = sideChatDisplayTitle(sideChat.title);
  const aliasSummary = formatPreviousThreadTitlesTooltip(sideChat.previousTitles);
  const timeLabel = formatCompactOverviewRelativeTime(
    sideChat.latestTurn?.completedAt ??
      sideChat.latestTurn?.startedAt ??
      sideChat.latestUserMessageAt ??
      sideChat.updatedAt,
  );
  const trailingText = status.label || timeLabel;
  const statusAriaLabel = status.label || "Idle";

  return (
    <button
      type="button"
      data-chat-overview-side-chat={sideChat.id}
      title={aliasSummary ? `${displayTitle} — ${aliasSummary}` : displayTitle}
      onClick={() => onOpen(sideChat)}
      className="group flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          aria-label={statusAriaLabel}
          title={statusAriaLabel}
          data-side-chat-status-dot={status.kind}
          className={cn("size-2 shrink-0 rounded-full", status.dotClassName)}
        />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {displayTitle}
        </span>
        {sideChat.pinnedAt != null ? (
          <PinIcon
            className="size-3 shrink-0 text-amber-600 dark:text-amber-400"
            aria-label="Pinned"
          />
        ) : null}
        {trailingText ? (
          <span
            className={cn(
              "shrink-0 text-micro font-medium tabular-nums",
              status.label ? status.labelClassName : "text-muted-foreground/75",
            )}
          >
            {trailingText}
          </span>
        ) : null}
      </div>
      <p
        className={cn(
          "line-clamp-2 pl-3.5 text-caption leading-snug break-words",
          preview.kind === "empty" || preview.kind === "loading"
            ? "text-muted-foreground italic"
            : preview.kind === "user"
              ? "text-muted-foreground/80"
              : "text-muted-foreground",
        )}
      >
        {preview.kind === "user" ? `Prompt: ${preview.text}` : preview.text}
      </p>
    </button>
  );
});

const ChatOverviewSideChatsSection = memo(function ChatOverviewSideChatsSection(props: {
  readonly sideChats: ReadonlyArray<ThreadShell>;
  readonly archivedSideChats?: ReadonlyArray<ThreadShell>;
  readonly sideChatAvailable: boolean;
  readonly previewOverrides?: Readonly<Record<string, SideChatOutputPreview>>;
  readonly onOpenSideChat: (sideChat: ThreadShell) => void;
  readonly onOpenArchivedSideChat?: (sideChat: ThreadShell) => void;
  readonly onRestoreArchivedSideChat?: (sideChat: ThreadShell) => void;
  readonly onAddSideChat: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const lastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const archivedSideChats = props.archivedSideChats ?? [];

  const { sorted, statusById } = useMemo(() => {
    const nextStatusById = new Map<string, SideChatOverviewStatus>();
    for (const sideChat of props.sideChats) {
      const lastVisitedAt =
        lastVisitedAtById[scopedThreadKey(scopeThreadRef(sideChat.environmentId, sideChat.id))];
      const hasStartupResume =
        startupResumePendingByThreadKey[
          sideChatParentActivityKey(sideChat.environmentId, sideChat.id)
        ] !== undefined;
      nextStatusById.set(
        sideChat.id,
        resolveSideChatOverviewStatus({
          thread: sideChat,
          lastVisitedAt,
          hasStartupResume,
        }),
      );
    }
    return {
      sorted: sortSideChatsForOverview(props.sideChats, nextStatusById),
      statusById: nextStatusById,
    };
  }, [lastVisitedAtById, props.sideChats, startupResumePendingByThreadKey]);

  const visibleSideChats = showAll ? sorted : sorted.slice(0, INITIAL_VISIBLE_SIDE_CHATS);
  const hiddenCount = Math.max(0, sorted.length - visibleSideChats.length);

  return (
    <section aria-label="Side chats" className="px-2.5 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <MessagesSquareIcon className="size-3.5 shrink-0 text-muted-foreground/80" aria-hidden />
          <span className="text-caption font-medium text-muted-foreground">Side chats</span>
          <span className="rounded bg-muted/70 px-1 py-0.2 text-micro font-medium tabular-nums text-muted-foreground">
            {sorted.length}
          </span>
        </div>
        {props.sideChatAvailable ? (
          <button
            type="button"
            aria-label="New side chat"
            title="New side chat"
            onClick={props.onAddSideChat}
            className="relative inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlusIcon className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5">
        {visibleSideChats.map((sideChat) => {
          const status =
            statusById.get(sideChat.id) ?? resolveSideChatOverviewStatus({ thread: sideChat });
          return (
            <SideChatOverviewItem
              key={sideChat.id}
              sideChat={sideChat}
              status={status}
              {...(props.previewOverrides?.[sideChat.id]
                ? { previewOverride: props.previewOverrides[sideChat.id] }
                : {})}
              onOpen={props.onOpenSideChat}
            />
          );
        })}
      </div>
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="mt-1 w-full rounded-md px-2 py-1 text-left text-caption font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          Show {hiddenCount} more
        </button>
      ) : showAll && sorted.length > INITIAL_VISIBLE_SIDE_CHATS ? (
        <button
          type="button"
          onClick={() => setShowAll(false)}
          className="mt-1 w-full rounded-md px-2 py-1 text-left text-caption font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
        >
          Show fewer
        </button>
      ) : null}
      {archivedSideChats.length > 0 ? (
        <div
          className="mt-1.5 border-t border-border/40 pt-1.5"
          data-chat-overview-archived-side-chats="true"
        >
          <button
            type="button"
            aria-expanded={showArchived}
            onClick={() => setShowArchived((value) => !value)}
            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-caption font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {showArchived ? (
              <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
            ) : (
              <ChevronRightIcon className="size-3 shrink-0" aria-hidden />
            )}
            <ArchiveIcon className="size-3 shrink-0 opacity-75" aria-hidden />
            <span className="min-w-0 flex-1 truncate">Archived side chats</span>
            <span className="rounded bg-muted/70 px-1 py-0.2 text-micro font-medium tabular-nums text-muted-foreground">
              {archivedSideChats.length}
            </span>
          </button>
          {showArchived ? (
            <div className="mt-1 flex flex-col gap-0.5 pl-1">
              {archivedSideChats.map((archived) => {
                const title = sideChatDisplayTitle(archived.title);
                const archivedTime = formatCompactOverviewRelativeTime(
                  archived.archivedAt ?? archived.updatedAt,
                );
                return (
                  <div
                    key={archived.id}
                    data-chat-overview-archived-side-chat={archived.id}
                    className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-caption transition-colors hover:bg-accent/50"
                  >
                    <button
                      type="button"
                      title={`View archived history: ${title}`}
                      onClick={() => props.onOpenArchivedSideChat?.(archived)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="min-w-0 flex-1 truncate">{title}</span>
                      {archivedTime ? (
                        <span className="shrink-0 text-micro tabular-nums text-muted-foreground/70">
                          {archivedTime}
                        </span>
                      ) : null}
                    </button>
                    {props.onRestoreArchivedSideChat ? (
                      <button
                        type="button"
                        aria-label={`Restore ${title}`}
                        title={`Restore ${title}`}
                        onClick={() => props.onRestoreArchivedSideChat?.(archived)}
                        className="relative inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ArchiveRestoreIcon className="size-3" aria-hidden />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});

const ChatOverviewArtifactsLive = memo(function ChatOverviewArtifactsLive(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpenArtifact: (target: { readonly summary: ThreadArtifactSummary }) => void;
  readonly onRequestArtifact?: () => void;
}) {
  const { list } = useArtifactList(props.threadRef);
  return (
    <ChatOverviewArtifactsContent
      threadRef={props.threadRef}
      artifacts={list?.artifacts ?? []}
      onOpenArtifact={props.onOpenArtifact}
      {...(props.onRequestArtifact ? { onRequestArtifact: props.onRequestArtifact } : {})}
    />
  );
});

const ChatOverviewArtifactsContent = memo(function ChatOverviewArtifactsContent(props: {
  readonly threadRef: ScopedThreadRef;
  readonly artifacts: ReadonlyArray<ThreadArtifactSummary>;
  readonly onOpenArtifact: (target: { readonly summary: ThreadArtifactSummary }) => void;
  readonly onRequestArtifact?: () => void;
}) {
  const activeArtifacts = useMemo(
    () => props.artifacts.filter((entry) => entry.artifact.archivedAt === null),
    [props.artifacts],
  );
  if (activeArtifacts.length === 0) {
    return null;
  }
  const visible = activeArtifacts.slice(0, MAX_OVERVIEW_ARTIFACTS);

  return (
    <section aria-label="Artifacts" className="border-t border-border/50 px-2.5 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-1.5">
          <span className="text-caption font-medium text-muted-foreground">Artifacts</span>
          <span className="rounded bg-muted/70 px-1 py-0.2 text-micro font-medium tabular-nums text-muted-foreground">
            {activeArtifacts.length}
          </span>
        </div>
        {props.onRequestArtifact ? (
          <button
            type="button"
            onClick={props.onRequestArtifact}
            aria-label="Request new artifact"
            className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlusIcon className="size-3" aria-hidden />
            <span>New</span>
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5">
        {visible.map((summary) => {
          const pending = isPendingThreadArtifact(summary.artifact);
          const revising = isRevisingThreadArtifact(summary.artifact);
          return (
            <button
              key={summary.artifact.artifactId}
              type="button"
              onClick={() => props.onOpenArtifact({ summary })}
              className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <EnvironmentArtifactIcon threadRef={props.threadRef} summary={summary} />
              <span className="min-w-0 flex-1 truncate">{summary.artifact.title}</span>
              <span className="shrink-0 font-mono text-micro text-muted-foreground/75">
                {pending ? "WIP" : revising ? "Revising" : `r${summary.artifact.currentRevision}`}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
});

const OverviewSrcImageTile = memo(function OverviewSrcImageTile(props: {
  readonly image: ThreadImage & { readonly source: { readonly kind: "src"; readonly src: string } };
  readonly onOpenImage?: (imageId: string, fallback: ExpandedImagePreview) => void;
  readonly onImageUnavailable?: (imageId: string) => void;
}) {
  const { image, onOpenImage, onImageUnavailable } = props;
  const [attempt, setAttempt] = useState(0);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  const thumbnailUrl = withLoadAttempt(displayAssetThumbnailUrl(image.source.src, "tile"), attempt);
  const loaded = loadedSrc === thumbnailUrl;
  const failed = failedSrc === thumbnailUrl;
  const retriesExhausted = attempt >= OVERVIEW_IMAGE_RETRY_DELAYS_MS.length;
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, failed && retriesExhausted ? null : thumbnailUrl);

  useEffect(() => {
    if (!failed || retriesExhausted) return;
    const delay = OVERVIEW_IMAGE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = globalThis.setTimeout(() => {
      setAttempt((current) => current + 1);
    }, delay);
    return () => globalThis.clearTimeout(timer);
  }, [attempt, failed, retriesExhausted]);

  useEffect(() => {
    if (failed && retriesExhausted) {
      onImageUnavailable?.(image.id);
    }
  }, [failed, image.id, onImageUnavailable, retriesExhausted]);

  const handleOpen = useCallback(() => {
    onOpenImage?.(image.id, {
      images: [{ name: image.name, src: image.source.src }],
      index: 0,
    });
  }, [image.id, image.name, image.source.src, onOpenImage]);

  if (failed && retriesExhausted) {
    return null;
  }

  return (
    <button
      type="button"
      data-chat-overview-image={image.id}
      aria-label={`Open image ${image.name}`}
      title={image.name}
      onClick={handleOpen}
      className="group relative aspect-square w-full overflow-hidden rounded-md border border-border/50 bg-muted/40 transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {loaded ? null : <ImageThumbnailLoading />}
      <img
        ref={imgRef}
        src={thumbnailUrl}
        alt={image.name}
        loading="lazy"
        decoding="async"
        className={cn(
          "block size-full object-cover transition-transform duration-150 group-hover:scale-[1.03]",
          !loaded && "opacity-0",
        )}
        onLoad={(event) => {
          markDisplayedImage(event.currentTarget.currentSrc || thumbnailUrl);
          setLoadedSrc(thumbnailUrl);
        }}
        onError={() => setFailedSrc(thumbnailUrl)}
      />
    </button>
  );
});

const OverviewResolvedAssetTile = memo(function OverviewResolvedAssetTile(props: {
  readonly environmentId: EnvironmentId;
  readonly image: ThreadImage & {
    readonly source: Extract<ThreadImage["source"], { readonly kind: "asset" }>;
  };
  readonly resource: AssetResource;
  readonly onPrimaryFailed?: () => void;
  readonly onOpenImage?: (imageId: string, fallback: ExpandedImagePreview) => void;
  readonly onImageUnavailable?: (imageId: string) => void;
}) {
  const { environmentId, image, resource, onPrimaryFailed, onOpenImage, onImageUnavailable } =
    props;
  const asset = useAssetUrlState(environmentId, resource);
  const refreshAssetUrl = useAtomRefresh(
    assetEnvironment.createUrl({
      environmentId,
      input: { resource },
    }),
  );
  const [attempt, setAttempt] = useState(0);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [fallbackSrcFailed, setFallbackSrcFailed] = useState(false);

  const gone = asset._tag === "Failure" && asset.notFound === true;
  const assetTransientFailure = asset._tag === "Failure" && !gone;
  const originalUrl =
    asset._tag === "Success" ? withAssetRevision(asset.url, image.source.revision) : null;
  const thumbnailUrl =
    originalUrl === null
      ? null
      : withLoadAttempt(displayAssetThumbnailUrl(originalUrl, "tile"), attempt);
  const retriesExhausted = attempt >= OVERVIEW_IMAGE_RETRY_DELAYS_MS.length;
  const imageFailed = thumbnailUrl !== null && failedSrc === thumbnailUrl;
  const imageExhausted = imageFailed && retriesExhausted;
  const assetExhausted = assetTransientFailure && retriesExhausted;
  const primaryExhausted = gone || imageExhausted || assetExhausted;

  useEffect(() => {
    if (onPrimaryFailed && primaryExhausted) {
      onPrimaryFailed();
    }
  }, [onPrimaryFailed, primaryExhausted]);

  const shouldAutoRetry = !gone && (assetTransientFailure || imageFailed) && !retriesExhausted;
  useEffect(() => {
    if (!shouldAutoRetry) return;
    const delay = OVERVIEW_IMAGE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = globalThis.setTimeout(() => {
      refreshAssetUrl();
      setAttempt((current) => current + 1);
    }, delay);
    return () => globalThis.clearTimeout(timer);
  }, [attempt, refreshAssetUrl, shouldAutoRetry]);

  const fallbackInlineSrc =
    onPrimaryFailed === undefined && !fallbackSrcFailed ? (image.source.fallbackSrc ?? null) : null;
  const unavailable =
    onPrimaryFailed === undefined &&
    ((gone && fallbackInlineSrc === null) ||
      (primaryExhausted && image.source.fallbackSrc !== undefined && fallbackSrcFailed));

  useEffect(() => {
    if (unavailable) {
      onImageUnavailable?.(image.id);
    }
  }, [image.id, onImageUnavailable, unavailable]);

  const activeSrc =
    thumbnailUrl !== null && !imageExhausted
      ? thumbnailUrl
      : primaryExhausted && fallbackInlineSrc !== null
        ? fallbackInlineSrc
        : null;
  const loaded = activeSrc !== null && loadedSrc === activeSrc;
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, activeSrc);

  const retry = useCallback(() => {
    setFailedSrc(null);
    setAttempt(0);
    refreshAssetUrl();
  }, [refreshAssetUrl]);

  const handleOpen = useCallback(() => {
    const openUrl = originalUrl ?? (primaryExhausted ? fallbackInlineSrc : null);
    onOpenImage?.(image.id, {
      images: [
        openUrl ? { name: image.name, src: openUrl } : expandedImageItem(image, environmentId),
      ],
      index: 0,
    });
  }, [environmentId, fallbackInlineSrc, image, onOpenImage, originalUrl, primaryExhausted]);

  if (unavailable || (onPrimaryFailed && primaryExhausted)) {
    return null;
  }

  if (primaryExhausted && fallbackInlineSrc === null) {
    return (
      <button
        type="button"
        data-chat-overview-image={image.id}
        aria-label={`Retry loading image ${image.name}`}
        title={`Retry loading ${image.name}`}
        onClick={retry}
        className="flex aspect-square w-full items-center justify-center rounded-md border border-border/50 bg-muted/40 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ImageOffIcon className="size-3.5" aria-hidden />
      </button>
    );
  }

  return (
    <button
      type="button"
      data-chat-overview-image={image.id}
      aria-label={`Open image ${image.name}`}
      title={image.name}
      onClick={handleOpen}
      className="group relative aspect-square w-full overflow-hidden rounded-md border border-border/50 bg-muted/40 transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {loaded ? null : <ImageThumbnailLoading />}
      {activeSrc !== null ? (
        <img
          ref={imgRef}
          src={activeSrc}
          alt={image.name}
          loading="lazy"
          decoding="async"
          className={cn(
            "block size-full object-cover transition-transform duration-150 group-hover:scale-[1.03]",
            !loaded && "opacity-0",
          )}
          onLoad={(event) => {
            markDisplayedImage(event.currentTarget.currentSrc || activeSrc);
            setLoadedSrc(activeSrc);
          }}
          onError={() => {
            if (activeSrc === fallbackInlineSrc) {
              setFallbackSrcFailed(true);
            } else {
              setFailedSrc(activeSrc);
            }
          }}
        />
      ) : null}
    </button>
  );
});

const OverviewAssetImageTile = memo(function OverviewAssetImageTile(props: {
  readonly environmentId: EnvironmentId;
  readonly image: ThreadImage & {
    readonly source: Extract<ThreadImage["source"], { readonly kind: "asset" }>;
  };
  readonly onOpenImage?: (imageId: string, fallback: ExpandedImagePreview) => void;
  readonly onImageUnavailable?: (imageId: string) => void;
}) {
  const [primaryFailed, setPrimaryFailed] = useState(false);
  const { fallbackResource } = props.image.source;
  const activeResource =
    primaryFailed && fallbackResource ? fallbackResource : props.image.source.resource;
  const usingFallback = primaryFailed && fallbackResource !== undefined;
  return (
    <OverviewResolvedAssetTile
      key={usingFallback ? "fallback" : "primary"}
      environmentId={props.environmentId}
      image={props.image}
      resource={activeResource}
      {...(fallbackResource && !usingFallback
        ? { onPrimaryFailed: () => setPrimaryFailed(true) }
        : {})}
      {...(props.onOpenImage ? { onOpenImage: props.onOpenImage } : {})}
      {...(props.onImageUnavailable ? { onImageUnavailable: props.onImageUnavailable } : {})}
    />
  );
});

const ChatOverviewImagesSection = memo(function ChatOverviewImagesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly images: ReadonlyArray<ThreadImage>;
  readonly onOpenImage?: (imageId: string, fallback: ExpandedImagePreview) => void;
  readonly onImageUnavailable?: (imageId: string) => void;
}) {
  if (props.images.length === 0) {
    return null;
  }

  return (
    <section
      aria-label="Images"
      data-chat-overview-images="true"
      className="border-t border-border/50 px-2.5 py-2.5"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <ImageIcon className="size-3.5 shrink-0 text-muted-foreground/80" aria-hidden />
          <span className="text-caption font-medium text-muted-foreground">Images</span>
          <span className="rounded bg-muted/70 px-1 py-0.2 text-micro font-medium tabular-nums text-muted-foreground">
            {props.images.length}
          </span>
        </div>
      </div>
      <div
        className={cn(
          "grid grid-cols-3 gap-1.5",
          props.images.length > 9 && "max-h-56 overflow-y-auto overscroll-contain pr-0.5",
        )}
      >
        {props.images.map((image) =>
          image.source.kind === "src" ? (
            <OverviewSrcImageTile
              key={image.id}
              image={
                image as ThreadImage & {
                  readonly source: { readonly kind: "src"; readonly src: string };
                }
              }
              {...(props.onOpenImage ? { onOpenImage: props.onOpenImage } : {})}
              {...(props.onImageUnavailable
                ? { onImageUnavailable: props.onImageUnavailable }
                : {})}
            />
          ) : (
            <OverviewAssetImageTile
              key={image.id}
              environmentId={props.environmentId}
              image={
                image as ThreadImage & {
                  readonly source: Extract<ThreadImage["source"], { readonly kind: "asset" }>;
                }
              }
              {...(props.onOpenImage ? { onOpenImage: props.onOpenImage } : {})}
              {...(props.onImageUnavailable
                ? { onImageUnavailable: props.onImageUnavailable }
                : {})}
            />
          ),
        )}
      </div>
    </section>
  );
});

const ChatOverviewWorkspaceLive = memo(function ChatOverviewWorkspaceLive(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runningBackgroundTasks: ReadonlyArray<ProviderTask>;
  readonly images?: ReadonlyArray<ThreadImage>;
  readonly terminals: ReadonlyArray<ChatOverviewTerminalEntry>;
  readonly browserTabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly browserControllerByTabId?: Readonly<
    Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>
  >;
  readonly onOpenTerminal: (terminalId: string) => void;
  readonly onOpenPort: (port: DiscoveredLocalServer) => void;
  readonly onOpenBrowserTab: (tabId: string) => void;
}) {
  const discoveredPorts = useThreadDiscoveredPorts({
    environmentId: props.threadRef.environmentId,
    threadId: props.threadRef.threadId,
  });
  return (
    <ChatOverviewWorkspaceContent
      runningBackgroundTasks={props.runningBackgroundTasks}
      terminals={props.terminals}
      discoveredPorts={discoveredPorts}
      browserTabs={props.browserTabs}
      {...(props.browserControllerByTabId
        ? { browserControllerByTabId: props.browserControllerByTabId }
        : {})}
      onOpenTerminal={props.onOpenTerminal}
      onOpenPort={props.onOpenPort}
      onOpenBrowserTab={props.onOpenBrowserTab}
    />
  );
});

const ChatOverviewWorkspaceContent = memo(function ChatOverviewWorkspaceContent(props: {
  readonly runningBackgroundTasks: ReadonlyArray<ProviderTask>;
  readonly images?: ReadonlyArray<ThreadImage>;
  readonly terminals: ReadonlyArray<ChatOverviewTerminalEntry>;
  readonly discoveredPorts: ReadonlyArray<DiscoveredLocalServer>;
  readonly browserTabs: ReadonlyArray<PreviewSessionSnapshot>;
  readonly browserControllerByTabId?: Readonly<
    Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">>
  >;
  readonly onOpenTerminal: (terminalId: string) => void;
  readonly onOpenPort: (port: DiscoveredLocalServer) => void;
  readonly onOpenBrowserTab: (tabId: string) => void;
}) {
  const hasContent =
    props.runningBackgroundTasks.length > 0 ||
    props.terminals.length > 0 ||
    props.discoveredPorts.length > 0 ||
    props.browserTabs.length > 0;
  if (!hasContent) {
    return null;
  }

  return (
    <section aria-label="Workspace" className="border-t border-border/50 px-2.5 py-2.5">
      <div className="mb-1.5 px-0.5 text-caption font-medium text-muted-foreground">Workspace</div>
      <div className="flex flex-col gap-0.5">
        {props.runningBackgroundTasks.slice(0, 3).map((task) => (
          <div
            key={task.taskId}
            className="flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs text-foreground/90"
            title={task.title}
          >
            <span className="size-2 shrink-0 rounded-full bg-amber-400" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{task.title}</span>
            <span className="shrink-0 text-micro text-muted-foreground/75">
              {task.lastToolName ?? "Running"}
            </span>
          </div>
        ))}
        {props.terminals.slice(0, 4).map((terminal) => (
          <button
            key={terminal.terminalId}
            type="button"
            onClick={() => props.onOpenTerminal(terminal.terminalId)}
            className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <TerminalSessionIcon
              className={cn(
                "size-3.5 shrink-0",
                terminal.running ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground",
              )}
              working={terminal.running}
            />
            <span className="min-w-0 flex-1 truncate">
              {terminal.label || getTerminalLabel(terminal.terminalId)}
            </span>
            {terminal.running ? (
              <span className="shrink-0 text-micro font-medium text-amber-700 dark:text-amber-300">
                Active
              </span>
            ) : null}
          </button>
        ))}
        {props.discoveredPorts.slice(0, 4).map((port) => (
          <button
            key={`${port.port}:${port.url}`}
            type="button"
            onClick={() => props.onOpenPort(port)}
            title={port.url}
            className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RadioIcon
              className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
            <span className="min-w-0 flex-1 truncate">
              {port.label ?? port.command ?? "Local server"}
            </span>
            <span className="shrink-0 font-mono text-micro tabular-nums text-muted-foreground">
              :{port.port}
            </span>
          </button>
        ))}
        {props.browserTabs.slice(0, 4).map((session) => {
          const controller = props.browserControllerByTabId?.[session.tabId];
          const agentDriving =
            resolvePreviewTabAgentIndicator(controller, session.controller ?? "none") === "agent";
          const tabUrl = session.navStatus._tag === "Idle" ? undefined : session.navStatus.url;
          const tabTitle = (() => {
            if (session.navStatus._tag === "Idle") {
              return "Browser";
            }
            if (session.navStatus.title.trim().length > 0) {
              return formatPreviewTitle(session.navStatus.title);
            }
            try {
              return new URL(session.navStatus.url).host || "Browser";
            } catch {
              return "Browser";
            }
          })();
          return (
            <button
              key={session.tabId}
              type="button"
              onClick={() => props.onOpenBrowserTab(session.tabId)}
              title={tabUrl}
              className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-foreground/90 transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Globe2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{tabTitle}</span>
              {agentDriving ? (
                <span
                  className="size-1.5 shrink-0 rounded-full bg-amber-400"
                  title="Agent controlling tab"
                  aria-label="Agent controlling tab"
                />
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
});

export const ChatOverviewPanel = memo(function ChatOverviewPanel(props: ChatOverviewPanelProps) {
  const openPrLink = useOpenPrLink();
  const gitRepoActive = props.isGitRepo && props.gitStatus?.isRepo === true;
  const gitStatus = gitRepoActive ? props.gitStatus : null;
  const changedFiles = gitStatus?.workingTree.files ?? [];
  const topChangedFiles = useMemo(
    () => selectTopChangedFiles(changedFiles, MAX_OVERVIEW_FILES),
    [changedFiles],
  );
  const remainingChangedFiles = Math.max(0, changedFiles.length - topChangedFiles.length);
  const diffBar = useMemo(
    () =>
      gitStatus
        ? computeDiffBarPercents(gitStatus.workingTree.insertions, gitStatus.workingTree.deletions)
        : { insertionPercent: 0, deletionPercent: 0 },
    [gitStatus],
  );
  const prStatus = useMemo(
    () => (gitStatus?.pr ? prStatusIndicator(gitStatus.pr, gitStatus.sourceControlProvider) : null),
    [gitStatus?.pr, gitStatus?.sourceControlProvider],
  );

  const taskSteps = props.taskList?.steps ?? [];
  const completedTaskCount = useMemo(
    () => taskSteps.filter((step) => step.status === "completed").length,
    [taskSteps],
  );
  const visibleTaskSteps = useMemo(
    () => selectOverviewTaskSteps(taskSteps, MAX_OVERVIEW_TASKS),
    [taskSteps],
  );
  const showTasksSection = taskSteps.length > 0 || props.hasProposedPlan;
  const planSummary = (
    <>
      <span className="flex min-w-0 items-center gap-1.5 text-caption font-medium text-muted-foreground">
        <ClipboardListIcon className="size-3.5 shrink-0" aria-hidden />
        <span>{props.planSidebarLabel}</span>
      </span>
      {taskSteps.length > 0 ? (
        <span className="shrink-0 font-mono text-micro font-medium tabular-nums text-muted-foreground">
          {completedTaskCount}/{taskSteps.length}
        </span>
      ) : (
        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-micro font-medium text-emerald-600 dark:text-emerald-400">
          Ready
        </span>
      )}
    </>
  );
  const overviewImages = props.images ?? EMPTY_OVERVIEW_IMAGES;
  const showImagesSection = overviewImages.length > 0;
  const archivedSideChats = props.archivedSideChats ?? [];
  const showSideChatsSection = props.sideChats.length > 0 || archivedSideChats.length > 0;
  const showQuickSideChatAction = props.sideChatAvailable && !showSideChatsSection;
  const showQuickFilesAction = props.filesAvailable;
  const showQuickTerminalAction =
    props.onOpenNewTerminal !== undefined && props.terminals.length === 0;
  const showQuickArtifactAction = props.onRequestArtifact !== undefined;
  const hasFooterMeta =
    props.remoteEnvironmentLabel !== null || props.messageCount > 0 || props.checkpointCount > 0;
  const hasQuickActions =
    showQuickSideChatAction ||
    showQuickFilesAction ||
    showQuickTerminalAction ||
    showQuickArtifactAction;
  const hasWorkspaceItems =
    props.runningBackgroundTasks.length > 0 ||
    props.terminals.length > 0 ||
    (props.discoveredPortsOverride?.length ?? 0) > 0 ||
    props.browserTabs.length > 0;
  const hasStaticContent =
    gitStatus !== null ||
    showSideChatsSection ||
    showTasksSection ||
    showImagesSection ||
    hasWorkspaceItems ||
    (props.artifactsOverride?.some((entry) => entry.artifact.archivedAt === null) ?? false) ||
    hasFooterMeta ||
    hasQuickActions;

  if (!hasStaticContent && !props.isServerThread) {
    return null;
  }

  return (
    <aside
      role="complementary"
      aria-label="Chat overview"
      data-chat-overview-panel="true"
      style={{ width: props.panelWidth }}
      className={cn(
        "absolute right-4 z-20 flex flex-col overflow-hidden rounded-xl border border-border/60 bg-card/85 shadow-sm backdrop-blur-sm",
        props.offsetForTopBanner ? "top-12" : "top-3",
        props.reserveBottomForMiniPlayer
          ? "max-h-[calc(100%-14rem)]"
          : props.offsetForTopBanner
            ? "max-h-[calc(100%-4rem)]"
            : "max-h-[calc(100%-1.5rem)]",
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/50 px-3 py-2">
        <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground/80")}>Overview</span>
        <button
          type="button"
          aria-label="Hide chat overview"
          title="Hide chat overview"
          onClick={props.onCollapse}
          className="relative inline-flex size-6 items-center justify-center rounded-md text-muted-foreground/80 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PanelRightCloseIcon className="size-3.5" aria-hidden />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {gitStatus ? (
          <section aria-label="Git status" className="border-b border-border/50 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground/80" aria-hidden />
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground"
                title={gitStatus.refName ?? "Detached HEAD"}
              >
                {gitStatus.refName ?? "Detached HEAD"}
              </span>
              {props.isWorktree ? (
                <span className="shrink-0 rounded bg-muted/80 px-1 py-0.5 text-micro font-medium text-muted-foreground">
                  Worktree
                </span>
              ) : null}
              {gitStatus.aheadCount > 0 ? (
                <span
                  className="shrink-0 font-mono text-micro tabular-nums text-emerald-600 dark:text-emerald-400"
                  title={`${gitStatus.aheadCount} ahead`}
                >
                  ↑{gitStatus.aheadCount}
                </span>
              ) : null}
              {gitStatus.behindCount > 0 ? (
                <span
                  className="shrink-0 font-mono text-micro tabular-nums text-amber-700 dark:text-amber-400"
                  title={`${gitStatus.behindCount} behind`}
                >
                  ↓{gitStatus.behindCount}
                </span>
              ) : null}
            </div>

            {gitStatus.pr && prStatus ? (
              <button
                type="button"
                onClick={(event) => openPrLink(event, prStatus.url)}
                title={prStatus.tooltip}
                className="mt-1.5 flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-caption transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <GitPullRequestIcon
                  className={cn("size-3 shrink-0", prStatus.colorClass)}
                  aria-hidden
                />
                <span className={cn("shrink-0 font-mono font-medium", prStatus.colorClass)}>
                  #{gitStatus.pr.number}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {gitStatus.pr.title}
                </span>
              </button>
            ) : null}

            {gitStatus.hasWorkingTreeChanges ? (
              <div className="mt-2">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    disabled={!props.diffAvailable}
                    onClick={props.onOpenDiff}
                    className="inline-flex min-h-6 min-w-0 items-center gap-1.5 rounded text-left text-xs transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                  >
                    {changedFiles.length > 0 ? (
                      <>
                        <span className="font-medium tabular-nums text-foreground">
                          {changedFiles.length} {changedFiles.length === 1 ? "file" : "files"}
                        </span>
                        <span className="font-mono text-caption font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                          +{formatCompactDiffCount(gitStatus.workingTree.insertions)}
                        </span>
                        <span className="font-mono text-caption font-medium tabular-nums text-red-600 dark:text-red-400">
                          -{formatCompactDiffCount(gitStatus.workingTree.deletions)}
                        </span>
                      </>
                    ) : (
                      <span className="font-medium text-foreground">Uncommitted changes</span>
                    )}
                  </button>
                  {props.diffAvailable ? (
                    <button
                      type="button"
                      onClick={props.onOpenDiff}
                      className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md border border-border/60 bg-background/60 px-1.5 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <FileDiffIcon className="size-3" aria-hidden />
                      <span>Diff</span>
                    </button>
                  ) : null}
                </div>

                {diffBar.insertionPercent > 0 || diffBar.deletionPercent > 0 ? (
                  <div
                    aria-hidden
                    className="mt-1.5 flex h-1 w-full overflow-hidden rounded-full bg-muted/60"
                  >
                    {diffBar.insertionPercent > 0 ? (
                      <span
                        className="h-full bg-emerald-500/85"
                        style={{ width: `${diffBar.insertionPercent}%` }}
                      />
                    ) : null}
                    {diffBar.deletionPercent > 0 ? (
                      <span
                        className="h-full bg-red-500/85"
                        style={{ width: `${diffBar.deletionPercent}%` }}
                      />
                    ) : null}
                  </div>
                ) : null}

                {topChangedFiles.length > 0 ? (
                  <div className="mt-2 flex flex-col gap-0.5">
                    {topChangedFiles.map((file) => (
                      <button
                        key={file.path}
                        type="button"
                        title={file.path}
                        onClick={() => props.onOpenFile(file.path)}
                        className="flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-caption transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <PierreEntryIcon
                          pathValue={file.path}
                          kind="file"
                          theme={props.resolvedTheme}
                          className="size-3.5 shrink-0"
                        />
                        <span className="min-w-0 flex-1 truncate text-foreground/90">
                          {changedFileName(file.path)}
                        </span>
                        <span className="flex shrink-0 items-center gap-1 font-mono text-micro tabular-nums">
                          {file.insertions > 0 ? (
                            <span className="text-emerald-600 dark:text-emerald-400">
                              +{formatCompactDiffCount(file.insertions)}
                            </span>
                          ) : null}
                          {file.deletions > 0 ? (
                            <span className="text-red-600 dark:text-red-400">
                              -{formatCompactDiffCount(file.deletions)}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    ))}
                    {remainingChangedFiles > 0 && props.diffAvailable ? (
                      <button
                        type="button"
                        onClick={props.onOpenDiff}
                        className="mt-0.5 inline-flex min-h-6 items-center rounded-md px-1 py-0.5 text-left text-caption font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        +{remainingChangedFiles} more{" "}
                        {remainingChangedFiles === 1 ? "file" : "files"}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="mt-1.5 flex items-center justify-between gap-2 text-caption text-muted-foreground/75">
                <span>Working tree clean</span>
                {props.diffAvailable ? (
                  <button
                    type="button"
                    onClick={props.onOpenDiff}
                    className="inline-flex min-h-6 items-center rounded px-1.5 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Diff
                  </button>
                ) : null}
              </div>
            )}
          </section>
        ) : null}

        {showSideChatsSection ? (
          <ChatOverviewSideChatsSection
            sideChats={props.sideChats}
            archivedSideChats={archivedSideChats}
            sideChatAvailable={props.sideChatAvailable}
            {...(props.sideChatPreviewOverrides
              ? { previewOverrides: props.sideChatPreviewOverrides }
              : {})}
            onOpenSideChat={props.onOpenSideChat}
            {...(props.onOpenArchivedSideChat
              ? { onOpenArchivedSideChat: props.onOpenArchivedSideChat }
              : {})}
            {...(props.onRestoreArchivedSideChat
              ? { onRestoreArchivedSideChat: props.onRestoreArchivedSideChat }
              : {})}
            onAddSideChat={props.onAddSideChat}
          />
        ) : null}

        {showTasksSection ? (
          <section
            aria-label={props.planSidebarLabel}
            className="border-t border-border/50 px-3 py-2.5"
          >
            {props.onOpenPlan ? (
              <button
                type="button"
                onClick={props.onOpenPlan}
                className="flex min-h-6 w-full items-center justify-between gap-2 rounded-md text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {planSummary}
              </button>
            ) : (
              <div className="flex w-full items-center justify-between gap-2">{planSummary}</div>
            )}

            {taskSteps.length > 0 ? (
              <div
                aria-hidden
                className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted/60"
              >
                <div
                  className="h-full rounded-full bg-emerald-500/85"
                  style={{ width: `${Math.round((completedTaskCount / taskSteps.length) * 100)}%` }}
                />
              </div>
            ) : null}

            {visibleTaskSteps.length > 0 ? (
              <div className="mt-2 flex flex-col gap-1">
                {visibleTaskSteps.map((entry) => (
                  <div
                    key={`${entry.status}:${entry.step}`}
                    className="flex min-w-0 items-start gap-1.5 text-caption leading-snug text-muted-foreground"
                  >
                    {entry.status === "inProgress" ? (
                      <CircleDotIcon
                        className="mt-0.5 size-3 shrink-0 text-amber-700 dark:text-amber-400"
                        aria-hidden
                      />
                    ) : entry.status === "completed" ? (
                      <CheckCircle2Icon
                        className="mt-0.5 size-3 shrink-0 text-emerald-500"
                        aria-hidden
                      />
                    ) : (
                      <CircleIcon
                        className="mt-0.5 size-3 shrink-0 text-muted-foreground/50"
                        aria-hidden
                      />
                    )}
                    <span
                      className={cn(
                        "line-clamp-2 min-w-0 flex-1",
                        entry.status === "inProgress" && "text-foreground/90",
                      )}
                    >
                      {entry.step}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {props.artifactsOverride ? (
          <ChatOverviewArtifactsContent
            threadRef={props.threadRef}
            artifacts={props.artifactsOverride}
            onOpenArtifact={props.onOpenArtifact}
            {...(props.onRequestArtifact ? { onRequestArtifact: props.onRequestArtifact } : {})}
          />
        ) : props.isServerThread ? (
          <ChatOverviewArtifactsLive
            threadRef={props.threadRef}
            onOpenArtifact={props.onOpenArtifact}
            {...(props.onRequestArtifact ? { onRequestArtifact: props.onRequestArtifact } : {})}
          />
        ) : null}

        {showImagesSection ? (
          <ChatOverviewImagesSection
            environmentId={props.threadRef.environmentId}
            images={overviewImages}
            {...(props.onOpenImage ? { onOpenImage: props.onOpenImage } : {})}
            {...(props.onImageUnavailable ? { onImageUnavailable: props.onImageUnavailable } : {})}
          />
        ) : null}

        {props.discoveredPortsOverride ? (
          <ChatOverviewWorkspaceContent
            runningBackgroundTasks={props.runningBackgroundTasks}
            terminals={props.terminals}
            discoveredPorts={props.discoveredPortsOverride}
            browserTabs={props.browserTabs}
            {...(props.browserControllerByTabId
              ? { browserControllerByTabId: props.browserControllerByTabId }
              : {})}
            onOpenTerminal={props.onOpenTerminal}
            onOpenPort={props.onOpenPort}
            onOpenBrowserTab={props.onOpenBrowserTab}
          />
        ) : (
          <ChatOverviewWorkspaceLive
            threadRef={props.threadRef}
            runningBackgroundTasks={props.runningBackgroundTasks}
            terminals={props.terminals}
            browserTabs={props.browserTabs}
            {...(props.browserControllerByTabId
              ? { browserControllerByTabId: props.browserControllerByTabId }
              : {})}
            onOpenTerminal={props.onOpenTerminal}
            onOpenPort={props.onOpenPort}
            onOpenBrowserTab={props.onOpenBrowserTab}
          />
        )}

        {hasFooterMeta || hasQuickActions ? (
          <footer className="border-t border-border/50 px-3 py-2">
            {hasFooterMeta ? (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-micro text-muted-foreground/80">
                {props.remoteEnvironmentLabel ? (
                  <span className="inline-flex min-w-0 items-center gap-1 truncate">
                    <CloudIcon className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{props.remoteEnvironmentLabel}</span>
                  </span>
                ) : null}
                {props.messageCount > 0 ? (
                  <span className="tabular-nums">
                    {props.messageCount} {props.messageCount === 1 ? "message" : "messages"}
                  </span>
                ) : null}
                {props.checkpointCount > 0 ? (
                  <span className="tabular-nums">
                    {props.checkpointCount}{" "}
                    {props.checkpointCount === 1 ? "checkpoint" : "checkpoints"}
                  </span>
                ) : null}
              </div>
            ) : null}

            {hasQuickActions ? (
              <div className={cn("flex flex-wrap gap-1.5", hasFooterMeta && "mt-2")}>
                {showQuickSideChatAction ? (
                  <button
                    type="button"
                    onClick={props.onAddSideChat}
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <MessagesSquareIcon className="size-3" aria-hidden />
                    <span>Side chat</span>
                  </button>
                ) : null}
                {showQuickFilesAction ? (
                  <button
                    type="button"
                    onClick={props.onOpenFiles}
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <FolderOpenIcon className="size-3" aria-hidden />
                    <span>Files</span>
                  </button>
                ) : null}
                {showQuickTerminalAction && props.onOpenNewTerminal ? (
                  <button
                    type="button"
                    onClick={props.onOpenNewTerminal}
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <TerminalSquareIcon className="size-3" aria-hidden />
                    <span>Terminal</span>
                  </button>
                ) : null}
                {showQuickArtifactAction && props.onRequestArtifact ? (
                  <button
                    type="button"
                    onClick={props.onRequestArtifact}
                    className="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-caption font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <PackagePlusIcon className="size-3" aria-hidden />
                    <span>Artifact</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </footer>
        ) : null}
      </div>
    </aside>
  );
});
