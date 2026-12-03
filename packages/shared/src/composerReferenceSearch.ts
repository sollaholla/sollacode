import type { PreviewSessionSnapshot, ThreadArtifactSummary } from "@t3tools/contracts";
import type { ComposerReference } from "./composerReferences.ts";
import { redactEndpointHost } from "./endpointRedaction.ts";

/**
 * Chats, projects, and environments the composer's `@` menu offers beside files.
 *
 * Matching is on the title or label: a prefix ranks first, then a word prefix,
 * then a substring anywhere, then a space/punctuation-collapsed prefix or
 * substring so space-free `@StudioMac` queries still match `"Studio Mac"` or
 * `"Studio's Mac"`. Ties go to recency (chats/projects) or connection/locality
 * (environments).
 */

export interface ComposerReferenceChatCandidate {
  readonly environmentId: string;
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly previousTitles?: ReadonlyArray<string> | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly updatedAt?: string | undefined;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly isSideChat?: boolean | undefined;
}

export interface ComposerReferenceProjectCandidate {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly updatedAt?: string | undefined;
}

export interface ComposerReferenceEnvironmentCandidate {
  readonly id: string;
  readonly label: string;
  /** Optional secondary search terms such as platform OS ("macOS", "Windows"). */
  readonly aliases?: ReadonlyArray<string> | undefined;
  /** True when this is the environment the active chat runs in. */
  readonly isCurrent?: boolean | undefined;
  /** True when this environment is currently connected. */
  readonly isConnected?: boolean | undefined;
}

export interface ComposerReferenceMatch<T> {
  readonly candidate: T;
  /**
   * 0 title prefix, 1 word prefix, 2 substring, 3 collapsed prefix,
   * 4 collapsed substring; empty queries rank everything 0.
   */
  readonly rank: number;
}

export const COMPOSER_REFERENCE_CHAT_LIMIT = 5;
export const COMPOSER_REFERENCE_PROJECT_LIMIT = 3;
export const COMPOSER_REFERENCE_ENVIRONMENT_LIMIT = 5;

const COMPACT_STRIP_REGEX = /[^\p{L}\p{N}]+/gu;
const ALIAS_RANK_PENALTY = 5;

function matchRank(title: string, query: string): number | null {
  if (query.length === 0) return 0;
  const haystack = title.toLocaleLowerCase();
  if (haystack.startsWith(query)) return 0;
  const index = haystack.indexOf(query);
  if (index >= 0) {
    for (let at = index; at >= 0; at = haystack.indexOf(query, at + 1)) {
      if (at > 0 && !/[\p{L}\p{N}]/u.test(haystack[at - 1] ?? "")) return 1;
    }
    return 2;
  }
  // `@` triggers cannot contain spaces, so let `@StudioMac` or `@AcornPC`
  // match labels containing spaces or apostrophes like `"Studio's Mac"`.
  const compactQuery = query.replace(COMPACT_STRIP_REGEX, "");
  if (compactQuery.length === 0) return null;
  const compactHaystack = haystack.replace(COMPACT_STRIP_REGEX, "");
  if (compactHaystack.length === 0) return null;
  if (compactHaystack.startsWith(compactQuery)) return 3;
  if (compactHaystack.includes(compactQuery)) return 4;
  return null;
}

function bestMatchRank(titles: ReadonlyArray<string>, query: string): number | null {
  let best: number | null = null;
  for (let index = 0; index < titles.length; index += 1) {
    const rank = matchRank(titles[index]!, query);
    if (rank === null) continue;
    // Current title beats aliases at the same match tier.
    const weighted = index === 0 ? rank : rank + ALIAS_RANK_PENALTY;
    if (best === null || weighted < best) best = weighted;
  }
  return best;
}

function rankAndLimit<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  titles: (candidate: T) => ReadonlyArray<string>,
  compareTies: (left: T, right: T) => number,
  limit: number,
): ComposerReferenceMatch<T>[] {
  const normalized = query.trim().toLocaleLowerCase();
  const matches: ComposerReferenceMatch<T>[] = [];
  for (const candidate of candidates) {
    const rank = bestMatchRank(titles(candidate), normalized);
    if (rank !== null) matches.push({ candidate, rank });
  }
  matches.sort(
    (left, right) => left.rank - right.rank || compareTies(left.candidate, right.candidate),
  );
  return matches.slice(0, limit);
}

/**
 * Chats to offer. Leaves out the chat being written in (it can't usefully
 * point at itself), archived chats, side chats (helpers that live inside
 * another chat), and chats in projects the caller hides.
 */
export function searchComposerReferenceChats<T extends ComposerReferenceChatCandidate>(input: {
  readonly chats: ReadonlyArray<T>;
  readonly query: string;
  readonly currentThread: { readonly environmentId: string; readonly id: string } | null;
  readonly isHiddenProject: (environmentId: string, projectId: string) => boolean;
  readonly limit?: number;
}): ComposerReferenceMatch<T>[] {
  const eligible = input.chats.filter(
    (chat) =>
      !chat.archivedAt &&
      chat.isSideChat !== true &&
      !(
        input.currentThread &&
        chat.id === input.currentThread.id &&
        chat.environmentId === input.currentThread.environmentId
      ) &&
      !input.isHiddenProject(chat.environmentId, chat.projectId),
  );
  return rankAndLimit(
    eligible,
    input.query,
    (chat) => [chat.title, ...(chat.previousTitles ?? [])],
    (left, right) =>
      (right.latestUserMessageAt ?? right.updatedAt ?? "").localeCompare(
        left.latestUserMessageAt ?? left.updatedAt ?? "",
      ),
    input.limit ?? COMPOSER_REFERENCE_CHAT_LIMIT,
  );
}

export function searchComposerReferenceProjects<
  T extends ComposerReferenceProjectCandidate,
>(input: {
  readonly projects: ReadonlyArray<T>;
  readonly query: string;
  readonly limit?: number;
}): ComposerReferenceMatch<T>[] {
  return rankAndLimit(
    input.projects,
    input.query,
    (project) => [project.title],
    (left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""),
    input.limit ?? COMPOSER_REFERENCE_PROJECT_LIMIT,
  );
}

export function searchComposerReferenceEnvironments<
  T extends ComposerReferenceEnvironmentCandidate,
>(input: {
  readonly environments: ReadonlyArray<T>;
  readonly query: string;
  readonly limit?: number;
}): ComposerReferenceMatch<T>[] {
  const eligible = input.environments.filter((env) => env.label.trim().length > 0);
  return rankAndLimit(
    eligible,
    input.query,
    (env) => [env.label, ...(env.aliases ?? [])],
    (left, right) =>
      Number(right.isConnected === true) - Number(left.isConnected === true) ||
      Number(right.isCurrent === true) - Number(left.isCurrent === true) ||
      left.label.localeCompare(right.label),
    input.limit ?? COMPOSER_REFERENCE_ENVIRONMENT_LIMIT,
  );
}

/**
 * A query that reads as a path (`src/`, `main.ts`) is after a file, so files
 * lead the menu; anything else leads with references.
 */
export function composerQueryLooksLikePath(query: string): boolean {
  return /[/\\.]/.test(query);
}

export interface ComposerResourceMentionItem {
  readonly id: string;
  readonly type: "artifact" | "tab";
  readonly label: string;
  readonly description: string;
  readonly reference: ComposerReference;
}

export function searchComposerResources(input: {
  readonly query: string;
  readonly artifacts: ReadonlyArray<ThreadArtifactSummary>;
  readonly tabs: ReadonlyArray<PreviewSessionSnapshot>;
}) {
  const artifacts = input.artifacts.flatMap(({ artifact }): ComposerResourceMentionItem[] =>
    artifact.archivedAt === null
      ? [
          {
            id: `artifact:${artifact.artifactId}`,
            type: "artifact",
            label: artifact.title,
            description: "Artifact",
            reference: {
              kind: "artifact",
              id: artifact.artifactId,
              environmentId: null,
              threadId: artifact.threadId,
            },
          },
        ]
      : [],
  );
  const tabs = input.tabs.flatMap((tab): ComposerResourceMentionItem[] => {
    if (tab.simulator) return [];
    const title = tab.navStatus._tag === "Idle" ? "" : tab.navStatus.title.trim();
    const url = tab.navStatus._tag === "Idle" ? "" : tab.navStatus.url;
    return [
      {
        id: `tab:${tab.tabId}`,
        type: "tab",
        label: title && !isSensitiveTabTitle(title, url) ? title : "Browser tab",
        description: "Browser tab",
        reference: {
          kind: "tab",
          id: tab.tabId,
          environmentId: null,
          threadId: tab.threadId,
        },
      },
    ];
  });
  const rank = (items: ReadonlyArray<ComposerResourceMentionItem>) =>
    rankAndLimit(
      items,
      input.query,
      (item) => [item.label, item.description],
      () => 0,
      5,
    ).map(({ candidate, rank }) => ({ item: candidate, rank }));
  return { artifacts: rank(artifacts), tabs: rank(tabs) };
}

function isSensitiveTabTitle(title: string, pageUrl: string): boolean {
  try {
    const hostname = new URL(pageUrl).hostname;
    const privateHost =
      !hostname.includes(".") ||
      /\.(?:local|internal|lan|ts\.net)$/i.test(hostname) ||
      redactEndpointHost(hostname) !== hostname;
    if (hostname && privateHost && title.toLowerCase().includes(hostname.toLowerCase()))
      return true;
  } catch {
    // An unavailable URL does not prevent matching the tab by its title.
  }
  return /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b)/i.test(title);
}

/**
 * Orders reference sections (chats, projects, environments) beside files.
 * Path-shaped queries lead with files; empty queries keep the stable default
 * order; non-empty queries promote whichever reference section matched best so
 * pressing Tab/Enter on `@StudioMac` picks the environment immediately.
 */
export function orderComposerMentionItems<T>(input: {
  readonly query: string;
  readonly chats: ReadonlyArray<{ readonly item: T; readonly rank: number }>;
  readonly projects: ReadonlyArray<{ readonly item: T; readonly rank: number }>;
  readonly environments: ReadonlyArray<{ readonly item: T; readonly rank: number }>;
  readonly files: ReadonlyArray<T>;
  readonly artifacts?: ReadonlyArray<{ readonly item: T; readonly rank: number }>;
  readonly tabs?: ReadonlyArray<{ readonly item: T; readonly rank: number }>;
}): T[] {
  const sections = [
    { order: 0, entries: input.artifacts ?? [] },
    { order: 1, entries: input.tabs ?? [] },
    { order: 2, entries: input.chats },
    { order: 3, entries: input.projects },
    { order: 4, entries: input.environments },
  ].filter((section) => section.entries.length > 0);

  if (input.query.trim().length > 0) {
    sections.sort(
      (left, right) =>
        (left.entries[0]?.rank ?? Number.POSITIVE_INFINITY) -
          (right.entries[0]?.rank ?? Number.POSITIVE_INFINITY) || left.order - right.order,
    );
  }

  const referenceItems = sections.flatMap((section) => section.entries.map((entry) => entry.item));
  return composerQueryLooksLikePath(input.query)
    ? [...input.files, ...referenceItems]
    : [...referenceItems, ...input.files];
}

export function formatEnvironmentPlatformOs(
  os: "darwin" | "linux" | "windows" | "unknown" | null | undefined,
): string | null {
  switch (os) {
    case "darwin":
      return "macOS";
    case "windows":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return null;
  }
}

/** Privacy-safe subtitle/tooltip line for an environment (never renders IPs or hosts). */
export function formatEnvironmentReferenceDetail(input: {
  readonly isCurrent: boolean;
  readonly platformOs?: "darwin" | "linux" | "windows" | "unknown" | null | undefined;
  readonly phase?:
    | "available"
    | "offline"
    | "connecting"
    | "reconnecting"
    | "connected"
    | "error"
    | null
    | undefined;
}): string {
  const parts: string[] = [];
  if (input.isCurrent) {
    parts.push("This computer");
  }
  const os = formatEnvironmentPlatformOs(input.platformOs);
  if (os) {
    parts.push(os);
  }
  if (!input.isCurrent) {
    switch (input.phase) {
      case "connected":
        parts.push("Connected");
        break;
      case "connecting":
      case "reconnecting":
        parts.push("Connecting…");
        break;
      case "offline":
        parts.push("Offline");
        break;
      case "error":
        parts.push("Unavailable");
        break;
      case "available":
        parts.push("Available");
        break;
      default:
        break;
    }
  }
  return parts.length > 0 ? parts.join(" · ") : "Environment";
}
