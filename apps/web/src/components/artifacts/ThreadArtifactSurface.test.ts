import { describe, expect, it } from "vite-plus/test";
import { ThreadArtifactId, ThreadId } from "@t3tools/contracts";

import {
  ARTIFACT_FRAME_ALLOW,
  artifactFrameSandbox,
  resolveArtifactContentResource,
} from "./ThreadArtifactSurface";

describe("artifact iframe isolation", () => {
  it("allows only interactive scripts", () => {
    expect(artifactFrameSandbox("web")).toBe("allow-scripts");
  });

  it("lets a video in the page go full screen and start on a tap", () => {
    expect(ARTIFACT_FRAME_ALLOW.split("; ")).toEqual(
      expect.arrayContaining(["autoplay", "fullscreen"]),
    );
  });

  it("gives non-web documents no sandbox capabilities", () => {
    expect(artifactFrameSandbox("markdown")).toBe("");
    expect(artifactFrameSandbox("pdf")).toBe("");
  });
});

describe("artifact revision resources", () => {
  const threadId = ThreadId.make("thread-1");
  const artifactId = ThreadArtifactId.make("artifact-1");
  const revision = {
    artifactId,
    revision: 2,
    entryPath: "nested/index.html",
    contentType: "text/html",
    byteLength: 10,
    fileCount: 1,
    iconSource: "generated" as const,
    createdAt: "2026-08-21T00:00:00.000Z",
  };

  it("passes the exact current entry resource, including its path", () => {
    const entryResource = {
      _tag: "artifact-revision" as const,
      threadId,
      artifactId,
      revision: 2,
      path: "nested/index.html",
    };
    expect(
      resolveArtifactContentResource({
        threadId,
        artifactId,
        displayedRevision: 2,
        summary: { entryResource, revision },
        detail: null,
      }),
    ).toEqual(entryResource);
  });

  it("uses historical revision metadata rather than dropping the entry path", () => {
    expect(
      resolveArtifactContentResource({
        threadId,
        artifactId,
        displayedRevision: 2,
        summary: null,
        detail: {
          entryResource: {
            _tag: "artifact-revision",
            threadId,
            artifactId,
            revision: 3,
            path: "index.html",
          },
          revisions: [revision],
        },
      }),
    ).toEqual({
      _tag: "artifact-revision",
      threadId,
      artifactId,
      revision: 2,
      path: "nested/index.html",
    });
    expect(
      resolveArtifactContentResource({
        threadId,
        artifactId,
        displayedRevision: 0,
        summary: { entryResource: null, revision: null },
        detail: { entryResource: null, revisions: [] },
      }),
    ).toBeNull();
  });

  it("uses the owning parent threadId for historical revisions opened from a connected side chat", () => {
    const parentThreadId = ThreadId.make("thread-parent");
    const sideChatThreadId = ThreadId.make("thread-side-chat");
    expect(
      resolveArtifactContentResource({
        threadId: sideChatThreadId,
        artifactId,
        displayedRevision: 2,
        summary: null,
        detail: {
          artifact: { threadId: parentThreadId },
          entryResource: {
            _tag: "artifact-revision",
            threadId: parentThreadId,
            artifactId,
            revision: 3,
            path: "index.html",
          },
          revisions: [revision],
        },
      }),
    ).toEqual({
      _tag: "artifact-revision",
      threadId: parentThreadId,
      artifactId,
      revision: 2,
      path: "nested/index.html",
    });
  });
});
