// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { EventId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { filesystemEnvironment } from "../state/filesystem";
import { shellEnvironment } from "../state/shell";
import { hostPathExistenceStore } from "../hostPathExistence";
import ChatMarkdown from "./ChatMarkdown";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  openInPreview: vi.fn(),
  openPreview: vi.fn(),
  createAssetUrl: vi.fn(),
  pathsExistNow: vi.fn(),
  inspectExecutable: vi.fn(),
  runExecutable: vi.fn(),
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
  useAtomCommand: (command: unknown) => {
    if (command === shellEnvironment.inspectExecutable) return mocks.inspectExecutable;
    if (command === shellEnvironment.runExecutable) return mocks.runExecutable;
    return command === filesystemEnvironment.pathsExistNow
      ? mocks.pathsExistNow
      : mocks.openPreview;
  },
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
      title: "Sample.cs",
      canGoBack: false,
      canGoForward: false,
      navStatus: { _tag: "Loaded" as const, url: "https://host.example/asset" },
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  mocks.createAssetUrl
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/asset" }));
  mocks.pathsExistNow.mockReset().mockResolvedValue(AsyncResult.success({ entries: [] }));
  mocks.inspectExecutable.mockReset().mockResolvedValue(AsyncResult.success({ kind: "ordinary" }));
  mocks.runExecutable.mockReset().mockResolvedValue(AsyncResult.success(undefined));
});

it("requires exact confirmation before launching a chat-linked executable on the owning host", async () => {
  Object.defineProperty(window, "desktopBridge", { configurable: true, value: {} });
  const threadRef = { environmentId: "host-1", threadId: "thread-1" } as ScopedThreadRef;
  mocks.inspectExecutable.mockResolvedValue(
    AsyncResult.success({
      kind: "runnable",
      fileName: "Sample Setup.exe",
      confirmationId: "confirmed-file",
    }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ChatMarkdown
          text="[Installer](<D:/downloads/Sample Setup.exe>)"
          cwd="D:/workspace"
          threadRef={threadRef}
        />,
      ),
    );
    await act(async () => container.querySelector("a")!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Run on host machine?");
    expect(dialog.querySelector("p.select-text")?.textContent).toBe("Sample Setup.exe");
    const button = [...dialog.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Run on host",
    )!;
    const input = dialog.querySelector("input")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const type = (value: string) =>
      act(() => {
        setValue.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    expect(button.disabled).toBe(true);
    await type("Sample Setup");
    expect(button.disabled).toBe(true);
    await type("Sample Setup.exe");
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(mocks.runExecutable).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: { confirmationId: "confirmed-file", fileName: "Sample Setup.exe" },
    });
    expect(mocks.openPreview).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each(["live", "older-host", "workspace-restricted"] as const)(
  "opens a tool-only text file in its own panel tab with its activity ID (%s)",
  async (mode) => {
    if (mode === "older-host") {
      mocks.inspectExecutable.mockResolvedValue(
        AsyncResult.failure(Cause.die("Unknown request tag: shell.inspectExecutable")),
      );
    } else if (mode === "workspace-restricted") {
      mocks.inspectExecutable.mockResolvedValue(
        AsyncResult.failure(
          Cause.fail({
            _tag: "EnvironmentAuthorizationError",
            message: "Executable inspection is restricted to authorized workspaces.",
          }),
        ),
      );
    }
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
      expect(mocks.inspectExecutable).toHaveBeenCalledExactlyOnceWith({
        environmentId: threadRef.environmentId,
        input: {
          path: "D:/work/Sample.cs",
          threadId: threadRef.threadId,
          sourceActivityId,
        },
      });
      // The panel's own viewer reads the file; no browser tab on the host.
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, threadRef),
      ).toEqual({
        id: "host-file:D:/work/Sample.cs",
        kind: "host-file",
        path: "D:/work/Sample.cs",
        sourceThreadId: threadRef.threadId,
        sourceActivityId,
      });
      expect(mocks.openPreview).not.toHaveBeenCalled();
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      useRightPanelStore.getState().removeThread(threadRef);
    }
  },
);

it("still opens a tool-only HTML page in the browser preview, which renders it", async () => {
  const errorSpy = vi.spyOn(console, "error");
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
          text="[page.html](<D:/work/page.html>)"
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
          path: "D:/work/page.html",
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
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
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
