import "../../index.css";

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppConfirmHost, chooseInApp } from "./appConfirm";

const MESSAGE =
  "Replace the saved layout with this one? The panels you arranged for Acme Studio move back to where they were, and the notes pinned to them are removed.";
const LABELS = { confirmLabel: "Replace", cancelLabel: "Keep mine", alternateLabel: "Save a copy" };

const popup = () => document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');

const nextFrame = () => new Promise(requestAnimationFrame);

/** Everything about the dialog that has to hold still. The fade scales it, so no `getBoundingClientRect`. */
function look(element: HTMLElement) {
  return {
    message: element.querySelector('[data-slot="dialog-description"]')?.textContent,
    buttons: [...element.querySelectorAll('[data-slot="dialog-footer"] button')].map(
      (button) => button.textContent,
    ),
    width: element.offsetWidth,
    height: element.offsetHeight,
  };
}

/** The dialog once it is fully open. */
async function openedPopup() {
  await expect
    .poll(() => popup()?.matches("[data-open]:not([data-starting-style])") ?? false)
    .toBe(true);
  const element = popup()!;
  // Opening again during a fade aborts that animation and starts another, so look until none is left.
  while (element.getAnimations().length > 0) {
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  }
  return element;
}

/** Records the dialog in every painted frame until it leaves the page. */
async function recordUntilGone() {
  const frames: Array<ReturnType<typeof look> & { readonly fading: boolean }> = [];
  const deadline = performance.now() + 10_000;
  for (let element = popup(); element; element = popup()) {
    if (performance.now() > deadline) throw new Error("The dialog never left the page");
    frames.push({ ...look(element), fading: element.hasAttribute("data-ending-style") });
    await nextFrame();
  }
  return frames;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // Without a mounted host a confirmation answers itself, so mount it before a test asks.
  flushSync(() => root.render(<AppConfirmHost />));
});

afterEach(() => {
  root.unmount();
  container.remove();
  document.documentElement.classList.remove("dark");
});

const pressButton = (name: string) => () =>
  userEvent.click(page.getByRole("button", { name, exact: true }));

const answers = [
  { by: "Cancel", input: pressButton(LABELS.cancelLabel), choice: "cancel" },
  { by: "Escape", input: () => userEvent.keyboard("{Escape}"), choice: "cancel" },
  { by: "the third button", input: pressButton(LABELS.alternateLabel), choice: "alternate" },
  { by: "the confirm button", input: pressButton(LABELS.confirmLabel), choice: "confirm" },
] as const;
const confirm = answers[3];

it.each([
  ...answers.map((answer) => ({ width: 430, theme: "dark", ...answer })),
  { width: 430, theme: "light", ...confirm },
  { width: 320, theme: "light", ...confirm },
  { width: 320, theme: "dark", ...confirm },
  { width: 1280, theme: "light", ...confirm },
  { width: 1280, theme: "dark", ...confirm },
])(
  "keeps its text and size in every closing frame at $width px, $theme, closed by $by",
  async ({ width, theme, input, choice }) => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    await page.viewport(width, 800);

    const choices: string[] = [];
    void chooseInApp(MESSAGE, LABELS).then((made) => choices.push(made));
    const open = look(await openedPopup());
    expect(open).toMatchObject({
      message: MESSAGE,
      buttons: [LABELS.cancelLabel, LABELS.alternateLabel, LABELS.confirmLabel],
    });

    const recording = recordUntilGone();
    await input();
    const frames = await recording;

    expect(choices).toEqual([choice]);
    // The fade lasts 200 ms. A handful of frames is enough to know it was seen, even on a slow machine.
    expect(frames.filter((frame) => frame.fading).length).toBeGreaterThanOrEqual(4);
    for (const { fading, ...frame } of frames) expect(frame, `fading: ${fading}`).toEqual(open);
  },
);

it("shows only the new text when another confirmation opens during the fade", async () => {
  await page.viewport(430, 800);
  let reopened: HTMLElement | null = null;
  let second: Promise<string> | undefined;
  // Asks from the first answer, so a slow key press cannot miss the fade.
  const first = chooseInApp(MESSAGE, LABELS).then(async (choice) => {
    while (!popup()?.hasAttribute("data-ending-style")) await nextFrame();
    await nextFrame();
    reopened = popup();
    second = chooseInApp("Delete the old layout?", { confirmLabel: "Delete" });
    return choice;
  });
  const element = await openedPopup();
  const oldText = { message: MESSAGE, buttons: look(element).buttons };
  const newText = { message: "Delete the old layout?", buttons: ["Cancel", "Delete"] };

  const recording = recordUntilGone();
  await userEvent.keyboard("{Escape}");
  expect(await first).toBe("cancel");
  expect(reopened).toBe(element);

  // The same dialog turns around and stays open, now with the second question.
  expect(await openedPopup()).toBe(element);
  expect(element.hasAttribute("data-open")).toBe(true);
  await pressButton("Delete")();
  expect(await second).toBe("confirm");

  const texts = (await recording).map(({ message, buttons }) => ({ message, buttons }));
  const change = texts.findIndex(({ message }) => message === newText.message);
  expect(change).toBeGreaterThan(0);
  for (const text of texts.slice(0, change)) expect(text).toEqual(oldText);
  for (const text of texts.slice(change)) expect(text).toEqual(newText);
});
