const ULTRATHINK_PROMPT_PREFIX = /^Ultrathink:\s*\n/u;
const CREATE_UNTITLED_HEADER = "Create a new artifact:";
const CREATE_TITLED_HEADER_PREFIX = 'Create an artifact titled "';
const CREATE_TITLED_HEADER_SUFFIX = '":';
const CREATE_FOOTER_MARKER =
  '\n\nIf any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using ';

const REVISE_HEADER_PATTERN =
  /^Revise the existing artifact "(.+)" \(revision (\d+), kind `([^`]+)`\):$/u;
const REVISE_FOOTER_MARKER =
  '\n\nIf any additional work, data gathering, or fixes are needed for this revision, finish that work first. Then publish the updated revision with `thread_artifact` (`action: "publish"`) using ';

const ARTIFACT_ID_PATTERN = /`artifactId: "([^"]+)"`/u;
const ARTIFACT_KEY_PATTERN = /`key: "([^"]+)"`/u;
const REVISE_TITLE_UPDATE_PATTERN =
  /and updating the title to "(.+)"\)\. The artifact page shows this revision as in progress/u;

export type ParsedArtifactRequestPrompt =
  | {
      readonly kind: "create";
      readonly requestedTitle: string | null;
      readonly description: string;
      readonly artifactId: string;
      readonly key: string;
    }
  | {
      readonly kind: "revise";
      readonly currentTitle: string;
      readonly currentRevision: number;
      readonly artifactKind: string;
      readonly requestedTitle: string | null;
      readonly description: string;
      readonly artifactId: string;
      readonly key: string;
    };

function extractArtifactIdentifiers(
  footerParagraph: string,
): { readonly artifactId: string; readonly key: string } | null {
  const artifactId = ARTIFACT_ID_PATTERN.exec(footerParagraph)?.[1]?.trim();
  const key = ARTIFACT_KEY_PATTERN.exec(footerParagraph)?.[1]?.trim();
  if (!artifactId || !key) return null;
  return { artifactId, key };
}

/**
 * Detect a Solla-authored artifact create or revision request prompt (including
 * with an `Ultrathink:` prefix, CRLF line endings, or trailing appended notices).
 * Requires both the expected header and the `thread_artifact` publish footer so
 * ordinary user messages that start with similar text are left untouched.
 */
export function parseArtifactRequestPrompt(text: string): ParsedArtifactRequestPrompt | null {
  const normalized = text.replace(/\r\n/gu, "\n").replace(ULTRATHINK_PROMPT_PREFIX, "");
  const firstNewline = normalized.indexOf("\n");
  if (firstNewline < 0) return null;

  const headerLine = normalized.slice(0, firstNewline);

  if (
    headerLine === CREATE_UNTITLED_HEADER ||
    (headerLine.startsWith(CREATE_TITLED_HEADER_PREFIX) &&
      headerLine.endsWith(CREATE_TITLED_HEADER_SUFFIX) &&
      headerLine.length > CREATE_TITLED_HEADER_PREFIX.length + CREATE_TITLED_HEADER_SUFFIX.length)
  ) {
    const footerIndex = normalized.lastIndexOf(CREATE_FOOTER_MARKER);
    if (footerIndex < firstNewline) return null;

    const footerRest = normalized.slice(footerIndex + CREATE_FOOTER_MARKER.length);
    const footerParagraph = footerRest.split("\n\n", 1)[0] ?? "";
    const ids = extractArtifactIdentifiers(footerParagraph);
    if (ids === null) return null;

    const rawTitle =
      headerLine === CREATE_UNTITLED_HEADER
        ? null
        : headerLine
            .slice(CREATE_TITLED_HEADER_PREFIX.length, -CREATE_TITLED_HEADER_SUFFIX.length)
            .trim();
    const requestedTitle = rawTitle && rawTitle.length > 0 ? rawTitle : null;
    const description = normalized.slice(firstNewline + 1, footerIndex).trim();

    return {
      kind: "create",
      requestedTitle,
      description,
      artifactId: ids.artifactId,
      key: ids.key,
    };
  }

  const reviseHeader = REVISE_HEADER_PATTERN.exec(headerLine);
  if (reviseHeader !== null) {
    const footerIndex = normalized.lastIndexOf(REVISE_FOOTER_MARKER);
    if (footerIndex < firstNewline) return null;

    const footerRest = normalized.slice(footerIndex + REVISE_FOOTER_MARKER.length);
    const footerParagraph = footerRest.split("\n\n", 1)[0] ?? "";
    const ids = extractArtifactIdentifiers(footerParagraph);
    if (ids === null) return null;

    const currentTitle = (reviseHeader[1] ?? "").trim();
    const currentRevision = Number.parseInt(reviseHeader[2] ?? "", 10);
    const artifactKind = (reviseHeader[3] ?? "").trim();
    if (!currentTitle || !Number.isFinite(currentRevision) || !artifactKind) return null;

    const rawRequestedTitle =
      REVISE_TITLE_UPDATE_PATTERN.exec(footerParagraph)?.[1]?.trim() ?? null;
    const requestedTitle =
      rawRequestedTitle && rawRequestedTitle.length > 0 ? rawRequestedTitle : null;
    const description = normalized.slice(firstNewline + 1, footerIndex).trim();

    return {
      kind: "revise",
      currentTitle,
      currentRevision,
      artifactKind,
      requestedTitle,
      description,
      artifactId: ids.artifactId,
      key: ids.key,
    };
  }

  return null;
}
