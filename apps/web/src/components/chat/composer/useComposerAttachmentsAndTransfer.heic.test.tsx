// @vitest-environment happy-dom

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ComposerImageAttachment,
  type DraftId,
  useComposerDraftStore,
} from "../../../composerDraftStore";
import * as heicImageModule from "../../../lib/heicImage";
import {
  useComposerAttachmentsAndTransfer,
  type UseComposerAttachmentsAndTransferResult,
} from "./useComposerAttachmentsAndTransfer";

const ENV_ID = EnvironmentId.make("env-heic-test");
const THREAD_ID = ThreadId.make("thread-heic-test");
const DRAFT_ID = "draft-heic-test" as DraftId;

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("useComposerAttachmentsAndTransfer HEIC intake", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let latest: UseComposerAttachmentsAndTransferResult | null = null;
  const addedSingle: ComposerImageAttachment[] = [];
  const addedBatch: ComposerImageAttachment[] = [];
  const threadErrors: Array<string | null> = [];
  let objectUrlCounter = 0;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latest = null;
    addedSingle.length = 0;
    addedBatch.length = 0;
    threadErrors.length = 0;
    objectUrlCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      objectUrlCounter += 1;
      return `blob:heic-preview-${objectUrlCounter}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function mountHook() {
    function Harness() {
      latest = useComposerAttachmentsAndTransfer({
        isManualComposerLocked: false,
        composerDraftTarget: DRAFT_ID,
        environmentId: ENV_ID,
        draftKey: DRAFT_ID,
        activeThreadId: THREAD_ID,
        composerImages: [],
        composerImagesRef: { current: [] },
        promptRef: { current: "" },
        composerEditorRef: { current: null },
        expandMobileComposerRef: { current: () => {} },
        isComposerCollapsedMobile: false,
        hasPendingComposerCard: false,
        canReferenceLocalFiles: false,
        setComposerDraftPrompt: vi.fn(),
        addComposerDraftImage: (_target, image) => {
          addedSingle.push(image);
        },
        addComposerDraftImages: (_target, images) => {
          addedBatch.push(...images);
        },
        removeComposerDraftImage: vi.fn(),
        clearComposerDraftPersistedAttachments: vi.fn(),
        clearComposerDraftPromptAndImages: vi.fn(),
        syncComposerDraftPersistedAttachments: vi.fn(),
        getComposerDraft: (target) => useComposerDraftStore.getState().getComposerDraft(target),
        setComposerCursor: vi.fn(),
        setComposerTrigger: vi.fn(),
        syncEditorTextPresence: vi.fn(),
        resolveTextTarget: () => ({ kind: "draft", currentText: "" }),
        applyPromptReplacement: () => true,
        insertComposerTextAtEnd: () => true,
        scheduleComposerFocus: vi.fn(),
        setThreadError: (_threadId, error) => {
          threadErrors.push(error);
        },
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });
  }

  it("stages HEIC files as pending while converting and attaches valid JPEG thumbnails on completion", async () => {
    const deferred = makeDeferred<heicImageModule.HeicConversionResult>();
    const convertSpy = vi
      .spyOn(heicImageModule, "convertHeicImageFile")
      .mockReturnValue(deferred.promise);

    mountHook();

    const pngFile = new File([new Uint8Array([1, 2, 3])], "screenshot.png", { type: "image/png" });
    const heicFile = new File([new Uint8Array([4, 5, 6])], "IMG_0001.heic", { type: "image/heic" });

    act(() => {
      latest!.addComposerFiles([pngFile, heicFile]);
    });

    // Non-HEIC image attaches immediately; HEIC is staged as pending until converted.
    expect(addedSingle).toHaveLength(1);
    expect(addedSingle[0]?.name).toBe("screenshot.png");
    expect(latest!.hasPendingImageDrops).toBe(true);
    expect(latest!.currentImageDrops).toHaveLength(1);
    expect(latest!.currentImageDrops[0]?.[1].name).toBe("IMG_0001.heic");
    expect(convertSpy).toHaveBeenCalledWith(
      heicFile,
      expect.objectContaining({ environmentId: ENV_ID }),
    );

    const convertedJpeg = new File([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])], "IMG_0001.jpg", {
      type: "image/jpeg",
    });

    await act(async () => {
      deferred.resolve({ ok: true, file: convertedJpeg });
      await deferred.promise;
    });

    expect(latest!.hasPendingImageDrops).toBe(false);
    expect(latest!.currentImageDrops).toHaveLength(0);
    expect(addedSingle).toHaveLength(2);
    expect(addedSingle[1]).toMatchObject({
      type: "image",
      name: "IMG_0001.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 4,
      file: convertedJpeg,
      previewUrl: "blob:heic-preview-2",
    });
  });

  it("cancels an in-flight HEIC conversion when its pending tile is removed", async () => {
    const deferred = makeDeferred<heicImageModule.HeicConversionResult>();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(heicImageModule, "convertHeicImageFile").mockImplementation((_file, opts) => {
      capturedSignal = opts?.signal;
      return deferred.promise;
    });

    mountHook();

    const heicFile = new File([new Uint8Array([4, 5, 6])], "cancel-me.heic", {
      type: "image/heic",
    });

    act(() => {
      latest!.addComposerFiles([heicFile]);
    });

    const pendingId = latest!.currentImageDrops[0]?.[0];
    expect(pendingId).toBeDefined();

    act(() => {
      latest!.removePendingImageDrop(pendingId!);
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(latest!.hasPendingImageDrops).toBe(false);

    await act(async () => {
      deferred.resolve({
        ok: true,
        file: new File([Uint8Array.from([0xff, 0xd8, 0xff])], "cancel-me.jpg", {
          type: "image/jpeg",
        }),
      });
      await deferred.promise;
    });

    expect(addedSingle).toHaveLength(0);
  });

  it("surfaces a clear error and does not attach genuinely corrupt HEIC files", async () => {
    vi.spyOn(heicImageModule, "convertHeicImageFile").mockResolvedValue({
      ok: false,
      reason: "unreadable",
    });

    mountHook();

    const corruptHeic = new File([new Uint8Array([1, 2, 3])], "corrupt.heic", {
      type: "image/heic",
    });

    await act(async () => {
      latest!.addComposerFiles([corruptHeic]);
      await Promise.resolve();
    });

    expect(latest!.hasPendingImageDrops).toBe(false);
    expect(addedSingle).toHaveLength(0);
    expect(threadErrors.at(-1)).toBe("Image 'corrupt.heic' could not be read or decoded.");
  });
});
