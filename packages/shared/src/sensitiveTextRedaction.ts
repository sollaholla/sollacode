const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const IPV4_HOSTNAME_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRIVATE_HOST_SUFFIX_RE = /\.(?:ts\.net|local|lan|home|internal|corp|intranet)$/i;
const SCP_LIKE_AUTHORITY_RE = /^[^/\s]+@([^:/\s]+):/;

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
    return trimmed.includes("@");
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
