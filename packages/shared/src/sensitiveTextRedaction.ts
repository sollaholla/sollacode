import { REDACTED_HOST, redactEndpointHost } from "./endpointRedaction.ts";

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRIVATE_HOST_SUFFIX_RE =
  /\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)$/i;
const UNICODE_PROSE_STOP_CLASS = "«»–—‘’“”、。〈〉《》「」『』【】！（），：；？";
// Left-anchored and dot-disjoint domain labels keep scanning strictly O(n) on
// arbitrarily long non-matching inputs (no quadratic backtracking).
const EMAIL_LOCAL_EXCLUDED = String.raw`\s@<>()[\],;:"':/?=&#*~{}|\x60${UNICODE_PROSE_STOP_CLASS}`;
const INLINE_EMAIL_PATTERN = String.raw`(?<![^${EMAIL_LOCAL_EXCLUDED}])[^${EMAIL_LOCAL_EXCLUDED}]+(?:@|%(?:25)?40)[a-z0-9-]+(?:\.[a-z0-9-]+)+`;
const INLINE_IPV4_PATTERN = String.raw`(?:(?<![a-z0-9.])(?<![a-z0-9]_{1,2})(?<!%)(?<!%[0-9a-f])|(?<=%[0-9a-f]{2}_{0,2}))(?:\d{1,3}\.){3}\d{1,3}(?![a-z0-9]|_{1,2}[a-z0-9]|\.\d)`;
const INLINE_IPV6_ZONE_PATTERN = String.raw`(?:%[0-9a-z](?:[0-9a-z_-]*[0-9a-z-])?(?:\.[0-9a-z](?:[0-9a-z_-]*[0-9a-z-])?)*)?`;
const SCP_BRACKETED_IPV6_PATTERN = String.raw`\[[0-9a-f:.]+${INLINE_IPV6_ZONE_PATTERN}\]`;
const SCP_LIKE_AUTHORITY_RE = new RegExp(
  String.raw`^[^/\s@]+@(?:${SCP_BRACKETED_IPV6_PATTERN}|[^:/\s]+):`,
  "i",
);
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
const INLINE_IPV6_PATTERN = String.raw`(?:\[${INLINE_IPV6_CORE_PATTERN}\]|(?:(?<![0-9a-z:])(?<![0-9a-z]_{1,2})(?<!%)(?<!%[0-9a-f])|(?<=%[0-9a-f]{2}_{0,2})|${INLINE_IPV6_LABEL_LOOKBEHIND})(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_WORD_LABEL_LOOKBEHIND}(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND}${IPV6_LEADING_DOUBLE_COLON_PATTERN}${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY})`;
const INLINE_PRIVATE_HOST_PATTERN = String.raw`(?:(?<![a-z0-9.-])(?<![a-z0-9]_{1,2})(?<!%)(?<!%[0-9a-f])|(?<=%[0-9a-f]{2}_{0,2}))[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)(?![a-z0-9-]|_{1,2}[a-z0-9]|\.[a-z0-9])`;
const INLINE_SENSITIVE_TOKEN_RE = new RegExp(
  `(?:${INLINE_EMAIL_PATTERN}|${INLINE_IPV6_PATTERN}|${INLINE_IPV4_PATTERN}|${INLINE_PRIVATE_HOST_PATTERN})`,
  "giu",
);
const STRICT_EMAIL_RE = new RegExp(
  String.raw`^[^${EMAIL_LOCAL_EXCLUDED}]+(?:@|%(?:25)?40)[a-z0-9-]+(?:\.[a-z0-9-]+)+$`,
  "iu",
);
const ENCODED_EMAIL_DELIM_RE = /%(?:25)?(?:20|22|26|2f|3a|3b|3c|3d|3e|3f)/giu;
const SCP_USER_DELIM = String.raw`\s<>()"'\x60[\]:=,;/?&#*~{}|${UNICODE_PROSE_STOP_CLASS}`;
const SCP_USER_DELIM_CHAR_RE = new RegExp(String.raw`[${SCP_USER_DELIM}]`, "u");
const SCP_AUTHORITY_INLINE_RE = new RegExp(
  String.raw`(?<![^${SCP_USER_DELIM}])[^${SCP_USER_DELIM}@:/]+@(?:${SCP_BRACKETED_IPV6_PATTERN}|[a-z0-9._-]+):(?:[^\s<>()"'\x60[\],;&?#:${UNICODE_PROSE_STOP_CLASS}]|:(?!\/\/))+(?:[?#][^\s<>()"'\x60[\],;${UNICODE_PROSE_STOP_CLASS}]+)?`,
  "giu",
);
const SIGNED_ASSET_PATH_RE = /\/api\/assets\//iu;
const SIGNED_ASSET_SEGMENT_INLINE_RE = /(\/api\/assets\/)[^/?#]+/giu;
const HOST_RELATIVE_SIGNED_ASSET_RE = new RegExp(
  String.raw`(?:\/api\/relay\/[^/\s<>()"'\x60[\]${UNICODE_PROSE_STOP_CLASS}]+)?\/api\/assets\/[^\s<>()"'\x60[\]?#${UNICODE_PROSE_STOP_CLASS}]+(?:[?#][^\s<>()"'\x60[\]${UNICODE_PROSE_STOP_CLASS}]*)?`,
  "giu",
);
const ENCODED_SIGNED_ASSET_TRIGGER_RE = /%(?:25)?2fapi%(?:25)?2fassets%(?:25)?2f/iu;
const ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE = new RegExp(
  String.raw`(?:%(?:25)?2fapi%(?:25)?2frelay%(?:25)?2f[a-z0-9._-]+)?%(?:25)?2fapi%(?:25)?2fassets%(?:25)?2f[^\s<>()"'\x60[\]&?#${UNICODE_PROSE_STOP_CLASS}]+`,
  "giu",
);

export interface SensitiveEndpointSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function isUnicodeProseStop(code: number): boolean {
  return (
    code === 0x00ab || // «
    code === 0x00bb || // »
    code === 0x2013 || // –
    code === 0x2014 || // —
    code === 0x2018 || // ‘
    code === 0x2019 || // ’
    code === 0x201c || // “
    code === 0x201d || // ”
    code === 0x3001 || // 、
    code === 0x3002 || // 。
    (code >= 0x3008 && code <= 0x3011) || // 〈〉《》「」『』【】
    code === 0xff01 || // ！
    code === 0xff08 || // （
    code === 0xff09 || // ）
    code === 0xff0c || // ，
    code === 0xff1a || // ：
    code === 0xff1b || // ；
    code === 0xff1f // ？
  );
}

function isUrlHardStop(code: number): boolean {
  return (
    code <= 32 ||
    code === 60 || // <
    code === 62 || // >
    code === 34 || // "
    code === 39 || // '
    code === 96 || // `
    code === 0x00a0 ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x3000 ||
    code === 0xfeff ||
    isUnicodeProseStop(code)
  );
}

/**
 * Scans strictly O(n) from right after `scheme://` to find the end of a URL,
 * preserving balanced `(...)` and `[...]` inside URLs as well as unbalanced
 * brackets/parens inside userinfo before `@`, while stopping before enclosing
 * prose/Markdown delimiters (`)`, `]`).
 */
function scanSchemeUrlEnd(
  text: string,
  afterScheme: number,
  limit: number = text.length,
  stopAtOuterAmp: boolean = false,
): number {
  const len = Math.min(text.length, limit);
  let lastAt = -1;
  for (let a = afterScheme; a < len; a += 1) {
    const code = text.charCodeAt(a);
    if (
      isUrlHardStop(code) ||
      code === 47 ||
      code === 63 ||
      code === 35 ||
      (stopAtOuterAmp && code === 38)
    ) {
      break;
    }
    if (code === 64) {
      lastAt = a;
    }
  }

  let parenDepth = 0;
  let bracketDepth = 0;
  let seenQueryOrHash = false;
  let i = afterScheme;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isUrlHardStop(code)) break;
    if (stopAtOuterAmp && !seenQueryOrHash && code === 38) break;
    if (code === 63 || code === 35) {
      seenQueryOrHash = true;
    }
    if (i === lastAt) {
      // Unbalanced `(` or `[` inside credentials must not swallow closing prose delimiters.
      parenDepth = 0;
      bracketDepth = 0;
      i += 1;
      continue;
    }
    if (code === 40) {
      parenDepth += 1;
    } else if (code === 41) {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else if (lastAt === -1 || i > lastAt) {
        break;
      }
    } else if (code === 91) {
      bracketDepth += 1;
    } else if (code === 93) {
      if (bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (lastAt === -1 || i > lastAt) {
        break;
      }
    }
    i += 1;
  }
  return i;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 48 && code <= 57);
}

function isSchemeContChar(code: number): boolean {
  return isAsciiAlnum(code) || code === 43 || code === 45 || code === 46; // + - .
}

function isHexDigit(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

/**
 * Finds the leftmost valid RFC 3986 scheme start within `[walkStart, colonIdx)`.
 * Treats a preceding `%XX` or double-encoded `%25XX` escape (such as `%3D` `=`,
 * `%2F` `/`, `%253D`) as a delimiter boundary so nested encoded URLs like
 * `%3Dhttps%253A%252F%252F10.0.0.1` or `%2Fhttp://10.0.0.1` still resolve cleanly.
 */
function findSchemeStartInRange(text: string, walkStart: number, colonIdx: number): number {
  let effectiveStart = walkStart;
  if (effectiveStart > 0 && text.charCodeAt(effectiveStart - 1) === 37) {
    if (
      effectiveStart + 4 < colonIdx &&
      text.charCodeAt(effectiveStart) === 50 &&
      text.charCodeAt(effectiveStart + 1) === 53 &&
      isHexDigit(text.charCodeAt(effectiveStart + 2)) &&
      isHexDigit(text.charCodeAt(effectiveStart + 3)) &&
      isAsciiAlpha(text.charCodeAt(effectiveStart + 4))
    ) {
      return effectiveStart + 4;
    }
    if (
      effectiveStart + 2 < colonIdx &&
      isHexDigit(text.charCodeAt(effectiveStart)) &&
      isHexDigit(text.charCodeAt(effectiveStart + 1)) &&
      isAsciiAlpha(text.charCodeAt(effectiveStart + 2))
    ) {
      return effectiveStart + 2;
    }
  }
  for (let s = effectiveStart; s < colonIdx; s += 1) {
    if (!isAsciiAlpha(text.charCodeAt(s))) continue;
    const prevCode = s > 0 ? text.charCodeAt(s - 1) : -1;
    if (s === 0 || !isAsciiAlnum(prevCode)) {
      return s;
    }
  }
  return -1;
}

/**
 * Strictly O(n) scheme prefix finder anchored on native `indexOf("://")` with
 * backward scan bounded by `searchFrom` (every character visited at most twice),
 * eliminating quadratic regex retries on long hyphenated/alphanumeric runs.
 */
function findNextSchemePrefix(
  text: string,
  from: number,
  limit: number,
): { readonly start: number; readonly afterScheme: number } | null {
  let searchFrom = from;
  while (searchFrom < limit) {
    const colonIdx = text.indexOf("://", searchFrom);
    if (colonIdx === -1 || colonIdx + 3 > limit) return null;

    let walkStart = colonIdx;
    while (walkStart > searchFrom && isSchemeContChar(text.charCodeAt(walkStart - 1))) {
      walkStart -= 1;
    }
    // Scan forward within `[walkStart, colonIdx)` for the leftmost valid RFC 3986
    // scheme start (ASCII letter on a non-alphanumeric or `%XX` boundary) so `1.https://`,
    // `123-https://`, `?q=123+https://`, `%3Dhttps://`, and Markdown `_https://..._`
    // all match `https://` while `123https://` does not.
    const schemeStart = findSchemeStartInRange(text, walkStart, colonIdx);
    if (schemeStart !== -1) {
      return { start: schemeStart, afterScheme: colonIdx + 3 };
    }
    searchFrom = colonIdx + 3;
  }
  return null;
}

/**
 * Strictly O(n) finder for percent-encoded scheme separators (`%3A%2F%2F`,
 * `:%2F%2F`, `%3A//`, and double-encoded `%253A%252F%252F`, case-insensitive)
 * anchored on native `indexOf("%")` so nested OAuth/SSO `redirect_uri` values
 * cannot bypass endpoint redaction.
 */
function matchPercentEncodedSchemeSep(
  text: string,
  pctIdx: number,
  searchFrom: number,
  limit: number,
): {
  readonly colonIdx: number;
  readonly afterScheme: number;
  readonly fullyEncoded: boolean;
} | null {
  const eqCi = (pos: number, lowerAscii: number): boolean => {
    const c = text.charCodeAt(pos);
    return c === lowerAscii || (lowerAscii >= 97 && lowerAscii <= 122 && c === lowerAscii - 32);
  };
  // %3A%2F%2F (9 chars) or %3A// (5 chars)
  if (pctIdx + 3 <= limit && eqCi(pctIdx + 1, 51) && eqCi(pctIdx + 2, 97)) {
    if (
      pctIdx + 9 <= limit &&
      text.charCodeAt(pctIdx + 3) === 37 &&
      eqCi(pctIdx + 4, 50) &&
      eqCi(pctIdx + 5, 102) &&
      text.charCodeAt(pctIdx + 6) === 37 &&
      eqCi(pctIdx + 7, 50) &&
      eqCi(pctIdx + 8, 102)
    ) {
      return { colonIdx: pctIdx, afterScheme: pctIdx + 9, fullyEncoded: true };
    }
    if (
      pctIdx + 5 <= limit &&
      text.charCodeAt(pctIdx + 3) === 47 &&
      text.charCodeAt(pctIdx + 4) === 47
    ) {
      return { colonIdx: pctIdx, afterScheme: pctIdx + 5, fullyEncoded: false };
    }
  }
  // :%2F%2F (preceded by `:`, 6 chars from `%`)
  if (
    pctIdx > searchFrom &&
    text.charCodeAt(pctIdx - 1) === 58 &&
    pctIdx + 6 <= limit &&
    eqCi(pctIdx + 1, 50) &&
    eqCi(pctIdx + 2, 102) &&
    text.charCodeAt(pctIdx + 3) === 37 &&
    eqCi(pctIdx + 4, 50) &&
    eqCi(pctIdx + 5, 102)
  ) {
    return { colonIdx: pctIdx - 1, afterScheme: pctIdx + 6, fullyEncoded: false };
  }
  // %253A%252F%252F (double-encoded, 15 chars)
  if (
    pctIdx + 15 <= limit &&
    text.charCodeAt(pctIdx + 1) === 50 &&
    text.charCodeAt(pctIdx + 2) === 53 &&
    eqCi(pctIdx + 3, 51) &&
    eqCi(pctIdx + 4, 97) &&
    text.charCodeAt(pctIdx + 5) === 37 &&
    text.charCodeAt(pctIdx + 6) === 50 &&
    text.charCodeAt(pctIdx + 7) === 53 &&
    eqCi(pctIdx + 8, 50) &&
    eqCi(pctIdx + 9, 102) &&
    text.charCodeAt(pctIdx + 10) === 37 &&
    text.charCodeAt(pctIdx + 11) === 50 &&
    text.charCodeAt(pctIdx + 12) === 53 &&
    eqCi(pctIdx + 13, 50) &&
    eqCi(pctIdx + 14, 102)
  ) {
    return { colonIdx: pctIdx, afterScheme: pctIdx + 15, fullyEncoded: true };
  }
  return null;
}

function findNextPercentEncodedSchemePrefix(
  text: string,
  from: number,
  limit: number,
): { readonly start: number; readonly afterScheme: number; readonly fullyEncoded: boolean } | null {
  let searchFrom = from;
  while (searchFrom < limit) {
    const pctIdx = text.indexOf("%", searchFrom);
    if (pctIdx === -1 || pctIdx >= limit) return null;
    const sep = matchPercentEncodedSchemeSep(text, pctIdx, searchFrom, limit);
    if (sep === null) {
      searchFrom = pctIdx + 1;
      continue;
    }
    const { colonIdx, afterScheme, fullyEncoded } = sep;
    let walkStart = colonIdx;
    while (walkStart > searchFrom && isSchemeContChar(text.charCodeAt(walkStart - 1))) {
      walkStart -= 1;
    }
    const schemeStart = findSchemeStartInRange(text, walkStart, colonIdx);
    if (schemeStart !== -1) {
      return { start: schemeStart, afterScheme, fullyEncoded };
    }
    searchFrom = afterScheme;
  }
  return null;
}

function safeDecodeURIComponentBounded(raw: string, maxPasses: number = 2): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    if (!cur.includes("%")) break;
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      const next = cur.replace(/%[0-9a-f]{2}/giu, (seq) => {
        const code = Number.parseInt(seq.slice(1), 16);
        return code < 0x80 ? String.fromCharCode(code) : seq;
      });
      if (next === cur) break;
      cur = next;
    }
  }
  return cur;
}

/**
 * Returns the index of the first `&` that precedes both `?` and `#` (an outer
 * query separator), or `-1` if no such outer `&` exists. Ensures `?` queries AND
 * `#` OAuth/SPA fragments carrying `&`-delimited tokens stay owned by the nested URL.
 */
function findOuterAmpCutoff(raw: string): number {
  const ampIdx = raw.indexOf("&");
  if (ampIdx === -1) return -1;
  const qIdx = raw.indexOf("?");
  const hashIdx = raw.indexOf("#");
  const ownedStart = qIdx === -1 ? hashIdx : hashIdx === -1 ? qIdx : Math.min(qIdx, hashIdx);
  return ownedStart === -1 || ampIdx < ownedStart ? ampIdx : -1;
}

/**
 * Collects SCP-like SSH authority spans across the uncovered gaps of `text`
 * in strictly O(n) time (never re-scanning past already-emitted URL spans):
 * - stopping before an outer `&` query separator (when `&` precedes both `?` and `#`);
 * - clamping before any path-embedded `scheme://` URL inside an uncovered gap;
 * - preserving nested/punctuated Markdown emphasis wrappers (`**_user@host:path_**`,
 *   `_user@host:path_.`).
 */
function appendScpAuthoritySpans(text: string, spans: SensitiveEndpointSpan[]): void {
  if (!text.includes("@") || !text.includes(":")) return;
  const priorCount = spans.length;

  const scanGap = (gapStart: number, gapEnd: number) => {
    if (gapEnd <= gapStart) return;
    const gap = gapStart === 0 && gapEnd === text.length ? text : text.slice(gapStart, gapEnd);
    if (!gap.includes("@") || !gap.includes(":")) return;
    SCP_AUTHORITY_INLINE_RE.lastIndex = 0;
    for (
      let match = SCP_AUTHORITY_INLINE_RE.exec(gap);
      match !== null;
      match = SCP_AUTHORITY_INLINE_RE.exec(gap)
    ) {
      if (match.index === 0 && gapStart > 0 && !SCP_USER_DELIM_CHAR_RE.test(text[gapStart - 1]!)) {
        continue;
      }
      const start = gapStart + match.index;
      let matchEnd = start + match[0].length;
      const outerAmpOffset = findOuterAmpCutoff(match[0]);
      if (outerAmpOffset !== -1) {
        matchEnd = start + outerAmpOffset;
      }

      // Clamp before a path-embedded `scheme://` (e.g. `git@prod-box:org/https://...`)
      // when no `?` or `#` starts earlier inside this SCP match. Slice to `matchEnd + 3`
      // bounded by `gapEnd` so `indexOf("://")` never scans past this match.
      const rawSlice = text.slice(start, matchEnd);
      const probeSlice = text.slice(start, Math.min(gapEnd, matchEnd + 3));
      const innerScheme = probeSlice.includes("://")
        ? findNextSchemePrefix(probeSlice, 0, probeSlice.length)
        : null;
      if (innerScheme !== null && innerScheme.start > 0) {
        const qIdx = rawSlice.indexOf("?");
        const hashIdx = rawSlice.indexOf("#");
        const queryOrHash = qIdx === -1 ? hashIdx : hashIdx === -1 ? qIdx : Math.min(qIdx, hashIdx);
        if (queryOrHash === -1 || innerScheme.start < queryOrHash) {
          matchEnd = start + innerScheme.start;
        }
      }

      if (matchEnd > start && matchEnd < start + match[0].length) {
        // Safe O(1) rewind (at most the inner scheme length or `&` remainder inside this gap).
        SCP_AUTHORITY_INLINE_RE.lastIndex = matchEnd - gapStart;
      }

      let matchStart = start;
      // First trim outer sentence punctuation and outer paired delimiters (e.g. `**` in `**_git@..._**` or `.` in `_git@..._.`)
      // so paired leading/trailing `_` wrappers are exposed cleanly.
      matchEnd = trimPairedTrailingDelimiters(text, matchStart, matchEnd, matchStart);
      if (text[matchStart] === "_") {
        const atIdx = text.indexOf("@", matchStart);
        let leadUnderscore = 0;
        while (
          matchStart + leadUnderscore < matchEnd &&
          text[matchStart + leadUnderscore] === "_"
        ) {
          leadUnderscore += 1;
        }
        let trailUnderscore = 0;
        while (
          matchEnd - trailUnderscore > matchStart + leadUnderscore &&
          text[matchEnd - 1 - trailUnderscore] === "_"
        ) {
          trailUnderscore += 1;
        }
        const pairedUnderscore = Math.min(leadUnderscore, trailUnderscore);
        if (pairedUnderscore > 0 && atIdx !== -1 && matchStart + pairedUnderscore < atIdx) {
          matchStart += pairedUnderscore;
          matchEnd -= pairedUnderscore;
        }
      }

      const trimmedEnd = trimPairedTrailingDelimiters(text, matchStart, matchEnd, matchStart);
      const trimmed = text.slice(matchStart, trimmedEnd);
      if (trimmed.length === 0 || !SCP_LIKE_AUTHORITY_RE.test(trimmed)) continue;
      spans.push({
        start: matchStart,
        end: trimmedEnd,
        replacement: redactScpAuthority(trimmed),
      });
    }
  };

  let gapStart = 0;
  for (let i = 0; i < priorCount; i += 1) {
    const prior = spans[i]!;
    if (prior.start > gapStart) {
      scanGap(gapStart, prior.start);
    }
    if (prior.end > gapStart) {
      gapStart = prior.end;
    }
  }
  if (gapStart < text.length) {
    scanGap(gapStart, text.length);
  }

  if (spans.length > priorCount && priorCount > 0) {
    spans.sort((a, b) => a.start - b.start);
  }
}

function applyEndpointSpans(text: string, spans: ReadonlyArray<SensitiveEndpointSpan>): string {
  if (spans.length === 0) return text;
  let out = "";
  let pos = 0;
  for (const span of spans) {
    if (span.start < pos) continue;
    if (span.start > pos) out += text.slice(pos, span.start);
    out += span.replacement;
    pos = span.end;
  }
  if (pos < text.length) out += text.slice(pos);
  return out;
}

/**
 * Trims trailing sentence punctuation (`.,;!?`, and optionally prose `:`) and
 * paired Markdown/table/brace delimiters (`_`, `*`, `~`, `}`, `|`) matched by
 * consecutive openers immediately preceding `openerPos`.
 */
function trimPairedTrailingDelimiters(
  text: string,
  openerPos: number,
  rawEnd: number,
  minEnd: number,
  trimSingleColon: boolean = false,
): number {
  let end = rawEnd;
  let openUnderscore = 0;
  let openStar = 0;
  let openTilde = 0;
  let openBrace = 0;
  let openPipe = 0;
  let i = openerPos - 1;
  while (i >= 0) {
    const ch = text[i];
    if (ch === "_") openUnderscore += 1;
    else if (ch === "*") openStar += 1;
    else if (ch === "~") openTilde += 1;
    else if (ch === "{") openBrace += 1;
    else if (ch === "|") openPipe += 1;
    else break;
    i -= 1;
  }
  // Support asymmetric Markdown table cells with spaces after the opening pipe (e.g. `| Priv | http://10.0.0.1/admin|`).
  if (openPipe === 0 && end > minEnd && text[end - 1] === "|") {
    let sp = i;
    while (sp >= 0 && (text[sp] === " " || text[sp] === "\t")) {
      sp -= 1;
    }
    if (sp >= 0 && text[sp] === "|") {
      openPipe = 1;
    }
  }

  while (end > minEnd) {
    const ch = text[end - 1];
    if (
      ch === "." ||
      ch === "," ||
      ch === ";" ||
      ch === "!" ||
      ch === "?" ||
      (trimSingleColon && ch === ":" && end - 1 > minEnd && text[end - 2] !== ":")
    ) {
      end -= 1;
      continue;
    }
    if (ch === "_" && openUnderscore > 0) {
      openUnderscore -= 1;
      end -= 1;
      continue;
    }
    if (ch === "*" && openStar > 0) {
      openStar -= 1;
      end -= 1;
      continue;
    }
    if (ch === "~" && openTilde > 0) {
      openTilde -= 1;
      end -= 1;
      continue;
    }
    if (ch === "}" && openBrace > 0) {
      openBrace -= 1;
      end -= 1;
      continue;
    }
    if (ch === "|" && openPipe > 0) {
      openPipe -= 1;
      end -= 1;
      continue;
    }
    break;
  }

  return end;
}

/**
 * Trims trailing sentence punctuation (`.,;!?` and prose `:`) and paired
 * Markdown/table/brace delimiters (`_`, `*`, `~`, `}`, `|`) off a scanned URL,
 * plus any stray trailing non-DNS prose delimiters (`_`, `*`, `~`, `}`, `|`, `^`)
 * directly attached to a bare-origin host — while keeping legitimate path
 * underscores like `https://docs.example.com/foo_bar_` and query pipes like
 * `https://docs.example.com/path?a=1|b=2`.
 */
function hasUrlPathQueryOrHash(text: string, start: number, end: number): boolean {
  for (let j = start; j < end; j += 1) {
    const ch = text[j];
    if (ch === "/" || ch === "?" || ch === "#") {
      return true;
    }
  }
  return false;
}

function trimUrlTrailingDelimiters(
  text: string,
  urlStart: number,
  afterScheme: number,
  rawEnd: number,
): number {
  let end = trimPairedTrailingDelimiters(text, urlStart, rawEnd, afterScheme, true);

  // Bare-origin URL (no `/`, `?`, `#` after `://`): strip stray non-DNS trailing delimiters on the host.
  if (afterScheme < end && !hasUrlPathQueryOrHash(text, afterScheme, end)) {
    while (end > afterScheme) {
      const ch = text[end - 1];
      if (
        ch === "_" ||
        ch === "*" ||
        ch === "~" ||
        ch === "}" ||
        ch === "|" ||
        ch === "^" ||
        ch === "." ||
        ch === "," ||
        ch === ";" ||
        ch === "!" ||
        ch === "?" ||
        (ch === ":" && end - 1 > afterScheme && text[end - 2] !== ":")
      ) {
        end -= 1;
        continue;
      }
      break;
    }
  }

  return end;
}

function isEncodedSpaceOrHardStop(text: string, pctIdx: number, limit: number): boolean {
  if (pctIdx + 3 > limit || text.charCodeAt(pctIdx) !== 37) return false;
  const h1 = text.charCodeAt(pctIdx + 1);
  const h2 = text.charCodeAt(pctIdx + 2);
  const isStopPair = (a: number, b: number): boolean =>
    (a === 50 && (b === 48 || b === 50)) || // 20 (space), 22 (")
    (a === 51 && (b === 67 || b === 99 || b === 69 || b === 101)) || // 3C (<), 3E (>)
    (a === 48 && (b === 57 || b === 65 || b === 97 || b === 68 || b === 100)); // 09, 0A, 0D
  if (isStopPair(h1, h2)) return true;
  // Double-encoded %2520, %2522, %253C, %253E, %2509, %250A, %250D
  if (h1 === 50 && h2 === 53 && pctIdx + 5 <= limit) {
    return isStopPair(text.charCodeAt(pctIdx + 3), text.charCodeAt(pctIdx + 4));
  }
  return false;
}

function isEncodedPathQueryOrHash(text: string, pctIdx: number, limit: number): boolean {
  if (pctIdx + 3 > limit || text.charCodeAt(pctIdx) !== 37) return false;
  const h1 = text.charCodeAt(pctIdx + 1);
  const h2 = text.charCodeAt(pctIdx + 2);
  // %2F (/), %3F (?), %23 (#), or double-encoded %252F / %253F / %2523
  if (h1 === 50 && (h2 === 70 || h2 === 102 || h2 === 51)) return true;
  if (h1 === 51 && (h2 === 70 || h2 === 102)) return true;
  if (h1 === 50 && h2 === 53 && pctIdx + 5 <= limit) {
    const d1 = text.charCodeAt(pctIdx + 3);
    const d2 = text.charCodeAt(pctIdx + 4);
    if (d1 === 50 && (d2 === 70 || d2 === 102 || d2 === 51)) return true;
    if (d1 === 51 && (d2 === 70 || d2 === 102)) return true;
  }
  return false;
}

function scanPercentEncodedUrlEnd(
  text: string,
  afterScheme: number,
  limit: number,
  stopAtRawSlash: boolean,
  stopAtOuterAmp: boolean = false,
): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let seenPathQueryOrHash = false;
  let seenRawQueryOrHash = false;
  let i = afterScheme;
  while (i < limit) {
    const code = text.charCodeAt(i);
    if (
      isUrlHardStop(code) ||
      (stopAtRawSlash && code === 47) ||
      (stopAtOuterAmp && !seenRawQueryOrHash && code === 38)
    ) {
      break;
    }
    if (code === 63 || code === 35) {
      seenRawQueryOrHash = true;
      seenPathQueryOrHash = true;
    } else if (code === 47) {
      seenPathQueryOrHash = true;
    } else if (code === 37) {
      if (!seenPathQueryOrHash && isEncodedSpaceOrHardStop(text, i, limit)) {
        break;
      }
      if (!seenPathQueryOrHash && isEncodedPathQueryOrHash(text, i, limit)) {
        seenPathQueryOrHash = true;
      }
    }
    if (code === 40) {
      parenDepth += 1;
    } else if (code === 41) {
      if (parenDepth > 0) parenDepth -= 1;
      else break;
    } else if (code === 91) {
      bracketDepth += 1;
    } else if (code === 93) {
      if (bracketDepth > 0) bracketDepth -= 1;
      else break;
    }
    i += 1;
  }
  return i;
}

/**
 * Strictly O(n) scanner for percent-encoded `scheme%3A%2F%2F...` URLs (such as
 * `encodeURIComponent` OAuth/SSO `redirect_uri` parameters and partially-encoded
 * `:%2F%2F` / `%3A//` URLs) inside `text[from..limit]`, skipping spans already
 * covered by prior passes in `[priorStart..spans.length)` via a sorted two-pointer cursor.
 */
function appendPercentEncodedSchemeSpans(
  text: string,
  from: number,
  limit: number,
  spans: SensitiveEndpointSpan[],
  priorStart: number = 0,
  inOuterUrl: boolean = false,
): void {
  const slice = from === 0 && limit === text.length ? text : text.slice(from, limit);
  if (!slice.includes("%")) return;
  const matches: Array<{
    readonly start: number;
    readonly afterScheme: number;
    readonly fullyEncoded: boolean;
  }> = [];
  let cursor = 0;
  while (cursor < slice.length) {
    const found = findNextPercentEncodedSchemePrefix(slice, cursor, slice.length);
    if (found === null) break;
    matches.push({
      start: from + found.start,
      afterScheme: from + found.afterScheme,
      fullyEncoded: found.fullyEncoded,
    });
    cursor = found.afterScheme;
  }
  if (matches.length === 0) return;

  let outerQueryOrHashPos = limit;
  if (inOuterUrl) {
    const q = slice.indexOf("?");
    const h = slice.indexOf("#");
    const rel = q === -1 ? h : h === -1 ? q : Math.min(q, h);
    if (rel !== -1) outerQueryOrHashPos = from + rel;
  }

  const priorCount = spans.length;
  let priorIdx = priorStart;
  let needsSort = false;

  for (let idx = 0; idx < matches.length; idx += 1) {
    const current = matches[idx]!;
    while (priorIdx < priorCount && spans[priorIdx]!.end <= current.start) {
      priorIdx += 1;
    }
    if (priorIdx < priorCount && spans[priorIdx]!.start <= current.start) {
      continue;
    }

    let segLimit = idx + 1 < matches.length ? matches[idx + 1]!.start : limit;
    if (idx + 1 < matches.length) {
      const charBeforeNext = text[segLimit - 1];
      if (charBeforeNext === "=") {
        let back = segLimit - 2;
        while (
          back > current.start &&
          text[back] !== "&" &&
          text[back] !== "#" &&
          text[back] !== "?"
        ) {
          back -= 1;
        }
        if (
          back > current.start &&
          (text[back] === "&" || text[back] === "#" || text[back] === "?")
        ) {
          segLimit = back;
        }
      } else if (charBeforeNext === "&" || charBeforeNext === "#" || charBeforeNext === "?") {
        segLimit -= 1;
      }
    }
    if (priorIdx < priorCount && spans[priorIdx]!.start < segLimit) {
      segLimit = spans[priorIdx]!.start;
    }
    const stopAtRawSlash =
      inOuterUrl &&
      current.fullyEncoded &&
      current.start < outerQueryOrHashPos &&
      current.start > from &&
      text[current.start - 1] === "/";
    const rawEnd = scanPercentEncodedUrlEnd(
      text,
      current.afterScheme,
      segLimit,
      stopAtRawSlash,
      true,
    );
    const ampCutoff =
      rawEnd < segLimit && text.charCodeAt(rawEnd) === 38 ? rawEnd - current.start : -1;
    if (rawEnd <= current.afterScheme) continue;

    let end = trimPairedTrailingDelimiters(text, current.start, rawEnd, current.afterScheme, true);
    let candidateEncoded = text.slice(current.start, end);
    let decoded = safeDecodeURIComponentBounded(candidateEncoded);
    // Strip stray trailing non-DNS prose delimiters on bare-origin encoded URLs.
    const decodedSchemeIdx = decoded.indexOf("://");
    if (
      decodedSchemeIdx !== -1 &&
      !hasUrlPathQueryOrHash(decoded, decodedSchemeIdx + 3, decoded.length)
    ) {
      while (end > current.afterScheme) {
        const ch = text[end - 1];
        if (
          ch === "_" ||
          ch === "*" ||
          ch === "~" ||
          ch === "}" ||
          ch === "|" ||
          ch === "^" ||
          ch === "." ||
          ch === "," ||
          ch === ";" ||
          ch === "!" ||
          ch === "?" ||
          ch === ":"
        ) {
          end -= 1;
          continue;
        }
        break;
      }
      candidateEncoded = text.slice(current.start, end);
      decoded = safeDecodeURIComponentBounded(candidateEncoded);
    }

    if (decoded.length === 0) continue;
    if (isSensitiveRemoteUrl(decoded) || SIGNED_ASSET_PATH_RE.test(decoded)) {
      let finalEnd = end;
      let finalDecoded = decoded;
      // If a sensitive encoded URL already carries its own encoded query/fragment (`?`/`#`)
      // or reached a nested encoded URL inside the same parameter value, extend to the outer
      // `&` / outerLimit boundary so trailing encoded secrets never leak.
      const reachedNext = idx + 1 < matches.length && ampCutoff === -1 && rawEnd === segLimit;
      if (reachedNext && (decoded.includes("?") || decoded.includes("#"))) {
        const outerLimit =
          priorIdx < priorCount && spans[priorIdx]!.start < limit ? spans[priorIdx]!.start : limit;
        const fullRawEnd = scanPercentEncodedUrlEnd(
          text,
          current.afterScheme,
          outerLimit,
          stopAtRawSlash,
          true,
        );
        const fullEnd = trimPairedTrailingDelimiters(
          text,
          current.start,
          fullRawEnd,
          current.afterScheme,
          true,
        );
        if (fullEnd > finalEnd) {
          finalEnd = fullEnd;
          finalDecoded = safeDecodeURIComponentBounded(text.slice(current.start, finalEnd));
          while (idx + 1 < matches.length && matches[idx + 1]!.start < finalEnd) {
            idx += 1;
          }
        }
      }
      if (spans.length > priorStart && current.start < spans[spans.length - 1]!.start) {
        needsSort = true;
      }
      spans.push({
        start: current.start,
        end: finalEnd,
        replacement: redactSensitiveUrlWithNestedPaths(finalDecoded),
      });
    }
  }

  if (needsSort) {
    // Only sort the local `[priorStart..spans.length)` slice emitted within this outer URL.
    const local = spans.splice(priorStart);
    local.sort((a, b) => a.start - b.start);
    spans.push(...local);
  }
}

function isPrecededByParamEquals(text: string, pos: number): boolean {
  if (pos >= 1 && text.charCodeAt(pos - 1) === 61) return true; // =
  if (
    pos >= 3 &&
    text.charCodeAt(pos - 3) === 37 &&
    text.charCodeAt(pos - 2) === 51 &&
    (text.charCodeAt(pos - 1) === 68 || text.charCodeAt(pos - 1) === 100) // %3D / %3d
  ) {
    return true;
  }
  if (
    pos >= 5 &&
    text.charCodeAt(pos - 5) === 37 &&
    text.charCodeAt(pos - 4) === 50 &&
    text.charCodeAt(pos - 3) === 53 &&
    text.charCodeAt(pos - 2) === 51 &&
    (text.charCodeAt(pos - 1) === 68 || text.charCodeAt(pos - 1) === 100) // %253D / %253d
  ) {
    return true;
  }
  return false;
}

/**
 * Strictly O(n) scanner for protocol-relative redirect parameters (`=//host/...`,
 * `=%2F%2Fhost/...`, `%3D%2F%2Fhost/...`, `%253D%252F%252Fhost/...`) across
 * uncovered gaps of `text` so credentialed/private/localhost protocol-relative
 * redirects are redacted without touching `//` code comments.
 */
function appendProtocolRelativeSpans(text: string, spans: SensitiveEndpointSpan[]): void {
  if (!text.includes("//") && !text.includes("%")) return;
  const priorCount = spans.length;
  let needsSort = false;

  const eqCi = (str: string, pos: number, lowerAscii: number): boolean => {
    const c = str.charCodeAt(pos);
    return c === lowerAscii || (lowerAscii >= 97 && lowerAscii <= 122 && c === lowerAscii - 32);
  };

  const pushSpan = (span: SensitiveEndpointSpan) => {
    if (spans.length > 0 && span.start < spans[spans.length - 1]!.start) {
      needsSort = true;
    }
    spans.push(span);
  };

  const trimParamBeforeNext = (gap: string, start: number, nextStart: number): number => {
    let segLimit = nextStart;
    // Strip preceding `=`, `%3D`, `%253D` and parameter key back to `&`, `?`, or `#`.
    if (segLimit > start && gap[segLimit - 1] === "=") {
      let back = segLimit - 2;
      while (back > start && gap[back] !== "&" && gap[back] !== "#" && gap[back] !== "?") {
        back -= 1;
      }
      if (back > start && (gap[back] === "&" || gap[back] === "#" || gap[back] === "?")) {
        segLimit = back;
      }
    }
    return segLimit;
  };

  const scanGap = (gapStart: number, gapEnd: number) => {
    if (gapEnd <= gapStart) return;
    const gap = gapStart === 0 && gapEnd === text.length ? text : text.slice(gapStart, gapEnd);
    const hasRawSlashes = gap.includes("//");
    const hasPct = gap.includes("%");
    if (!hasRawSlashes && !hasPct) return;

    const rawStartIdx = spans.length;
    if (hasRawSlashes) {
      const rawMatches: number[] = [];
      let cursor = 0;
      while (cursor < gap.length) {
        const idx = gap.indexOf("//", cursor);
        if (idx === -1) break;
        if (
          idx + 2 < gap.length &&
          gap.charCodeAt(idx + 2) !== 47 &&
          isPrecededByParamEquals(text, gapStart + idx)
        ) {
          rawMatches.push(idx);
        }
        cursor = idx + 2;
      }
      for (let m = 0; m < rawMatches.length; m += 1) {
        const idx = rawMatches[m]!;
        const segLimit =
          m + 1 < rawMatches.length
            ? trimParamBeforeNext(gap, idx, rawMatches[m + 1]!)
            : gap.length;
        const rawEnd = scanSchemeUrlEnd(gap, idx + 2, segLimit, true);
        const trimmedEnd = trimUrlTrailingDelimiters(gap, idx, idx + 2, rawEnd);
        const candidate = gap.slice(idx, trimmedEnd);
        if (
          candidate.length > 2 &&
          (isSensitiveRemoteUrl(`http:${candidate}`) || SIGNED_ASSET_PATH_RE.test(candidate))
        ) {
          let finalEnd = trimmedEnd;
          if (
            m + 1 < rawMatches.length &&
            rawEnd === segLimit &&
            (candidate.includes("?") || candidate.includes("#"))
          ) {
            const fullRawEnd = scanSchemeUrlEnd(gap, idx + 2, gap.length, true);
            const fullTrimmedEnd = trimUrlTrailingDelimiters(gap, idx, idx + 2, fullRawEnd);
            if (fullTrimmedEnd > finalEnd) {
              finalEnd = fullTrimmedEnd;
              while (m + 1 < rawMatches.length && rawMatches[m + 1]! < finalEnd) {
                m += 1;
              }
            }
          }
          const finalCandidate = gap.slice(idx, finalEnd);
          pushSpan({
            start: gapStart + idx,
            end: gapStart + finalEnd,
            replacement: redactSensitiveUrlWithNestedPaths(`http:${finalCandidate}`).replace(
              /^http:/u,
              "",
            ),
          });
        }
      }
    }

    const rawEndIdx = spans.length;
    if (hasPct) {
      const pctMatches: Array<{ readonly pctIdx: number; readonly afterSlashes: number }> = [];
      let cursor = 0;
      while (cursor < gap.length) {
        const pctIdx = gap.indexOf("%", cursor);
        if (pctIdx === -1) break;
        let afterSlashes = -1;
        // %2F%2F (6 chars)
        if (
          pctIdx + 6 <= gap.length &&
          eqCi(gap, pctIdx + 1, 50) &&
          eqCi(gap, pctIdx + 2, 102) &&
          gap.charCodeAt(pctIdx + 3) === 37 &&
          eqCi(gap, pctIdx + 4, 50) &&
          eqCi(gap, pctIdx + 5, 102)
        ) {
          afterSlashes = pctIdx + 6;
        } else if (
          // %252F%252F (10 chars)
          pctIdx + 10 <= gap.length &&
          gap.charCodeAt(pctIdx + 1) === 50 &&
          gap.charCodeAt(pctIdx + 2) === 53 &&
          eqCi(gap, pctIdx + 3, 50) &&
          eqCi(gap, pctIdx + 4, 102) &&
          gap.charCodeAt(pctIdx + 5) === 37 &&
          gap.charCodeAt(pctIdx + 6) === 50 &&
          gap.charCodeAt(pctIdx + 7) === 53 &&
          eqCi(gap, pctIdx + 8, 50) &&
          eqCi(gap, pctIdx + 9, 102)
        ) {
          afterSlashes = pctIdx + 10;
        }
        if (afterSlashes !== -1 && isPrecededByParamEquals(text, gapStart + pctIdx)) {
          pctMatches.push({ pctIdx, afterSlashes });
          cursor = afterSlashes;
          continue;
        }
        cursor = pctIdx + 1;
      }

      let rawCursorIdx = rawStartIdx;
      for (let m = 0; m < pctMatches.length; m += 1) {
        const { pctIdx, afterSlashes } = pctMatches[m]!;
        const absStart = gapStart + pctIdx;
        while (rawCursorIdx < rawEndIdx && spans[rawCursorIdx]!.end <= absStart) {
          rawCursorIdx += 1;
        }
        if (rawCursorIdx < rawEndIdx && spans[rawCursorIdx]!.start <= absStart) {
          continue;
        }
        let segLimit =
          m + 1 < pctMatches.length
            ? trimParamBeforeNext(gap, pctIdx, pctMatches[m + 1]!.pctIdx)
            : gap.length;
        if (rawCursorIdx < rawEndIdx) {
          segLimit = Math.min(segLimit, spans[rawCursorIdx]!.start - gapStart);
        }
        const rawEnd = scanPercentEncodedUrlEnd(gap, afterSlashes, segLimit, false, true);
        let trimmedEnd = trimPairedTrailingDelimiters(gap, pctIdx, rawEnd, afterSlashes, true);
        let decoded = safeDecodeURIComponentBounded(gap.slice(pctIdx, trimmedEnd));
        if (decoded.startsWith("//") && !hasUrlPathQueryOrHash(decoded, 2, decoded.length)) {
          while (trimmedEnd > afterSlashes) {
            const ch = gap[trimmedEnd - 1];
            if (
              ch === "_" ||
              ch === "*" ||
              ch === "~" ||
              ch === "}" ||
              ch === "|" ||
              ch === "^" ||
              ch === "." ||
              ch === "," ||
              ch === ";" ||
              ch === "!" ||
              ch === "?" ||
              ch === ":"
            ) {
              trimmedEnd -= 1;
              continue;
            }
            break;
          }
          decoded = safeDecodeURIComponentBounded(gap.slice(pctIdx, trimmedEnd));
        }
        if (
          decoded.startsWith("//") &&
          decoded.length > 2 &&
          decoded[2] !== "/" &&
          (isSensitiveRemoteUrl(`http:${decoded}`) || SIGNED_ASSET_PATH_RE.test(decoded))
        ) {
          let finalEnd = trimmedEnd;
          let finalDecoded = decoded;
          if (
            m + 1 < pctMatches.length &&
            rawEnd === segLimit &&
            (decoded.includes("?") || decoded.includes("#"))
          ) {
            const outerLimit =
              rawCursorIdx < rawEndIdx
                ? Math.min(gap.length, spans[rawCursorIdx]!.start - gapStart)
                : gap.length;
            const fullRawEnd = scanPercentEncodedUrlEnd(gap, afterSlashes, outerLimit, false, true);
            const fullEnd = trimPairedTrailingDelimiters(
              gap,
              pctIdx,
              fullRawEnd,
              afterSlashes,
              true,
            );
            if (fullEnd > finalEnd) {
              finalEnd = fullEnd;
              finalDecoded = safeDecodeURIComponentBounded(gap.slice(pctIdx, finalEnd));
              while (m + 1 < pctMatches.length && pctMatches[m + 1]!.pctIdx < finalEnd) {
                m += 1;
              }
            }
          }
          pushSpan({
            start: absStart,
            end: gapStart + finalEnd,
            replacement: redactSensitiveUrlWithNestedPaths(`http:${finalDecoded}`).replace(
              /^http:/u,
              "",
            ),
          });
        }
      }
    }
  };

  let gapStart = 0;
  for (let i = 0; i < priorCount; i += 1) {
    const prior = spans[i]!;
    if (prior.start > gapStart) {
      scanGap(gapStart, prior.start);
    }
    if (prior.end > gapStart) {
      gapStart = prior.end;
    }
  }
  if (gapStart < text.length) {
    scanGap(gapStart, text.length);
  }

  if (needsSort) {
    spans.sort((a, b) => a.start - b.start);
  }
}

/**
 * Redacts a sensitive `scheme://...` URL's host/credentials/query/fragment AND
 * iteratively redacts any sensitive `scheme://...` URLs or SCP authorities
 * embedded inside its preserved pathname in strictly O(L) time.
 */
function redactSensitiveUrlWithNestedPaths(rawUrl: string): string {
  const base = redactEndpointHost(rawUrl);
  const schemeIdx = base.indexOf("://");
  if (schemeIdx === -1) return base;
  const pathStart = base.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return base;
  let pathname = base.slice(pathStart);
  const hasNestedScheme = pathname.includes("://");
  const hasNestedEncodedScheme = pathname.includes("%");
  const hasNestedScp = pathname.includes("@") && pathname.includes(":");
  if (!hasNestedScheme && !hasNestedEncodedScheme && !hasNestedScp) return base;

  if (hasNestedScheme) {
    const schemeSpans: SensitiveEndpointSpan[] = [];
    const prefixes: Array<{ readonly start: number; readonly afterScheme: number }> = [];
    let cursor = 0;
    while (cursor < pathname.length) {
      const found = findNextSchemePrefix(pathname, cursor, pathname.length);
      if (found === null) break;
      prefixes.push(found);
      cursor = found.afterScheme;
    }
    for (let i = 0; i < prefixes.length; i += 1) {
      const current = prefixes[i]!;
      const segLimit = i + 1 < prefixes.length ? prefixes[i + 1]!.start : pathname.length;
      const rawSegEnd = scanSchemeUrlEnd(pathname, current.afterScheme, segLimit);
      const segEnd = trimUrlTrailingDelimiters(
        pathname,
        current.start,
        current.afterScheme,
        rawSegEnd,
      );
      const candidate = pathname.slice(current.start, segEnd);
      if (candidate.length <= current.afterScheme - current.start) continue;
      if (isSensitiveRemoteUrl(candidate) || SIGNED_ASSET_PATH_RE.test(candidate)) {
        schemeSpans.push({
          start: current.start,
          end: segEnd,
          replacement: redactEndpointHost(candidate),
        });
      }
    }
    if (schemeSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, schemeSpans);
    }
  }

  if (hasNestedEncodedScheme && pathname.includes("%")) {
    const encodedSpans: SensitiveEndpointSpan[] = [];
    appendPercentEncodedSchemeSpans(pathname, 0, pathname.length, encodedSpans, 0, true);
    if (encodedSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, encodedSpans);
    }
  }

  // Run SCP redaction AFTER scheme redaction so SCP authorities inside nested
  // sensitive URL pathnames (e.g. `/proxy/https://10.0.0.2/git@prod-box:org/repo`)
  // and SCP authorities preceding nested URLs are both caught cleanly in O(L).
  if (pathname.includes("@") && pathname.includes(":")) {
    const scpSpans: SensitiveEndpointSpan[] = [];
    appendScpAuthoritySpans(pathname, scpSpans);
    if (scpSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, scpSpans);
    }
  }

  return `${base.slice(0, pathStart)}${pathname}`;
}

/**
 * Scans disjoint nested `scheme://...` URLs inside a non-sensitive outer URL's
 * query or fragment in strictly O(rawEnd - afterScheme) time so embedded
 * credentialed/private/localhost redirect targets are redacted without quadratic blowup.
 */
function collectNestedSensitiveSchemeSpans(
  text: string,
  afterScheme: number,
  rawEnd: number,
  spans: SensitiveEndpointSpan[],
): void {
  const outerSlice = text.slice(afterScheme, rawEnd);
  if (!outerSlice.includes("://")) return;
  const nestedMatches: Array<{ readonly start: number; readonly afterScheme: number }> = [];
  let cursor = 0;
  while (cursor < outerSlice.length) {
    const found = findNextSchemePrefix(outerSlice, cursor, outerSlice.length);
    if (found === null) break;
    nestedMatches.push({
      start: afterScheme + found.start,
      afterScheme: afterScheme + found.afterScheme,
    });
    cursor = found.afterScheme;
  }
  if (nestedMatches.length === 0) return;

  for (let idx = 0; idx < nestedMatches.length; idx += 1) {
    const current = nestedMatches[idx]!;
    let segLimit = idx + 1 < nestedMatches.length ? nestedMatches[idx + 1]!.start : rawEnd;
    let sepChar = "";
    if (idx + 1 < nestedMatches.length) {
      const charBeforeNext = text[segLimit - 1];
      if (charBeforeNext === "=") {
        // Trim the next query/fragment parameter key (e.g. `&next2=` or `?cb=`) before the next nested scheme.
        let back = segLimit - 2;
        while (
          back > current.start &&
          text[back] !== "&" &&
          text[back] !== "#" &&
          text[back] !== "?"
        ) {
          back -= 1;
        }
        if (
          back > current.start &&
          (text[back] === "&" || text[back] === "#" || text[back] === "?")
        ) {
          sepChar = text[back]!;
          segLimit = back;
        }
      } else if (charBeforeNext === "&" || charBeforeNext === "#" || charBeforeNext === "?") {
        sepChar = charBeforeNext;
        segLimit -= 1;
      }
    }

    const nestedAfterScheme = current.afterScheme;
    let nestedEnd = scanSchemeUrlEnd(text, nestedAfterScheme, segLimit);
    // If the nested URL has neither `?` nor `#` before `&`, stop at the outer query `&` separator.
    const candidateRaw = text.slice(current.start, nestedEnd);
    const outerAmpOffset = findOuterAmpCutoff(candidateRaw);
    const trimmedAtOuterAmp = outerAmpOffset !== -1;
    if (trimmedAtOuterAmp) {
      nestedEnd = current.start + outerAmpOffset;
    }

    const trimmedEnd = trimUrlTrailingDelimiters(
      text,
      current.start,
      current.afterScheme,
      nestedEnd,
    );
    const trimmed = text.slice(current.start, trimmedEnd);
    if (trimmed.length <= current.afterScheme - current.start) continue;
    if (isSensitiveRemoteUrl(trimmed) || SIGNED_ASSET_PATH_RE.test(trimmed)) {
      // If a sensitive nested URL carries its own `?`/`#`, or embeds another URL inside
      // its path/query/fragment (not separated by an outer `&`), extend to cover the full
      // sensitive URL so trailing query/fragment secrets never leak, and advance past absorbed matches.
      let finalEnd = trimmedEnd;
      const reachedNextMatch =
        idx + 1 < nestedMatches.length && !trimmedAtOuterAmp && nestedEnd === segLimit;
      const hasOwnQueryOrHash = trimmed.includes("?") || trimmed.includes("#");
      if (hasOwnQueryOrHash || (reachedNextMatch && sepChar !== "&")) {
        let fullEnd = scanSchemeUrlEnd(text, nestedAfterScheme, rawEnd);
        if (!hasOwnQueryOrHash && sepChar === "") {
          // Path-embedded nested URL (e.g. `.../proxy/https://...`): preserve sibling outer `&` only if it precedes both `?` and `#`.
          const fullAmpOffset = findOuterAmpCutoff(text.slice(current.start, fullEnd));
          if (fullAmpOffset !== -1) {
            fullEnd = current.start + fullAmpOffset;
          }
        }
        const fullTrimmedEnd = trimUrlTrailingDelimiters(
          text,
          current.start,
          current.afterScheme,
          fullEnd,
        );
        if (fullTrimmedEnd > trimmedEnd) {
          finalEnd = fullTrimmedEnd;
          while (idx + 1 < nestedMatches.length && nestedMatches[idx + 1]!.start < finalEnd) {
            idx += 1;
          }
        }
      }
      spans.push({
        start: current.start,
        end: finalEnd,
        replacement: redactSensitiveUrlWithNestedPaths(text.slice(current.start, finalEnd)),
      });
    }
  }
}

function redactScpAuthority(raw: string): string {
  const atIdx = raw.indexOf("@");
  if (atIdx === -1) return REDACTED_HOST;
  let colonIdx = -1;
  if (raw[atIdx + 1] === "[") {
    const closeBracket = raw.indexOf("]", atIdx + 1);
    if (closeBracket !== -1) {
      colonIdx = raw.indexOf(":", closeBracket + 1);
    }
  } else {
    colonIdx = raw.indexOf(":", atIdx + 1);
  }
  if (colonIdx === -1) return REDACTED_HOST;
  const pathPart = (raw.slice(colonIdx + 1).split(/[?#]/u, 1)[0] ?? "").replace(
    SIGNED_ASSET_SEGMENT_INLINE_RE,
    `$1${REDACTED_HOST}`,
  );
  return `${REDACTED_HOST}:${pathPart}`;
}

/**
 * Finds all sensitive endpoint spans inside arbitrary prose or Markdown:
 * - any `scheme://...` URL (`http`, `https`, `ws`, `wss`, `ssh`, `postgres`, `redis`, etc.)
 *   carrying credentials, private/localhost/IP hosts, malformed authorities, or signed `/api/assets/` segments;
 * - SCP-like SSH authorities (`user@host:path` and `user@[ipv6]:path`);
 * - host-relative signed asset paths (`/api/assets/<token>` or `/api/relay/<id>/api/assets/<token>`).
 */
export function findSensitiveEndpointSpans(text: string): ReadonlyArray<SensitiveEndpointSpan> {
  if (text.length === 0) return [];
  const spans: SensitiveEndpointSpan[] = [];

  const hasPercent = text.includes("%");
  if (text.includes("://")) {
    let cursor = 0;
    let encodedGapStart = 0;
    const len = text.length;
    while (cursor < len) {
      const found = findNextSchemePrefix(text, cursor, len);
      if (found === null) break;
      const { start, afterScheme } = found;
      if (hasPercent && start > encodedGapStart) {
        appendPercentEncodedSchemeSpans(text, encodedGapStart, start, spans, spans.length);
      }
      const rawEnd = scanSchemeUrlEnd(text, afterScheme);
      cursor = Math.max(afterScheme, rawEnd);
      encodedGapStart = cursor;
      if (rawEnd <= afterScheme) continue;
      const trimmedEnd = trimUrlTrailingDelimiters(text, start, afterScheme, rawEnd);
      const trimmed = text.slice(start, trimmedEnd);
      if (trimmed.length <= afterScheme - start) continue;
      if (isSensitiveRemoteUrl(trimmed) || SIGNED_ASSET_PATH_RE.test(trimmed)) {
        spans.push({
          start,
          end: trimmedEnd,
          replacement: redactSensitiveUrlWithNestedPaths(trimmed),
        });
      } else {
        const nestedStartIdx = spans.length;
        collectNestedSensitiveSchemeSpans(text, afterScheme, trimmedEnd, spans);
        if (hasPercent) {
          appendPercentEncodedSchemeSpans(
            text,
            afterScheme,
            trimmedEnd,
            spans,
            nestedStartIdx,
            true,
          );
        }
      }
    }
    if (hasPercent && encodedGapStart < len) {
      appendPercentEncodedSchemeSpans(text, encodedGapStart, len, spans, spans.length);
    }
  } else if (hasPercent) {
    appendPercentEncodedSchemeSpans(text, 0, text.length, spans, 0);
  }

  appendProtocolRelativeSpans(text, spans);
  appendScpAuthoritySpans(text, spans);

  if (SIGNED_ASSET_PATH_RE.test(text)) {
    const priorCount = spans.length;
    let priorIdx = 0;
    HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = 0;
    for (
      let match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(text);
      match !== null;
      match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(text)
    ) {
      const start = match.index;
      const rawEnd = start + match[0].length;
      const end = trimPairedTrailingDelimiters(text, start, rawEnd, start);
      const trimmed = text.slice(start, end);
      if (trimmed.length === 0) continue;
      while (priorIdx < priorCount && spans[priorIdx]!.end <= start) {
        priorIdx += 1;
      }
      if (priorIdx < priorCount && spans[priorIdx]!.start < end) continue;
      spans.push({
        start,
        end,
        replacement: redactEndpointHost(trimmed),
      });
    }
    if (spans.length > priorCount && priorCount > 0) {
      spans.sort((a, b) => a.start - b.start);
    }
  }

  if (hasPercent && ENCODED_SIGNED_ASSET_TRIGGER_RE.test(text)) {
    const priorCount = spans.length;
    let priorIdx = 0;
    ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = 0;
    for (
      let match = ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.exec(text);
      match !== null;
      match = ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.exec(text)
    ) {
      const start = match.index;
      const rawEnd = start + match[0].length;
      const end = trimPairedTrailingDelimiters(text, start, rawEnd, start);
      const trimmed = text.slice(start, end);
      if (trimmed.length === 0) continue;
      while (priorIdx < priorCount && spans[priorIdx]!.end <= start) {
        priorIdx += 1;
      }
      if (priorIdx < priorCount && spans[priorIdx]!.start < end) continue;
      const decoded = safeDecodeURIComponentBounded(trimmed);
      if (!SIGNED_ASSET_PATH_RE.test(decoded)) continue;
      spans.push({
        start,
        end,
        replacement: redactEndpointHost(decoded),
      });
    }
    if (spans.length > priorCount && priorCount > 0) {
      spans.sort((a, b) => a.start - b.start);
    }
  }

  return spans;
}

function redactInlineTokensOnly(
  value: string,
  replaceToken: (token: string) => string = formatRedactedSensitivePlaceholder,
): string {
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
  const segments: Array<InlineSensitiveSegment> = [];
  let cursor = 0;
  for (const match of value.matchAll(INLINE_SENSITIVE_TOKEN_RE)) {
    let start = match.index;
    let token = match[0];
    if (isInlineEmailToken(token)) {
      let trimmed = token.replace(/[.,;!?]+$/u, "");
      // When an encoded email appears inside an encoded query value (e.g. `...%3Femail%3Dalice%2540example.com`),
      // advance past the last percent-encoded delimiter before the `@` / `%40` / `%2540` separator.
      if (trimmed.includes("%")) {
        const sepMatch = /@|%(?:25)?40/iu.exec(trimmed);
        if (sepMatch !== null && sepMatch.index > 0) {
          const localPart = trimmed.slice(0, sepMatch.index);
          let lastDelimEnd = -1;
          ENCODED_EMAIL_DELIM_RE.lastIndex = 0;
          for (
            let dm = ENCODED_EMAIL_DELIM_RE.exec(localPart);
            dm !== null;
            dm = ENCODED_EMAIL_DELIM_RE.exec(localPart)
          ) {
            lastDelimEnd = dm.index + dm[0].length;
          }
          if (lastDelimEnd > 0 && lastDelimEnd < sepMatch.index) {
            start += lastDelimEnd;
            trimmed = trimmed.slice(lastDelimEnd);
          }
        }
      }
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
      /^[a-z][a-z0-9+.-]*:\/\/\S/iu.test(trimmed) ||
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
