/**
 * History search query parsing and windowed excerpt assembly for agent Messages.
 */

import { comparableText } from "./messagesPrimitives.ts";

/**
 * A history search, as an agent writes it: plain words must all appear
 * (any order, any case), "quoted phrases" must appear as written, and
 * -words must not appear. An empty query matches everything, which with a
 * date range lists what was said then.
 */
export interface TextSearchQuery {
  readonly words: ReadonlyArray<string>;
  readonly phrases: ReadonlyArray<string>;
  readonly excluded: ReadonlyArray<string>;
}

export const parseTextSearch = (query: string): TextSearchQuery => {
  const words: Array<string> = [];
  const phrases: Array<string> = [];
  const excluded: Array<string> = [];
  for (const match of query.matchAll(/(-?)"([^"]+)"|(-?)(\S+)/g)) {
    const quoted = match[2];
    if (quoted !== undefined) {
      const phrase = comparableText(quoted).toLowerCase();
      if (phrase.length > 0) (match[1] === "-" ? excluded : phrases).push(phrase);
      continue;
    }
    const word = (match[4] ?? "").toLowerCase();
    if (word.length === 0) continue;
    if (match[3] === "-" && word.length > 0) excluded.push(word);
    else words.push(word);
  }
  return { words, phrases, excluded };
};

export const matchesTextSearch = (text: string, query: TextSearchQuery): boolean => {
  const haystack = comparableText(text).toLowerCase();
  return (
    query.words.every((word) => haystack.includes(word)) &&
    query.phrases.every((phrase) => haystack.includes(phrase)) &&
    !query.excluded.some((word) => haystack.includes(word))
  );
};

export interface TextLine {
  readonly rowId: number;
  readonly atMs: number;
  readonly from: string;
  readonly text: string;
}

export interface TextExcerpt {
  readonly chat: string;
  readonly lines: ReadonlyArray<TextLine & { readonly match: boolean }>;
}

/**
 * The matches in each chat with `context` texts either side, overlapping
 * windows merged into one excerpt so a back-and-forth reads whole. Newest
 * excerpts first, at most `limit`. `chats` maps a chat's label to its lines,
 * oldest first.
 */
export const searchTextExcerpts = (
  chats: ReadonlyMap<string, ReadonlyArray<TextLine>>,
  query: TextSearchQuery,
  options: { readonly limit: number; readonly context: number },
): ReadonlyArray<TextExcerpt> => {
  const excerpts: Array<TextExcerpt & { readonly newestMs: number }> = [];
  for (const [chat, lines] of chats) {
    let current: { start: number; end: number; matches: Set<number> } | null = null;
    const flush = () => {
      if (current === null) return;
      const window = lines.slice(current.start, current.end + 1);
      const matches = current.matches;
      excerpts.push({
        chat,
        lines: window.map((line, offset) => ({
          ...line,
          match: matches.has(current!.start + offset),
        })),
        newestMs: Math.max(...window.map((line) => line.atMs)),
      });
      current = null;
    };
    lines.forEach((line, index) => {
      if (!matchesTextSearch(line.text, query)) return;
      const start = Math.max(0, index - options.context);
      const end = Math.min(lines.length - 1, index + options.context);
      if (current !== null && start <= current.end + 1) {
        current.end = Math.max(current.end, end);
        current.matches.add(index);
        return;
      }
      flush();
      current = { start, end, matches: new Set([index]) };
    });
    flush();
  }
  return excerpts
    .toSorted((left, right) => right.newestMs - left.newestMs)
    .slice(0, options.limit)
    .map(({ chat, lines }) => ({ chat, lines }));
};
