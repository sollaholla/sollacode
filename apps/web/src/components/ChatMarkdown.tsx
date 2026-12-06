import { useAtomValue } from "@effect/atom-react";
import { useArtifactLinkOpener } from "../hooks/useArtifactLinkOpener";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  GlobeIcon,
  Maximize2Icon,
  Minimize2Icon,
  WrapTextIcon,
} from "lucide-react";
import type { EventId, MessageId, ScopedThreadRef, ServerProviderSkill } from "@t3tools/contracts";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { fileViewHref } from "~/fileViewHref";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import { isExecutableInspectionUnavailable } from "@t3tools/client-runtime/state/shell";
import { findBareFilePaths, remarkBareFilePaths, uniqueBareFilePaths } from "~/barePathLinks";
import { useHostPathExistence } from "~/hostPathExistence";
import { filesystemEnvironment } from "../state/filesystem";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import React, {
  Children,
  Suspense,
  type ClipboardEvent as ReactClipboardEvent,
  type MouseEvent as ReactMouseEvent,
  isValidElement,
  use,
  useCallback,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { Components, Options as ReactMarkdownOptions } from "react-markdown";
import ReactMarkdown from "react-markdown";
import { defaultUrlTransform } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { renderSkillInlineMarkdownChildren } from "./chat/SkillInlineText";
import { ProviderSlashCommandLink } from "./chat/ProviderSlashCommandLink";
import type { LeadingProviderSlashCommand } from "../providerSlashCommands";
import { CHAT_FILE_TAG_CHIP_CLASS_NAME, FileTagChipContent } from "./chat/FileTagChip";
import { MarkdownReferenceLink } from "./chat/ReferenceChip";
import {
  isComposerReferenceHref,
  parseComposerReferenceHref,
} from "@t3tools/shared/composerReferences";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import {
  openExternalLinkDirectly,
  resolveExternalWebLinkHost,
  shouldOpenExternalLinkDirectly,
  showExternalLinkContextMenu,
} from "./chat/externalLinkContextMenu";
import { hasSpecificPierreIconForFileName, syntheticFileNameForLanguageId } from "../pierre-icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { Button } from "./ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible";
import { ScrollArea } from "./ui/scroll-area";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "./ui/menu";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { useOpenInPreferredEditor } from "../editorPreferences";
import type { DiffThemeName } from "../lib/diffRendering";
import { fnv1a32 } from "../lib/diffRendering";
import { LRUCache } from "../lib/lruCache";
import { getSyntaxHighlighterPromise } from "../lib/syntaxHighlighting";
import { adjustShikiHtmlContrast } from "../lib/diffTokenContrast";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { useTheme } from "../hooks/useTheme";
import { getClientSettings } from "../hooks/useSettings";
import {
  chatMarkdownClipboardPayload,
  serializeTableElementToCsv,
  serializeTableElementToMarkdown,
} from "../markdown-clipboard";
import { findLowContextWarningMatches } from "../lib/lowContextWarning";
import { remarkNormalizeListItemIndentation } from "../markdown-list-indentation";
import {
  MARKDOWN_FILE_LINK_HREF_PROTOCOLS,
  normalizeMarkdownLinkDestination,
  preserveMarkdownFileLinkHref,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
  type MarkdownFileLinkMeta,
} from "../markdown-links";
import { readLocalApi } from "../localApi";
import { cn } from "../lib/utils";
import { resolveAssetUrl, resolveDisplayAssetUrl, withAssetRevision } from "../assets/assetUrls";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useRightPanelStore } from "../rightPanelStore";
import { useRightPanelOwnerRef } from "../rightPanelOwner";
import { useActiveEnvironmentId } from "../state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { assetEnvironment } from "../state/assets";
import { usePreparedConnection } from "../state/session";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import {
  isBrowserPreviewFile,
  openFileInPreview,
  openThreadFileInPreview,
  openUrlInPreview,
  BrowserPreviewUnavailableError,
} from "../browser/openFileInPreview";
import { useExpandedImagePreviewController } from "./chat/ExpandedImagePreview";
import { useStableEditorList } from "./chat/useStableEditorList";
import { useStableLowContextWarningAction } from "./chat/useStableLowContextWarningAction";
import {
  isRemoteImageReferenceContext,
  resolveImageReferenceAssetPath,
  shouldOpenImageReferenceInFullScreen,
} from "./chat/mobileImageViewer";
import {
  canOpenFileViewerTab,
  resolveLinkedFilePrimaryAction,
  resolveLocalFileFallback,
  canPreviewHostFileNatively,
} from "./chat/linkedFileBehavior";
import { revealInFileExplorerLabel } from "./preview/fileExplorerLabel";
import type { ExecutableInspection } from "@t3tools/contracts";
import { shellEnvironment } from "../state/shell";
import { RunExecutableDialog } from "./chat/RunExecutableDialog";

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

const EMPTY_MARKDOWN_SKILLS: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> = [];

/** The same thread reference, by value: a fresh object with the same ids is the same ref. */
function useStableScopedThreadRef(ref: ScopedThreadRef | undefined): ScopedThreadRef | undefined {
  const environmentId = ref?.environmentId;
  const threadId = ref?.threadId;
  return useMemo(
    () =>
      environmentId !== undefined && threadId !== undefined
        ? { environmentId, threadId }
        : undefined,
    [environmentId, threadId],
  );
}

/** Pins a leading slash command to its content, as the skills below are. */
function useStableLeadingSlashCommand(
  command: LeadingProviderSlashCommand | null,
): LeadingProviderSlashCommand | null {
  const key =
    command === null
      ? ""
      : [
          command.start,
          command.end,
          command.command.name,
          command.command.description ?? "",
          command.command.input?.hint ?? "",
        ].join("\u0000");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => command, [key]);
}

/** Replaces the paragraph's opening `/name` with the tappable command link. */
function renderLeadingSlashCommandChildren(
  children: ReactNode,
  leading: LeadingProviderSlashCommand,
): ReactNode {
  const commandText = `/${leading.command.name}`;
  const items = Children.toArray(children);
  const first = items[0];
  if (typeof first !== "string" || !first.startsWith(commandText)) return children;
  return [
    <ProviderSlashCommandLink key="provider-slash-command" command={leading.command} />,
    first.slice(commandText.length),
    ...items.slice(1),
  ];
}

function markdownSkillsKey(
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>,
): string {
  return skills.map((skill) => `${skill.name}\u0000${skill.displayName}`).join("\u0001");
}

/** The same skill list, by content: a re-fetched provider status must not remount every message. */
function useStableMarkdownSkills(
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>,
): ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> {
  const key = markdownSkillsKey(skills);
  // The key is the content; the array identity is exactly what must not matter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => skills, [key]);
}

const CODE_FENCE_LANGUAGE_REGEX = /(?:^|\s)language-([^\s]+)/;
const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;

interface MarkdownActionFailureContext {
  readonly operation: string;
  readonly target?: string;
  readonly format?: "markdown" | "csv";
  readonly language?: string;
  readonly fenceTitle?: string;
  readonly copyTarget?: string;
}

function reportMarkdownActionFailure(context: MarkdownActionFailureContext, cause: unknown): void {
  console.error("[chat-markdown] action failed", context, cause);
}

const highlightedCodeCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

function findTaskListMarkerOffset(markdown: string, listItemStart: number): number | null {
  const firstLineEnd = markdown.indexOf("\n", listItemStart);
  const firstLine = markdown.slice(
    listItemStart,
    firstLineEnd === -1 ? markdown.length : firstLineEnd,
  );
  const match = firstLine.match(/^(?:\s*(?:[-+*]|\d+[.)])\s+)(\[[ xX]\])/);
  if (!match?.[1]) return null;
  return listItemStart + firstLine.indexOf(match[1]);
}

/**
 * The default `1.25rem` marker gutter (`.chat-markdown ol`) fits one-character
 * markers. Wider markers can extend past it and get clipped by a collapsed
 * message's overflow. Widen the gutter to fit the widest marker, including a
 * negative marker's minus sign, the period, and the trailing space.
 */
export function orderedListGutterStyle(
  itemCount: number,
  start: unknown,
): { "--list-gutter": string } | undefined {
  const parsedStart = Number.parseInt(String(start ?? 1), 10);
  const firstNumber = Number.isNaN(parsedStart) ? 1 : parsedStart;
  const lastNumber = firstNumber + Math.max(itemCount - 1, 0);
  const markerWidth = Math.max(String(firstNumber).length, String(lastNumber).length);
  if (markerWidth <= 1) return undefined;
  return { "--list-gutter": `${markerWidth + 2}ch` };
}

const CHAT_MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    "*": (defaultSchema.attributes?.["*"] ?? []).filter((attribute) => attribute !== "title"),
    code: [...(defaultSchema.attributes?.code ?? []), "dataCodeMeta", "dataInlineCode"],
    span: [...(defaultSchema.attributes?.span ?? []), "dataLowContextWarning"],
  },
  protocols: {
    ...defaultSchema.protocols,
    // `solla` carries chat and project mentions; the link renderer turns them
    // into chips and never hands them to the OS.
    href: [...(defaultSchema.protocols?.href ?? []), ...MARKDOWN_FILE_LINK_HREF_PROTOCOLS, "solla"],
  },
} satisfies Parameters<typeof rehypeSanitize>[0];

const CHAT_MARKDOWN_REMARK_PLUGINS = [
  remarkGfm,
  remarkNormalizeListItemIndentation,
  remarkPreserveCodeMeta,
  remarkTagInlineCode,
] satisfies NonNullable<ReactMarkdownOptions["remarkPlugins"]>;

const CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS = [
  remarkGfm,
  remarkNormalizeListItemIndentation,
  remarkBreaks,
  remarkPreserveCodeMeta,
  remarkTagInlineCode,
] satisfies NonNullable<ReactMarkdownOptions["remarkPlugins"]>;

type RehypePlugins = NonNullable<ReactMarkdownOptions["rehypePlugins"]>;

const CHAT_MARKDOWN_REHYPE_PLUGINS = [
  [rehypeSanitize, CHAT_MARKDOWN_SANITIZE_SCHEMA],
] satisfies RehypePlugins;

/** A tag, closing tag, or comment: the markdown has HTML for rehype-raw to parse. */
const RAW_HTML_PATTERN = /<(?:[a-zA-Z][\w-]*[\s/>]|\/[a-zA-Z]|!--)/;

/**
 * rehype-raw (and the HTML parser it brings, ~115 KB of script) loads only
 * once a message contains HTML. Most chats never do, and on a phone's
 * cellular link that is a meaningful share of the chat view's download.
 */
let rehypePluginsWithRaw: RehypePlugins | null = null;
let rehypeRawLoad: Promise<RehypePlugins> | null = null;
function loadRehypePluginsWithRaw(): Promise<RehypePlugins> {
  rehypeRawLoad ??= import("rehype-raw")
    .then(({ default: rehypeRaw }) => {
      rehypePluginsWithRaw = [rehypeRaw, [rehypeSanitize, CHAT_MARKDOWN_SANITIZE_SCHEMA]];
      return rehypePluginsWithRaw;
    })
    .catch((error) => {
      // Clear cached promise so a transient chunk load failure can recover on retry.
      rehypeRawLoad = null;
      throw error;
    });
  return rehypeRawLoad;
}

function useChatMarkdownRehypePlugins(text: string): RehypePlugins {
  const hasHtml = RAW_HTML_PATTERN.test(text);
  const [loaded, setLoaded] = useState(rehypePluginsWithRaw);
  useEffect(() => {
    if (!hasHtml || loaded) return;
    let cancelled = false;
    void loadRehypePluginsWithRaw()
      .then((plugins) => {
        if (!cancelled) setLoaded(plugins);
      })
      .catch((error) => {
        console.warn(
          "Failed to load rehype-raw markdown plugin; using safe sanitizer fallback.",
          error,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [hasHtml, loaded]);
  return hasHtml
    ? (loaded ?? rehypePluginsWithRaw ?? CHAT_MARKDOWN_REHYPE_PLUGINS)
    : CHAT_MARKDOWN_REHYPE_PLUGINS;
}

/**
 * Finds the highest-level (smallest number) ATX heading in markdown text
 * outside fenced code blocks so rendered headings always start at `<h2>`
 * without duplicating the page `<h1>` or skipping heading levels.
 */
function findMinMarkdownHeadingLevel(markdown: string): number {
  let minLevel = 7;
  let inFence = false;
  for (const line of markdown.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+\S/u.exec(trimmed);
    if (match?.[1] && match[1].length < minLevel) {
      minLevel = match[1].length;
      if (minLevel === 1) break;
    }
  }
  return minLevel <= 6 ? minLevel : 1;
}

function renderNormalizedMarkdownHeading(
  markdownLevel: 1 | 2 | 3 | 4 | 5 | 6,
  minHeadingLevel: number,
  props: React.HTMLAttributes<HTMLHeadingElement>,
) {
  const semanticLevel = Math.min(6, Math.max(2, markdownLevel - minHeadingLevel + 2));
  const headingProps = { ...props, "data-md-heading": String(markdownLevel) };
  switch (semanticLevel) {
    case 2:
      return <h2 {...headingProps} />;
    case 3:
      return <h3 {...headingProps} />;
    case 4:
      return <h4 {...headingProps} />;
    case 5:
      return <h5 {...headingProps} />;
    default:
      return <h6 {...headingProps} />;
  }
}

const STREAMING_HIGHLIGHT_THROTTLE_MS = 200;

function useThrottledStreamingCode(code: string, isStreaming: boolean): string {
  const [throttled, setThrottled] = useState(code);
  const lastUpdatedAtRef = useRef(0);

  useEffect(() => {
    if (!isStreaming) {
      setThrottled(code);
      lastUpdatedAtRef.current = Date.now();
      return;
    }
    const elapsed = Date.now() - lastUpdatedAtRef.current;
    if (elapsed >= STREAMING_HIGHLIGHT_THROTTLE_MS) {
      setThrottled(code);
      lastUpdatedAtRef.current = Date.now();
      return;
    }
    const timer = window.setTimeout(() => {
      setThrottled(code);
      lastUpdatedAtRef.current = Date.now();
    }, STREAMING_HIGHLIGHT_THROTTLE_MS - elapsed);
    return () => window.clearTimeout(timer);
  }, [code, isStreaming]);

  return isStreaming ? throttled : code;
}

function extractFenceLanguage(className: string | undefined): string {
  const match = className?.match(CODE_FENCE_LANGUAGE_REGEX);
  const raw = match?.[1] ?? "text";
  // Shiki doesn't bundle a gitignore grammar; ini is a close match (#685)
  return raw === "gitignore" ? "ini" : raw;
}

const FENCE_TITLE_ATTR_REGEX = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i;
const FENCE_FILENAME_TOKEN_REGEX = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/;

/** Pulls a filename out of fence meta: ```ts title="x.ts" / ```ts src/main.ts */
function extractFenceTitle(meta: string | undefined): string | null {
  if (!meta) return null;
  const attrMatch = FENCE_TITLE_ATTR_REGEX.exec(meta);
  const attrTitle = attrMatch?.[1] ?? attrMatch?.[2] ?? attrMatch?.[3];
  if (attrTitle) return attrTitle;
  return meta.split(/\s+/).find((candidate) => FENCE_FILENAME_TOKEN_REGEX.test(candidate)) ?? null;
}

function extractPreCodeMeta(node: unknown): string | undefined {
  const children = (
    node as
      | {
          children?: Array<{
            type?: string;
            tagName?: string;
            data?: { meta?: unknown };
            properties?: { dataCodeMeta?: unknown };
          }>;
        }
      | undefined
  )?.children;
  const codeNode = children?.find((child) => child?.type === "element" && child.tagName === "code");
  const meta = codeNode?.properties?.dataCodeMeta ?? codeNode?.data?.meta;
  return typeof meta === "string" && meta.trim().length > 0 ? meta.trim() : undefined;
}

type MarkdownAstNode = {
  type?: string;
  value?: string;
  meta?: unknown;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  children?: MarkdownAstNode[];
};

function remarkPreserveCodeMeta() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (node.type === "code" && typeof node.meta === "string" && node.meta.trim().length > 0) {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            dataCodeMeta: node.meta.trim(),
          },
        };
      }
      node.children?.forEach(visit);
    };

    visit(tree);
  };
}

/**
 * Fenced code also lands on the `code` component, and inline vs block is no
 * longer distinguishable there once both render `<code>` — so inline spans are
 * tagged on the mdast, where the distinction still exists. Code inside a link
 * label stays untagged: linkifying it would nest an anchor inside the link's
 * anchor and steal its clicks.
 */
function remarkTagInlineCode() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode, insideLink: boolean) => {
      if (node.type === "inlineCode" && !insideLink) {
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            dataInlineCode: "",
          },
        };
      }
      const childInsideLink = insideLink || node.type === "link" || node.type === "linkReference";
      node.children?.forEach((child) => visit(child, childInsideLink));
    };

    visit(tree, false);
  };
}

function remarkLowContextWarnings() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode, excluded: boolean) => {
      const childExcluded =
        excluded ||
        node.type === "code" ||
        node.type === "inlineCode" ||
        node.type === "blockquote" ||
        node.type === "html";

      if (!childExcluded && node.children) {
        node.children = node.children.flatMap((child) => {
          if (child.type !== "text" || typeof child.value !== "string") {
            visit(child, childExcluded);
            return [child];
          }

          const matches = findLowContextWarningMatches(child.value);
          if (matches.length === 0) return [child];

          const segments: MarkdownAstNode[] = [];
          let cursor = 0;
          for (const match of matches) {
            if (match.start > cursor) {
              segments.push({ type: "text", value: child.value.slice(cursor, match.start) });
            }
            segments.push({
              type: "emphasis",
              data: {
                hName: "span",
                hProperties: { dataLowContextWarning: "" },
              },
              children: [{ type: "text", value: match.phrase }],
            });
            cursor = match.end;
          }
          if (cursor < child.value.length) {
            segments.push({ type: "text", value: child.value.slice(cursor) });
          }
          return segments;
        });
      }
    };

    visit(tree, false);
  };
}

function LowContextWarningAction({
  children,
  busy,
  onCompactAndContinue,
}: {
  children: ReactNode;
  busy: boolean;
  onCompactAndContinue: () => void;
}) {
  const label = busy ? "Compacting context before continuing" : "Compact and continue conversation";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onClick={onCompactAndContinue}
            className="inline rounded-sm bg-amber-200/70 px-0.5 font-medium text-amber-950 underline decoration-amber-700/50 decoration-dotted underline-offset-2 transition-colors hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/80 aria-disabled:cursor-wait dark:bg-amber-500/20 dark:text-amber-100 dark:hover:bg-amber-500/30"
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function nodeToPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => nodeToPlainText(child)).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return nodeToPlainText(node.props.children);
  }
  return "";
}

function extractCodeBlock(
  children: ReactNode,
): { className: string | undefined; code: string } | null {
  const childNodes = Children.toArray(children);
  if (childNodes.length !== 1) {
    return null;
  }

  const onlyChild = childNodes[0];
  if (
    !isValidElement<{ className?: string; children?: ReactNode; node?: { tagName?: string } }>(
      onlyChild,
    )
  ) {
    return null;
  }
  // With a custom `code` component the child's type is that component, not
  // the "code" tag — the hast node react-markdown attaches still names it.
  if (onlyChild.type !== "code" && onlyChild.props.node?.tagName !== "code") {
    return null;
  }

  return {
    className: onlyChild.props.className,
    code: nodeToPlainText(onlyChild.props.children),
  };
}

function createHighlightCacheKey(code: string, language: string, themeName: DiffThemeName): string {
  return `${fnv1a32(code).toString(36)}:${code.length}:${language}:${themeName}`;
}

function estimateHighlightedSize(html: string, code: string): number {
  return Math.max(html.length * 2, code.length * 3);
}

function readInitialWordWrapSetting(): boolean {
  return getClientSettings().wordWrap;
}

function MarkdownTable({ children, ...props }: React.ComponentProps<"table">) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const [expanded, setExpanded] = useState(readInitialWordWrapSetting);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expandLabel = expanded ? "Collapse table cells" : "Expand table cells";
  const copyLabel = copied ? "Copied" : "Copy table";

  function toggleExpanded() {
    const table = tableRef.current;
    if (!table) return;

    if (!expanded) {
      const rows = [...table.rows];
      const columnWidths = rows.reduce<number[]>((widths, row) => {
        [...row.cells].forEach((cell, columnIndex) => {
          widths[columnIndex] = Math.max(
            widths[columnIndex] ?? 0,
            cell.getBoundingClientRect().width,
          );
        });
        return widths;
      }, []);

      [...(table.tHead?.rows[0]?.cells ?? [])].forEach((cell, columnIndex) => {
        cell.style.minWidth = `${columnWidths[columnIndex] ?? cell.getBoundingClientRect().width}px`;
      });
    }

    setExpanded((value) => !value);
  }

  const handleCopy = useCallback((format: "markdown" | "csv") => {
    const table = containerRef.current?.querySelector("table");
    if (!table || typeof navigator === "undefined" || navigator.clipboard == null) {
      return;
    }
    const text =
      format === "markdown"
        ? serializeTableElementToMarkdown(table)
        : serializeTableElementToCsv(table);
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        if (copiedTimerRef.current != null) {
          clearTimeout(copiedTimerRef.current);
        }
        setCopied(true);
        copiedTimerRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 1200);
      })
      .catch((cause) => {
        reportMarkdownActionFailure({ operation: "copy-table", format }, cause);
      });
  }, []);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    },
    [],
  );

  return (
    <div
      ref={containerRef}
      className="chat-markdown-table-container"
      data-expanded={expanded ? "true" : "false"}
    >
      <ScrollArea chainVerticalScroll scrollFade className="w-full max-w-full rounded-none">
        <table ref={tableRef} {...props}>
          {children}
        </table>
      </ScrollArea>
      <div className="chat-markdown-table-footer select-none">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="chat-markdown-chrome-action"
                aria-pressed={expanded}
                data-timeline-disclosure
                onClick={toggleExpanded}
                aria-label={expandLabel}
              />
            }
          >
            {expanded ? <Minimize2Icon className="size-3" /> : <Maximize2Icon className="size-3" />}
          </TooltipTrigger>
          <TooltipPopup side="top">{expandLabel}</TooltipPopup>
        </Tooltip>
        <Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="chat-markdown-chrome-action"
                      aria-label={copyLabel}
                    />
                  }
                />
              }
            >
              {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            </TooltipTrigger>
            <TooltipPopup side="top">{copyLabel}</TooltipPopup>
          </Tooltip>
          <MenuPopup align="end">
            <MenuItem onClick={() => handleCopy("markdown")}>Copy as Markdown</MenuItem>
            <MenuItem onClick={() => handleCopy("csv")}>Copy as CSV</MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}

function MarkdownDetails({
  children,
  open = false,
}: Pick<React.ComponentProps<"details">, "children" | "open">) {
  const [isOpen, setIsOpen] = useState(open);
  const childNodes = Children.toArray(children);
  const summaryIndex = childNodes.findIndex(
    (child) => isValidElement(child) && child.type === "summary",
  );
  const summaryNode = summaryIndex >= 0 ? childNodes[summaryIndex] : null;
  const summary =
    isValidElement<{ children?: ReactNode }>(summaryNode) && summaryNode.props.children
      ? summaryNode.props.children
      : "Details";
  const content = childNodes.filter((_, index) => index !== summaryIndex);

  return (
    <Collapsible
      defaultOpen={open}
      onOpenChange={setIsOpen}
      className="chat-markdown-details my-2 border-y border-border/60"
      data-markdown-details=""
      data-markdown-details-open={isOpen ? "true" : "false"}
    >
      <CollapsibleTrigger
        className="flex w-full items-center gap-2 py-2 text-left text-sm font-medium text-foreground data-panel-open:[&_svg]:rotate-90"
        data-markdown-details-summary=""
      >
        <ChevronRightIcon
          className="size-4 shrink-0 text-muted-foreground transition-transform"
          aria-hidden
        />
        <span>{summary}</span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="pb-3 ps-6 text-foreground/80" data-markdown-details-content="">
          {content}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/**
 * Filename titles render icon + text; language-only titles render just the
 * icon (redundant next to its own name) and fall back to the language text
 * when no specific icon exists or it fails to load.
 */
function MarkdownCodeBlockTitleContent({
  fenceTitle,
  language,
  theme,
}: {
  fenceTitle: string | null;
  language: string;
  theme: "light" | "dark";
}) {
  if (fenceTitle) {
    return (
      <>
        <PierreEntryIcon pathValue={fenceTitle} kind="file" theme={theme} className="size-3.5" />
        <span className="truncate">{fenceTitle}</span>
      </>
    );
  }

  const fileName = syntheticFileNameForLanguageId(language);
  if (!hasSpecificPierreIconForFileName(fileName)) {
    return <span className="truncate">{language}</span>;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex shrink-0 rounded-sm" aria-label={`Language: ${language}`} />
        }
      >
        <PierreEntryIcon pathValue={fileName} kind="file" theme={theme} className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">{language}</TooltipPopup>
    </Tooltip>
  );
}

function MarkdownCodeBlock({
  code,
  language,
  fenceTitle,
  theme,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(readInitialWordWrapSetting);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrapLabel = wrapped ? "Disable line wrap" : "Wrap lines";
  const copyLabel = copied ? "Copied" : "Copy code";

  const handleCopy = useCallback(() => {
    if (typeof navigator === "undefined" || navigator.clipboard == null) {
      return;
    }
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        if (copiedTimerRef.current != null) {
          clearTimeout(copiedTimerRef.current);
        }
        setCopied(true);
        copiedTimerRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 1200);
      })
      .catch((cause) => {
        reportMarkdownActionFailure(
          {
            operation: "copy-code-block",
            language,
            ...(fenceTitle ? { fenceTitle } : {}),
          },
          cause,
        );
      });
  }, [code, fenceTitle, language]);

  useEffect(
    () => () => {
      if (copiedTimerRef.current != null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    },
    [],
  );

  return (
    <div
      className="chat-markdown-codeblock border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div className="chat-markdown-codeblock-header select-none">
        <span className="chat-markdown-codeblock-title">
          <MarkdownCodeBlockTitleContent
            fenceTitle={fenceTitle}
            language={language}
            theme={theme}
          />
        </span>
        <span
          className="flex items-center gap-0.5 max-md:gap-4 pointer-coarse:gap-4"
          role="toolbar"
          aria-label="Code block actions"
        >
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="chat-markdown-chrome-action"
                  aria-pressed={wrapped}
                  data-timeline-disclosure
                  onClick={() => setWrapped((value) => !value)}
                  aria-label={wrapLabel}
                />
              }
            >
              <WrapTextIcon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">{wrapLabel}</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="chat-markdown-chrome-action"
                  onClick={handleCopy}
                  aria-label={copyLabel}
                />
              }
            >
              {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            </TooltipTrigger>
            <TooltipPopup side="top">{copyLabel}</TooltipPopup>
          </Tooltip>
        </span>
      </div>
      {children}
    </div>
  );
}

interface SuspenseShikiCodeBlockProps {
  className: string | undefined;
  code: string;
  themeName: DiffThemeName;
  resolvedTheme: "light" | "dark";
  isStreaming: boolean;
}

// Match the actual painted code-block surface (`dark:bg-input/32` ≈ `#1a1a1c`,
// padded to `#26262a`) so `adjustShikiHtmlContrast` lifts comments and muted
// punctuation well above 4.5:1 AA contrast (~5.0:1 on `#1a1a1c`).
const SHIKI_CODE_SURFACE_HEX = {
  light: "#f4f4f5",
  dark: "#26262a",
} as const;

function SuspenseShikiCodeBlock({
  className,
  code,
  themeName,
  resolvedTheme,
  isStreaming,
}: SuspenseShikiCodeBlockProps) {
  const language = extractFenceLanguage(className);
  const cacheKey = `${createHighlightCacheKey(code, language, themeName)}:${resolvedTheme}`;
  const cachedHighlightedHtml = !isStreaming ? highlightedCodeCache.get(cacheKey) : null;

  if (cachedHighlightedHtml != null) {
    return (
      <div
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: cachedHighlightedHtml }}
      />
    );
  }

  return (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      resolvedTheme={resolvedTheme}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
    />
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  resolvedTheme: "light" | "dark";
  cacheKey: string;
  isStreaming: boolean;
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  resolvedTheme,
  cacheKey,
  isStreaming,
}: UncachedShikiCodeBlockProps) {
  const effectiveCode = useThrottledStreamingCode(code, isStreaming);
  const highlighter = use(getSyntaxHighlighterPromise(language, themeName));
  const highlightedHtml = useMemo(() => {
    let rawHtml: string;
    try {
      rawHtml = highlighter.codeToHtml(effectiveCode, { lang: language, theme: themeName });
    } catch (error) {
      // Log highlighting failures for debugging while falling back to plain text
      console.warn(
        `Code highlighting failed for language "${language}", falling back to plain text.`,
        error instanceof Error ? error.message : error,
      );
      // If highlighting fails for this language, render as plain text
      rawHtml = highlighter.codeToHtml(effectiveCode, { lang: "text", theme: themeName });
    }
    return adjustShikiHtmlContrast(rawHtml, SHIKI_CODE_SURFACE_HEX[resolvedTheme]);
  }, [effectiveCode, highlighter, language, resolvedTheme, themeName]);

  useEffect(() => {
    if (!isStreaming) {
      highlightedCodeCache.set(
        cacheKey,
        highlightedHtml,
        estimateHighlightedSize(highlightedHtml, code),
      );
    }
  }, [cacheKey, code, highlightedHtml, isStreaming]);

  return (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
  );
}

interface MarkdownFileLinkProps {
  href: string;
  targetPath: string;
  iconPath: string;
  displayPath: string;
  workspaceRelativePath: string | null;
  line?: number | undefined;
  label: string;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  canRevealOnThisDevice: boolean;
  onOpen: (targetPath: string) => Promise<AtomCommandResult<unknown, unknown>>;
  inspectBeforeOpen: (path: string) => Promise<boolean>;
  onOpenImage?: (() => void) | undefined;
  onOpenInBrowser?:
    | ((panelThreadRef?: ScopedThreadRef) => Promise<AtomCommandResult<unknown, unknown>>)
    | undefined;
  /** Open a file or folder outside the workspace inside the in-app Preview tab. */
  onOpenHostInPreview?:
    | ((
        filePath: string,
        panelThreadRef?: ScopedThreadRef,
      ) => Promise<AtomCommandResult<unknown, unknown>>)
    | undefined;
  /** Open a file outside the workspace in an external browser tab via a signed host link. */
  onOpenFromHost?: ((filePath: string) => void) | undefined;
  className?: string | undefined;
}

const MARKDOWN_LINK_HREF_PATTERN = /\[[^\]]*]\((<[^>\n]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const MARKDOWN_FILE_LINK_CLASS_NAME =
  "chat-markdown-file-link relative cursor-pointer transition-colors hover:bg-accent/70 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11";

function pathParentSegments(path: string): string[] {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.slice(0, -1);
}

function buildFileLinkParentSuffixByPath(filePaths: ReadonlyArray<string>): Map<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const filePath of filePaths) {
    const pathSegments = filePath
      .replaceAll("\\", "/")
      .split("/")
      .filter((segment) => segment.length > 0);
    const basename = pathSegments[pathSegments.length - 1];
    if (!basename) continue;
    const group = groups.get(basename) ?? new Set<string>();
    group.add(filePath);
    groups.set(basename, group);
  }

  const suffixByPath = new Map<string, string>();
  for (const group of groups.values()) {
    const uniquePaths = [...group];
    if (uniquePaths.length < 2) continue;

    const parentSegmentsByPath = new Map(
      uniquePaths.map((filePath) => [filePath, pathParentSegments(filePath)]),
    );
    const minUniqueDepthByPath = new Map<string, number>();

    for (const filePath of uniquePaths) {
      const segments = parentSegmentsByPath.get(filePath) ?? [];
      let resolvedDepth = segments.length;
      for (let depth = 1; depth <= segments.length; depth += 1) {
        const candidate = segments.slice(-depth).join("/");
        const collision = uniquePaths.some((otherPath) => {
          if (otherPath === filePath) return false;
          const otherSegments = parentSegmentsByPath.get(otherPath) ?? [];
          return otherSegments.slice(-depth).join("/") === candidate;
        });
        if (!collision) {
          resolvedDepth = depth;
          break;
        }
      }
      minUniqueDepthByPath.set(filePath, resolvedDepth);
    }

    for (const filePath of uniquePaths) {
      const segments = parentSegmentsByPath.get(filePath) ?? [];
      if (segments.length === 0) continue;
      const minUniqueDepth = minUniqueDepthByPath.get(filePath) ?? 1;
      const suffixDepth = Math.min(segments.length, Math.max(minUniqueDepth, 2));
      suffixByPath.set(filePath, segments.slice(-suffixDepth).join("/"));
    }
  }

  return suffixByPath;
}

const FENCED_CODE_SEGMENT_PATTERN = /(```[\s\S]*?(?:```|$))/;
const INLINE_CODE_SPAN_PATTERN = /`([^`\n]+)`/g;

function extractInlineCodeSpans(text: string): string[] {
  const spans: string[] = [];
  const segments = text.split(FENCED_CODE_SEGMENT_PATTERN);
  for (let index = 0; index < segments.length; index += 2) {
    for (const match of (segments[index] ?? "").matchAll(INLINE_CODE_SPAN_PATTERN)) {
      const span = match[1]?.trim();
      if (span) spans.push(span);
    }
  }
  return spans;
}

function extractMarkdownLinkHrefs(text: string): string[] {
  const hrefs: string[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK_HREF_PATTERN)) {
    const href = match[1]?.trim();
    if (!href) continue;
    hrefs.push(href);
  }
  return hrefs;
}

function normalizeMarkdownLinkHrefKey(href: string): string {
  const normalizedHref = normalizeMarkdownLinkDestination(href);
  return (rewriteMarkdownFileUriHref(normalizedHref) ?? normalizedHref).replaceAll(" ", "%20");
}

const MARKDOWN_LINK_FAVICON_CLASS_NAME = "block size-full shrink-0 select-none";

/** Hosts whose favicon request already failed this session — skip straight to the globe. */
const failedFaviconHosts = new Set<string>();
/**
 * Hosts whose favicon already loaded. A remounted <img> for one of these is
 * served from the memory cache, but `loading="lazy"` and async decoding both
 * defer the first paint by a frame, which reads as a flash. Known hosts skip
 * both; only a host seen for the first time is lazy.
 */
const loadedFaviconHosts = new Set<string>();

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({ host }: { host: string }) {
  const [failedHost, setFailedHost] = useState<string | null>(null);
  const known = loadedFaviconHosts.has(host);
  return (
    <span className="chat-markdown-link-favicon" aria-hidden>
      {failedHost === host || failedFaviconHosts.has(host) ? (
        <GlobeIcon className={MARKDOWN_LINK_FAVICON_CLASS_NAME} />
      ) : (
        <img
          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
          alt=""
          loading={known ? "eager" : "lazy"}
          decoding={known ? "sync" : "async"}
          draggable={false}
          className={cn(MARKDOWN_LINK_FAVICON_CLASS_NAME, "rounded-sm")}
          onLoad={() => {
            loadedFaviconHosts.add(host);
          }}
          onError={() => {
            failedFaviconHosts.add(host);
            setFailedHost(host);
          }}
        />
      )}
    </span>
  );
});

function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  return Math.min(text.length, 1);
}

function breakableExternalLinkText(text: string): ReactNode[] {
  return Array.from(text, (character, index) => (
    <React.Fragment key={`${index}:${character}`}>
      {character}
      <wbr />
    </React.Fragment>
  ));
}

function plainHastText(node: unknown): string | null {
  if (!node || typeof node !== "object" || !("children" in node) || !Array.isArray(node.children)) {
    return null;
  }
  const parts = node.children.map((child) => {
    if (
      child &&
      typeof child === "object" &&
      "type" in child &&
      child.type === "text" &&
      "value" in child &&
      typeof child.value === "string"
    ) {
      return child.value;
    }
    return null;
  });
  return parts.every((part) => part !== null) ? parts.join("") : null;
}

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

function decodeMarkdownFragmentId(href: string): string {
  const encodedId = href.slice(1);
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return encodedId;
  }
}

function normalizeSanitizedFragmentId(id: string): string {
  let normalizedId = id;
  while (normalizedId.startsWith(SANITIZED_FRAGMENT_PREFIX)) {
    normalizedId = normalizedId.slice(SANITIZED_FRAGMENT_PREFIX.length);
  }
  return normalizedId;
}

function findMarkdownFragmentTarget(anchor: HTMLAnchorElement, href: string): HTMLElement | null {
  const decodedId = decodeMarkdownFragmentId(href);
  const normalizedId = normalizeSanitizedFragmentId(decodedId);
  const matchesFragment = (element: HTMLElement) =>
    element.id === decodedId || normalizeSanitizedFragmentId(element.id) === normalizedId;
  const markdownRoot = anchor.closest<HTMLElement>(".chat-markdown");
  if (markdownRoot) {
    const localTargets = Array.from(markdownRoot.querySelectorAll<HTMLElement>("[id]"));
    const localTarget = localTargets.find(matchesFragment);
    if (localTarget) return localTarget;
  }

  return (
    document.getElementById(decodedId) ??
    Array.from(document.querySelectorAll<HTMLElement>("[id]")).find(matchesFragment) ??
    null
  );
}

function handleMarkdownFragmentClick(event: ReactMouseEvent<HTMLAnchorElement>, href: string) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  const target = findMarkdownFragmentTarget(event.currentTarget, href);
  if (!target) return;

  event.preventDefault();
  const nextUrl = new URL(window.location.href);
  nextUrl.hash = href.slice(1);
  window.history.pushState(window.history.state, "", nextUrl);
  target.scrollIntoView({ block: "nearest" });
}

function MarkdownExternalLinkContent({
  host,
  plainText,
  children,
}: {
  host: string;
  plainText: string | null;
  children: ReactNode;
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText);
    return (
      <>
        <span className="chat-markdown-link-leading">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength))}
      </>
    );
  }

  const childNodes = Children.toArray(children);
  const firstChild = childNodes[0];

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild);
    return (
      <>
        <span className="chat-markdown-link-leading">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength))}
        {childNodes.slice(1)}
      </>
    );
  }

  return (
    <>
      <span className="chat-markdown-link-leading">
        <MarkdownLinkFavicon host={host} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  );
}

const MarkdownFileLink = memo(function MarkdownFileLink({
  href,
  targetPath,
  iconPath,
  displayPath,
  workspaceRelativePath,
  line,
  label,
  copyMarkdown,
  theme,
  threadRef,
  canRevealOnThisDevice,
  onOpen,
  inspectBeforeOpen,
  onOpenImage,
  onOpenInBrowser,
  onOpenHostInPreview,
  onOpenFromHost,
  className,
}: MarkdownFileLinkProps) {
  const panelThreadRef = useRightPanelOwnerRef(threadRef);
  const handleOpenInEditor = useCallback(() => {
    void (async () => {
      try {
        const result = await onOpen(targetPath);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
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
  }, [onOpen, targetPath]);

  const handleOpenInFilePreview = useCallback(() => {
    if (!threadRef || !workspaceRelativePath) {
      handleOpenInEditor();
      return;
    }
    useRightPanelStore
      .getState()
      .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
  }, [handleOpenInEditor, line, panelThreadRef, threadRef, workspaceRelativePath]);

  /**
   * Open the file with the application the OS has registered for it.
   *
   * This is what a click on a .docx or a ProRes .mov should do: the user asked
   * for the file, and the panel cannot draw it. Falls through to revealing it
   * if the bridge refuses, so the click still ends somewhere.
   */
  const handleOpenInDefaultApp = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.openPath) {
      handleOpenInEditor();
      return;
    }
    void bridge.openPath(iconPath).then(
      (failure) => {
        if (failure === "") return;
        // Same trap as reveal: the bridge speaks for this computer's
        // filesystem, and the workspace may not be on it. Let the panel, which
        // reads through the owning environment, answer before we claim the
        // file is missing.
        if (
          resolveLocalFileFallback({
            hasThreadRef: threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore
            .getState()
            .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: failure,
          }),
        );
      },
      (cause) => {
        reportMarkdownActionFailure(
          { operation: "open-file-in-default-app", target: iconPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [handleOpenInEditor, iconPath, line, panelThreadRef, threadRef, workspaceRelativePath]);

  const handleRevealInFileExplorer = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!canRevealOnThisDevice || !bridge) {
      handleOpenInEditor();
      return;
    }
    void bridge.revealFile(iconPath).then(
      (revealed) => {
        if (revealed) return;
        // `revealFile` answers for THIS computer's filesystem, but the
        // workspace may live somewhere else - a remote environment, WSL, or a
        // worktree - where the file is perfectly present. Reporting "the file
        // no longer exists" for that case was simply wrong, and it dead-ended
        // a click that the server-backed panel can still satisfy. Try the panel
        // before saying anything: it reads the file through the environment
        // that actually owns it.
        if (
          resolveLocalFileFallback({
            hasThreadRef: threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore
            .getState()
            .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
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
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-explorer", target: iconPath },
          cause,
        );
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
    handleOpenInEditor,
    iconPath,
    line,
    panelThreadRef,
    threadRef,
    workspaceRelativePath,
  ]);

  const handleOpenInBrowser = useCallback(() => {
    if (!onOpenInBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenInBrowser(panelThreadRef ?? threadRef);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file in browser",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file in browser",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      }
    })();
  }, [onOpenInBrowser, panelThreadRef, targetPath, threadRef]);

  const handleOpenHostInPreview = useCallback(() => {
    if (!onOpenHostInPreview) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenHostInPreview(iconPath, panelThreadRef ?? threadRef);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-host-file-in-preview", target: iconPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open in preview",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-host-file-in-preview", target: iconPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open in preview",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      }
    })();
  }, [iconPath, onOpenHostInPreview, panelThreadRef, threadRef]);

  const handleCopy = useCallback(
    (value: string, title: string) => {
      if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Failed to copy ${title.toLowerCase()}`,
            description: "Clipboard API unavailable.",
          }),
        );
        return;
      }

      void navigator.clipboard.writeText(value).then(
        () => {
          toastManager.add({
            type: "success",
            title: `${title} copied`,
            description: value,
          });
        },
        (error) => {
          reportMarkdownActionFailure(
            { operation: "copy-file-path", target: targetPath, copyTarget: title },
            error,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Failed to copy ${title.toLowerCase()}`,
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        },
      );
    },
    [targetPath],
  );

  const handleContextMenu = useCallback(
    async (event: ReactMouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      event.stopPropagation();

      const api = readLocalApi();
      if (!api) return;

      try {
        if (!(await inspectBeforeOpen(iconPath))) return;
        const clicked = await api.contextMenu.show(
          [
            ...(onOpenHostInPreview && workspaceRelativePath === null
              ? ([{ id: "open-host-in-preview", label: "Open in preview tab" }] as const)
              : []),
            { id: "open", label: "Open in editor" },
            ...(onOpenInBrowser
              ? ([{ id: "open-in-browser", label: "Open in integrated browser" }] as const)
              : []),
            ...(onOpenFromHost && workspaceRelativePath === null
              ? ([{ id: "open-from-host", label: "Open in external browser" }] as const)
              : []),
            ...(canRevealOnThisDevice && Boolean(window.desktopBridge?.openPath)
              ? ([{ id: "open-in-default-app", label: "Open in default app" }] as const)
              : []),
            ...(canRevealOnThisDevice
              ? ([
                  {
                    id: "reveal",
                    label: revealInFileExplorerLabel(navigator.platform),
                  },
                ] as const)
              : []),
            { id: "copy-relative", label: "Copy relative path" },
            { id: "copy-full", label: "Copy full path" },
          ] as const,
          { x: event.clientX, y: event.clientY },
        );

        if (clicked === "open-host-in-preview") {
          handleOpenHostInPreview();
          return;
        }
        if (clicked === "open-from-host") {
          onOpenFromHost?.(iconPath);
          return;
        }
        if (clicked === "open") {
          handleOpenInEditor();
          return;
        }
        if (clicked === "open-in-browser") {
          handleOpenInBrowser();
          return;
        }
        if (clicked === "open-in-default-app") {
          handleOpenInDefaultApp();
          return;
        }
        if (clicked === "reveal") {
          handleRevealInFileExplorer();
          return;
        }
        if (clicked === "copy-relative") {
          handleCopy(displayPath, "Relative path");
          return;
        }
        if (clicked === "copy-full") {
          handleCopy(targetPath, "Full path");
        }
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "show-file-context-menu", target: targetPath },
          cause,
        );
      }
    },
    [
      displayPath,
      handleCopy,
      handleOpenHostInPreview,
      handleOpenInBrowser,
      handleOpenInDefaultApp,
      handleOpenInEditor,
      handleRevealInFileExplorer,
      canRevealOnThisDevice,
      iconPath,
      inspectBeforeOpen,
      onOpenFromHost,
      onOpenHostInPreview,
      onOpenInBrowser,
      targetPath,
      workspaceRelativePath,
    ],
  );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={href}
            className={cn(CHAT_FILE_TAG_CHIP_CLASS_NAME, MARKDOWN_FILE_LINK_CLASS_NAME, className)}
            data-markdown-copy={copyMarkdown}
            onClick={async (event) => {
              event.preventDefault();
              event.stopPropagation();
              const action = resolveLinkedFilePrimaryAction({
                filePath: iconPath,
                workspaceRelativePath,
                hasImageAction: onOpenImage !== undefined,
                hasBrowserAction: onOpenInBrowser !== undefined,
                canRevealOnThisDevice,
                canOpenInDefaultApp:
                  canRevealOnThisDevice && Boolean(window.desktopBridge?.openPath),
                canOpenHostInPreview: onOpenHostInPreview !== undefined,
                canOpenViewerTab: canOpenFileViewerTab({
                  viewHref: href,
                  pageOrigin: window.location.origin,
                  isDesktopRuntime: window.desktopBridge !== undefined,
                }),
                canOpenHostLink: onOpenFromHost !== undefined,
              });
              // Reserve a browser tab while the tap still carries user activation.
              const viewerTab =
                action === "viewer" && !hasExecutableFileName(iconPath)
                  ? window.open("", "_blank")
                  : null;
              if (!(await inspectBeforeOpen(iconPath))) {
                viewerTab?.close();
                return;
              }
              switch (action) {
                case "image":
                  onOpenImage?.();
                  return;
                case "browser":
                  handleOpenInBrowser();
                  return;
                case "host-preview":
                  handleOpenHostInPreview();
                  return;
                case "reveal":
                  handleRevealInFileExplorer();
                  return;
                case "editor":
                  handleOpenInEditor();
                  return;
                case "default-app":
                  handleOpenInDefaultApp();
                  return;
                case "viewer":
                  if (viewerTab) {
                    viewerTab.opener = null;
                    viewerTab.location.href = href;
                  }
                  return;
                case "host-link":
                  onOpenFromHost?.(iconPath);
                  return;
                case "preview":
                  handleOpenInFilePreview();
              }
            }}
            onContextMenu={handleContextMenu}
          >
            <FileTagChipContent path={iconPath} label={label} theme={theme} selectable />
          </a>
        }
      />
      <TooltipPopup
        side="top"
        className="max-w-[min(40rem,calc(100vw-2rem))] font-mono text-[11px] leading-tight"
      >
        <div className="markdown-file-link-tooltip-scroll overflow-x-auto whitespace-nowrap">
          {displayPath}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}, areMarkdownFileLinkPropsEqual);

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.displayPath === next.displayPath &&
    previous.workspaceRelativePath === next.workspaceRelativePath &&
    previous.line === next.line &&
    previous.label === next.label &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef?.environmentId === next.threadRef?.environmentId &&
    previous.threadRef?.threadId === next.threadRef?.threadId &&
    previous.canRevealOnThisDevice === next.canRevealOnThisDevice &&
    previous.onOpen === next.onOpen &&
    previous.inspectBeforeOpen === next.inspectBeforeOpen &&
    previous.onOpenImage === next.onOpenImage &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenHostInPreview === next.onOpenHostInPreview &&
    previous.onOpenFromHost === next.onOpenFromHost &&
    previous.className === next.className
  );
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
  const markdownComponents = useMemo<Components>(() => {
    const fileLinkChip = (
      fileLinkMeta: MarkdownFileLinkMeta,
      copyMarkdown: string,
      className?: string,
    ) => {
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
          className={className}
        />
      );
    };

    return {
      span({ node, children, ...props }) {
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
      },
      p({ node, children, ...props }) {
        const withCommand =
          leadingSlashCommand !== null && node?.position?.start.offset === leadingSlashCommand.start
            ? renderLeadingSlashCommandChildren(children, leadingSlashCommand)
            : children;
        return (
          <p {...props}>
            {renderSkillInlineMarkdownChildren(withCommand, skills, sollaToolMentions)}
          </p>
        );
      },
      ol({ node, start, style, ...props }) {
        const itemCount =
          node?.children?.filter((child) => child.type === "element" && child.tagName === "li")
            .length ?? 0;
        const gutterStyle = orderedListGutterStyle(itemCount, start);
        return (
          <ol {...props} start={start} style={gutterStyle ? { ...style, ...gutterStyle } : style} />
        );
      },
      li({ node, children, ...props }) {
        const listItemStart = node?.position?.start.offset;
        const markerOffset =
          typeof listItemStart === "number" ? findTaskListMarkerOffset(text, listItemStart) : null;
        return (
          <li {...props} data-task-marker-offset={markerOffset ?? undefined}>
            {renderSkillInlineMarkdownChildren(children, skills, sollaToolMentions)}
          </li>
        );
      },
      input({ node: _node, type, checked, disabled: _disabled, ...props }) {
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
              const markerOffset = Number(
                event.currentTarget.closest("li")?.dataset.taskMarkerOffset,
              );
              if (!Number.isSafeInteger(markerOffset)) return;
              onTaskListChange({ markerOffset, checked: event.currentTarget.checked });
            }}
          />
        );
      },
      a({ node, href, children, ...props }) {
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
                if (
                  href &&
                  (faviconHost || artifactLink) &&
                  shouldOpenExternalLinkDirectly(event)
                ) {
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

        return fileLinkChip(
          fileLinkMeta,
          bareFileLinkHrefs.has(normalizedHref)
            ? normalizedHref
            : `[${fileLinkMeta.basename}](${normalizedHref})`,
          props.className,
        );
      },
      code({ node, children, className, ...props }) {
        if (node?.properties?.dataInlineCode != null) {
          const codeText = nodeToPlainText(children);
          const trimmedCodeText = codeText.trim();
          const fileLinkMeta =
            environmentId !== undefined
              ? inlineCodeFileLinkMetaByText.get(trimmedCodeText)
              : (inlineCodeFileLinkMetaByText.get(trimmedCodeText) ??
                resolveInlineCodeFileLinkMeta(codeText, cwd));
          if (fileLinkMeta) {
            return fileLinkChip(fileLinkMeta, `\`${codeText}\``);
          }
        }
        return (
          <code {...props} className={className}>
            {children}
          </code>
        );
      },
      table({ node: _node, ...props }) {
        return <MarkdownTable {...props} />;
      },
      h1({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(1, minHeadingLevel, props);
      },
      h2({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(2, minHeadingLevel, props);
      },
      h3({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(3, minHeadingLevel, props);
      },
      h4({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(4, minHeadingLevel, props);
      },
      h5({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(5, minHeadingLevel, props);
      },
      h6({ node: _node, ...props }) {
        return renderNormalizedMarkdownHeading(6, minHeadingLevel, props);
      },
      details({ node: _node, children, open: detailsOpen }) {
        return <MarkdownDetails open={detailsOpen}>{children}</MarkdownDetails>;
      },
      pre({ node, children, ...props }) {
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
      },
    };
  }, [
    cwd,
    diffThemeName,
    environmentId,
    expandedImagePreviewController,
    fileLinkParentSuffixByPath,
    inlineCodeFileLinkMetaByText,
    inspectBeforeOpen,
    isStreaming,
    lowContextWarningAction,
    bareFileLinkHrefs,
    markdownFileLinkMetaByHref,
    onTaskListChange,
    openFileFromHost,
    openInPreferredEditor,
    openExternalMarkdownLink,
    openExternalLinkInPreview,
    resolveArtifactLink,
    openMarkdownImageInFullScreen,
    openMarkdownFileInPreview,
    openMarkdownHostFileInPreview,
    preparedConnection,
    resolvedTheme,
    skills,
    sollaToolMentions,
    leadingSlashCommand,
    minHeadingLevel,
    text,
    threadRef,
    canRevealFileOnThisDevice,
  ]);

  const rehypePlugins = useChatMarkdownRehypePlugins(text);

  return (
    <div
      className={cn(
        "chat-markdown w-full min-w-0 text-sm leading-relaxed text-foreground/80",
        className,
      )}
      onCopy={handleCopy}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={markdownComponents}
        urlTransform={markdownUrlTransform}
      >
        {text}
      </ReactMarkdown>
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
