import { REDACTED_HOST } from "./endpointRedaction.ts";
import {
  INLINE_IPV6_ZONE_PATTERN,
  isUnicodeProseStop,
  PCT_EMAIL_DELIM_HEX,
  PCT_HOST_DELIM_HEX,
  scanSensitiveEndpointSpans,
  SCP_LIKE_AUTHORITY_RE,
  SIGNED_ASSET_PATH_RE,
  UNICODE_PROSE_STOP_CLASS,
  type SensitiveEndpointSpan,
} from "./sensitiveEndpointScanner.ts";

export type { SensitiveEndpointSpan };

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRIVATE_HOST_SUFFIX_RE =
  /\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)$/i;

const PCT_EMAIL_DELIM_ESCAPE = String.raw`%(?:25)?${PCT_EMAIL_DELIM_HEX}`;
const PCT_HOST_DELIM_ESCAPE = String.raw`%(?:25)?${PCT_HOST_DELIM_HEX}`;
const NOT_INSIDE_PCT_ESCAPE = String.raw`(?<!%)(?<!%[0-9a-f])(?<!%25)(?<!%25[0-9a-f])`;
const PCT_HOST_DELIM_LOOKBEHIND = String.raw`(?<=${PCT_HOST_DELIM_ESCAPE}_{0,2})`;

// Left-anchored and dot-disjoint patterns keep scanning strictly O(n) on
// arbitrarily long non-matching inputs (no quadratic backtracking).
const EMAIL_LOCAL_EXCLUDED = String.raw`\s@<>()[\],;:"':/?=&#*~{}|\x60${UNICODE_PROSE_STOP_CLASS}`;
const EMAIL_LOCAL_ATOM = String.raw`(?:[^${EMAIL_LOCAL_EXCLUDED}%]|%(?!(?:25)?${PCT_EMAIL_DELIM_HEX}))`;
const INLINE_EMAIL_PATTERN = String.raw`(?:(?<![^${EMAIL_LOCAL_EXCLUDED}%])${NOT_INSIDE_PCT_ESCAPE}|(?<=${PCT_EMAIL_DELIM_ESCAPE}))${EMAIL_LOCAL_ATOM}+(?:@|%(?:25)?40)[a-z0-9-]+(?:\.[a-z0-9-]+)+`;
const STRICT_EMAIL_RE = new RegExp(
  String.raw`^${EMAIL_LOCAL_ATOM}+(?:@|%(?:25)?40)[a-z0-9-]+(?:\.[a-z0-9-]+)+$`,
  "iu",
);

const INLINE_IPV4_PATTERN = String.raw`(?:(?<![a-z0-9.])(?<![a-z0-9]_{1,2})${NOT_INSIDE_PCT_ESCAPE}|${PCT_HOST_DELIM_LOOKBEHIND})(?:\d{1,3}\.){3}\d{1,3}(?![a-z0-9]|_{1,2}[a-z0-9]|\.\d)`;
const IPV4_TAIL_PATTERN = String.raw`(?:\d{1,3}\.){3}\d{1,3}`;
const IPV6_FULL_EIGHT_GROUP_PATTERN = String.raw`(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}`;
const IPV6_FULL_IPV4_MAPPED_PATTERN = String.raw`(?:[0-9a-f]{1,4}:){6}${IPV4_TAIL_PATTERN}`;
const IPV6_HEAD_PATTERN = String.raw`(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN}|(?:[0-9a-f]{1,4}:){1,5}:(?:[0-9a-f]{1,4}:){0,4}${IPV4_TAIL_PATTERN}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5}|(?:[0-9a-f]{1,4}:){1,7}:)`;
const IPV6_LEADING_DOUBLE_COLON_PATTERN = String.raw`::(?:(?:[0-9a-f]{1,4}:){0,5}${IPV4_TAIL_PATTERN}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})`;
const INLINE_IPV6_CORE_PATTERN = String.raw`(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN}|::)${INLINE_IPV6_ZONE_PATTERN}`;
const INLINE_IPV6_LABEL_LOOKBEHIND = String.raw`(?<=(?:[^0-9a-f:\s][0-9a-f]{0,31}|[0-9a-f]{5,32}):)`;
const INLINE_IPV6_WORD_LABEL_LOOKBEHIND = String.raw`(?<=(?:^|[^0-9a-z_:])[0-9a-z][0-9a-z_-]{0,31}:)`;
const INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND = String.raw`(?<=(?:^|[^0-9a-z_:])[0-9a-z_-]{1,32}:)`;
const INLINE_IPV6_TRAILING_BOUNDARY = String.raw`(?![0-9a-z:]|_{1,2}[0-9a-z]|\.\d)`;
const INLINE_IPV6_PATTERN = String.raw`(?:\[${INLINE_IPV6_CORE_PATTERN}\]|(?:(?<![0-9a-z:])(?<![0-9a-z]_{1,2})${NOT_INSIDE_PCT_ESCAPE}|${PCT_HOST_DELIM_LOOKBEHIND}|${INLINE_IPV6_LABEL_LOOKBEHIND})(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_WORD_LABEL_LOOKBEHIND}(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND}${IPV6_LEADING_DOUBLE_COLON_PATTERN}${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY})`;
const INLINE_PRIVATE_HOST_PATTERN = String.raw`(?:(?<![a-z0-9.-])(?<![a-z0-9]_{1,2})${NOT_INSIDE_PCT_ESCAPE}|${PCT_HOST_DELIM_LOOKBEHIND})[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)(?![a-z0-9-]|_{1,2}[a-z0-9]|\.[a-z0-9])`;
const INLINE_SENSITIVE_TOKEN_RE = new RegExp(
  `(?:${INLINE_EMAIL_PATTERN}|${INLINE_IPV6_PATTERN}|${INLINE_IPV4_PATTERN}|${INLINE_PRIVATE_HOST_PATTERN})`,
  "giu",
);

/**
 * Finds all sensitive endpoint spans inside arbitrary prose or Markdown:
 * - any `scheme://...` URL (raw, percent-encoded, or partially-encoded) carrying
 *   credentials, private/localhost/IP hosts, malformed authorities, or signed `/api/assets/` segments;
 * - protocol-relative redirect values (`=//...`, `=%2F%2F...`);
 * - SCP-like SSH authorities (`user@host:path` and `user@[ipv6]:path`);
 * - host-relative signed asset paths (raw or percent-encoded).
 */
export function findSensitiveEndpointSpans(text: string): ReadonlyArray<SensitiveEndpointSpan> {
  return scanSensitiveEndpointSpans(text, isSensitiveRemoteUrl);
}

function mayContainInlineSensitiveToken(value: string): boolean {
  if (value.includes(".") || value.includes("@") || value.includes("%")) return true;
  const firstColon = value.indexOf(":");
  return firstColon !== -1 && value.indexOf(":", firstColon + 1) !== -1;
}

function redactInlineTokensOnly(
  value: string,
  replaceToken: (token: string) => string = formatRedactedSensitivePlaceholder,
): string {
  if (!mayContainInlineSensitiveToken(value)) {
    return value;
  }
  const segments = extractInlineSensitiveSegments(value);
  if (segments.length === 0 || !segments.some((segment) => segment.sensitive)) {
    return value;
  }
  return segments
    .map((segment) => (segment.sensitive ? replaceToken(segment.text) : segment.text))
    .join("");
}

/** Replaces sensitive URLs, SCP authorities, signed asset tokens, and path-embedded PII inline. */
export function redactSensitiveEndpoints(
  text: string,
  options?: { readonly redactPathPii?: boolean },
): string {
  const spans = findSensitiveEndpointSpans(text);
  if (spans.length === 0) return text;
  const redactPathPii = options?.redactPathPii ?? true;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) out += text.slice(cursor, span.start);
    out += redactPathPii
      ? redactInlineTokensOnly(span.replacement, () => REDACTED_HOST)
      : span.replacement;
    cursor = span.end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

export interface InlineSensitiveSegment {
  readonly text: string;
  readonly sensitive: boolean;
}

/**
 * Fast-path precheck shared by callers (e.g. search snippet builder) to avoid
 * duplicating character-presence guards that can drift from endpoint/inline scanners.
 */
export function mayContainSensitiveText(value: string): boolean {
  return (
    value.includes("@") ||
    value.includes(":") ||
    value.includes(".") ||
    value.includes("%") ||
    value.includes("//") ||
    SIGNED_ASSET_PATH_RE.test(value)
  );
}

/**
 * Returns true if a sensitive inline token represents an email address (plain `@`,
 * `%40`, or double-encoded `%2540`) rather than an IPv6 address with a `%40*` zone ID.
 */
export function isInlineEmailToken(token: string): boolean {
  if (token.startsWith("[") || token.includes(":")) return false;
  return token.includes("@") || /%(?:25)?40/iu.test(token);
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
  if (!mayContainInlineSensitiveToken(value)) {
    return [{ text: value, sensitive: false }];
  }
  const segments: Array<InlineSensitiveSegment> = [];
  let cursor = 0;
  for (const match of value.matchAll(INLINE_SENSITIVE_TOKEN_RE)) {
    let start = match.index;
    let token = match[0];
    if (isInlineEmailToken(token)) {
      let trimmed = token.replace(/[.,;!?]+$/u, "");
      // Preserve Markdown `_..._` emphasis wrapping an email (e.g. `_alice@example.com_`)
      // while still redacting unpaired leading-underscore emails like `_svc@example.com`.
      if (trimmed.startsWith("_")) {
        let leadU = 0;
        while (leadU < trimmed.length && trimmed[leadU] === "_") {
          leadU += 1;
        }
        let trailU = 0;
        const afterEmail = start + trimmed.length;
        while (
          trailU < leadU &&
          afterEmail + trailU < value.length &&
          value[afterEmail + trailU] === "_"
        ) {
          trailU += 1;
        }
        if (trailU > 0) {
          start += trailU;
          trimmed = trimmed.slice(trailU);
        }
      }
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

/**
 * Replaces sensitive URLs (credentials, private hosts, query tokens, SCP remotes,
 * signed asset tokens) and inline emails, IPs, and private hosts with redacted forms.
 */
export function redactSensitiveTextInline(value: string): string {
  const withEndpointsRedacted = redactSensitiveEndpoints(value, { redactPathPii: false });
  return redactInlineTokensOnly(withEndpointsRedacted);
}

/**
 * Returns true when a remote repository URL may expose a private host, IP
 * address, email-like credential, or SSH authority that should be redacted on
 * screen until explicitly revealed.
 */
export function isSensitiveRemoteUrl(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return false;
  let leadStart = 0;
  while (leadStart < trimmed.length && isUnicodeProseStop(trimmed.charCodeAt(leadStart))) {
    leadStart += 1;
  }
  const unquoted = leadStart > 0 ? trimmed.slice(leadStart).trimStart() : trimmed;
  if (unquoted.length === 0) return false;
  if (SCP_LIKE_AUTHORITY_RE.test(unquoted)) {
    return true;
  }
  let parseTarget = unquoted;
  const schemeIdx = parseTarget.indexOf("://");
  if (schemeIdx !== -1) {
    const afterScheme = schemeIdx + 3;
    let hasPathQueryOrHash = false;
    let firstUnicodeStop = -1;
    for (let i = afterScheme; i < parseTarget.length; i += 1) {
      const ch = parseTarget[i];
      if (ch === "/" || ch === "?" || ch === "#") {
        hasPathQueryOrHash = true;
        break;
      }
      if (firstUnicodeStop === -1 && isUnicodeProseStop(parseTarget.charCodeAt(i))) {
        firstUnicodeStop = i;
      }
    }
    if (firstUnicodeStop !== -1) {
      parseTarget = parseTarget.slice(0, firstUnicodeStop);
    }
    if (!hasPathQueryOrHash) {
      parseTarget = parseTarget.replace(/[._*~}|^]+$/u, "");
    }
  }
  try {
    const parsed = new URL(parseTarget);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return true;
    }
    if (parsed.protocol === "ssh:") {
      return true;
    }
    const host = parsed.hostname
      .replace(/^\[|\]$/g, "")
      .replace(/[._*~}|^]+$/u, "")
      .toLowerCase();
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
      /^[a-z][a-z0-9+.-]*:\/\/\S/iu.test(unquoted) ||
      unquoted.includes("@") ||
      /^localhost(?:[:/]|$)/i.test(unquoted) ||
      containsInlineSensitiveText(unquoted)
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
