export const PRIVATE_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".intranet",
  ".corp",
  ".lan",
  ".home",
  ".home.arpa",
  ".arpa",
  ".private",
  ".invalid",
  ".ts.net",
] as const;

export function hasPrivateHostnameSuffix(normalizedHostname: string): boolean {
  const trimmed = normalizedHostname.trim().toLowerCase().replace(/\.+$/u, "");
  return PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => trimmed.endsWith(suffix));
}

const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const NUMERIC_IPV4_RE = /^(?:0x[0-9a-f]+|0[0-7]*|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|\d+))*$/iu;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isSafeSameOriginAssetPath(trimmed: string): boolean {
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /\s/u.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
    return false;
  }
  const rawPathname = trimmed.split(/[?#]/u, 1)[0] ?? "";
  if (!rawPathname.startsWith("/api/assets/") && !rawPathname.startsWith("/api/view/")) {
    return false;
  }
  const segments = rawPathname.slice(1).split("/");
  if (segments.length < 3) {
    return false;
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
    // Iteratively decode percent-encoding so `%2e%2e`, `%252e%252e`, `%2f`, and
    // `%5c` cannot escape `/api/assets/` or `/api/view/` after browser/server normalization.
    let decoded = segment;
    for (let pass = 0; pass < 3; pass += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return false;
      }
      if (
        next.length === 0 ||
        next === "." ||
        next === ".." ||
        next.includes("/") ||
        next.includes("\\") ||
        hasControlChar(next)
      ) {
        return false;
      }
      if (next === decoded) {
        break;
      }
      decoded = next;
    }
  }
  try {
    const parsed = new URL(trimmed, "https://solla.invalid");
    if (parsed.origin !== "https://solla.invalid") {
      return false;
    }
    return (
      (parsed.pathname.startsWith("/api/assets/") &&
        parsed.pathname.length > "/api/assets/".length) ||
      (parsed.pathname.startsWith("/api/view/") && parsed.pathname.length > "/api/view/".length)
    );
  } catch {
    return false;
  }
}

/**
 * Normalizes a candidate hostname and returns it only when it is a public DNS
 * name. Rejects IP literals (dotted, numeric, hex, octal, IPv6), ports,
 * single-label hostnames, localhost, Tailscale MagicDNS (`*.ts.net`), and
 * private/LAN/intranet suffixes so markdown images never probe local or
 * private networks.
 */
export function normalizePublicExternalHostname(
  rawHostname: string | null | undefined,
): string | null {
  if (!rawHostname) return null;
  const trimmed = rawHostname.trim().toLowerCase().replace(/\.+$/u, "");
  if (trimmed.length === 0 || trimmed.length > 253) return null;
  if (
    trimmed.includes(":") ||
    trimmed.includes("[") ||
    trimmed.includes("]") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /\s/u.test(trimmed)
  ) {
    return null;
  }
  if (trimmed === "localhost" || IPV4_LITERAL_RE.test(trimmed) || NUMERIC_IPV4_RE.test(trimmed)) {
    return null;
  }
  if (hasPrivateHostnameSuffix(trimmed)) {
    return null;
  }
  const labels = trimmed.split(".");
  if (labels.length < 2) return null;
  const tld = labels.at(-1)!;
  if (tld.length < 2 || /^\d+$/u.test(tld)) return null;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return null;
  }
  return trimmed;
}

export function isPublicExternalHostname(rawHostname: string | null | undefined): boolean {
  return normalizePublicExternalHostname(rawHostname) !== null;
}

/**
 * Returns true only for credential-free `https:` URLs targeting a public DNS
 * hostname — never `http:`, `file:`, `content:`, `data:`, `javascript:`, IP
 * literals, `localhost`, or LAN/Tailscale hosts.
 */
export function isSafePublicHttpsImageUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    return isPublicExternalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates a markdown `<img>` source across web and mobile renderers. Allows
 * public `https:` URLs and, when enabled on web, same-origin Solla signed
 * `/api/assets/` and `/api/view/` paths.
 */
export function isSafeMarkdownImageSrc(
  rawUrl: string | null | undefined,
  options?: { readonly allowSameOriginAssetPath?: boolean },
): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  if (options?.allowSameOriginAssetPath && isSafeSameOriginAssetPath(trimmed)) {
    return true;
  }
  return isSafePublicHttpsImageUrl(trimmed);
}
