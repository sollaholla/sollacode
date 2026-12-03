import {
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadId,
  type PreviewSessionSnapshot,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { collectComposerInlineTokens } from "./composerInlineTokens.ts";
import { searchComposerResources } from "./composerReferenceSearch.ts";
import { parseComposerReferenceHref } from "./composerReferences.ts";
import { serializeComposerReferenceLink } from "./composerTrigger.ts";

const threadId = ThreadId.make("thread-1");
const createdAt = "2026-01-01T12:00:00.000Z";
const artifact: ThreadArtifactSummary = {
  artifact: {
    artifactId: ThreadArtifactId.make("artifact-1"),
    threadId,
    key: ThreadArtifactKey.make("release-notes"),
    title: "Release [notes]",
    kind: "markdown",
    description: null,
    currentRevision: 1,
    archivedAt: null,
    updatedAt: createdAt,
    createdAt,
  },
  revision: null,
  entryResource: null,
  iconResource: null,
};
const tab: PreviewSessionSnapshot = {
  threadId,
  tabId: "tab-1",
  navStatus: { _tag: "Success", url: "https://example.com", title: "Project Dashboard" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: createdAt,
};

describe("composer artifact and browser tab references", () => {
  it("searches spaced titles and round trips resource IDs in mention chips", () => {
    const search = { artifacts: [artifact], tabs: [tab] };
    const notes = searchComposerResources({ ...search, query: "releasenotes" }).artifacts[0]?.item;
    const dashboard = searchComposerResources({ ...search, query: "projectdashboard" }).tabs[0]
      ?.item;
    expect(notes).toMatchObject({ label: "Release [notes]", type: "artifact" });
    expect(dashboard).toMatchObject({ label: "Project Dashboard", type: "tab" });
    for (const item of [notes!, dashboard!]) {
      const prompt = `Review ${serializeComposerReferenceLink(item.label, item.reference)} now`;
      expect(collectComposerInlineTokens(prompt)[0]).toMatchObject({
        label: item.label,
        reference: item.reference,
      });
    }
    expect(parseComposerReferenceHref("solla://tab/tab-1")).toBeNull();
  });

  it("skips archived artifacts and masks a private address used as a tab title", () => {
    const result = searchComposerResources({
      artifacts: [{ ...artifact, artifact: { ...artifact.artifact, archivedAt: createdAt } }],
      tabs: [
        {
          ...tab,
          navStatus: {
            _tag: "Success",
            title: "Studio service on host.local",
            url: "https://host.local",
          },
        },
      ],
      query: "",
    });
    expect(result.artifacts).toEqual([]);
    expect(result.tabs[0]?.item.label).toBe("Browser tab");
  });
});
