const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRIVATE_HOST_SUFFIX_RE = /\.(?:ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)$/i;
const SCP_LIKE_AUTHORITY_RE = /^[^/\s]+@([^:/\s]+):/;
// Left-anchored and dot-disjoint domain labels keep scanning strictly O(n) on
// arbitrarily long non-matching inputs (no quadratic backtracking).
const INLINE_EMAIL_PATTERN = String.raw`(?<![^\s@<>()[\],;:"':])[^\s@<>()[\],;:"':]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+`;
const INLINE_IPV4_PATTERN = String.raw`\b(?:\d{1,3}\.){3}\d{1,3}\b`;
const INLINE_IPV6_ZONE_PATTERN = String.raw`(?:%[0-9a-z_-]+(?:\.[0-9a-z_-]+)*)?`;
const IPV4_TAIL_PATTERN = String.raw`(?:\d{1,3}\.){3}\d{1,3}`;
const IPV6_FULL_EIGHT_GROUP_PATTERN = String.raw`(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}`;
const IPV6_FULL_IPV4_MAPPED_PATTERN = String.raw`(?:[0-9a-f]{1,4}:){6}${IPV4_TAIL_PATTERN}`;
const IPV6_HEAD_PATTERN = String.raw`(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN}|(?:[0-9a-f]{1,4}:){1,5}:(?:[0-9a-f]{1,4}:){0,4}${IPV4_TAIL_PATTERN}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5}|(?:[0-9a-f]{1,4}:){1,7}:)`;
const IPV6_LEADING_DOUBLE_COLON_PATTERN = String.raw`::(?:(?:[0-9a-f]{1,4}:){0,5}${IPV4_TAIL_PATTERN}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})`;
const INLINE_IPV6_CORE_PATTERN = String.raw`(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN}|::)${INLINE_IPV6_ZONE_PATTERN}`;
const INLINE_IPV6_LABEL_LOOKBEHIND = String.raw`(?<=(?:[^0-9a-f:\s][0-9a-f]{0,31}|[0-9a-f]{5,32}):)`;
const INLINE_IPV6_WORD_LABEL_LOOKBEHIND = String.raw`(?<=(?:^|[^0-9a-z_:])[0-9a-z][0-9a-z_-]{0,31}:)`;
const INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND = String.raw`(?<=(?:^|[^0-9a-z_:])[0-9a-z_-]{1,32}:)`;
const INLINE_IPV6_TRAILING_BOUNDARY = String.raw`(?![0-9a-z_:]|\.\d)`;
const INLINE_IPV6_PATTERN = String.raw`(?:\[${INLINE_IPV6_CORE_PATTERN}\]|(?:(?<![0-9a-z_])(?<!:)|${INLINE_IPV6_LABEL_LOOKBEHIND})(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_WORD_LABEL_LOOKBEHIND}(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND}${IPV6_LEADING_DOUBLE_COLON_PATTERN}${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY})`;
const INLINE_PRIVATE_HOST_PATTERN = String.raw`(?<![a-z0-9.-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)(?![a-z0-9-])`;
const INLINE_SENSITIVE_TOKEN_RE = new RegExp(
  `(?:${INLINE_EMAIL_PATTERN}|${INLINE_IPV6_PATTERN}|${INLINE_IPV4_PATTERN}|${INLINE_PRIVATE_HOST_PATTERN})`,
  "giu",
);
const STRICT_EMAIL_RE = /^[^\s@<>()[\],;:"':]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;

export interface InlineSensitiveSegment {
  readonly text: string;
  readonly sensitive: boolean;
}

/**
 * Splits prose into plain and sensitive spans (emails, IPv4/IPv6 addresses, and
 * private hostnames such as `.local` or `.ts.net`) so UI surfaces can redact
 * sensitive tokens consistently.
 */
export function extractInlineSensitiveSegments(
  value: string,
): ReadonlyArray<InlineSensitiveSegment> {
  if (value.length === 0) return [];
  const segments: Array<InlineSensitiveSegment> = [];
  let cursor = 0;
  for (const match of value.matchAll(INLINE_SENSITIVE_TOKEN_RE)) {
    const start = match.index;
    let token = match[0];
    if (token.includes("@") && !token.startsWith("[")) {
      const trimmed = token.replace(/[.,;!?]+$/u, "");
      if (!STRICT_EMAIL_RE.test(trimmed)) {
        continue;
      }
      token = trimmed;
    }
    if (start > cursor) {
      segments.push({ text: value.slice(cursor, start), sensitive: false });
    }
    segments.push({ text: token, sensitive: true });
    cursor = start + token.length;
  }
  if (cursor < value.length) {
    segments.push({ text: value.slice(cursor), sensitive: false });
  }
  return segments;
}

/** Returns true if `value` contains any inline email, IP address, or private host. */
export function containsInlineSensitiveText(value: string | null | undefined): boolean {
  if (!value) return false;
  return extractInlineSensitiveSegments(value).some((segment) => segment.sensitive);
}

/** Replaces inline emails, IPs, and private hosts with deterministic redacted placeholders. */
export function redactSensitiveTextInline(value: string): string {
  const segments = extractInlineSensitiveSegments(value);
  if (segments.length === 0 || !segments.some((segment) => segment.sensitive)) {
    return value;
  }
  return segments
    .map((segment) =>
      segment.sensitive ? formatRedactedSensitivePlaceholder(segment.text) : segment.text,
    )
    .join("");
}

/**
 * Returns true when a remote repository URL may expose a private host, IP
 * address, email-like credential, or SSH authority that should be redacted on
 * screen until explicitly revealed.
 */
export function isSensitiveRemoteUrl(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return false;
  if (SCP_LIKE_AUTHORITY_RE.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return true;
    }
    if (parsed.protocol === "ssh:") {
      return true;
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      host === "localhost" ||
      !host.includes(".") ||
      host.includes(":") ||
      IPV4_HOSTNAME_RE.test(host) ||
      PRIVATE_HOST_SUFFIX_RE.test(host)
    ) {
      return true;
    }
    return false;
  } catch {
    return (
      trimmed.includes("@") ||
      /^localhost(?:[:/]|$)/i.test(trimmed) ||
      containsInlineSensitiveText(trimmed)
    );
  }
}

/**
 * Resolves how a clone confirmation card displays a repository title and remote
 * URL across Web and Mobile without leaking private hosts, IPs, emails, or SSH
 * authorities in plain text.
 */
export function resolveRemoteProjectDisplayPresentation(input: {
  readonly title: string | null | undefined;
  readonly remoteUrl: string | null | undefined;
}): {
  readonly title: string;
  readonly redactTitle: boolean;
  readonly remoteUrl: string;
  readonly redactRemoteUrl: boolean;
} {
  const remoteUrl = input.remoteUrl?.trim() ?? "";
  const rawTitle = input.title?.trim() ?? "";
  const redactRemoteUrl = isSensitiveRemoteUrl(remoteUrl);
  const title =
    rawTitle.length > 0 && rawTitle === remoteUrl && redactRemoteUrl ? "Git repository" : rawTitle;
  const redactTitle = isSensitiveRemoteUrl(title);
  return {
    title,
    redactTitle,
    remoteUrl,
    redactRemoteUrl,
  };
}

/**
 * Deterministically masks sensitive strings (IP addresses, private hosts, email
 * addresses) so their visual shape stays legible without leaking real values
 * until the user explicitly confirms reveal.
 */
export function formatRedactedSensitivePlaceholder(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  let state = 0x811c9dc5;
  for (let index = 0; index < trimmed.length; index += 1) {
    state ^= trimmed.charCodeAt(index);
    state = Math.imul(state, 0x01000193);
  }

  const nextChar = () => {
    state = Math.imul(state ^ (state >>> 13), 0x85ebca6b);
    state = Math.imul(state ^ (state >>> 16), 0xc2b2ae35);
    return REDACTED_TEXT_ALPHABET[Math.abs(state) % REDACTED_TEXT_ALPHABET.length] ?? "x";
  };

  return Array.from(trimmed, (char) => {
    if (
      char === "@" ||
      char === "." ||
      char === "-" ||
      char === "_" ||
      char === ":" ||
      char === "/"
    ) {
      return char;
    }
    return nextChar();
  }).join("");
}
