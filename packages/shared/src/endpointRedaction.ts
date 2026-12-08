/**
 * Connection failures surface in banners, toasts, and logs that people
 * screenshot and paste into issues, and a remote environment endpoint names a
 * machine on the user's private network. The scheme, port, and path are what
 * make such an error actionable, so they stay; the host — the only part that
 * says where the machine actually lives — is replaced with a fixed mask.
 */
export const REDACTED_HOST = "•••••";

/** Literal addresses, for strings that are not parseable URLs. */
const IPV4_PATTERN = /\b\d{1,3}(?:\.\d{1,3}){3}\b/gu;
const BRACKETED_IPV6_PATTERN = /\[[0-9A-Fa-f:]+\]/gu;
const SIGNED_ASSET_SEGMENT_PATTERN = /(\/api\/assets\/)[^/?#]+/giu;

const SCHEME_AUTHORITY_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const VALID_UNPARSEABLE_HOST_PORT_PATTERN = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):(\d+)$/u;
const BARE_HOST_PORT_PATTERN = /^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.-]+):(\d+)(\/.*)?$/u;
const BARE_HOST_WITH_PATH_PATTERN =
  /^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(\/.*)?$/u;

function formatValidPort(rawDigits: string | undefined): string {
  if (!rawDigits) return "";
  const parsed = Number(rawDigits);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535 ? `:${parsed}` : "";
}

/**
 * Replaces the host of an endpoint with {@link REDACTED_HOST}, strips query
 * strings and hash fragments (which may carry tickets, tokens, or PII), and
 * masks signed `/api/assets/<token>` path segments while keeping the scheme,
 * port, and non-sensitive path intact.
 *
 * Deliberately a redaction rather than a visual blur: a blurred value still
 * ships the real host in the DOM and in anything copied out of it, and these
 * strings travel far beyond the banner they were written for.
 */
export function redactEndpointHost(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return value;
  if (SCHEME_AUTHORITY_PATTERN.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.host.length > 0) {
        const port = url.port === "" ? "" : `:${url.port}`;
        const pathname = url.pathname.replace(SIGNED_ASSET_SEGMENT_PATTERN, `$1${REDACTED_HOST}`);
        return `${url.protocol}//${REDACTED_HOST}${port}${pathname}`;
      }
    } catch {
      // Unparseable scheme:// URL (e.g. brackets in userinfo or truncated authority):
      // strip query/fragment, mask the entire authority up to the first `/`, and mask asset tokens.
      const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)/iu.exec(trimmed);
      if (schemeMatch) {
        const scheme = schemeMatch[1]!.toLowerCase();
        const rest = trimmed.slice(scheme.length).split(/[?#]/u, 1)[0] ?? "";
        const slashIdx = rest.indexOf("/");
        const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
        const rawPath = slashIdx === -1 ? "" : rest.slice(slashIdx);
        const lastAt = authority.lastIndexOf("@");
        const hostSection = lastAt === -1 ? authority : authority.slice(lastAt + 1);
        const portMatch = VALID_UNPARSEABLE_HOST_PORT_PATTERN.exec(hostSection);
        const port = portMatch ? formatValidPort(portMatch[2]) : "";
        const pathname = rawPath.replace(SIGNED_ASSET_SEGMENT_PATTERN, `$1${REDACTED_HOST}`);
        return `${scheme}${REDACTED_HOST}${port}${pathname}`;
      }
    }
  }
  // A bare `host:port`, `host.tld/path`, or a string truncated upstream.
  // Strip any trailing query/fragment and mask the host, literal addresses, and asset tokens.
  const withoutQueryOrHash = trimmed.split(/[?#]/u, 1)[0] ?? trimmed;
  const hostPortMatch = BARE_HOST_PORT_PATTERN.exec(withoutQueryOrHash);
  if (hostPortMatch) {
    const port = formatValidPort(hostPortMatch[2]);
    const pathname = (hostPortMatch[3] ?? "").replace(
      SIGNED_ASSET_SEGMENT_PATTERN,
      `$1${REDACTED_HOST}`,
    );
    return `${REDACTED_HOST}${port}${pathname}`;
  }
  const bareHostMatch = BARE_HOST_WITH_PATH_PATTERN.exec(withoutQueryOrHash);
  if (bareHostMatch) {
    const pathname = (bareHostMatch[2] ?? "").replace(
      SIGNED_ASSET_SEGMENT_PATTERN,
      `$1${REDACTED_HOST}`,
    );
    return `${REDACTED_HOST}${pathname}`;
  }
  return withoutQueryOrHash
    .replace(SIGNED_ASSET_SEGMENT_PATTERN, `$1${REDACTED_HOST}`)
    .replace(BRACKETED_IPV6_PATTERN, REDACTED_HOST)
    .replace(IPV4_PATTERN, REDACTED_HOST);
}
