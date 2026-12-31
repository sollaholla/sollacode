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
  /\b(?:if|unless|until|till|when|whenever|once|provided|providing|assuming|pending|whether|depend(?:s|ing)|conditional|contingent|subject to|as long as|in case)\b/iu;
/** Timing that turns a waiver with no stated part into a promise. */
const DEFERRED = /\b(?:after|before|later|yet|eventually)\b/iu;
const REST = /\b(?:rest|remainder|remaining|everything else|other parts?)\b/iu;
const REST_OF = /\b(?:rest|remainder|other parts?) of\b/iu;
const PARTIAL =
  /\b(?:parts?|portion|only|partly|partial(?:ly)?|some|half|alone|solely|just|exclusively|(?:limited|restricted|confined) to)\b/iu;
const EXCLUSION = /^not\b|\b(?:except|excluding|excludes?|excluded|apart from|other than)\b/iu;
const REQUIRED =
  /\b(?:must|mandatory|required|needs? to|has to|have to|in force|in scope|still (?:appl(?:y|ies)|counts?|needs?))\b/iu;
const OTHER_CRITERIA = /^(?:all |the )?other criteria (?:still )?apply[.!;]*$/iu;
/** Match the entire explanation so a qualification after it cannot get lost. */
const AVAILABILITY =
  /^(?:(?:the|our|this) )?(?:(?:test|target|build) )?(?:device|hardware|runner|host|machine|environment|server) (?:is|was|remains) (?:still |currently )?(?:offline|unavailable|not available|disconnected|down)[.!;]*$/iu;
const CHECK_ORDER =
  /^(?:(?:please|still|also|then|and) )*(?:test|verify|check|prove|enforce|run)\s+/iu;
/** A negation about coverage or skipping work limits the grant. Background like "no device" doesn't. */
const CHECK_SCOPE =
  /\b(?:skip\w*|omit\w*|drop\w*|ignor\w*|exempt\w*|bypass\w*|cover\w*|includ\w*|extend\w*|appl(?:y|ies|ied)|optional|checks?|tests|testing|verify|verification|evidence)\b/iu;

const LIST = String.raw`C\d+(?:(?:,\s*(?:and )?|\s+and\s+|\s*&\s*)C\d+)*`;
const NOUN = String.raw`(?:(?:the )?(?:acceptance )?(?:criterion|criteria|checks?)\s+)?`;
const PART_OF = String.raw`(?:parts?|portion|half|bit|piece|wording|clause|requirement|rule|sentence)\s+(?:of|in|from)\s+${NOUN}`;
const WHOLE_ACTIVE = new RegExp(
  String.raw`^(?:please\s+|(?:this|that|it|i|you)(?:\s+(?:option|choice|answer))?\s+)?(?:also\s+|fully\s+)?waives?\s+(?:all of\s+)?${NOUN}(${LIST})(?:\s+(?:in full|entirely|completely|fully|for this run|for (?:this|the) (?:item|ticket|change|fix|work)))?$`,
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
  const limits: string[] = [];
  const runGrants = new Set<string>();
  let previousWaived = false;
  for (const sentence of [option.label, option.description].flatMap((text) =>
    sentencesOf(normalize(text)),
  )) {
    const ids = idsIn(sentence);
    const waives = WAIVE.test(sentence);
    // "Waives C2. Only if the build passes." is one conditional statement.
    if (
      (previousWaived && /^(?:but|only|except)\b/iu.test(sentence)) ||
      ((previousWaived || found.size > 0) && CONDITIONAL.test(sentence))
    )
      return [];
    previousWaived = waives;
    // "Still offline" alone is background. "C8 still applies" limits the waiver.
    const remainder =
      REST.test(sentence) ||
      ((waives || ids.length > 0) && /\b(?:remains?|still)\b/iu.test(sentence));
    const limited = remainder || PARTIAL.test(sentence) || EXCLUSION.test(sentence);
    const negated = NEGATED.test(sentence);
    const retained =
      (negated || /\b(?:keep|retain|preserve|continue)\b/iu.test(sentence)) &&
      CHECK_SCOPE.test(sentence);
    const isRestriction =
      limited ||
      retained ||
      REQUIRED.test(sentence) ||
      (found.size > 0 && CHECK_ORDER.test(sentence));
    // A reference to C9 doesn't make "keyboard checks or C9" solely about C9.
    const mixed =
      runGrants.size > 0 &&
      ids.length > 0 &&
      !waives &&
      isRestriction &&
      !NAMED_CHECKS_ONLY.test(sentence);
    let verdict: Verdict | null;
    if (ids.length === 0) {
      if (OTHER_CRITERIA.test(sentence)) continue;
      if (waives && negated && !remainder) return [];
      // Keep the restriction in the citation even when it doesn't repeat the ID.
      if (isRestriction) {
        limits.push(sentence);
        continue;
      }
      // Unexplained follow-ups can qualify a run-specific grant even after
      // another "Waives C8." Keep them with the grants already made.
      if (runGrants.size === 0 || AVAILABILITY.test(sentence)) continue;
      ids.push(...runGrants);
      verdict = null;
    } else if (waives) {
      verdict = readSentence(sentence, ids);
      if (verdict === "whole" && /\bfor this run[.!;]*$/iu.test(sentence)) {
        for (const id of ids) runGrants.add(id);
      }
      // "Does not waive the rest of C2" narrows a waiver; it does not refuse one.
      if (verdict === "refused" && negated && REST_OF.test(sentence)) verdict = null;
    } else if (limited) verdict = null;
    else if (retained || requiresCriterion(sentence)) verdict = "refused";
    else if (mixed || ids.some((id) => runGrants.has(id))) verdict = null;
    else continue;
    // Keep the named verdict, but also narrow the earlier run grant.
    const targets = mixed ? new Set([...ids, ...runGrants]) : ids;
    for (const id of targets) {
      const entry = found.get(id);
      if (verdict === null || (mixed && !ids.includes(id))) {
        if (entry) {
          if (entry.verdict === "whole") entry.verdict = "part";
          if (entry.texts.length > 0) entry.texts.push(sentence);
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
  const restriction = limits.length ? " " + limits.join(" ") : "";
  return [...found].flatMap(([criterion, { verdict, texts }]) =>
    verdict === "refused" || texts.length === 0
      ? []
      : [
          {
            criterion,
            scope: restriction ? ("part" as const) : verdict,
            text: texts.join(" ") + restriction,
          },
        ],
  );
}

/*
 * Reversals. A waiver ends when the owner takes it back, not when they mention
 * it: confirming it, asking about it or complaining that it was missed leaves
 * it alone. So each clause has to say outright that the waiver is off, or that
 * the criterion is wanted after all.
 */

const LIST_ANY = String.raw`C\d+(?:(?:\s*,\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+|\s*&\s*)C\d+)*`;
/** The criterion itself, not "the C2 card" or "C2's answer". */
const SUBJECT = String.raw`(?:the\s+)?(?:criterion\s+|check\s+)?${LIST_ANY}(?!\d|'|\s+(?:cards?|answers?|questions?|decisions?|choices?|options?|waivers?)\b)(?:\s+(?:check|criterion|requirement)\b)?`;
const WAIVER_NOUN = String.raw`waivers?\b(?!\s+(?:questions?|cards?|requests?|prompts?|notes?)\b)`;
const NOT = String.raw`(?:\b(?:not|never|cannot|no longer)\b|n't\b)`;
const words = (list: string) => String.raw`(?:\s+(?:${list}))*`;
/** Words that keep a negation attached to "waive": "not to be waived", unlike "don't ask, C2 is waived". */
const BETWEEN = words(
  String.raw`to|be|been|being|get|want|wanted|agree|agreed|mean|meant|say|said|saying|think|intend|going|allow|allowed|accept|approve|apply|use|honou?r|treat|consider|should|can|even|actually|really|ever|you|me|i|we|it|that|this|the|a|an|any|as|is|was|are|have|has|had|for|of|my|your|criterion|and|or|C\d+`,
);
const NOT_WAIVED = new RegExp(
  [
    String.raw`${NOT}${BETWEEN}\s+(?:waiv(?:e|es|ed|ing)\b|${WAIVER_NOUN})`,
    String.raw`\b(?:stop|without)${words(String.raw`the|a|any|my|C\d+`)}\s+(?:waiving\b|${WAIVER_NOUN})`,
    String.raw`\bno\s+(?:more\s+)?(?:waiving\b|${WAIVER_NOUN})`,
    String.raw`\bno longer need${words(String.raw`the|a|my|that|C\d+`)}\s+${WAIVER_NOUN}`,
    String.raw`\bwaived${words(String.raw`C\d+|it|that|this`)}\s+(?:by (?:mistake|accident)|in error)\b`,
    String.raw`\b(?:accidentally|mistakenly|wrongly)\s+waived\b`,
    String.raw`\bwrong to (?:have )?waived?\b`,
    String.raw`(?:(?<!\bnot\s|n't\s)\bagainst|\b(?:instead of|rather than))\s+waiving\b`,
    String.raw`\bthan\s+(?:to\s+)?waiv(?:e|ing)\b`,
    String.raw`\bwaiving${words(String.raw`C\d+|it|that|this`)}\s+was\s+(?:wrong|(?:a|my) mistake)\b`,
  ].join("|"),
  "iu",
);
/** "Forget the waiver", or with an ID "ignore my C2 answer". */
const WITHDRAW = new RegExp(
  String.raw`(?:^|\b(?:please|just|now|then|actually|also|and|can|should|must|i|let's|(?:want|like|need|decided|going|have) to)\s+)(?:i(?:'ve|'m|\s+have|\s+am)?\s+)?(?:forget|ignor(?:e|ing)|disregard(?:ing)?|scrap|drop(?:ping)?|cancel(?:l?ing|l?ed)?|withdr[ae]w(?:n|ing)?|revok(?:e|ed|ing)|rescind(?:ed|ing)?|rever(?:s(?:e|ed|ing)|t(?:ed|ing)?)|undo(?:ing)?|remov(?:e|ed|ing)|retract(?:ed|ing)?|void|delete|lift|end|overrul(?:e|ed|ing)|overrid(?:e|ing)|scratch|kill|never\s*mind|t(?:ake|ook|aken|aking)(?:\s+back)?)${words(String.raw`about|on|back|the|that|this|those|all|any|every|my|our|earlier|previous|old|last|C\d+(?:'s)?|for`)}\s+(?:${WAIVER_NOUN}|(answers?|decisions?|choices?|exemptions?|exceptions?|what i (?:said|decided|chose|picked|answered))\b)`,
  "iu",
);
const WAIVER_ENDED = new RegExp(
  String.raw`\b${WAIVER_NOUN}(?:\s+(?:for|of|on)\s+${LIST_ANY})?\s+(?:(?:(?:is|are|has been|have been|(?:must|should|can|needs? to) be)${words("now|all|hereby|officially|also")}\s+(?:withdrawn|cancell?ed|revoked|rescinded|reversed|undone|void|off|gone|over|removed|retracted|lifted|invalid|not (?:valid|ok(?:ay)?|good|in force))|(?:withdrawn|cancell?ed|revoked|rescinded)$|(?:must|should|can) be (?:ignored|forgotten|dropped)|(?:is|was)${words("all")}\s+(?:wrong|(?:a|my) mistake|an? (?:error|accident)))\b|(?:no longer|does not|doesn't)\s+(?:appl(?:y|ies)|stands?|holds?|counts?)(?:\s+(?:any ?more|any longer|now|to C\d+))?$)`,
  "iu",
);
const UNWAIVE = /\bun-?waiv(?:e|ed|ing)\b/iu;
const CHANGED_MIND = /\bchanged my mind\b(?:\s+(?:about|on|regarding)\s+(.+))?/iu;
const CHANGED_TARGET = new RegExp(
  String.raw`^(?:(?:the|that|this|my)\s+)*(?:waiv(?:er|ers|ing)\b|${SUBJECT})`,
  "iu",
);
const JUST_DO_IT = /^(?:please\s+)?(?:fix|do|test|check|finish)\s+(?:it|that|the work)\b/iu;

const ADVERBS = words("really|now|still|also|just|actually|definitely|absolutely|again|do|does");
const ENDING = String.raw`(?=\s*$|\s+(?:properly|again|too|as well|after all|anyway|now|first|before|for|on|to|with|in|like|please|then|instead|as written)\b)`;
/** "Please also fix C2": what may come before an order that opens a clause. */
const ORDER = String.raw`^(?:(?:please|now|actually|also|then|ok|okay|yes|just|go|back|and|you|we|let's|must|should|(?:need|have) to|go back to)\s+)*`;
/** "I want you to", "I'd rather you", "I told you to". */
const WISH = String.raw`(?:(?:want|(?<!\bno\s)need|like|love|prefer|expect|rather|asking|telling)|\bi(?:\s+(?:just|already))?\s+(?:asked|told))(?:\s+(?:that\s+)?(?:you|us|them|the builder))?(?:\s+to)?`;
/** "It's time to", "the builder needs to", "go ahead and". */
const DUE = String.raw`time\s+(?:for you\s+)?to|(?:needs|has|have|got|decided|better|back|sure|ahead|remember|start|try)\s+(?:to|and)`;
/** How a request for the criterion starts. */
const ASKING = String.raw`(?:${ORDER}|\b(?:please|let's|should|must|${WISH}|${DUE})\s+(?:(?:please|now|also|just|actually|really|first)\s+)*)`;
const RESULT = String.raw`(?:done|tested|verified|checked|fixed|met|enforced|working|passing|proven|finished|completed|covered|implemented|restored|reinstated)`;
const HOLDS = String.raw`(?:holds?|works?|pass(?:es)?|appl(?:y|ies)|${RESULT})`;
const NAMED_CHECKS_ONLY = new RegExp(
  "^(?:" +
    String.raw`(?:please )?(?:(?:do not|don't|never) (?:skip|omit|drop|ignore|bypass)|keep|retain) ${SUBJECT}` +
    String.raw`|${CHECK_ORDER.source}${SUBJECT}` +
    String.raw`|${SUBJECT} (?:still )?(?:(?:must|should) (?:still )?)?${HOLDS}` +
    String.raw`|${SUBJECT} (?:is|are|remains?) (?:still )?(?:required|mandatory|in force|in scope)` +
    ")[.!;]*$",
  "iu",
);
/** Requests to do the criterion. These count when put politely as a question too. */
const REQUESTED = [
  String.raw`${ASKING}(?:re-?)?(?:test|verify|check|prove|fix|do|build|hold|implement|enforce|meet|satisfy|finish|complete|restore|reinstate|cover|honou?r|require|address|tackle|(?:start )?work on|take care of|bring back|put back|go back to|return to|carry on with|continue with)(?:\s+(?:the work|work) (?:on|for))?\s+${SUBJECT}${ENDING}`,
  String.raw`${ASKING}(?:get|make)\s+${SUBJECT}\s+(?:to\s+)?(?:${HOLDS}|back|right)\b`,
  String.raw`${ASKING}(?:bring|put|turn|add|switch)\s+${SUBJECT}\s+back\b`,
  String.raw`${ASKING}(?:treat|count|consider|mark)\s+${SUBJECT}\s+as\s+(?:still\s+)?(?:required|mandatory|needed|in force|in scope|not optional)\b`,
  String.raw`\b(?:make sure|ensure)\s+(?:that\s+)?${SUBJECT}(?:\s+(?:is|are|gets?|still|really|actually))*\s+${HOLDS}\b`,
];
const WANTING = words("do|still|now|really|actually|also|would|just|much");
/** Statements that the criterion counts. */
const STATED = [
  String.raw`${SUBJECT}${ADVERBS}\s+(?:must|has to|have to|needs? to|had better|ought to|shall|should(?!\s+not\b))\b`,
  String.raw`${SUBJECT}${ADVERBS}\s+(?:is|are)${ADVERBS}\s+(?:required|mandatory|needed|necessary|non-negotiable|in force|back(?:\s+(?:on|in))?|not (?:optional|negotiable|exempt)|no longer optional)\b`,
  String.raw`${SUBJECT}${ADVERBS}\s+(?:applies|apply|matters?|counts?(?!\s+as\b))\b`,
  String.raw`\b(?:i|we)(?:(?:'d)?${WANTING}\s+(?:want|need|expect|require|prefer|rather)|(?:'d|\s+would)${WANTING}\s+(?:like|love))(?:\s+(?:to\s+)?(?:have|see|get))?\s+${SUBJECT}(?=\s*$|\s+(?:to|${RESULT}|back|after all|too|as well|again|now|properly)\b)`,
  String.raw`${SUBJECT}.*\bafter all\b`,
  String.raw`\bafter all\b.*${SUBJECT}`,
];
const compile = (sources: ReadonlyArray<string>) =>
  sources.map((source) => new RegExp(source, "iu"));
const REQUESTS = compile(REQUESTED);
/** Ways to say the criterion is wanted, each needing `RELEASED` to be absent. */
const WANTED = [...REQUESTS, ...compile(STATED)];
/** An option that is nothing but the order, such as "Fix C2". */
const PLAIN_ORDER = new RegExp(
  String.raw`^(?:fix|do|implement|enforce|meet)\s+${SUBJECT}(?:\s+(?:now|first|properly|as written))?$`,
  "iu",
);
/** "Can you check C2?" may only ask how it stands; "after all" or "too" makes it a request. */
const ONLY_CHECK =
  /^(?!.*\b(?:after all|again|anyway|too|as well|properly)\b).*\bcheck\s+(?:the\s+)?C\d/iu;
/** "Don't hand in until C2 holds". */
const HAND_IN_WAITS = new RegExp(
  String.raw`${NOT}\s+(?:hand|submit|ship|release|merge|finish|stop|land|close)\b.*\b(?:until|till|before|unless|without)\s+${SUBJECT}`,
  "iu",
);
const NOT_SKIPPED = new RegExp(
  String.raw`${NOT}${words("to|just|you|want")}\s+(?:skip|drop|ignore|exempt)(?:ping|ing)?\s+${SUBJECT}|${SUBJECT}\s+(?:(?:must|should|can|is|are|may)\s*(?:not|n't)|cannot)(?:\s+be)?\s+(?:skipped|dropped|ignored|exempt(?:ed)?|optional)\b`,
  "iu",
);
/** An option cannot both waive a criterion and ask for it in another sentence. */
function requiresCriterion(sentence: string) {
  return clausesOf(sentence).some(
    (clause) =>
      NOT_SKIPPED.test(clause) ||
      HAND_IN_WAITS.test(clause) ||
      WANTED.some((pattern) => pattern.test(clause)),
  );
}
/** "Everything except C2 must hold" wants the others. */
const LEFT_OUT =
  /\b(?:except(?: for)?|other than|besides|apart from|aside from|excluding|but)\s*$/iu;
/** What follows says the criterion is settled, not wanted: "C2 should be fine". */
const RELEASED =
  /\b(?:skip\w*|drop\w*|ignor\w*|remov\w*|exempt\w*|settled|fine|ok(?:ay)?|good|enough|(?:un)?block\w*|delay\w*|wait|clos\w*|clear\w*|accepted|already|by now|typo|mistake|as (?:it )?is|as (?:i|you|we) (?:decided|said|chose|answered))\b/iu;
/** Role-written option text names criteria in passing, so it must also say things changed. */
const RESTORES =
  /\b(?:after all|again|anyway|no longer|back (?:on|in)|enforc\w*|reinstat\w*|restor\w*|requir\w*)\b/iu;
const REST_OF_CRITERION =
  /\b(?:rest|remainder|remaining|other (?:parts?|half)|everything else)\b.*\bC\d/iu;
const NEGATED_LEAD = new RegExp(
  String.raw`(?:${NOT}|\b(?:nobody|no one)\b)(?:\s+[\w']+){0,2}\s*$`,
  "iu",
);
/** A condition, a "why", or what somebody else said: not the owner's own instruction. */
const NOT_OWN_WORDS =
  /\b(?:if|whether|unless|why|how come)\b|\b(?:reviewer|builder|advisor|agent|it|he|she|they|you|card|check|status|board|message|prompt)\b.*\b(?:says?|said|saying|claims?|claimed|thinks?|thought|keeps?|asks?|asked|told|insists?|reports?|reported|shows?|showed|wants?|treats?|treated)\b/iu;
/** "Fix C2, ok?" is not a question. */
const TAG = /,?\s+(?:ok|okay|please)\s*\?+$/iu;
const QUESTION = /\?|^(?:why|how|is|are|does|did|was|were|has)\b(?!\s+not\b)/iu;
const POLITE_REQUEST =
  /^(?:(?:actually|ok|okay|so|hmm|sorry|hey|hi|no|yes|and|but|well|also|wait|oh|then|please)[,\s]+)*(?:can|could|would|will)\s+(?:you|we)\s+(?!like\b|say\b|prefer\b|want\b|rather\b)(?:please\s+)?/iu;
const DESPITE_WAIVER = new RegExp(
  String.raw`\b(?:despite|regardless of|in spite of|notwithstanding|even with)${words(String.raw`the|my|that|any|C\d+`)}\s+${WAIVER_NOUN}`,
  "giu",
);

const CLAUSE_BREAK =
  /\s*(?:,(?:\s*(?:and|but|so|then|yet)\b(?!\s+C\d))?|(?<!\b(?:all|every\w+|any\w+)\s)\bbut\b|\b(?:because|since|so|although|though)\b|\band\b(?!\s+C\d)|\band\b(?=\s+C\d+\s+(?:must|has|have|needs?|should|still|is|are|applies)\b)|\s[–—-]+\s|(?<!\b(?:says?|said|shows?|asks?|asked|reports?)):)\s*/iu;
const ONLY_IDS = /^(?:(?:and|or)\s+)?C\d+(?:\s*(?:and|or|&)\s*C\d+)*$/iu;

/**
 * Longest stretch of text matched at once, so the patterns stay cheap on a
 * pasted log. A longer clause is read in overlapping pieces.
 */
const CLAUSE_MAX = 240;
const CLAUSE_OVERLAP = 80;
function* pieces(clause: string) {
  for (let at = 0; ; at += CLAUSE_MAX - CLAUSE_OVERLAP) {
    const last = at + CLAUSE_MAX >= clause.length;
    const piece = clause.slice(at, at + CLAUSE_MAX);
    // A cut must not turn C21 into C2, so a word split at either end is left out.
    const whole = at === 0 ? piece : piece.replace(/^\S+/u, "");
    yield last ? whole : whole.replace(/\S+$/u, "");
    if (last) return;
  }
}

/** A sentence's clauses, keeping "C2, C3 and C4" together. */
function clausesOf(sentence: string): ReadonlyArray<string> {
  const clauses: string[] = [];
  let pending = "";
  for (const part of sentence.replace(/[.!?;\s]+$/u, "").split(CLAUSE_BREAK)) {
    const clause = part.trim();
    if (!clause) continue;
    if (ONLY_IDS.test(clause)) {
      const ids = clause.replace(/^(?:and|or)\s+/iu, "");
      if (!pending && /\bC\d+$/iu.test(clauses.at(-1) ?? ""))
        clauses.push(`${clauses.pop()} and ${ids}`);
      else pending = pending ? `${pending} and ${ids}` : ids;
      continue;
    }
    clauses.push(pending ? `${pending}${/^C\d/iu.test(clause) ? " and" : ""} ${clause}` : clause);
    pending = "";
  }
  return (pending ? [...clauses, pending] : clauses).flatMap((clause) => [...pieces(clause)]);
}

/** Whether `pattern` matches as the owner's own, un-negated statement. */
const states = (pattern: RegExp, clause: string, negatable = false) => {
  const match = pattern.exec(clause);
  if (!match) return false;
  const lead = clause.slice(0, match.index);
  return !NOT_OWN_WORDS.test(lead) && !(negatable && NEGATED_LEAD.test(lead));
};

/** The criterion right after "waiving". */
const OBJECT = new RegExp(String.raw`^\s+${SUBJECT}`, "iu");
/** Whether a clause says a waiver is off. An answer or decision has to be named by criterion. */
function withdrawsWaiver(clause: string, criterion: string, ids: ReadonlyArray<string>): boolean {
  if (states(NOT_WAIVED, clause)) {
    // "Waive C2 instead of waiving C4" is about C4.
    const match = NOT_WAIVED.exec(clause)!;
    const after = OBJECT.exec(clause.slice(match.index + match[0].length));
    return (!after || idsIn(after[0]).includes(criterion)) && !REST_OF_CRITERION.test(clause);
  }
  if (states(UNWAIVE, clause, true) || states(WAIVER_ENDED, clause))
    return !REST_OF_CRITERION.test(clause);
  if (!states(WITHDRAW, clause, true)) return false;
  return WITHDRAW.exec(clause)![1] === undefined || ids.length > 0;
}

/** Whether a clause asks for the criterion. `asked` is a "can you …", which counts only as a request. */
const wantsCriterion = (
  clause: string,
  criterion: string,
  written: "owner" | "role",
  asked: boolean,
) => {
  const own = clause.replace(DESPITE_WAIVER, " ");
  if (WAIVE.test(own) || REST_OF_CRITERION.test(own)) return false;
  const names = (pattern: RegExp) => idsIn(pattern.exec(own)?.[0] ?? "").includes(criterion);
  if ([NOT_SKIPPED, HAND_IN_WAITS].some((pattern) => states(pattern, own) && names(pattern)))
    return true;
  if (RELEASED.test(own) || (asked && ONLY_CHECK.test(own))) return false;
  if (written === "role" && !RESTORES.test(own) && !PLAIN_ORDER.test(own)) return false;
  return (asked ? REQUESTS : WANTED).some((pattern) => {
    const match = pattern.exec(own);
    return (
      match !== null &&
      names(pattern) &&
      !LEFT_OUT.test(own.slice(0, match.index)) &&
      states(pattern, own, true)
    );
  });
};

/**
 * Whether a later instruction takes back a waiver of this criterion. Only a
 * reversal does: the waiver is called off ("Forget the waiver", "Don't waive
 * C2"), or the criterion is wanted after all ("C2 must hold after all").
 * Questions, confirmations and passing mentions do not. `stillWaives`
 * recognises a typed waiver such as "Skip C2 testing". `written` is "role" for
 * the text of an option a role wrote and the owner picked.
 */
export function takesBackWaiver(
  text: string,
  criterion: string,
  stillWaives: (line: string) => boolean,
  written: "owner" | "role" = "owner",
): boolean {
  /** What "it" stands for: the criteria the clause before named, unless it waived them. */
  let subject: ReadonlyArray<string> = [];
  for (const line of normalize(text).split("\n")) {
    if (line.startsWith(">") || stillWaives(line)) continue;
    for (const sentence of sentencesOf(line)) {
      const question = QUESTION.test(sentence.replace(TAG, ""));
      const polite = POLITE_REQUEST.test(sentence);
      if (question && !polite) {
        subject = idsIn(sentence);
        continue;
      }
      const named = idsIn(sentence);
      const clauses = clausesOf(sentence.replace(POLITE_REQUEST, ""));
      const concerns = (ids: ReadonlyArray<string>) =>
        ids.length > 0 ? ids.includes(criterion) : named.length === 0 || named.includes(criterion);
      for (const [index, clause] of clauses.entries()) {
        const ids = idsIn(clause);
        if (concerns(ids) && withdrawsWaiver(clause, criterion, named)) return true;
        const mind = CHANGED_MIND.exec(clause);
        if (mind && states(CHANGED_MIND, clause, true) && concerns(ids)) {
          const rest = clauses.slice(index + 1);
          const waivesAgain = rest.some((entry) => WAIVE.test(entry));
          const aimed = mind[1]
            ? CHANGED_TARGET.test(mind[1])
            : ids.length > 0 || rest.every((entry) => JUST_DO_IT.test(entry));
          if (aimed && !waivesAgain) return true;
        }
        const resolved =
          ids.length > 0 || subject.length === 0
            ? clause
            : clause
                .replace(/^(?:it|that|this|they|both|these|those)\b/iu, subject.join(" and "))
                .replace(
                  /^((?:please\s+)?(?:fix|test|verify|check|do))\s+(?:it|that|them)\b/iu,
                  (_, verb) =>
                    /\b(?:after all|anyway)\b/iu.test(clause) ||
                    !WAIVE.test(clauses[index - 1] ?? "")
                      ? `${verb} ${subject.join(" and ")}`
                      : clause,
                );
        if (wantsCriterion(resolved, criterion, written, polite)) return true;
        if (ids.length > 0) subject = ids;
        else if (resolved === clause) subject = [];
      }
    }
  }
  return false;
}
