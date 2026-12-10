import type { ScopedThreadRef, ServerProviderSkill } from "@t3tools/contracts";
import React, {
  Children,
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { Options as ReactMarkdownOptions } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { getClientSettings } from "../../hooks/useSettings";
import { findLowContextWarningMatches } from "../../lib/lowContextWarning";
import {
  MARKDOWN_FILE_LINK_HREF_PROTOCOLS,
  normalizeMarkdownLinkDestination,
  rewriteMarkdownFileUriHref,
} from "../../markdown-links";
import { remarkNormalizeListItemIndentation } from "../../markdown-list-indentation";
import type { LeadingProviderSlashCommand } from "../../providerSlashCommands";
import { ProviderSlashCommandLink } from "../chat/ProviderSlashCommandLink";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export const EMPTY_MARKDOWN_SKILLS: ReadonlyArray<
  Pick<ServerProviderSkill, "name" | "displayName">
> = [];

/** The same thread reference, by value: a fresh object with the same ids is the same ref. */
export function useStableScopedThreadRef(
  ref: ScopedThreadRef | undefined,
): ScopedThreadRef | undefined {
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
export function useStableLeadingSlashCommand(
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
export function renderLeadingSlashCommandChildren(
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
export function useStableMarkdownSkills(
  skills: ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">>,
): ReadonlyArray<Pick<ServerProviderSkill, "name" | "displayName">> {
  const key = markdownSkillsKey(skills);
  // The key is the content; the array identity is exactly what must not matter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => skills, [key]);
}

export interface MarkdownActionFailureContext {
  readonly operation: string;
  readonly target?: string;
  readonly format?: "markdown" | "csv";
  readonly language?: string;
  readonly fenceTitle?: string;
  readonly copyTarget?: string;
}

export function reportMarkdownActionFailure(
  context: MarkdownActionFailureContext,
  cause: unknown,
): void {
  console.error("[chat-markdown] action failed", context, cause);
}

export function findTaskListMarkerOffset(markdown: string, listItemStart: number): number | null {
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

export type MarkdownAstNode = {
  type?: string;
  value?: string;
  meta?: unknown;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  children?: MarkdownAstNode[];
};

export function remarkPreserveCodeMeta() {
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
export function remarkTagInlineCode() {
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

export function remarkLowContextWarnings() {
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
    // Permit only `https:` (plus scheme-less same-origin `/api/assets/` paths
    // validated by `ChatMarkdownImage`) for inline markdown images.
    src: ["https"],
  },
} satisfies Parameters<typeof rehypeSanitize>[0];

export type RemarkPlugins = NonNullable<ReactMarkdownOptions["remarkPlugins"]>;

export const CHAT_MARKDOWN_REMARK_PLUGINS: RemarkPlugins = [
  remarkGfm,
  remarkNormalizeListItemIndentation,
  remarkPreserveCodeMeta,
  remarkTagInlineCode,
];

export const CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS: RemarkPlugins = [
  remarkGfm,
  remarkNormalizeListItemIndentation,
  remarkBreaks,
  remarkPreserveCodeMeta,
  remarkTagInlineCode,
];

export type RehypePlugins = NonNullable<ReactMarkdownOptions["rehypePlugins"]>;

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

export function useChatMarkdownRehypePlugins(text: string): RehypePlugins {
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
export function findMinMarkdownHeadingLevel(markdown: string): number {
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

export function renderNormalizedMarkdownHeading(
  markdownLevel: 1 | 2 | 3 | 4 | 5 | 6,
  minHeadingLevel: number,
  props: React.HTMLAttributes<HTMLHeadingElement>,
  minSemanticHeadingLevel: 1 | 2 | 3 | 4 | 5 | 6 = 2,
) {
  const semanticLevel = Math.min(
    6,
    Math.max(minSemanticHeadingLevel, markdownLevel - minHeadingLevel + minSemanticHeadingLevel),
  );
  const headingProps = { ...props, "data-md-heading": String(markdownLevel) };
  switch (semanticLevel) {
    case 1:
      return <h1 {...headingProps} />;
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

export function LowContextWarningAction({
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

export function nodeToPlainText(node: ReactNode): string {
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

export function extractCodeBlock(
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

export function plainHastText(node: unknown): string | null {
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

export function readInitialWordWrapSetting(): boolean {
  return getClientSettings().wordWrap;
}

const MARKDOWN_LINK_HREF_PATTERN = /\[[^\]]*]\((<[^>\n]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
const FENCED_CODE_SEGMENT_PATTERN = /(```[\s\S]*?(?:```|$))/;
const INLINE_CODE_SPAN_PATTERN = /`([^`\n]+)`/g;

function pathParentSegments(path: string): string[] {
  const normalized = path.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.slice(0, -1);
}

export function buildFileLinkParentSuffixByPath(
  filePaths: ReadonlyArray<string>,
): Map<string, string> {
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

export function extractInlineCodeSpans(text: string): string[] {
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

export function extractMarkdownLinkHrefs(text: string): string[] {
  const hrefs: string[] = [];
  for (const match of text.matchAll(MARKDOWN_LINK_HREF_PATTERN)) {
    const href = match[1]?.trim();
    if (!href) continue;
    hrefs.push(href);
  }
  return hrefs;
}

export function normalizeMarkdownLinkHrefKey(href: string): string {
  const normalizedHref = normalizeMarkdownLinkDestination(href);
  return (rewriteMarkdownFileUriHref(normalizedHref) ?? normalizedHref).replaceAll(" ", "%20");
}
