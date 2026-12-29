// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AppConfirmHost, chooseInApp, confirmInApp } from "./appConfirm";

const LAYOUT = {
  message: "Replace the saved layout with this one?",
  confirmLabel: "Replace",
  cancelLabel: "Keep mine",
  alternateLabel: "Save a copy",
};
const LAYOUT_CONTENT = {
  message: LAYOUT.message,
  buttons: [LAYOUT.cancelLabel, LAYOUT.alternateLabel, LAYOUT.confirmLabel],
};

let container: HTMLDivElement;
let root: Root;
/** What `getAnimations` reports. Empty, as when nothing is moving, until a test holds a fade open. */
let animations: Array<{ readonly finished: Promise<void> }>;

/**
 * happy-dom runs no transitions, so a closed dialog would leave the page at once. This keeps the
 * closing one there, as a real fade does, until the returned function ends it.
 */
function holdFade() {
  let finish!: () => void;
  const fade = { finished: new Promise<void>((resolve) => (finish = resolve)) };
  animations = [fade];
  return () =>
    act(async () => {
      animations = animations.filter((animation) => animation !== fade);
      finish();
    });
}

/** Opens a confirmation and collects its answers, so a test never waits on one that does not come. */
async function ask({
  message,
  ...labels
}: { message: string } & Parameters<typeof chooseInApp>[1]) {
  const answers: string[] = [];
  await act(async () => {
    void chooseInApp(message, labels).then((choice) => answers.push(choice));
  });
  return answers;
}

const popup = () => document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');

function content() {
  return {
    message: popup()?.querySelector('[data-slot="dialog-description"]')?.textContent,
    buttons: [...(popup()?.querySelectorAll('[data-slot="dialog-footer"] button') ?? [])].map(
      (button) => button.textContent,
    ),
  };
}

/** Also waits a frame, which is when Base UI looks for animations it has to wait for. */
function answer(input: () => void) {
  return act(async () => {
    input();
    await new Promise(requestAnimationFrame);
  });
}

function press(label: string) {
  const button = [...document.querySelectorAll("button")].find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === label,
  );
  if (!button) throw new Error(`No "${label}" button`);
  button.click();
}

const pressEscape = () =>
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  animations = [];
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => animations,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<AppConfirmHost />));
});

afterEach(async () => {
  // The open request outlives the host, so answer it before the next test mounts one.
  if (popup()?.hasAttribute("data-open")) await answer(() => press("Close"));
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});

it("distinguishes combine, skip, and cancellation without changing boolean confirmations", async () => {
  for (const [label, expected] of [
    ["Combine and start", "confirm"],
    ["Skip backlog and start", "alternate"],
    ["Cancel", "cancel"],
  ] as const) {
    const answers = await ask({
      message: "3 overdue tasks",
      confirmLabel: "Combine and start",
      alternateLabel: "Skip backlog and start",
    });
    await answer(() => press(label));
    expect(answers).toEqual([expected]);
  }
  let confirmation!: Promise<boolean>;
  await act(async () => {
    confirmation = confirmInApp("Continue?");
  });
  await answer(() => press("Cancel"));
  expect(await confirmation).toBe(false);
});

describe("while the dialog fades out", () => {
  it.each([
    { by: "Cancel", input: () => press(LAYOUT.cancelLabel), choice: "cancel" },
    { by: "the confirm button", input: () => press(LAYOUT.confirmLabel), choice: "confirm" },
    { by: "the third button", input: () => press(LAYOUT.alternateLabel), choice: "alternate" },
    { by: "Escape", input: pressEscape, choice: "cancel" },
    { by: "the corner close button", input: () => press("Close"), choice: "cancel" },
  ])("answers at once and keeps its text when closed by $by", async ({ input, choice }) => {
    const answers = await ask(LAYOUT);
    expect(content()).toEqual(LAYOUT_CONTENT);

    const endFade = holdFade();
    await answer(input);
    expect(popup()?.hasAttribute("data-closed")).toBe(true);
    expect(answers).toEqual([choice]);
    expect(content()).toEqual(LAYOUT_CONTENT);

    await endFade();
    expect(popup()).toBeNull();
    expect(answers).toEqual([choice]);
  });

  it("ignores a second answer", async () => {
    const answers = await ask(LAYOUT);
    const endFade = holdFade();
    await answer(() => press(LAYOUT.cancelLabel));
    await answer(() => press(LAYOUT.confirmLabel));
    await answer(() => press(LAYOUT.alternateLabel));
    await answer(() => press("Close"));
    expect(answers).toEqual(["cancel"]);
    expect(content()).toEqual(LAYOUT_CONTENT);
    await endFade();
    expect(popup()).toBeNull();
  });

  it("shows a new confirmation's own text and leaves it open when the old fade ends", async () => {
    const first = await ask(LAYOUT);
    const endFade = holdFade();
    await answer(() => press(LAYOUT.confirmLabel));

    const second = await ask({ message: "Delete the old layout?", confirmLabel: "Delete" });
    const secondContent = { message: "Delete the old layout?", buttons: ["Cancel", "Delete"] };
    expect(content()).toEqual(secondContent);

    await endFade();
    expect(popup()?.hasAttribute("data-open")).toBe(true);
    expect(content()).toEqual(secondContent);
    expect(second).toEqual([]);

    await answer(() => press("Delete"));
    expect(first).toEqual(["confirm"]);
    expect(second).toEqual(["confirm"]);
  });
});

it("cancels an unanswered confirmation when another replaces it", async () => {
  const first = await ask(LAYOUT);
  const second = await ask({ message: "Delete the old layout?", confirmLabel: "Delete" });
  expect(first).toEqual(["cancel"]);
  expect(second).toEqual([]);
  expect(content()).toEqual({ message: "Delete the old layout?", buttons: ["Cancel", "Delete"] });
});
