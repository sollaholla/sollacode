import { REDACTED_HOST, redactEndpointHost } from "./endpointRedaction.ts";

export interface SensitiveEndpointSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

export type SensitiveUrlPredicate = (value: string | null | undefined) => boolean;

export const UNICODE_PROSE_STOP_CLASS = "«»–—‘’“”、。〈〉《》「」『』【】！（），：；？";
// Percent-encoded ASCII delimiters for inline email local-part boundaries (adds `%5C` `\`,
// keeps `%25` itself and `%2B`/`%2D`/`%2E` excluded so `alice%2Btag@example.com` stays intact).
export const PCT_EMAIL_DELIM_HEX = "(?:0[9ad]|2[0236789acf]|3[a-f]|40|5[bcd]|60|7[b-e])";
// Percent-encoded ASCII delimiters for inline IPv4/IPv6/private-host boundaries (includes
// `%21` `!`, `%24` `$`, `%2B` `+`, `%2D` `-`, `%5C` `\`, `%5E` `^`; keeps `%2E` `.` excluded for versions).
export const PCT_HOST_DELIM_HEX = "(?:0[9ad]|2[012346789abcdf]|3[a-f]|40|5[bcde]|60|7[b-e])";
// Percent-encoded URL delimiters that must not be swallowed into an IPv6 `%zone` suffix
// (keeps `%40`, `%40eth0`, `%400`, and `%2540` Windows/numeric zone IDs intact).
const IPV6_ZONE_EXCLUDED_PCT = "(?:0[9ad]|2[012346789abcdf]|3[a-f]|5[bcde]|60|7[b-e])";
export const INLINE_IPV6_ZONE_PATTERN = String.raw`(?:%(?!(?:25)?${IPV6_ZONE_EXCLUDED_PCT})[0-9a-z](?:[0-9a-z_-]*[0-9a-z-])?(?:\.[0-9a-z](?:[0-9a-z_-]*[0-9a-z-])?)*)?`;
const SCP_BRACKETED_IPV6_PATTERN = String.raw`\[[0-9a-f:.]+${INLINE_IPV6_ZONE_PATTERN}\]`;
export const SCP_LIKE_AUTHORITY_RE = new RegExp(
  String.raw`^[^/\s@]+@(?:${SCP_BRACKETED_IPV6_PATTERN}|[^:/\s]+):`,
  "i",
);
export const SIGNED_ASSET_PATH_RE = /\/api\/assets\//iu;

const SIGNED_ASSET_SEGMENT_INLINE_RE = /(\/api\/assets\/)[^/?#]+/giu;
const SCP_USER_DELIM = String.raw`\s<>()"'\x60[\]:=,;/?&#*~{}|${UNICODE_PROSE_STOP_CLASS}`;
const SCP_USER_DELIM_CHAR_RE = new RegExp(String.raw`[${SCP_USER_DELIM}]`, "u");
const SCP_AUTHORITY_INLINE_RE = new RegExp(
  String.raw`(?<![^${SCP_USER_DELIM}])[^${SCP_USER_DELIM}@:/]+@(?:${SCP_BRACKETED_IPV6_PATTERN}|[a-z0-9._-]+):(?:[^\s<>()"'\x60[\],;&?#:${UNICODE_PROSE_STOP_CLASS}]|:(?!\/\/))+(?:[?#][^\s<>()"'\x60[\],;${UNICODE_PROSE_STOP_CLASS}]+)?`,
  "giu",
);
const HOST_RELATIVE_SIGNED_ASSET_RE = new RegExp(
  String.raw`(?:\/api\/relay\/[^/\s<>()"'\x60[\]${UNICODE_PROSE_STOP_CLASS}]+)?\/api\/assets\/[^\s<>()"'\x60[\]?#${UNICODE_PROSE_STOP_CLASS}]+(?:[?#][^\s<>()"'\x60[\]${UNICODE_PROSE_STOP_CLASS}]*)?`,
  "giu",
);
const RAW_OR_ENCODED_SLASH_PATTERN = String.raw`(?:\/|%(?:25)?2f)`;
const STRICT_ENCODED_SLASH_PATTERN = String.raw`%(?:25)?2f`;
/**
 * Matches `/api/assets/` ONLY when at least one of its three slashes is
 * percent-encoded (`%2F` or `%252F`), so an already-redacted raw `/api/assets/•••••/`
 * prefix is never re-matched and percent-decoded when the remaining path contains
 * literal `%20`, `%23`, `%2F`, etc.
 */
const STRICT_ENCODED_SIGNED_ASSET_PREFIX = String.raw`(?:${STRICT_ENCODED_SLASH_PATTERN}api${RAW_OR_ENCODED_SLASH_PATTERN}assets${RAW_OR_ENCODED_SLASH_PATTERN}|\/api${STRICT_ENCODED_SLASH_PATTERN}assets${RAW_OR_ENCODED_SLASH_PATTERN}|\/api\/assets${STRICT_ENCODED_SLASH_PATTERN})`;
const ENCODED_SIGNED_ASSET_TRIGGER_RE = new RegExp(STRICT_ENCODED_SIGNED_ASSET_PREFIX, "iu");
const ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE = new RegExp(
  String.raw`(?:${RAW_OR_ENCODED_SLASH_PATTERN}api${RAW_OR_ENCODED_SLASH_PATTERN}relay${RAW_OR_ENCODED_SLASH_PATTERN}[a-z0-9._-]+)?${STRICT_ENCODED_SIGNED_ASSET_PREFIX}[^\s<>()"'\x60[\],;&?#${UNICODE_PROSE_STOP_CLASS}]+(?:[?#][^\s<>()"'\x60[\],;${UNICODE_PROSE_STOP_CLASS}]*)?`,
  "giu",
);

export function isUnicodeProseStop(code: number): boolean {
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

function eqAsciiCi(text: string, pos: number, lowerAscii: number): boolean {
  const c = text.charCodeAt(pos);
  return c === lowerAscii || (lowerAscii >= 97 && lowerAscii <= 122 && c === lowerAscii - 32);
}

type GfmTableLineChecker = (pos: number) => boolean;
const NEVER_GFM_TABLE_LINE: GfmTableLineChecker = () => false;

type EncodedAmpOwnershipChecker = (pos: number) => boolean;
const ALWAYS_OWN_ENCODED_AMP: EncodedAmpOwnershipChecker = () => true;

/**
 * Returns true when `text[pipeIdx]` is escaped by an odd run of immediately preceding
 * backslashes (`\|`, `\\\|`), and false for unescaped or even-backslash pipes (`|`, `\\|`).
 * Strictly O(1) amortized across a line because distinct pipes scan disjoint `\` runs.
 */
function isEscapedPipe(text: string, pipeIdx: number, floor: number = 0): boolean {
  let backslashes = 0;
  let i = pipeIdx - 1;
  while (i >= floor && text.charCodeAt(i) === 92) {
    backslashes += 1;
    i -= 1;
  }
  return (backslashes & 1) === 1;
}

/**
 * Returns an O(n)-amortized predicate that classifies whether the line enclosing `pos`
 * is a genuine GFM table row (starts with optional horizontal whitespace / blockquote `>`
 * followed by `|` and contains at least one more unescaped `|` later on the same line),
 * so shell pipelines (`echo ok | curl ...`) and pipe-delimited logs are never misclassified
 * while GFM tables of arbitrary cell width preserve column separators.
 */
function createGfmTableLineChecker(text: string): GfmTableLineChecker {
  if (!text.includes("|")) return NEVER_GFM_TABLE_LINE;
  let cachedStart = -1;
  let cachedEnd = -1;
  let cachedIsTable = false;
  return (pos: number): boolean => {
    if (pos >= cachedStart && pos <= cachedEnd) {
      return cachedIsTable;
    }
    let lineStart = pos;
    while (lineStart > 0) {
      const c = text.charCodeAt(lineStart - 1);
      if (c === 10 || c === 13) break;
      lineStart -= 1;
    }
    let lineEnd = pos;
    while (lineEnd < text.length) {
      const c = text.charCodeAt(lineEnd);
      if (c === 10 || c === 13) break;
      lineEnd += 1;
    }
    cachedStart = lineStart;
    cachedEnd = lineEnd;

    let cur = lineStart;
    while (cur < lineEnd) {
      const c = text.charCodeAt(cur);
      if (c === 32 || c === 9 || c === 62) {
        cur += 1;
        continue;
      }
      break;
    }
    if (cur >= lineEnd || text.charCodeAt(cur) !== 124) {
      cachedIsTable = false;
      return false;
    }
    let foundSecondPipe = false;
    for (let i = cur + 1; i < lineEnd; i += 1) {
      if (text.charCodeAt(i) === 124 && !isEscapedPipe(text, i, cur + 1)) {
        foundSecondPipe = true;
        break;
      }
    }
    cachedIsTable = foundSecondPipe;
    return foundSecondPipe;
  };
}

function isAmpContextListStop(code: number): boolean {
  return (
    code === 44 || // ,
    code === 59 || // ;
    code === 41 || // )
    code === 93 || // ]
    code === 125 // }
  );
}

/** Returns true when `text[closeIdx]` (`]`) closes a bracketed IPv6 literal (`@[::1]` or `//[::1]`). */
function isBracketedIpv6Close(text: string, closeIdx: number): boolean {
  let hasColon = false;
  const floor = Math.max(0, closeIdx - 64);
  for (let i = closeIdx - 1; i >= floor; i -= 1) {
    const c = text.charCodeAt(i);
    if (c === 91) {
      // Preceded by `@` (SCP) or `//` (URL authority)
      if (i > 0 && text.charCodeAt(i - 1) === 64) return hasColon;
      if (i >= 2 && text.charCodeAt(i - 1) === 47 && text.charCodeAt(i - 2) === 47) {
        return hasColon;
      }
      return false;
    }
    if (c === 58) {
      hasColon = true;
      continue;
    }
    if (!isAsciiAlnum(c) && c !== 46 && c !== 37 && c !== 45 && c !== 95) {
      return false;
    }
  }
  return false;
}

function isLeadingWrapperIdentChar(code: number): boolean {
  return isAsciiAlnum(code) || code === 45 || code === 46 || code === 95; // - . _
}

function isLeadingAttrKeyChar(code: number): boolean {
  return isLeadingWrapperIdentChar(code) || code === 58; // + : (e.g. xlink:href=)
}

/**
 * Matches an SCP-like authority (`user@host:` or `user@[ipv6]:`) starting at
 * `start` within `[start, end)` and returns the index of the path-introducing `:`,
 * or `-1` if `text[start..end)` does not start with an SCP authority.
 */
function findLeadingScpColon(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const c = text.charCodeAt(i);
    if (c === 64) break; // @
    if (c === 47 || c === 63 || c === 35 || c === 38 || c === 58 || c === 61) return -1;
    i += 1;
  }
  if (i === start || i >= end || text.charCodeAt(i) !== 64) return -1;
  const hostStart = i + 1;
  if (hostStart >= end) return -1;
  if (text.charCodeAt(hostStart) === 91) {
    const closeBracket = text.indexOf("]", hostStart + 1);
    if (closeBracket === -1 || closeBracket + 1 >= end) return -1;
    if (text.charCodeAt(closeBracket + 1) !== 58) return -1;
    if (
      closeBracket + 3 < end &&
      text.charCodeAt(closeBracket + 2) === 47 &&
      text.charCodeAt(closeBracket + 3) === 47
    ) {
      return -1;
    }
    return closeBracket + 1;
  }
  let h = hostStart;
  while (h < end) {
    const c = text.charCodeAt(h);
    if (c === 58) break; // :
    if (!isAsciiAlnum(c) && c !== 45 && c !== 46 && c !== 95) return -1;
    h += 1;
  }
  if (h === hostStart || h >= end || text.charCodeAt(h) !== 58) return -1;
  if (h + 2 < end && text.charCodeAt(h + 1) === 47 && text.charCodeAt(h + 2) === 47) {
    return -1;
  }
  return h;
}

/**
 * Returns an O(n)-amortized predicate deciding whether a percent-encoded URL
 * starting at `pos` owns a trailing raw `&...` continuation after an encoded
 * `%3F`/`%23`/`%253F`/`%2523` query or fragment delimiter.
 *
 * Returns `true` when `pos` is not preceded by `=`/`%3D`/`%253D`, OR when `pos`
 * lies inside an enclosing outer URL's pathname (direct `scheme://host/...`,
 * `/...`, `//host/...`, SCP `user@host:...`, or wrapped by `attr=`, `fn(`,
 * `arr[`, `obj{`, `label:` with no preceding `&`, `?`, or `#`).
 * Returns `false` for genuine outer `?query`/`#fragment` parameters and bare
 * `key=val&key2=val2` query snippets so sibling outer params like `&state=public`
 * stay intact.
 */
function createEncodedAmpOwnershipChecker(
  text: string,
  isGfmTableLine: GfmTableLineChecker,
): EncodedAmpOwnershipChecker {
  let cachedStart = -1;
  let cachedEnd = -1;
  let cachedFirstPathSlash = -1;
  let cachedFirstStop = -1;

  return (pos: number): boolean => {
    if (isPrecededByParamEquals(text, pos) === 0) {
      return true;
    }
    if (pos < cachedStart || pos >= cachedEnd) {
      const stopAtPipe = isGfmTableLine(pos);
      let tokenStart = pos;
      while (tokenStart > 0) {
        const prev = text.charCodeAt(tokenStart - 1);
        if (isUrlHardStop(prev)) break;
        if (
          isAmpContextListStop(prev) &&
          !(prev === 93 && isBracketedIpv6Close(text, tokenStart - 1))
        ) {
          break;
        }
        if (stopAtPipe && prev === 124 && !isEscapedPipe(text, tokenStart - 1, 0)) break;
        if (
          prev === 40 &&
          tokenStart >= 2 &&
          (text.charCodeAt(tokenStart - 2) === 63 || text.charCodeAt(tokenStart - 2) === 35)
        ) {
          break;
        }
        tokenStart -= 1;
      }
      let tokenEnd = pos;
      while (tokenEnd < text.length) {
        const cur = text.charCodeAt(tokenEnd);
        if (isUrlHardStop(cur)) break;
        if (isAmpContextListStop(cur) && !(cur === 93 && isBracketedIpv6Close(text, tokenEnd))) {
          break;
        }
        if (stopAtPipe && cur === 124 && !isEscapedPipe(text, tokenEnd, 0)) break;
        tokenEnd += 1;
      }

      // Peel up to 8 outer syntax wrappers (`(`, `[`, `{`, `*`, `_`, `~`, `:`, `attr=`,
      // `xlink:href=`, `fn(`, `arr[`, `obj{`, `label:`) to locate the enclosing URL/SCP start.
      let urlStart = tokenStart;
      let startedWithParamKey = false;
      for (let step = 0; step < 8 && urlStart < tokenEnd; step += 1) {
        let next = urlStart;
        while (next < tokenEnd) {
          const c = text.charCodeAt(next);
          if (c === 40 || c === 91 || c === 123 || c === 42 || c === 95 || c === 126 || c === 58) {
            next += 1;
            continue;
          }
          break;
        }
        if (next > urlStart) {
          urlStart = next;
          continue;
        }

        const schemeHere = findNextSchemePrefix(text, urlStart, Math.min(tokenEnd, urlStart + 32));
        if (
          (schemeHere !== null && schemeHere.start === urlStart) ||
          text.charCodeAt(urlStart) === 47 ||
          findLeadingScpColon(text, urlStart, tokenEnd) !== -1
        ) {
          break;
        }

        let k = urlStart;
        while (k < tokenEnd && isLeadingAttrKeyChar(text.charCodeAt(k))) {
          k += 1;
        }
        if (k > urlStart && k < tokenEnd) {
          const delim = text.charCodeAt(k);
          if (delim === 61) {
            urlStart = k + 1;
            startedWithParamKey = true;
            continue;
          }
          if (delim === 40 || delim === 91 || delim === 123) {
            urlStart = k + 1;
            continue;
          }
        }

        let cIdx = urlStart;
        while (cIdx < tokenEnd && isLeadingWrapperIdentChar(text.charCodeAt(cIdx))) {
          cIdx += 1;
        }
        if (
          cIdx > urlStart &&
          cIdx < tokenEnd &&
          text.charCodeAt(cIdx) === 58 &&
          !(
            cIdx + 2 < tokenEnd &&
            text.charCodeAt(cIdx + 1) === 47 &&
            text.charCodeAt(cIdx + 2) === 47
          )
        ) {
          urlStart = cIdx + 1;
          continue;
        }
        break;
      }

      let firstPathSlash = -1;
      let firstStop = -1;
      const tokenScheme = findNextSchemePrefix(text, urlStart, tokenEnd);
      const scpColon =
        tokenScheme !== null && tokenScheme.start === urlStart
          ? -1
          : findLeadingScpColon(text, urlStart, tokenEnd);

      if (tokenScheme !== null && tokenScheme.start === urlStart) {
        for (let i = tokenScheme.afterScheme; i < tokenEnd; i += 1) {
          const c = text.charCodeAt(i);
          if (c === 47) {
            firstPathSlash = i;
            break;
          }
          if (c === 63 || c === 35 || (startedWithParamKey && c === 38)) {
            break;
          }
        }
      } else if (urlStart < tokenEnd && text.charCodeAt(urlStart) === 47) {
        if (urlStart + 1 < tokenEnd && text.charCodeAt(urlStart + 1) === 47) {
          for (let i = urlStart + 2; i < tokenEnd; i += 1) {
            const c = text.charCodeAt(i);
            if (c === 47) {
              firstPathSlash = i;
              break;
            }
            if (c === 63 || c === 35 || (startedWithParamKey && c === 38)) {
              break;
            }
          }
        } else {
          firstPathSlash = urlStart;
        }
      } else if (scpColon !== -1) {
        firstPathSlash = scpColon;
      }

      for (let i = urlStart; i < tokenEnd; i += 1) {
        const c = text.charCodeAt(i);
        if (c === 63 || c === 35 || (startedWithParamKey && c === 38)) {
          firstStop = i;
          break;
        }
      }

      cachedStart = tokenStart;
      cachedEnd = tokenEnd;
      cachedFirstPathSlash = firstPathSlash;
      cachedFirstStop = firstStop;
    }

    return (
      cachedFirstPathSlash !== -1 &&
      pos > cachedFirstPathSlash &&
      (cachedFirstStop === -1 || pos < cachedFirstStop)
    );
  };
}

/**
 * Scans strictly O(n) from right after `scheme://` (or `//`) to find the end of a URL,
 * preserving balanced `(...)` and `[...]` inside URLs as well as unbalanced
 * brackets/parens inside userinfo before `@`, while stopping before enclosing
 * prose/Markdown delimiters (`)`, `]`), optional outer `&`, and GFM table pipes `|`.
 */
function scanSchemeUrlEnd(
  text: string,
  afterScheme: number,
  limit: number = text.length,
  stopAtOuterAmp: boolean = false,
  stopAtPipe: boolean = false,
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
      (stopAtOuterAmp && code === 38) ||
      (stopAtPipe && code === 124 && !isEscapedPipe(text, a, 0))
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
    if (stopAtPipe && code === 124 && !isEscapedPipe(text, i, 0)) break;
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

/**
 * Finds the leftmost valid RFC 3986 scheme start within `[walkStart, colonIdx)`.
 * Treats a preceding `%XX` or double-encoded `%25XX` escape (such as `%3D` `=`,
 * `%2F` `/`, `%253D`) as a delimiter boundary so nested encoded URLs like
 * `%3Dhttps%253A%252F%252F10.0.0.1` or `%2Fhttp://10.0.0.1` resolve cleanly.
 */
function findSchemeStartInRange(text: string, walkStart: number, colonIdx: number): number {
  if (walkStart > 0 && text.charCodeAt(walkStart - 1) === 37) {
    if (
      walkStart + 4 < colonIdx &&
      text.charCodeAt(walkStart) === 50 &&
      text.charCodeAt(walkStart + 1) === 53 &&
      isHexDigit(text.charCodeAt(walkStart + 2)) &&
      isHexDigit(text.charCodeAt(walkStart + 3)) &&
      isAsciiAlpha(text.charCodeAt(walkStart + 4))
    ) {
      return walkStart + 4;
    }
    if (
      walkStart + 2 < colonIdx &&
      isHexDigit(text.charCodeAt(walkStart)) &&
      isHexDigit(text.charCodeAt(walkStart + 1)) &&
      isAsciiAlpha(text.charCodeAt(walkStart + 2))
    ) {
      return walkStart + 2;
    }
  }
  for (let s = walkStart; s < colonIdx; s += 1) {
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
 * backward scan bounded by `searchFrom` (every character visited at most twice).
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
    const schemeStart = findSchemeStartInRange(text, walkStart, colonIdx);
    if (schemeStart !== -1) {
      return { start: schemeStart, afterScheme: colonIdx + 3 };
    }
    searchFrom = colonIdx + 3;
  }
  return null;
}

/** Matches `:` (1), `%3A` (3), or `%253A` (5) case-insensitively; returns matched length or 0. */
function matchEncodedColonLen(text: string, pos: number, limit: number): number {
  if (pos >= limit) return 0;
  const c = text.charCodeAt(pos);
  if (c === 58) return 1;
  if (c === 37) {
    if (pos + 3 <= limit && text.charCodeAt(pos + 1) === 51 && eqAsciiCi(text, pos + 2, 97)) {
      return 3;
    }
    if (
      pos + 5 <= limit &&
      text.charCodeAt(pos + 1) === 50 &&
      text.charCodeAt(pos + 2) === 53 &&
      text.charCodeAt(pos + 3) === 51 &&
      eqAsciiCi(text, pos + 4, 97)
    ) {
      return 5;
    }
  }
  return 0;
}

/** Matches `/` (1), `%2F` (3), or `%252F` (5) case-insensitively; returns matched length or 0. */
function matchEncodedSlashLen(text: string, pos: number, limit: number): number {
  if (pos >= limit) return 0;
  const c = text.charCodeAt(pos);
  if (c === 47) return 1;
  if (c === 37) {
    if (pos + 3 <= limit && text.charCodeAt(pos + 1) === 50 && eqAsciiCi(text, pos + 2, 102)) {
      return 3;
    }
    if (
      pos + 5 <= limit &&
      text.charCodeAt(pos + 1) === 50 &&
      text.charCodeAt(pos + 2) === 53 &&
      text.charCodeAt(pos + 3) === 50 &&
      eqAsciiCi(text, pos + 4, 102)
    ) {
      return 5;
    }
  }
  return 0;
}

/**
 * Matches all single-, double-, and mixed-encoded scheme separators anchored on `%`
 * (every non-raw combination of `: | %3A | %253A` followed by two `/ | %2F | %252F`).
 */
function matchPercentEncodedSchemeSep(
  text: string,
  pctIdx: number,
  searchFrom: number,
  limit: number,
): { readonly colonIdx: number; readonly afterScheme: number } | null {
  // 1. `%3A` or `%253A` followed by two (raw or single/double encoded) slashes.
  const colonLen = matchEncodedColonLen(text, pctIdx, limit);
  if (colonLen > 1) {
    const s1 = matchEncodedSlashLen(text, pctIdx + colonLen, limit);
    if (s1 > 0) {
      const s2 = matchEncodedSlashLen(text, pctIdx + colonLen + s1, limit);
      if (s2 > 0) {
        return { colonIdx: pctIdx, afterScheme: pctIdx + colonLen + s1 + s2 };
      }
    }
  }

  // 2. Raw `:` followed by encoded 1st slash (`%2F` | `%252F`) and any 2nd slash.
  if (pctIdx > searchFrom && text.charCodeAt(pctIdx - 1) === 58) {
    const s1 = matchEncodedSlashLen(text, pctIdx, limit);
    if (s1 > 1) {
      const s2 = matchEncodedSlashLen(text, pctIdx + s1, limit);
      if (s2 > 0) {
        return { colonIdx: pctIdx - 1, afterScheme: pctIdx + s1 + s2 };
      }
    }
  }

  // 3. Raw `:/` followed by encoded 2nd slash (`%2F` | `%252F`).
  if (
    pctIdx >= searchFrom + 2 &&
    text.charCodeAt(pctIdx - 2) === 58 &&
    text.charCodeAt(pctIdx - 1) === 47
  ) {
    const s2 = matchEncodedSlashLen(text, pctIdx, limit);
    if (s2 > 1) {
      return { colonIdx: pctIdx - 2, afterScheme: pctIdx + s2 };
    }
  }

  return null;
}

function findNextPercentEncodedSchemePrefix(
  text: string,
  from: number,
  limit: number,
): { readonly start: number; readonly afterScheme: number } | null {
  let searchFrom = from;
  while (searchFrom < limit) {
    const pctIdx = text.indexOf("%", searchFrom);
    if (pctIdx === -1 || pctIdx >= limit) return null;
    const sep = matchPercentEncodedSchemeSep(text, pctIdx, searchFrom, limit);
    if (sep === null) {
      searchFrom = pctIdx + 1;
      continue;
    }
    const { colonIdx, afterScheme } = sep;
    let walkStart = colonIdx;
    while (walkStart > searchFrom && isSchemeContChar(text.charCodeAt(walkStart - 1))) {
      walkStart -= 1;
    }
    const schemeStart = findSchemeStartInRange(text, walkStart, colonIdx);
    if (schemeStart !== -1) {
      return { start: schemeStart, afterScheme };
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

function hasUrlPathQueryOrHash(text: string, start: number, end: number): boolean {
  for (let j = start; j < end; j += 1) {
    const ch = text[j];
    if (ch === "/" || ch === "?" || ch === "#") {
      return true;
    }
  }
  return false;
}

/**
 * Strips stray non-DNS trailing prose/Markdown/table delimiters off a bare-origin
 * host (`_` `*` `~` `}` `|` `^` `.` `,` `;` `!` `?` and single `:`).
 */
function trimBareOriginTrailingDelimiters(text: string, minEnd: number, rawEnd: number): number {
  let end = rawEnd;
  while (end > minEnd) {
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
      (ch === ":" && end - 1 > minEnd && text[end - 2] !== ":")
    ) {
      end -= 1;
      continue;
    }
    break;
  }
  return end;
}

/**
 * Trims trailing sentence punctuation (`.,;!?`, and optionally prose `:`) and
 * paired Markdown/table/brace delimiters (`_`, `*`, `~`, `}`, `|`) matched by
 * openers before `openerPos` (including table-cell pipes earlier on the same line).
 */
function trimPairedTrailingDelimiters(
  text: string,
  openerPos: number,
  rawEnd: number,
  minEnd: number,
  trimSingleColon: boolean = false,
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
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
  if (
    openPipe === 0 &&
    end > minEnd &&
    text[end - 1] === "|" &&
    !isEscapedPipe(text, end - 1, 0) &&
    isGfmTableLine(openerPos)
  ) {
    openPipe = 1;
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
    if (ch === "|" && openPipe > 0 && !isEscapedPipe(text, end - 1, 0)) {
      openPipe -= 1;
      end -= 1;
      continue;
    }
    break;
  }

  return end;
}

function trimUrlTrailingDelimiters(
  text: string,
  urlStart: number,
  afterScheme: number,
  rawEnd: number,
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
): number {
  const end = trimPairedTrailingDelimiters(
    text,
    urlStart,
    rawEnd,
    afterScheme,
    true,
    isGfmTableLine,
  );
  if (afterScheme < end && !hasUrlPathQueryOrHash(text, afterScheme, end)) {
    return trimBareOriginTrailingDelimiters(text, afterScheme, end);
  }
  return end;
}

function isPrecededByParamEquals(text: string, pos: number): number {
  if (pos >= 1 && text.charCodeAt(pos - 1) === 61) return 1; // =
  if (
    pos >= 3 &&
    text.charCodeAt(pos - 3) === 37 &&
    text.charCodeAt(pos - 2) === 51 &&
    (text.charCodeAt(pos - 1) === 68 || text.charCodeAt(pos - 1) === 100) // %3D / %3d
  ) {
    return 3;
  }
  if (
    pos >= 5 &&
    text.charCodeAt(pos - 5) === 37 &&
    text.charCodeAt(pos - 4) === 50 &&
    text.charCodeAt(pos - 3) === 53 &&
    text.charCodeAt(pos - 2) === 51 &&
    (text.charCodeAt(pos - 1) === 68 || text.charCodeAt(pos - 1) === 100) // %253D / %253d
  ) {
    return 5;
  }
  return 0;
}

/**
 * Trims a preceding query/fragment parameter key (`&next2=`, `?cb=`, `#r=`,
 * `&cb%3D`, `&cb%253D`, or direct `&`/`?`/`#`) before `nextStart`, returning the
 * trimmed segment limit and the raw outer separator (`"&"` | `"?"` | `"#"` | `""`).
 */
function trimParamSeparatorBeforeNext(
  text: string,
  currentStart: number,
  nextStart: number,
): { readonly limit: number; readonly sepChar: string } {
  const eqLen = isPrecededByParamEquals(text, nextStart);
  if (eqLen > 0) {
    let back = nextStart - eqLen - 1;
    while (back > currentStart) {
      const ch = text[back];
      if (ch === "&" || ch === "#" || ch === "?") {
        return { limit: back, sepChar: ch };
      }
      if (ch === "/" || ch === "%") {
        // Stop walking if we crossed a path slash or encoded delimiter (not an outer raw `&`).
        break;
      }
      back -= 1;
    }
    return { limit: nextStart, sepChar: "" };
  }
  const prev = nextStart > currentStart ? text[nextStart - 1] : "";
  if (prev === "&" || prev === "#" || prev === "?") {
    return { limit: nextStart - 1, sepChar: prev };
  }
  return { limit: nextStart, sepChar: "" };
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
  if (h1 === 50 && h2 === 53 && pctIdx + 5 <= limit) {
    return isStopPair(text.charCodeAt(pctIdx + 3), text.charCodeAt(pctIdx + 4));
  }
  return false;
}

function isEncodedQueryOrHash(text: string, pctIdx: number, limit: number): boolean {
  if (pctIdx + 3 > limit || text.charCodeAt(pctIdx) !== 37) return false;
  const h1 = text.charCodeAt(pctIdx + 1);
  const h2 = text.charCodeAt(pctIdx + 2);
  if ((h1 === 51 && (h2 === 70 || h2 === 102)) || (h1 === 50 && h2 === 51)) return true; // %3F, %23
  if (h1 === 50 && h2 === 53 && pctIdx + 5 <= limit) {
    const d1 = text.charCodeAt(pctIdx + 3);
    const d2 = text.charCodeAt(pctIdx + 4);
    if ((d1 === 51 && (d2 === 70 || d2 === 102)) || (d1 === 50 && d2 === 51)) return true; // %253F, %2523
  }
  return false;
}

function isEncodedPathQueryOrHash(text: string, pctIdx: number, limit: number): boolean {
  if (pctIdx + 3 > limit || text.charCodeAt(pctIdx) !== 37) return false;
  const h1 = text.charCodeAt(pctIdx + 1);
  const h2 = text.charCodeAt(pctIdx + 2);
  if (h1 === 50 && (h2 === 70 || h2 === 102 || h2 === 51)) return true; // %2F, %23
  if (h1 === 51 && (h2 === 70 || h2 === 102)) return true; // %3F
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
  stopAtOuterAmp: boolean = true,
  stopAtPipe: boolean = false,
  encodedQueryOwnsAmp: boolean = false,
): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let seenPathQueryOrHash = false;
  let seenRawQueryOrHash = false;
  let i = afterScheme;
  while (i < limit) {
    const code = text.charCodeAt(i);
    if (
      isUrlHardStop(code) ||
      code === 44 || // ,
      code === 59 || // ;
      (stopAtPipe && code === 124 && !isEscapedPipe(text, i, 0)) ||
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
      if (encodedQueryOwnsAmp && !seenRawQueryOrHash && isEncodedQueryOrHash(text, i, limit)) {
        seenRawQueryOrHash = true;
        seenPathQueryOrHash = true;
      } else if (!seenPathQueryOrHash && isEncodedPathQueryOrHash(text, i, limit)) {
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
    } else if (code === 123) {
      braceDepth += 1;
    } else if (code === 125) {
      if (braceDepth > 0) braceDepth -= 1;
      else break;
    }
    i += 1;
  }
  return i;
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

function forEachUncoveredGap(
  textLength: number,
  spans: ReadonlyArray<SensitiveEndpointSpan>,
  priorCount: number,
  visit: (gapStart: number, gapEnd: number) => void,
): void {
  let gapStart = 0;
  for (let i = 0; i < priorCount; i += 1) {
    const prior = spans[i]!;
    if (prior.start > gapStart) {
      visit(gapStart, prior.start);
    }
    if (prior.end > gapStart) {
      gapStart = prior.end;
    }
  }
  if (gapStart < textLength) {
    visit(gapStart, textLength);
  }
}

function hasEncodedQueryOrHashInRange(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (text.charCodeAt(i) === 37 && isEncodedQueryOrHash(text, i, end)) {
      return true;
    }
  }
  return false;
}

/**
 * Redacts any percent-encoded `/api/assets/` segments nested inside an already-redacted
 * host-relative signed asset path, SCP path, or sensitive URL pathname.
 */
function redactNestedEncodedSignedAssets(value: string): string {
  if (!value.includes("%") || !ENCODED_SIGNED_ASSET_TRIGGER_RE.test(value)) {
    return value;
  }
  const encodedAssetSpans: SensitiveEndpointSpan[] = [];
  appendEncodedSignedAssetSpans(
    value,
    encodedAssetSpans,
    NEVER_GFM_TABLE_LINE,
    ALWAYS_OWN_ENCODED_AMP,
  );
  return encodedAssetSpans.length > 0 ? applyEndpointSpans(value, encodedAssetSpans) : value;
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
  const pathPart = redactNestedEncodedSignedAssets(
    (raw.slice(colonIdx + 1).split(/[?#]/u, 1)[0] ?? "").replace(
      SIGNED_ASSET_SEGMENT_INLINE_RE,
      `$1${REDACTED_HOST}`,
    ),
  );
  return `${REDACTED_HOST}:${pathPart}`;
}

/**
 * Visits uncovered gaps of `text` in strictly O(n) time, further splitting genuine
 * GFM table rows on unescaped `|` cell boundaries so regex-based SCP and signed-asset
 * passes never cross table cells and never rewind `.lastIndex` on compact multi-column tables.
 */
function forEachTableAwareGap(
  text: string,
  spans: ReadonlyArray<SensitiveEndpointSpan>,
  priorCount: number,
  isGfmTableLine: GfmTableLineChecker,
  visit: (segStart: number, segEnd: number) => void,
): void {
  forEachUncoveredGap(text.length, spans, priorCount, (gapStart, gapEnd) => {
    if (isGfmTableLine === NEVER_GFM_TABLE_LINE) {
      visit(gapStart, gapEnd);
      return;
    }
    let segStart = gapStart;
    while (segStart < gapEnd) {
      let lineEnd = segStart;
      while (lineEnd < gapEnd) {
        const c = text.charCodeAt(lineEnd);
        if (c === 10 || c === 13) break;
        lineEnd += 1;
      }
      if (lineEnd > segStart) {
        if (isGfmTableLine(segStart)) {
          let cellStart = segStart;
          for (let i = segStart; i < lineEnd; i += 1) {
            if (text.charCodeAt(i) === 124 && !isEscapedPipe(text, i, 0)) {
              if (i > cellStart) {
                visit(cellStart, i);
              }
              cellStart = i + 1;
            }
          }
          if (lineEnd > cellStart) {
            visit(cellStart, lineEnd);
          }
        } else {
          visit(segStart, lineEnd);
        }
      }
      segStart = lineEnd + 1;
    }
  });
}

/**
 * Strictly O(n) scanner for SCP-like SSH authorities across uncovered gaps of `text`.
 */
function appendScpAuthoritySpans(
  text: string,
  spans: SensitiveEndpointSpan[],
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
  encodedAmpOwns: EncodedAmpOwnershipChecker = ALWAYS_OWN_ENCODED_AMP,
): void {
  if (!text.includes("@") || !text.includes(":")) return;
  const priorCount = spans.length;

  forEachTableAwareGap(text, spans, priorCount, isGfmTableLine, (gapStart, gapEnd) => {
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
      if (
        matchEnd < gapEnd &&
        text.charCodeAt(matchEnd) === 38 &&
        encodedAmpOwns(start) &&
        hasEncodedQueryOrHashInRange(text, start, matchEnd) &&
        ENCODED_SIGNED_ASSET_TRIGGER_RE.test(text.slice(start, matchEnd))
      ) {
        const stopAtPipe = isGfmTableLine(start);
        matchEnd = scanPercentEncodedUrlEnd(text, matchEnd, gapEnd, false, stopAtPipe, true);
        SCP_AUTHORITY_INLINE_RE.lastIndex = matchEnd - gapStart;
      }

      // Clamp before a path-embedded `scheme://` when no `?` or `#` starts earlier.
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
          if (matchEnd > start && matchEnd < start + match[0].length) {
            SCP_AUTHORITY_INLINE_RE.lastIndex = matchEnd - gapStart;
          }
        }
      }

      let matchStart = start;
      // First trim outer punctuation & outer paired delimiters (`**`, `.`) so inner `_..._` is exposed.
      matchEnd = trimPairedTrailingDelimiters(
        text,
        matchStart,
        matchEnd,
        matchStart,
        false,
        isGfmTableLine,
      );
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

      const trimmedEnd = trimPairedTrailingDelimiters(
        text,
        matchStart,
        matchEnd,
        matchStart,
        false,
        isGfmTableLine,
      );
      const trimmed = text.slice(matchStart, trimmedEnd);
      if (trimmed.length === 0 || !SCP_LIKE_AUTHORITY_RE.test(trimmed)) continue;
      spans.push({
        start: matchStart,
        end: trimmedEnd,
        replacement: redactScpAuthority(trimmed),
      });
    }
  });

  if (spans.length > priorCount && priorCount > 0) {
    spans.sort((a, b) => a.start - b.start);
  }
}

function appendRawSignedAssetSpans(
  text: string,
  spans: SensitiveEndpointSpan[],
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
): void {
  if (!SIGNED_ASSET_PATH_RE.test(text)) return;
  const priorCount = spans.length;
  forEachTableAwareGap(text, spans, priorCount, isGfmTableLine, (gapStart, gapEnd) => {
    const gap = gapStart === 0 && gapEnd === text.length ? text : text.slice(gapStart, gapEnd);
    if (!SIGNED_ASSET_PATH_RE.test(gap)) return;
    HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = 0;
    for (
      let match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(gap);
      match !== null;
      match = HOST_RELATIVE_SIGNED_ASSET_RE.exec(gap)
    ) {
      const start = gapStart + match.index;
      const rawEnd = start + match[0].length;
      const end = trimPairedTrailingDelimiters(text, start, rawEnd, start, false, isGfmTableLine);
      const trimmed = text.slice(start, end);
      if (trimmed.length === 0) continue;
      spans.push({
        start,
        end,
        replacement: redactNestedEncodedSignedAssets(redactEndpointHost(trimmed)),
      });
    }
  });
  if (spans.length > priorCount && priorCount > 0) {
    spans.sort((a, b) => a.start - b.start);
  }
}

function appendEncodedSignedAssetSpans(
  text: string,
  spans: SensitiveEndpointSpan[],
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
  encodedAmpOwns: EncodedAmpOwnershipChecker = ALWAYS_OWN_ENCODED_AMP,
): void {
  if (!text.includes("%") || !ENCODED_SIGNED_ASSET_TRIGGER_RE.test(text)) return;
  const priorCount = spans.length;
  forEachTableAwareGap(text, spans, priorCount, isGfmTableLine, (gapStart, gapEnd) => {
    const gap = gapStart === 0 && gapEnd === text.length ? text : text.slice(gapStart, gapEnd);
    if (!gap.includes("%") || !ENCODED_SIGNED_ASSET_TRIGGER_RE.test(gap)) return;
    ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = 0;
    for (
      let match = ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.exec(gap);
      match !== null;
      match = ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.exec(gap)
    ) {
      const start = gapStart + match.index;
      let rawEnd = start + match[0].length;
      if (
        rawEnd < gapEnd &&
        text.charCodeAt(rawEnd) === 38 &&
        encodedAmpOwns(start) &&
        hasEncodedQueryOrHashInRange(text, start, rawEnd)
      ) {
        const stopAtPipe = isGfmTableLine(start);
        rawEnd = scanPercentEncodedUrlEnd(text, rawEnd, gapEnd, false, stopAtPipe, true);
        ENCODED_HOST_RELATIVE_SIGNED_ASSET_RE.lastIndex = rawEnd - gapStart;
      }
      const end = trimPairedTrailingDelimiters(text, start, rawEnd, start, false, isGfmTableLine);
      const trimmed = text.slice(start, end);
      if (trimmed.length === 0) continue;
      const decoded = safeDecodeURIComponentBounded(trimmed);
      if (!SIGNED_ASSET_PATH_RE.test(decoded)) continue;
      spans.push({
        start,
        end,
        replacement: redactEndpointHost(decoded),
      });
    }
  });
  if (spans.length > priorCount && priorCount > 0) {
    spans.sort((a, b) => a.start - b.start);
  }
}

type NestingMode = "top" | "nested" | "flat";

function redactByNestingMode(
  rawUrl: string,
  mode: NestingMode,
  isSensitiveUrl: SensitiveUrlPredicate,
): string {
  if (mode === "top") {
    return redactSensitiveUrlWithNestedPaths(rawUrl, isSensitiveUrl, "nested");
  }
  if (mode === "nested") {
    return redactSensitiveUrlWithNestedPaths(rawUrl, isSensitiveUrl, "flat");
  }
  return redactEndpointHost(rawUrl);
}

/**
 * Strictly O(n) scanner for percent-encoded and mixed-encoded `scheme://...` URLs
 * inside `text[from..limit]`, skipping spans in `[priorStart..spans.length)` via a
 * two-pointer cursor.
 */
function appendPercentEncodedSchemeSpans(
  text: string,
  from: number,
  limit: number,
  spans: SensitiveEndpointSpan[],
  priorStart: number,
  isSensitiveUrl: SensitiveUrlPredicate,
  mode: NestingMode = "top",
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
  encodedAmpOwns: EncodedAmpOwnershipChecker = ALWAYS_OWN_ENCODED_AMP,
): void {
  const slice = from === 0 && limit === text.length ? text : text.slice(from, limit);
  if (!slice.includes("%")) return;
  const matches: Array<{ readonly start: number; readonly afterScheme: number }> = [];
  let cursor = 0;
  while (cursor < slice.length) {
    const found = findNextPercentEncodedSchemePrefix(slice, cursor, slice.length);
    if (found === null) break;
    matches.push({
      start: from + found.start,
      afterScheme: from + found.afterScheme,
    });
    cursor = found.afterScheme;
  }
  if (matches.length === 0) return;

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

    let segLimit = limit;
    let sepChar = "";
    if (idx + 1 < matches.length) {
      const nextTrim = trimParamSeparatorBeforeNext(text, current.start, matches[idx + 1]!.start);
      segLimit = nextTrim.limit;
      sepChar = nextTrim.sepChar;
    }
    if (priorIdx < priorCount && spans[priorIdx]!.start < segLimit) {
      segLimit = spans[priorIdx]!.start;
    }

    const stopAtPipe = mode === "top" && isGfmTableLine(current.start);
    const encodedQueryOwnsAmp = mode !== "top" || encodedAmpOwns(current.start);
    const rawEnd = scanPercentEncodedUrlEnd(
      text,
      current.afterScheme,
      segLimit,
      true,
      stopAtPipe,
      encodedQueryOwnsAmp,
    );
    const trimmedAtOuterAmp = rawEnd < segLimit && text.charCodeAt(rawEnd) === 38;
    if (rawEnd <= current.afterScheme) continue;

    let end = trimPairedTrailingDelimiters(
      text,
      current.start,
      rawEnd,
      current.afterScheme,
      true,
      isGfmTableLine,
    );
    let decoded = safeDecodeURIComponentBounded(text.slice(current.start, end));
    const decodedSchemeIdx = decoded.indexOf("://");
    if (
      decodedSchemeIdx !== -1 &&
      !hasUrlPathQueryOrHash(decoded, decodedSchemeIdx + 3, decoded.length)
    ) {
      end = trimBareOriginTrailingDelimiters(text, current.afterScheme, end);
      decoded = safeDecodeURIComponentBounded(text.slice(current.start, end));
    }

    if (decoded.length === 0) continue;
    if (isSensitiveUrl(decoded) || SIGNED_ASSET_PATH_RE.test(decoded)) {
      let finalEnd = end;
      let finalDecoded = decoded;
      const reachedNext = idx + 1 < matches.length && !trimmedAtOuterAmp && rawEnd === segLimit;
      const hasOwnQueryOrHash = decoded.includes("?") || decoded.includes("#");
      if (mode !== "flat" && reachedNext && (hasOwnQueryOrHash || sepChar !== "&")) {
        const outerLimit =
          priorIdx < priorCount && spans[priorIdx]!.start < limit ? spans[priorIdx]!.start : limit;
        const fullRawEnd = scanPercentEncodedUrlEnd(
          text,
          current.afterScheme,
          outerLimit,
          true,
          stopAtPipe,
          encodedQueryOwnsAmp,
        );
        const fullEnd = trimPairedTrailingDelimiters(
          text,
          current.start,
          fullRawEnd,
          current.afterScheme,
          true,
          isGfmTableLine,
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
        replacement: redactByNestingMode(finalDecoded, mode, isSensitiveUrl),
      });
    }
  }

  if (needsSort) {
    const local = spans.splice(priorStart);
    local.sort((a, b) => a.start - b.start);
    spans.push(...local);
  }
}

/**
 * Strictly O(n) scanner for protocol-relative redirect parameters (`=//host/...`,
 * `=%2F%2Fhost/...`, `=%2F/host/...`, `=/%2Fhost/...`, `%3D%2F%2Fhost/...`,
 * `%253D%252F%252Fhost/...`) across uncovered gaps of `text`.
 */
function appendProtocolRelativeSpans(
  text: string,
  spans: SensitiveEndpointSpan[],
  isSensitiveUrl: SensitiveUrlPredicate,
  mode: NestingMode = "top",
  isGfmTableLine: GfmTableLineChecker = NEVER_GFM_TABLE_LINE,
  encodedAmpOwns: EncodedAmpOwnershipChecker = ALWAYS_OWN_ENCODED_AMP,
): void {
  if (!text.includes("//") && !text.includes("%")) return;
  const priorCount = spans.length;
  let needsSort = false;

  const pushSpan = (span: SensitiveEndpointSpan) => {
    if (spans.length > 0 && span.start < spans[spans.length - 1]!.start) {
      needsSort = true;
    }
    spans.push(span);
  };

  forEachUncoveredGap(text.length, spans, priorCount, (gapStart, gapEnd) => {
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
          isPrecededByParamEquals(text, gapStart + idx) > 0
        ) {
          rawMatches.push(idx);
        }
        cursor = idx + 2;
      }
      for (let m = 0; m < rawMatches.length; m += 1) {
        const idx = rawMatches[m]!;
        let segLimit = gap.length;
        let sepChar = "";
        if (m + 1 < rawMatches.length) {
          const nextTrim = trimParamSeparatorBeforeNext(gap, idx, rawMatches[m + 1]!);
          segLimit = nextTrim.limit;
          sepChar = nextTrim.sepChar;
        }
        const stopAtPipe = mode === "top" && isGfmTableLine(gapStart + idx);
        const rawEnd = scanSchemeUrlEnd(gap, idx + 2, segLimit, true, stopAtPipe);
        const trimmedAtOuterAmp = rawEnd < segLimit && gap.charCodeAt(rawEnd) === 38;
        const trimmedEnd = trimUrlTrailingDelimiters(gap, idx, idx + 2, rawEnd);
        const candidate = gap.slice(idx, trimmedEnd);
        if (
          candidate.length > 2 &&
          (isSensitiveUrl(`http:${candidate}`) || SIGNED_ASSET_PATH_RE.test(candidate))
        ) {
          let finalEnd = trimmedEnd;
          const reachedNext =
            m + 1 < rawMatches.length && !trimmedAtOuterAmp && rawEnd === segLimit;
          const hasOwnQueryOrHash = candidate.includes("?") || candidate.includes("#");
          if (mode !== "flat" && reachedNext && (hasOwnQueryOrHash || sepChar !== "&")) {
            const fullRawEnd = scanSchemeUrlEnd(gap, idx + 2, gap.length, true, stopAtPipe);
            const fullTrimmedEnd = trimUrlTrailingDelimiters(gap, idx, idx + 2, fullRawEnd);
            if (fullTrimmedEnd > finalEnd) {
              finalEnd = fullTrimmedEnd;
              while (m + 1 < rawMatches.length && rawMatches[m + 1]! < finalEnd) {
                m += 1;
              }
            }
          }
          const finalCandidate = gap.slice(idx, finalEnd);
          const redacted = redactByNestingMode(`http:${finalCandidate}`, mode, isSensitiveUrl);
          pushSpan({
            start: gapStart + idx,
            end: gapStart + finalEnd,
            replacement: redacted.replace(/^http:/u, ""),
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
        let startPos = -1;
        let afterSlashes = -1;
        const s1 = matchEncodedSlashLen(gap, pctIdx, gap.length);
        if (s1 > 1) {
          const s2 = matchEncodedSlashLen(gap, pctIdx + s1, gap.length);
          if (s2 > 0) {
            startPos = pctIdx;
            afterSlashes = pctIdx + s1 + s2;
          } else if (pctIdx > 0 && gap.charCodeAt(pctIdx - 1) === 47) {
            // Raw `/` immediately before encoded `%2F` or `%252F` (`=/%2F...`, `=/%252F...`).
            startPos = pctIdx - 1;
            afterSlashes = pctIdx + s1;
          }
        }
        if (
          startPos !== -1 &&
          afterSlashes !== -1 &&
          isPrecededByParamEquals(text, gapStart + startPos) > 0
        ) {
          pctMatches.push({ pctIdx: startPos, afterSlashes });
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
        let segLimit = gap.length;
        let sepChar = "";
        if (m + 1 < pctMatches.length) {
          const nextTrim = trimParamSeparatorBeforeNext(gap, pctIdx, pctMatches[m + 1]!.pctIdx);
          segLimit = nextTrim.limit;
          sepChar = nextTrim.sepChar;
        }
        if (rawCursorIdx < rawEndIdx) {
          segLimit = Math.min(segLimit, spans[rawCursorIdx]!.start - gapStart);
        }
        const stopAtPipe = mode === "top" && isGfmTableLine(absStart);
        const encodedQueryOwnsAmp = mode !== "top" || encodedAmpOwns(absStart);
        const rawEnd = scanPercentEncodedUrlEnd(
          gap,
          afterSlashes,
          segLimit,
          true,
          stopAtPipe,
          encodedQueryOwnsAmp,
        );
        const trimmedAtOuterAmp = rawEnd < segLimit && gap.charCodeAt(rawEnd) === 38;
        let trimmedEnd = trimPairedTrailingDelimiters(gap, pctIdx, rawEnd, afterSlashes, true);
        let decoded = safeDecodeURIComponentBounded(gap.slice(pctIdx, trimmedEnd));
        if (decoded.startsWith("//") && !hasUrlPathQueryOrHash(decoded, 2, decoded.length)) {
          trimmedEnd = trimBareOriginTrailingDelimiters(gap, afterSlashes, trimmedEnd);
          decoded = safeDecodeURIComponentBounded(gap.slice(pctIdx, trimmedEnd));
        }
        if (
          decoded.startsWith("//") &&
          decoded.length > 2 &&
          decoded[2] !== "/" &&
          (isSensitiveUrl(`http:${decoded}`) || SIGNED_ASSET_PATH_RE.test(decoded))
        ) {
          let finalEnd = trimmedEnd;
          let finalDecoded = decoded;
          const reachedNext =
            m + 1 < pctMatches.length && !trimmedAtOuterAmp && rawEnd === segLimit;
          const hasOwnQueryOrHash = decoded.includes("?") || decoded.includes("#");
          if (mode !== "flat" && reachedNext && (hasOwnQueryOrHash || sepChar !== "&")) {
            const outerLimit =
              rawCursorIdx < rawEndIdx
                ? Math.min(gap.length, spans[rawCursorIdx]!.start - gapStart)
                : gap.length;
            const fullRawEnd = scanPercentEncodedUrlEnd(
              gap,
              afterSlashes,
              outerLimit,
              true,
              stopAtPipe,
              encodedQueryOwnsAmp,
            );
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
          const redacted = redactByNestingMode(`http:${finalDecoded}`, mode, isSensitiveUrl);
          pushSpan({
            start: absStart,
            end: gapStart + finalEnd,
            replacement: redacted.replace(/^http:/u, ""),
          });
        }
      }
    }
  });

  if (needsSort) {
    spans.sort((a, b) => a.start - b.start);
  }
}

/**
 * Redacts a sensitive `scheme://...` URL's host/credentials/query/fragment AND
 * iteratively redacts any nested `scheme://...` URLs, percent-encoded URLs,
 * protocol-relative redirects, SCP authorities, or encoded `/api/assets/` tokens
 * embedded inside its preserved pathname with depth strictly bounded to `<= 2`
 * and O(L) runtime.
 */
function redactSensitiveUrlWithNestedPaths(
  rawUrl: string,
  isSensitiveUrl: SensitiveUrlPredicate,
  innerMode: "nested" | "flat" = "nested",
): string {
  const base = redactEndpointHost(rawUrl);
  const schemeIdx = base.indexOf("://");
  if (schemeIdx === -1) return base;
  const pathStart = base.indexOf("/", schemeIdx + 3);
  if (pathStart === -1) return base;
  let pathname = base.slice(pathStart);
  const hasNestedScheme = pathname.includes("://");
  const hasPercent = pathname.includes("%");
  const hasSlashes = pathname.includes("//");
  const hasNestedScp = pathname.includes("@") && pathname.includes(":");
  if (!hasNestedScheme && !hasPercent && !hasSlashes && !hasNestedScp) return base;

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
      if (isSensitiveUrl(candidate) || SIGNED_ASSET_PATH_RE.test(candidate)) {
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

  if (pathname.includes("%")) {
    const encodedSpans: SensitiveEndpointSpan[] = [];
    appendPercentEncodedSchemeSpans(
      pathname,
      0,
      pathname.length,
      encodedSpans,
      0,
      isSensitiveUrl,
      innerMode,
    );
    if (encodedSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, encodedSpans);
    }
  }

  if (pathname.includes("//") || pathname.includes("%")) {
    const protoRelSpans: SensitiveEndpointSpan[] = [];
    appendProtocolRelativeSpans(pathname, protoRelSpans, isSensitiveUrl, innerMode);
    if (protoRelSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, protoRelSpans);
    }
  }

  if (pathname.includes("@") && pathname.includes(":")) {
    const scpSpans: SensitiveEndpointSpan[] = [];
    appendScpAuthoritySpans(pathname, scpSpans);
    if (scpSpans.length > 0) {
      pathname = applyEndpointSpans(pathname, scpSpans);
    }
  }

  pathname = redactNestedEncodedSignedAssets(pathname);

  return `${base.slice(0, pathStart)}${pathname}`;
}

/**
 * Scans disjoint nested `scheme://...` URLs inside a non-sensitive outer URL's
 * path, query, or fragment in strictly O(rawEnd - afterScheme) time.
 */
function collectNestedSensitiveSchemeSpans(
  text: string,
  afterScheme: number,
  rawEnd: number,
  spans: SensitiveEndpointSpan[],
  isSensitiveUrl: SensitiveUrlPredicate,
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
    let segLimit = rawEnd;
    let sepChar = "";
    if (idx + 1 < nestedMatches.length) {
      const nextTrim = trimParamSeparatorBeforeNext(
        text,
        current.start,
        nestedMatches[idx + 1]!.start,
      );
      segLimit = nextTrim.limit;
      sepChar = nextTrim.sepChar;
    }

    const nestedAfterScheme = current.afterScheme;
    const nestedEnd = scanSchemeUrlEnd(text, nestedAfterScheme, segLimit, true);
    const trimmedAtOuterAmp = nestedEnd < segLimit && text.charCodeAt(nestedEnd) === 38;

    const trimmedEnd = trimUrlTrailingDelimiters(
      text,
      current.start,
      current.afterScheme,
      nestedEnd,
    );
    const trimmed = text.slice(current.start, trimmedEnd);
    if (trimmed.length <= current.afterScheme - current.start) continue;
    if (isSensitiveUrl(trimmed) || SIGNED_ASSET_PATH_RE.test(trimmed)) {
      let finalEnd = trimmedEnd;
      const reachedNextMatch =
        idx + 1 < nestedMatches.length && !trimmedAtOuterAmp && nestedEnd === segLimit;
      const hasOwnQueryOrHash = trimmed.includes("?") || trimmed.includes("#");
      if (hasOwnQueryOrHash || (reachedNextMatch && sepChar !== "&")) {
        const stopAtOuterAmp = !hasOwnQueryOrHash && sepChar === "";
        const fullEnd = scanSchemeUrlEnd(text, nestedAfterScheme, rawEnd, stopAtOuterAmp);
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
        replacement: redactSensitiveUrlWithNestedPaths(
          text.slice(current.start, finalEnd),
          isSensitiveUrl,
        ),
      });
    }
  }
}

/**
 * Finds all sensitive endpoint spans inside arbitrary prose or Markdown in strictly O(n) time.
 */
export function scanSensitiveEndpointSpans(
  text: string,
  isSensitiveUrl: SensitiveUrlPredicate,
): ReadonlyArray<SensitiveEndpointSpan> {
  if (text.length === 0) return [];
  const spans: SensitiveEndpointSpan[] = [];
  const isGfmTableLine = createGfmTableLineChecker(text);
  const encodedAmpOwns = createEncodedAmpOwnershipChecker(text, isGfmTableLine);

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
        appendPercentEncodedSchemeSpans(
          text,
          encodedGapStart,
          start,
          spans,
          spans.length,
          isSensitiveUrl,
          "top",
          isGfmTableLine,
          encodedAmpOwns,
        );
      }
      const stopAtPipe = isGfmTableLine(start);
      const rawEnd = scanSchemeUrlEnd(text, afterScheme, len, false, stopAtPipe);
      cursor = Math.max(afterScheme, rawEnd);
      encodedGapStart = cursor;
      if (rawEnd <= afterScheme) continue;
      const trimmedEnd = trimUrlTrailingDelimiters(
        text,
        start,
        afterScheme,
        rawEnd,
        isGfmTableLine,
      );
      const trimmed = text.slice(start, trimmedEnd);
      if (trimmed.length <= afterScheme - start) continue;
      if (isSensitiveUrl(trimmed) || SIGNED_ASSET_PATH_RE.test(trimmed)) {
        spans.push({
          start,
          end: trimmedEnd,
          replacement: redactSensitiveUrlWithNestedPaths(trimmed, isSensitiveUrl),
        });
      } else {
        const nestedStartIdx = spans.length;
        collectNestedSensitiveSchemeSpans(text, afterScheme, trimmedEnd, spans, isSensitiveUrl);
        if (hasPercent) {
          appendPercentEncodedSchemeSpans(
            text,
            afterScheme,
            trimmedEnd,
            spans,
            nestedStartIdx,
            isSensitiveUrl,
            "top",
            isGfmTableLine,
            encodedAmpOwns,
          );
        }
      }
    }
    if (hasPercent && encodedGapStart < len) {
      appendPercentEncodedSchemeSpans(
        text,
        encodedGapStart,
        len,
        spans,
        spans.length,
        isSensitiveUrl,
        "top",
        isGfmTableLine,
        encodedAmpOwns,
      );
    }
  } else if (hasPercent) {
    appendPercentEncodedSchemeSpans(
      text,
      0,
      text.length,
      spans,
      0,
      isSensitiveUrl,
      "top",
      isGfmTableLine,
      encodedAmpOwns,
    );
  }

  appendProtocolRelativeSpans(text, spans, isSensitiveUrl, "top", isGfmTableLine, encodedAmpOwns);
  appendScpAuthoritySpans(text, spans, isGfmTableLine, encodedAmpOwns);
  appendRawSignedAssetSpans(text, spans, isGfmTableLine);
  if (hasPercent) {
    appendEncodedSignedAssetSpans(text, spans, isGfmTableLine, encodedAmpOwns);
  }

  return spans;
}
