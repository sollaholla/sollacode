import {
  EnvironmentId,
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadId,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deleteThreadArtifacts,
  isPendingThreadArtifact,
  isRevisingThreadArtifact,
  threadArtifactDeepLink,
  threadArtifactIconResource,
  threadArtifactRevisionResource,
} from "./threadArtifacts.ts";

const summary: ThreadArtifactSummary = {
  artifact: {
    artifactId: ThreadArtifactId.make("dashboard"),
    threadId: ThreadId.make("thread-1"),
    key: ThreadArtifactKey.make("dashboard"),
    title: "Dashboard",
    description: null,
    kind: "web",
    currentRevision: 3,
    archivedAt: null,
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:02:00.000Z",
  },
  revision: {
    artifactId: ThreadArtifactId.make("dashboard"),
    revision: 3,
    entryPath: "index.html",
    contentType: "text/html",
    byteLength: 1024,
    fileCount: 2,
    iconSource: "generated",
    createdAt: "2026-08-21T00:02:00.000Z",
  },
  entryResource: {
    _tag: "artifact-revision",
    threadId: ThreadId.make("thread-1"),
    artifactId: ThreadArtifactId.make("dashboard"),
    revision: 3,
    path: "index.html",
  },
  iconResource: {
    _tag: "artifact-icon",
    threadId: ThreadId.make("thread-1"),
    artifactId: ThreadArtifactId.make("dashboard"),
    revision: 3,
  },
};

describe("thread artifacts", () => {
  it("pins content and icon resources to the displayed revision", () => {
    expect(threadArtifactRevisionResource(summary)).toEqual({
      _tag: "artifact-revision",
      threadId: ThreadId.make("thread-1"),
      artifactId: ThreadArtifactId.make("dashboard"),
      revision: 3,
      path: "index.html",
    });
    expect(threadArtifactIconResource(summary)).toEqual({
      _tag: "artifact-icon",
      threadId: ThreadId.make("thread-1"),
      artifactId: ThreadArtifactId.make("dashboard"),
      revision: 3,
    });
  });

  it("identifies pending and revising artifacts and returns null resources while unpublished", () => {
    const pendingSummary: ThreadArtifactSummary = {
      artifact: {
        ...summary.artifact,
        currentRevision: 0,
        pendingRequest: {
          kind: "create",
          prompt: "Build a chart",
          requestedTitle: null,
          requestedAt: "2026-08-21T00:03:00.000Z",
        },
      },
      revision: null,
      entryResource: null,
      iconResource: null,
    };
    expect(isPendingThreadArtifact(pendingSummary.artifact)).toBe(true);
    expect(isRevisingThreadArtifact(pendingSummary.artifact)).toBe(false);
    expect(threadArtifactRevisionResource(pendingSummary)).toBeNull();
    expect(threadArtifactIconResource(pendingSummary)).toBeNull();

    const revisingArtifact = {
      ...summary.artifact,
      pendingRequest: {
        kind: "revise" as const,
        prompt: "Add trendline",
        requestedTitle: null,
        requestedAt: "2026-08-21T00:04:00.000Z",
      },
    };
    expect(isPendingThreadArtifact(revisingArtifact)).toBe(false);
    expect(isRevisingThreadArtifact(revisingArtifact)).toBe(true);
  });

  it("builds an environment-qualified deep link", () => {
    expect(
      threadArtifactDeepLink(
        {
          environmentId: EnvironmentId.make("remote host"),
          threadId: ThreadId.make("thread/1"),
        },
        ThreadArtifactId.make("artifact one"),
      ),
    ).toBe("/remote%20host/thread%2F1?artifact=artifact%20one");
  });
});

describe("deleteThreadArtifacts", () => {
  it("deletes each in order, carries on past a failure and returns what remains", async () => {
    const ids = ["one", "two", "three"].map((id) => ThreadArtifactId.make(id));
    const attempted: Array<string> = [];
    const failed = await deleteThreadArtifacts(ids, async (id) => {
      attempted.push(id);
      if (id === "two") throw new Error("host went away");
      return id !== "three";
    });
    expect(attempted).toEqual(["one", "two", "three"]);
    expect(failed).toEqual(["two", "three"]);
  });
});
