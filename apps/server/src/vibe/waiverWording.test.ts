import { describe, expect, it } from "vite-plus/test";

import { cardWaiverWording, optionWaivers, takesBackWaiver } from "./waiverWording.ts";

const read = (label: string, description = "") =>
  optionWaivers({ label, description })
    .map((waiver) => `${waiver.criterion}:${waiver.scope}`)
    .join(" ") || "refused";

describe("optionWaivers", () => {
  it.each([
    ["Keep the taps", "Waives C2.", "C2:whole"],
    ["Waive C2 (Recommended)", "", "C2:whole"],
    ["Keep the taps", "C2 is waived.", "C2:whole"],
    ["Keep both", "Waives C2 and C4.", "C2:whole C4:whole"],
    ["Keep all", "Waives C2, C3 and C4.", "C2:whole C3:whole C4:whole"],
    ["Keep the taps", "Waives the part of C2 about icon taps.", "C2:part"],
    ["Keep the taps", "Waives the part of C2 that still opens the panel.", "C2:part"],
    ["Keep the taps", "The part of C2 about icon taps is waived.", "C2:part"],
    ["Keep the taps", "Waives C2 for icon taps, not for the keyboard.", "C2:part"],
    ["Keep the taps", "Waives C2. The rest of C2 still needs evidence.", "C2:part"],
    ["Keep the taps", "Waives the part of C2 about taps. It does not waive the rest.", "C2:part"],
  ])("reads %j / %j as %s", (label, description, expected) => {
    expect(read(label, description)).toBe(expected);
  });

  it.each([
    // The card that sent the owner to a second surface: no criterion ID in the option.
    ["Keep the taps", "This waives that part of the criterion."],
    ["Keep the taps", "Accepts this for this item's second criterion."],
    ["Keep the taps", "Keeps C2 as it is."],
    ["Keep the taps", "Does not waive C2."],
    ["Keep the taps", "Don’t waive C2."],
    ["Keep the taps", "C2 is not waived."],
    ["Keep the taps", "Waives C2 if the tests pass."],
    ["Keep the taps", "Waives C2. Only if the build passes."],
    ["Keep the taps", "Waives C2 until Friday."],
    ["Keep the taps", "Waive C2 later."],
    ["Keep the taps", "Waives C2?"],
    ["Keep the taps", "Would waive C2."],
    ["Keep the taps", "Waives C2 to C4."],
    ["Keep the taps", "Fix it rather than waive C2."],
    ["Keep the taps", "The reviewer says C2 is waived."],
    ["Waive C2", "Waives nothing."],
  ])("refuses %j / %j", (label, description) => {
    expect(read(label, description)).toBe("refused");
  });

  it("accepts the wording it tells builders to use", () => {
    const [whole, part] = cardWaiverWording("C7").match(/"[^"]+"/gu)!;
    expect(read("Keep it", whole!.slice(1, -1))).toBe("C7:whole");
    expect(read("Keep it", part!.slice(1, -1).replace("…", "icon taps."))).toBe("C7:part");
  });
});

describe("takesBackWaiver", () => {
  const typed = (line: string) => line === "Skip C2 testing";
  it.each([
    ["C2 must work after all", true],
    ["Don't waive C2", true],
    ["Withdraw the waiver", true],
    ["Do not waive anything", true],
    ["Waive C2", false],
    ["Continue with C2 waived as I said", false],
    ["Skip C2 testing", false],
    ["Make the button blue", false],
    ["C4 is wrong", false],
  ])("%j -> %s", (text, expected) => {
    expect(takesBackWaiver(text, "C2", typed)).toBe(expected);
  });
});
