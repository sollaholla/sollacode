import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ScopedThreadRef, ServerProviderSkill } from "@t3tools/contracts";
import { parseComposerReferenceHref } from "@t3tools/shared/composerReferences";
import { isSafeMarkdownImageSrc } from "@t3tools/shared/publicImageUrl";
import type { AsyncResult } from "effect/unstable/reactivity";
import { createContext, Suspense, type ReactElement, useContext } from "react";
import type { Components } from "react-markdown";

import type { useArtifactLinkOpener } from "../../hooks/useArtifactLinkOpener";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import type { useTheme } from "../../hooks/useTheme";
import { readLocalApi } from "../../localApi";
import { resolveInlineCodeFileLinkMeta, type MarkdownFileLinkMeta } from "../../markdown-links";
import { isPreviewSupportedInRuntime } from "../../previewStateStore";
import type { LeadingProviderSlashCommand } from "../../providerSlashCommands";
import {
  resolveExternalWebLinkHost,
  shouldOpenExternalLinkDirectly,
  showExternalLinkContextMenu,
} from "../chat/externalLinkContextMenu";
import { MarkdownReferenceLink } from "../chat/ReferenceChip";
import { renderSkillInlineMarkdownChildren } from "../chat/SkillInlineText";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  handleMarkdownFragmentClick,
  MarkdownDetails,
  MarkdownExternalLinkContent,
  MarkdownTable,
} from "./MarkdownBlocks";
import {
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  MarkdownCodeBlock,
  SuspenseShikiCodeBlock,
} from "./MarkdownCodeBlock";
import {
  extractCodeBlock,
  findTaskListMarkerOffset,
  LowContextWarningAction,
  nodeToPlainText,
  normalizeMarkdownLinkHrefKey,
  orderedListGutterStyle,
  plainHastText,
  renderLeadingSlashCommandChildren,
  renderNormalizedMarkdownHeading,
  reportMarkdownActionFailure,
} from "./markdownPlugins";

export interface ChatMarkdownRenderContextValue {
  readonly text: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly diffThemeName: ReturnType<typeof useTheme>["diffThemeName"];
  readonly resolvedTheme: ReturnType<typeof useTheme>["resolvedTheme"];
  readonly isStreaming: boolean;
  readonly minHeadingLevel: number;
  readonly minSemanticHeadingLevel: 1 | 2 | 3 | 4 | 5 | 6;
  readonly skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  readonly sollaToolMentions: Parameters<typeof renderSkillInlineMarkdownChildren>[2];
  readonly leadingSlashCommand: LeadingProviderSlashCommand | null;
  readonly lowContextWarningAction:
    | {
        readonly onCompactAndContinue: () => void;
        readonly busy: boolean;
      }
    | undefined;
  readonly onTaskListChange:
    | ((input: { markerOffset: number; checked: boolean }) => void)
    | undefined;
  readonly markdownFileLinkMetaByHref: ReadonlyMap<string, MarkdownFileLinkMeta>;
  readonly inlineCodeFileLinkMetaByText: ReadonlyMap<string, MarkdownFileLinkMeta>;
  readonly bareFileLinkHrefs: ReadonlySet<string>;
  readonly resolveArtifactLink: ReturnType<typeof useArtifactLinkOpener>["resolveArtifactLink"];
  readonly openExternalMarkdownLink: (href: string) => void;
  readonly openExternalLinkInPreview: (
    url: string,
  ) => Promise<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly renderFileLinkChip: (
    fileLinkMeta: MarkdownFileLinkMeta,
    copyMarkdown: string,
    className?: string,
  ) => ReactElement;
}

export const ChatMarkdownRenderContext = createContext<ChatMarkdownRenderContextValue | null>(null);

function useChatMarkdownRenderContext(): ChatMarkdownRenderContextValue {
  const ctx = useContext(ChatMarkdownRenderContext);
  if (ctx === null) {
    throw new Error("ChatMarkdown component rendered outside ChatMarkdownRenderContext.");
  }
  return ctx;
}

const ChatMarkdownSpan: NonNullable<Components["span"]> = function ChatMarkdownSpan({
  node,
  children,
  ...props
}) {
  const { lowContextWarningAction } = useChatMarkdownRenderContext();
  if (node?.properties?.dataLowContextWarning != null && lowContextWarningAction) {
    return (
      <LowContextWarningAction
        busy={lowContextWarningAction.busy}
        onCompactAndContinue={lowContextWarningAction.onCompactAndContinue}
      >
        {children}
      </LowContextWarningAction>
    );
  }
  return <span {...props}>{children}</span>;
};

const ChatMarkdownParagraph: NonNullable<Components["p"]> = function ChatMarkdownParagraph({
  node,
  children,
  ...props
}) {
  const { leadingSlashCommand, skills, sollaToolMentions } = useChatMarkdownRenderContext();
  const withCommand =
    leadingSlashCommand !== null && node?.position?.start.offset === leadingSlashCommand.start
      ? renderLeadingSlashCommandChildren(children, leadingSlashCommand)
      : children;
  return (
    <p {...props}>{renderSkillInlineMarkdownChildren(withCommand, skills, sollaToolMentions)}</p>
  );
};

const ChatMarkdownOrderedList: NonNullable<Components["ol"]> = function ChatMarkdownOrderedList({
  node,
  start,
  style,
  ...props
}) {
  const itemCount =
    node?.children?.filter((child) => child.type === "element" && child.tagName === "li").length ??
    0;
  const gutterStyle = orderedListGutterStyle(itemCount, start);
  return <ol {...props} start={start} style={gutterStyle ? { ...style, ...gutterStyle } : style} />;
};

const ChatMarkdownListItem: NonNullable<Components["li"]> = function ChatMarkdownListItem({
  node,
  children,
  ...props
}) {
  const { text, skills, sollaToolMentions } = useChatMarkdownRenderContext();
  const listItemStart = node?.position?.start.offset;
  const markerOffset =
    typeof listItemStart === "number" ? findTaskListMarkerOffset(text, listItemStart) : null;
  return (
    <li {...props} data-task-marker-offset={markerOffset ?? undefined}>
      {renderSkillInlineMarkdownChildren(children, skills, sollaToolMentions)}
    </li>
  );
};

const ChatMarkdownInput: NonNullable<Components["input"]> = function ChatMarkdownInput({
  node: _node,
  type,
  checked,
  disabled: _disabled,
  ...props
}) {
  const { onTaskListChange } = useChatMarkdownRenderContext();
  if (type !== "checkbox" || !onTaskListChange) {
    return (
      <input
        {...props}
        type={type}
        checked={checked}
        disabled={_disabled}
        readOnly={type === "checkbox"}
      />
    );
  }
  return (
    <input
      {...props}
      type="checkbox"
      name="markdown-task"
      aria-label="Toggle task"
      checked={checked}
      onChange={(event) => {
        const markerOffset = Number(event.currentTarget.closest("li")?.dataset.taskMarkerOffset);
        if (!Number.isSafeInteger(markerOffset)) return;
        onTaskListChange({ markerOffset, checked: event.currentTarget.checked });
      }}
    />
  );
};

const ChatMarkdownAnchor: NonNullable<Components["a"]> = function ChatMarkdownAnchor({
  node,
  href,
  children,
  ...props
}) {
  const {
    threadRef,
    resolveArtifactLink,
    markdownFileLinkMetaByHref,
    bareFileLinkHrefs,
    openExternalMarkdownLink,
    openExternalLinkInPreview,
    renderFileLinkChip,
  } = useChatMarkdownRenderContext();
  // A chat or project mention: `[Title](solla://chat/<id>)`. Handled
  // before anything external so `solla://` never reaches the OS.
  const reference = href ? parseComposerReferenceHref(href) : null;
  if (reference && href) {
    return (
      <MarkdownReferenceLink
        reference={reference}
        label={plainHastText(node) ?? ""}
        routeRef={threadRef ?? null}
      />
    );
  }
  const artifactLink = href ? resolveArtifactLink(href) : null;
  const normalizedHref = href ? normalizeMarkdownLinkHrefKey(href) : "";
  const fileLinkMeta =
    normalizedHref && !artifactLink ? markdownFileLinkMetaByHref.get(normalizedHref) : null;
  if (!fileLinkMeta) {
    const faviconHost = resolveExternalWebLinkHost(href);
    const isSameDocumentLink = href?.startsWith("#") ?? false;
    const onClick = props.onClick;
    const canOpenInPreview = Boolean(threadRef) && isPreviewSupportedInRuntime();
    const link = (
      <a
        {...props}
        href={href}
        target={isSameDocumentLink || artifactLink ? undefined : "_blank"}
        rel={isSameDocumentLink ? undefined : "noopener noreferrer"}
        onClick={(event) => {
          onClick?.(event);
          if (isSameDocumentLink && href) {
            handleMarkdownFragmentClick(event, href);
            return;
          }
          if (href && (faviconHost || artifactLink) && shouldOpenExternalLinkDirectly(event)) {
            event.preventDefault();
            event.stopPropagation();
            openExternalMarkdownLink(href);
          }
        }}
        onContextMenu={(event) => {
          if (!canOpenInPreview || !href || (!faviconHost && !artifactLink)) return;
          event.preventDefault();
          event.stopPropagation();
          const api = readLocalApi();
          if (!api) return;
          void showExternalLinkContextMenu({
            href,
            position: { x: event.clientX, y: event.clientY },
            showContextMenu: (items, position) => api.contextMenu.show(items, position),
            openInPreview: async (target) => {
              const result = await openExternalLinkInPreview(target);
              if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                reportMarkdownActionFailure(
                  { operation: "open-link-in-preview", target },
                  result.cause,
                );
              }
            },
            openExternal: (target) => api.shell.openExternal(target),
            copyLink: (target) => writeTextToClipboard(target, "link"),
            reportFailure: (operation, cause) => {
              reportMarkdownActionFailure({ operation, target: href }, cause);
            },
          });
        }}
      >
        {faviconHost ? (
          <MarkdownExternalLinkContent host={faviconHost} plainText={plainHastText(node)}>
            {children}
          </MarkdownExternalLinkContent>
        ) : (
          children
        )}
      </a>
    );
    if (!faviconHost || !href) {
      return link;
    }
    return (
      <Tooltip>
        <TooltipTrigger render={link} />
        <TooltipPopup
          side="top"
          className="max-w-[min(36rem,calc(100vw-2rem))] whitespace-normal leading-tight wrap-anywhere"
        >
          {href}
        </TooltipPopup>
      </Tooltip>
    );
  }

  return renderFileLinkChip(
    fileLinkMeta,
    bareFileLinkHrefs.has(normalizedHref)
      ? normalizedHref
      : `[${fileLinkMeta.basename}](${normalizedHref})`,
    props.className,
  );
};

const ChatMarkdownCode: NonNullable<Components["code"]> = function ChatMarkdownCode({
  node,
  children,
  className,
  ...props
}) {
  const { environmentId, cwd, inlineCodeFileLinkMetaByText, renderFileLinkChip } =
    useChatMarkdownRenderContext();
  if (node?.properties?.dataInlineCode != null) {
    const codeText = nodeToPlainText(children);
    const trimmedCodeText = codeText.trim();
    const fileLinkMeta =
      environmentId !== null
        ? inlineCodeFileLinkMetaByText.get(trimmedCodeText)
        : (inlineCodeFileLinkMetaByText.get(trimmedCodeText) ??
          resolveInlineCodeFileLinkMeta(codeText, cwd));
    if (fileLinkMeta) {
      return renderFileLinkChip(fileLinkMeta, `\`${codeText}\``);
    }
  }
  return (
    <code {...props} className={className}>
      {children}
    </code>
  );
};

const ChatMarkdownTable: NonNullable<Components["table"]> = function ChatMarkdownTable({
  node: _node,
  ...props
}) {
  return <MarkdownTable {...props} />;
};

function makeChatMarkdownHeading(level: 1 | 2 | 3 | 4 | 5 | 6): NonNullable<Components["h1"]> {
  return function ChatMarkdownHeading({ node: _node, ...props }) {
    const { minHeadingLevel, minSemanticHeadingLevel } = useChatMarkdownRenderContext();
    return renderNormalizedMarkdownHeading(level, minHeadingLevel, props, minSemanticHeadingLevel);
  };
}

const ChatMarkdownH1 = makeChatMarkdownHeading(1);
const ChatMarkdownH2 = makeChatMarkdownHeading(2);
const ChatMarkdownH3 = makeChatMarkdownHeading(3);
const ChatMarkdownH4 = makeChatMarkdownHeading(4);
const ChatMarkdownH5 = makeChatMarkdownHeading(5);
const ChatMarkdownH6 = makeChatMarkdownHeading(6);

const ChatMarkdownDetails: NonNullable<Components["details"]> = function ChatMarkdownDetails({
  node: _node,
  children,
  open: detailsOpen,
}) {
  return <MarkdownDetails open={detailsOpen}>{children}</MarkdownDetails>;
};

const ChatMarkdownPre: NonNullable<Components["pre"]> = function ChatMarkdownPre({
  node,
  children,
  ...props
}) {
  const { resolvedTheme, diffThemeName, isStreaming } = useChatMarkdownRenderContext();
  const codeBlock = extractCodeBlock(children);
  if (!codeBlock) {
    return <pre {...props}>{children}</pre>;
  }

  const language = extractFenceLanguage(codeBlock.className);
  const fenceTitle = extractFenceTitle(extractPreCodeMeta(node));
  return (
    <MarkdownCodeBlock
      code={codeBlock.code}
      language={language}
      fenceTitle={fenceTitle}
      theme={resolvedTheme}
    >
      <RenderErrorBoundary
        resetKey={`${language ?? ""}:${codeBlock.code}`}
        fallback={<pre {...props}>{children}</pre>}
      >
        <Suspense fallback={<pre {...props}>{children}</pre>}>
          <SuspenseShikiCodeBlock
            className={codeBlock.className}
            code={codeBlock.code}
            themeName={diffThemeName}
            resolvedTheme={resolvedTheme}
            isStreaming={isStreaming}
          />
        </Suspense>
      </RenderErrorBoundary>
    </MarkdownCodeBlock>
  );
};

const ChatMarkdownImage: NonNullable<Components["img"]> = ({
  node: _node,
  src,
  alt,
  title,
  ...props
}) => {
  if (!isSafeMarkdownImageSrc(src, { allowSameOriginAssetPath: true })) {
    const label = alt?.trim() || title?.trim();
    return label ? <span className="text-muted-foreground">{label}</span> : null;
  }
  return (
    <img
      {...props}
      src={src}
      alt={alt ?? ""}
      title={title}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="my-2 max-h-96 max-w-full rounded-md object-contain"
    />
  );
};

/**
 * Module-level stable component map passed to `ReactMarkdown`. Keeping every
 * element renderer at module scope guarantees React reconciles existing
 * tables, `<details>`, code blocks, and images in place across streaming
 * token updates instead of unmounting and remounting subtrees.
 */
export const CHAT_MARKDOWN_COMPONENTS: Components = {
  span: ChatMarkdownSpan,
  p: ChatMarkdownParagraph,
  ol: ChatMarkdownOrderedList,
  li: ChatMarkdownListItem,
  input: ChatMarkdownInput,
  a: ChatMarkdownAnchor,
  img: ChatMarkdownImage,
  code: ChatMarkdownCode,
  table: ChatMarkdownTable,
  h1: ChatMarkdownH1,
  h2: ChatMarkdownH2,
  h3: ChatMarkdownH3,
  h4: ChatMarkdownH4,
  h5: ChatMarkdownH5,
  h6: ChatMarkdownH6,
  details: ChatMarkdownDetails,
  pre: ChatMarkdownPre,
};
