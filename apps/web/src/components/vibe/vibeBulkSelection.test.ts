import {
  ProviderInstanceId,
  type VibeItem,
  type VibeItemId,
  type VibeItemSchedule,
  type VibeTag,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  planVibeBulkMove,
  runVibeBulk,
  toggleVibeBulkSelection,
  vibeBulkConcurrency,
  vibeBulkDoneLabel,
  vibeBulkProgressLabel,
  vibeBulkRefusal,
  vibeBulkTags,
  vibeBulkUpdate,
} from "./vibeBulkSelection";

const id = (value: string) => value as VibeItemId;
const ids = (value: string) => value.split("").map(id);
const tag = (value: string) => value as VibeTag;
const set = (value: string) => new Set(ids(value));

const schedule: VibeItemSchedule = {
  kind: "once",
  timezone: "UTC",
  runAt: "2026-12-11T09:00:00.000Z",
  enabled: true,
};

function ticket(fields: Partial<VibeItem> = {}): VibeItem {
  return {
    itemId: id("a"),
    title: "Add search",
    status: "queued",
    attention: null,
    mergedCommit: null,
    workspaceKind: null,
    worktreePath: null,
    itemType: null,
    priority: null,
    tags: [],
    ...fields,
  } as VibeItem;
}

describe("toggleVibeBulkSelection", () => {
  const toggle = (selected: string, itemId: string, anchor: string | null, range: boolean) =>
    [
      ...toggleVibeBulkSelection({
        order: ids("abcdef"),
        selected: set(selected),
        itemId: id(itemId),
        anchorId: anchor === null ? null : id(anchor),
        range,
      }),
    ]
      .toSorted()
      .join("");

  it("selects and deselects one ticket", () => {
    expect(toggle("", "b", null, false)).toBe("b");
    expect(toggle("bc", "b", "c", false)).toBe("c");
  });

  it("extends a range in both directions, and takes one away", () => {
    expect(toggle("b", "e", "b", true)).toBe("bcde");
    expect(toggle("e", "b", "e", true)).toBe("bcde");
    expect(toggle("bcde", "c", "e", true)).toBe("b");
  });

  it("treats a range as one ticket when its start is gone", () => {
    expect(toggle("", "d", null, true)).toBe("d");
    expect(toggle("", "d", "z", true)).toBe("d");
  });

  it("ignores a ticket the lane no longer shows", () => {
    expect(toggle("a", "z", "a", true)).toBe("a");
  });
});

describe("vibeBulkRefusal", () => {
  it("only offers the schedule actions a ticket can take", () => {
    const running = ticket({ schedule });
    const paused = ticket({ schedule: { ...schedule, enabled: false } });
    const none = ticket();
    const fits = (kind: Parameters<typeof vibeBulkRefusal>[0]) =>
      [running, paused, none].map((item) => vibeBulkRefusal(kind, item) === null);
    expect(fits("pause-schedule")).toEqual([true, false, false]);
    expect(fits("resume-schedule")).toEqual([false, true, false]);
    expect(fits("clear-schedule")).toEqual([true, true, false]);
    expect(fits("set-schedule")).toEqual([true, true, true]);
  });

  it("leaves tickets with running work or a held deploy out of a delete", () => {
    expect(vibeBulkRefusal("delete", ticket())).toBeNull();
    expect(vibeBulkRefusal("delete", ticket({ status: "merging" }))).toContain("merged");
    expect(vibeBulkRefusal("delete", ticket({ status: "done" }), set("a"))).toContain("deploy");
  });

  it("only switches tickets that are out of usage, whichever role that is", () => {
    const attention = {
      kind: "usage-limit",
      message: "Reviewer paused on provider usage limit.",
      at: "2026-12-11T09:00:00.000Z",
    } as const;
    const usagePause = {
      role: "reviewer",
      instanceId: ProviderInstanceId.make("claude"),
      model: "opus",
    } as const;
    const paused = ticket({ status: "needs-you", attention, usagePause });
    const refusal = (item: VibeItem) => vibeBulkRefusal("switch-model", item);
    expect(refusal(paused)).toBeNull();
    expect(refusal({ ...paused, usagePause: { ...usagePause, role: "release" } })).toBeNull();
    expect(refusal(ticket())).toBe("it is not out of usage");
    expect(refusal(ticket({ status: "needs-you" }))).toBe("it is not out of usage");
  });

  it("only resets queued tickets that have a worktree", () => {
    const worktree = { workspaceKind: "worktree", worktreePath: "/Users/me/acme-a" } as const;
    expect(vibeBulkRefusal("reset", ticket(worktree))).toBeNull();
    expect(vibeBulkRefusal("reset", ticket())).not.toBeNull();
  });
});

describe("vibeBulkUpdate", () => {
  it("sends nothing for a ticket that already looks like that", () => {
    const high = ticket({ priority: "high", itemType: "bug", tags: [tag("ui")] });
    expect(vibeBulkUpdate({ kind: "priority", priority: "high" }, high, null)).toEqual({
      patch: null,
    });
    expect(vibeBulkUpdate({ kind: "type", itemType: "bug" }, high, null)).toEqual({ patch: null });
    expect(
      vibeBulkUpdate({ kind: "tags", add: [tag("UI")], remove: [tag("api")] }, high, null),
    ).toEqual({ patch: null });
    expect(vibeBulkUpdate({ kind: "clear-schedule" }, high, null)).toEqual({ patch: null });
  });

  it("changes only the field it is about, and can clear it", () => {
    const high = ticket({ priority: "high" });
    expect(vibeBulkUpdate({ kind: "priority", priority: null }, high, null)).toEqual({
      patch: { priority: null },
    });
    expect(vibeBulkUpdate({ kind: "fast-mode", fastMode: true }, high, null)).toEqual({
      patch: { fastMode: true },
    });
  });

  it("turns skip review on and off, skips tickets already set that way, and refuses merging or done tickets", () => {
    const on = { kind: "skip-review", on: true } as const;
    const skipped = ticket({ skipReview: true });
    expect(vibeBulkUpdate(on, ticket(), null)).toEqual({
      patch: { skipReview: true },
    });
    expect(vibeBulkUpdate(on, skipped, null)).toEqual({ patch: null });
    expect(vibeBulkUpdate({ ...on, on: false }, skipped, null)).toEqual({
      patch: { skipReview: false },
    });
    expect(vibeBulkUpdate({ ...on, on: false }, ticket(), null)).toEqual({ patch: null });
    expect(vibeBulkRefusal("skip-review", ticket({ status: "queued" }))).toBeNull();
    expect(vibeBulkRefusal("skip-review", ticket({ status: "needs-you" }))).toBeNull();
    expect(vibeBulkRefusal("skip-review", ticket({ status: "merging" }))).toContain("merging");
    expect(vibeBulkRefusal("skip-review", ticket({ status: "done" }))).toContain("done");
    expect(vibeBulkDoneLabel(on, 2)).toBe("Skip review turned on for 2 tickets");
    expect(vibeBulkDoneLabel({ ...on, on: false }, 1)).toBe("Skip review turned off for 1 ticket");
  });

  it("turns priority resource allocation on and off, and skips tickets already set that way", () => {
    const on = { kind: "priority-allocation", on: true } as const;
    const allocated = ticket({ priorityResourceAllocation: true });
    expect(vibeBulkUpdate(on, ticket(), null)).toEqual({
      patch: { priorityResourceAllocation: true },
    });
    expect(vibeBulkUpdate(on, allocated, null)).toEqual({ patch: null });
    expect(vibeBulkUpdate({ ...on, on: false }, allocated, null)).toEqual({
      patch: { priorityResourceAllocation: false },
    });
    expect(vibeBulkUpdate({ ...on, on: false }, ticket(), null)).toEqual({ patch: null });
  });

  it("adds and removes tags while keeping each ticket's own", () => {
    const item = ticket({ tags: [tag("ui"), tag("Docs"), tag("legacy")] });
    expect(
      vibeBulkUpdate({ kind: "tags", add: [tag("api")], remove: [tag("docs")] }, item, null),
    ).toEqual({ patch: { tags: ["ui", "legacy", "api"] } });
  });

  it("reports a ticket that would get too many tags instead of dropping some", () => {
    const full = ticket({ tags: Array.from({ length: 12 }, (_, index) => tag(`tag-${index}`)) });
    const add = { kind: "tags", add: [tag("extra")], remove: [] } as const;
    expect(vibeBulkUpdate(add, full, null)).toEqual({ error: expect.stringContaining("13 tags") });
    expect(vibeBulkUpdate({ ...add, remove: [tag("tag-0")] }, full, null)).toEqual({
      patch: { tags: expect.arrayContaining(["extra"]) },
    });
  });

  it("pauses and resumes a schedule without changing its times", () => {
    expect(vibeBulkUpdate({ kind: "pause-schedule" }, ticket({ schedule }), null)).toEqual({
      patch: { schedule: { ...schedule, enabled: false } },
    });
  });

  it("is not an edit for the other actions", () => {
    expect(vibeBulkUpdate({ kind: "delete" }, ticket(), null)).toBeNull();
  });
});

describe("planVibeBulkMove", () => {
  /** Applies the plan the way the server does: one ticket at a time, in front of another. */
  const move = (queue: string, selected: string, to: "top" | "bottom") => {
    const plan = planVibeBulkMove(ids(queue), set(selected), to);
    let order = ids(queue);
    for (const itemId of plan.itemIds) {
      order = order.filter((entry) => entry !== itemId);
      const at = plan.beforeItemId === null ? order.length : order.indexOf(plan.beforeItemId);
      order.splice(at, 0, itemId);
    }
    return { order: order.join(""), moved: plan.itemIds.join("") };
  };

  it("brings the selected tickets together and keeps their order", () => {
    expect(move("abcdef", "ce", "top")).toEqual({ order: "ceabdf", moved: "ce" });
    expect(move("abcdef", "bd", "bottom")).toEqual({ order: "acefbd", moved: "bd" });
  });

  it("leaves tickets that are already in place", () => {
    expect(move("abcdef", "abd", "top")).toEqual({ order: "abdcef", moved: "d" });
    expect(move("abcdef", "bf", "bottom")).toEqual({ order: "acdebf", moved: "b" });
    expect(move("abc", "ab", "top").moved).toBe("");
    expect(move("abc", "bc", "bottom").moved).toBe("");
  });

  it("has nothing to do when the whole queue is selected", () => {
    expect(move("abc", "abc", "top")).toEqual({ order: "abc", moved: "" });
    expect(move("abc", "abc", "bottom")).toEqual({ order: "abc", moved: "" });
  });
});

describe("vibeBulkTags", () => {
  it("says which tags all, some and none of the tickets have", () => {
    const items = [
      { tags: [tag("ui"), tag("UI"), tag("api")] },
      { tags: [tag("Ui")] },
    ] satisfies ReadonlyArray<Pick<VibeItem, "tags">>;
    expect(vibeBulkTags(items, [tag("ui"), tag("docs")])).toEqual([
      { tag: "ui", state: "all", count: 2 },
      { tag: "docs", state: "none", count: 0 },
      { tag: "api", state: "some", count: 1 },
    ]);
  });
});

describe("runVibeBulk", () => {
  it("keeps going after a failure and reports failures in the order given", async () => {
    const settled: number[] = [];
    const failures = await runVibeBulk({
      items: ["slow", "ok", "throws"],
      concurrency: 3,
      run: async (item) => {
        if (item === "slow") {
          await Promise.resolve();
          await Promise.resolve();
          return "Refused";
        }
        if (item === "throws") throw new Error("Offline");
        return null;
      },
      onSettled: (count) => settled.push(count),
    });
    expect(failures).toEqual([
      { item: "slow", message: "Refused" },
      { item: "throws", message: "Offline" },
    ]);
    expect(settled).toEqual([1, 2, 3]);
  });

  it("never has more commands on their way than allowed", async () => {
    let running = 0;
    let most = 0;
    const order: number[] = [];
    const run = async (item: number) => {
      running += 1;
      most = Math.max(most, running);
      order.push(item);
      await Promise.resolve();
      running -= 1;
      return null;
    };
    const items = [1, 2, 3, 4, 5, 6, 7];
    await runVibeBulk({ items, concurrency: vibeBulkConcurrency("delete"), run });
    expect(most).toBe(4);
    most = 0;
    order.length = 0;
    await runVibeBulk({ items, concurrency: vibeBulkConcurrency("move"), run });
    expect(most).toBe(1);
    expect(order).toEqual(items);
  });
});

describe("switching models in bulk", () => {
  it("starts with the last ticket, one at a time, and reports failures in the order given", async () => {
    let queue: string[] = [];
    let running = 0;
    let most = 0;
    const failures = await runVibeBulk({
      items: ["a", "b", "c", "d"],
      concurrency: vibeBulkConcurrency("switch-model"),
      lastFirst: true,
      run: async (item) => {
        running += 1;
        most = Math.max(most, running);
        await Promise.resolve();
        running -= 1;
        if (item === "a" || item === "c") return `${item} was refused`;
        // The server puts each switched ticket at the front of the queue.
        queue = [item, ...queue];
        return null;
      },
    });
    expect(most).toBe(1);
    expect(queue).toEqual(["b", "d"]);
    expect(failures).toEqual([
      { item: "a", message: "a was refused" },
      { item: "c", message: "c was refused" },
    ]);
  });

  it("says what the tickets were switched to", () => {
    const action = {
      kind: "switch-model",
      modelSelection: { instanceId: ProviderInstanceId.make("claude_2"), model: "opus" },
      label: "Claude 2 · Opus",
    } as const;
    expect(vibeBulkDoneLabel(action, 3)).toBe("Switched 3 tickets to Claude 2 · Opus");
    expect(vibeBulkProgressLabel({ kind: "switch-model", settled: 1, total: 3 })).toBe(
      "Switching 1 of 3…",
    );
  });
});

describe("labels", () => {
  it("counts tickets in words that fit one and many", () => {
    expect(vibeBulkDoneLabel({ kind: "delete" }, 1)).toBe("Deleted 1 ticket");
    expect(vibeBulkDoneLabel({ kind: "priority", priority: "high" }, 3)).toBe(
      "Priority set on 3 tickets",
    );
    expect(vibeBulkProgressLabel({ kind: "delete", settled: 1, total: 4 })).toBe(
      "Deleting 1 of 4…",
    );
    expect(vibeBulkProgressLabel({ kind: "tags", settled: 0, total: 2 })).toBe("Updating 0 of 2…");
  });
});
