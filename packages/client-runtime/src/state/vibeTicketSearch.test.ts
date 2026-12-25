import type { VibeItemId, VibeTag } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  searchVibeTickets,
  VIBE_TICKET_SEARCH_MAX_LENGTH,
  type VibeSearchableTicket,
} from "./vibeTicketSearch.ts";

function ticket(
  itemId: string,
  title: string,
  rest: Partial<Omit<VibeSearchableTicket, "itemId" | "title" | "tags">> & {
    readonly tags?: ReadonlyArray<string>;
  } = {},
): VibeSearchableTicket {
  return {
    description: "",
    itemType: null,
    priority: null,
    ...rest,
    tags: (rest.tags ?? []) as ReadonlyArray<VibeTag>,
    itemId: itemId as VibeItemId,
    title,
  };
}

/** The ids found, best first. */
function find(tickets: ReadonlyArray<VibeSearchableTicket>, query: string) {
  const matches = searchVibeTickets(tickets, query);
  return matches && [...matches.keys()];
}

/** The highlighted parts of the title of the only ticket. */
function highlighted(title: string, query: string) {
  const match = searchVibeTickets([ticket("only", title)], query)?.get("only" as VibeItemId);
  return match?.titleRanges.map(({ start, end }) => title.slice(start, end));
}

describe("searchVibeTickets", () => {
  it("has nothing to search for in an empty query, spaces or bare punctuation", () => {
    for (const query of ["", "   ", "#", "—"]) {
      expect(searchVibeTickets([ticket("a", "Add login")], query)).toBeNull();
    }
    expect(find([], "login")).toEqual([]);
    expect(find([ticket("a", "Add login")], "zebra")).toEqual([]);
  });

  it("ranks exact, prefix and word matches in titles over tags, fuzzy matches and descriptions", () => {
    const tickets = [
      ticket("description-inside", "Tidy the header", { description: "Uses the researcher." }),
      ticket("description", "Polish the board", { description: "Add search to it." }),
      ticket("typo", "Fix the saerch box"),
      ticket("inside", "Speed up research"),
      ticket("tag", "Rework the box", { tags: ["search"] }),
      ticket("word-start", "Faster searching"),
      ticket("word", "Per-lane search"),
      ticket("prefix", "Search every lane"),
      ticket("exact", "Search"),
    ];
    const expected = [
      "exact",
      "prefix",
      "word",
      "word-start",
      "tag",
      "inside",
      "typo",
      "description",
      "description-inside",
    ];
    expect(find(tickets, "search")).toEqual(expected);
    expect(find(tickets.toReversed(), "  SEARCH ")).toEqual(expected);
  });

  it("keeps lane order between equal matches, and numbers the results", () => {
    const tickets = ["c", "a", "b"].map((id) => ticket(id, "Fix login"));
    const matches = searchVibeTickets(tickets, "login")!;
    expect([...matches].map(([id, { rank }]) => [id, rank])).toEqual([
      ["c", 0],
      ["a", 1],
      ["b", 2],
    ]);
  });

  it("needs every word, in any order and any field, and puts the phrase as typed first", () => {
    const tickets = [
      ticket("spread", "Lane colors", { description: "Search uses them too." }),
      ticket("swapped", "Search in one lane"),
      ticket("phrase", "Vibe: lane-search on phones"),
      ticket("half", "Lane colors"),
    ];
    expect(find(tickets, "lane search")).toEqual(["phrase", "swapped", "spread"]);
    expect(find(tickets, "search lane")).toEqual(["swapped", "phrase", "spread"]);
  });

  it("forgives typos, dropped letters and missed spaces", () => {
    const title = "Search the keyboard queue in dark mode";
    for (const query of [
      "serach", // swapped
      "seach", // missing
      "searrch", // doubled
      "sesrch", // wrong
      "esarch", // swapped at the start
      "srch",
      "kbd",
      "qeue",
      "keybaord sarch",
      "keyvo", // a typo in a word that is still being typed
      "darkmode",
    ]) {
      expect(find([ticket("only", title)], query), query).toEqual(["only"]);
    }
    for (const query of ["sxxrch", "drk", "que", "zearch", "stq", "modedark"]) {
      const expected = query === "drk" || query === "que" ? ["only"] : [];
      expect(find([ticket("only", title)], query), query).toEqual(expected);
    }
  });

  it("does not call short or long words similar because a few letters fit", () => {
    const tickets = [ticket("a", "Internationalization settings"), ticket("b", "Build the suite")];
    expect(find(tickets, "itn")).toEqual([]);
    expect(find(tickets, "ui")).toEqual([]);
    expect(find(tickets, "t")).toEqual(["b"]);
  });

  it("finds tags, types, priorities, and the names a board gives them", () => {
    const tickets = [
      ticket("bug", "Rows overlap", { itemType: "bug", priority: "high" }),
      ticket("tagged", "Rows are slow", { itemType: "perf", tags: ["mobile", "release train"] }),
    ];
    expect(find(tickets, "bug")).toEqual(["bug"]);
    expect(find(tickets, "high rows")).toEqual(["bug"]);
    expect(find(tickets, "#mobile")).toEqual(["tagged"]);
    expect(find(tickets, "moblie")).toEqual(["tagged"]);
    expect(find(tickets, "train")).toEqual(["tagged"]);
    expect(find(tickets, "speed")).toEqual([]);
    const styles = { "type:perf": { label: "Speed" as VibeTag } };
    expect([...searchVibeTickets(tickets, "speed", styles)!.keys()]).toEqual(["tagged"]);
    expect([...searchVibeTickets(tickets, "perf", styles)!.keys()]).toEqual(["tagged"]);
  });

  it("puts a tag above a title that only has its letters inside a word", () => {
    const tickets = [
      ticket("title", "Tidy the capitals"),
      ticket("tag", "Rename", { tags: ["api"] }),
    ];
    expect(find(tickets, "api")).toEqual(["tag", "title"]);
  });

  it("finds a ticket by its short or whole id, but not by letters inside it", () => {
    const id = "18ea5b02-77c1-4d2e-9f00-3b1c5d7e9a11";
    const tickets = [ticket("0a18ea5b-0000-4000-8000-000000000000", "Other"), ticket(id, "Mine")];
    expect(find(tickets, "18ea5b02")).toEqual([id]);
    expect(find(tickets, id.toUpperCase())).toEqual([id]);
    expect(find(tickets, "18ea")).toEqual([id]);
    expect(find(tickets, "18e")).toEqual([]);
  });

  it("looks for a typo in descriptions only when no ticket has the word as typed", () => {
    const described = ticket("described", "Notes", { description: "The **keyboard** covers it." });
    expect(find([described], "keybaord")).toEqual(["described"]);
    // Letters in order are not enough in a long text.
    expect(find([described], "kbd")).toEqual([]);
    // The rest of a very long one is only searched for words as typed.
    const long = ticket("long", "Notes", { description: `${"word ".repeat(3_000)} keyboard` });
    expect(find([long], "keyboard")).toEqual(["long"]);
    expect(find([long], "keybaord")).toEqual([]);
    const asTyped = ticket("as-typed", "Rename keybaord");
    expect(find([described, asTyped], "keybaord")).toEqual(["as-typed"]);
  });

  it("highlights what matched in the title", () => {
    expect(highlighted("Vibe · Per-lane fuzzy search", "per lane")).toEqual(["Per-lane"]);
    expect(highlighted("Per-lane fuzzy search", "search fuzzy")).toEqual(["fuzzy", "search"]);
    expect(highlighted("Per-lane fuzzy search", "serach")).toEqual(["search"]);
    expect(highlighted("Use dark mode", "darkmode")).toEqual(["dark mode"]);
    expect(highlighted("Faster research", "search sear")).toEqual(["search"]);
    // Lowercasing İ adds a character, and emoji take two. Neither may shift the highlight.
    expect(highlighted("İİ 🚀 Launch", "launch")).toEqual(["Launch"]);
    const other = searchVibeTickets(
      [ticket("a", "Other title", { description: "launch" })],
      "launch",
    );
    expect(other?.get("a" as VibeItemId)?.titleRanges).toEqual([]);
  });

  it("matches letters outside English", () => {
    expect(find([ticket("a", "Größe ändern"), ticket("b", "検索 を直す")], "ändern")).toEqual([
      "a",
    ]);
    expect(find([ticket("b", "検索 を直す")], "検索")).toEqual(["b"]);
  });

  it("searches a ticket without tags", () => {
    const { tags: _, ...untagged } = ticket("a", "Add login");
    expect(find([untagged], "login")).toEqual(["a"]);
    expect(find([untagged], "mobile")).toEqual([]);
  });

  it("reads a changed ticket again, and ignores what is typed past the limit", () => {
    const before = ticket("a", "Add login");
    expect(find([before], "logout")).toEqual([]);
    expect(find([{ ...before, title: "Add logout" }], "logout")).toEqual(["a"]);
    const longest = `login${" ".repeat(VIBE_TICKET_SEARCH_MAX_LENGTH)}zebra`;
    expect(find([before], longest)).toEqual(["a"]);
  });
});
