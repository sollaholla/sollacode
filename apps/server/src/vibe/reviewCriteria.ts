import { VIBE_MAX_REVIEW_CHECKS, type VibeItem } from "@t3tools/contracts";

/**
 * The parts of an item its criteria are read from. Pass the stored record: without
 * `lineNumberedCriteria`, a ticket from before the current rules would be renumbered.
 */
export type CriteriaBrief = Pick<VibeItem, "title" | "description"> & {
  readonly lineNumberedCriteria?: boolean;
};

/**
 * Leading `[owner]` or `[owner-attested]` marker on the criterion line itself
 * (optionally combined with leading `[execution]`/`[runtime]`/`[inspection]`
 * tags in either order). Anchored to the start of `leaf` so quoting `` `[owner]` ``
 * in prose never classifies a criterion as `owner`.
 */
const ownerMarker =
  /^(?:\[(?:execution|runtime|inspection)\]\s*)*\[owner(?:-attested)?\](?=$|\s|[:-])/iu;
const executionMarker = /^(?:\[inspection\]\s*)*\[(?:execution|runtime)\](?=$|\s|[:-])/iu;
const inspectionMarker = /^\[inspection\](?=$|\s|[:-])/iu;

export type VibeCriterionKind = "standard" | "execution" | "inspection" | "owner";

function requiredKind(text: string, title: string, leaf: string): VibeCriterionKind {
  // Explicit bracket markers only — never guess requirements from English prose.
  // The owner marker wins over [execution]: no runner or CI receipt can satisfy it.
  if (ownerMarker.test(leaf)) return "owner";
  if (
    executionMarker.test(leaf) ||
    /\[(?:execution|runtime)\]/iu.test(text) ||
    /^\[(?:execution|runtime)\]/iu.test(title)
  ) {
    return "execution";
  }
  if (inspectionMarker.test(leaf) || /^\[inspection\]/iu.test(title)) {
    return "inspection";
  }
  return "standard";
}

const MARKER = String.raw`\[(?:owner(?:-attested)?|execution|runtime|inspection)\]`;
const leadingMarkers = new RegExp(String.raw`^(?:${MARKER}[\s:-]*)+`, "iu");
const splitMarkers = (text: string): readonly [markers: string, rest: string] => {
  const markers = leadingMarkers.exec(text)?.[0] ?? "";
  return [markers.trim(), text.slice(markers.length)];
};

const NUMBER = String.raw`(C[1-9]\d{0,2})`;
/** What ends a number: a colon, "C2. ", "C2) " or a spaced dash that does not begin a range. */
const SEPARATOR = String.raw`(?:\s*:|[.)](?=\s)|\s+[-–—](?=\s+(?!\s|C\d)))`;
const bareNumber = new RegExp(`^${NUMBER}(?:${SEPARATOR}|\\s*(?=${MARKER}))(.*)$`, "iu");
/** `[C2]`, `(C2)`, `**C2**` and `**C2:**` stand apart by themselves, so a space may follow. */
const wrappedNumber = new RegExp(
  String.raw`^(?:\[${NUMBER}\]|\(${NUMBER}\)|(?:\*\*|__)${NUMBER}(?:\s*[:.)–—-])?(?:\*\*|__))(?:${SEPARATOR}|(?=\s))(.*)$`,
  "u",
);
/** "(C2) and C3 pass" speaks of criteria instead of numbering one. */
const namesMore = /^(?:(?:and|or|to|through)\b|[&,/–—-])\s*[[(*_]*C\d/u;

function splitNumber(text: string): { readonly id: string; readonly rest: string } | null {
  const wrapped = wrappedNumber.exec(text);
  const match = wrapped ?? bareNumber.exec(text);
  if (!match) return null;
  const id = wrapped ? (wrapped[1] ?? wrapped[2] ?? wrapped[3]) : match[1];
  const rest = match.at(-1)!.trim();
  // A bare "C2:" asks for nothing, so it numbers nothing.
  if (!id || !id.startsWith("C") || !/[\p{L}\p{N}]/u.test(rest) || namesMore.test(rest))
    return null;
  return { id, rest };
}

/**
 * The number a brief gives a criterion, and the criterion without it. Kind markers may stand on
 * either side of the number and always end up in front, where `requiredKind` reads them.
 */
function readNumber(leaf: string): { readonly id: string | null; readonly leaf: string } {
  const [before, text] = splitMarkers(leaf);
  // "**C2: Save** now" keeps its emphasis without the number.
  const bold = /^(?:\*\*|__)/u.exec(text)?.[0] ?? "";
  const whole = splitNumber(text);
  const inside = whole === null && bold ? splitNumber(text.slice(bold.length)) : null;
  const found = whole ?? inside;
  if (!found) return { id: null, leaf };
  const [after, rest] = splitMarkers(found.rest);
  const body = !inside ? rest : rest.startsWith(bold) ? rest.slice(bold.length) : bold + rest;
  return { id: found.id, leaf: [before, after, body.trim()].filter(Boolean).join(" ") };
}

interface BriefLine {
  /** The line without its list marker. */
  readonly text: string;
  readonly indent: number;
  readonly list: boolean;
  /** The text of a heading such as `## Acceptance: the page loads`. */
  readonly inline: boolean;
  readonly inSection: boolean;
  /** The headings above it inside the acceptance section. */
  readonly headings: ReadonlyArray<string>;
  /** What stands between it and the line before; a heading outranks a code fence. */
  readonly after: "heading" | "fence" | null;
}

/** Column of the first character, counting a tab as reaching the next multiple of four. */
function indentOf(raw: string) {
  let column = 0;
  for (const char of raw) {
    if (char === "\t") column += 4 - (column % 4);
    else if (/\s/u.test(char)) column += 1;
    else break;
  }
  return column;
}

/** Every line of a brief that can hold a criterion: no headings, code blocks or empty items. */
function briefLines(description: string): BriefLine[] {
  const lines: BriefLine[] = [];
  const path: { depth: number; label: string }[] = [];
  let acceptanceDepth = 0;
  let after: BriefLine["after"] = null;
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (const raw of description.split(/\r?\n/u)) {
    const line = raw.trim();
    if (fence) {
      const close = /^(`{3,}|~{3,})\s*$/u.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/u.exec(line);
    if (open) {
      const marker = open[1]!;
      const char = marker[0] as "`" | "~";
      // Backtick info strings cannot contain backticks (CommonMark fenced code block).
      if (char === "~" || !open[2]!.includes("`")) {
        fence = { char, length: marker.length };
        after ??= "fence";
        continue;
      }
    }
    if (!line) continue;
    const heading = /^(#{1,6})(?:\s+|(?=acceptance\b))(.+)$/iu.exec(line);
    // The lookbehind keeps a long run of spaces from being scanned once per space.
    const label = (heading?.[2] ?? line).replace(/(?<!\s)\s+#+$/u, "");
    const acceptance = /^acceptance(?: criteria)?\s*:?$/iu.test(label);
    const inlineAcceptance = heading
      ? /^acceptance(?: criteria)?\s*:\s*(.+)$/iu.exec(label)?.[1]?.trim()
      : undefined;
    if (inlineAcceptance) {
      lines.push({
        text: inlineAcceptance,
        indent: 0,
        list: false,
        inline: true,
        inSection: true,
        headings: [],
        after,
      });
      after = null;
      continue;
    }
    if (heading || acceptance) {
      const depth = heading?.[1]?.length ?? 1;
      while (path.length && path[path.length - 1]!.depth >= depth) path.pop();
      if (depth <= acceptanceDepth) acceptanceDepth = 0;
      if (acceptance && !acceptanceDepth) acceptanceDepth = depth;
      if (acceptanceDepth && depth > acceptanceDepth) {
        path.push({ depth, label });
      }
      after = "heading";
      continue;
    }
    const text = line.replace(/^(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)/u, "").trim();
    if (!text || /^([-*+]|\d+[.)])$/u.test(text)) continue;
    lines.push({
      text,
      indent: indentOf(raw),
      list: /^(?:[-*+]|\d+[.)])\s/u.test(line),
      inline: false,
      inSection: acceptanceDepth > 0,
      headings: path.map((section) => section.label),
      after,
    });
    after = null;
  }
  return lines;
}

interface Candidate {
  /** Headings and lead-in lines above the criterion, outermost first. */
  readonly context: ReadonlyArray<string>;
  leaf: string;
  /** It turned out to be a label for the list below it. */
  leadIn?: boolean;
  /** The item's title, which never carries a number. */
  readonly title?: boolean;
}

const textOf = (context: ReadonlyArray<string>, leaf: string) => [...context, leaf].join(" / ");
const lineCandidate = (line: BriefLine): Candidate => ({
  context: line.inSection ? line.headings : [],
  leaf: line.text,
});

/** A line that numbers or marks itself asks for something, so it is always a criterion. */
const standsAlone = (text: string) => {
  const { id, leaf } = readNumber(text);
  return id !== null || requiredKind(leaf, "", leaf) !== "standard";
};

/** The label in a line such as "From this ticket:", or null when it is not one. */
function leadInLabel(text: string): string | null {
  const ending = /:\s*([*_]{0,3})$/u.exec(text);
  if (!ending || standsAlone(text)) return null;
  const label = text.slice(0, ending.index).trimEnd() + ending[1];
  return /^([*_]{1,3})([^*_]+)\1$/u.exec(label)?.[2]?.trim() || label || null;
}

/**
 * Joins the lines of an acceptance section into criteria: a list item takes in the indented lines
 * that continue it, and a line ending in a colon above a list becomes context for that list.
 * Any other line stays a criterion, because dropping one would silently lose a requirement.
 */
function sectionCandidates(lines: ReadonlyArray<BriefLine>): Candidate[] {
  const candidates: Candidate[] = [];
  /** Lead-ins in force and the list items around the current line, each from the outside in. */
  let labels: { readonly indent: number; readonly text: string }[] = [];
  let items: { readonly indent: number; candidate: Candidate }[] = [];
  /** The line before. `indent` is that of the list item it belongs to, or -1 outside a list. */
  let last: { readonly text: string; readonly indent: number; readonly own?: Candidate } | null =
    null;
  for (const line of lines) {
    if (line.after === "heading" || line.inline) {
      labels = [];
      items = [];
    }
    if (line.after !== null || line.inline) last = null;
    items = items.filter(({ indent }) => indent < line.indent);
    if (line.list) {
      labels = labels.filter(({ indent }) => indent < line.indent);
      const label = last !== null && last.indent < line.indent ? leadInLabel(last.text) : null;
      if (last !== null && label !== null) {
        labels.push({ indent: last.indent, text: label });
        if (last.own) last.own.leadIn = true;
      }
    } else {
      const item = items.at(-1);
      const depth = item?.indent ?? -1;
      labels = labels.filter(({ indent }) => indent < depth);
      if (item && !item.candidate.leadIn && !standsAlone(line.text)) {
        item.candidate.leaf += ` ${line.text}`;
        last = { text: line.text, indent: depth };
        continue;
      }
    }
    const candidate: Candidate = {
      context: [...line.headings, ...labels.map(({ text }) => text)],
      leaf: line.text,
    };
    candidates.push(candidate);
    const item = items.at(-1);
    if (line.list) items.push({ indent: line.indent, candidate });
    // Lines below it continue this criterion rather than the item around it.
    else if (item) item.candidate = candidate;
    if (!line.inline)
      last = {
        text: line.text,
        indent: line.list ? line.indent : (item?.indent ?? -1),
        own: candidate,
      };
  }
  return candidates.filter(({ leadIn }) => !leadIn);
}

/**
 * Above this line count, an unstructured brief with no `## Acceptance` heading is
 * treated as prose rather than a line-by-line checklist, falling back to the title
 * plus any explicit `[owner]` lines.
 */
const MAX_UNSTRUCTURED_CRITERIA = 32;

/** The criteria of a brief whose acceptance section is missing or empty. */
function unstructuredCandidates(
  title: string,
  lines: ReadonlyArray<Candidate>,
  isOwner: (leaf: string) => boolean,
): Candidate[] {
  if (lines.length > 0 && lines.length <= MAX_UNSTRUCTURED_CRITERIA) return [...lines];
  return [
    { context: [], leaf: title.trim() || "Complete the requested work", title: true },
    ...lines.filter(({ leaf }) => isOwner(leaf)),
  ];
}

/** The criteria under the current rules, each with the number it carries, if any. */
function readBrief(item: Pick<CriteriaBrief, "title" | "description">) {
  const lines = briefLines(item.description);
  const section = lines.filter(({ inSection }) => inSection);
  const candidates = section.length
    ? sectionCandidates(section)
    : unstructuredCandidates(item.title, lines.map(lineCandidate), (leaf) =>
        ownerMarker.test(readNumber(leaf).leaf),
      );
  const read = candidates.map(({ leaf, title }) => (title ? { id: null, leaf } : readNumber(leaf)));
  const numbered =
    read.every(({ id }) => id !== null) && new Set(read.map(({ id }) => id)).size === read.length;
  return { candidates, read, numbered };
}

/** Whether the brief numbers every criterion itself, so an ID in it can only mean its own number. */
export const briefNumbersCriteria = (item: Pick<CriteriaBrief, "title" | "description">) =>
  readBrief(item).numbered;

/**
 * Extracts review criteria from the item brief.
 *
 * Uses an explicit `## Acceptance` / `## Acceptance Criteria` section when present
 * (capped at `VIBE_MAX_REVIEW_CHECKS`); otherwise uses brief lines up to
 * `MAX_UNSTRUCTURED_CRITERIA` or falls back to the item title (preserving any
 * explicit `[owner]` lines) so valid long briefs never deadlock review.
 *
 * The IDs are the brief's own (`C7: …`) when every criterion has one and no two are the same.
 * Otherwise all of them are positions and the text stays as written, so an ID never means two
 * things. A ticket with `lineNumberedCriteria` keeps one criterion per line, by position: its
 * records name IDs from before briefs could number their own criteria.
 */
export function reviewCriteria(item: CriteriaBrief) {
  return readCriteria(item).map(({ id, text, required }) => ({ id, text, required }));
}

/** The criteria, each with its own words as `leaf`: no headings or lead-ins, no number in use. */
export function readCriteria(item: CriteriaBrief) {
  if (item.lineNumberedCriteria) {
    const lines = briefLines(item.description);
    const section = lines.filter(({ inSection }) => inSection);
    const candidates = section.length
      ? section.map(lineCandidate)
      : unstructuredCandidates(item.title, lines.map(lineCandidate), (leaf) =>
          ownerMarker.test(leaf),
        );
    return candidates.slice(0, VIBE_MAX_REVIEW_CHECKS).map(({ context, leaf }, index) => {
      const text = textOf(context, leaf);
      return { id: `C${index + 1}`, text, leaf, required: requiredKind(text, item.title, leaf) };
    });
  }
  const { candidates, read, numbered } = readBrief(item);
  return candidates.slice(0, VIBE_MAX_REVIEW_CHECKS).map(({ context, leaf }, index) => {
    const own = read[index]!;
    return {
      id: numbered && own.id !== null ? own.id : `C${index + 1}`,
      text: textOf(context, numbered ? own.leaf : leaf),
      leaf: numbered ? own.leaf : leaf,
      // Read behind the number either way, so "C2: [owner] …" is never left to a reviewer.
      required: requiredKind(textOf(context, own.leaf), item.title, own.leaf),
    };
  });
}
