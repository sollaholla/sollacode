// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { THREAD_ARTIFACT_PRESETS } from "@t3tools/client-runtime/state/thread-artifact-presets";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  requestRevision: vi.fn(),
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "request" ? mocks.request : mocks.requestRevision,
}));

vi.mock("~/state/threadArtifacts", () => ({
  threadArtifactEnvironment: {
    request: "request",
    requestRevision: "requestRevision",
  },
}));

import { ThreadArtifactRequestDialog } from "./ThreadArtifactRequestDialog";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [],
  });
  mocks.request.mockReset().mockResolvedValue(AsyncResult.success({ artifactId: "art-1" }));
  mocks.requestRevision.mockReset().mockResolvedValue(AsyncResult.success({ artifactId: "art-1" }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("ThreadArtifactRequestDialog presets", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
  };

  it("populates description and title from a preset, allows toggling off, and submits cleanly", async () => {
    const onOpenChange = vi.fn();
    const onRequested = vi.fn();
    await act(async () =>
      root.render(
        <ThreadArtifactRequestDialog
          mode="create"
          threadRef={threadRef}
          open
          onOpenChange={onOpenChange}
          onRequested={onRequested}
        />,
      ),
    );

    const presetButtons = [...document.querySelectorAll('[aria-label="Artifact presets"] button')];
    expect(presetButtons.length).toBe(THREAD_ARTIFACT_PRESETS.length);

    const kanbanPreset = THREAD_ARTIFACT_PRESETS.find((p) => p.id === "kanban-board")!;
    const kanbanButton = presetButtons.find((b) => b.textContent?.includes(kanbanPreset.label)) as
      | HTMLButtonElement
      | undefined;
    expect(kanbanButton).toBeDefined();

    await act(async () => kanbanButton!.click());
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
    const titleInput = document.querySelector('input[type="text"]') as HTMLInputElement;
    expect(textarea.value).toBe(kanbanPreset.description);
    expect(titleInput.value).toBe(kanbanPreset.title);
    expect(kanbanButton!.getAttribute("aria-pressed")).toBe("true");

    // Clicking the active preset again clears it cleanly.
    await act(async () => kanbanButton!.click());
    expect(textarea.value).toBe("");
    expect(titleInput.value).toBe("");
    expect(kanbanButton!.getAttribute("aria-pressed")).toBe("false");

    // Select Live Progress and submit.
    const liveProgress = THREAD_ARTIFACT_PRESETS.find((p) => p.id === "live-progress")!;
    const liveButton = presetButtons.find((b) => b.textContent?.includes(liveProgress.label)) as
      | HTMLButtonElement
      | undefined;
    await act(async () => liveButton!.click());
    const submitButton = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Create artifact",
    ) as HTMLButtonElement;
    await act(async () => submitButton.click());

    expect(mocks.request).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        description: liveProgress.description,
        title: liveProgress.title,
      },
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onRequested).toHaveBeenCalledTimes(1);
  });

  it("hides presets in revise mode", async () => {
    await act(async () =>
      root.render(
        <ThreadArtifactRequestDialog
          mode="revise"
          threadRef={threadRef}
          artifact={{
            artifactId: "art-1" as never,
            title: "Live Progress",
            currentRevision: 1,
          }}
          open
          onOpenChange={vi.fn()}
        />,
      ),
    );
    expect(document.querySelector('[aria-label="Artifact presets"]')).toBeNull();
  });
});
