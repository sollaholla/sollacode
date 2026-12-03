import {
  ThreadArtifactKey,
  type ThreadArtifactId,
  type ThreadArtifactKind,
} from "@t3tools/contracts";

const MAX_DERIVED_TITLE_LENGTH = 64;
const MAX_KEY_PREFIX_LENGTH = 96;

function normalizeWhitespace(value: string): string {
  return value.replaceAll(/\s+/gu, " ").trim();
}

/**
 * Derives a readable placeholder title when the user requests a new artifact
 * without entering an optional title. The agent is instructed to assign a
 * polished title when publishing revision 1.
 */
export function derivePendingArtifactTitle(
  requestedTitle: string | null,
  description: string,
): string {
  const explicit = requestedTitle ? normalizeWhitespace(requestedTitle) : "";
  if (explicit.length > 0) return explicit.slice(0, 160);
  const compact = normalizeWhitespace(description);
  if (compact.length === 0) return "Requested artifact";
  if (compact.length <= MAX_DERIVED_TITLE_LENGTH) return compact;
  const sliced = compact.slice(0, MAX_DERIVED_TITLE_LENGTH - 1);
  const boundary = sliced.lastIndexOf(" ");
  const prefix = boundary >= 24 ? sliced.slice(0, boundary) : sliced;
  return `${prefix.trimEnd()}…`;
}

/**
 * Generates a valid lowercase `ThreadArtifactKey` from the user's title or
 * description plus a short unique suffix so concurrent requests never collide.
 */
export function derivePendingArtifactKey(
  requestedTitle: string | null,
  description: string,
  uniqueSuffix: string,
): ThreadArtifactKey {
  const cleanSuffix = uniqueSuffix
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/gu, "")
    .slice(0, 12);
  const suffix = cleanSuffix.length > 0 ? cleanSuffix : "req";
  const baseText = normalizeWhitespace(requestedTitle || description)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replace(/^-+/u, "")
    .replace(/-+$/u, "")
    .slice(0, MAX_KEY_PREFIX_LENGTH)
    .replace(/-+$/u, "");
  const slug = baseText.length > 0 ? `${baseText}-${suffix}` : `artifact-${suffix}`;
  return ThreadArtifactKey.make(slug.slice(0, 128));
}

/**
 * Builds the chat prompt sent when a user requests a brand-new artifact.
 * Instructs the agent to complete any prerequisite work first, then publish
 * to the pending artifact's id/key so the artifact page renders automatically.
 */
export function buildArtifactCreateRequestPrompt(input: {
  readonly artifactId: ThreadArtifactId;
  readonly key: ThreadArtifactKey;
  readonly description: string;
  readonly requestedTitle: string | null;
}): string {
  const description = input.description.trim();
  const titleLine = input.requestedTitle
    ? `Create an artifact titled "${input.requestedTitle.trim()}":`
    : "Create a new artifact:";
  const titleInstruction = input.requestedTitle
    ? `keeping or refining the title "${input.requestedTitle.trim()}"`
    : "assigning a clear, concise `title` for it";

  return [
    titleLine,
    description,
    "",
    `If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with \`thread_artifact\` (\`action: "publish"\`) using \`artifactId: "${input.artifactId}"\` and \`key: "${input.key}"\`, ${titleInstruction}. The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.`,
  ].join("\n");
}

/**
 * Builds the chat prompt sent when a user requests a revision to an existing
 * published artifact.
 */
export function buildArtifactRevisionRequestPrompt(input: {
  readonly artifactId: ThreadArtifactId;
  readonly key: ThreadArtifactKey;
  readonly currentTitle: string;
  readonly currentRevision: number;
  readonly kind: ThreadArtifactKind;
  readonly description: string;
  readonly requestedTitle: string | null;
}): string {
  const description = input.description.trim();
  const titleUpdate = input.requestedTitle
    ? ` and updating the title to "${input.requestedTitle.trim()}"`
    : "";

  return [
    `Revise the existing artifact "${input.currentTitle}" (revision ${input.currentRevision}, kind \`${input.kind}\`):`,
    description,
    "",
    `If any additional work, data gathering, or fixes are needed for this revision, finish that work first. Then publish the updated revision with \`thread_artifact\` (\`action: "publish"\`) using \`artifactId: "${input.artifactId}"\`, \`key: "${input.key}"\`, and \`kind: "${input.kind}"\` (including the complete file set for the revision${titleUpdate}). The artifact page shows this revision as in progress and will update once published.`,
  ].join("\n");
}
