const FAVICON_PROVIDER = "https://www.google.com/s2/favicons";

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

/**
 * Normalizes a candidate hostname and returns it only when safe to query
 * against a third-party favicon service. Rejects IP literals, ports,
 * single-label hostnames, localhost, Tailscale MagicDNS (`*.ts.net`), and
 * private/LAN/intranet suffixes so private hostnames never leak off-device.
 */
export function normalizePublicFaviconHostname(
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

export function isPublicFaviconHostname(rawHostname: string | null | undefined): boolean {
  return normalizePublicFaviconHostname(rawHostname) !== null;
}

export function publicFaviconUrlForHost(
  rawHostname: string | null | undefined,
  size = 32,
): string | null {
  const safeHost = normalizePublicFaviconHostname(rawHostname);
  if (safeHost === null) return null;
  return `${FAVICON_PROVIDER}?domain=${encodeURIComponent(safeHost)}&sz=${size}`;
}

export function publicFaviconUrlForOrigin(
  rawUrl: string | null | undefined,
  size = 32,
): string | null {
  if (!rawUrl) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return publicFaviconUrlForHost(url.hostname, size);
  } catch {
    return null;
  }
}
