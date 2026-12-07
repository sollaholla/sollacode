import { useAtomValue } from "@effect/atom-react";
import { isExecutableInspectionUnavailable } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  EventId,
  ExecutableInspection,
  MessageId,
  ScopedThreadRef,
  ServerProviderSkill,
} from "@t3tools/contracts";
import {
  isComposerReferenceHref,
  parseComposerReferenceHref,
} from "@t3tools/shared/composerReferences";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  createContext,
  Suspense,
  type ClipboardEvent as ReactClipboardEvent,
  type ReactElement,
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import type { Components, Options as ReactMarkdownOptions } from "react-markdown";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";

import { resolveAssetUrl, resolveDisplayAssetUrl, withAssetRevision } from "../assets/assetUrls";
import { findBareFilePaths, remarkBareFilePaths, uniqueBareFilePaths } from "~/barePathLinks";
import {
  BrowserPreviewUnavailableError,
  isBrowserPreviewFile,
  openFileInPreview,
  openThreadFileInPreview,
  openUrlInPreview,
} from "../browser/openFileInPreview";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useOpenInPreferredEditor } from "../editorPreferences";
import { fileViewHref } from "~/fileViewHref";
import { useArtifactLinkOpener } from "../hooks/useArtifactLinkOpener";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { useTheme } from "../hooks/useTheme";
import { useHostPathExistence } from "~/hostPathExistence";
import { fnv1a32 } from "../lib/diffRendering";
import { cn } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { chatMarkdownClipboardPayload } from "../markdown-clipboard";
import {
  preserveMarkdownFileLinkHref,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
  type MarkdownFileLinkMeta,
} from "../markdown-links";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import type { LeadingProviderSlashCommand } from "../providerSlashCommands";
import { useRightPanelStore } from "../rightPanelStore";
import { assetEnvironment } from "../state/assets";
import { useActiveEnvironmentId } from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { filesystemEnvironment } from "../state/filesystem";
import { previewEnvironment } from "../state/preview";
import { serverEnvironment } from "../state/server";
import { usePreparedConnection } from "../state/session";
import { shellEnvironment } from "../state/shell";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { useExpandedImagePreviewController } from "./chat/ExpandedImagePreview";
import {
  openExternalLinkDirectly,
  resolveExternalWebLinkHost,
  shouldOpenExternalLinkDirectly,
  showExternalLinkContextMenu,
} from "./chat/externalLinkContextMenu";
import { canPreviewHostFileNatively } from "./chat/linkedFileBehavior";
import {
  isRemoteImageReferenceContext,
  resolveImageReferenceAssetPath,
  shouldOpenImageReferenceInFullScreen,
} from "./chat/mobileImageViewer";
import { MarkdownReferenceLink } from "./chat/ReferenceChip";
import { RunExecutableDialog } from "./chat/RunExecutableDialog";
import { renderSkillInlineMarkdownChildren } from "./chat/SkillInlineText";
import { useStableEditorList } from "./chat/useStableEditorList";
import { useStableLowContextWarningAction } from "./chat/useStableLowContextWarningAction";
import {
  handleMarkdownFragmentClick,
  MarkdownDetails,
  MarkdownExternalLinkContent,
  MarkdownTable,
} from "./markdown/MarkdownBlocks";
import {
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  MarkdownCodeBlock,
  SuspenseShikiCodeBlock,
} from "./markdown/MarkdownCodeBlock";
import { MarkdownFileLink } from "./markdown/MarkdownFileLink";
import {
  buildFileLinkParentSuffixByPath,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  EMPTY_MARKDOWN_SKILLS,
  extractCodeBlock,
  extractInlineCodeSpans,
  extractMarkdownLinkHrefs,
  findMinMarkdownHeadingLevel,
  findTaskListMarkerOffset,
  LowContextWarningAction,
  nodeToPlainText,
  normalizeMarkdownLinkHrefKey,
  orderedListGutterStyle,
  plainHastText,
  remarkLowContextWarnings,
  renderLeadingSlashCommandChildren,
  renderNormalizedMarkdownHeading,
  reportMarkdownActionFailure,
  useChatMarkdownRehypePlugins,
  useStableLeadingSlashCommand,
  useStableMarkdownSkills,
  useStableScopedThreadRef,
} from "./markdown/markdownPlugins";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export { orderedListGutterStyle };

interface ChatMarkdownRenderContextValue {
  readonly text: string;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly diffThemeName: ReturnType<typeof useTheme>["diffThemeName"];
  readonly resolvedTheme: ReturnType<typeof useTheme>["resolvedTheme"];
  readonly isStreaming: boolean;
  readonly minHeadingLevel: number;
  readonly skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  readonly sollaToolMentions: Parameters<typeof renderSkillInlineMarkdownChildren>[2];
  readonly leadingSlashCommand: LeadingProviderSlashCommand | null;
  readonly lowContextWarningAction: ChatMarkdownProps["lowContextWarningAction"];
  readonly onTaskListChange: ChatMarkdownProps["onTaskListChange"];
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

const ChatMarkdownRenderContext = createContext<ChatMarkdownRenderContextValue | null>(null);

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
    const { minHeadingLevel } = useChatMarkdownRenderContext();
    return renderNormalizedMarkdownHeading(level, minHeadingLevel, props);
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
      <RenderErrorBoundary fallback={<pre {...props}>{children}</pre>}>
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

/**
 * Module-level stable component map passed to `ReactMarkdown`. Keeping every
 * element renderer at module scope guarantees React reconciles existing
 * tables, `<details>`, code blocks, and favicons in place across streaming
 * token updates instead of unmounting and remounting subtrees.
 */
const CHAT_MARKDOWN_COMPONENTS: Components = {
  span: ChatMarkdownSpan,
  p: ChatMarkdownParagraph,
  ol: ChatMarkdownOrderedList,
  li: ChatMarkdownListItem,
  input: ChatMarkdownInput,
  a: ChatMarkdownAnchor,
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

interface ChatMarkdownProps {
  text: string;
  cwd: string | undefined;
  threadRef?: ScopedThreadRef | undefined;
  onTaskListChange?: ((input: { markerOffset: number; checked: boolean }) => void) | undefined;
  isStreaming?: boolean;
  assetRevision?: string;
  sourceMessageId?: MessageId;
  sourceActivityId?: EventId;
  skills?: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>;
  /** A user message's leading provider slash command, drawn as a tappable link. */
  leadingSlashCommand?: LeadingProviderSlashCommand | null;
  className?: string;
  /** Treat single newlines as hard breaks — chat-style user input. */
  lineBreaks?: boolean;
  lowContextWarningAction?:
    | {
        readonly onCompactAndContinue: () => void;
        readonly busy: boolean;
      }
    | undefined;
}

function ChatMarkdown({
  text,
  cwd,
  threadRef: threadRefProp,
  onTaskListChange,
  isStreaming = false,
  assetRevision,
  sourceMessageId,
  sourceActivityId,
  skills: skillsProp = EMPTY_MARKDOWN_SKILLS,
  leadingSlashCommand: leadingSlashCommandProp = null,
  className,
  lineBreaks = false,
  lowContextWarningAction: lowContextWarningActionProp,
}: ChatMarkdownProps) {
  // Callers rebuild these two props on renders that have nothing to do with
  // this message: the timeline re-creates its shared row state whenever any
  // input moves, and a click in the transcript is enough. Every fresh
  // identity invalidated the components map below, so react-markdown saw new
  // component types and REMOUNTED every node of every message -- and the text
  // the user had just selected was gone the moment they released the mouse.
  // Pin both to their content so only a real change reaches the memo.
  const threadRef = useStableScopedThreadRef(threadRefProp);
  const skills = useStableMarkdownSkills(skillsProp);
  const leadingSlashCommand = useStableLeadingSlashCommand(leadingSlashCommandProp);
  const lowContextWarningAction = useStableLowContextWarningAction(lowContextWarningActionProp);
  const themeState = useTheme();
  const { resolvedTheme } = themeState;
  const expandedImagePreviewController = useExpandedImagePreviewController();
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const preparedConnection = usePreparedConnection(threadRef?.environmentId ?? null);
  const activeEnvironmentId = useActiveEnvironmentId();
  const environmentId = threadRef?.environmentId ?? activeEnvironmentId;
  const inspectExecutable = useAtomCommand(shellEnvironment.inspectExecutable, {
    reportFailure: false,
  });
  const [executable, setExecutable] = useState<Exclude<
    ExecutableInspection,
    { kind: "ordinary" }
  > | null>(null);
  const inspectBeforeOpen = useCallback(
    async (path: string) => {
      if (!environmentId) return false;
      const result = await inspectExecutable({ environmentId, input: { path } });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return false;
        const olderHost = isExecutableInspectionUnavailable(squashAtomCommandFailure(result));
        if (olderHost && !hasExecutableFileName(path)) return true;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: olderHost
              ? "Update the host to open this executable"
              : "Unable to check file type on the host",
          }),
        );
        return false;
      }
      if (result.value.kind === "ordinary") return true;
      setExecutable(result.value);
      return false;
    },
    [environmentId, inspectExecutable],
  );
  const { resolveArtifactLink, openArtifactLink } = useArtifactLinkOpener(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const threadEnvironment = useEnvironment(threadRef?.environmentId ?? null);
  const fileEnvironment = useEnvironment(environmentId);
  const threadEnvironmentTarget = threadEnvironment?.entry.target;
  const threadEnvironmentKind =
    threadEnvironmentTarget === undefined
      ? "unknown"
      : threadEnvironmentTarget._tag === "PrimaryConnectionTarget"
        ? "primary"
        : isDesktopLocalConnectionTarget(threadEnvironmentTarget)
          ? "desktop-local"
          : "remote";
  const isRemoteThread = isRemoteImageReferenceContext({
    hasThreadContext: threadRef !== undefined,
    isDesktopRuntime: typeof window !== "undefined" && window.desktopBridge !== undefined,
    environmentKind: threadEnvironmentKind,
    differsFromPrimaryEnvironment:
      threadRef !== undefined &&
      primaryEnvironmentId !== null &&
      threadRef.environmentId !== primaryEnvironmentId,
  });
  const canRevealFileOnThisDevice =
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined &&
    fileEnvironment?.entry.target._tag === "PrimaryConnectionTarget";
  const imageAssetRevision = assetRevision ?? String(fnv1a32(text));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const availableEditors = useStableEditorList(serverConfig?.availableEditors);
  const sollaToolMentions = serverConfig?.sollaToolMentions;
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors);
  const { diffThemeName } = themeState;
  // Bare paths in prose and heuristic inline-code paths (`in/above.png`,
  // `src/app.ts`) become clickable chips only once the host confirms they
  // exist, so shorthands and not-yet-created filenames stay plain code instead
  // of turning into broken file/image preview chips.
  const bareFilePathMatches = useMemo(() => findBareFilePaths(text), [text]);
  const bareFilePathCandidates = useMemo(
    () => uniqueBareFilePaths(bareFilePathMatches),
    [bareFilePathMatches],
  );
  const candidateInlineCodeFileLinkMetaByText = useMemo(() => {
    const metaByText = new Map<string, MarkdownFileLinkMeta>();
    for (const span of extractInlineCodeSpans(text)) {
      if (metaByText.has(span)) continue;
      const meta = resolveInlineCodeFileLinkMeta(span, cwd);
      if (meta) {
        metaByText.set(span, meta);
      }
    }
    return metaByText;
  }, [cwd, text]);
  const hostPathCandidates = useMemo(() => {
    if (candidateInlineCodeFileLinkMetaByText.size === 0) return bareFilePathCandidates;
    const unique = new Set(bareFilePathCandidates);
    for (const meta of candidateInlineCodeFileLinkMetaByText.values()) {
      unique.add(meta.filePath);
    }
    return [...unique];
  }, [bareFilePathCandidates, candidateInlineCodeFileLinkMetaByText]);
  const probeHostPaths = useAtomCommand(filesystemEnvironment.pathsExistNow, {
    reportFailure: false,
  });
  const hostPathKinds = useHostPathExistence(
    environmentId ?? null,
    hostPathCandidates,
    !isStreaming,
    probeHostPaths,
  );
  const verifiedBareFilePaths = useMemo(() => {
    const verified = new Set<string>();
    for (const candidate of bareFilePathCandidates) {
      const kind = hostPathKinds.get(candidate);
      if (kind === "file" || kind === "directory") verified.add(candidate);
    }
    return verified;
  }, [bareFilePathCandidates, hostPathKinds]);
  const bareFileLinkHrefs = useMemo(() => {
    const hrefs = new Set<string>();
    for (const match of bareFilePathMatches) {
      if (verifiedBareFilePaths.has(match.path))
        hrefs.add(normalizeMarkdownLinkHrefKey(match.href));
    }
    return hrefs;
  }, [bareFilePathMatches, verifiedBareFilePaths]);
  const markdownFileLinkMetaByHref = useMemo(() => {
    const metaByHref = new Map<
      string,
      NonNullable<ReturnType<typeof resolveMarkdownFileLinkMeta>>
    >();
    for (const href of [...extractMarkdownLinkHrefs(text), ...bareFileLinkHrefs]) {
      const normalizedHref = normalizeMarkdownLinkHrefKey(href);
      if (metaByHref.has(normalizedHref)) continue;
      const meta = resolveMarkdownFileLinkMeta(normalizedHref, cwd);
      if (meta) {
        metaByHref.set(normalizedHref, meta);
      }
    }
    return metaByHref;
  }, [bareFileLinkHrefs, cwd, text]);
  const inlineCodeFileLinkMetaByText = useMemo(() => {
    if (environmentId === undefined) return candidateInlineCodeFileLinkMetaByText;
    const verified = new Map<string, MarkdownFileLinkMeta>();
    for (const [span, meta] of candidateInlineCodeFileLinkMetaByText) {
      const kind = hostPathKinds.get(meta.filePath);
      if (kind === "file" || kind === "directory") {
        verified.set(span, meta);
      }
    }
    return verified;
  }, [candidateInlineCodeFileLinkMetaByText, environmentId, hostPathKinds]);
  const fileLinkParentSuffixByPath = useMemo(() => {
    const filePaths = [
      ...[...markdownFileLinkMetaByHref.values()].map((meta) => meta.filePath),
      ...[...inlineCodeFileLinkMetaByText.values()].map((meta) => meta.filePath),
    ];
    return buildFileLinkParentSuffixByPath(filePaths);
  }, [inlineCodeFileLinkMetaByText, markdownFileLinkMetaByHref]);
  const markdownUrlTransform = useCallback(
    (href: string) =>
      (isComposerReferenceHref(href) ? href : null) ??
      rewriteMarkdownFileUriHref(href) ??
      preserveMarkdownFileLinkHref(href, cwd) ??
      defaultUrlTransform(href),
    [cwd],
  );
  const remarkPlugins = useMemo<NonNullable<ReactMarkdownOptions["remarkPlugins"]>>(() => {
    const base = lineBreaks
      ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS
      : CHAT_MARKDOWN_REMARK_PLUGINS;
    const withWarnings = lowContextWarningAction ? [...base, remarkLowContextWarnings] : base;
    return verifiedBareFilePaths.size > 0
      ? [...withWarnings, [remarkBareFilePaths, { verified: verifiedBareFilePaths }] as const]
      : withWarnings;
  }, [lineBreaks, lowContextWarningAction, verifiedBareFilePaths]);
  // Re-emit highlighted content as markdown so copying out of the rendered
  // view keeps links, emphasis, lists, and code fences intact.
  const handleCopy = useCallback((event: ReactClipboardEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    event.clipboardData.setData("text/html", payload.html);
  }, []);
  const openExternalLinkInPreview = useCallback(
    (url: string) => {
      if (openArtifactLink(url)) return Promise.resolve(AsyncResult.success(undefined));
      if (!threadRef) {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Thread context is unavailable.",
              }),
            ),
          ),
        );
      }
      return openUrlInPreview({ threadRef, url, openPreview });
    },
    [openArtifactLink, openPreview, threadRef],
  );
  const openExternalMarkdownLink = useCallback(
    (href: string) => {
      if (openArtifactLink(href)) return;
      const api = readLocalApi();
      if (!api) return;
      void openExternalLinkDirectly({
        href,
        openExternal: (target) => api.shell.openExternal(target),
        hostPreview: {
          isRemoteClient: isRemoteThread,
          open: async (target) => {
            const result = await openExternalLinkInPreview(target);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              throw squashAtomCommandFailure(result);
            }
          },
        },
        reportFailure: (cause) => {
          reportMarkdownActionFailure({ operation: "open-link-external", target: href }, cause);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to open link",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        },
      });
    },
    [isRemoteThread, openArtifactLink, openExternalLinkInPreview],
  );
  const openMarkdownFileInPreview = useCallback(
    (path: string, panelThreadRef?: ScopedThreadRef) => {
      if (!threadRef || preparedConnection._tag === "None") {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Environment is not connected.",
              }),
            ),
          ),
        );
      }
      return openFileInPreview({
        threadRef,
        panelThreadRef,
        filePath: path,
        httpBaseUrl: preparedConnection.value.httpBaseUrl,
        createAssetUrl,
        openPreview,
      });
    },
    [createAssetUrl, openPreview, preparedConnection, threadRef],
  );
  const openMarkdownHostFileInPreview = useCallback(
    (filePath: string, panelThreadRef?: ScopedThreadRef) => {
      // Readable files open in the panel's own viewer, which reads them over
      // the signed link: no browser tab pointed at the host, and it works the
      // same from a phone or another computer.
      if (threadRef && canPreviewHostFileNatively(filePath)) {
        useRightPanelStore.getState().openHostFile(panelThreadRef ?? threadRef, filePath, {
          threadId: threadRef.threadId,
          activityId: sourceActivityId ?? null,
        });
        return Promise.resolve(
          AsyncResult.success<void, BrowserPreviewUnavailableError>(undefined),
        );
      }
      if (!threadRef || preparedConnection._tag === "None") {
        return Promise.resolve(
          AsyncResult.failure<void, BrowserPreviewUnavailableError>(
            Cause.fail(
              new BrowserPreviewUnavailableError({
                message: "Environment is not connected.",
              }),
            ),
          ),
        );
      }
      return openThreadFileInPreview({
        threadRef,
        panelThreadRef,
        filePath,
        sourceActivityId,
        httpBaseUrl: preparedConnection.value.httpBaseUrl,
        createAssetUrl,
        openPreview,
      });
    },
    [createAssetUrl, openPreview, preparedConnection, sourceActivityId, threadRef],
  );
  const openFileFromHost = useCallback(
    (filePath: string) => {
      if (!threadRef) return;
      // A browser only allows a new tab during the tap itself, not after the wait for
      // the link. The desktop app hands the link to the system browser instead.
      const pendingTab = window.desktopBridge === undefined ? window.open("", "_blank") : null;
      void (async () => {
        try {
          if (preparedConnection._tag === "None") {
            throw new Error("Environment is not connected.");
          }
          const result = await createAssetUrl({
            environmentId: threadRef.environmentId,
            input: {
              resource: {
                _tag: "thread-file",
                threadId: threadRef.threadId,
                path: filePath,
                ...(sourceActivityId ? { sourceActivityId } : {}),
              },
            },
          });
          if (result._tag === "Failure") {
            if (isAtomCommandInterrupted(result)) {
              pendingTab?.close();
              return;
            }
            throw squashAtomCommandFailure(result);
          }
          const url = resolveAssetUrl(
            preparedConnection.value.httpBaseUrl,
            result.value.relativeUrl,
          );
          if (url === null) throw new Error("The host returned an unusable file link.");
          if (pendingTab !== null) {
            pendingTab.opener = null;
            pendingTab.location.href = url;
            return;
          }
          await readLocalApi()?.shell.openExternal(url);
        } catch (cause) {
          pendingTab?.close();
          reportMarkdownActionFailure(
            { operation: "open-file-from-host", target: filePath },
            cause,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to open file",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [createAssetUrl, preparedConnection, sourceActivityId, threadRef],
  );
  const openMarkdownImageInFullScreen = useCallback(
    (fileLinkMeta: MarkdownFileLinkMeta, assetPath: string) => {
      if (!expandedImagePreviewController || !threadRef) {
        return;
      }

      void (async () => {
        try {
          if (preparedConnection._tag === "None") {
            throw new Error("Environment is not connected.");
          }
          const assetResult = await createAssetUrl({
            environmentId: threadRef.environmentId,
            input: {
              resource: {
                _tag: "workspace-file",
                threadId: threadRef.threadId,
                path: assetPath,
                ...(sourceMessageId ? { sourceMessageId } : {}),
              },
            },
          });
          if (assetResult._tag === "Failure") {
            if (isAtomCommandInterrupted(assetResult)) return;
            throw squashAtomCommandFailure(assetResult);
          }
          const resolvedSrc = resolveDisplayAssetUrl(
            preparedConnection.value.httpBaseUrl,
            assetResult.value.relativeUrl,
          );
          if (resolvedSrc === null) {
            throw new Error("The environment returned an invalid asset URL.");
          }
          const src = withAssetRevision(resolvedSrc, imageAssetRevision);
          expandedImagePreviewController.open({
            images: [{ src, name: fileLinkMeta.displayPath }],
            index: 0,
          });
        } catch (cause) {
          reportMarkdownActionFailure(
            { operation: "open-image-in-full-screen", target: assetPath },
            cause,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Unable to preview image",
              description: cause instanceof Error ? cause.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [
      createAssetUrl,
      expandedImagePreviewController,
      imageAssetRevision,
      preparedConnection,
      sourceMessageId,
      threadRef,
    ],
  );
  const minHeadingLevel = useMemo(() => findMinMarkdownHeadingLevel(text), [text]);
  const renderFileLinkChip = useCallback(
    (fileLinkMeta: MarkdownFileLinkMeta, copyMarkdown: string, chipClassName?: string) => {
      const parentSuffix = fileLinkParentSuffixByPath.get(fileLinkMeta.filePath);
      const labelParts = [fileLinkMeta.basename];
      if (typeof parentSuffix === "string" && parentSuffix.length > 0) {
        labelParts.push(parentSuffix);
      }
      if (fileLinkMeta.line) {
        labelParts.push(
          `L${fileLinkMeta.line}${fileLinkMeta.column ? `:C${fileLinkMeta.column}` : ""}`,
        );
      }
      // Reached only by a browser following the link on its own (long-press
      // preview, open in new tab), and by a tap with nothing better to open.
      const viewHref = fileViewHref(
        preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
        fileLinkMeta.filePath,
      );
      const imageAssetPath = resolveImageReferenceAssetPath({
        filePath: fileLinkMeta.filePath,
        workspaceRelativePath: fileLinkMeta.workspaceRelativePath,
        isRemoteThread,
        hasSourceMessage: sourceMessageId !== undefined,
      });
      const onOpenImage = shouldOpenImageReferenceInFullScreen({
        isThinPortraitMobile: expandedImagePreviewController?.fullScreenMobile ?? false,
        isRemoteThread: isRemoteThread && isWorkspaceImagePreviewPath(fileLinkMeta.filePath),
        filePath: fileLinkMeta.filePath,
        assetPath: imageAssetPath,
        hasThreadContext: threadRef !== undefined,
        hasImageViewer: expandedImagePreviewController !== null,
      })
        ? () => openMarkdownImageInFullScreen(fileLinkMeta, imageAssetPath!)
        : undefined;

      return (
        <MarkdownFileLink
          href={viewHref ?? fileLinkMeta.targetPath}
          targetPath={fileLinkMeta.targetPath}
          iconPath={fileLinkMeta.filePath}
          displayPath={fileLinkMeta.displayPath}
          workspaceRelativePath={fileLinkMeta.workspaceRelativePath}
          line={fileLinkMeta.line}
          label={labelParts.join(" · ")}
          copyMarkdown={copyMarkdown}
          theme={resolvedTheme}
          threadRef={threadRef}
          canRevealOnThisDevice={canRevealFileOnThisDevice}
          onOpen={openInPreferredEditor}
          inspectBeforeOpen={inspectBeforeOpen}
          onOpenImage={onOpenImage}
          onOpenHostInPreview={
            threadRef &&
            (isPreviewSupportedInRuntime() || canPreviewHostFileNatively(fileLinkMeta.filePath))
              ? openMarkdownHostFileInPreview
              : undefined
          }
          onOpenFromHost={threadRef ? openFileFromHost : undefined}
          onOpenInBrowser={
            threadRef &&
            fileLinkMeta.workspaceRelativePath !== null &&
            isPreviewSupportedInRuntime() &&
            isBrowserPreviewFile(fileLinkMeta.filePath)
              ? (panelRef) => openMarkdownFileInPreview(fileLinkMeta.filePath, panelRef)
              : undefined
          }
          className={chipClassName}
        />
      );
    },
    [
      canRevealFileOnThisDevice,
      expandedImagePreviewController,
      fileLinkParentSuffixByPath,
      inspectBeforeOpen,
      isRemoteThread,
      openFileFromHost,
      openInPreferredEditor,
      openMarkdownFileInPreview,
      openMarkdownHostFileInPreview,
      openMarkdownImageInFullScreen,
      preparedConnection,
      resolvedTheme,
      sourceMessageId,
      threadRef,
    ],
  );
  const renderContextValue = useMemo<ChatMarkdownRenderContextValue>(
    () => ({
      text,
      cwd,
      environmentId: environmentId ?? null,
      threadRef,
      diffThemeName,
      resolvedTheme,
      isStreaming,
      minHeadingLevel,
      skills,
      sollaToolMentions,
      leadingSlashCommand,
      lowContextWarningAction,
      onTaskListChange,
      markdownFileLinkMetaByHref,
      inlineCodeFileLinkMetaByText,
      bareFileLinkHrefs,
      resolveArtifactLink,
      openExternalMarkdownLink,
      openExternalLinkInPreview,
      renderFileLinkChip,
    }),
    [
      bareFileLinkHrefs,
      cwd,
      diffThemeName,
      environmentId,
      inlineCodeFileLinkMetaByText,
      isStreaming,
      leadingSlashCommand,
      lowContextWarningAction,
      markdownFileLinkMetaByHref,
      minHeadingLevel,
      onTaskListChange,
      openExternalLinkInPreview,
      openExternalMarkdownLink,
      renderFileLinkChip,
      resolveArtifactLink,
      resolvedTheme,
      skills,
      sollaToolMentions,
      text,
      threadRef,
    ],
  );

  const rehypePlugins = useChatMarkdownRehypePlugins(text);

  return (
    <div
      className={cn(
        "chat-markdown w-full min-w-0 text-sm leading-relaxed text-foreground/80",
        className,
      )}
      onCopy={handleCopy}
    >
      <ChatMarkdownRenderContext.Provider value={renderContextValue}>
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={CHAT_MARKDOWN_COMPONENTS}
          urlTransform={markdownUrlTransform}
        >
          {text}
        </ReactMarkdown>
      </ChatMarkdownRenderContext.Provider>
      {executable && environmentId && (
        <RunExecutableDialog
          key={executable.kind === "runnable" ? executable.confirmationId : executable.fileName}
          executable={executable}
          environmentId={environmentId}
          remote={!canRevealFileOnThisDevice}
          onClose={() => setExecutable(null)}
        />
      )}
    </div>
  );
}

export default memo(ChatMarkdown);
