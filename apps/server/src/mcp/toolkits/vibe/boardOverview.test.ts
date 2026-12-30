import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeBoard,
  VibeItemId,
  VibeMergeGroupId,
  VibeResourceLeaseId,
  type VibeBoardSnapshot,
  type VibeItem,
  type VibeItemQuestion,
  type VibeItemWait,
  type VibeResourceLeaseEntry,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { VibeBoards, type VibeBoardsShape } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  describeVibeItemWait,
  VIBE_BOARD_MAX_LEASES,
  VIBE_BOARD_RECENT_FINISHED,
  VIBE_BOARD_REPLY_MAX_BYTES,
  vibeBoardOverviewReply,
} from "./boardOverview.ts";
import { noConnectedComputers } from "../consult/testing/noConnectedComputers.ts";
import { handleVibeBoard as handleBoardCall } from "./handlers.ts";
import { VibeBoardToolInput, VibeBoardToolResult } from "./types.ts";

const handleVibeBoard = (input: Parameters<typeof handleBoardCall>[0]) =>
  handleBoardCall(input).pipe(Effect.provide(noConnectedComputers));

const projectId = ProjectId.make("project-acme");
const at = "2026-12-10T00:00:00.000Z";
const nowMs = Date.parse(at);
const PRIVATE = "only get_item_detail shows this";

const baseBoard = Schema.decodeUnknownSync(VibeBoard)({
  projectId,
  status: "running",
  maxConcurrentAgents: 2,
  targetGrade: "A",
  maxReviewRounds: 6,
  modelSelection: null,
  createdAt: at,
  updatedAt: at,
});

const item = (id: string, fields: Partial<VibeItem> = {}): VibeItem => ({
  itemId: VibeItemId.make(id),
  projectId,
  title: `Item ${id}`,
  description: PRIVATE,
  status: "queued",
  position: 0,
  workerThreadId: null,
  advisorThreadId: null,
  workspaceKind: null,
  branch: null,
  baseBranch: null,
  worktreePath: null,
  reviewRound: 0,
  reviewRoundLimit: 6,
  submittedSummary: PRIVATE,
  attention: null,
  mergedCommit: null,
  releaseThreadId: null,
  releaseDecision: null,
  releaseSummary: PRIVATE,
  releaseVersion: null,
  mergePriority: false,
  createdAt: at,
  updatedAt: at,
  startedAt: null,
  completedAt: null,
  ...fields,
});

const finished = (index: number, fields: Partial<VibeItem> = {}) =>
  item(`done-${index}`, {
    status: "done",
    completedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + index * 60_000)),
    ...fields,
  });

const snapshotOf = (
  items: ReadonlyArray<VibeItem>,
  fields: Partial<VibeBoardSnapshot> = {},
): VibeBoardSnapshot => ({
  board: baseBoard,
  items,
  notes: [],
  reviews: [],
  recentReleases: [],
  usesWorktrees: true,
  baseBranch: "main",
  availableBranches: ["main"],
  ...fields,
});

const read = (
  snapshot: VibeBoardSnapshot,
  page: { readonly query?: string | null; readonly offset?: number | null } = {},
) => ({
  action: "get_board" as const,
  ...vibeBoardOverviewReply({ snapshot, summary: "Loaded.", nowMs, ...page }),
});

/** The reply as MCP sends it: encoded through the tool's result schema, then as JSON. */
const encodeResult = Schema.encodeSync(VibeBoardToolResult);
const sent = (reply: VibeBoardToolResult) => JSON.stringify(encodeResult(reply));
const sentBytes = (reply: VibeBoardToolResult) => Buffer.byteLength(sent(reply));
const decodeInput = Schema.decodeUnknownSync(VibeBoardToolInput);

const ids = (reply: ReturnType<typeof read>) => (reply.board.items ?? []).map((row) => row.itemId);

/** Follows `nextOffset` to the end, checking each page's size on the way. */
const readAll = (snapshot: VibeBoardSnapshot, query?: string) => {
  const seen: string[] = [];
  let offset: number | undefined;
  let pages = 0;
  do {
    const reply = read(snapshot, {
      ...(query === undefined ? {} : { query }),
      ...(offset === undefined ? {} : { offset }),
    });
    assert.isAtMost(sentBytes(reply), VIBE_BOARD_REPLY_MAX_BYTES);
    assert.isAbove(ids(reply).length, 0);
    seen.push(...ids(reply));
    offset = reply.board.nextOffset;
    pages += 1;
  } while (offset !== undefined);
  return { seen, pages };
};

const lease = (index: number, state: "held" | "waiting"): VibeResourceLeaseEntry => ({
  leaseId: VibeResourceLeaseId.make(`lease-${index}`),
  resource: "GPU",
  state,
  projectId,
  itemId: VibeItemId.make(`item-${index}`),
  itemTitle: "Render the demo",
  threadId: null,
  position: state === "held" ? null : index,
  requestedAt: at,
  grantedAt: null,
});

describe("finished worktrees on a short drive", () => {
  it("are in the reply only while the board mentions them", () => {
    const finishedWorktrees = {
      count: NonNegativeInt.make(3),
      bytes: NonNegativeInt.make(4096),
      unmeasured: NonNegativeInt.make(1),
    };
    const reply = read(snapshotOf([], { finishedWorktrees }));
    assert.deepStrictEqual(reply.board.finishedWorktrees, finishedWorktrees);
    assert.include(sent(reply), '"unmeasured":1');
    assert.notProperty(read(snapshotOf([])).board, "finishedWorktrees");
  });
});

describe("the size of a get_board reply", () => {
  it("stays under the limit on a board with hundreds of items and the longest settings", () => {
    // Three bytes a character, plus characters JSON escapes.
    const longTitle = (index: number) => `${index} "描述" ${"长".repeat(200)}`.slice(0, 200);
    const long = (length: number) => "长".repeat(length);
    const items = Array.from({ length: 500 }, (_, index) => {
      const fields = {
        title: longTitle(index),
        description: PRIVATE.repeat(500),
        position: index,
        itemType: "feature",
        priority: "blocker",
        tags: Array.from({ length: 12 }, (_tag, tag) => `${tag}${long(30)}`),
      } satisfies Partial<VibeItem>;
      return index % 2 === 0
        ? item(`open-${index}`, {
            ...fields,
            status: "needs-you",
            attention: { kind: "turn-failed", message: long(4_000), at },
          })
        : finished(index, fields);
    });
    const hostResources = Array.from({ length: 16 }, (_, index) => ({
      name: `${index}${long(62)}`,
      mode: "count" as const,
      capacity: 2,
    }));
    const snapshot = snapshotOf(items, {
      board: {
        ...baseBoard,
        gitRepoPath: `/${long(4_000)}`,
        deployWorkspacePath: `/${long(4_000)}`,
        worktreesDir: `/${long(4_000)}`,
        deployPrompt: long(16_000),
        deployWorkflowFiles: Array.from({ length: 16 }, () => long(512)),
        allowedTags: Array.from({ length: 24 }, (_, index) => `${index}${long(30)}`),
        hostResources,
        tagStyles: { "tag:ui": { label: PRIVATE } },
      },
      hostResources: hostResources.map((resource) => ({
        ...resource,
        holders: Array.from({ length: 4 }, (_, index) => ({
          ...lease(index, "held"),
          resource: resource.name,
        })),
        queue: [],
      })),
    });

    const { seen, pages } = readAll(snapshot);
    assert.strictEqual(new Set(seen).size, 500);
    assert.strictEqual(seen.length, 500);
    assert.isAbove(pages, 1);
    assert.notInclude(sent(read(snapshot)), PRIVATE);
  });

  it("marks a cut deploy prompt, so nobody saves the cut text back", () => {
    const deployPrompt = `Run the installer. ${"Then check it. ".repeat(100)}`;
    const cut = read(snapshotOf([], { board: { ...baseBoard, deployPrompt } })).board.board
      .deployPrompt;
    assert.isTrue(cut?.startsWith("Run the installer."));
    assert.match(cut ?? "", /… \[cut, \d+ more characters; read it all with preview_release\]$/u);
    const short = { ...baseBoard, deployPrompt: "Run the installer." };
    assert.strictEqual(
      read(snapshotOf([], { board: short })).board.board.deployPrompt,
      "Run the installer.",
    );
  });
});

describe("the pages of a get_board reply", () => {
  const board = snapshotOf([
    ...Array.from({ length: 30 }, (_, index) => finished(index)),
    item("queued-2", { position: 2 }),
    item("queued-1", { position: 1 }),
    item("future", { status: "polishing" }),
    item("working", { status: "working", position: 9 }),
  ]);

  it("lists open items by lane and position, then the latest finished ones", () => {
    const reply = read(board);
    assert.deepStrictEqual(ids(reply).slice(0, 5), [
      "working",
      "queued-1",
      "queued-2",
      "future",
      "done-29",
    ]);
    assert.strictEqual(ids(reply).length, 4 + VIBE_BOARD_RECENT_FINISHED);
    assert.strictEqual(reply.board.openCount, 4);
    assert.strictEqual(reply.board.finishedCount, 30);
    assert.strictEqual(reply.board.nextOffset, 24);
    assert.include(reply.detail, "Showing 1-24 of 34 items");
    assert.include(reply.detail, "offset=24");
    assert.include(reply.detail, "get_item_detail");
  });

  it("shows which tickets go first, and why", () => {
    const schedule = { kind: "interval", everyMinutes: 60, priority: true } as const;
    const reply = read(
      snapshotOf([
        item("own", { priorityResourceAllocation: true }),
        item("scheduled", { position: 1, schedule }),
        item("ordinary", { position: 2, priority: "blocker" }),
        finished(1, { schedule }),
      ]),
    );
    const encoded = JSON.parse(sent(reply)) as {
      readonly board: { readonly items: ReadonlyArray<Record<string, unknown>> };
    };
    assert.deepStrictEqual(
      encoded.board.items.map((row) => [
        row.itemId,
        row.priorityResourceAllocation,
        row.prioritySchedule,
      ]),
      [
        ["own", true, undefined],
        ["scheduled", undefined, true],
        ["ordinary", undefined, undefined],
        ["done-1", undefined, undefined],
      ],
    );
  });

  it("reaches every item once by following nextOffset", () => {
    const { seen, pages } = readAll(board);
    assert.strictEqual(pages, 2);
    assert.deepStrictEqual(seen.toSorted(), board.items.map((entry) => entry.itemId).toSorted());
  });

  it("finds an old finished item by title words in any order and case", () => {
    const old = finished(-1, { title: "Fix the Login redirect" });
    const snapshot = snapshotOf([...board.items, old]);
    assert.notInclude(ids(read(snapshot)), old.itemId);
    const found = read(snapshot, { query: " redirect  LOGIN " });
    assert.deepStrictEqual(ids(found), [old.itemId]);
    assert.notProperty(found.board, "nextOffset");
    assert.include(found.detail, "Showing 1-1 of 1 matching items.");
    // The counts still describe the whole board.
    assert.strictEqual(found.board.finishedCount, 31);
  });

  it("says what to do when nothing matches or the offset is past the end", () => {
    const none = read(board, { query: "login telescope" });
    assert.deepStrictEqual(ids(none), []);
    assert.include(none.detail, "try fewer");
    const past = read(board, { offset: 99 });
    assert.deepStrictEqual(ids(past), []);
    assert.notProperty(past.board, "nextOffset");
    assert.include(past.detail, "offset 99 is past the end of the 34 items");
    assert.include(read(snapshotOf([])).detail, "The board has no items yet.");
  });

  it("skips a row too long for any page instead of stopping there", () => {
    const huge = item("huge", { title: "x".repeat(VIBE_BOARD_REPLY_MAX_BYTES), position: 1 });
    const snapshot = snapshotOf([huge, item("next", { position: 2 })]);
    const reply = read(snapshot);
    assert.deepStrictEqual(ids(reply), []);
    assert.include(reply.detail, "Item 1 of 2 is too long to list");
    assert.strictEqual(reply.board.nextOffset, 1);
    assert.deepStrictEqual(ids(read(snapshot, { offset: 1 })), ["next"]);
  });

  it("treats a blank query as none", () => {
    assert.deepStrictEqual(read(board, { query: "  ", offset: null }), read(board));
  });

  it("names the item that holds the board, whichever page it is on", () => {
    const holder = item("recovery", { mergePriority: true, title: "Redeploy" });
    const snapshot = snapshotOf([...board.items, holder]);
    const expected = { itemId: holder.itemId, title: "Redeploy" };
    assert.deepStrictEqual(read(snapshot, { query: "done" }).board.heldBy, expected);
    assert.notProperty(read(board).board, "heldBy");
  });

  it("includes skipReview on rows only when enabled", () => {
    const skipped = item("skip-1", { title: "Skip me", skipReview: true });
    const normal = item("normal-1", { title: "Review me" });
    const reply = read(snapshotOf([skipped, normal]));
    const rows = new Map(reply.board.items?.map((row) => [row.itemId, row]));
    assert.strictEqual(rows.get(skipped.itemId)?.skipReview, true);
    assert.notProperty(rows.get(normal.itemId), "skipReview");
  });
});

describe("what a row says an item is waiting on", () => {
  const question = (fields: Partial<VibeItemQuestion>): VibeItemQuestion => ({
    threadId: ThreadId.make("vibe-item:item-1:abcd"),
    requestId: "request-1",
    role: "builder",
    askedAt: at,
    questions: [],
    waitingOn: "owner",
    ...fields,
  });
  const chatWait: VibeItemWait = {
    target: { kind: "chat", threadId: ThreadId.make("chat-results"), title: "Test results" },
    sentence: "ten scans are still running",
    setBy: { kind: "builder" },
    setAt: at,
    criteria: [],
    state: "waiting",
  };
  const mergeWait = {
    targetItemId: VibeItemId.make("item-9"),
    targetItemTitle: "Add the parser",
    reason: PRIVATE,
    state: "waiting" as const,
    requestedAt: at,
    readyAt: null,
  };
  const daily = { kind: "daily" as const, hour: 9, minute: 0, timezone: "UTC" };

  const cases: ReadonlyArray<readonly [string, Partial<VibeItem>, string | undefined]> = [
    ["nothing", { status: "working" }, undefined],
    [
      "the owner's answer, ahead of an automatic one",
      {
        status: "working",
        openQuestions: [
          question({ role: "advisor", waitingOn: "auto-answer" }),
          question({ role: "builder" }),
        ],
      },
      "The owner's answer to the builder's question",
    ],
    [
      "an automatic answer",
      {
        status: "reviewing",
        openQuestions: [question({ role: "reviewer", waitingOn: "auto-answer" })],
      },
      "An automatic answer to the reviewer's question",
    ],
    [
      "nothing, for a question asked after grading",
      { status: "working", openQuestions: [question({ askedAfterReviewRound: 1 })] },
      undefined,
    ],
    [
      "the owner",
      { status: "needs-you", attention: { kind: "usage-limit", message: "Out\n of usage.", at } },
      "usage-limit: Out of usage.",
    ],
    [
      "a resource",
      {
        status: "waiting-resource",
        resourceWait: {
          resource: "GPU",
          position: 2,
          state: "waiting",
          requestedAt: at,
          grantedAt: null,
        },
      },
      "Waiting on GPU (position 2)",
    ],
    [
      "another item, without the builder's reason",
      { status: "waiting-merge", mergeWait },
      "Waiting on Add the parser to merge (item-9)",
    ],
    [
      "a chat, with its id to look at",
      { status: "waiting-merge", wait: chatWait },
      "Waiting for Test results chat: ten scans are still running (chat-results)",
    ],
    [
      "a time, while it is queued",
      { wait: { ...chatWait, target: { kind: "time", at: "2026-06-02T09:00:00.000Z" } } },
      "Waiting until 2026-06-02 09:00 UTC: ten scans are still running",
    ],
    [
      "disk space",
      { spaceWait: { message: "Needs 5 GB free.", neededBytes: null, freeBytes: null } },
      "Needs 5 GB free.",
    ],
    ["approval", { status: "ready-to-release" }, "Merge approval"],
    [
      "its merge hold",
      {
        status: "ready-to-release",
        mergeAfter: {
          condition: { kind: "time", at: "2026-12-28T14:00:00.000Z" },
          reason: "launch day",
          mergeWhenMet: false,
          setAt: at,
        },
      },
      "Merges 2026-12-28 14:00 UTC: launch day",
    ],
    [
      "the item that contains its work, while queued",
      {
        status: "queued",
        mergeAfter: {
          condition: {
            kind: "contained",
            target: {
              itemId: VibeItemId.make("item-9"),
              title: "Add shared schema",
              state: "waiting",
            },
          },
          mergeWhenMet: false,
          setAt: at,
        },
      },
      "Contained in Add shared schema",
    ],
    [
      "its merge group",
      {
        status: "ready-to-release",
        releaseApprovedAt: at,
        mergeGroup: {
          groupId: VibeMergeGroupId.make("group-1"),
          members: [
            { itemId: VibeItemId.make("item-1"), title: "Show the new field", ready: true },
            { itemId: VibeItemId.make("item-2"), title: "Add shared schema", ready: false },
          ],
          reason: "one release",
          setAt: at,
        },
      },
      "Merges together with Add shared schema: one release",
    ],
    [
      "approval, once its whole merge group is ready",
      {
        status: "ready-to-release",
        mergeGroup: {
          groupId: VibeMergeGroupId.make("group-1"),
          members: [
            { itemId: VibeItemId.make("item-1"), title: "Show the new field", ready: true },
            { itemId: VibeItemId.make("item-2"), title: "Add shared schema", ready: true },
          ],
          reason: "one release",
          setAt: at,
        },
      },
      "Merge approval",
    ],
    ["its merge", { status: "ready-to-release", releaseApprovedAt: at }, "Its merge to start"],
    [
      "its next run",
      { schedule: daily, nextRunAt: "2026-12-11T09:00:00.000Z" },
      "Its scheduled run at 2026-12-11T09:00:00.000Z",
    ],
    [
      "a paused schedule",
      { schedule: { ...daily, enabled: false } },
      "Its schedule, which is paused",
    ],
    [
      "time on a busy computer",
      { status: "merging", computerWait: { since: "2026-12-09T23:48:00.000Z" } },
      "Waiting for this computer to have time to check the work. It will carry on by itself. Waiting 12 min.",
    ],
    [
      "nothing, once finished",
      { status: "done", spaceWait: { message: "x", neededBytes: null, freeBytes: null } },
      undefined,
    ],
  ];
  for (const [name, fields, expected] of cases)
    it(name, () => {
      assert.strictEqual(describeVibeItemWait(item("item-1", fields), nowMs), expected);
    });

  it("keeps the other item's ID when its title is long", () => {
    const waiting = describeVibeItemWait(
      item("item-1", {
        status: "waiting-merge",
        mergeWait: { ...mergeWait, targetItemTitle: "长".repeat(200) },
      }),
      nowMs,
    );
    assert.match(waiting ?? "", /^Waiting on 长+… \(item-9\)$/u);
  });

  it("names a stuck item or blocker, and keeps its ID and reason when the titles are long", () => {
    const title = "长".repeat(200);
    const waiter = item("item-1", {
      status: "waiting-merge",
      mergeWait: { ...mergeWait, targetItemTitle: title },
    });
    const parked = item("item-9", { title, status: "merging", workspaceKind: "worktree" });
    const queuedBlocker = item("item-5", { title, status: "queued", mergePriority: true });
    const stoppedBlocker = item("item-5", { title, status: "needs-you", mergePriority: true });
    const rows = (items: ReadonlyArray<VibeItem>, autoDequeue: boolean) => {
      const base = snapshotOf(items);
      return vibeBoardOverviewReply({
        snapshot: { ...base, board: { ...base.board, autoDequeue } },
        summary: "Board.",
        nowMs,
      }).board.items?.map((row) => row.waitingOn);
    };
    // A runnable queued blocker starts by itself on Manual as well as Auto.
    assert.match(
      rows([waiter, parked, queuedBlocker], false)?.[0] ?? "",
      /^Waiting on 长+… \(item-9\)$/u,
    );
    assert.match(
      rows([waiter, parked, queuedBlocker], true)?.[0] ?? "",
      /^Waiting on 长+… \(item-9\)$/u,
    );
    // A stopped blocker still names itself with its ID and reason on both Manual and Auto.
    const [waiting, merging, blocked] = rows([waiter, parked, stoppedBlocker], false) ?? [];
    assert.match(
      waiting ?? "",
      /^Waiting on 长+… to merge\. It is held up by 长+…, which needs you\. \(item-5\)$/u,
    );
    assert.match(
      merging ?? "",
      /^Waiting to merge, held up by 长+…, which needs you\. \(item-5\)$/u,
    );
    assert.strictEqual(blocked, "The owner");
    // An ordinary queued item on Manual still reports needs Start.
    const queuedOrdinary = item("item-9", { title, status: "queued" });
    assert.match(
      rows([waiter, queuedOrdinary], false)?.[0] ?? "",
      /^Waiting on 长+…, which is queued and needs Start\. \(item-9\)$/u,
    );
  });
});

describe("the vibe_board actions that return a board", () => {
  const holders = Array.from({ length: 3 }, (_, index) => lease(index, "held"));
  const queue = Array.from({ length: 22 }, (_, index) => lease(index + 3, "waiting"));
  const snapshot = snapshotOf([item("item-1"), finished(1)], {
    notes: [{ text: PRIVATE } as never],
    reviews: [{ summary: PRIVATE } as never],
    hostResources: [{ name: "GPU", capacity: 1, holders, queue }],
  });
  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-test"),
      threadId: ThreadId.make("thread-owner-1"),
      providerSessionId: "session-test",
      providerInstanceId: ProviderInstanceId.make("mock-provider"),
      capabilities: new Set<McpInvocationContext.McpCapability>(["collaboration"]),
      issuedAt: nowMs,
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: () => Effect.succeed(Option.some({ projectId } as never)),
    }),
    Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(VibeBoards)({
      store: {} as VibeBoardsShape["store"],
      git: {} as VibeBoardsShape["git"],
      snapshot: () => Effect.succeed(snapshot),
      updateBoard: () => Effect.succeed(snapshot),
      renameTag: () => Effect.succeed(snapshot),
      revokeResourceLease: () => Effect.succeed(snapshot),
    }),
  );
  const inputs = [
    { action: "update_board", status: "running" },
    { action: "rename_tag", fromTag: "visuals", toTag: "ui" },
    { action: "revoke_resource_lease", leaseId: "lease-0" },
  ].map((input) => decodeInput(input));

  it.effect("get_board passes on the caller's query and offset", () =>
    Effect.gen(function* () {
      const list = (input: object) =>
        handleVibeBoard(decodeInput({ action: "get_board", ...input })).pipe(
          Effect.provide(layer),
          Effect.map((result: VibeBoardToolResult) =>
            result.board?.items?.map((row) => row.itemId),
          ),
        );
      assert.deepStrictEqual(yield* list({}), ["item-1", "done-1"]);
      assert.deepStrictEqual(yield* list({ query: "DONE" }), ["done-1"]);
      assert.deepStrictEqual(yield* list({ offset: 1 }), ["done-1"]);
      assert.deepStrictEqual(yield* list({ query: null, offset: null }), ["item-1", "done-1"]);
    }),
  );

  for (const input of inputs)
    it.effect(`${input.action} returns the settings, counts and leases without the items`, () =>
      Effect.gen(function* () {
        const result: VibeBoardToolResult = yield* handleVibeBoard(input).pipe(
          Effect.provide(layer),
        );
        assert.notInclude(sent(result), PRIVATE);
        assert.notProperty(result.board, "items");
        assert.strictEqual(result.board?.openCount, 1);
        assert.strictEqual(result.board?.finishedCount, 1);
        assert.strictEqual(result.board?.board.status, "running");
        assert.strictEqual(result.board?.resourceLeases?.length, VIBE_BOARD_MAX_LEASES);
        assert.strictEqual(result.board?.resourceLeaseCount, 25);
        assert.deepStrictEqual(result.board?.resourceLeases?.[0], {
          leaseId: holders[0]!.leaseId,
          resource: "GPU",
          state: "held",
          itemId: holders[0]!.itemId,
        });
      }),
    );
});
