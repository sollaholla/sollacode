import { REDACTED_HOST, redactEndpointHost } from "./endpointRedaction.ts";

const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRIVATE_HOST_SUFFIX_RE =
  /\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)$/i;
// Left-anchored and dot-disjoint domain labels keep scanning strictly O(n) on
// arbitrarily long non-matching inputs (no quadratic backtracking).
const EMAIL_LOCAL_EXCLUDED = String.raw`\s@<>()[\],;:"':/?=&#`;
const INLINE_EMAIL_PATTERN = String.raw`(?<![^${EMAIL_LOCAL_EXCLUDED}])[^${EMAIL_LOCAL_EXCLUDED}]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+`;
const INLINE_IPV4_PATTERN = String.raw`(?<![a-z0-9])(?:\d{1,3}\.){3}\d{1,3}(?![a-z0-9])`;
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
const INLINE_IPV6_PATTERN = String.raw`(?:\[${INLINE_IPV6_CORE_PATTERN}\]|(?:(?<![0-9a-z:])(?<![0-9a-z]_{1,2})|${INLINE_IPV6_LABEL_LOOKBEHIND})(?:${IPV6_HEAD_PATTERN}|${IPV6_LEADING_DOUBLE_COLON_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_WORD_LABEL_LOOKBEHIND}(?:${IPV6_FULL_EIGHT_GROUP_PATTERN}|${IPV6_FULL_IPV4_MAPPED_PATTERN})${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY}|${INLINE_IPV6_TRIPLE_COLON_LABEL_LOOKBEHIND}${IPV6_LEADING_DOUBLE_COLON_PATTERN}${INLINE_IPV6_ZONE_PATTERN}${INLINE_IPV6_TRAILING_BOUNDARY})`;
const INLINE_PRIVATE_HOST_PATTERN = String.raw`(?<![a-z0-9.-])(?<![a-z0-9]_{1,2})[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:localhost|ts\.net|home\.arpa|local|lan|home|internal|corp|intranet)(?![a-z0-9-]|_{1,2}[a-z0-9]|\.[a-z0-9])`;
const INLINE_SENSITIVE_TOKEN_RE = new RegExp(
  `(?:${INLINE_EMAIL_PATTERN}|${INLINE_IPV6_PATTERN}|${INLINE_IPV4_PATTERN}|${INLINE_PRIVATE_HOST_PATTERN})`,
  "giu",
);
const STRICT_EMAIL_RE = /^[^\s@<>()[\],;:"':/?=&#]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;
const SCP_AUTHORITY_INLINE_RE = new RegExp(
  String.raw`(?<![^\s<>()"'\x60[\]:=,;/?&#])[^\s@:/<>()"'\x60[\]:=,;/?&#]+@(?:${SCP_BRACKETED_IPV6_PATTERN}|[a-z0-9._-]+):(?:[^\s<>()"'\x60[\],;&?#:]|:(?!\/\/))+(?:[?#][^\s<>()"'\x60[\],;]+)?`,
  "giu",
);
const SIGNED_ASSET_PATH_RE = /\/api\/assets\//iu;
const SIGNED_ASSET_SEGMENT_INLINE_RE = /(\/api\/assets\/)[^/?#]+/giu;
const HOST_RELATIVE_SIGNED_ASSET_RE =
  /(?:\/api\/relay\/[^/\s<>()"'`[\]]+)?\/api\/assets\/[^\s<>()"'`[\]?#]+(?:[?#][^\s<>()"'`[\]]*)?/giu;

export interface SensitiveEndpointSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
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
    code === 0xfeff
  );
}

/**
 * Scans strictly O(n) from right after `scheme://` to find the end of a URL,
 * preserving balanced `(...)` and `[...]` inside URLs as well as unbalanced
 * brackets/parens inside userinfo before `@`, while stopping before enclosing
 * prose/Markdown delimiters (`)`, `]`).
 */
function scanSchemeUrlEnd(text: string, afterScheme: number, limit: number = text.length): number {
  const len = Math.min(text.length, limit);
  let lastAt = -1;
  for (let a = afterScheme; a < len; a += 1) {
    const code = text.charCodeAt(a);
    if (isUrlHardStop(code) || code === 47 || code === 63 || code === 35) {
      break;
    }
    if (code === 64) {
      lastAt = a;
    }
  }

  let parenDepth = 0;
  let bracketDepth = 0;
  let i = afterScheme;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isUrlHardStop(code)) break;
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
    // scheme start (ASCII letter on a non-alphanumeric boundary) so `1.https://`,
    // `123-https://`, `?q=123+https://`, and Markdown `_https://..._` all match
    // `https://` while `123https://` does not.
    for (let s = walkStart; s < colonIdx; s += 1) {
      if (!isAsciiAlpha(text.charCodeAt(s))) continue;
      const prevCode = s > 0 ? text.charCodeAt(s - 1) : -1;
      if (s === 0 || !isAsciiAlnum(prevCode)) {
        return { start: s, afterScheme: colonIdx + 3 };
      }
    }
    searchFrom = colonIdx + 3;
  }
  return null;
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
 * Collects SCP-like SSH authority spans in `text` in strictly O(n) time while:
 * - stopping before an outer `&` query separator (when `&` precedes both `?` and `#`);
 * - clamping before any path-embedded `scheme://` URL or subsequent prior span instead
 *   of discarding the SCP span on overlap.
 */
function appendScpAuthoritySpans(text: string, spans: SensitiveEndpointSpan[]): void {
  if (!text.includes("@") || !text.includes(":")) return;
  const priorCount = spans.length;
  let priorIdx = 0;
  SCP_AUTHORITY_INLINE_RE.lastIndex = 0;
  for (
    let match = SCP_AUTHORITY_INLINE_RE.exec(text);
    match !== null;
    match = SCP_AUTHORITY_INLINE_RE.exec(text)
  ) {
    const start = match.index;
    let matchEnd = start + match[0].length;
    const outerAmpOffset = findOuterAmpCutoff(match[0]);
    if (outerAmpOffset !== -1) {
      matchEnd = start + outerAmpOffset;
    }

    // Clamp before a path-embedded `scheme://` (e.g. `git@prod-box:org/https://...`)
    // when no `?` or `#` starts earlier inside this SCP match. Slice to `matchEnd + 3`
    // so `indexOf("://")` never scans past this match into the rest of `text`.
    const rawSlice = text.slice(start, matchEnd);
    const probeSlice = text.slice(start, Math.min(text.length, matchEnd + 3));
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

    while (priorIdx < priorCount && spans[priorIdx]!.end <= start) {
      priorIdx += 1;
    }
    if (priorIdx < priorCount) {
      const prior = spans[priorIdx]!;
      if (prior.start <= start) continue;
      if (prior.start < matchEnd) {
        matchEnd = prior.start;
      }
    }

    if (matchEnd > start && matchEnd < start + match[0].length) {
      // Allow subsequent SCP authorities after `&` or clamped spans in the same token to match.
      SCP_AUTHORITY_INLINE_RE.lastIndex = matchEnd;
    }

    const trimmed = text.slice(start, matchEnd).replace(/[.,;!?]+$/u, "");
    if (trimmed.length === 0 || !SCP_LIKE_AUTHORITY_RE.test(trimmed)) continue;
    spans.push({
      start,
      end: start + trimmed.length,
      replacement: redactScpAuthority(trimmed),
    });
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
 * Trims trailing sentence punctuation (`.,;!?` and prose `:`) and paired
 * Markdown/brace delimiters (`_`, `*`, `~`, `}`) off a scanned URL, plus any
 * stray trailing non-DNS prose delimiters (`_`, `*`, `~`, `}`) directly attached
 * to a bare-origin host — while keeping legitimate path underscores like
 * `https://docs.example.com/foo_bar_`.
 */
function trimUrlTrailingDelimiters(
  text: string,
  urlStart: number,
  afterScheme: number,
  rawEnd: number,
): number {
  let end = rawEnd;
  let openUnderscore = 0;
  let openStar = 0;
  let openTilde = 0;
  let openBrace = 0;
  let i = urlStart - 1;
  while (i >= 0) {
    const ch = text[i];
    if (ch === "_") openUnderscore += 1;
    else if (ch === "*") openStar += 1;
    else if (ch === "~") openTilde += 1;
    else if (ch === "{") openBrace += 1;
    else break;
    i -= 1;
  }

  while (end > afterScheme) {
    const ch = text[end - 1];
    if (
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
    break;
  }

  // Bare-origin URL (no `/`, `?`, `#` after `://`): strip stray non-DNS trailing delimiters on the host.
  if (afterScheme < end) {
    let hasPathQueryOrHash = false;
    for (let j = afterScheme; j < end; j += 1) {
      const ch = text[j];
      if (ch === "/" || ch === "?" || ch === "#") {
        hasPathQueryOrHash = true;
        break;
      }
    }
    if (!hasPathQueryOrHash) {
      while (end > afterScheme) {
        const ch = text[end - 1];
        if (
          ch === "_" ||
          ch === "*" ||
          ch === "~" ||
          ch === "}" ||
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
  }

  return end;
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
  const hasNestedScp = pathname.includes("@") && pathname.includes(":");
  if (!hasNestedScheme && !hasNestedScp) return base;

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

  if (text.includes("://")) {
    let cursor = 0;
    const len = text.length;
    while (cursor < len) {
      const found = findNextSchemePrefix(text, cursor, len);
      if (found === null) break;
      const { start, afterScheme } = found;
      const rawEnd = scanSchemeUrlEnd(text, afterScheme);
      cursor = Math.max(afterScheme, rawEnd);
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
        collectNestedSensitiveSchemeSpans(text, afterScheme, trimmedEnd, spans);
      }
    }
  }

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
      const trimmed = match[0].replace(/[.,;!?]+$/u, "");
      if (trimmed.length === 0) continue;
      const start = match.index;
      const end = start + trimmed.length;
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
    const host = parsed.hostname
      .replace(/^\[|\]$/g, "")
      .replace(/[._*~}]+$/u, "")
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
