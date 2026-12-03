/**
 * References to a Solla chat, project, or environment inside a message, written
 * as a markdown link so the agent reads them as plain text:
 *
 *   [Rust ECS game engine](solla://chat/<threadId>)
 *   [Lumen dashboard](solla://project/<projectId>?environmentId=<id>)
 *   [Studio Mac](solla://environment/<environmentId>)
 *   [Release notes](solla://artifact/<artifactId>?threadId=<threadId>)
 *   [Dashboard](solla://tab/<tabId>?threadId=<threadId>)
 *
 * The link text is the title or environment name when the reference was made;
 * the URL carries the ids an agent passes to `workspace_consult`.
 * `environmentId` is present on a chat or project only when it lives on another
 * computer than the chat the message was written in.
 */
export type ComposerReferenceKind = "chat" | "project" | "environment" | "artifact" | "tab";

export interface ComposerReference {
  readonly kind: ComposerReferenceKind;
  readonly id: string;
  readonly environmentId: string | null;
  readonly threadId?: string;
}

const REFERENCE_HREF_REGEX =
  /^solla:\/\/(chat|project|environment|artifact|tab)\/([^/?#\s]+)(?:\?([^#\s]*))?$/;

/**
 * Titles become link text; a cap keeps a pasted essay of a title from turning
 * into a paragraph of markdown. The chip shows far less than this anyway.
 */
export const MAX_COMPOSER_REFERENCE_LABEL_LENGTH = 120;

export function composerReferenceHref(reference: ComposerReference): string {
  const base = `solla://${reference.kind}/${encodeURIComponent(reference.id)}`;
  if (reference.kind === "environment") return base;
  const query = [];
  if (reference.environmentId)
    query.push(`environmentId=${encodeURIComponent(reference.environmentId)}`);
  if (reference.threadId) query.push(`threadId=${encodeURIComponent(reference.threadId)}`);
  return query.length > 0 ? `${base}?${query.join("&")}` : base;
}

export function parseComposerReferenceHref(href: string): ComposerReference | null {
  const match = REFERENCE_HREF_REGEX.exec(href);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[2] ?? "");
    if (!id) return null;
    const kind = match[1] as ComposerReferenceKind;
    const search = new URLSearchParams(match[3] ?? "");
    const environmentId = kind === "environment" ? null : search.get("environmentId");
    const threadId = search.get("threadId");
    const isThreadResource = kind === "artifact" || kind === "tab";
    if (isThreadResource && !threadId) return null;
    return {
      kind,
      id,
      environmentId: environmentId || null,
      ...(isThreadResource && threadId ? { threadId } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Every `[Title](solla://…)` link in `text`, wherever it sits. Unlike the
 * composer's token grammar this does not need whitespace after the link, so
 * callers that hide or flatten links still see one the user typed against.
 */
const REFERENCE_LINK_REGEX =
  /\[((?:\\.|[^\]\\]){1,512})\]\((solla:\/\/(?:chat|project|environment|artifact|tab)\/[^)\s]+)\)/g;

export interface ComposerReferenceLinkMatch {
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly label: string;
  readonly reference: ComposerReference;
}

export function findComposerReferenceLinks(text: string): ComposerReferenceLinkMatch[] {
  if (!text.includes("](solla://")) return [];
  const matches: ComposerReferenceLinkMatch[] = [];
  for (const match of text.matchAll(REFERENCE_LINK_REGEX)) {
    const reference = parseComposerReferenceHref(match[2] ?? "");
    const label = (match[1] ?? "").replace(/\\(.)/g, "$1");
    if (!reference || label.trim().length === 0) continue;
    const start = match.index ?? 0;
    matches.push({ start, end: start + match[0].length, source: match[0], label, reference });
  }
  return matches;
}

/** `text` with each chat or project link replaced by its title, for plain-text uses. */
export function flattenComposerReferenceLinks(text: string): string {
  let result = "";
  let cursor = 0;
  for (const match of findComposerReferenceLinks(text)) {
    result += text.slice(cursor, match.start) + match.label;
    cursor = match.end;
  }
  return result + text.slice(cursor);
}

export function isComposerReferenceHref(href: string): boolean {
  return parseComposerReferenceHref(href) !== null;
}

/** One line of a title, clamped, for use as link text. */
export function composerReferenceLabel(title: string): string {
  const collapsed = title.replace(/\s+/g, " ").trim();
  const characters = Array.from(collapsed);
  if (characters.length <= MAX_COMPOSER_REFERENCE_LABEL_LENGTH) return collapsed;
  return `${characters
    .slice(0, MAX_COMPOSER_REFERENCE_LABEL_LENGTH - 1)
    .join("")
    .trimEnd()}…`;
}
