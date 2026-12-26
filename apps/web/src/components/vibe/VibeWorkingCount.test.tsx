import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { describeVibeWorkingCount, VibeWorkingCount } from "./VibeWorkingCount";

const textOf = (markup: string) => markup.replace(/<[^>]*>/g, "");

describe("VibeWorkingCount", () => {
  it.each([
    [3, 2, "3 • 2"],
    [3, 0, "3"],
    [0, 2, "0 • 2"],
    [0, 0, "0"],
  ])("shows %i working and %i waiting as %s", (working, waiting, expected) => {
    const text = textOf(
      renderToStaticMarkup(<VibeWorkingCount working={working} waiting={waiting} />),
    );
    expect(text).toBe(expected);
    expect(text).not.toContain("/");
  });

  it("shows waiting in yellow unless the caller needs another color", () => {
    expect(renderToStaticMarkup(<VibeWorkingCount working={3} waiting={2} />)).toContain(
      '<span class="text-yellow-800 dark:text-yellow-300">2</span>',
    );
    expect(
      renderToStaticMarkup(
        <VibeWorkingCount working={3} waiting={2} waitingClassName="text-inherit" />,
      ),
    ).toContain('<span class="text-inherit">2</span>');
  });
});

describe("describeVibeWorkingCount", () => {
  it.each([
    [3, 2, 3, 3, "3 working, 2 waiting, 5 total. Agent slots in use: 3 of 3."],
    [3, 0, 3, 3, "3 working, 0 waiting, 3 total. Agent slots in use: 3 of 3."],
    [0, 2, 0, 3, "0 working, 2 waiting, 2 total. Agent slots in use: 0 of 3."],
    // Reviews hold slots without counting as working.
    [2, 2, 3, 3, "2 working, 2 waiting, 4 total. Agent slots in use: 3 of 3."],
    // The limit was lowered while agents were running.
    [3, 2, 3, 2, "3 working, 2 waiting, 5 total. Agent slots in use: 3 of 2."],
  ])(
    "spells out %i working, %i waiting and %i of %i slots",
    (working, waiting, slotsInUse, slotLimit, expected) => {
      expect(describeVibeWorkingCount({ working, waiting, slotsInUse, slotLimit })).toBe(expected);
    },
  );
});
