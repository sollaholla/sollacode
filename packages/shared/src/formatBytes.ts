const BYTE_UNITS = ["KB", "MB", "GB", "TB"] as const;

/**
 * Formats a byte count using binary 1024-based units (`B`, `KB`, `MB`, `GB`, `TB`).
 * Non-finite or negative inputs clamp cleanly to `"0 B"`.
 */
export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  if (value < 1_024) return `${Math.round(value)} B`;
  let next = value;
  let unitIndex = -1;
  do {
    next /= 1_024;
    unitIndex += 1;
  } while (next >= 1_024 && unitIndex < BYTE_UNITS.length - 1);
  return `${next.toFixed(next >= 100 ? 0 : next >= 10 ? 1 : 2)} ${BYTE_UNITS[unitIndex]}`;
}
