// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import type { HostPathsExistRunner } from "../../hostPathExistence";
import { act } from "react";
import { AsyncResult } from "effect/unstable/reactivity";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { REFERENCE_TILE_RETRY_DELAYS_MS, ResultFileReferences } from "./ResultFileReferences";

const { probe, assetUrlState } = vi.hoisted(() => ({
  probe: vi.fn<HostPathsExistRunner>(),
  assetUrlState: vi.fn<
    (
      environmentId: unknown,
      resource: unknown,
    ) =>
      | { _tag: "Loading" }
      | { _tag: "Failure"; notFound?: boolean }
      | { _tag: "Success"; url: string }
  >(() => ({ _tag: "Success", url: "/signed-media" })),
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: { pathsExistNow: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => probe }));
vi.mock("../../assets/assetUrls", async () => ({
  displayAssetThumbnailUrl: (await import("@t3tools/client-runtime/state/assets"))
    .assetThumbnailUrl,
  markDisplayedImage: () => {},
  wasImageDisplayed: () => false,
  useAssetUrlState: (environmentId: unknown, resource: unknown) =>
    assetUrlState(environmentId, resource),
  withAssetRevision: (url: string) => url,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text, sourceActivityId }: { text: string; sourceActivityId?: string }) => (
    <span data-source-activity={sourceActivityId}>{text}</span>
  ),
}));

let environmentNumber = 0;
const makeThreadRef = () => ({
  environmentId: EnvironmentId.make(`references-${++environmentNumber}`),
  threadId: ThreadId.make("thread-1"),
});
const reference = (path: string): TurnFileReference => ({
  path,
  name: path.split("/").at(-1)!,
  kind: "file",
});
const mounted: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  probe.mockReset();
  probe.mockImplementation(async ({ input }) =>
    AsyncResult.success({ entries: input.paths.map((path) => ({ path, kind: "file" })) }),
  );
  assetUrlState.mockReset();
  assetUrlState.mockReturnValue({ _tag: "Success", url: "/signed-media" });
});
afterEach(async () => {
  for (const cleanup of mounted.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, root };
}
async function drawImages(container: HTMLElement) {
  await act(async () => {
    for (const image of container.querySelectorAll("img")) image.dispatchEvent(new Event("load"));
  });
}
async function answerHostProbe() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(40);
  });
}

it("waits for host confirmation and excludes missing paths, directories, and web URLs", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  probe.mockImplementation(async ({ input }) =>
    AsyncResult.success({
      entries: input.paths.map((path) => ({
        path,
        kind: path.endsWith("real.ts")
          ? "file"
          : path.endsWith("folder.ts")
            ? "directory"
            : "missing",
      })),
    }),
  );
  await act(async () =>
    root.render(
      <ResultFileReferences
        standalone
        threadRef={threadRef}
        references={[
          { ...reference("/work/real.ts"), sourceActivityId: "read-file" },
          reference("/work/object.property"),
          reference("/work/folder.ts"),
          reference("https://example.com/remote.png"),
        ]}
      />,
    ),
  );
  expect(container.innerHTML).toBe("");
  await answerHostProbe();
  expect(probe.mock.calls[0]?.[0]).toEqual({
    environmentId: threadRef.environmentId,
    input: { paths: ["/work/real.ts", "/work/object.property", "/work/folder.ts"] },
  });
  expect(container.textContent).toContain("Referenced files · 1");
  expect(container.textContent).toContain("real.ts");
  expect(container.querySelector('[data-source-activity="read-file"]')?.textContent).toContain(
    "real.ts",
  );
  expect(container.textContent).not.toMatch(/object.property|folder.ts|remote.png/);
  expect(container.querySelector('[data-result-summary="references"]')).not.toBeNull();
});

it("leaves no empty reference card when every path is missing or no environment is connected", async () => {
  const { container, root } = mount();
  probe.mockImplementation(async ({ input }) =>
    AsyncResult.success({ entries: input.paths.map((path) => ({ path, kind: "missing" })) }),
  );
  const references = [reference("/work/no.file")];
  await act(async () =>
    root.render(
      <ResultFileReferences standalone threadRef={makeThreadRef()} references={references} />,
    ),
  );
  await answerHostProbe();
  expect(container.innerHTML).toBe("");
  probe.mockClear();
  await act(async () =>
    root.render(<ResultFileReferences standalone threadRef={null} references={references} />),
  );
  await answerHostProbe();
  expect(container.innerHTML).toBe("");
  expect(probe).not.toHaveBeenCalled();
});

it("checks the owning environment again when the same path is viewed on another host", async () => {
  const { container, root } = mount();
  const references = [reference("C:/work/host-only.ts")];
  await act(async () =>
    root.render(<ResultFileReferences threadRef={makeThreadRef()} references={references} />),
  );
  await answerHostProbe();
  expect(container.textContent).toContain("host-only.ts");
  probe.mockImplementation(async ({ input }) =>
    AsyncResult.success({ entries: input.paths.map((path) => ({ path, kind: "missing" })) }),
  );
  await act(async () =>
    root.render(<ResultFileReferences threadRef={makeThreadRef()} references={references} />),
  );
  expect(container.innerHTML).toBe("");
  await answerHostProbe();
  expect(container.innerHTML).toBe("");
  expect(probe).toHaveBeenCalledTimes(2);
});

it("keeps verified media compact, previews on demand, and expands only verified references", async () => {
  const { container, root } = mount();
  await act(async () =>
    root.render(
      <ResultFileReferences
        threadRef={makeThreadRef()}
        references={Array.from({ length: 8 }, (_, i) => ({
          path: `/work/clip${i}.mp4`,
          name: `clip${i}.mp4`,
          kind: "video" as const,
        }))}
      />,
    ),
  );
  await answerHostProbe();
  expect(container.querySelectorAll('button[aria-label^="Preview"]')).toHaveLength(6);
  expect(document.querySelector("video")).toBeNull();
  await act(async () =>
    (
      container.querySelector('button[aria-label="Preview clip0.mp4"]') as HTMLButtonElement
    ).click(),
  );
  const video = document.querySelector("video");
  expect(video?.getAttribute("src")).toBe("/signed-media");
  expect(video?.controls).toBe(true);
  expect(video?.autoplay).toBe(false);
  await act(async () =>
    (document.querySelector('button[aria-label="Close preview"]') as HTMLButtonElement).click(),
  );
  await act(async () =>
    Array.from(container.querySelectorAll("button"))
      .find((x) => x.textContent === "Show all 8 references")!
      .click(),
  );
  expect(container.querySelectorAll('button[aria-label^="Preview"]')).toHaveLength(8);
});

it("shows image references as thumbnails that open the conversation's image viewer", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const onImageOpen = vi.fn();
  const references = ["/work/a.png", "/work/b.jpg"].map(
    (path): TurnFileReference => ({ path, name: path.split("/").at(-1)!, kind: "image" }),
  );
  await act(async () =>
    root.render(
      <ResultFileReferences
        threadRef={threadRef}
        references={references}
        onImageOpen={onImageOpen}
      />,
    ),
  );
  await answerHostProbe();
  const thumbnails = Array.from(container.querySelectorAll("img"));
  expect(thumbnails.map((image) => image.getAttribute("src"))).toEqual([
    "/signed-media?thumbnail=1",
    "/signed-media?thumbnail=1",
  ]);
  await drawImages(container);
  await act(async () =>
    (container.querySelector('button[aria-label="Preview b.jpg"]') as HTMLButtonElement).click(),
  );
  expect(document.querySelector('[aria-label="Close preview"]')).toBeNull();
  const [imageId, fallback] = onImageOpen.mock.calls[0]!;
  expect(imageId).toBe("reference:/work/b.jpg");
  expect(fallback.index).toBe(1);
  expect(fallback.images.map((image: { name: string }) => image.name)).toEqual(["a.png", "b.jpg"]);
});

it("keeps GIF references animated (no static thumbnail query) and previews PDFs inline", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const references: TurnFileReference[] = [
    { path: "/work/demo.gif", name: "demo.gif", kind: "image", sourceMessageId: "msg-1" },
    { path: "/work/report.pdf", name: "report.pdf", kind: "document", sourceMessageId: "msg-1" },
  ];
  await act(async () =>
    root.render(<ResultFileReferences threadRef={threadRef} references={references} />),
  );
  await answerHostProbe();

  const gifImg = container.querySelector("img");
  expect(gifImg?.getAttribute("src")).toBe("/signed-media");
  expect(container.textContent).toContain("GIF");
  expect(container.textContent).toContain("report.pdf");
  expect(container.textContent).toContain("PDF document");

  await act(async () =>
    (
      container.querySelector('button[aria-label="Preview report.pdf"]') as HTMLButtonElement
    ).click(),
  );
  const pdfObject = document.querySelector('object[type="application/pdf"]');
  expect(pdfObject?.getAttribute("data")).toBe("/signed-media");
});

it("renders GLB 3D model references as previewable model chips", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const references: TurnFileReference[] = [
    { path: "/work/chair.glb", name: "chair.glb", kind: "model", sourceMessageId: "msg-1" },
  ];
  await act(async () =>
    root.render(<ResultFileReferences threadRef={threadRef} references={references} />),
  );
  await answerHostProbe();
  const button = container.querySelector('button[aria-label="Preview chair.glb"]');
  expect(button).not.toBeNull();
  expect(button?.textContent).toContain("chair.glb");
});

it("drops only images the host reports as gone and hides the card when none remain", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const onImageOpen = vi.fn();
  const references: TurnFileReference[] = [
    { path: "/work/gone.png", name: "gone.png", kind: "image" },
    { path: "/work/valid.png", name: "valid.png", kind: "image" },
  ];
  const render = () =>
    root.render(
      <ResultFileReferences
        standalone
        threadRef={threadRef}
        // A fresh array each time stands in for the asset state changing:
        // compiled components re-render only when their props change.
        references={[...references]}
        onImageOpen={onImageOpen}
      />,
    );
  await act(async () => render());
  await answerHostProbe();
  await drawImages(container);
  expect(container.textContent).toContain("Referenced files · 2");

  assetUrlState.mockReset();
  assetUrlState.mockImplementation((_environmentId, resource) =>
    (resource as { path: string }).path === "/work/gone.png"
      ? { _tag: "Failure", notFound: true }
      : { _tag: "Success", url: "/signed-media" },
  );
  await act(async () => render());

  expect(container.querySelector('button[aria-label="Preview gone.png"]')).toBeNull();
  expect(container.textContent).toContain("Referenced files · 1");
  await act(async () => {
    (
      container.querySelector('button[aria-label="Preview valid.png"]') as HTMLButtonElement
    ).click();
  });
  expect(onImageOpen).toHaveBeenCalledTimes(1);
  expect(
    onImageOpen.mock.calls[0]?.[1].images.map((image: { name: string }) => image.name),
  ).toEqual(["valid.png"]);

  assetUrlState.mockReturnValue({ _tag: "Failure", notFound: true });
  await act(async () => render());
  expect(container.innerHTML).toBe("");
});

it("retries an image that fails to load with a fresh link, then keeps a retry tile instead of dropping it", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const references: TurnFileReference[] = [
    { path: "/work/far.png", name: "far.png", kind: "image" },
  ];
  await act(async () =>
    root.render(<ResultFileReferences standalone threadRef={threadRef} references={references} />),
  );
  await answerHostProbe();
  const failCurrentImage = async () => {
    const image = container.querySelector('button[aria-label="Preview far.png"] img');
    expect(image).not.toBeNull();
    await act(async () => {
      image!.dispatchEvent(new Event("error"));
    });
  };

  const sources: Array<string | null> = [];
  for (const delay of REFERENCE_TILE_RETRY_DELAYS_MS) {
    sources.push(container.querySelector("img")?.getAttribute("src") ?? null);
    await failCurrentImage();
    // While waiting to retry, the tile stays in the card with its placeholder.
    expect(container.textContent).toContain("Referenced files · 1");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(delay);
    });
  }
  sources.push(container.querySelector("img")?.getAttribute("src") ?? null);
  expect(sources).toEqual([
    "/signed-media?thumbnail=1",
    "/signed-media?thumbnail=1&solla_attempt=1",
    "/signed-media?thumbnail=1&solla_attempt=2",
  ]);

  await failCurrentImage();
  const retryButton = container.querySelector(
    'button[aria-label="Retry loading far.png"]',
  ) as HTMLButtonElement | null;
  expect(retryButton).not.toBeNull();
  expect(container.textContent).toContain("Referenced files · 1");

  await act(async () => retryButton!.click());
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "/signed-media?thumbnail=1&solla_attempt=3",
  );
  await drawImages(container);
  expect(
    (container.querySelector('button[aria-label="Preview far.png"]') as HTMLButtonElement).disabled,
  ).toBe(false);
});

it("does not open an image until it has drawn, and keeps a retry tile when the link cannot be issued", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  const onImageOpen = vi.fn();
  const references: TurnFileReference[] = [
    { path: "/work/slow.png", name: "slow.png", kind: "image" },
  ];
  const render = () =>
    root.render(
      <ResultFileReferences
        standalone
        threadRef={threadRef}
        references={[...references]}
        onImageOpen={onImageOpen}
      />,
    );

  assetUrlState.mockReturnValue({ _tag: "Loading" });
  await act(async () => render());
  await answerHostProbe();
  const loadingButton = container.querySelector(
    'button[aria-label="Preview slow.png"]',
  ) as HTMLButtonElement | null;
  expect(loadingButton?.disabled).toBe(true);
  // A placeholder icon, never an empty box.
  expect(loadingButton?.querySelector("svg")).not.toBeNull();
  await act(async () => loadingButton?.click());
  expect(onImageOpen).not.toHaveBeenCalled();

  assetUrlState.mockReturnValue({ _tag: "Success", url: "/signed-media" });
  await act(async () => render());
  const pendingButton = container.querySelector(
    'button[aria-label="Preview slow.png"]',
  ) as HTMLButtonElement;
  expect(pendingButton.disabled).toBe(true);
  expect(pendingButton.querySelector("svg")).not.toBeNull();
  await drawImages(container);
  expect(pendingButton.disabled).toBe(false);
  expect(pendingButton.querySelector("svg")).toBeNull();

  assetUrlState.mockReturnValue({ _tag: "Failure" });
  await act(async () => render());
  expect(container.querySelector('button[aria-label="Retry loading slow.png"]')).not.toBeNull();
  expect(container.textContent).toContain("Referenced files · 1");
});

it("shows a centered unavailable state with path and retry button when video preview fails", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  assetUrlState.mockReturnValue({ _tag: "Failure" });
  await act(async () =>
    root.render(
      <ResultFileReferences
        standalone
        threadRef={threadRef}
        references={[{ path: "/work/clip.mp4", name: "clip.mp4", kind: "video" }]}
      />,
    ),
  );
  await answerHostProbe();
  const videoButton = container.querySelector(
    'button[aria-label="Preview clip.mp4"]',
  ) as HTMLButtonElement | null;
  expect(videoButton).not.toBeNull();
  await act(async () => videoButton!.click());

  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Preview unavailable");
  expect(alert?.textContent).toContain(
    "This file could not be previewed. It may have moved or the environment may be offline.",
  );
  expect(alert?.textContent).toContain("/work/clip.mp4");
  expect(
    [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Try again")),
  ).toBeTruthy();
});

it("requests a signed thread-file asset URL for video references with a source message", async () => {
  const { container, root } = mount();
  const threadRef = makeThreadRef();
  assetUrlState.mockClear();
  assetUrlState.mockReturnValue({
    _tag: "Success",
    url: "https://example.ts.net/api/assets/tok/demo_clip.mp4",
  });
  await act(async () =>
    root.render(
      <ResultFileReferences
        standalone
        threadRef={threadRef}
        references={[
          {
            path: "/exports/demo_clip.mp4",
            name: "demo_clip.mp4",
            kind: "video",
            sourceMessageId: "msg-1",
          },
        ]}
      />,
    ),
  );
  await answerHostProbe();
  const videoButton = container.querySelector(
    'button[aria-label="Preview demo_clip.mp4"]',
  ) as HTMLButtonElement | null;
  expect(videoButton).not.toBeNull();
  await act(async () => videoButton!.click());

  expect(assetUrlState).toHaveBeenCalledWith(
    threadRef.environmentId,
    expect.objectContaining({
      _tag: "thread-file",
      threadId: threadRef.threadId,
      path: "/exports/demo_clip.mp4",
    }),
  );
});
