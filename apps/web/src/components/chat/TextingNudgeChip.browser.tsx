import { MessageId } from "@t3tools/contracts";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../index.css";

import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps, buildUserTimelineEntry } from "./MessagesTimeline.fixtures";

const nudge = (id: string, text: string) => {
  const entry = buildUserTimelineEntry(text);
  return {
    ...entry,
    id,
    message: { ...entry.message, id: MessageId.make(id), inputOrigin: "agent-loop" as const },
  };
};
const ON_TEXT =
  "The user turned on texting (Messages) for you. The user's note-to-self chat is on. You may text 2 people. Use agent_workspace list_chats to see the chats you may use, and send_text to text.\n\nThis is only a status update. Don't text anyone because of it.";
const OFF_TEXT =
  "The user turned off texting (Messages) for you. The agent_workspace texting actions will be refused until the user turns it back on.\n\nThis is only a status update. Don't text anyone because of it.";
const entries = [
  nudge("texting-enabled:agent-1:flip-1", ON_TEXT),
  nudge("texting-disabled:agent-1:flip-2", OFF_TEXT),
];

it("folds texting nudges into compact chips that open at phone and desktop widths", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const shots = import.meta.env.VITE_TEXTING_NUDGE_SHOTS;
  const shoot = async (name: string) => {
    if (!shots) return;
    // Colours fade when the theme flips; a picture taken midway shows neither theme.
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished),
    );
    await page.screenshot({ path: `${shots}/${name}.png` });
  };

  try {
    for (const dark of [false, true]) {
      for (const width of [320, 390, 900]) {
        await page.viewport(width, 560);
        document.documentElement.classList.toggle("dark", dark);
        container.className = "w-full bg-background p-3 text-foreground";
        root.render(
          <div key={`${width}-${dark}`} className="mx-auto flex h-[32rem] w-full flex-col">
            <MessagesTimeline
              {...buildProps()}
              resolvedTheme={dark ? "dark" : "light"}
              timelineEntries={entries}
            />
          </div>,
        );
        const name = `${width}-${dark ? "dark" : "light"}`;
        for (const label of ["Texting enabled", "Texting disabled"]) {
          const chip = page.getByRole("button", { name: label, exact: true });
          await expect.element(chip).toHaveAttribute("aria-expanded", "false");
          const rect = chip.element().getBoundingClientRect();
          expect(rect.height).toBeLessThanOrEqual(28);
          expect(rect.left).toBeGreaterThanOrEqual(0);
          expect(rect.right).toBeLessThanOrEqual(width);
        }
        expect(container.textContent).not.toContain("The user turned");
        await shoot(`collapsed-${name}`);

        // One by mouse, one by keyboard; each opens only its own text.
        await userEvent.click(page.getByRole("button", { name: "Texting enabled", exact: true }));
        await expect.poll(() => container.textContent).toContain("You may text 2 people.");
        expect(container.textContent).toContain("Don't text anyone because of it.");
        expect(container.textContent).not.toContain("The user turned off texting");
        const off = page.getByRole("button", { name: "Texting disabled", exact: true });
        (off.element() as HTMLElement).focus();
        await userEvent.keyboard("{Enter}");
        await expect.element(off).toHaveAttribute("aria-expanded", "true");
        await expect.poll(() => container.textContent).toContain("The user turned off texting");
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        await shoot(`expanded-${name}`);

        await userEvent.click(off);
        await expect.poll(() => container.textContent).not.toContain("The user turned off texting");
      }
    }
  } finally {
    document.documentElement.classList.remove("dark");
    root.unmount();
    container.remove();
  }
});
