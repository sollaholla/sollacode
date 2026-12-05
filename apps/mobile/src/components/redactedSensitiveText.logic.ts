const REDACTED_TEXT_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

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
