/**
 * Extract web URLs referenced in model output prose (excluding fenced code
 * blocks) so clients can display rich rounded link-preview cards.
 */

export interface ReferencedLink {
  readonly url: string;
  /** Hostname without a leading `www.`, for compact display. */
  readonly host: string;
  /** Optional markdown link text when distinct from the raw URL. */
  readonly label?: string;
}

export const DEFAULT_REFERENCED_LINK_LIMIT = 6;

const MARKDOWN_LINK_PATTERN =
  /(?<!!)\[([^\]\n]*)\]\(\s*(<https?:\/\/[^>\s\r\n]+>|https?:\/\/(?:[^\s()\r\n]|\([^\s()\r\n]*\))+)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/giu;

const BARE_URL_PATTERN = /(?<=^|[\s([<"'*_])https?:\/\/[^\s<>"'`\r\n]+/giu;

const TRAILING_PUNCTUATION_PATTERN = /[.,;:!?'"]+$/u;

/** Remove fenced code blocks (` ``` ` / ` ~~~ `) where URLs are code, not references. */
export function stripFencedCodeBlocks(text: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const opener = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === null) {
      if (opener) fence = opener;
      else kept.push(line);
    } else if (opener && opener[0] === fence[0] && opener.length >= fence.length) {
      fence = null;
    }
  }
  return kept.join("\n");
}

function trimTrailingDelimiters(raw: string): string {
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }
  let changed = true;
  while (changed && value.length > 0) {
    changed = false;
    const stripped = value.replace(TRAILING_PUNCTUATION_PATTERN, "");
    if (stripped !== value) {
      value = stripped;
      changed = true;
    }
    const last = value[value.length - 1];
    if (last === ")" || last === "]" || last === "}") {
      const opener = last === ")" ? "(" : last === "]" ? "[" : "{";
      let openCount = 0;
      let closeCount = 0;
      for (const ch of value) {
        if (ch === opener) openCount += 1;
        else if (ch === last) closeCount += 1;
      }
      if (closeCount > openCount) {
        value = value.slice(0, -1);
        changed = true;
      }
    }
  }
  return value;
}

export function normalizeWebUrl(
  raw: string,
): { readonly url: string; readonly host: string } | null {
  const cleaned = trimTrailingDelimiters(raw);
  if (cleaned.length === 0 || cleaned.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
  if (host.length === 0) return null;
  return {
    url: parsed.href,
    host,
  };
}

/**
 * Extract unique `http://` and `https://` URLs referenced in prose in order of
 * appearance. Markdown links preserve their label when it adds context beyond
 * the bare URL.
 */
export function extractReferencedLinks(
  text: string,
  limit = DEFAULT_REFERENCED_LINK_LIMIT,
): ReadonlyArray<ReferencedLink> {
  if (text.length === 0 || limit <= 0) return [];
  const prose = stripFencedCodeBlocks(text.slice(0, 200_000));
  const candidates: Array<{
    readonly index: number;
    readonly rawUrl: string;
    readonly label?: string;
  }> = [];

  for (const match of prose.matchAll(MARKDOWN_LINK_PATTERN)) {
    const rawUrl = match[2];
    if (!rawUrl || match.index === undefined) continue;
    const label = match[1]?.trim();
    candidates.push({
      index: match.index,
      rawUrl,
      ...(label ? { label } : {}),
    });
  }

  // Strip markdown link syntax before scanning for bare URLs so a markdown
  // link's destination isn't picked up twice without its label.
  const withoutMarkdownLinks = prose.replace(MARKDOWN_LINK_PATTERN, (full) =>
    " ".repeat(full.length),
  );
  // Also strip markdown image syntax `![alt](https://...)`? Keep image URLs out
  // of bare scan only if they have `!` immediately before `[`.
  for (const match of withoutMarkdownLinks.matchAll(BARE_URL_PATTERN)) {
    if (match.index === undefined) continue;
    candidates.push({
      index: match.index,
      rawUrl: match[0],
    });
  }

  candidates.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const links: ReferencedLink[] = [];
  for (const candidate of candidates) {
    const normalized = normalizeWebUrl(candidate.rawUrl);
    if (!normalized) continue;
    const dedupeKey = normalized.url.replace(/\/+$/u, "");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const cleanLabel =
      candidate.label &&
      candidate.label.length > 0 &&
      candidate.label !== normalized.url &&
      candidate.label !== candidate.rawUrl
        ? candidate.label
        : undefined;
    links.push({
      url: normalized.url,
      host: normalized.host,
      ...(cleanLabel !== undefined ? { label: cleanLabel } : {}),
    });
    if (links.length >= limit) break;
  }
  return links;
}
