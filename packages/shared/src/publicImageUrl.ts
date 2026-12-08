const PRIVATE_HOSTNAME_SUFFIXES = [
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

const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/u;
const NUMERIC_IPV4_RE = /^(?:0x[0-9a-f]+|0[0-7]*|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]*|\d+))*$/iu;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const SAME_ORIGIN_ASSET_PATH_RE = /^\/api\/(?:assets|view)\/[^\s\\]+$/u;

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
  for (const suffix of PRIVATE_HOSTNAME_SUFFIXES) {
    if (trimmed.endsWith(suffix)) {
      return null;
    }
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
  if (
    options?.allowSameOriginAssetPath &&
    !trimmed.startsWith("//") &&
    SAME_ORIGIN_ASSET_PATH_RE.test(trimmed)
  ) {
    return true;
  }
  return isSafePublicHttpsImageUrl(trimmed);
}
