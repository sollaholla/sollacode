import type { VibeItem, VibeItemId, VibeTagStylesMap } from "@t3tools/contracts";
import { scoreQueryMatch, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { damerauLevenshteinBounded, foldTextPreservingLength } from "./chatLocalSearch.ts";

export const VIBE_TICKET_SEARCH_MAX_LENGTH = 120;

export type VibeSearchableTicket = Pick<
  VibeItem,
  "itemId" | "title" | "description" | "tags" | "itemType" | "priority"
>;

export interface VibeTicketTitleRange {
  readonly start: number;
  /** Exclusive. */
  readonly end: number;
}

export interface VibeTicketMatch {
  /** Place in the results, from 0 for the best match. */
  readonly rank: number;
  /** The parts of the title to highlight, in order and without overlaps. */
  readonly titleRanges: ReadonlyArray<VibeTicketTitleRange>;
}

/** Fewer letters than this are in the middle of nearly every text, so they must start a word. */
const MIN_INSIDE_LENGTH = 3;

/**
 * How much of a description is checked for typos. Splitting 500 full-length ones into words would
 * freeze the page for half a second. Words typed correctly are found anywhere.
 */
const TYPO_DESCRIPTION_LENGTH = 2_000;

/**
 * Lower is better. A title with the query as typed, from the start of a word, beats everything else.
 * Otherwise the best score of each query word is added up. The steps are further apart than the
 * penalties (at most 129) added within a step.
 */
const SCORE = {
  titleIs: 0,
  titleStarts: 1_000,
  titleHasWord: 2_000,
  titleHasWordStart: 3_000,
  wordByWord: 10_000,
  word: {
    titleExact: 0,
    titlePrefix: 100,
    itemId: 200,
    labelExact: 210,
    labelPrefix: 300,
    // Below the labels: a search for `ui` means the tag, not "build".
    titleInside: 400,
    titleFuzzy: 500,
    labelFuzzy: 700,
    descriptionAtWord: 1_000,
    descriptionInside: 1_100,
    descriptionTypo: 1_500,
  },
} as const;

interface Word extends VibeTicketTitleRange {
  readonly text: string;
}

interface TicketIndex {
  /** Lowercase, with every separator turned into a space. Offsets still fit the title. */
  readonly title: string;
  readonly titleWords: ReadonlyArray<Word>;
  readonly tagWords: ReadonlyArray<Word>;
  readonly itemId: string;
  readonly description: string;
  /** Only read for typos, so it is not built until then. */
  descriptionWords: ReadonlySet<string> | undefined;
}

interface WordHit {
  readonly score: number;
  readonly range?: VibeTicketTitleRange | undefined;
}

const SEPARATORS = /[^\p{L}\p{M}\p{N}]+/gu;
const WORDS = /[\p{L}\p{M}\p{N}]+/gu;
const ENDS_IN_WORD = /[\p{L}\p{M}\p{N}]$/u;

/** Board updates keep unchanged items as the same objects, so typing never indexes one twice. */
const indexes = new WeakMap<VibeSearchableTicket, TicketIndex>();

function normalize(text: string): string {
  return foldTextPreservingLength(text).replace(SEPARATORS, (run) => " ".repeat(run.length));
}

function splitWords(normalized: string): Word[] {
  return Array.from(normalized.matchAll(WORDS), (match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function indexTicket(ticket: VibeSearchableTicket): TicketIndex {
  let index = indexes.get(ticket);
  if (index === undefined) {
    const title = normalize(ticket.title);
    index = {
      title,
      titleWords: splitWords(title),
      tagWords: splitWords(normalize((ticket.tags ?? []).join(" "))),
      itemId: normalize(ticket.itemId),
      description: ticket.description.toLowerCase(),
      descriptionWords: undefined,
    };
    indexes.set(ticket, index);
  }
  return index;
}

/** The type and priority as stored, plus the names this board shows for them. */
function typeAndPriorityWords(
  ticket: VibeSearchableTicket,
  tagStyles: VibeTagStylesMap | undefined,
): Word[] {
  const { itemType, priority } = ticket;
  const names = [
    itemType,
    itemType && tagStyles?.[`type:${itemType}`]?.label,
    priority,
    priority && tagStyles?.[`priority:${priority}`]?.label,
  ];
  return splitWords(normalize(names.filter(Boolean).join(" ")));
}

/** Whether `typed` is `word` with a typo in it, or the start of `word` with a typo in it. */
function isTypoOf(word: string, typed: string): boolean {
  if (typed.length < 4) return false;
  const swappedStart = word[0] === typed[1] && word[1] === typed[0];
  if (word[0] !== typed[0] && !swappedStart) return false;
  const allowed = typed.length < 8 ? 1 : 2;
  if (damerauLevenshteinBounded(typed, word, allowed) <= allowed) return true;
  // Four letters are close to the start of too many longer words.
  if (typed.length < 5) return false;
  for (let length = typed.length - 1; length <= typed.length + 1; length += 1) {
    if (length >= word.length) break;
    if (damerauLevenshteinBounded(typed, word.slice(0, length), allowed) <= allowed) return true;
  }
  return false;
}

/** How loosely `typed` fits `word` (`srch` or `serach` for `search`), or `null` when it does not. */
function scoreFuzzyWord(word: string, typed: string): number | null {
  if (isTypoOf(word, typed)) return Math.min(64, Math.abs(word.length - typed.length));
  // Letters in order only mean something in a word that is not much longer than they are.
  const abbreviates = typed.length >= 3 && word[0] === typed[0] && word.length < typed.length * 3;
  const score = abbreviates ? scoreSubsequenceMatch(word, typed) : null;
  return score === null ? null : 65 + Math.min(64, score);
}

function best(current: WordHit | null, score: number | null, range?: VibeTicketTitleRange) {
  return score !== null && (current === null || score < current.score) ? { score, range } : current;
}

function matchTitleWord({ titleWords }: TicketIndex, typed: string): WordHit | null {
  let hit: WordHit | null = null;
  for (const [position, word] of titleWords.entries()) {
    const direct = scoreQueryMatch({
      value: word.text,
      query: typed,
      exactBase: SCORE.word.titleExact,
      prefixBase: SCORE.word.titlePrefix,
      ...(typed.length >= MIN_INSIDE_LENGTH ? { includesBase: SCORE.word.titleInside } : {}),
    });
    if (direct !== null) {
      const start = word.start + word.text.indexOf(typed);
      hit = best(hit, direct, { start, end: start + typed.length });
      continue;
    }
    const fuzzy = scoreFuzzyWord(word.text, typed);
    if (fuzzy !== null) hit = best(hit, SCORE.word.titleFuzzy + fuzzy, word);
    // A missed space, such as `darkmode` for `dark mode`.
    const next = titleWords[position + 1];
    if (next && typed.startsWith(word.text) && (word.text + next.text).startsWith(typed)) {
      hit = best(hit, SCORE.word.titleFuzzy, { start: word.start, end: next.end });
    }
  }
  return hit;
}

function matchLabel(words: ReadonlyArray<Word>, typed: string): WordHit | null {
  let hit: WordHit | null = null;
  for (const { text } of words) {
    const direct = scoreQueryMatch({
      value: text,
      query: typed,
      exactBase: SCORE.word.labelExact,
      prefixBase: SCORE.word.labelPrefix,
    });
    const fuzzy = direct === null ? scoreFuzzyWord(text, typed) : null;
    hit = best(hit, direct ?? (fuzzy === null ? null : SCORE.word.labelFuzzy + fuzzy));
  }
  return hit;
}

/** Any block of an id, from its start, so both a short id and a whole pasted one work. */
function matchItemId({ itemId }: TicketIndex, typed: string): WordHit | null {
  return typed.length >= 4 && ` ${itemId}`.includes(` ${typed}`)
    ? { score: SCORE.word.itemId }
    : null;
}

function matchDescription({ description }: TicketIndex, typed: string): WordHit | null {
  let at = description.indexOf(typed);
  if (at === -1) return null;
  while (at !== -1) {
    // Two units, because a letter outside the basic plane takes both.
    if (at === 0 || !ENDS_IN_WORD.test(description.slice(Math.max(0, at - 2), at))) {
      return { score: SCORE.word.descriptionAtWord };
    }
    at = description.indexOf(typed, at + typed.length);
  }
  return typed.length >= MIN_INSIDE_LENGTH ? { score: SCORE.word.descriptionInside } : null;
}

function descriptionHasTypoOf(index: TicketIndex, typed: string): boolean {
  index.descriptionWords ??= new Set(
    index.description.slice(0, TYPO_DESCRIPTION_LENGTH).match(WORDS),
  );
  for (const word of index.descriptionWords) {
    if (isTypoOf(word, typed)) return true;
  }
  return false;
}

function mergeRanges(ranges: ReadonlyArray<VibeTicketTitleRange>): VibeTicketTitleRange[] {
  const merged: VibeTicketTitleRange[] = [];
  for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

/**
 * Finds the tickets that match every word of `query`, in any order, in their title, description,
 * tags, type, priority or id. The map runs from the best match to the weakest, and equal matches
 * keep the order of `tickets`. Returns `null` when the query has nothing to search for.
 *
 * Titles, tags, types and priorities forgive typos and dropped letters. Descriptions are long enough
 * to contain almost any letters in order, so they forgive only typos, only near their start, and only
 * for a word that no ticket contains as typed.
 */
export function searchVibeTickets(
  tickets: ReadonlyArray<VibeSearchableTicket>,
  query: string,
  tagStyles?: VibeTagStylesMap,
): ReadonlyMap<VibeItemId, VibeTicketMatch> | null {
  const phrase = normalize(query.slice(0, VIBE_TICKET_SEARCH_MAX_LENGTH))
    .trim()
    .replace(/ +/g, " ");
  if (phrase === "") return null;
  const typedWords = [...new Set(phrase.split(" "))];

  let candidates = tickets.map((ticket) => {
    const index = indexTicket(ticket);
    return {
      ticket,
      index,
      labels: [...index.tagWords, ...typeAndPriorityWords(ticket, tagStyles)],
      score: 0,
      ranges: [] as VibeTicketTitleRange[],
    };
  });
  for (const typed of typedWords) {
    const hits = candidates.map(({ index, labels }) => {
      const title = matchTitleWord(index, typed);
      const other = matchItemId(index, typed) ?? matchLabel(labels, typed);
      const near = title && other ? (title.score <= other.score ? title : other) : (title ?? other);
      return near ?? matchDescription(index, typed);
    });
    const typedSomewhere = hits.some(
      (hit) =>
        hit !== null &&
        (hit.score < SCORE.word.titleFuzzy || hit.score >= SCORE.word.descriptionAtWord),
    );
    candidates = candidates.filter((candidate, position) => {
      let hit = hits[position] ?? null;
      if (!hit && !typedSomewhere && descriptionHasTypoOf(candidate.index, typed)) {
        hit = { score: SCORE.word.descriptionTypo };
      }
      if (!hit) return false;
      candidate.score += hit.score;
      if (hit.range) candidate.ranges.push(hit.range);
      return true;
    });
  }

  const ranked = candidates.map(({ ticket, index, score, ranges }) => {
    const endsWithWord = ` ${index.title} `.includes(` ${phrase} `);
    const whole = scoreQueryMatch({
      value: index.title.trimEnd(),
      query: phrase,
      exactBase: SCORE.titleIs,
      prefixBase: SCORE.titleStarts,
      boundaryBase: endsWithWord ? SCORE.titleHasWord : SCORE.titleHasWordStart,
    });
    if (whole === null) {
      return { ticket, score: SCORE.wordByWord + score, titleRanges: mergeRanges(ranges) };
    }
    const start = ` ${index.title}`.indexOf(` ${phrase}`);
    return { ticket, score: whole, titleRanges: [{ start, end: start + phrase.length }] };
  });
  // Sorting is stable, so equal matches stay in lane order.
  ranked.sort((a, b) => a.score - b.score);
  return new Map(
    ranked.map(({ ticket, titleRanges }, rank) => [ticket.itemId, { rank, titleRanges }]),
  );
}
