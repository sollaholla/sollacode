// @vitest-environment happy-dom

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import HostFilePreview from "./HostFilePreview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// useLocalStorage reads window.localStorage when its module loads, and this
// environment has none: install one before any import runs.
const storage = vi.hoisted(() => {
  const stored = new Map<string, string>();
  const memory = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
    clear: () => stored.clear(),
    key: (index: number) => [...stored.keys()][index] ?? null,
    get length() {
      return stored.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: memory, configurable: true });
  return memory;
});

const FILE_URL = "https://host.example/api/assets/token/notes.md";

const requestedResources = vi.hoisted(() => [] as unknown[]);
vi.mock("~/assets/assetUrls", () => ({
  useAssetUrlState: (_environmentId: unknown, resource: unknown) => (
    requestedResources.push(resource),
    {
      _tag: "Success",
      url: FILE_URL,
      expiresAt: 0,
      baseUrl: "https://host.example",
    }
  ),
}));
vi.mock("~/components/ui/scroll-area", () => ({
  ScrollArea: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
}));
// The real renderer pulls in the whole chat stack; what matters here is the
// text it is handed.
vi.mock("~/components/ChatMarkdown", () => ({
  default: (props: { text: string }) => <div data-testid="markdown">{props.text}</div>,
}));

// A side chat's link opens in its main chat's panel: the two threads differ.
const sourceThreadId = "side-chat-1";
const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

function respond(body: string, contentType: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(body, { status: 200, headers: { "content-type": contentType } }),
    ),
  );
}

describe("HostFilePreview", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    storage.clear();
    requestedResources.length = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function show(path: string) {
    await act(async () => {
      root.render(
        <HostFilePreview
          threadRef={threadRef}
          path={path}
          sourceThreadId={sourceThreadId}
          sourceActivityId={null}
        />,
      );
    });
    // Flush the mocked fetch promise and React state commit without a timer sleep.
    await act(async () => {
      for (let step = 0; step < 6; step += 1) {
        await Promise.resolve();
      }
    });
  }

  const markdown = () => host.querySelector('[data-testid="markdown"]')?.textContent ?? null;

  it("renders Markdown formatted by default and switches to the raw source", async () => {
    respond("# Plan\n\n- step one\n", "text/plain; charset=utf-8");
    await show("/tmp/notes.md");
    expect(markdown()).toBe("# Plan\n\n- step one\n");

    const toggle = [...host.querySelectorAll("button")].find((b) => b.textContent === "Raw");
    expect(toggle).toBeDefined();
    await act(async () => toggle!.click());
    expect(markdown()).toBe("```markdown\n# Plan\n\n- step one\n```");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Rendered")).toBe(
      true,
    );
  });

  it("shows code as a highlighted block with a fence its backticks cannot close", async () => {
    respond("const a = `x`;\nconst b = ```y```;\n", "text/plain");
    await show("/tmp/script.ts");
    expect(markdown()).toBe("````typescript\nconst a = `x`;\nconst b = ```y```;\n````");
  });

  it("calls a folder listing a folder instead of showing its HTML", async () => {
    respond("<html><body>listing</body></html>", "text/html; charset=utf-8");
    await show("/tmp/build.txt");
    expect(host.textContent).toContain("This is a folder.");
    expect(markdown()).toBeNull();
  });

  it("refuses to print a binary file as text", async () => {
    respond("\u0000\u0001", "application/octet-stream");
    await show("/tmp/blob.dat");
    expect(host.textContent).toContain("isn’t text");
    expect(markdown()).toBeNull();
  });

  it("signs the link for the chat that named the file, not the panel's chat", async () => {
    respond("hello\n", "text/plain");
    await show("/tmp/hello.txt");
    expect(requestedResources.at(-1)).toEqual({
      _tag: "thread-file",
      threadId: sourceThreadId,
      path: "/tmp/hello.txt",
    });
  });

  it("shows an SVG as its source, since the host serves it as text", async () => {
    respond('<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', "text/plain; charset=utf-8");
    await show("/tmp/icon.svg");
    expect(host.querySelector("img")).toBeNull();
    expect(markdown()).toContain("<svg");
  });

  it("shows an image as an image, from the signed link", async () => {
    respond("", "image/png");
    await show("/tmp/shot.png");
    expect(host.querySelector("img")?.getAttribute("src")).toBe(FILE_URL);
  });
});
