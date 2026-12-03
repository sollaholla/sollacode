import { describe, expect, it, vi } from "vite-plus/test";

import {
  copyArrivingText,
  readThisDeviceClipboard,
  remotePasteSteps,
  type ClipboardEnvironment,
} from "./remoteClipboard";

/** A ClipboardItem that keeps what it was given, so a test can await the promised text. */
class FakeClipboardItem {
  readonly items: Record<string, Promise<Blob>>;
  constructor(items: Record<string, Promise<Blob>>) {
    this.items = items;
  }
}

function environment(options: {
  readonly write?: "accepts" | "refuses" | "missing";
  readonly writeText?: "accepts" | "refuses" | "missing";
  readonly readText?: () => Promise<string>;
}) {
  const written: string[] = [];
  const clipboard: NonNullable<ClipboardEnvironment["clipboard"]> = {};
  if (options.write !== "missing") {
    clipboard.write = vi.fn(async (items: ClipboardItems) => {
      const item = items[0] as unknown as FakeClipboardItem;
      // Like a browser: the write settles with the promised text.
      const blob = await item.items["text/plain"]!;
      if (options.write === "refuses") throw new Error("NotAllowedError");
      written.push(await blob.text());
    });
  }
  if (options.writeText !== "missing") {
    clipboard.writeText = vi.fn(async (text: string) => {
      if (options.writeText === "refuses") throw new Error("NotAllowedError");
      written.push(text);
    });
  }
  if (options.readText) clipboard.readText = options.readText;
  const env: ClipboardEnvironment = {
    clipboard,
    ClipboardItem: FakeClipboardItem as unknown as typeof ClipboardItem,
  };
  return { env, written };
}

describe("copyArrivingText", () => {
  it("writes text that arrives after the tap through a promised clipboard item", async () => {
    const { env, written } = environment({ write: "accepts" });
    let arrive!: (text: string) => void;
    const copying = copyArrivingText(new Promise((resolve) => (arrive = resolve)), env);
    expect(env.clipboard?.write).toHaveBeenCalledTimes(1);
    arrive("from the desktop");
    expect(await copying).toEqual({ _tag: "Copied" });
    expect(written).toEqual(["from the desktop"]);
  });

  it("leaves the clipboard alone when nothing is selected", async () => {
    const { env, written } = environment({ write: "accepts" });
    expect(await copyArrivingText(Promise.resolve(""), env)).toEqual({ _tag: "Empty" });
    expect(written).toEqual([]);
    expect(env.clipboard?.writeText).not.toHaveBeenCalled();
  });

  it("reports a failed fetch without writing", async () => {
    const { env, written } = environment({ write: "accepts" });
    expect(await copyArrivingText(Promise.resolve(null), env)).toEqual({ _tag: "Failed" });
    expect(await copyArrivingText(Promise.reject(new Error("gone")), env)).toEqual({
      _tag: "Failed",
    });
    expect(written).toEqual([]);
  });

  it("falls back to writeText, then to a fresh tap", async () => {
    const plain = environment({ write: "refuses" });
    expect(await copyArrivingText(Promise.resolve("abc"), plain.env)).toEqual({ _tag: "Copied" });
    expect(plain.written).toEqual(["abc"]);

    const strict = environment({ write: "refuses", writeText: "refuses" });
    expect(await copyArrivingText(Promise.resolve("abc"), strict.env)).toEqual({
      _tag: "NeedsTap",
      text: "abc",
    });

    const insecure = copyArrivingText(Promise.resolve("abc"), {
      clipboard: undefined,
      ClipboardItem: undefined,
    });
    expect(await insecure).toEqual({ _tag: "NeedsTap", text: "abc" });
  });
});

describe("readThisDeviceClipboard", () => {
  it("tells text, an empty clipboard, a refusal and no clipboard apart", async () => {
    const read = (readText?: () => Promise<string>) =>
      readThisDeviceClipboard(environment(readText ? { readText } : {}).env);
    expect(await read(async () => "hi")).toEqual({ _tag: "Text", text: "hi" });
    expect(await read(async () => "")).toEqual({ _tag: "Empty" });
    expect(
      await read(async () => {
        throw new Error("NotAllowedError");
      }),
    ).toEqual({ _tag: "Refused" });
    expect(await read()).toEqual({ _tag: "Unavailable" });
  });
});

describe("remotePasteSteps", () => {
  it("turns line breaks into Enter presses and splits long lines", () => {
    expect(remotePasteSteps("ab\r\ncdef\n", 3)).toEqual([
      { kind: "text", text: "ab" },
      { kind: "enter" },
      { kind: "text", text: "cde" },
      { kind: "text", text: "f" },
      { kind: "enter" },
    ]);
  });
});
