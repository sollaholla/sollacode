import { userInputQuestionExcerpt } from "@t3tools/shared/userMessagePresentation";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import { ImageThumbnailLoading } from "../ImageThumbnailLoading";
import { findLeadingProviderSlashCommand } from "../../../providerSlashCommands";
import { type EnvironmentId, type ServerProviderSkill } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { SHARED_DIFF_CONTRAST_UNSAFE_CSS } from "../../diffPanel/styles";
import { getRenderablePatch, resolveFileDiffPath } from "../../../lib/diffRendering";
import { syncDiffTokenContrast } from "../../../lib/diffTokenContrast";
import ChatMarkdown from "../../ChatMarkdown";
import { ImageOffIcon, MousePointerClickIcon, PaintbrushIcon } from "lucide-react";
import { Button } from "../../ui/button";
import { buildExpandedImagePreview, ExpandedImagePreview } from "../ExpandedImagePreview";
import { TerminalContextInlineChip } from "../TerminalContextInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { type ParsedTerminalContextEntry } from "~/lib/terminalContext";
import { type ParsedElementContextEntry } from "~/lib/elementContext";
import { type ParsedPreviewAnnotation } from "~/lib/previewAnnotation";
import { cn } from "~/lib/utils";
import { useReleaseImageOnUnmount } from "~/lib/useReleaseImageOnUnmount";
import { withLoadAttempt } from "@t3tools/client-runtime/state/assets";
import { displayAssetThumbnailUrl } from "../../../assets/assetUrls";
import { assetEnvironment } from "../../../state/assets";
import { useRightPanelStore } from "../../../rightPanelStore";
import { useRightPanelOwnerRef } from "../../../rightPanelOwner";

import {
  buildInlineTerminalContextText,
  formatInlineTerminalContextLabel,
  textContainsInlineTerminalContextLabels,
} from "../userMessageTerminalContexts";
import { SkillInlineText } from "../SkillInlineText";
import {
  formatWorkspaceRelativePath,
  resolveWorkspaceRelativeFilePath,
} from "../../../filePathDisplay";
import {
  buildReviewCommentRenderablePatch,
  formatReviewCommentFence,
  parseReviewCommentMessageSegments,
  type ReviewCommentContext,
} from "../../../reviewCommentContext";

import { rememberDrawnImage, TimelineRowCtx, type TimelineMessage } from "./timelineContexts";

export const UserMessageTerminalContextInlineLabel = memo(
  function UserMessageTerminalContextInlineLabel(props: { context: ParsedTerminalContextEntry }) {
    const tooltipText =
      props.context.body.length > 0
        ? `${props.context.header}\n${props.context.body}`
        : props.context.header;

    return <TerminalContextInlineChip label={props.context.header} tooltipText={tooltipText} />;
  },
);

export const UserMessageElementContextChip = memo(function UserMessageElementContextChip(props: {
  context: ParsedElementContextEntry;
}) {
  const ctx = use(TimelineRowCtx);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const resolvedSource =
    props.context.source && panelThreadRef && ctx.markdownCwd
      ? resolveWorkspaceRelativeFilePath(props.context.source.filePath, ctx.markdownCwd)
      : null;
  const openLine = props.context.source?.lineNumber ?? resolvedSource?.line ?? undefined;
  const tooltipText = props.context.body
    ? `${props.context.header}\n${props.context.body}`
    : props.context.header;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          resolvedSource && panelThreadRef ? (
            <button
              type="button"
              data-open-element-source={resolvedSource.relativePath}
              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border bg-background/70 px-1.5 py-0.5 text-xs text-foreground/85 transition-colors hover:border-foreground/30 hover:bg-background hover:text-foreground"
              onClick={() => {
                useRightPanelStore
                  .getState()
                  .openFile(panelThreadRef, resolvedSource.relativePath, openLine);
              }}
            >
              <MousePointerClickIcon className="size-3 shrink-0" />
              <span className="truncate underline-offset-2 hover:underline">
                {props.context.header}
              </span>
            </button>
          ) : (
            <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background/70 px-1.5 py-0.5 text-xs text-foreground/85">
              <MousePointerClickIcon className="size-3 shrink-0" />
              <span className="truncate">{props.context.header}</span>
            </span>
          )
        }
      />
      <TooltipPopup side="top" className="max-w-96 whitespace-pre-wrap leading-tight">
        {tooltipText}
      </TooltipPopup>
    </Tooltip>
  );
});

/** Waits before each automatic reload of a message image that failed or stalled. */
export const USER_MESSAGE_IMAGE_RETRY_DELAYS_MS = [1_000, 4_000] as const;
/**
 * How long a tile waits before treating a load as stalled. A remote image can
 * stay open without ever delivering `load` or `error`, so the tile cannot rely
 * on either event alone. The link wait outlasts `assets.createUrl`'s own 20 s
 * timeout, and the image waits outlast the desktop proxy's 30 s deadline, so a
 * host that answers slowly still gets to finish.
 */
export const USER_MESSAGE_IMAGE_STALL_MS = {
  link: 25_000,
  thumbnail: 35_000,
  full: 60_000,
} as const;

export function UserMessageImageGrid(props: {
  readonly images: ReadonlyArray<NonNullable<TimelineMessage["attachments"]>[number]>;
  /** The host that stores the attachments; lets a stalled tile ask it for a fresh link. */
  readonly environmentId?: EnvironmentId;
  readonly className?: string;
  readonly unavailableImageIds?: ReadonlySet<string>;
  readonly onOpenImage: (imageId: string, preview: ExpandedImagePreview) => void;
}) {
  const registry = use(RegistryContext);
  const { environmentId } = props;
  // Only an image the host no longer has (`previewUnavailable`) leaves the
  // message. A failed or stalled load is transient: the tile retries, then
  // offers a Retry button, rather than silently dropping the picture.
  const visibleImages = props.images.filter(
    (image) =>
      !(image.type === "image" && image.previewUnavailable) &&
      !props.unavailableImageIds?.has(messageImageId(image.id)),
  );
  if (visibleImages.length === 0) return null;
  return (
    <div className={cn("grid max-w-[420px] grid-cols-2 gap-2", props.className)}>
      {visibleImages.map((image) => {
        const galleryId = messageImageId(image.id);
        const refreshLink =
          environmentId === undefined
            ? undefined
            : () =>
                registry.refresh(
                  assetEnvironment.createUrl({
                    environmentId,
                    input: { resource: { _tag: "attachment", attachmentId: image.id } },
                  }),
                );
        return (
          <div
            key={image.id}
            className="relative aspect-video overflow-hidden rounded-lg border border-border bg-background/70"
          >
            <UserMessageImage
              name={image.name}
              previewUrl={image.previewUrl}
              onClick={() => {
                const preview = buildExpandedImagePreview(visibleImages, image.id);
                if (preview) props.onOpenImage(galleryId, preview);
              }}
              onRefreshLink={refreshLink}
            />
          </div>
        );
      })}
    </div>
  );
}

function UserMessageImage(props: {
  readonly name: string;
  /** Undefined until the host has issued a link. */
  readonly previewUrl: string | undefined;
  readonly onClick: () => void;
  readonly onRefreshLink: (() => void) | undefined;
}) {
  const { previewUrl } = props;
  // The grid hands over a new closure every render, and a streaming turn
  // re-renders it often. Read it through a ref so the retry timers below are
  // not restarted (and starved) by every unrelated update.
  const onRefreshLinkRef = useRef(props.onRefreshLink);
  useLayoutEffect(() => {
    onRefreshLinkRef.current = props.onRefreshLink;
  }, [props.onRefreshLink]);
  const [attempt, setAttempt] = useState(0);
  const [showFullImage, setShowFullImage] = useState(false);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  const thumbnail = previewUrl ? displayAssetThumbnailUrl(previewUrl, "bubble") : undefined;
  const loadingThumbnail = thumbnail !== undefined && thumbnail !== previewUrl && !showFullImage;
  const baseSrc = loadingThumbnail ? thumbnail : previewUrl;
  const src = baseSrc === undefined ? null : withLoadAttempt(baseSrc, attempt);
  // Names this load, including the wait for a link, so a failure belongs to
  // exactly one attempt and a new link or attempt starts clean.
  const loadKey = src ?? `awaiting-link:${attempt}`;
  const loaded = src !== null && loadedSrc === src;
  const failed = failedKey === loadKey;
  const retriesExhausted = attempt >= USER_MESSAGE_IMAGE_RETRY_DELAYS_MS.length;
  const imgRef = useRef<HTMLImageElement>(null);
  useReleaseImageOnUnmount(imgRef, failed && retriesExhausted ? null : src);

  const handleError = useCallback(() => {
    // A thumbnail the host could not make falls back to the whole image at once.
    if (loadingThumbnail) setShowFullImage(true);
    else setFailedKey(loadKey);
  }, [loadKey, loadingThumbnail]);

  useEffect(() => {
    if (loaded || failed) return;
    // A stall is a stuck request, not a bad thumbnail: try the same small copy
    // again with a fresh link rather than a larger download over a slow link.
    const timer = globalThis.setTimeout(
      () => setFailedKey(loadKey),
      src === null
        ? USER_MESSAGE_IMAGE_STALL_MS.link
        : loadingThumbnail
          ? USER_MESSAGE_IMAGE_STALL_MS.thumbnail
          : USER_MESSAGE_IMAGE_STALL_MS.full,
    );
    return () => globalThis.clearTimeout(timer);
  }, [failed, loadKey, loaded, loadingThumbnail, src]);

  const startNextAttempt = useCallback(() => {
    // A freshly signed link recovers an expired one; the attempt counter makes
    // the browser issue a new request instead of rejoining a stalled one.
    onRefreshLinkRef.current?.();
    setShowFullImage(false);
    setFailedKey(null);
    setAttempt((previous) => previous + 1);
  }, []);

  useEffect(() => {
    if (!failed || retriesExhausted) return;
    const delay = USER_MESSAGE_IMAGE_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return;
    const timer = globalThis.setTimeout(startNextAttempt, delay);
    return () => globalThis.clearTimeout(timer);
  }, [attempt, failed, retriesExhausted, startNextAttempt]);

  if (failed && retriesExhausted) {
    return (
      <button
        type="button"
        className="flex size-full items-center justify-center gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
        aria-label={`Retry loading ${props.name}`}
        onClick={startNextAttempt}
      >
        <ImageOffIcon className="size-4" aria-hidden />
        Retry image
      </button>
    );
  }

  return (
    <button
      type="button"
      className="block size-full cursor-zoom-in"
      aria-label={`Preview ${props.name}`}
      aria-busy={!loaded}
      disabled={!loaded}
      onClick={props.onClick}
    >
      {loaded ? null : <ImageThumbnailLoading />}
      {/* The timeline already mounts only nearby rows. Nested lazy loading can
          defer drawing the tile again when a virtualized row is moved. */}
      {src !== null ? (
        <img
          ref={imgRef}
          key={src}
          src={src}
          alt={props.name}
          draggable={loaded}
          decoding="async"
          data-composer-image-source={previewUrl}
          className={cn("relative block size-full object-contain", !loaded && "opacity-0")}
          onLoad={(event) => {
            rememberDrawnImage(event);
            setLoadedSrc(src);
          }}
          onError={handleError}
        />
      ) : (
        <span className="sr-only">Loading {props.name}</span>
      )}
    </button>
  );
}

export function UserMessagePreviewAnnotationCard(props: {
  annotation: ParsedPreviewAnnotation;
  image: NonNullable<TimelineMessage["attachments"]>[number] | null;
}) {
  const ctx = use(TimelineRowCtx);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const panelThreadRef = useRightPanelOwnerRef(ctx.threadRef);
  const clickableSources = (() => {
    if (panelThreadRef === null || !ctx.markdownCwd) return [];
    const seen = new Set<string>();
    const items: Array<{
      label: string;
      relativePath: string;
      line: number | undefined;
      key: string;
    }> = [];
    for (const source of props.annotation.sources) {
      const resolved = resolveWorkspaceRelativeFilePath(source.filePath, ctx.markdownCwd);
      if (!resolved) continue;
      const line = source.lineNumber ?? resolved.line ?? undefined;
      const key = `${resolved.relativePath}:${line ?? ""}:${source.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ label: source.label, relativePath: resolved.relativePath, line, key });
    }
    return items;
  })();
  const cropPreviewUrl = props.image?.previewUrl ?? null;
  const cropImageId = props.image ? messageImageId(props.image.id) : null;
  const showCropImage =
    cropPreviewUrl !== null &&
    props.image !== null &&
    !(props.image.type === "image" && props.image.previewUnavailable) &&
    (cropImageId === null || !ctx.unavailableImageIds.has(cropImageId)) &&
    failedSrc !== cropPreviewUrl;
  const cropImgRef = useRef<HTMLImageElement>(null);
  const cropThumbSrc =
    showCropImage && cropPreviewUrl !== null
      ? displayAssetThumbnailUrl(cropPreviewUrl, "bubble")
      : null;
  useReleaseImageOnUnmount(cropImgRef, cropThumbSrc);
  return (
    <div className="mb-2 flex max-w-full items-center overflow-hidden rounded-lg border border-border bg-background/70">
      {showCropImage && props.image ? (
        <button
          type="button"
          className="size-14 shrink-0 cursor-zoom-in overflow-hidden border-r border-border bg-muted"
          aria-label={`Preview ${props.image.name}`}
          onClick={() => {
            if (!props.image) return;
            const preview = buildExpandedImagePreview([props.image], props.image.id);
            if (preview) ctx.onOpenTimelineImage(messageImageId(props.image.id), preview);
          }}
        >
          <img
            ref={cropImgRef}
            src={cropThumbSrc!}
            onLoad={rememberDrawnImage}
            onError={() => {
              setFailedSrc(cropPreviewUrl);
              if (cropImageId) ctx.onMarkImageUnavailable(cropImageId);
            }}
            alt="Annotated preview crop"
            className="size-full object-cover"
            loading="lazy"
            decoding="async"
          />
        </button>
      ) : null}
      <div className="min-w-0 px-2.5 py-2">
        {props.annotation.comment ? (
          <div className="max-w-80 truncate text-xs font-medium text-foreground/90">
            {props.annotation.comment}
          </div>
        ) : null}
        <div
          className={cn(
            "flex items-center gap-2 text-[10px] text-muted-foreground",
            props.annotation.comment && "mt-1",
          )}
        >
          {props.annotation.targetSummary ? (
            <span className="truncate">{props.annotation.targetSummary}</span>
          ) : null}
          {props.annotation.styleChanges.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <PaintbrushIcon className="size-3" />
              {props.annotation.styleChanges.length}
            </span>
          ) : null}
        </div>
        {clickableSources.length > 0 && panelThreadRef ? (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {clickableSources.slice(0, 3).map((source) => (
              <button
                key={source.key}
                type="button"
                data-open-element-source={source.relativePath}
                title={`Open ${source.relativePath}${source.line ? `:${source.line}` : ""}`}
                className="max-w-52 cursor-pointer truncate rounded border border-border/80 bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-foreground/80 underline-offset-2 transition-colors hover:bg-muted hover:text-foreground hover:underline"
                onClick={() => {
                  useRightPanelStore
                    .getState()
                    .openFile(panelThreadRef, source.relativePath, source.line);
                }}
              >
                {source.label}
              </button>
            ))}
            {clickableSources.length > 3 ? (
              <span className="text-[10px] text-muted-foreground">
                +{clickableSources.length - 3}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const MAX_COLLAPSED_USER_MESSAGE_LINES = 8;
const MAX_COLLAPSED_USER_MESSAGE_LENGTH = 600;
const COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM = 1.75;
const COLLAPSED_USER_MESSAGE_FADE_MASK = `linear-gradient(to bottom, black calc(100% - ${COLLAPSED_USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;

function shouldCollapseUserMessage(text: string): boolean {
  if (text.trim().length === 0) {
    return false;
  }

  return (
    text.length > MAX_COLLAPSED_USER_MESSAGE_LENGTH ||
    text.split("\n").length > MAX_COLLAPSED_USER_MESSAGE_LINES
  );
}

export function AnsweredQuestionQuote({ question }: { readonly question: string }) {
  const [expanded, setExpanded] = useState(false);
  const excerpt = userInputQuestionExcerpt(question);
  return (
    <blockquote className="border-s-2 border-foreground/20 ps-2 text-xs leading-snug text-muted-foreground break-words">
      {excerpt !== null ? (
        <button
          type="button"
          className="block w-full whitespace-pre-wrap text-start hover:text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? question : excerpt}
        </button>
      ) : (
        <span className="whitespace-pre-wrap">{question}</span>
      )}
    </blockquote>
  );
}

export const CollapsibleUserMessageBody = memo(function CollapsibleUserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
  footer?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasVisibleBody = props.text.trim().length > 0 || props.terminalContexts.length > 0;
  const canCollapse = hasVisibleBody && shouldCollapseUserMessage(props.text);
  const isCollapsed = canCollapse && !expanded;

  return (
    <div>
      {hasVisibleBody ? (
        <div
          className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
          data-user-message-body="true"
          data-user-message-collapsed={isCollapsed ? "true" : "false"}
          data-user-message-collapsible={canCollapse ? "true" : "false"}
          data-user-message-fade={isCollapsed ? "true" : "false"}
          style={
            isCollapsed
              ? {
                  WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                  maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                }
              : undefined
          }
        >
          <UserMessageBody
            text={props.text}
            terminalContexts={props.terminalContexts}
            skills={props.skills}
            markdownCwd={props.markdownCwd}
          />
        </div>
      ) : null}
      {canCollapse || props.footer ? (
        <div
          className={cn(
            "mt-1.5 flex items-center gap-2",
            canCollapse && props.footer
              ? "justify-between"
              : canCollapse
                ? "justify-start"
                : "justify-end",
          )}
          data-user-message-footer="true"
        >
          {canCollapse ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              data-scroll-anchor-ignore
              onClick={() => setExpanded((value) => !value)}
              className="-ml-1 h-6 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-muted/55 hover:text-foreground"
            >
              {expanded ? "Show less" : "Show full message"}
            </Button>
          ) : null}
          {props.footer ? (
            <div className="ml-auto flex items-center gap-2">{props.footer}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

export const UserMessageBody = memo(function UserMessageBody(props: {
  text: string;
  terminalContexts: ParsedTerminalContextEntry[];
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  markdownCwd: string | undefined;
}) {
  const ctx = use(TimelineRowCtx);
  const renderInlineMarkdownSegment = (text: string, key: string) => {
    const leadingWhitespace = /^\s+/.exec(text)?.[0] ?? "";
    const textWithoutLeadingWhitespace = text.slice(leadingWhitespace.length);
    const trailingWhitespace = /\s+$/.exec(textWithoutLeadingWhitespace)?.[0] ?? "";
    const content = textWithoutLeadingWhitespace.slice(
      0,
      textWithoutLeadingWhitespace.length - trailingWhitespace.length,
    );

    return (
      <Fragment key={key}>
        {leadingWhitespace ? <span aria-hidden="true">{leadingWhitespace}</span> : null}
        {content ? (
          <ChatMarkdown
            text={content}
            cwd={props.markdownCwd}
            threadRef={ctx.threadRef ?? undefined}
            skills={props.skills}
            className="text-foreground"
            lineBreaks
          />
        ) : null}
        {trailingWhitespace ? <span aria-hidden="true">{trailingWhitespace}</span> : null}
      </Fragment>
    );
  };

  const reviewCommentSegments = parseReviewCommentMessageSegments(props.text);
  if (reviewCommentSegments.some((segment) => segment.kind === "review-comment")) {
    return (
      <div className="space-y-3 text-sm leading-relaxed text-foreground">
        {reviewCommentSegments.map((segment) =>
          segment.kind === "text" ? (
            segment.text.trim().length > 0 ? (
              <div key={segment.id} className="wrap-break-word">
                <ChatMarkdown
                  text={segment.text.trim()}
                  cwd={props.markdownCwd}
                  threadRef={ctx.threadRef ?? undefined}
                  skills={props.skills}
                  className="text-foreground"
                  lineBreaks
                />
              </div>
            ) : null
          ) : (
            <UserMessageReviewCommentCard key={segment.comment.id} comment={segment.comment} />
          ),
        )}
      </div>
    );
  }

  if (props.terminalContexts.length > 0) {
    const hasEmbeddedInlineLabels = textContainsInlineTerminalContextLabels(
      props.text,
      props.terminalContexts,
    );
    const inlinePrefix = buildInlineTerminalContextText(props.terminalContexts);
    const inlineNodes: ReactNode[] = [];

    if (hasEmbeddedInlineLabels) {
      let cursor = 0;

      for (const context of props.terminalContexts) {
        const label = formatInlineTerminalContextLabel(context.header);
        const matchIndex = props.text.indexOf(label, cursor);
        if (matchIndex === -1) {
          inlineNodes.length = 0;
          break;
        }
        if (matchIndex > cursor) {
          inlineNodes.push(
            renderInlineMarkdownSegment(
              props.text.slice(cursor, matchIndex),
              `user-terminal-context-inline-before:${context.header}:${cursor}`,
            ),
          );
        }
        inlineNodes.push(
          <UserMessageTerminalContextInlineLabel
            key={`user-terminal-context-inline:${context.header}`}
            context={context}
          />,
        );
        cursor = matchIndex + label.length;
      }

      if (inlineNodes.length > 0) {
        if (cursor < props.text.length) {
          inlineNodes.push(
            renderInlineMarkdownSegment(
              props.text.slice(cursor),
              `user-message-terminal-context-inline-rest:${cursor}`,
            ),
          );
        }

        return (
          <div className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
            {inlineNodes}
          </div>
        );
      }
    }

    for (const context of props.terminalContexts) {
      inlineNodes.push(
        <UserMessageTerminalContextInlineLabel
          key={`user-terminal-context-inline:${context.header}`}
          context={context}
        />,
      );
      inlineNodes.push(
        <span key={`user-terminal-context-inline-space:${context.header}`} aria-hidden="true">
          {" "}
        </span>,
      );
    }

    if (props.text.length > 0) {
      inlineNodes.push(
        <ChatMarkdown
          key="user-message-terminal-context-inline-text"
          text={props.text}
          cwd={props.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={props.skills}
          className="text-foreground"
          lineBreaks
        />,
      );
    } else if (inlinePrefix.length === 0) {
      return null;
    }

    return (
      <div className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
        {inlineNodes}
      </div>
    );
  }

  if (props.text.length === 0) {
    return null;
  }

  return (
    <ChatMarkdown
      text={props.text}
      cwd={props.markdownCwd}
      threadRef={ctx.threadRef ?? undefined}
      skills={props.skills}
      leadingSlashCommand={findLeadingProviderSlashCommand(props.text, ctx.slashCommands)}
      className="text-foreground"
      lineBreaks
    />
  );
});

/**
 * The diff renderer is about 130 KB of script that only review-comment cards
 * use, so it loads with the first such card instead of with every chat.
 */
const FileDiff = lazy(() =>
  import("@pierre/diffs/react").then((module) => ({ default: module.FileDiff })),
);

export function UserMessageReviewCommentCard({ comment }: { comment: ReviewCommentContext }) {
  const ctx = use(TimelineRowCtx);
  const fenceLanguage = comment.fenceLanguage ?? "diff";
  const renderablePatch = getRenderablePatch(
    buildReviewCommentRenderablePatch(comment),
    `review-comment:${comment.id}`,
  );

  return (
    <div className="space-y-2 rounded-lg border border-border bg-background/70 p-3">
      <div className="space-y-1">
        <div className="text-xs font-medium text-foreground">
          {formatWorkspaceRelativePath(comment.filePath, ctx.workspaceRoot)}
        </div>
        <div className="text-[11px] text-muted-foreground">
          {comment.sectionTitle} · {comment.rangeLabel}
        </div>
      </div>
      {comment.text.length > 0 && (
        <div className="whitespace-pre-wrap wrap-break-word text-sm">
          <SkillInlineText text={comment.text} skills={ctx.skills} />
        </div>
      )}
      {fenceLanguage !== "diff" && comment.diff.trim().length > 0 && (
        <ChatMarkdown
          text={formatReviewCommentFence(fenceLanguage, comment.diff)}
          cwd={ctx.markdownCwd}
          threadRef={ctx.threadRef ?? undefined}
          skills={ctx.skills}
          className="text-foreground"
        />
      )}
      {renderablePatch?.kind === "files" &&
        renderablePatch.files.map((fileDiff) => (
          <Suspense
            key={resolveFileDiffPath(fileDiff)}
            fallback={
              <div data-testid="file-diff-loading" className="h-16 rounded-md bg-muted/40" />
            }
          >
            <FileDiff
              key={resolveFileDiffPath(fileDiff)}
              fileDiff={fileDiff}
              options={{
                collapsed: false,
                diffStyle: "unified",
                theme: ctx.diffThemeName,
                themeType: ctx.resolvedTheme,
                unsafeCSS: SHARED_DIFF_CONTRAST_UNSAFE_CSS,
                onPostRender: syncDiffTokenContrast,
              }}
            />
          </Suspense>
        ))}
      {renderablePatch?.kind === "raw" && (
        <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">
          {renderablePatch.text}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
