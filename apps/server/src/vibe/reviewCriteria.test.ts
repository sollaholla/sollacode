import { describe, expect, it } from "vite-plus/test";
import { reviewCriteria } from "./reviewCriteria.ts";

const section = (...lines: ReadonlyArray<string>) =>
  ["## Acceptance criteria", ...lines].join("\n");
/** Each criterion as "ID text", with its kind in front when it is not standard. */
const read = (
  description: string,
  extra: { lineNumberedCriteria?: boolean; title?: string } = {},
) =>
  reviewCriteria({ title: "Drafts", description, ...extra }).map(({ id, text, required }) =>
    required === "standard" ? `${id} ${text}` : `${required}: ${id} ${text}`,
  );

const reported = section(
  "From this ticket:",
  "- C2: Save works",
  "- C1: Load works",
  "  even when offline",
  "",
  "From the long scans:",
  "1. C3: Scan ends",
  "The page must also print.",
);

describe("criteria in an acceptance section", () => {
  it("reads the reported brief as four criteria", () => {
    expect(read(reported)).toEqual([
      "C1 From this ticket / C2: Save works",
      "C2 From this ticket / C1: Load works even when offline",
      "C3 From the long scans / C3: Scan ends",
      "C4 The page must also print.",
    ]);
  });

  it("keeps one criterion per line for a ticket from before these rules", () => {
    expect(read(reported, { lineNumberedCriteria: true })).toEqual([
      "C1 From this ticket:",
      "C2 C2: Save works",
      "C3 C1: Load works",
      "C4 even when offline",
      "C5 From the long scans:",
      "C6 C3: Scan ends",
      "C7 The page must also print.",
    ]);
    // Its kinds stay as they were too, so no earlier review check changes meaning.
    expect(read(section("- C1: [owner] Looks right"), { lineNumberedCriteria: true })).toEqual([
      "C1 C1: [owner] Looks right",
    ]);
  });

  it("uses the numbers of twenty criteria shuffled over four lists", () => {
    const lists = [
      ["From this ticket", [19, 3, 11, 7, 1]],
      ["From the long scans", [17, 2, 20, 5, 13]],
      ["From the review", [4, 16, 8, 10, 12]],
      ["From support", [6, 18, 9, 15, 14]],
    ] as const;
    const brief = section(
      ...lists.flatMap(([label, ids]) => [
        `${label}:`,
        "",
        ...ids.map((id) => `- C${id}: Outcome ${id}`),
        "",
      ]),
    );
    expect(read(brief)).toEqual(
      lists.flatMap(([label, ids]) => ids.map((id) => `C${id} ${label} / Outcome ${id}`)),
    );
  });

  it.each([
    ["missing", ["- C2: Save", "- Load", "- C5: Print"]],
    ["repeated", ["- C2: Save", "- C2: Load", "- C5: Print"]],
    ["on sub-items' parents only", ["- C2: Save", "  - Load", "- C5: Print"]],
  ])("numbers everything by position when a number is %s", (_, lines) => {
    expect(reviewCriteria({ title: "Drafts", description: section(...lines) })).toEqual(
      lines.map((line, index) => ({
        id: `C${index + 1}`,
        text: line.trim().slice(2),
        required: "standard",
      })),
    );
  });

  it("checks every number before cutting a very long list", () => {
    const many = Array.from({ length: 300 }, (_, index) => `- C${999 - index}: Outcome`);
    const ids = (lines: string[]) =>
      reviewCriteria({ title: "Drafts", description: section(...lines) }).map(({ id }) => id);
    expect(ids(many)).toHaveLength(256);
    expect(ids(many)[0]).toBe("C999");
    expect(ids([...many, "- Unnumbered"])[0]).toBe("C1");
  });
});

describe("a criterion's own number", () => {
  it.each([
    ["C2: Save", "C2 Save"],
    ["C2:Save", "C2 Save"],
    ["C2. Save", "C2 Save"],
    ["C2) Save", "C2 Save"],
    ["C2 - Save", "C2 Save"],
    ["C2 – Save", "C2 Save"],
    ["[C2] Save", "C2 Save"],
    ["(C2) Save", "C2 Save"],
    ["**C2:** Save", "C2 Save"],
    ["**C2**: Save", "C2 Save"],
    ["**C2** Save", "C2 Save"],
    ["**C2: Save** now", "C2 **Save** now"],
    ["C999: Save", "C999 Save"],
    // Markers count on either side of the number.
    ["C2 [execution] Save", "execution: C2 [execution] Save"],
    ["[owner] C2: Save", "owner: C2 [owner] Save"],
    ["C2: [owner] Save", "owner: C2 [owner] Save"],
    ["C2: [inspection] Save", "inspection: C2 [inspection] Save"],
    ["**C2:** [owner-attested] Save", "owner: C2 [owner-attested] Save"],
    ["**C2: [owner] Save** now", "owner: C2 [owner] **Save** now"],
    ["[execution] C2: [owner] Save", "owner: C2 [execution] [owner] Save"],
  ])("reads %s", (line, expected) => {
    expect(read(section(`- ${line}`))).toEqual([expected]);
  });

  it.each([
    "C2-level cache",
    "C4 diagrams render",
    "C1.5 loads",
    "C2, C3 pass",
    "C2/C3: Save",
    "C2 - C4 pass",
    "**C2** and **C3** pass",
    "C0: Save",
    "C01: Save",
    "C1000: Save",
    "C2:",
  ])("finds none in %s", (line) => {
    expect(read(section(`- ${line}`))).toEqual([`C1 ${line}`]);
  });

  it("reads the marker behind a number even when positions are used", () => {
    expect(read(section("- C2: [owner] Looks right", "- Saves"))).toEqual([
      "owner: C1 C2: [owner] Looks right",
      "C2 Saves",
    ]);
  });
});

describe("lead-in lines", () => {
  it("nests them under headings and ends them at the next plain line, heading or lead-in", () => {
    expect(
      read(
        section(
          "### Phone",
          "**From this ticket:**",
          "- Save",
          "- Load",
          "Print works",
          "- Share",
          "**From support**:",
          "- Undo",
          "### Desktop",
          "- Redo",
        ),
      ),
    ).toEqual([
      "C1 Phone / From this ticket / Save",
      "C2 Phone / From this ticket / Load",
      "C3 Phone / Print works",
      "C4 Phone / Share",
      "C5 Phone / From support / Undo",
      "C6 Desktop / Redo",
    ]);
  });

  it("lets a list item lead only the items nested in it", () => {
    expect(
      read(section("- Works with:", "\t- Safari", "\t- Chrome", "- Saves:", "- Loads")),
    ).toEqual(["C1 Works with / Safari", "C2 Works with / Chrome", "C3 Saves:", "C4 Loads"]);
    expect(
      read(section("- Saves.", "  On phones:", "  - Offline", "  On tablets:", "  - Online")),
    ).toEqual([
      "C1 Saves. On phones: On tablets:",
      "C2 On phones / Offline",
      "C3 On tablets / Online",
    ]);
    // What follows a label's list belongs to no criterion yet, so it becomes one.
    expect(read(section("- Works with:", "  - Safari", "  and saves offline"))).toEqual([
      "C1 Works with / Safari",
      "C2 and saves offline",
    ]);
  });

  it("keeps a line that asks for something itself, or has no list to label", () => {
    expect(
      read(
        section(
          "[owner] Check these:",
          "- Icons",
          "- C7: Works in:",
          "  - Safari",
          "Empty list:",
          "- [ ]",
          "Example:",
          "```",
          "- not a criterion",
          "```",
          "- Prints",
          "At the end:",
        ),
      ),
    ).toEqual([
      "owner: C1 [owner] Check these:",
      "C2 Icons",
      "C3 C7: Works in:",
      "C4 Safari",
      "C5 Empty list:",
      "C6 Example:",
      "C7 Prints",
      "C8 At the end:",
    ]);
  });
});

describe("lines that continue a list item", () => {
  it("joins indented lines to the item they belong to, also after a blank line", () => {
    expect(
      read(
        section(
          "- Saves",
          "  while offline",
          "",
          "\tand online",
          "  - Shows a note",
          "    in the header",
          "  for every draft",
          "- Loads",
          "at once",
          "Prints",
          "  in color",
        ),
      ),
    ).toEqual([
      "C1 Saves while offline and online for every draft",
      "C2 Shows a note in the header",
      "C3 Loads",
      "C4 at once",
      "C5 Prints",
      "C6 in color",
    ]);
  });

  it("never hides a marked or numbered line inside another item", () => {
    expect(read(section("- C1: Saves", "  [owner] C3: Looks", "  right", "  C2: Loads"))).toEqual([
      "C1 Saves",
      "owner: C3 [owner] Looks right",
      "C2 Loads",
    ]);
  });
});

describe("briefs without an acceptance section", () => {
  it("still have one criterion per line, whatever the lines look like", () => {
    const lines = ["Drafts must:", "- save", "  while offline", "- [owner] look right"];
    expect(read(lines.join("\n"))).toEqual([
      "C1 Drafts must:",
      "C2 save",
      "C3 while offline",
      "owner: C4 [owner] look right",
    ]);
  });

  it("read numbers and the markers behind them the same way", () => {
    expect(read("- C2: Saves\n- C1: [owner] Looks right")).toEqual([
      "C2 Saves",
      "owner: C1 [owner] Looks right",
    ]);
  });

  it("never number the title that stands in for a long or empty brief", () => {
    expect(read("", { title: "C7: Fix drafts" })).toEqual(["C1 C7: Fix drafts"]);
    const long = `${"Background\n".repeat(40)}- C9: [owner] Looks right`;
    expect(read(long, { title: "Fix drafts" })).toEqual([
      "C1 Fix drafts",
      "owner: C2 C9: [owner] Looks right",
    ]);
  });
});

describe("a ticket from before these rules", () => {
  it.each([
    [
      "nested and repeated sections",
      "# Acceptance\n## Phone ##\n- [ ] Saves\n### [execution] Deep\n- Loads\n# Notes\nContext\n# Acceptance criteria\n1. Prints",
      ["C1 Phone / Saves", "execution: C2 Phone / [execution] Deep / Loads", "C3 Prints"],
    ],
    [
      "an inline criterion",
      "Context\n## Acceptance: C4: [owner] Saves\n- Loads",
      ["C1 C4: [owner] Saves"],
    ],
    [
      "code blocks and empty items",
      "## Acceptance\nExample:\n```\n- skipped\n```\n- [ ]\n-\n- [x] [owner] Looks right\n  on the phone",
      ["C1 Example:", "owner: C2 [owner] Looks right", "C3 on the phone"],
    ],
    ["no section", "Must:\n- C2: Save\n  offline", ["C1 Must:", "C2 C2: Save", "C3 offline"]],
    [
      "a long brief",
      `${"Background\n".repeat(40)}- [owner] Looks right\n- C2: [owner] Saves`,
      ["C1 Drafts", "owner: C2 [owner] Looks right"],
    ],
    ["an empty brief", "", ["C1 Drafts"]],
  ])("keeps its exact criteria for %s", (_, description, expected) => {
    expect(read(description, { lineNumberedCriteria: true })).toEqual(expected);
  });
});

it("gives familiar forms the same count and kinds as before", () => {
  for (const description of [
    section("- Saves", "- [execution] Loads", "- [inspection] Reads", "- [owner] Looks right"),
    section("### Phone", "- Saves", "### [execution] Desktop", "- Loads"),
    `${section("- Saves")}\n## Notes\n- Context\n${section("- [owner-attested] Loads")}`,
    "## Acceptance: [execution] Saves",
    section("Saves", "", "[inspection] Loads", "* [x] Prints"),
    section("- C1: [execution] Saves", "- C2: Loads"),
    "Saves\nLoads\n\n- [owner] Looks right",
    "",
  ]) {
    const kinds = (lineNumberedCriteria: boolean) =>
      reviewCriteria({ title: "Drafts", description, lineNumberedCriteria }).map(
        ({ id, required }) => `${id} ${required}`,
      );
    expect(kinds(false)).toEqual(kinds(true));
  }
});
