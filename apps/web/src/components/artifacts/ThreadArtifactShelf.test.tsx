// @vitest-environment happy-dom
import { AsyncResult } from "effect/unstable/reactivity";
import {
  EnvironmentId,
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadId,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  listResult: null as unknown,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mocks.listResult,
}));

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrl: () => null,
}));

vi.mock("~/components/ui/menu", () => ({
  MenuItem: (props: {
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly onClick?: () => void;
  }) => (
    <button type="button" disabled={props.disabled} onClick={props.onClick}>
      {props.children}
    </button>
  ),
  MenuSeparator: () => <hr />,
}));

vi.mock("~/state/threadArtifacts", () => ({
  threadArtifactEnvironment: { list: () => Symbol.for("artifact-list-query") },
}));

import { ThreadArtifactDeepLinkOpener, ThreadArtifactMenu } from "./ThreadArtifactShelf";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;

function artifactSummary(input: {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
}): ThreadArtifactSummary {
  const artifactId = ThreadArtifactId.make(input.id);
  const revision = {
    artifactId,
    revision: 1,
    entryPath: "index.html",
    contentType: "text/html",
    byteLength: 10,
    fileCount: 1,
    iconSource: "generated" as const,
    createdAt: input.updatedAt,
  };
  return {
    artifact: {
      artifactId,
      threadId: threadRef.threadId,
      key: ThreadArtifactKey.make(input.id),
      title: input.title,
      description: null,
      kind: "web",
      currentRevision: 1,
      archivedAt: null,
      createdAt: input.updatedAt,
      updatedAt: input.updatedAt,
    },
    revision,
    entryResource: {
      _tag: "artifact-revision",
      threadId: threadRef.threadId,
      artifactId,
      revision: 1,
      path: "index.html",
    },
    iconResource: {
      _tag: "artifact-icon",
      threadId: threadRef.threadId,
      artifactId,
      revision: 1,
    },
  };
}

it("waits for the artifact snapshot and reopens the same link after closing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const summary = artifactSummary({
    id: "linked-artifact",
    title: "Linked artifact",
    updatedAt: "2026-10-07T15:00:00.000Z",
  });
  const onOpen = vi.fn();
  const root = createRoot(document.createElement("div"));
  const render = (requestedArtifactId: string | null) =>
    act(async () => {
      root.render(
        <ThreadArtifactDeepLinkOpener
          threadRef={threadRef}
          requestedArtifactId={requestedArtifactId}
          onOpen={onOpen}
        />,
      );
    });
  try {
    mocks.listResult = AsyncResult.initial();
    await render(summary.artifact.artifactId);
    expect(onOpen).not.toHaveBeenCalled();

    mocks.listResult = AsyncResult.success({ threadId: threadRef.threadId, artifacts: [summary] });
    await render(summary.artifact.artifactId);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      artifactId: summary.artifact.artifactId,
      summary,
    });
    // An ordinary render or replacement snapshot must not keep reopening the tab.
    mocks.listResult = AsyncResult.success({ threadId: threadRef.threadId, artifacts: [summary] });
    await render(summary.artifact.artifactId);
    expect(onOpen).toHaveBeenCalledTimes(1);

    await render(null);
    await render(summary.artifact.artifactId);
    expect(onOpen).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("offers New artifact in empty and populated menus and labels pending and revising items", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onOpen = vi.fn();
  const onRequestNew = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    mocks.listResult = AsyncResult.success({ threadId: threadRef.threadId, artifacts: [] });
    await act(async () => {
      root.render(
        <ThreadArtifactMenu
          threadRef={threadRef}
          activeArtifactId={null}
          onOpen={onOpen}
          onRequestNew={onRequestNew}
        />,
      );
    });
    const newButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("New artifact…"),
    );
    expect(newButton).toBeTruthy();
    act(() => newButton?.click());
    expect(onRequestNew).toHaveBeenCalledTimes(1);

    const pending: ThreadArtifactSummary = {
      artifact: {
        ...artifactSummary({
          id: "wip-artifact",
          title: "Recent email chart",
          updatedAt: "2026-10-07T15:01:00.000Z",
        }).artifact,
        currentRevision: 0,
        pendingRequest: {
          kind: "create",
          prompt: "Chart of recent emails",
          requestedTitle: null,
          requestedAt: "2026-10-07T15:01:00.000Z",
        },
      },
      revision: null,
      entryResource: null,
      iconResource: null,
    };
    const revisingBase = artifactSummary({
      id: "rev-artifact",
      title: "Metrics dashboard",
      updatedAt: "2026-10-07T15:00:00.000Z",
    });
    const revising: ThreadArtifactSummary = {
      ...revisingBase,
      artifact: {
        ...revisingBase.artifact,
        pendingRequest: {
          kind: "revise",
          prompt: "Add trendline",
          requestedTitle: null,
          requestedAt: "2026-10-07T15:02:00.000Z",
        },
      },
    };
    mocks.listResult = AsyncResult.success({
      threadId: threadRef.threadId,
      artifacts: [pending, revising],
    });
    await act(async () => {
      root.render(
        <ThreadArtifactMenu
          threadRef={threadRef}
          activeArtifactId={null}
          onOpen={onOpen}
          onRequestNew={onRequestNew}
        />,
      );
    });
    expect(container.textContent).toContain("Work in progress");
    expect(container.textContent).toContain("Revising · revision 1");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
