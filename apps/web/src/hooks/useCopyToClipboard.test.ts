import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  canWriteTextToClipboard,
  ClipboardApiUnavailableError,
  ClipboardReadError,
  ClipboardWriteError,
  readTextFromClipboard,
  writeTextToClipboard,
} from "./useCopyToClipboard";

describe("writeTextToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports unavailable clipboard support with structural context", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});

    const error = await writeTextToClipboard("plan contents", "plan").then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ClipboardApiUnavailableError);
    expect(error).toMatchObject({
      target: "plan",
    });
    expect((error as Error).message).not.toContain("plan contents");
  });

  it("preserves the exact clipboard failure without exposing copied contents", async () => {
    const cause = new Error("browser clipboard failure");
    const writeText = vi.fn().mockRejectedValue(cause);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const error = await writeTextToClipboard("secret clipboard contents", "error-message").then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(writeText).toHaveBeenCalledWith("secret clipboard contents");
    expect(error).toBeInstanceOf(ClipboardWriteError);
    expect(error).toMatchObject({
      target: "error-message",
      cause,
    });
    expect((error as Error).message).not.toContain("secret clipboard contents");
  });

  it("keeps empty values as a no-op when clipboard support is available", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await expect(writeTextToClipboard("", "plan")).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("falls back to document.execCommand('copy') on plain HTTP when navigator.clipboard is unavailable", async () => {
    const removed = vi.fn();
    const focused = vi.fn();
    const selected = vi.fn();
    const setSelectionRange = vi.fn();
    const appended: unknown[] = [];
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: focused,
      select: selected,
      setSelectionRange,
      remove: removed,
    };
    const execCommand = vi.fn().mockReturnValue(true);

    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", {
      activeElement: null,
      body: { append: (el: unknown) => appended.push(el) },
      createElement: vi.fn().mockReturnValue(fakeTextarea),
      execCommand,
    });

    await expect(writeTextToClipboard("plain-http text", "code block")).resolves.toBe(true);
    expect(appended).toEqual([fakeTextarea]);
    expect(fakeTextarea.value).toBe("plain-http text");
    expect(focused).toHaveBeenCalledWith({ preventScroll: true });
    expect(selected).toHaveBeenCalled();
    expect(setSelectionRange).toHaveBeenCalledWith(0, "plain-http text".length);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(removed).toHaveBeenCalled();
  });

  it("falls back to document.execCommand('copy') when navigator.clipboard.writeText rejects", async () => {
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: vi.fn(),
    };
    const execCommand = vi.fn().mockReturnValue(true);

    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    vi.stubGlobal("document", {
      activeElement: null,
      body: { append: vi.fn() },
      createElement: vi.fn().mockReturnValue(fakeTextarea),
      execCommand,
    });

    await expect(writeTextToClipboard("fallback text", "table")).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(fakeTextarea.remove).toHaveBeenCalled();
  });

  it("reports clipboard write capability on plain HTTP when execCommand('copy') is available", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", undefined);
    expect(canWriteTextToClipboard()).toBe(false);

    vi.stubGlobal("document", {
      body: {},
      createElement: vi.fn(),
      execCommand: vi.fn(),
    });
    expect(canWriteTextToClipboard()).toBe(true);
  });
});

describe("readTextFromClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects cleanly instead of throwing synchronously when navigator.clipboard is unavailable", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});

    const error = await readTextFromClipboard("terminal paste").then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(ClipboardApiUnavailableError);
    expect(error).toMatchObject({ target: "terminal paste", operation: "read" });
    expect((error as Error).message).toContain("while reading terminal paste");
  });

  it("wraps clipboard read failures in ClipboardReadError", async () => {
    const cause = new Error("permission denied");
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {
      clipboard: { readText: vi.fn().mockRejectedValue(cause) },
    });

    const error = await readTextFromClipboard("terminal paste").then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(ClipboardReadError);
    expect(error).toMatchObject({ target: "terminal paste", cause });
  });
});
