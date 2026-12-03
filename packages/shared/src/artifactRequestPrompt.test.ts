import { describe, expect, it } from "vite-plus/test";

import { parseArtifactRequestPrompt } from "./artifactRequestPrompt.ts";

const CREATE_PROMPT = [
  "Create a new artifact:",
  "Summary chart of quarterly build times across workspaces.",
  "",
  'If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-1"` and `key: "quarterly-build-times-abc123"`, assigning a clear, concise `title` for it. The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.',
].join("\n");

const CREATE_TITLED_PROMPT = [
  'Create an artifact titled "Q4 "Fast" Builds":',
  "First paragraph of requirements.",
  "",
  "Second paragraph with extra detail.",
  "",
  'If any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-2"` and `key: "q4-fast-builds-def456"`, keeping or refining the title "Q4 "Fast" Builds". The artifact page is already open in work-in-progress state and will render automatically as soon as you publish.',
].join("\n");

const REVISE_PROMPT = [
  'Revise the existing artifact "Build Latency" (revision 2, kind `web`):',
  "Add a 30-day rolling average line.",
  "",
  'If any additional work, data gathering, or fixes are needed for this revision, finish that work first. Then publish the updated revision with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-3"`, `key: "build-latency"`, and `kind: "web"` (including the complete file set for the revision). The artifact page shows this revision as in progress and will update once published.',
].join("\n");

const REVISE_RENAMED_PROMPT = [
  'Revise the existing artifact "Build Latency" (revision 3, kind `markdown`):',
  "Summarize the p95 outliers.",
  "",
  'If any additional work, data gathering, or fixes are needed for this revision, finish that work first. Then publish the updated revision with `thread_artifact` (`action: "publish"`) using `artifactId: "artifact-4"`, `key: "build-latency-report"`, and `kind: "markdown"` (including the complete file set for the revision and updating the title to "Build Latency (p95)"). The artifact page shows this revision as in progress and will update once published.',
].join("\n");

describe("parseArtifactRequestPrompt", () => {
  it("parses untitled and titled artifact creation prompts", () => {
    expect(parseArtifactRequestPrompt(CREATE_PROMPT)).toEqual({
      kind: "create",
      requestedTitle: null,
      description: "Summary chart of quarterly build times across workspaces.",
      artifactId: "artifact-1",
      key: "quarterly-build-times-abc123",
    });

    expect(parseArtifactRequestPrompt(CREATE_TITLED_PROMPT)).toEqual({
      kind: "create",
      requestedTitle: 'Q4 "Fast" Builds',
      description: "First paragraph of requirements.\n\nSecond paragraph with extra detail.",
      artifactId: "artifact-2",
      key: "q4-fast-builds-def456",
    });
  });

  it("parses artifact revision prompts with and without title updates", () => {
    expect(parseArtifactRequestPrompt(REVISE_PROMPT)).toEqual({
      kind: "revise",
      currentTitle: "Build Latency",
      currentRevision: 2,
      artifactKind: "web",
      requestedTitle: null,
      description: "Add a 30-day rolling average line.",
      artifactId: "artifact-3",
      key: "build-latency",
    });

    expect(parseArtifactRequestPrompt(REVISE_RENAMED_PROMPT)).toEqual({
      kind: "revise",
      currentTitle: "Build Latency",
      currentRevision: 3,
      artifactKind: "markdown",
      requestedTitle: "Build Latency (p95)",
      description: "Summarize the p95 outliers.",
      artifactId: "artifact-4",
      key: "build-latency-report",
    });
  });

  it("handles Ultrathink prefixes, CRLF line endings, and trailing appended notices", () => {
    expect(parseArtifactRequestPrompt(`Ultrathink:\n${CREATE_PROMPT}`)).toEqual({
      kind: "create",
      requestedTitle: null,
      description: "Summary chart of quarterly build times across workspaces.",
      artifactId: "artifact-1",
      key: "quarterly-build-times-abc123",
    });

    expect(parseArtifactRequestPrompt(REVISE_PROMPT.replaceAll("\n", "\r\n"))).toEqual({
      kind: "revise",
      currentTitle: "Build Latency",
      currentRevision: 2,
      artifactKind: "web",
      requestedTitle: null,
      description: "Add a 30-day rolling average line.",
      artifactId: "artifact-3",
      key: "build-latency",
    });

    expect(parseArtifactRequestPrompt(`${CREATE_PROMPT}\n\n---\nAttached terminal output`)).toEqual(
      {
        kind: "create",
        requestedTitle: null,
        description: "Summary chart of quarterly build times across workspaces.",
        artifactId: "artifact-1",
        key: "quarterly-build-times-abc123",
      },
    );
  });

  it("returns null for ordinary user messages without the publish footer", () => {
    expect(
      parseArtifactRequestPrompt("Create a new artifact:\nJust a regular message from me."),
    ).toBeNull();
    expect(
      parseArtifactRequestPrompt(
        'Revise the existing artifact "Build Latency" (revision 2, kind `web`):\nMake it blue.',
      ),
    ).toBeNull();
    expect(
      parseArtifactRequestPrompt(
        'Create a new artifact:\nMissing ids\n\nIf any work, data gathering, or analysis needed to create this artifact is not finished yet, finish that work first. Then publish the artifact with `thread_artifact` (`action: "publish"`) using nothing.',
      ),
    ).toBeNull();
  });
});
