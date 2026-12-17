// @vitest-environment happy-dom

import { EnvironmentId } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AssistantMessageImageBubbles } from "./AssistantMessageImageBubbles";
import { assistantMessageHasVisibleBody } from "./logic/timelineMessageHelpers";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV_ID = EnvironmentId.make("env-1");

describe("AssistantMessageImageBubbles", () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it("renders a single iMessage-style rounded image bubble and opens lightbox on click after load", () => {
    const onOpenImage = vi.fn();
    const registry = AtomRegistry.make();
    const root = createRoot(host);

    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <AssistantMessageImageBubbles
            environmentId={ENV_ID}
            images={[
              {
                type: "image",
                id: "chat-1-img-1",
                name: "Dashboard preview",
                mimeType: "image/png",
                sizeBytes: 2048,
                previewUrl: "https://example.test/chat-1-img-1.png",
              },
            ]}
            onOpenImage={onOpenImage}
          />
        </RegistryContext.Provider>,
      );
    });

    const container = host.querySelector('[data-slot="assistant-image-bubbles"]');
    const bubble = host.querySelector('[data-slot="assistant-image-bubble"]');
    const img = host.querySelector("img");
    const button = host.querySelector("button");
    expect(container).not.toBeNull();
    expect(bubble?.className).toContain("rounded-[18px]");
    expect(img?.getAttribute("alt")).toBe("Dashboard preview");
    expect(button?.disabled).toBe(true);

    act(() => {
      img?.dispatchEvent(new Event("load", { bubbles: true }));
    });
    expect(button?.disabled).toBe(false);

    act(() => {
      button?.click();
    });
    expect(onOpenImage).toHaveBeenCalledTimes(1);
    expect(onOpenImage.mock.calls[0]?.[0]).toBe("message-attachment:chat-1-img-1");

    act(() => {
      root.unmount();
    });
  });

  it("lays out multiple images in a compact 2-column grid and filters unavailable images", () => {
    const onOpenImage = vi.fn();
    const registry = AtomRegistry.make();
    const root = createRoot(host);

    act(() => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <AssistantMessageImageBubbles
            environmentId={ENV_ID}
            images={[
              {
                type: "image",
                id: "chat-1-img-a",
                name: "Before",
                mimeType: "image/png",
                sizeBytes: 1024,
                previewUrl: "https://example.test/chat-1-img-1.png",
              },
              {
                type: "image",
                id: "chat-1-img-b",
                name: "After",
                mimeType: "image/png",
                sizeBytes: 1024,
                previewUrl: "https://example.test/chat-1-img-1.png",
              },
              {
                type: "image",
                id: "chat-1-img-gone",
                name: "Expired",
                mimeType: "image/png",
                sizeBytes: 1024,
                previewUnavailable: true,
              },
            ]}
            onOpenImage={onOpenImage}
          />
        </RegistryContext.Provider>,
      );
    });

    const container = host.querySelector('[data-slot="assistant-image-bubbles"]');
    const bubbles = host.querySelectorAll('[data-slot="assistant-image-bubble"]');
    expect(container?.className).toContain("grid-cols-2");
    expect(bubbles).toHaveLength(2);

    act(() => {
      root.unmount();
    });
  });

  it("treats image-only assistant messages as having a visible body without text", () => {
    expect(
      assistantMessageHasVisibleBody({
        text: "",
        attachments: [
          {
            type: "image",
            id: "chat-1-img-1",
            name: "Preview",
            mimeType: "image/png",
            sizeBytes: 512,
          },
        ],
      }),
    ).toBe(true);
  });
});
