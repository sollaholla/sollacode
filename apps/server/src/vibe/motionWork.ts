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

export function isMotionWork(text: string) {
  return (
    !conditionalMotion.test(text) &&
    !nonvisual.test(text) &&
    /\b(?:animations?|animated|player camera|first.person (?:rig|hands)|weapon motion|moving (?:rig|prop)|wrist clipping)\b/iu.test(
      text,
    )
  );
}

// The patterns below only ever clear a mark. A wrong mark costs the Builder one
// sentence, a wrongly cleared one silently drops footage, so unclear lines keep it.
const det = "(?:the|an?|all|any|each|every|its|their|our|this|that|these|those)";
// "Retime the …" and "Speed up …" are requests, recognised by shape so that no verb list is needed.
const imperative = `(?!(?:${det}|both|for|in)\\b)[\\p{L}-]+ (?:(?:up|down|out)\\b|${det}\\b)`;
const same =
  "(?:unchanged|untouched|alone|as (?:is|it is|they are)|the same(?! (?!as\\b|for\\b|in\\b|and\\b)\\p{L}))";
const outside = "(?:(?:out of|not in|outside) scope|not part of|excluded)";
const edit =
  "(?:add|alter|break|chang|edit|introduc|modif|regress|remov|replac|rework|touch)\\p{L}*";
const modalNot = "(?:must|should|may|will|do|does) not";
const stays = `(?:(?:stays?|remains?|is|are|be|left|kept) (?:${same}|${outside}))`;
const pattern = (source: string) => new RegExp(source, "iu");

const link = "(?:but|while|with|so(?: that)?|because|although|though)";
const clauseBreak = pattern(
  [
    "(?<=[.;!?])\\s+",
    `,?\\s+(?=(?:${link}|without|leaving)\\b)`,
    ",\\s+(?=(?:not|just|only|instead)\\b)",
    `(?:,|\\s[—–-])\\s+(?=${imperative})`,
    `,?\\s+(?:and|then)\\s+(?=(?:leave|keep|preserve|respect|do not|don['’]t|never)\\b|${imperative}|${det} [^,]{1,80} (?:stays|remains|is)\\b)`,
    `(?<=\\b(?:${same}|scope|excluded))(?:,?\\s+(?:and|then)\\s+|,\\s+)`,
  ].join("|"),
);
// "Walk loops and the idle pose stay …" shares one verb only when both halves are named the same way.
const secondSubject = pattern(`,?\\s+and\\s+(?=${det} [^,]{1,80} (?:stay|remain|are)\\b)`);
const leadingLinks = pattern(`^(?:(?:${link}|please)\\s+)+`);
const startsWithSubject = pattern(`^(?:${det}|both)\\b`);
const startsWithRequest = pattern(`^${imperative}`);

const rulesOut = pattern(
  `^(?:(?:do not|don['’]t|never|not|without) (?:\\p{L}+ )?${edit}\\b|(?:leave|leaving|keep|keeping)\\b.{1,300}?\\b${same}|(?:preserv(?:e|ing)|respect|no (?:new|further|continuous\\p{L}*|(?:\\p{L}+ ){0,4}changes?))\\b)`,
);
// "… stays the same after a swap" reports a defect instead of protecting anything.
const staysPut = pattern(
  `\\b(?:${stays}|${modalNot} be ${edit})(?! (?:after|when|whenever|even|until|if)\\b)`,
);
const mustNotEdit = pattern(`^(.*?)\\b${modalNot} ${edit}\\b(.*)$`);
const excluding = pattern(
  "^(?:leave (?:alone|unchanged|as (?:is|they are))\\b|(?:do not|don['’]t) (?:touch|change)\\b|(?:out of|not in|outside) scope\\b|not part of\\b|keep as is\\b|(?:what )?stays? (?:the same|as (?:is|it is))\\b|(?:non-?goals?|exclu(?:ded|sions?)|unchanged)(?=\\s*(?:[:(—–]|$)))",
);
const keepsLabel = pattern(`^(?:leave|keep)\\b.*\\b${same}$`);
const staysLabel = pattern(`\\b(?:${stays}|${modalNot} (?:be )?${edit})$`);
// "While the lights stay as they are:" introduces work, not a list of things to leave alone.
const introducesWork = pattern(`^(?:${link}|without)\\b`);

/** The line's words, without quote marks, list markers or emphasis. */
const plain = (line: string) =>
  line
    .replace(/\s+/gu, " ")
    .replace(/^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ x]\]\s+)?/iu, "")
    .replace(/\*+|__/gu, "")
    .replace(/^["'“‘]+/u, "")
    .trim();
const clausesOf = (line: string) =>
  plain(line)
    .split(clauseBreak)
    .flatMap((part) => (startsWithSubject.test(part) ? [part] : part.split(secondSubject)))
    .map((part) => part.replace(leadingLinks, "").trim())
    .filter(Boolean);

function protects(clause: string) {
  if (rulesOut.test(clause) || excluding.test(clause)) return true;
  if (startsWithRequest.test(clause)) return false;
  if (staysPut.test(clause)) return true;
  // "The importer must not touch the animations" protects them. "The reload
  // animation must not touch the wrist" asks for motion work.
  const [, subject, rest] = mustNotEdit.exec(clause) ?? [];
  return subject !== undefined && (!isMotionWork(subject) || !/\p{L}/u.test(rest ?? ""));
}
const asksForMotion = (line: string) =>
  isMotionWork(line) && clausesOf(line).some((part) => isMotionWork(part) && !protects(part));
/** Whether a heading or label says that everything under it is left alone. */
const excludesList = (label: string) => {
  const name = label.replace(/[:\s*_]+$/u, "");
  const parts = clausesOf(name);
  return (
    parts.length > 0 &&
    !introducesWork.test(plain(name)) &&
    parts.every(
      (part) =>
        excluding.test(part) ||
        keepsLabel.test(part) ||
        (!startsWithRequest.test(part) && staysLabel.test(part)),
    )
  );
};

/**
 * The first line of the title, or of the brief above its acceptance criteria,
 * that asks for visible motion. It makes footage the default for every check.
 */
export function motionMark(title: string, description: string): string | undefined {
  if (documentsOnly.test(description)) return undefined;
  if (asksForMotion(title)) return title.trim();
  const intro = description.split(/^\s*(?:#+\s*)?acceptance(?: criteria)?\s*:?\s*$/imu, 1)[0] ?? "";
  // The level of the excluding heading we are under, if any.
  let section: number | null = null;
  // The indent of the excluding label whose list we are in, or -1 when it is not itself a list line.
  let list: number | null = null;
  for (const line of intro.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const heading = /^ {0,3}(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (section !== null && level > section) continue;
      list = null;
      section = excludesList(heading[2]!) ? level : null;
      if (section !== null) continue;
    }
    if (section !== null) continue;
    const indent = /^\s*/u.exec(line)![0].length;
    const listed = /^\s*(?:[-*+]|\d+[.)])\s/u.test(line);
    if (list !== null && indent > list && (listed || indent > 0)) continue;
    list = null;
    const label = /:[\s*_]*$|^\s*(?:(?:[-*+]|\d+[.)])\s+)?(\*\*|__).+\1\s*$/u.test(line);
    if (label && excludesList(line)) list = listed ? indent : -1;
    else if (asksForMotion(line)) return line.trim();
  }
  return undefined;
}
