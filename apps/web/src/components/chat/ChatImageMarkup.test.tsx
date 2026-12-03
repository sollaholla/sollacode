// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChatImageMarkup, type ImageMarkupProps } from "./ChatImageMarkup";

describe("chat image feedback actions", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const context = {
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob(["edited image"], { type: "image/png" }));
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function openReview(onApply: ImageMarkupProps["onApply"], onDone = vi.fn()) {
    act(() =>
      root.render(
        <ChatImageMarkup
          src="https://example.test/photo.png"
          name="photo.png"
          onCancel={() => {}}
          onApply={onApply}
          onDone={onDone}
        />,
      ),
    );
    const image = host.querySelector("img")!;
    Object.defineProperties(image, {
      naturalWidth: { value: 300 },
      naturalHeight: { value: 200 },
    });
    act(() => image.dispatchEvent(new Event("load")));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="Confirm markup"]')!.click();
    });
    return { form: host.querySelector("form")!, textarea: host.querySelector("textarea")!, onDone };
  }

  it.each([{ altKey: true }, { metaKey: true }])(
    "sends the edited image with the keyboard shortcut %j",
    async (modifiers) => {
      const onApply = vi.fn();
      const { form, onDone } = await openReview(onApply);
      expect(document.activeElement).toBe(form);
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...modifiers,
      });
      await act(async () => {
        form.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(true);
      expect(onApply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "photo-annotated.png" }),
        "",
        "send",
      );
      expect(onDone).toHaveBeenCalledTimes(1);
    },
  );

  it("includes text written in the feedback field with the edited image", async () => {
    const onApply = vi.fn();
    const { textarea } = await openReview(onApply);
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => {
      setValue?.call(textarea, "Check the highlighted corner");
      textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onApply).toHaveBeenCalledExactlyOnceWith(
      expect.any(File),
      "Check the highlighted corner",
      "send",
    );
  });

  it("keeps Enter available in the prompt and submits the button as a draft attachment", async () => {
    const onApply = vi.fn();
    const { textarea, form } = await openReview(onApply);
    const plainEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      textarea.dispatchEvent(plainEnter);
    });
    expect(plainEnter.defaultPrevented).toBe(false);
    expect(onApply).not.toHaveBeenCalled();

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onApply).toHaveBeenCalledExactlyOnceWith(expect.any(File), "", "attach");
  });

  it("keeps the edit open if the send fails", async () => {
    const onApply = vi.fn().mockRejectedValue(new Error("Chat is offline."));
    const { textarea, onDone } = await openReview(onApply);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Chat is offline.");
    expect(onDone).not.toHaveBeenCalled();
  });
});
