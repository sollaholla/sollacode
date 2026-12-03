/**
 * This device's clipboard, for views of another computer (a desktop's browser
 * tab, a remote desktop). Copy brings text selected over there onto this
 * device; Paste reads this device's clipboard so it can be typed over there.
 */
import { splitTextRuns } from "@t3tools/client-runtime/preview/text-runs";

import { toastManager } from "~/components/ui/toast";

export interface ClipboardEnvironment {
  readonly clipboard: Partial<Pick<Clipboard, "write" | "writeText" | "readText">> | undefined;
  readonly ClipboardItem: typeof ClipboardItem | undefined;
}

const browserClipboard = (): ClipboardEnvironment => ({
  clipboard: typeof navigator === "undefined" ? undefined : navigator.clipboard,
  ClipboardItem: globalThis.ClipboardItem,
});

export type ArrivingCopyOutcome =
  | { readonly _tag: "Copied" }
  | { readonly _tag: "Empty" }
  /** The text came, but this browser takes it only from a fresh tap. */
  | { readonly _tag: "NeedsTap"; readonly text: string }
  /** Fetching the text failed; whoever fetched it has said why. */
  | { readonly _tag: "Failed" };

class NothingToCopy extends Error {}

/**
 * Copies text still on its way from the other computer. Call it synchronously
 * inside the tap: Safari lets a page write the clipboard only during the
 * gesture, so the write starts now with a promised item that the text fills
 * when it arrives. Nothing selected leaves the clipboard as it was.
 */
export async function copyArrivingText(
  text: Promise<string | null>,
  environment: ClipboardEnvironment = browserClipboard(),
): Promise<ArrivingCopyOutcome> {
  const { clipboard, ClipboardItem: Item } = environment;
  const settled = text.then(
    (value) => value,
    () => null,
  );
  if (clipboard?.write && Item) {
    try {
      const blob = settled.then((value) => {
        if (value === null || value.length === 0) throw new NothingToCopy();
        return new Blob([value], { type: "text/plain" });
      });
      await clipboard.write([new Item({ "text/plain": blob })]);
      return { _tag: "Copied" };
    } catch {
      // Refused, or nothing came: the text decides which, below.
    }
  }
  const value = await settled;
  if (value === null) return { _tag: "Failed" };
  if (value.length === 0) return { _tag: "Empty" };
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return { _tag: "Copied" };
    } catch {
      // Needs a gesture this await has spent.
    }
  }
  return { _tag: "NeedsTap", text: value };
}

/**
 * Copies text already in hand, from inside a tap. Plain-HTTP origins have no
 * clipboard API, so the legacy copy command stands in there.
 */
export function copyTextNow(
  value: string,
  environment: ClipboardEnvironment = browserClipboard(),
): Promise<boolean> {
  const legacyCopy = () => {
    if (typeof document === "undefined") return false;
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    try {
      return document.execCommand("copy");
    } finally {
      area.remove();
    }
  };
  const writeText = environment.clipboard?.writeText;
  if (writeText) {
    return writeText.call(environment.clipboard, value).then(
      () => true,
      () => legacyCopy(),
    );
  }
  return Promise.resolve(legacyCopy());
}

/** Says how a Copy button's copy went; `from` says where the text was ("in the desktop tab"). */
export function announceArrivingCopy(outcome: ArrivingCopyOutcome, from: string): void {
  switch (outcome._tag) {
    case "Copied":
      toastManager.add({ type: "success", title: "Copied", timeout: 2_000 });
      return;
    case "Empty":
      toastManager.add({
        type: "info",
        title: "Nothing is selected",
        description: `Select some text ${from} first.`,
      });
      return;
    case "NeedsTap": {
      const { text } = outcome;
      toastManager.add({
        type: "info",
        title: "The text is ready to copy",
        description: "This browser copies only on a tap of its own.",
        actionProps: {
          children: "Copy",
          onClick: () => {
            void copyTextNow(text).then((copied) => {
              if (!copied) toastManager.add({ type: "error", title: "Could not copy the text" });
            });
          },
        },
      });
      return;
    }
    case "Failed":
      return;
  }
}

export type ClipboardReadOutcome =
  | { readonly _tag: "Text"; readonly text: string }
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Unavailable" }
  | { readonly _tag: "Refused" };

/** This device's clipboard text, for a Paste button. */
export async function readThisDeviceClipboard(
  environment: ClipboardEnvironment = browserClipboard(),
): Promise<ClipboardReadOutcome> {
  const readText = environment.clipboard?.readText;
  if (!readText) return { _tag: "Unavailable" };
  try {
    const text = await readText.call(environment.clipboard);
    return text.length === 0 ? { _tag: "Empty" } : { _tag: "Text", text };
  } catch {
    return { _tag: "Refused" };
  }
}

/** Says why a Paste button typed nothing. */
export function announceClipboardRead(outcome: ClipboardReadOutcome): void {
  switch (outcome._tag) {
    case "Text":
      return;
    case "Empty":
      toastManager.add({ type: "info", title: "The clipboard has no text to paste" });
      return;
    case "Unavailable":
      toastManager.add({
        type: "error",
        title: "This browser will not share its clipboard here",
        description: "Open the keyboard and paste from it instead.",
      });
      return;
    case "Refused":
      toastManager.add({ type: "error", title: "Clipboard access was refused" });
      return;
  }
}

/**
 * Splits pasted text for a remote desktop: lines become Enter presses, and
 * each line goes out in pieces of at most `maxChars` UTF-16 units that never
 * split a character in two.
 */
export function remotePasteSteps(
  text: string,
  maxChars: number,
): ReadonlyArray<{ readonly kind: "text"; readonly text: string } | { readonly kind: "enter" }> {
  const steps: Array<{ kind: "text"; text: string } | { kind: "enter" }> = [];
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  lines.forEach((line, index) => {
    if (index > 0) steps.push({ kind: "enter" });
    for (const run of splitTextRuns(line, maxChars)) steps.push({ kind: "text", text: run });
  });
  return steps;
}
