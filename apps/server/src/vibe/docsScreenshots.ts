import { VIBE_SCRATCH_DIR } from "./scratchPolicy.ts";

const DOCS_DIR_SEGMENT = /^(?:docs?|documentation)$/iu;
const RASTER_IMAGE_BASENAME = /^.+?\.(?:png|jpe?g|webp|gif|bmp|tiff?|avif)$/iu;
const SCRATCH_DIR_SEGMENT = /^\.solla-cache$/iu;

// Require the image noun to be the head noun of the phrase (followed by punctuation,
// end-of-segment, a preposition, or conjunction) rather than a modifier of a feature/doc
// noun (e.g. "screenshot upload feature", "image cropper", "image gallery docs").
const IMAGE_HEAD_NOUN_BOUNDARY =
  "(?=$|[,.;:!?)}\\]]|\\s+(?:in|into|to|under|of|for|from|on|at|inside|and|or|showing|depicting|illustrating|capturing|that|which)\\b)";

const IMAGE_NOUN = `(?:screenshots?|images?|diagrams?|figures?|gifs?|pngs?|jpe?gs?|webps?|charts?|illustrations?|mockups?)${IMAGE_HEAD_NOUN_BOUNDARY}`;

// Strictly repository documentation destinations (never UI-only terms like "dashboard" or "user-facing" alone).
const DOCS_TARGET =
  "(?:docs?\\/|documentation|readme|\\bdocs\\b|\\bdoc\\b(?=\\s+(?:folder|dir|directory|files?|pages?|images?|screenshots?|diagrams?|figures?|media))|\\.mdx?\\b)";

const DELIVERABLE_VERB =
  "(?:add(?:ing)?|commit(?:ting)?|save|saving|store|storing|include|including|embed(?:ding)?|insert(?:ing)?|update|updating|replace|replacing|create|creating|generate|generating|refresh(?:ing)?|publish(?:ing)?|keep(?:ing)?|allow(?:ing)?|retain(?:ing)?|place|placing|put(?:ting)?|deliver(?:ing)?|ship(?:ping)?|check(?:ing)?\\s+in)";
const DOCS_EDIT_VERB =
  "(?:add(?:ing)?|update|updating|create|creating|write|writing|build(?:ing)?|document(?:ing)?|refresh(?:ing)?|expand(?:ing)?|enrich(?:ing)?|illustrate|illustrating|generate|generating|publish(?:ing)?|keep(?:ing)?)";

// Short non-bridging modifier gap that never crosses conjunctions, verification verbs, or meta-doc words.
const SHORT_MODIFIER_GAP =
  "(?:\\s+(?!(?:and|or|but|for|about|how|when|to|verify(?:ing)?|test(?:ing)?|check(?:ing)?|prove|proving|attach(?:ing)?|instructions?|details?|notes?|info|explaining|describing|documenting|covering|mentioning|referencing)\\b)[a-z0-9_/'-]+){0,5}\\s+";

// Do not treat prose documenting a feature ("document how to add screenshots", "explain adding screenshots") as a deliverable image ask.
const NOT_PRECEDED_BY_DOC_PROSE =
  "(?<!\\b(?:document|documenting|explain|explaining|describe|describing|detail|detailing|how\\s+to|for|about|when)\\s+)";

const PAREN_EXAMPLE_CLAUSE = /\([^()]*\b(?:for example\b|e\.g\b\.?|i\.e\b\.?|such as\b)[^()]*\)/giu;
const INLINE_EXAMPLE_CLAUSE =
  /\b(?:for example\b|e\.g\b\.?|i\.e\b\.?|such as\b)(?:[^.;\n!?]|\.(?!\s|$))*/giu;
const TRAILING_CONTRAST = /(?:\b(?:instead of|rather than|as opposed to|without)\b[\s\S]*)$/iu;
const PROHIBITION_SENTENCE =
  /\b(?:never|don['’]?t|do not|must not|should not|avoid|prevent|forbid|ban|block|flag|prohibit|disallow|stop)\b/iu;
const SCRATCH_REDIRECT_SENTENCE =
  /(?:\.solla-cache|SOLLA_SCRATCH_DIR|\bdisplay_image\b|\btemp\s+(?:dir|directory|folder)\b)/iu;
const PROBLEM_REPORT_SEGMENT =
  /\b(?:older|previous|prior|earlier|archived|left\b|caused|confusion|still\s+show(?:s|ed|ing)?|pre[- ]?fix)\b/iu;
const CLEANUP_SEGMENT =
  /\b(?:clean\s*up|stale|unrequested|ad[- ]?hoc|outdated|left\s*behind|stray|orphaned)\b/iu;
const DELETE_SEGMENT = /\b(?:remove|delete|drop|strip|purge)\b/iu;

const HAS_DELIVERABLE_VERB = new RegExp(
  `${NOT_PRECEDED_BY_DOC_PROSE}\\b${DELIVERABLE_VERB}\\b`,
  "iu",
);
const HAS_DOCS_TARGET = new RegExp(DOCS_TARGET, "iu");

const VERB_IMAGE_TO_DOCS = new RegExp(
  `${NOT_PRECEDED_BY_DOC_PROSE}\\b${DELIVERABLE_VERB}\\b${SHORT_MODIFIER_GAP}\\b${IMAGE_NOUN}\\b(?:\\s+(?:of|for|showing)[a-z0-9_/' -]{0,36})?\\s+(?:in|into|to|under|for|inside)\\b[^,;\\n]{0,32}${DOCS_TARGET}`,
  "iu",
);
const VERB_DOCS_WITH_IMAGE = new RegExp(
  `\\b${DOCS_EDIT_VERB}\\b[^,;\\n]{0,40}${DOCS_TARGET}[^,;\\n]{0,20}\\b(?:with|including|containing|featuring)\\b${SHORT_MODIFIER_GAP}\\b${IMAGE_NOUN}\\b`,
  "iu",
);
const VERB_DOCS_IMAGE_COMPOUND = new RegExp(
  `${NOT_PRECEDED_BY_DOC_PROSE}\\b${DELIVERABLE_VERB}\\b${SHORT_MODIFIER_GAP}\\b(?:docs?|documentation|readme)\\s+${IMAGE_NOUN}\\b`,
  "iu",
);
const OWNER_STEERING_ALLOWS_SCREENSHOTS = new RegExp(
  `\\b(?:keep|commit|allow|include|save|retain|permit|approve)\\b${SHORT_MODIFIER_GAP}\\b(?:screenshots?|images?|pngs?|jpe?gs?|webps?|gifs?|captures?|visuals?)\\b`,
  "iu",
);
const ANY_IMAGE_OR_MEDIA_NOUN = new RegExp(`\\b(?:${IMAGE_NOUN}|media|assets?)\\b`, "iu");
const POSITIVE_SPLIT_BEFORE_DELIVERABLE = new RegExp(`\\band\\s+(?=${DELIVERABLE_VERB}\\b)`, "iu");

export interface VibeDocsScreenshotPolicyContext {
  readonly title: string;
  readonly description: string;
  readonly itemType?: string | null | undefined;
  readonly ownerSteering?: string | null | undefined;
}

function normalizeRepoRelativePath(relativePath: string): string {
  return relativePath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function containsPathToken(text: string, token: string): boolean {
  const escaped = escapeRegExp(token);
  return new RegExp(`(?:^|[^a-z0-9_./-])${escaped}(?=$|[^a-z0-9_./-])`, "iu").test(text);
}

function containsDirToken(text: string, dir: string): boolean {
  const escaped = escapeRegExp(dir);
  // Match `docs/media/` or standalone `docs/media` (not `docs/media/other.md`).
  return new RegExp(
    `(?:^|[^a-z0-9_./-])${escaped}(?:\\/(?=$|[^a-z0-9_./-])|(?=$|[^a-z0-9_./-]))`,
    "iu",
  ).test(text);
}

/**
 * True when a repo-relative path points to a raster image inside a repository
 * docs directory (such as `docs/...`, `Engine/docs/...`, `doc/...`, or
 * `documentation/...`), excluding `.solla-cache/` scratch paths and vector SVGs.
 */
export function isDocsScreenshotPath(relativePath: string): boolean {
  if (relativePath.length === 0 || relativePath.endsWith("/")) return false;
  const normalized = normalizeRepoRelativePath(relativePath);
  if (normalized.length === 0 || normalized.endsWith("/")) return false;
  const parts = normalized.split("/").filter((part) => part.length > 0);
  if (parts.length < 2) return false;
  const base = parts[parts.length - 1]!;
  const dirs = parts.slice(0, -1);
  if (dirs.some((segment) => SCRATCH_DIR_SEGMENT.test(segment))) return false;
  if (!RASTER_IMAGE_BASENAME.test(base)) return false;
  return dirs.some((segment) => DOCS_DIR_SEGMENT.test(segment));
}

function extractPositiveSegments(raw: string | null | undefined): ReadonlyArray<string> {
  if (!raw || raw.trim().length === 0) return [];
  // Strip parenthetical and inline examples BEFORE splitting on `. ` so abbreviations
  // like `e.g. Engine/docs/foo/a.png, b.png` never break into orphan positive fragments.
  const withoutExamples = raw
    .replace(PAREN_EXAMPLE_CLAUSE, " ")
    .replace(INLINE_EXAMPLE_CLAUSE, " ");
  const sentences = withoutExamples
    .split(/\r?\n|[.;!?]+(?:\s+|$)/u)
    .map((entry) => entry.replace(TRAILING_CONTRAST, "").trim())
    .filter((entry) => entry.length > 0);
  const positive: Array<string> = [];
  for (const sentence of sentences) {
    if (PROHIBITION_SENTENCE.test(sentence)) continue;
    if (SCRATCH_REDIRECT_SENTENCE.test(sentence)) continue;
    const parts = sentence.split(POSITIVE_SPLIT_BEFORE_DELIVERABLE);
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      if (
        CLEANUP_SEGMENT.test(trimmed) ||
        DELETE_SEGMENT.test(trimmed) ||
        PROBLEM_REPORT_SEGMENT.test(trimmed)
      ) {
        continue;
      }
      positive.push(trimmed);
    }
  }
  return positive;
}

function docsSubfolderPrefixes(normalizedPath: string): ReadonlyArray<string> {
  const parts = normalizedPath.split("/").filter((part) => part.length > 0);
  const dirs = parts.slice(0, -1);
  if (dirs.length < 2) return [];
  const prefixes: Array<string> = [];
  for (let end = 2; end <= dirs.length; end += 1) {
    const slice = dirs.slice(0, end);
    if (slice.some((segment) => DOCS_DIR_SEGMENT.test(segment))) {
      prefixes.push(slice.join("/"));
    }
  }
  return prefixes;
}

function segmentExplicitlyRequestsDocsImage(
  segment: string,
  normalizedPath: string,
  baseName: string,
  subfolders: ReadonlyArray<string>,
  options: { readonly isOwnerSteering: boolean },
): boolean {
  if (containsPathToken(segment, normalizedPath)) return true;
  if (
    containsPathToken(segment, baseName) &&
    HAS_DELIVERABLE_VERB.test(segment) &&
    HAS_DOCS_TARGET.test(segment)
  ) {
    return true;
  }
  if (
    subfolders.length > 0 &&
    HAS_DELIVERABLE_VERB.test(segment) &&
    ANY_IMAGE_OR_MEDIA_NOUN.test(segment) &&
    subfolders.some((dir) => containsDirToken(segment, dir))
  ) {
    return true;
  }
  if (
    VERB_IMAGE_TO_DOCS.test(segment) ||
    VERB_DOCS_WITH_IMAGE.test(segment) ||
    VERB_DOCS_IMAGE_COMPOUND.test(segment)
  ) {
    return true;
  }
  if (options.isOwnerSteering && OWNER_STEERING_ALLOWS_SCREENSHOTS.test(segment)) {
    return true;
  }
  return false;
}

/**
 * Returns the subset of added docs screenshot paths that are NOT explicitly
 * requested as deliverables by the item brief or owner steering.
 */
export function filterUnrequestedVibeDocsScreenshots(
  addedPaths: ReadonlyArray<string>,
  context: VibeDocsScreenshotPolicyContext,
): ReadonlyArray<string> {
  const candidates = addedPaths
    .map(normalizeRepoRelativePath)
    .filter((entry) => isDocsScreenshotPath(entry));
  if (candidates.length === 0) return [];

  const briefSegments = [
    ...extractPositiveSegments(context.title),
    ...extractPositiveSegments(context.description),
  ];
  const steeringSegments = extractPositiveSegments(context.ownerSteering);

  const unrequested: Array<string> = [];
  for (const candidate of candidates) {
    const slash = candidate.lastIndexOf("/");
    const baseName = slash >= 0 ? candidate.slice(slash + 1) : candidate;
    const subfolders = docsSubfolderPrefixes(candidate);
    const requestedByBrief = briefSegments.some((segment) =>
      segmentExplicitlyRequestsDocsImage(segment, candidate, baseName, subfolders, {
        isOwnerSteering: false,
      }),
    );
    const requestedBySteering =
      !requestedByBrief &&
      steeringSegments.some((segment) =>
        segmentExplicitlyRequestsDocsImage(segment, candidate, baseName, subfolders, {
          isOwnerSteering: true,
        }),
      );
    if (!requestedByBrief && !requestedBySteering) {
      unrequested.push(candidate);
    }
  }
  return [...new Set(unrequested)].toSorted();
}

function formatBoundedDocsScreenshotList(paths: ReadonlyArray<string>, maxChars: number): string {
  const unique = [...new Set(paths)];
  const shown: Array<string> = [];
  let used = 0;
  for (let index = 0; index < unique.length; index += 1) {
    const file = unique[index]!;
    const remaining = unique.length - (index + 1);
    const suffix = remaining > 0 ? `, and ${remaining} more` : "";
    const sep = shown.length > 0 ? ", " : "";
    if (
      shown.length > 0 &&
      (shown.length >= 3 || used + sep.length + file.length + suffix.length > maxChars)
    ) {
      break;
    }
    const entry =
      shown.length === 0 && file.length + suffix.length > maxChars
        ? `${file.slice(0, Math.max(16, maxChars - suffix.length - 1))}…`
        : file;
    shown.push(entry);
    used += sep.length + entry.length;
  }
  const omitted = unique.length - shown.length;
  return omitted > 0 ? `${shown.join(", ")}, and ${omitted} more` : shown.join(", ");
}

export function formatUnrequestedVibeDocsScreenshotsDetail(paths: ReadonlyArray<string>): string {
  const plural = paths.length !== 1;
  const noun = plural
    ? "unrequested verification screenshots"
    : "an unrequested verification screenshot";
  const pronoun = plural ? "them" : "it";
  const list = formatBoundedDocsScreenshotList(paths, 260);
  return `Blocked ${noun} in repo docs (${list}). Put temporary/verification screenshots under ${VIBE_SCRATCH_DIR}<task>/, $SOLLA_SCRATCH_DIR, or an OS temp dir and share visual proof via display_image instead of committing ${pronoun} to repo docs. Remove ${pronoun} (use \`git rm\` and commit if already committed) and retry, or keep only screenshots explicitly requested as deliverables in the brief.`;
}
