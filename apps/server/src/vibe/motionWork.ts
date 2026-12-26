/**
 * Decides from plain wording whether visible motion is at stake. Criteria use
 * `isMotionWork` on their own text and stay strict. A ticket uses `motionMark`,
 * which also ignores lines that only protect or exclude something.
 */

export const conditionalMotion =
  /\b(?:if|for|when) (?:there is )?(?:visible motion|the change affects|visual changes)\b/iu;
export const nonvisual =
  /\b(?:design (?:work )?only|documentation only|nonvisual|non-visual|server.only|metadata only)\b/iu;
/** A brief that asks for documents only never needs footage. */
export const documentsOnly = /\b(?:design (?:work )?only|documentation only)\b/iu;

const motion =
  "(?:animations?|animated|player camera|first.person (?:rig|hands)|weapon motion|moving (?:rig|prop)|wrist clipping)";
const pattern = (source: string) => new RegExp(source, "iu");
const namesMotion = pattern(`\\b${motion}\\b`);

export const isMotionWork = (text: string) =>
  !conditionalMotion.test(text) && !nonvisual.test(text) && namesMotion.test(text);

// A line loses its mark only when all of its motion words sit inside something it
// protects, and that something reads as a plain name such as "the walk animation".
// Any wording these patterns don't recognise keeps the mark: a wrong mark costs the
// Builder one sentence, a wrongly cleared one silently drops footage.
const det =
  "(?:the|an?|all|any|each|every|both|existing|current|approved|its|their|our|this|that|these|those)";
const ask =
  "(?:add|adjust|animate|blend|bring|build|change|clean|correct|create|double|enable|finish|fix|give|improve|increase|let|loop|make|move|need|needs|overhaul|play|polish|port|raise|rebuild|redo|reduce|refine|refresh|remake|repair|replace|restore|retime|rework|rewrite|slow|smooth|speed|swap|sync|tighten|trim|tune|tweak|update|use|want)";
const better =
  "(?:new|better|cleaner|extra|faster|fewer|improved|less|longer|more|quicker|shorter|slower|smoother|snappier|softer)";
const grammar =
  "(?:about|and|apart|are|as|at|be|because|besides|but|by|can|cannot|could|do|does|during|except|excluding|for|from|has|have|how|if|in|into|is|must|no|not|of|on|only|or|other than|should|so|that|than|to|unless|unlike|until|was|were|when|where|which|while|why|will|with|without|would)";
const adjective = `(?!(?:${det}|${ask}|${grammar})\\b)[\\p{L}\\p{N}’'-]+ `;
const about = "(?:assets?|clips?|code|data|files?|poses?|settings|speeds?|system|timings?|work)";
/** "the approved walk animation", "reload animation timing". `extra` limits the words that carry no "the". */
const nameOf = (extra: number) =>
  pattern(
    `^(?:(?:the )?${about} of )?(?:(?:${det} )+(?:${adjective}){0,3}|(?:${adjective}){0,${extra}})${motion}(?: ${about})?$`,
  );
const shortName = nameOf(1);
const longName = nameOf(3);
/** A plain name without motion, such as "the walk" in "the walk and idle animations". */
const otherName = pattern(`^(?:${det} )*(?:${adjective}){0,3}$`);
const startsWithDet = pattern(`^${det}\\b`);
const startsBetter = pattern(`^${better}\\b`);
const mentionsRest = /\b(?:everything|nothing|anything|the rest|remaining|others?)\b/iu;

const same =
  "(?:unchanged|untouched|alone|(?:exactly )?as (?:is|it is|they are)|the same(?! (?!as\\b|for now\\b|in\\b|and\\b)\\p{L}))";
const outside = "(?:(?:out of|not in|outside) scope|not part of this(?: ticket| item)?|excluded)";
const edit =
  "(?:add|alter|break|chang|edit|introduc|modif|regress|remov|replac|rework|touch)\\p{L}*";
const edits = `${edit}(?:(?:,| or|, or) ${edit})*`;
const notEdited = `(?:(?:must|should|may|will|do|does|is|are) not (?:be |being )?${edit}|(?:must|should|may|will|do|does) not be affected)`;
// "… stays the same after a swap" reports a defect instead of protecting anything.
const defect = "(?! (?:after|when|whenever|even|until|if|during)\\b)";

const leaves = pattern(`^(?:leave|leaving|keep|keeping) (.+?) ${same}\\b${defect}(.*)$`);
const stays = pattern(
  `^(.+?) (?:(?:must |should |will |may |can |to )?(?:(stays|remains|is)|stay|remain|are|be)(?: left| kept)?|left|kept) (?:${same}|${outside})\\b${defect}(.*)$`,
);
const notChanged = pattern(`^(.+?) ${notEdited}(?= *(?:$|[,;]| (?:in|for|here|now|and)\\b))(.*)$`);
const prohibits = pattern(
  `^(?:(?:do not|don['’]t|never|not|without) (?:\\p{L}+ly |even |ever |also )?${edits}|leave (?:alone|unchanged|as (?:is|they are))|preserv(?:e|ing)|respect|no (?:new|further|continuous(?:ly)?)|no (?:\\p{L}+ )?changes? (?:to|in)) (.+)$`,
);
const noChanges = pattern("^(?:no|nothing (?:about|in|to)) (.+) changes?$");
/** Something else must not touch the motion, or has nothing to do with it. */
const unrelated = pattern(
  `^(.+?) (?:(?:must|should|may|will|do|does) not ${edit}|(?:is|are) (?:not part of|unrelated to)) (.+)$`,
);
const excluding = `(?:leave (?:alone|unchanged|as (?:is|they are))|(?:do not|don['’]t|must not|should not) (?:be )?${edit}|${outside}|keep as is|(?:what )?(?:must |should )?stays? (?:unchanged|the same|as (?:is|it is))|non-?goals?|exclu(?:ded|sions?)|unchanged)`;
const excludingLabel = pattern(`^${excluding}$`);
const forbids = pattern(`^(?:do not|don['’]t) ${edit}\\b`);
const labelled = pattern(`^${excluding}(?: ?:| [—–-]) (.+)$`);

const starters =
  "(?:leave|leaving|keep|keeping|preserve|preserving|respect|do not|don['’]t|never|not|without|no)";
const pieceBreak = pattern(
  [
    "[.;!?]+(?:\\s+|$)",
    ":\\s+",
    "\\s[—–-]\\s",
    "[()]",
    ",?\\s+(?:but|while|with|so(?: that)?|because|although|though|then)\\s+",
    `(?:,\\s+|\\s+)(?=without\\b)`,
    `(?:,?\\s+and|,)\\s+(?=${starters}\\b)`,
  ].join("|"),
);
const listBreak = /,?\s+(?:and|or|nor)\s+|,\s*/iu;
const joined = /\s(?:and|or|nor)\s/iu;
const leadIn = /^(?:(?:please|make sure|ensure|check|and)(?: that)? )+/iu;

/**
 * Whether every entry of a protected list that mentions motion is a plain name.
 * `first` and `last` say how much the entries next to the protecting words may hold.
 */
const onlyNames = (list: string, first = shortName, last = shortName) =>
  list.split(listBreak).every((entry, index, entries) => {
    if (!namesMotion.test(entry)) return true;
    const name = index === 0 ? first : index === entries.length - 1 ? last : shortName;
    if (!name.test(entry) || (index > 0 && startsBetter.test(entry))) return false;
    // "walk and idle animations" shares one noun, so a request before it, as in
    // "blend the walk and idle animations", covers the whole list.
    return (
      startsWithDet.test(entry) ||
      entries
        .slice(0, index)
        .every((other) => namesMotion.test(other) || otherName.test(other + " "))
    );
  });
/** As in a sentence. Entries that only commas join, as in "Reload animation, lights stay …", are no list. */
const sentenceList = (list: string) =>
  onlyNames(list, longName) &&
  (joined.test(list) || !namesMotion.test(list.split(listBreak).slice(1).join(", ")));
/** The subject of "… stays as it is": a plain list, with nothing that asks for motion before it. */
function onlySubject(list: string, singular: boolean) {
  const entries = list.split(listBreak);
  const last = entries.pop() ?? "";
  const before = entries.join(", ");
  // "Reload animation, everything else stays the same" protects the rest, not the animation.
  if (namesMotion.test(before) && (singular || !joined.test(list) || mentionsRest.test(last)))
    return false;
  return (
    !startsBetter.test(list) &&
    onlyNames(list, entries.length === 0 ? longName : shortName, longName)
  );
}
/** Whether nothing in this piece of a line asks for motion. */
function onlyProtects(text: string): boolean {
  if (!namesMotion.test(text)) return true;
  const piece = text.trim().replace(leadIn, "");
  const rest = (tail = "") => onlyProtects(tail.replace(/^[ ,]*(?:(?:and|or) )?/iu, ""));
  const left = leaves.exec(piece);
  if (left && !mentionsRest.test(left[1]!.split(listBreak).slice(1).join(", ")))
    return onlyNames(left[1]!, longName) && rest(left[2]);
  const list = prohibits.exec(piece)?.[1] ?? noChanges.exec(piece)?.[1];
  if (list !== undefined && sentenceList(list)) return true;
  const stay = stays.exec(piece);
  if (stay && onlySubject(stay[1]!, stay[2] !== undefined) && rest(stay[3])) return true;
  const unchanged = notChanged.exec(piece);
  if (unchanged && onlySubject(unchanged[1]!, false) && rest(unchanged[2])) return true;
  const other = unrelated.exec(piece);
  return other !== null && !namesMotion.test(other[1]!) && sentenceList(other[2]!);
}

/** The line's words, without quote marks, heading and list markers or emphasis. */
const plain = (line: string) =>
  line
    .replace(/\s+/gu, " ")
    .replace(/^[ >#]*(?:(?:[-*+]|\d+[.)]) )?(?:\[[ x]\] )?/iu, "")
    .replace(/\*+|__/gu, "")
    .replace(/["“”]|^['‘]+/gu, "")
    // "Everything but the reload animation" singles the animation out.
    .replace(/\b((?:every|any|no)thing|all|none)((?: \p{L}+)?) but\b/giu, "$1$2 except")
    .trim();
// "Do not remove the animation; fix it" and "keep it as it is but faster" ask after all.
const asksAgain = pattern(
  `(?<!\\b(?:not|don['’]t|never|to) )\\b(?:${ask} (?:(?:it|them)\\b|(?:this|that|these|those)(?= *(?:$|[,.;!])))|but (?:just |only )?${better}\\b)`,
);
function asksForMotion(line: string): boolean {
  if (!isMotionWork(line)) return false;
  const text = plain(line).replace(/ ?\([^()]*\)/gu, (aside) =>
    namesMotion.test(aside) ? aside : "",
  );
  if (asksAgain.test(plain(line))) return true;
  const inside = labelled.exec(text)?.[1];
  if (inside !== undefined) {
    const [list = "", ...after] = inside.split(/[.;!?]+(?:\s+|$)/u);
    const protectedList = list.replace(startsBetter, "").trim();
    if (onlyNames(protectedList, longName)) return after.some((part) => asksForMotion(part));
  }
  return !text.split(pieceBreak).every(onlyProtects);
}
/** Whether a heading or label says that everything under it is left alone. */
function excludesList(line: string) {
  const label = plain(line).replace(/:$/u, "").trim();
  if (excludingLabel.test(label.replace(/ (?:\(.*\)|(?:for|in) (?:now|this \p{L}+))$/iu, "")))
    return true;
  // "While the lights stay as they are:" and "Retime these, the pose stays unchanged:" introduce work.
  if (/[,;:()]|\b(?:and|but|while|when|with|without|so|then|after|if)\b/iu.test(label))
    return false;
  return (
    forbids.test(label) ||
    [leaves, stays, notChanged].some((form) => form.exec(label)?.at(-1) === "")
  );
}

/**
 * The first line of the title, or of the brief above its acceptance criteria,
 * that asks for visible motion. It makes footage the default for every check.
 */
export function motionMark(title: string, description: string): string | undefined {
  if (documentsOnly.test(description)) return undefined;
  if (asksForMotion(title)) return title.trim();
  // The level of the excluding heading we are under, if any.
  let section: number | null = null;
  // The indent of the excluding label whose list we are in, or -1 when it is not itself a list line.
  let list: number | null = null;
  for (const line of description.split(/\r?\n/u)) {
    const text = line.trim();
    if (!text) continue;
    if (/^(?:#+\s*)?acceptance(?: criteria)?\s*:?$/iu.test(text)) return undefined;
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (section !== null && level > section) continue;
      list = null;
      section = excludesList(heading[2]!) ? level : null;
    }
    if (section !== null) continue;
    const indent = line.length - line.trimStart().length;
    const listed = /^(?:[-*+]|\d+[.)])\s/u.test(text);
    if (list !== null && indent > list && (listed || indent > 0)) continue;
    list = null;
    const label = /:(?:\*\*|__)?$|^(?:(?:[-*+]|\d+[.)])\s+)?(\*\*|__).+\1$/u.test(text);
    if (label && excludesList(text)) list = listed ? indent : -1;
    else if (asksForMotion(text)) return text;
  }
  return undefined;
}
