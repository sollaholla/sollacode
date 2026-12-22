/**
 * What the wording of an answered question card waives.
 *
 * A Vibe role writes the options and the owner picks one, so only the chosen
 * option counts, and only a sentence in it that says outright it waives a
 * criterion by ID. Everything here fails closed: a refused waiver costs the
 * builder one clearer card, a wrongly accepted one skips a check the owner
 * wanted.
 */

/** The option wording the check accepts, quoted in refusals and builder guidance. */
export const cardWaiverWording = (criterion = "C2") =>
  `"Waives ${criterion}." or "Waives the part of ${criterion} about …"`;

export interface WordedWaiver {
  readonly criterion: string;
  /** `part` leaves the rest of the criterion needing evidence. */
  readonly scope: "whole" | "part";
  /** The option's own sentence or sentences that say so. */
  readonly text: string;
}

const WAIVE = /\bwaiv(?:e|es|ed|ing|ers?)\b/iu;
const ID = /\bC\d+\b/giu;
const NEGATED =
  /\b(?:not|never|no|none|nothing|nobody|neither|nor|without|cannot|refus\w*|declin\w*|avoid\w*|instead|rather)\b|n't\b/iu;
const CONDITIONAL =
  /\b(?:if|unless|until|till|when|whenever|once|provided|providing|assuming|pending|whether|depend(?:s|ing)|contingent|subject to|as long as|in case)\b/iu;
/** Timing that turns a waiver with no stated part into a promise. */
const DEFERRED = /\b(?:after|before|later|yet|eventually)\b/iu;
const REMAINDER = /\b(?:rest|remainder|remaining|remains?|still|everything else|other parts?)\b/iu;
const REST_OF = /\b(?:rest|remainder|other parts?) of\b/iu;
const PARTIAL = /\b(?:parts?|portion|only|partly|partially|some|half)\b/iu;

const LIST = String.raw`C\d+(?:(?:,\s*(?:and )?|\s+and\s+|\s*&\s*)C\d+)*`;
const NOUN = String.raw`(?:(?:the )?(?:acceptance )?(?:criterion|criteria|checks?)\s+)?`;
const PART_OF = String.raw`(?:parts?|portion|half|bit|piece|wording|clause|requirement|rule|sentence)\s+(?:of|in|from)\s+${NOUN}`;
const WHOLE_ACTIVE = new RegExp(
  String.raw`^(?:please\s+|(?:this|that|it|i|you)(?:\s+(?:option|choice|answer))?\s+)?(?:also\s+|fully\s+)?waives?\s+(?:all of\s+)?${NOUN}(${LIST})(?:\s+(?:in full|entirely|completely|fully|for (?:this|the) (?:item|ticket|change|fix|work)))?$`,
  "iu",
);
const WHOLE_PASSIVE = new RegExp(
  String.raw`^${NOUN}(${LIST})(?:\s+(?:is|are))?(?:\s+fully)?\s+waived$`,
  "iu",
);
/** What may stand right before "waives": the start, a new clause, or its subject. */
const ACTIVE_LEAD =
  /(?:^|[,:(–—-]\s*|\b(?:and|then|also|which|please|fully|partly|partially|only|this|that|it|i|you|option|choice|answer)\s+)$/iu;
const DIRECT_TARGET = new RegExp(String.raw`^\s+(?:(?:only|just|all of)\s+)*${NOUN}$`, "iu");
const PART_TARGET = new RegExp(String.raw`\b${PART_OF}$`, "iu");
const PASSIVE_LEAD = new RegExp(
  String.raw`^(?:(?:so|then|and|only|just)\s+)*(?:(?:[^,]*\b)?${PART_OF}|${NOUN})$`,
  "iu",
);
const PASSIVE_VERB = /^(.*?)\b(?:is|are)\s+(?:fully\s+|partly\s+|partially\s+)?waived\b(.*)$/iu;
/** Words after an ID that name which part is meant. */
const SCOPING_TAIL =
  /^(?:'s\b|\s*[,(–—-]?\s*(?:only\s+)?(?:for|about|on|that|which|where|covering|saying|requiring|regarding|except)\b)/iu;

const idsIn = (text: string) => [
  ...new Set((text.match(ID) ?? []).map((entry) => entry.toUpperCase())),
];

/** Sentences with their closing mark, so a question can be told from a statement. */
const sentencesOf = (text: string): ReadonlyArray<string> =>
  (text.match(/(?:[^.!?;\n]|\.(?=\S))+[.!?;\n]*/gu) ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const normalize = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’]/gu, "'")
    .replace(/\((?:(?:not )?recommended|in brief)\)/giu, " ")
    .replace(/[^\S\n]+/gu, " ")
    .trim();

type Verdict = "whole" | "part" | "refused";

/** What one sentence that says "waive" does to the one or more criteria it names. */
function readSentence(sentence: string, ids: ReadonlyArray<string>): Verdict {
  if (sentence.includes("?") || CONDITIONAL.test(sentence)) return "refused";
  const body = sentence.replace(/[.!;\s]+$/u, "");
  if (WHOLE_ACTIVE.test(body) || WHOLE_PASSIVE.test(body)) return "whole";
  if (ids.length !== 1) return "refused";

  const at = body.search(/\bC\d+\b/iu);
  const before = body.slice(0, at);
  const after = body.slice(at).replace(/^C\d+/iu, "");
  const tailAllowed = (tail: string, namesPart: boolean) =>
    namesPart || SCOPING_TAIL.test(tail) || !(NEGATED.test(tail) || DEFERRED.test(tail));

  const verb = /\bwaives?\b/iu.exec(before);
  if (verb) {
    const lead = before.slice(0, verb.index);
    const target = before.slice(verb.index + verb[0].length);
    const namesPart = PART_TARGET.test(target);
    return ACTIVE_LEAD.test(lead) &&
      !NEGATED.test(before) &&
      (namesPart || DIRECT_TARGET.test(target)) &&
      tailAllowed(after, namesPart)
      ? "part"
      : "refused";
  }
  const passive = PASSIVE_VERB.exec(after);
  if (!passive || !PASSIVE_LEAD.test(before) || NEGATED.test(before)) return "refused";
  const namesPart = PART_TARGET.test(before);
  return (namesPart || !NEGATED.test(passive[1]!)) && tailAllowed(passive[2]!, false)
    ? "part"
    : "refused";
}

/**
 * The criteria one chosen option waives. `description` is the text the owner
 * could read, already clipped the way the board clips it.
 */
export function optionWaivers(option: {
  readonly label: string;
  readonly description: string;
}): ReadonlyArray<WordedWaiver> {
  const found = new Map<string, { verdict: Verdict; texts: string[] }>();
  let narrowed = false;
  let previousWaived = false;
  for (const sentence of [option.label, option.description].flatMap((text) =>
    sentencesOf(normalize(text)),
  )) {
    const ids = idsIn(sentence);
    const waives = WAIVE.test(sentence);
    // "Waives C2. Only if the build passes." is one conditional statement.
    if (
      previousWaived &&
      /^(?:but|only|unless|until|except|provided|as long as)\b/iu.test(sentence)
    )
      return [];
    previousWaived = waives;
    if (ids.length === 0) {
      if (!waives) continue;
      if (NEGATED.test(sentence) && !REMAINDER.test(sentence)) return [];
      if (PARTIAL.test(sentence) || REMAINDER.test(sentence)) narrowed = true;
      continue;
    }
    let verdict: Verdict | null;
    if (waives) {
      verdict = readSentence(sentence, ids);
      // "Does not waive the rest of C2" narrows a waiver; it does not refuse one.
      if (verdict === "refused" && NEGATED.test(sentence) && REST_OF.test(sentence)) verdict = null;
    } else if (REMAINDER.test(sentence)) verdict = null;
    else continue;
    for (const id of ids) {
      const entry = found.get(id);
      if (verdict === null) {
        if (entry) {
          if (entry.verdict === "whole") entry.verdict = "part";
        } else found.set(id, { verdict: "part", texts: [] });
        continue;
      }
      if (!entry) {
        found.set(id, { verdict, texts: [sentence] });
        continue;
      }
      entry.texts.push(sentence);
      if (verdict === "refused" || entry.verdict === "refused") entry.verdict = "refused";
      else if (verdict === "part") entry.verdict = "part";
    }
  }
  return [...found].flatMap(([criterion, { verdict, texts }]) =>
    verdict === "refused" || texts.length === 0
      ? []
      : [
          {
            criterion,
            scope: narrowed ? ("part" as const) : verdict,
            text: texts.join(" "),
          },
        ],
  );
}

/**
 * Whether a later owner instruction takes back a waiver of this criterion: it
 * names the criterion without waiving it, or withdraws waivers in general.
 * `stillWaives` recognises a typed waiver such as "Skip C2 testing".
 */
export function takesBackWaiver(
  text: string,
  criterion: string,
  stillWaives: (line: string) => boolean,
): boolean {
  return normalize(text)
    .split("\n")
    .some((line) => {
      if (stillWaives(line)) return false;
      return sentencesOf(line).some((sentence) => {
        const ids = idsIn(sentence);
        const waives = WAIVE.test(sentence);
        const withdraws =
          NEGATED.test(sentence) ||
          /\b(?:stop|withdraw\w*|revok\w*|cancel\w*|revers\w*|undo|remove|take back|un-?waive\w*)\b/iu.test(
            sentence,
          );
        if (ids.length === 0) return withdraws && (waives || /\bun-?waive/iu.test(sentence));
        if (!ids.includes(criterion)) return false;
        if (!waives) return true;
        return withdraws && !["whole", "part"].includes(readSentence(sentence, ids));
      });
    });
}
