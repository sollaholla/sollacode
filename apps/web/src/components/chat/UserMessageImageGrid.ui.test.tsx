// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react";
import { messageImageId } from "@t3tools/client-runtime/state/thread-images";
import { EnvironmentId } from "@t3tools/contracts";
import type * as AtomRegistry from "effect/unstable/reactivity/AtomRegistry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  USER_MESSAGE_IMAGE_RETRY_DELAYS_MS,
  USER_MESSAGE_IMAGE_STALL_MS,
  UserMessageImageGrid,
} from "./MessagesTimeline";

describe("UserMessageImageGrid", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps a failed image visible, retries it on its own, then offers Retry", async () => {
    vi.useFakeTimers();
    const onOpenImage = vi.fn();
    const refresh = vi.fn();
    const environmentId = EnvironmentId.make("env-remote");
    const previewUrl = "https://example.test/api/assets/flaky.png";
    const renderGrid = () =>
      act(async () => {
        root.render(
          <RegistryContext value={{ refresh } as unknown as AtomRegistry.AtomRegistry}>
            <UserMessageImageGrid
              environmentId={environmentId}
              images={[
                {
                  type: "image",
                  id: "att-flaky",
                  name: "flaky.png",
                  mimeType: "image/png",
                  sizeBytes: 100,
                  previewUrl,
                },
              ]}
              onOpenImage={onOpenImage}
            />
          </RegistryContext>,
        );
      });
    await renderGrid();
    const image = () => container.querySelector('button[aria-label="Preview flaky.png"] img');
    const fail = async () => {
      await act(async () => {
        image()!.dispatchEvent(new Event("error"));
      });
    };

    // Thumbnail, then the whole image, both fail: the tile stays and waits.
    await fail();
    expect(image()?.getAttribute("src")).toBe(previewUrl);
    await fail();
    expect(container.querySelector('button[aria-label="Preview flaky.png"]')).not.toBeNull();
    expect(refresh).not.toHaveBeenCalled();

    // The first automatic retry asks for a fresh link and a new request.
    await act(async () => {
      vi.advanceTimersByTime(USER_MESSAGE_IMAGE_RETRY_DELAYS_MS[0]);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(image()?.getAttribute("src")).toBe(`${previewUrl}?thumbnail=640&solla_attempt=1`);

    // A thumbnail that never answers is retried small, with a fresh link,
    // even while unrelated updates re-render the grid with new arrays.
    for (let elapsed = 0; elapsed < USER_MESSAGE_IMAGE_STALL_MS.thumbnail; elapsed += 5_000) {
      await renderGrid();
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(USER_MESSAGE_IMAGE_RETRY_DELAYS_MS[1]);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(image()?.getAttribute("src")).toBe(`${previewUrl}?thumbnail=640&solla_attempt=2`);
    await fail();
    await fail();

    const retry = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry loading flaky.png"]',
    );
    expect(retry?.textContent).toContain("Retry image");
    await act(async () => {
      retry!.click();
    });
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(image()?.getAttribute("src")).toBe(`${previewUrl}?thumbnail=640&solla_attempt=3`);
    await act(async () => {
      image()!.dispatchEvent(new Event("load"));
    });
    expect(
      container.querySelector('button[aria-label="Preview flaky.png"]')?.getAttribute("aria-busy"),
    ).toBe("false");
    vi.useRealTimers();
  });

  it("does not spin forever when the host never issues a link", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(
        <UserMessageImageGrid
          images={[
            {
              type: "image",
              id: "att-wait",
              name: "wait.png",
              mimeType: "image/png",
              sizeBytes: 1,
            },
          ]}
          onOpenImage={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("Loading wait.png");
    for (const delay of USER_MESSAGE_IMAGE_RETRY_DELAYS_MS) {
      await act(async () => {
        vi.advanceTimersByTime(USER_MESSAGE_IMAGE_STALL_MS.link);
      });
      await act(async () => {
        vi.advanceTimersByTime(delay);
      });
    }
    await act(async () => {
      vi.advanceTimersByTime(USER_MESSAGE_IMAGE_STALL_MS.link);
    });
    expect(container.querySelector('button[aria-label="Retry loading wait.png"]')).not.toBeNull();
    vi.useRealTimers();
  });

  it("shows loading feedback, then displays the whole screenshot even if the thumbnail fails", async () => {
    const onOpenImage = vi.fn();
    const image = {
      type: "image" as const,
      id: "att-wide",
      name: "wide.png",
      mimeType: "image/png",
      sizeBytes: 22830,
    };
    const previewUrl = "https://example.test/api/assets/wide.png";
    const render = async (resolvedUrl?: string) => {
      await act(async () => {
        root.render(
          <UserMessageImageGrid
            images={[resolvedUrl ? { ...image, previewUrl: resolvedUrl } : image]}
            onOpenImage={onOpenImage}
          />,
        );
      });
    };
    await render();
    expect(container.textContent).toContain("Loading wide.png");
    expect(container.querySelector("img")).toBeNull();

    await render(previewUrl);
    const button = container.querySelector('button[aria-label="Preview wide.png"]')!;
    const thumbnail = button.querySelector("img")!;
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(thumbnail.getAttribute("loading")).not.toBe("lazy");
    expect(thumbnail.getAttribute("src")).toBe(`${previewUrl}?thumbnail=640`);
    await act(async () => {
      thumbnail.dispatchEvent(new Event("error"));
    });
    const original = button.querySelector("img")!;
    expect(original.getAttribute("src")).toBe(previewUrl);
    expect(button.getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      original.dispatchEvent(new Event("load"));
    });
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(original.classList.contains("object-contain")).toBe(true);
    expect(original.classList.contains("opacity-0")).toBe(false);
  });

  it("hides server attachments marked previewUnavailable instead of rendering dead boxes", async () => {
    const onOpenImage = vi.fn();
    await act(async () => {
      root.render(
        <UserMessageImageGrid
          images={[
            {
              type: "image",
              id: "att-expired",
              name: "expired.png",
              mimeType: "image/png",
              sizeBytes: 100,
              previewUnavailable: true,
            },
            {
              type: "image",
              id: "att-marked",
              name: "marked.png",
              mimeType: "image/png",
              sizeBytes: 100,
              previewUrl: "https://example.test/api/assets/marked.png",
            },
          ]}
          unavailableImageIds={new Set([messageImageId("att-marked")])}
          onOpenImage={onOpenImage}
        />,
      );
    });

    expect(container.innerHTML).toBe("");
    expect(container.textContent).not.toContain("expired.png");
    expect(container.querySelector("button")).toBeNull();
  });
});
