// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { EventId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { filesystemEnvironment } from "../state/filesystem";
import { hostPathExistenceStore } from "../hostPathExistence";
import ChatMarkdown from "./ChatMarkdown";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  openInPreview: vi.fn(),
  openPreview: vi.fn(),
  createAssetUrl: vi.fn(),
  pathsExistNow: vi.fn(),
}));
vi.mock("../localApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../localApi")>()),
  readLocalApi: () => ({ shell: { openExternal: mocks.openExternal } }),
}));
vi.mock("../browser/openFileInPreview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/openFileInPreview")>()),
  openUrlInPreview: mocks.openInPreview,
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => mocks.createAssetUrl,
}));
vi.mock("../state/use-atom-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/use-atom-command")>()),
  useAtomCommand: (command: unknown) =>
    command === filesystemEnvironment.pathsExistNow ? mocks.pathsExistNow : mocks.openPreview,
}));
vi.mock("../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/session")>()),
  usePreparedConnection: () => Option.some({ httpBaseUrl: "https://host.example" }),
}));
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.openExternal.mockReset().mockResolvedValue(undefined);
  mocks.openInPreview.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  mocks.openPreview.mockReset().mockResolvedValue(
    AsyncResult.success({
      tabId: "tab-1",
      url: "https://host.example/asset",
      title: "Sample.cs",
      canGoBack: false,
      canGoForward: false,
      loading: false,
    }),
  );
  mocks.createAssetUrl
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/asset" }));
  mocks.pathsExistNow.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
});

it("opens a tool-only file from a connected host in the in-app preview tab with its activity ID", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  const threadRef = { environmentId: "host-1", threadId: "thread-1" } as ScopedThreadRef;
  const sourceActivityId = EventId.make("read-file");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown
          text="[Sample.cs](<D:/work/Sample.cs>)"
          cwd="D:/another-workspace"
          threadRef={threadRef}
          sourceActivityId={sourceActivityId}
        />,
      ),
    );
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    await act(async () => link!.click());
    expect(mocks.createAssetUrl).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: {
        resource: {
          _tag: "thread-file",
          threadId: threadRef.threadId,
          path: "D:/work/Sample.cs",
          sourceActivityId,
        },
      },
    });
    expect(mocks.openPreview).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: "https://host.example/asset",
      },
    });
    expect(mocks.openExternal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "desktopBridge");
});

it.each([
  { url: "http://192.168.1.20:3000/path?x=1#part", preview: true },
  { url: "http://localhost:5173/", preview: true },
  { url: "https://example.com/", preview: false },
  { url: "http://192.168.1.20:3000/", preview: false, desktop: true },
  { url: "http://localhost:3000/", preview: true, fails: true },
])("routes a remote markdown click on $url", async ({ url, preview, ...options }) => {
  if ("desktop" in options)
    Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  if ("fails" in options) {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.openInPreview.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new Error("host offline"))),
    );
  }
  const threadRef = { environmentId: "host-1", threadId: "thread-1" } as ScopedThreadRef;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown text={`[Open page](${url})`} threadRef={threadRef} cwd={undefined} />,
      ),
    );
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    await act(async () => {
      link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    if (preview) {
      expect(mocks.openInPreview).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ threadRef, url }),
      );
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } else {
      expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(url);
      expect(mocks.openInPreview).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("keeps missing inline-code path shorthands as plain code while chipifying existing files", async () => {
  const threadRef = {
    environmentId: "host-inline-verify",
    threadId: "thread-1",
  } as ScopedThreadRef;
  mocks.pathsExistNow.mockImplementation(async ({ input }: { input: { paths: string[] } }) =>
    AsyncResult.success({
      entries: input.paths.map((path) => ({
        path,
        kind: path.endsWith("captures/real.png") ? ("file" as const) : ("missing" as const),
      })),
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown
          text="Views (`in/above.png`) and verified (`captures/real.png`)."
          cwd="/Users/me/project"
          threadRef={threadRef}
        />,
      ),
    );
    await act(async () => {
      await hostPathExistenceStore.flush();
    });
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.textContent).toContain("real.png");
    const codes = [...container.querySelectorAll("code")].map((el) => el.textContent);
    expect(codes).toContain("in/above.png");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
