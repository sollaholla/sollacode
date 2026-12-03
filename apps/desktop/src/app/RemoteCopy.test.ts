import type { DesktopRemoteControlInput } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { REMOTE_COPY_WAIT_MS, copyHostSelection, type RemoteCopyHost } from "./RemoteCopy.ts";

type Key = Extract<DesktopRemoteControlInput["input"], { readonly type: "key" }>;

/** A host whose clipboard takes `copied` once the shortcut's letter goes down. */
function fakeHost(options: {
  readonly platform: NodeJS.Platform;
  readonly clipboard?: string;
  readonly copied?: string;
  /** Polls before the copy lands, as an app copying slowly would. */
  readonly landsAfterPolls?: number;
  readonly blocked?: boolean;
  readonly throwOn?: string;
}) {
  const keys: string[] = [];
  let clipboard = options.clipboard ?? "old";
  let copyQueued = false;
  let polls = 0;
  let slept = 0;
  const host: RemoteCopyHost = {
    platform: options.platform,
    send: async (input) => {
      const key = input as Key;
      keys.push(`${key.action} ${key.code}`);
      if (options.throwOn === `${key.action} ${key.code}`) throw new Error("helper died");
      if (options.blocked) return { delivered: false, blocked: "secure-desktop" };
      if (key.action === "down" && key.code !== "MetaLeft" && key.code !== "ControlLeft") {
        copyQueued = options.copied !== undefined;
      }
      return { delivered: true };
    },
    readClipboard: () => {
      if (copyQueued && polls >= (options.landsAfterPolls ?? 0)) clipboard = options.copied!;
      return clipboard;
    },
    sleep: async (ms) => {
      polls += 1;
      slept += ms;
    },
  };
  return { host, keys, slept: () => slept };
}

describe("copyHostSelection", () => {
  it("presses Command+C on a Mac and returns what it copied", async () => {
    const { host, keys } = fakeHost({ platform: "darwin", copied: "hello", landsAfterPolls: 2 });
    expect(await copyHostSelection(host, 100)).toEqual({ copied: true, text: "hello" });
    expect(keys).toEqual(["down MetaLeft", "down KeyC", "up KeyC", "up MetaLeft"]);
  });

  it("presses Ctrl+Insert elsewhere, so a terminal is not interrupted", async () => {
    const { host, keys } = fakeHost({ platform: "win32", copied: "dir" });
    expect(await copyHostSelection(host, 100)).toEqual({ copied: true, text: "dir" });
    expect(keys).toEqual(["down ControlLeft", "down Insert", "up Insert", "up ControlLeft"]);
  });

  it("reports nothing copied, not the old clipboard, when nothing was selected", async () => {
    const { host, slept } = fakeHost({ platform: "darwin", clipboard: "a saved password" });
    expect(await copyHostSelection(host, 100)).toEqual({ copied: false, text: "" });
    expect(slept()).toBe(REMOTE_COPY_WAIT_MS);
  });

  it("caps the text without splitting a character", async () => {
    const { host } = fakeHost({ platform: "darwin", copied: "ab😀" });
    expect(await copyHostSelection(host, 3)).toEqual({ copied: true, text: "ab" });
  });

  it("says when the host refuses input, and still lets go of the modifier", async () => {
    const { host, keys } = fakeHost({ platform: "win32", blocked: true });
    expect(await copyHostSelection(host, 100)).toEqual({
      copied: false,
      text: "",
      blocked: "secure-desktop",
    });
    expect(keys).toEqual(["down ControlLeft", "up ControlLeft"]);
  });

  it("releases the keys when a press fails part-way", async () => {
    const { host, keys } = fakeHost({ platform: "darwin", throwOn: "down KeyC" });
    await expect(copyHostSelection(host, 100)).rejects.toThrow("helper died");
    expect(keys).toEqual(["down MetaLeft", "down KeyC", "up KeyC", "up MetaLeft"]);
  });
});
