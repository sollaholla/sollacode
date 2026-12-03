// @vitest-environment happy-dom

import {
  EnvironmentId,
  ThreadArtifactId,
  ThreadArtifactKey,
  ThreadId,
  type ThreadArtifactDetail,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { RightPanelSurface } from "~/rightPanelStore";

const mocks = vi.hoisted(() => ({
  archive: vi.fn(async () => ({ _tag: "Success" as const })),
  archiveToken: Symbol.for("artifact-archive-command"),
  cancelRequest: vi.fn(async () => ({
    _tag: "Success" as const,
    value: {
      threadId: ThreadId.make("thread-1"),
      artifactId: ThreadArtifactId.make("artifact-1"),
      removedArtifact: false,
    },
  })),
  cancelRequestToken: Symbol.for("artifact-cancel-request-command"),
  closeSurface: vi.fn(),
  deleteArtifact: vi.fn(async () => ({ _tag: "Success" as const })),
  deleteToken: Symbol.for("artifact-delete-command"),
  detailData: null as unknown,
  detailRefresh: vi.fn(),
  detailToken: Symbol.for("artifact-detail-query"),
  fetchArtifact: vi.fn(),
  listData: null as unknown,
  listRefresh: vi.fn(),
  listToken: Symbol.for("artifact-list-query"),
  request: vi.fn(async () => ({ _tag: "Success" as const })),
  requestToken: Symbol.for("artifact-request-command"),
  requestRevision: vi.fn(async () => ({ _tag: "Success" as const })),
  requestRevisionToken: Symbol.for("artifact-request-revision-command"),
  restore: vi.fn(async () => ({ _tag: "Success" as const })),
  restoreToken: Symbol.for("artifact-restore-command"),
  updateArtifactRevision: vi.fn(),
}));

vi.mock("~/assets/assetUrls", () => ({
  useAssetUrl: () => null,
  useAssetUrlState: () => ({
    _tag: "Success" as const,
    url: "https://assets.test/readme.md",
  }),
}));

vi.mock("~/components/ChatMarkdown", () => ({
  default: (props: { readonly text: string }) => (
    <article data-testid="rendered-artifact-markdown">{props.text}</article>
  ),
}));

vi.mock("~/components/ui/dialog", () => ({
  Dialog: (props: { readonly open?: boolean; readonly children?: ReactNode }) =>
    props.open ? <div data-testid="delete-artifact-dialog">{props.children}</div> : null,
  DialogDescription: (props: { readonly children?: ReactNode }) => <p>{props.children}</p>,
  DialogFooter: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  DialogHeader: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  DialogPanel: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  DialogPopup: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
  DialogTitle: (props: { readonly children?: ReactNode }) => <h2>{props.children}</h2>,
}));

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      closeSurface: mocks.closeSurface,
      updateArtifactRevision: mocks.updateArtifactRevision,
    }),
  },
}));

vi.mock("~/state/threadArtifacts", () => ({
  threadArtifactEnvironment: {
    archive: mocks.archiveToken,
    cancelRequest: mocks.cancelRequestToken,
    delete: mocks.deleteToken,
    detail: () => mocks.detailToken,
    list: () => mocks.listToken,
    request: mocks.requestToken,
    requestRevision: mocks.requestRevisionToken,
    restore: mocks.restoreToken,
  },
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (query: unknown) => {
    if (query === mocks.listToken) {
      return {
        data: mocks.listData,
        error: null,
        isPending: false,
        refresh: mocks.listRefresh,
      };
    }
    if (query === mocks.detailToken) {
      return {
        data: mocks.detailData,
        error: null,
        isPending: false,
        refresh: mocks.detailRefresh,
      };
    }
    throw new Error("Unexpected artifact query token.");
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === mocks.archiveToken) return mocks.archive;
    if (command === mocks.restoreToken) return mocks.restore;
    if (command === mocks.deleteToken) return mocks.deleteArtifact;
    if (command === mocks.cancelRequestToken) return mocks.cancelRequest;
    if (command === mocks.requestToken) return mocks.request;
    if (command === mocks.requestRevisionToken) return mocks.requestRevision;
    throw new Error("Unexpected artifact command token.");
  },
}));

import { ThreadArtifactSurface } from "./ThreadArtifactSurface";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
} as const;
const artifactId = ThreadArtifactId.make("artifact-1");
const revision = {
  artifactId,
  revision: 1,
  entryPath: "README.md",
  contentType: "text/markdown",
  byteLength: 32,
  fileCount: 1,
  iconSource: "generated" as const,
  createdAt: "2026-08-25T12:00:00.000Z",
};
const summary: ThreadArtifactSummary = {
  artifact: {
    artifactId,
    threadId: threadRef.threadId,
    key: ThreadArtifactKey.make("readme"),
    title: "Release notes",
    description: null,
    kind: "markdown",
    currentRevision: 1,
    archivedAt: null,
    createdAt: "2026-08-25T12:00:00.000Z",
    updatedAt: "2026-08-25T12:00:00.000Z",
  },
  revision,
  entryResource: {
    _tag: "artifact-revision",
    threadId: threadRef.threadId,
    artifactId,
    revision: 1,
    path: "README.md",
  },
  iconResource: {
    _tag: "artifact-icon",
    threadId: threadRef.threadId,
    artifactId,
    revision: 1,
  },
};
const detail: ThreadArtifactDetail = {
  ...summary,
  revisions: [revision],
};
const surface: Extract<RightPanelSurface, { kind: "artifact" }> = {
  id: `artifact:${artifactId}`,
  kind: "artifact",
  resourceId: artifactId,
  revision: 1,
  title: "Release notes",
};

let container: HTMLDivElement;
let root: Root;

function buttonNamed(name: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Could not find button named ${name}.`);
  }
  return button;
}

async function renderSurface(): Promise<void> {
  await act(async () => {
    root.render(<ThreadArtifactSurface threadRef={threadRef} surface={surface} />);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.archive.mockClear();
  mocks.cancelRequest.mockClear();
  mocks.closeSurface.mockClear();
  mocks.deleteArtifact.mockClear();
  mocks.detailRefresh.mockClear();
  mocks.listRefresh.mockClear();
  mocks.request.mockClear();
  mocks.requestRevision.mockClear();
  mocks.restore.mockClear();
  mocks.updateArtifactRevision.mockClear();
  mocks.listData = { threadId: threadRef.threadId, artifacts: [summary] };
  mocks.detailData = detail;
  mocks.fetchArtifact.mockReset();
  mocks.fetchArtifact.mockResolvedValue({
    ok: true,
    status: 200,
    arrayBuffer: async () => new TextEncoder().encode("# Rendered release notes").buffer,
  });
  vi.stubGlobal("fetch", mocks.fetchArtifact);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("ThreadArtifactSurface UI", () => {
  it("renders markdown through ChatMarkdown and exposes the artifact toolbar", async () => {
    await renderSurface();

    expect(mocks.fetchArtifact).toHaveBeenCalledWith(
      "https://assets.test/readme.md",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('[data-testid="rendered-artifact-markdown"]')?.textContent).toBe(
      "# Rendered release notes",
    );
    expect(buttonNamed("Archive")).toBeTruthy();
    expect(buttonNamed("Delete")).toBeTruthy();
    const header = container.querySelector("header");
    expect(header?.className).toContain("@container/artifact-header");
    expect(header?.className).toContain("flex-col");
    expect(header?.className).toContain("@[34rem]/artifact-header:flex-row");
    const controls = buttonNamed("Revise").parentElement;
    expect(controls?.className).toContain("@[34rem]/artifact-header:flex-nowrap");
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (button) => button.textContent?.trim() === "Link",
      ),
    ).toBe(false);
  });

  it("confirms deletion, routes the mutation, and closes the deleted surface", async () => {
    await renderSurface();

    act(() => buttonNamed("Delete").click());
    expect(container.querySelector('[data-testid="delete-artifact-dialog"]')).not.toBeNull();

    await act(async () => {
      buttonNamed("Delete artifact").click();
      await Promise.resolve();
    });

    expect(mocks.deleteArtifact).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, artifactId },
    });
    expect(mocks.closeSurface).toHaveBeenCalledWith(threadRef, surface.id);
    expect(container.querySelector('[data-testid="delete-artifact-dialog"]')).toBeNull();
  });

  it("renders a work-in-progress state for pending requests and auto-transitions once published", async () => {
    const pendingSummary: ThreadArtifactSummary = {
      artifact: {
        ...summary.artifact,
        title: "A graph of recent emails",
        description: "A graph of recent emails",
        currentRevision: 0,
        pendingRequest: {
          kind: "create",
          prompt: "A graph of recent emails",
          requestedTitle: null,
          requestedAt: "2026-08-25T12:00:00.000Z",
        },
      },
      revision: null,
      entryResource: null,
      iconResource: null,
    };
    mocks.listData = { threadId: threadRef.threadId, artifacts: [pendingSummary] };
    mocks.detailData = { ...pendingSummary, revisions: [] };
    const pendingSurface: Extract<RightPanelSurface, { kind: "artifact" }> = {
      ...surface,
      revision: 0,
      title: "A graph of recent emails",
    };

    await act(async () => {
      root.render(<ThreadArtifactSurface threadRef={threadRef} surface={pendingSurface} />);
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="artifact-work-in-progress"]')).not.toBeNull();
    expect(container.textContent).toContain("A graph of recent emails");
    expect(container.textContent).toContain("The agent will assign a title");
    const cancelButton = buttonNamed("Cancel request");
    expect(cancelButton).toBeTruthy();
    const headerControls = cancelButton.parentElement;
    expect(headerControls?.textContent).toContain("Work in progress");
    expect(headerControls?.className).toContain("shrink-0");
    expect(headerControls?.className).not.toContain("flex-1");

    // When the live subscription receives Revision 1, the surface auto-advances without user clicks.
    mocks.listData = { threadId: threadRef.threadId, artifacts: [summary] };
    await act(async () => {
      root.render(<ThreadArtifactSurface threadRef={threadRef} surface={pendingSurface} />);
      await Promise.resolve();
    });
    expect(mocks.updateArtifactRevision).toHaveBeenCalledWith(
      threadRef,
      artifactId,
      1,
      summary.artifact.title,
    );
  });

  it("shows a Revise button, displays the revision-in-progress banner, and lets the user dismiss it", async () => {
    const revisingSummary: ThreadArtifactSummary = {
      ...summary,
      artifact: {
        ...summary.artifact,
        pendingRequest: {
          kind: "revise",
          prompt: "Add a 30-day rolling trendline",
          requestedTitle: null,
          requestedAt: "2026-08-25T12:05:00.000Z",
        },
      },
    };
    mocks.listData = { threadId: threadRef.threadId, artifacts: [revisingSummary] };
    mocks.detailData = { ...revisingSummary, revisions: [revision] };

    await renderSurface();

    expect(buttonNamed("Revise")).toBeTruthy();
    const banner = container.querySelector('[data-testid="artifact-revision-in-progress"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Add a 30-day rolling trendline");

    await act(async () => {
      buttonNamed("Dismiss").click();
      await Promise.resolve();
    });
    expect(mocks.cancelRequest).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, artifactId },
    });
    expect(mocks.closeSurface).not.toHaveBeenCalled();
  });

  it("keeps the tab open if Revision 1 already published before Cancel request finishes", async () => {
    const pendingSummary: ThreadArtifactSummary = {
      artifact: {
        ...summary.artifact,
        currentRevision: 0,
        pendingRequest: {
          kind: "create",
          prompt: "Chart",
          requestedTitle: null,
          requestedAt: "2026-08-25T12:00:00.000Z",
        },
      },
      revision: null,
      entryResource: null,
      iconResource: null,
    };
    mocks.listData = { threadId: threadRef.threadId, artifacts: [pendingSummary] };
    mocks.detailData = { ...pendingSummary, revisions: [] };
    mocks.cancelRequest.mockResolvedValueOnce({
      _tag: "Success" as const,
      value: { threadId: threadRef.threadId, artifactId, removedArtifact: false },
    });
    const onCloseSurface = vi.fn();

    await act(async () => {
      root.render(
        <ThreadArtifactSurface
          threadRef={threadRef}
          surface={{ ...surface, revision: 0 }}
          onCloseSurface={onCloseSurface}
        />,
      );
      await Promise.resolve();
    });

    await act(async () => {
      buttonNamed("Cancel request").click();
      await Promise.resolve();
    });
    expect(onCloseSurface).not.toHaveBeenCalled();
    expect(mocks.closeSurface).not.toHaveBeenCalled();
  });
});
