/**
 * Splits text into runs of at most `maxUnits` UTF-16 units for a remote
 * typing request. A run never ends inside a character, so an emoji or other
 * astral character on a boundary is typed whole instead of as two broken
 * halves. `maxUnits` must be at least 2.
 */
export function splitTextRuns(text: string, maxUnits: number): string[] {
  if (text.length <= maxUnits) return text.length === 0 ? [] : [text];
  const runs: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxUnits, text.length);
    // A high surrogate as the last unit would leave its partner for the next run.
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    runs.push(text.slice(start, end));
    start = end;
  }
  return runs;
}
