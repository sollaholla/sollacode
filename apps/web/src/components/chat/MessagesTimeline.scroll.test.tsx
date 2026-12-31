// @vitest-environment happy-dom

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { CHAT_LOAD_SETTLE_QUIET_MS } from "@t3tools/shared/chatLoadOverlay";
import {
  act,
  createRef,
  forwardRef,
  useImperativeHandle,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

const listHarness = vi.hoisted(() => ({
  latestProps: null as Record<string, unknown> | null,
  scroller: null as HTMLDivElement | null,
  contentHeight: 2_000,
  rowHeight: 100,
  measuredRowHeight: 100,
  nativeScrollEnd: false,
  state: {
    data: [] as readonly unknown[],
    scroll: 1_000,
    scrollLength: 600,
    isAtEnd: true,
    isProgrammaticScrollActive: false,
    positionByKey: vi.fn<(key: string) => number | undefined>(),
    isNearEnd: true,
    positionAtIndex: (index: number) => index * 100,
    startBuffered: 0,
    endBuffered: 0,
    elementAtIndex: vi.fn<() => HTMLElement | null>(),
    sizeAtIndex: () => listHarness.measuredRowHeight,
  },
  scrollToEnd: vi.fn(() => Promise.resolve()),
  scrollToOffset: vi.fn(() => Promise.resolve()),
  scrollToIndex: vi.fn(() => Promise.resolve()),
}));

vi.mock("@legendapp/list/react", async () => {
  const LegendList = forwardRef(function FakeLegendList(
    props: Record<string, unknown> & {
      readonly data?: readonly unknown[];
      readonly ListHeaderComponent?: ReactNode;
      readonly ListFooterComponent?: ReactNode;
      readonly renderItem?: (args: { item: unknown }) => ReactNode;
    },
    ref: Ref<LegendListRef>,
  ) {
    listHarness.latestProps = props;
    listHarness.state.data = props.data ?? [];
    useImperativeHandle(
      ref,
      () =>
        ({
          getState: () => listHarness.state,
          getScrollableNode: () => listHarness.scroller,
          scrollToEnd: listHarness.scrollToEnd,
          scrollToOffset: listHarness.scrollToOffset,
          scrollToIndex: listHarness.scrollToIndex,
        }) as never,
      [],
    );
    return (
      <div
        data-testid="fake-legend-list"
        ref={(element) => {
          listHarness.scroller = element;
          if (element) {
            if (listHarness.nativeScrollEnd) {
              Object.defineProperty(element, "onscrollend", { configurable: true, value: null });
            }
            Object.defineProperty(element, "scrollHeight", {
              configurable: true,
              get: () => listHarness.contentHeight,
            });
            Object.defineProperty(element, "clientHeight", { configurable: true, value: 600 });
          }
        }}
      >
        {props.ListHeaderComponent}
        {props.data?.map((item) => (
          <div key={(item as { id: string }).id}>{props.renderItem?.({ item })}</div>
        ))}
        {props.ListFooterComponent}
      </div>
    );
  });
  return { LegendList };
});

vi.mock("@pierre/diffs/react", () => ({ FileDiff: () => null }));
vi.mock("../../assets/assetUrls", async () => ({
  displayAssetThumbnailUrl: (await import("@t3tools/client-runtime/state/assets"))
    .assetThumbnailUrl,
  markDisplayedImage: () => {},
  wasImageDisplayed: () => false,
  withAssetRevision: (url: string, revision: string) => `${url}?solla_revision=${revision}`,
  useAssetUrlState: () => ({ _tag: "Success", url: "https://example.test/image.png" }),
}));

import { MessagesTimeline } from "./MessagesTimeline";
import {
  TIMELINE_MOMENTUM_SETTLE_MS,
  TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS,
} from "./timelineScrollAnchoring";

const createdAt = "2026-08-24T15:00:00.000Z";
const timelineEntries = [
  {
    id: "entry-mounted-scroll",
    kind: "message" as const,
    createdAt,
    message: {
      id: MessageId.make("message-mounted-scroll"),
      role: "user" as const,
      text: "Keep my reading position while work streams.",
      turnId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    },
  },
];

function buildProps(overrides: Record<string, unknown> = {}) {
  return {
    isWorking: true,
    activeTurnInProgress: true,
    activeTurnStartedAt: createdAt,
    listRef: createRef<LegendListRef | null>(),
    timelineEntries,
    latestTurn: null,
    runningTurnId: null,
    turnDiffSummaryByAssistantMessageId: new Map(),
    routeThreadKey: "environment-local:thread-scroll-a",
    onOpenTurnDiff: vi.fn(),
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: vi.fn(),
    isRevertingCheckpoint: false,
    onImageExpand: vi.fn(),
    activeThreadEnvironmentId: EnvironmentId.make("environment-local"),
    markdownCwd: undefined,
    resolvedTheme: "light" as const,
    diffThemeName: "pierre-light",
    timestampFormat: "locale" as const,
    workspaceRoot: undefined,
    followEnd: true,
    onIsAtEndChange: vi.fn(),
    onManualNavigation: vi.fn(),
    onScrollStateChange: vi.fn(),
    onCompactAndContinue: vi.fn(),
    isCompactAndContinueBusy: false,
    resumableAssistantMessageId: null,
    resumableRuntimeErrorActivityId: null,
    onResumeIncompleteTurn: vi.fn(),
    isResumeIncompleteTurnBusy: false,
    isResumeIncompleteTurnDisabled: false,
    ...overrides,
  };
}

type CapturedListProps = {
  readonly maintainScrollAtEnd?: boolean | object;
  readonly maintainVisibleContentPosition?: boolean | object;
  readonly onScroll?: () => void;
  readonly onLoad?: () => void;
  readonly onItemSizeChanged?: () => void;
  readonly onWheel?: (event: { readonly deltaY: number }) => void;
  readonly onTouchStart?: (event: {
    readonly touches: readonly [{ readonly clientY: number }];
  }) => void;
  readonly onTouchMove?: (event: {
    readonly touches: readonly [{ readonly clientY: number }];
  }) => void;
  readonly onTouchEnd?: (event?: {
    readonly changedTouches: readonly [{ readonly clientY: number }];
  }) => void;
  readonly onPointerDown?: (event: {
    readonly pointerType: string;
    readonly button: number;
    readonly target: EventTarget;
    readonly currentTarget: EventTarget;
  }) => void;
  readonly onMouseDown?: (event: {
    readonly button: number;
    readonly target: EventTarget;
    readonly currentTarget: EventTarget;
  }) => void;
  readonly onMouseUp?: () => void;
};

function listProps(): CapturedListProps {
  if (listHarness.latestProps === null) throw new Error("LegendList did not render");
  return listHarness.latestProps as CapturedListProps;
}

let root: Root;
let container: HTMLDivElement;
let rafId = 0;
let rafCallbacks: Array<{ readonly id: number; readonly callback: FrameRequestCallback }> = [];

async function renderTimeline(props = buildProps()) {
  await act(async () => {
    root.render(<MessagesTimeline {...(props as ComponentProps<typeof MessagesTimeline>)} />);
  });
}

function TimelineWithParentFollow({ props }: { props: ReturnType<typeof buildProps> }) {
  const [followEnd, setFollowEnd] = useState(props.followEnd);
  return (
    <MessagesTimeline
      {...(props as ComponentProps<typeof MessagesTimeline>)}
      followEnd={followEnd}
      onManualNavigation={(towardEnd) => {
        props.onManualNavigation(towardEnd);
        setFollowEnd(false);
      }}
      onIsAtEndChange={(isAtEnd) => {
        props.onIsAtEndChange(isAtEnd);
        if (isAtEnd) setFollowEnd(true);
      }}
    />
  );
}

async function renderTimelineWithParent(props = buildProps()) {
  await act(async () => root.render(<TimelineWithParentFollow props={props} />));
}

async function flushAnimationFrames(rounds = 1, timestamp?: number) {
  for (let round = 0; round < rounds; round += 1) {
    const callbacks = rafCallbacks;
    rafCallbacks = [];
    await act(async () => {
      for (const { callback } of callbacks) callback(timestamp ?? performance.now());
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = ++rafId;
    rafCallbacks.push({ id, callback });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafCallbacks = rafCallbacks.filter((entry) => entry.id !== id);
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  rafCallbacks = [];
  listHarness.latestProps = null;
  listHarness.contentHeight = 2_000;
  listHarness.rowHeight = listHarness.measuredRowHeight = 100;
  listHarness.nativeScrollEnd = false;
  const row = document.createElement("div");
  row.getBoundingClientRect = () => ({ height: listHarness.rowHeight }) as DOMRect;
  listHarness.state.elementAtIndex.mockReturnValue(row);
  listHarness.scroller = null;
  listHarness.state.scroll = 1_000;
  listHarness.state.isAtEnd = true;
  listHarness.state.isProgrammaticScrollActive = false;
  listHarness.state.positionByKey.mockReset();
  listHarness.state.isNearEnd = true;
  listHarness.scrollToEnd.mockClear();
  listHarness.scrollToOffset.mockClear();
  listHarness.scrollToIndex.mockClear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MessagesTimeline mounted scroll ownership", () => {
  it("shows the compact image index only while its tool card is collapsed", async () => {
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 52,
      top: 0,
      left: 0,
      right: 400,
      bottom: 52,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    try {
      await renderTimeline(
        buildProps({
          isWorking: false,
          timelineEntries: [
            {
              id: "image-work",
              kind: "work",
              createdAt,
              entry: {
                id: "image-work",
                createdAt,
                label: "Image view",
                tone: "tool",
                readImagePath: "/tmp/scene.png",
              },
            },
          ],
        }),
      );
      expect(container.querySelector("[data-work-log-images]")).not.toBeNull();
      const card = container.querySelector<HTMLDivElement>(
        '[role="button"][aria-expanded="false"]',
      );
      expect(card).not.toBeNull();
      await act(async () => card!.click());
      expect(card?.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector("[data-work-log-images]")).toBeNull();
      expect(container.querySelector('button[aria-label^="Open image preview:"]')).not.toBeNull();
      await act(async () => card!.click());
      expect(container.querySelector("[data-work-log-images]")).not.toBeNull();
    } finally {
      bounds.mockRestore();
    }
  });

  it("opens any image in the conversation among all of them, oldest first", async () => {
    // Room for the work log's thumbnail row to draw its tile.
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ width: 400, height: 52 }));
    onTestFinished(() => bounds.mockRestore());
    const onImageExpand = vi.fn();
    await renderTimeline(
      buildProps({
        isWorking: false,
        onImageExpand,
        timelineEntries: [
          {
            id: "ask",
            kind: "message",
            createdAt,
            message: {
              id: MessageId.make("ask"),
              role: "user",
              text: "Match this mock",
              turnId: null,
              createdAt,
              updatedAt: createdAt,
              streaming: false,
              attachments: [
                {
                  type: "image",
                  id: "mock",
                  name: "mock.png",
                  mimeType: "image/png",
                  sizeBytes: 10,
                  previewUrl: "blob:mock",
                },
              ],
            },
          },
          {
            id: "image-work",
            kind: "work",
            createdAt,
            entry: {
              id: "image-work",
              createdAt,
              label: "Image view",
              tone: "tool",
              readImagePath: "/tmp/scene.png",
            },
          },
        ],
      }),
    );
    const open = async (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button).not.toBeNull();
      await act(async () => button?.querySelector("img")?.dispatchEvent(new Event("load")));
      expect(button?.disabled).toBe(false);
      await act(async () => button!.click());
      return onImageExpand.mock.lastCall?.[0];
    };
    const gallery = [
      { name: "mock.png", src: "blob:mock" },
      {
        name: "scene.png",
        asset: expect.objectContaining({
          resource: expect.objectContaining({ _tag: "workspace-file", path: "/tmp/scene.png" }),
        }),
      },
    ];
    expect(await open("Preview mock.png")).toEqual({ images: gallery, index: 0 });
    expect(await open("Open image: scene.png")).toEqual({ images: gallery, index: 1 });
    // The open tool card's own preview opens the same way.
    await act(async () =>
      container.querySelector<HTMLDivElement>('[role="button"][aria-expanded="false"]')!.click(),
    );
    const cardPreview = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Open image preview:"]',
    );
    await act(async () => cardPreview!.click());
    expect(onImageExpand.mock.lastCall?.[0]).toEqual({ images: gallery, index: 1 });
  });

  it("removes the group image index when earlier tool calls are expanded", async () => {
    await renderTimeline(
      buildProps({
        isWorking: false,
        timelineEntries: [
          {
            id: "first-image",
            kind: "work",
            createdAt,
            entry: {
              id: "first-image",
              createdAt,
              label: "Image view",
              tone: "tool",
              readImagePath: "/tmp/scene.png",
            },
          },
          {
            id: "last-call",
            kind: "work",
            createdAt,
            entry: {
              id: "last-call",
              createdAt,
              label: "Ran command",
              tone: "tool",
              command: "pwd",
            },
          },
        ],
      }),
    );
    const toggle = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("previous tool call"),
    );
    expect(toggle?.parentElement?.querySelector("[data-work-log-images]")).not.toBeNull();
    await act(async () => toggle!.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.parentElement?.querySelector("[data-work-log-images]")).toBeNull();
  });

  it("keeps the open work gallery stable while streaming and opens against the latest conversation", async () => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(DOMRect.fromRect({ width: 390, height: 52 }));
    onTestFinished(() => bounds.mockRestore());
    const entries = Array.from({ length: 43 }, (_, index) => ({
      id: `work-${index}`,
      kind: "work",
      createdAt,
      entry: {
        id: `image-${index}`,
        createdAt,
        label: "Image view",
        tone: "tool",
        readImagePath: `/workspace/frame-${index}.png`,
      },
    }));
    const onImageExpand = vi.fn();
    const props = buildProps({ onImageExpand, timelineEntries: entries.slice(0, 42) });
    await renderTimeline(props);
    const more = container.querySelector<HTMLButtonElement>('[aria-label="View all 41 images"]');
    await act(async () => more!.click());
    const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
    const grid = dialog.querySelector<HTMLElement>(".grid")!;
    expect(grid.querySelectorAll("img")).toHaveLength(24);
    expect(dialog.classList.contains("sm:max-w-2xl")).toBe(true);
    expect(grid.classList.contains("grid-cols-2")).toBe(true);
    expect(grid.classList.contains("sm:grid-cols-3")).toBe(true);
    const tile = grid.querySelector<HTMLButtonElement>('[aria-label="Open image: frame-7.png"]')!;
    await act(async () => tile.querySelector("img")!.dispatchEvent(new Event("load")));
    await renderTimeline(buildProps({ ...props, timelineEntries: entries }));
    expect(container.querySelector('[aria-label="View all 42 images"]')).not.toBeNull();
    expect(tile.isConnected).toBe(true);
    expect(tile.disabled).toBe(false);
    await act(async () => tile.click());
    expect(onImageExpand).toHaveBeenCalledOnce();
    expect(onImageExpand).toHaveBeenCalledWith({
      index: 7,
      images: expect.arrayContaining([expect.objectContaining({ name: "frame-42.png" })]),
    });
  });

  it("keeps one working timer ticking through disconnect and settles it on reconnect", async () => {
    vi.setSystemTime(new Date("2026-10-01T22:00:10Z"));
    const active = buildProps({ isWorking: true, activeTurnStartedAt: "2026-10-01T22:00:00Z" });
    await renderTimeline(active);
    const workingRow = container.querySelector('[data-timeline-row-kind="working"]');
    expect(workingRow?.textContent).toContain("10s");
    await renderTimeline(buildProps({ ...active, environmentUnreachable: true }));
    expect(container.querySelector('[data-timeline-row-kind="working"]')).toBe(workingRow);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(workingRow?.textContent).toContain("15s");
    expect(workingRow?.textContent).not.toContain("offline");
    await renderTimeline(
      buildProps({ ...active, environmentUnreachable: false, isWorking: false }),
    );
    expect(container.querySelector('[data-timeline-row-kind="working"]')).toBeNull();
  });

  it("checks the original settings separator when its receipt arrives without adding another", async () => {
    const message = {
      id: MessageId.make("settings-change"),
      role: "user",
      text: "Settings updated: gpt-6-astra with high effort. Apply these settings immediately and continue the current task without waiting for another message.",
      createdAt,
      updatedAt: createdAt,
      streaming: false,
    };
    const change = { id: message.id, kind: "message", createdAt, message };
    const pending = buildProps({ isWorking: false, timelineEntries: [change] });
    await renderTimeline(pending);
    const separator = container.querySelector('[role="separator"]');
    expect(separator).not.toBeNull();
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(separator?.getAttribute("aria-label")).toContain("Applying settings");
    await renderTimeline(
      buildProps({
        ...pending,
        timelineEntries: [
          change,
          {
            kind: "work",
            id: "switch-receipt",
            createdAt,
            entry: {
              id: "switch-receipt",
              createdAt,
              label: "Switched from Claude to Codex",
              tone: "info",
              sourceActivityKind: "provider.handoff.completed",
            },
          },
        ],
      }),
    );
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(container.querySelector('[role="separator"]')).toBe(separator);
    expect(separator?.querySelector('[aria-label="Switch complete"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Switched from Claude to Codex");
  });

  it("keeps one work card around an in-flight provider switch and its new work log", async () => {
    const work = (id: string) => ({
      kind: "work" as const,
      id,
      createdAt,
      entry: { id, createdAt, label: id, tone: "tool" as const },
    });
    const change = {
      kind: "message" as const,
      id: "change-provider",
      createdAt,
      message: {
        id: MessageId.make("change-provider"),
        role: "user" as const,
        text: "Settings updated: Example model · Agent mode. Apply these settings immediately and continue the current task without waiting for another message.",
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    };
    const before = work("before-switch");
    await renderTimeline(buildProps({ isWorking: false, timelineEntries: [before, change] }));
    expect(
      container
        .querySelector('[data-timeline-row-id="before-switch"]')
        ?.getAttribute("data-work-card-edge"),
    ).toBe("solo");
    expect(
      container
        .querySelector('[data-timeline-row-id="change-provider"]')
        ?.hasAttribute("data-work-card-edge"),
    ).toBe(false);

    await renderTimeline(buildProps({ isWorking: true, timelineEntries: [before, change] }));
    const separator = container.querySelector('[role="separator"]');
    expect(separator?.getAttribute("aria-label")).toContain("Applying settings");
    expect(separator?.closest("[data-timeline-row-id]")?.getAttribute("data-work-card-edge")).toBe(
      "middle",
    );

    const receipt = work("switch-receipt");
    await renderTimeline(
      buildProps({
        isWorking: true,
        timelineEntries: [
          before,
          change,
          {
            ...receipt,
            entry: { ...receipt.entry, sourceActivityKind: "provider.handoff.completed" },
          },
          work("first-new-log"),
          work("second-new-log"),
          work("latest-new-log"),
        ],
      }),
    );
    expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(separator?.querySelector('[aria-label="Switch complete"]')).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll("[data-work-card-edge]"), (row) => [
        row.getAttribute("data-timeline-row-kind"),
        row.getAttribute("data-work-card-edge"),
      ]),
    ).toEqual([
      ["work", "start"],
      ["message", "middle"],
      ["work-toggle", "middle"],
      ["work", "middle"],
      ["working", "end"],
    ]);

    const incoming = {
      kind: "message" as const,
      id: "incoming-chat-message",
      createdAt,
      message: {
        id: MessageId.make("incoming-chat-message"),
        role: "user" as const,
        text: "The review is ready.",
        senderThreadId: ThreadId.make("another-thread"),
        senderThreadTitle: "Reviewer",
        createdAt,
        updatedAt: createdAt,
        streaming: false,
      },
    };
    await renderTimeline(
      buildProps({ isWorking: true, timelineEntries: [before, change, incoming] }),
    );
    const closedWork = container.querySelector('[data-timeline-row-id="before-switch"]');
    expect(closedWork?.getAttribute("data-work-card-edge")).toBe("solo");
    expect(closedWork?.closest("[data-timeline-root]")?.classList.contains("pb-2")).toBe(true);
    expect(closedWork?.closest("[data-timeline-root]")?.classList.contains("sm:pb-4")).toBe(true);
    expect(
      container
        .querySelector('[role="separator"]')
        ?.closest("[data-timeline-row-id]")
        ?.hasAttribute("data-work-card-edge"),
    ).toBe(false);
    expect(
      container
        .querySelector('[data-timeline-row-id="incoming-chat-message"]')
        ?.hasAttribute("data-work-card-edge"),
    ).toBe(false);
    expect(container.querySelector('[data-timeline-row-kind="working"]')).not.toBeNull();
  });

  it("coalesces streaming measurements into one frame and follows the latest extent", async () => {
    await renderTimeline();
    await flushAnimationFrames();
    expect(listHarness.scroller?.scrollTop).toBe(1_400);
    expect(listProps().maintainScrollAtEnd).toBe(false);

    for (const height of [2_100, 2_200, 2_300, 2_400]) {
      listHarness.contentHeight = height;
      act(() => listProps().onItemSizeChanged?.());
    }
    await flushAnimationFrames();
    expect(listHarness.scroller?.scrollTop).toBe(1_800);
    expect(listHarness.scrollToEnd).not.toHaveBeenCalled();
  });

  it("opening real tool details releases follow before its height changes", async () => {
    const onManualNavigation = vi.fn();
    const onIsAtEndChange = vi.fn();
    await renderTimelineWithParent(
      buildProps({
        onManualNavigation,
        onIsAtEndChange,
        timelineEntries: [
          ...timelineEntries,
          {
            id: "tool-details",
            kind: "work",
            createdAt,
            entry: {
              id: "tool-details",
              createdAt,
              tone: "tool",
              label: "Read file",
              detail: "Stored output\nSecond line",
              sourceActivityKind: "tool.completed",
            },
          },
        ],
      }),
    );
    await flushAnimationFrames();
    const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]');
    if (!disclosure) throw new Error("tool disclosure missing");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(onManualNavigation).toHaveBeenLastCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    onIsAtEndChange.mockClear();
    listHarness.rowHeight = 700;
    // The DOM expanded, but ResizeObserver has not updated the list's cached
    // height yet. A capture-scheduled frame still sees the old end here.
    await flushAnimationFrames(2);
    expect(onIsAtEndChange).not.toHaveBeenCalledWith(true);

    listHarness.measuredRowHeight = 700;
    listHarness.contentHeight = 2_600;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(listHarness.scroller?.scrollTop).toBe(1_400);
    expect(onIsAtEndChange).not.toHaveBeenCalledWith(true);
  });

  it("an explicit return to end clears the previous gesture before streaming continues", async () => {
    const props = buildProps();
    await renderTimeline(props);
    await flushAnimationFrames();
    act(() => listProps().onWheel?.({ deltaY: -24 }));
    await renderTimeline({ ...props, followEnd: false });
    listHarness.contentHeight = 2_600;
    await renderTimeline({ ...props, followEnd: true });
    await flushAnimationFrames();
    expect(listHarness.scroller?.scrollTop).toBe(2_000);

    listHarness.contentHeight = 2_900;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(listHarness.scroller?.scrollTop).toBe(2_300);
  });

  it("holds the tool disclosure after a near-bottom expansion settles", async () => {
    const gap = 80;
    const props = buildProps({
      isWorking: true,
      timelineEntries: [
        ...timelineEntries,
        {
          id: "tool-details",
          kind: "work",
          createdAt,
          entry: {
            id: "tool-details",
            createdAt,
            tone: "tool",
            label: "Read file",
            detail: "Stored output",
            sourceActivityKind: "tool.completed",
          },
        },
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
    const scroller = listHarness.scroller!;
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    listHarness.contentHeight += gap;
    listHarness.rowHeight += gap;
    listHarness.state.isAtEnd = false;
    props.onIsAtEndChange.mockClear();
    await flushAnimationFrames();

    listHarness.measuredRowHeight += gap;
    act(() => listProps().onItemSizeChanged?.());
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    await flushAnimationFrames();

    expect(scroller.scrollTop).toBe(1400);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
  });

  it("keeps following after expanding and collapsing earlier tools at the bottom", async () => {
    const props = buildProps({
      timelineEntries: [
        ...timelineEntries,
        ...["first-call", "last-call"].map((id) => ({
          id,
          kind: "work" as const,
          createdAt,
          entry: { id, createdAt, label: "Ran command", tone: "tool", command: "pwd" },
        })),
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const toggle = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("previous tool call"),
    )!;
    // Earlier tools are inserted above the toggle; the working footer remains
    // below it. Model the resulting browser geometry, including anchor restores.
    toggle.getBoundingClientRect = () =>
      ({ top: listHarness.contentHeight - 250 - scroller.scrollTop }) as DOMRect;

    for (const height of [2600, 2000]) {
      props.onIsAtEndChange.mockClear();
      act(() => toggle.click());
      // Capture runs before the toggle's click handler. The old layout must
      // not restore follow before the expansion has committed.
      expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
      listHarness.contentHeight = height;
      listHarness.state.isAtEnd = false;
      act(() => listProps().onItemSizeChanged?.());
      await flushAnimationFrames(2);
      expect(scroller.scrollTop).toBe(height - 600);
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
      expect(listProps().maintainVisibleContentPosition).toBe(false);
    }

    listHarness.contentHeight = 2300;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1700);
  });

  it.each(["already reading", "new upward input"])(
    "does not resume a disclosure at the bottom when %s owns the viewport",
    async (navigation) => {
      const props = buildProps({
        timelineEntries: [
          ...timelineEntries,
          {
            id: "tool-details",
            kind: "work",
            createdAt,
            entry: {
              id: "tool-details",
              createdAt,
              tone: "tool",
              label: "Read file",
              detail: "Stored output",
              sourceActivityKind: "tool.completed",
            },
          },
        ],
      });
      await renderTimelineWithParent(props);
      await flushAnimationFrames();
      const scroller = listHarness.scroller!;
      const scrollUp = () => {
        act(() => listProps().onWheel?.({ deltaY: -8 }));
        listHarness.state.scroll = scroller.scrollTop = 1392;
        listHarness.state.isAtEnd = false;
        act(() => listProps().onScroll?.());
      };
      if (navigation === "already reading") scrollUp();
      props.onIsAtEndChange.mockClear();
      const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
      act(() => disclosure.click());
      if (navigation === "new upward input") scrollUp();
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      await flushAnimationFrames(2);
      expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
      expect(scroller.scrollTop).toBe(1392);
    },
  );

  it.each(["Enter", " "])("resumes after collapsing tool details with %j", async (key) => {
    const props = buildProps({
      timelineEntries: [
        ...timelineEntries,
        {
          id: "tool-details",
          kind: "work",
          createdAt,
          entry: {
            id: "tool-details",
            createdAt,
            tone: "tool",
            label: "Read file",
            detail: "Stored output",
            sourceActivityKind: "tool.completed",
          },
        },
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;
    act(() => disclosure.click());
    listHarness.contentHeight = 2600;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(listHarness.scroller?.scrollTop).toBe(1400);
    props.onIsAtEndChange.mockClear();

    act(() => disclosure.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    listHarness.contentHeight = 2000;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("does not report the near-end zone as a return to the actual bottom", async () => {
    const onIsAtEndChange = vi.fn();
    await renderTimeline(buildProps({ onIsAtEndChange }));
    act(() => listProps().onWheel?.({ deltaY: -24 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.isNearEnd = true;
    act(() => listProps().onWheel?.({ deltaY: 12 }));
    act(() => listProps().onScroll?.());
    expect(onIsAtEndChange).toHaveBeenLastCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("rejoins within a few pixels after scrolling down, but preserves an upward gesture", async () => {
    const onIsAtEndChange = vi.fn();
    await renderTimeline(buildProps({ onIsAtEndChange }));
    await flushAnimationFrames();
    act(() => listProps().onWheel?.({ deltaY: -8 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = 1392;
    listHarness.scroller!.scrollTop = 1392;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(listHarness.scroller!.scrollTop).toBe(1392);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    act(() => listProps().onWheel?.({ deltaY: 4 }));
    listHarness.scroller!.scrollTop = 1396;
    listHarness.state.scroll = 1396;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(listHarness.scroller!.scrollTop).toBe(1400);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("stays where a short wheel scroll up stopped when the trackpad lifts off with reverse travel", async () => {
    // Desktop report: a gentle scroll up near the bottom of a streaming chat
    // bounced straight back down. The fingers leaving the trackpad sent one
    // 2px wheel event toward the end, which used to count as a return.
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onWheel?.({ deltaY: -30 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1370;
    act(() => listProps().onScroll?.());
    act(() => listProps().onWheel?.({ deltaY: 2 }));
    listHarness.state.scroll = scroller.scrollTop = 1372;
    act(() => listProps().onScroll?.());
    props.onIsAtEndChange.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1372);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    // Scrolling back down on purpose still returns to the live edge.
    act(() => listProps().onWheel?.({ deltaY: 20 }));
    listHarness.state.scroll = scroller.scrollTop = 1392;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1400);
  });

  it("keeps a wheel gesture open through the scrollend of a list correction", async () => {
    // Chromium reports scrollend for an offset write too, such as the list
    // correcting a row measured above the viewport. It must not end a wheel
    // gesture whose input is still arriving.
    listHarness.nativeScrollEnd = true;
    const props = buildProps({ followEnd: false });
    await renderTimeline(props);
    await flushAnimationFrames();
    const sizeOwnership = () =>
      (listProps().maintainVisibleContentPosition as { readonly size?: boolean } | false)
        ? (listProps().maintainVisibleContentPosition as { readonly size?: boolean }).size
        : undefined;
    const scroller = listHarness.scroller!;
    act(() => listProps().onWheel?.({ deltaY: -40 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 900;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
    });
    act(() => scroller.dispatchEvent(new Event("scrollend")));
    await flushAnimationFrames();
    expect(sizeOwnership()).toBe(true);

    act(() => listProps().onWheel?.({ deltaY: -40 }));
    listHarness.state.scroll = scroller.scrollTop = 860;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
    });
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    expect(sizeOwnership()).toBe(true);
    act(() => scroller.dispatchEvent(new Event("scrollend")));
    await flushAnimationFrames();
    expect(sizeOwnership()).toBe(false);
    expect(scroller.scrollTop).toBe(860);
  });

  it("does not rejoin after upward input even if shrinking content reports the exact end", async () => {
    const onManualNavigation = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation }));
    await flushAnimationFrames();
    act(() => listProps().onWheel?.({ deltaY: -8 }));
    listHarness.state.isAtEnd = true;
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    expect(onManualNavigation).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("does not mistake a shrinking row during downward scrolling for upward intent", async () => {
    const onManualNavigation = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation }));
    await flushAnimationFrames();
    act(() => listProps().onWheel?.({ deltaY: -120 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = 1000;
    listHarness.scroller!.scrollTop = 1000;
    act(() => listProps().onScroll?.());
    act(() => listProps().onWheel?.({ deltaY: 120 }));
    onManualNavigation.mockClear();
    listHarness.state.scroll = 900;
    listHarness.scroller!.scrollTop = 900;
    act(() => listProps().onScroll?.());
    expect(onManualNavigation).not.toHaveBeenCalledWith(false);
  });

  it.each([1392, 1400])(
    "keeps a held scrollbar gesture reversible at offset %s with parent follow updates",
    async (nearEndOffset) => {
      const props = buildProps();
      await renderTimelineWithParent(props);
      await flushAnimationFrames();
      const scroller = listHarness.scroller!;
      listHarness.state.scroll = scroller.scrollTop;
      act(() =>
        listProps().onPointerDown?.({
          pointerType: "mouse",
          button: 0,
          target: scroller,
          currentTarget: scroller,
        }),
      );
      listHarness.state.isAtEnd = false;
      listHarness.state.scroll = scroller.scrollTop = 1000;
      act(() => listProps().onScroll?.());
      props.onIsAtEndChange.mockClear();

      listHarness.state.scroll = scroller.scrollTop = nearEndOffset;
      listHarness.state.isAtEnd = nearEndOffset === 1400;
      act(() => listProps().onScroll?.());
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      await flushAnimationFrames();
      expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
      expect(scroller.scrollTop).toBe(nearEndOffset);

      listHarness.state.isAtEnd = false;
      listHarness.state.scroll = scroller.scrollTop = 1200;
      act(() => listProps().onScroll?.());
      expect(props.onManualNavigation).toHaveBeenLastCalledWith(false);
      listHarness.contentHeight = 2300;
      act(() => listProps().onItemSizeChanged?.());
      act(() => window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      await flushAnimationFrames();
      expect(scroller.scrollTop).toBe(1200);
      expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
    },
  );

  it("waits for touch momentum to settle before returning the parent to live follow", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
    listHarness.state.scroll = scroller.scrollTop = 1392;
    props.onIsAtEndChange.mockClear();
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1392);

    act(() => listProps().onTouchEnd?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS - 1));
    listHarness.state.scroll = scroller.scrollTop = 1396;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS - 1));
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    listHarness.contentHeight = 2400;
    act(() => listProps().onItemSizeChanged?.());
    await act(async () => vi.advanceTimersByTimeAsync(2));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1800);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("lets the list correct row sizes only while a finger is scrolling", async () => {
    // Exactly one owner: the list (touch-safe row shifts) while a person
    // scrolls, the reading anchor at rest. With neither during a drag, every
    // row measured above the viewport jolted the page on iPhone Safari.
    const props = buildProps({ followEnd: false });
    await renderTimeline(props);
    await flushAnimationFrames();
    const sizeOwnership = () =>
      (listProps().maintainVisibleContentPosition as { readonly size?: boolean } | false)
        ? (listProps().maintainVisibleContentPosition as { readonly size?: boolean }).size
        : undefined;
    expect(sizeOwnership()).toBe(false);
    // The same flag tells overlays such as "Scroll to end" to let touches through.
    const scrollingMarker = () =>
      container
        .querySelector("[data-chat-timeline-bottom-inset]")
        ?.getAttribute("data-timeline-scrolling");
    expect(scrollingMarker()).toBeNull();

    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 240 }] }));
    listHarness.state.scroll = scroller.scrollTop = 300;
    act(() => listProps().onScroll?.());
    expect(sizeOwnership()).toBe(true);
    expect(scrollingMarker()).toBe("true");

    act(() => listProps().onTouchEnd?.());
    await act(async () =>
      vi.advanceTimersByTimeAsync(
        Math.max(TIMELINE_MOMENTUM_SETTLE_MS, TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS) + 1,
      ),
    );
    await flushAnimationFrames();
    expect(sizeOwnership()).toBe(false);
    expect(scrollingMarker()).toBeNull();
  });

  it("keeps downward momentum intent through a quiet gap until native scrollend", async () => {
    listHarness.nativeScrollEnd = true;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
    });
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
    listHarness.state.scroll = scroller.scrollTop = 1300;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      listProps().onTouchEnd?.();
    });
    props.onIsAtEndChange.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 70));
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    // Compositor scrolling can outlive a gap in main-thread callbacks.
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      scroller.dispatchEvent(new Event("scrollend"));
    });
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it.each(["touchend", "touchcancel"])(
    "settles a timeline touch when %s is retargeted outside its rows",
    async (type) => {
      const props = buildProps();
      await renderTimelineWithParent(props);
      await flushAnimationFrames();
      const scroller = listHarness.scroller!;
      act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
      act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
      listHarness.state.isAtEnd = false;
      listHarness.state.scroll = scroller.scrollTop = 1000;
      act(() => listProps().onScroll?.());
      act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
      listHarness.state.isAtEnd = true;
      listHarness.state.scroll = scroller.scrollTop = 1400;
      act(() => listProps().onScroll?.());
      props.onIsAtEndChange.mockClear();
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: [] });
      act(() => document.body.dispatchEvent(event));
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      await flushAnimationFrames();
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
      expect(listProps().maintainVisibleContentPosition).toBe(false);
    },
  );

  it.each(["before release", "after release"])(
    "rejoins the physical bottom after tiny finger recoil and native end %s",
    async (nativeEndTiming) => {
      listHarness.nativeScrollEnd = true;
      const props = buildProps();
      await renderTimelineWithParent(props);
      await flushAnimationFrames();
      const scroller = listHarness.scroller!;
      act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
      act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
      listHarness.state.isAtEnd = false;
      listHarness.state.scroll = scroller.scrollTop = 1000;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        listProps().onScroll?.();
      });
      act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
      listHarness.state.isAtEnd = true;
      listHarness.state.scroll = scroller.scrollTop = 1400;
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
        listProps().onScroll?.();
      });
      // The last finger sample can recoil without moving off the boundary.
      act(() => listProps().onTouchMove?.({ touches: [{ clientY: 181 }] }));
      props.onIsAtEndChange.mockClear();
      if (nativeEndTiming === "before release") {
        act(() => scroller.dispatchEvent(new Event("scrollend")));
        expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
      }
      act(() => listProps().onTouchEnd?.());
      if (nativeEndTiming === "after release") {
        act(() => scroller.dispatchEvent(new Event("scrollend")));
      }
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      await flushAnimationFrames();
      expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
      expect(listProps().maintainVisibleContentPosition).toBe(false);
      expect(scroller.scrollTop).toBe(1400);
    },
  );

  it("does not reinterpret a real two-pixel upward move at native scrollend", async () => {
    listHarness.nativeScrollEnd = true;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 202 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1398;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      listProps().onTouchEnd?.();
    });
    props.onIsAtEndChange.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 70));
    act(() => scroller.dispatchEvent(new Event("scrollend")));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1398);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("accepts native scrollend before LegendList emits its final coalesced callback", async () => {
    listHarness.nativeScrollEnd = true;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
    });
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
    act(() => listProps().onTouchEnd?.());
    scroller.scrollTop = 1400;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      scroller.dispatchEvent(new Event("scrollend"));
    });
    listHarness.state.scroll = 1400;
    listHarness.state.isAtEnd = true;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(listProps().maintainVisibleContentPosition).toBe(false);
    listHarness.contentHeight = 2200;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1600);
  });

  it("keeps a held touch reversible when scrollend arrives before contact ends", async () => {
    listHarness.nativeScrollEnd = true;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    props.onIsAtEndChange.mockClear();
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      scroller.dispatchEvent(new Event("scrollend"));
    });
    const partialRelease = new Event("touchend", { bubbles: true });
    Object.defineProperty(partialRelease, "touches", { value: [{ clientY: 180 }] });
    act(() => document.body.dispatchEvent(partialRelease));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 182 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1398;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      listProps().onTouchEnd?.();
      scroller.dispatchEvent(new Event("scrollend"));
    });
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1398);
  });

  it("releases measured end-follow in the same wheel-input task", async () => {
    const onManualNavigation = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation }));
    await flushAnimationFrames();
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    act(() => listProps().onWheel?.({ deltaY: -24 }));

    expect(onManualNavigation).toHaveBeenLastCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("ignores programmatic offset changes without a user-input token", async () => {
    const onManualNavigation = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation }));
    await flushAnimationFrames();
    onManualNavigation.mockClear();

    listHarness.state.scroll = 800;
    act(() => listProps().onScroll?.());

    expect(onManualNavigation).not.toHaveBeenCalled();
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("defers resize reconciliation until a scrollbar gesture released outside settles", async () => {
    await renderTimeline();
    await flushAnimationFrames();
    listHarness.scrollToEnd.mockClear();
    const listElement = container.querySelector("[data-testid='fake-legend-list']");
    if (listElement === null) throw new Error("fake list element missing");

    act(() =>
      listProps().onPointerDown?.({
        pointerType: "mouse",
        button: 1,
        target: listElement,
        currentTarget: listElement,
      }),
    );
    listHarness.contentHeight = 2_600;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(listHarness.scroller?.scrollTop).toBe(1_400);

    act(() => window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames(2);

    expect(listHarness.scroller?.scrollTop).toBe(2_000);
    expect(listHarness.scrollToEnd).not.toHaveBeenCalled();
  });

  it("does not let timeline keyboard handling claim an unrelated scroll surface", async () => {
    const onManualNavigation = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation }));
    const unrelatedScroller = document.createElement("div");
    unrelatedScroller.tabIndex = 0;
    document.body.append(unrelatedScroller);

    unrelatedScroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    expect(onManualNavigation).not.toHaveBeenCalled();

    const timeline = container.querySelector("[data-chat-timeline-bottom-inset]");
    if (timeline === null) throw new Error("timeline viewport missing");
    timeline.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    unrelatedScroller.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    expect(onManualNavigation).not.toHaveBeenCalled();

    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    expect(onManualNavigation).toHaveBeenLastCalledWith(false);
    unrelatedScroller.remove();
  });

  it.each([
    { label: "scrollbar", button: 0 },
    { label: "middle-button scroll", button: 1 },
  ])("classifies the first $label movement after a route reset", async ({ button }) => {
    const onManualNavigation = vi.fn();
    const props = buildProps({ onManualNavigation });
    await renderTimeline(props);
    await flushAnimationFrames();
    await renderTimeline({
      ...props,
      routeThreadKey: "environment-local:thread-scroll-b",
    });
    onManualNavigation.mockClear();

    const listElement = container.querySelector("[data-testid='fake-legend-list']");
    if (listElement === null) throw new Error("fake list element missing");
    act(() =>
      listProps().onPointerDown?.({
        pointerType: "mouse",
        button,
        target: listElement,
        currentTarget: listElement,
      }),
    );
    listHarness.state.scroll = 800;
    listHarness.state.isAtEnd = false;
    listHarness.state.isNearEnd = false;
    act(() => listProps().onScroll?.());

    expect(onManualNavigation).toHaveBeenLastCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("keeps mobile touch ownership through momentum and flushes deferred resize work", async () => {
    const onManualNavigation = vi.fn();
    const onScrollStateChange = vi.fn();
    await renderTimeline(buildProps({ onManualNavigation, onScrollStateChange }));
    await flushAnimationFrames();
    listHarness.scrollToEnd.mockClear();

    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 224 }] }));
    expect(onManualNavigation).toHaveBeenLastCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    listHarness.contentHeight = 2_600;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(listHarness.scroller?.scrollTop).toBe(1_400);

    act(() => listProps().onTouchEnd?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS - 1));
    listHarness.state.scroll = 850;
    listHarness.state.isAtEnd = false;
    listHarness.state.isNearEnd = false;
    act(() => listProps().onScroll?.());
    onScrollStateChange.mockClear();

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames(2);

    expect(listHarness.scroller?.scrollTop).toBe(1_400);
    expect(onScrollStateChange).toHaveBeenCalledTimes(1);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it.each([false, true])(
    "rejoins after input at the clamped bottom (native scrollend: %s)",
    async (nativeScrollEnd) => {
      listHarness.nativeScrollEnd = nativeScrollEnd;
      const onManualNavigation = vi.fn();
      const onIsAtEndChange = vi.fn();
      await renderTimeline(buildProps({ onManualNavigation, onIsAtEndChange }));
      await flushAnimationFrames();

      act(() => listProps().onWheel?.({ deltaY: -24 }));
      listHarness.state.isAtEnd = false;
      listHarness.state.isNearEnd = true;
      expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
      expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

      listHarness.state.isAtEnd = true;
      act(() => listProps().onWheel?.({ deltaY: 24 }));
      await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));

      expect(onManualNavigation).toHaveBeenNthCalledWith(1, false);
      expect(onManualNavigation).toHaveBeenLastCalledWith(true);
      expect(onIsAtEndChange).toHaveBeenLastCalledWith(true);
      expect(listProps().maintainVisibleContentPosition).toBe(false);
    },
  );

  it("clears gesture ownership and pending work when the thread route changes", async () => {
    const onManualNavigation = vi.fn();
    const props = buildProps({ onManualNavigation });
    await renderTimeline(props);
    act(() => listProps().onWheel?.({ deltaY: -24 }));
    listHarness.contentHeight = 2_600;
    act(() => listProps().onItemSizeChanged?.());
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    await renderTimeline({
      ...props,
      routeThreadKey: "environment-local:thread-scroll-b",
    });

    expect(listProps().maintainVisibleContentPosition).toBe(false);
    listHarness.scrollToEnd.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames(2);
    expect(listHarness.scroller?.scrollTop).toBe(2_000);
  });

  it("reattaches to the bottom even when a scrollend-capable browser omits scrollend", async () => {
    listHarness.nativeScrollEnd = true;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 260 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 900;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
    });
    // Drag down to the bottom and release without a subsequent native scrollend.
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 160 }] }));
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    props.onIsAtEndChange.mockClear();
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
      listProps().onScroll?.();
      listProps().onTouchEnd?.();
    });

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 70));
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_NATIVE_SCROLL_END_FALLBACK_MS));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    // Subsequent streaming growth follows the bottom again.
    listHarness.contentHeight = 2300;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1700);
  });

  it("reattaches on Retina subpixel bottom rounding with 1px finger recoil without scrollend", async () => {
    listHarness.nativeScrollEnd = false;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 240 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => listProps().onScroll?.());

    // Drag down to 3x Retina fractional bottom (distanceFromEnd = 0.67px),
    // then lift with 1px capacitive recoil without moving scrollTop off bottom.
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 160 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1399.33;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 161 }] }));
    props.onIsAtEndChange.mockClear();
    act(() => listProps().onTouchEnd?.());

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    // Rejoining follow mode must not force the rounded value to an exact pixel.
    expect(scroller.scrollTop).toBe(1399.33);
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    listHarness.contentHeight += 120;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1520);
  });

  it("reattaches when native touch scroll moves to the bottom without touchmove", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    act(() => listProps().onWheel?.({ deltaY: -120 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1000;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    props.onIsAtEndChange.mockClear();

    // Native touch takeover: touchstart + scroll directly to bottom + touchend (no touchmove).
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 300 }] }));
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 210 }] }));

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("reattaches when streaming grows during settle wait after reaching bottom with 1px recoil", async () => {
    listHarness.nativeScrollEnd = false;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 250 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 900;
    act(() => listProps().onScroll?.());

    // Reach physical bottom, lift with 1px capacitive recoil, then streaming
    // appends 120px before the momentum settle timer completes.
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 150 }] }));
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 151 }] }));
    props.onIsAtEndChange.mockClear();
    act(() => listProps().onTouchEnd?.());

    listHarness.contentHeight = 2120;
    listHarness.state.isAtEnd = false;
    act(() => listProps().onItemSizeChanged?.());

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenCalledWith(true);
    expect(scroller.scrollTop).toBe(1520);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("does not reattach if the user drags meaningfully upward after touching the bottom", async () => {
    listHarness.nativeScrollEnd = false;
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 250 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 900;
    act(() => listProps().onScroll?.());

    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 150 }] }));
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = 1400;
    act(() => listProps().onScroll?.());

    // Real upward drag (> 4px) before release without a scroll event yet.
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 162 }] }));
    props.onIsAtEndChange.mockClear();
    act(() => listProps().onTouchEnd?.());
    listHarness.contentHeight = 2120;
    listHarness.state.isAtEnd = false;

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("recovers the same message from an unsolicited frame at the bottom", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const message = scroller.querySelector<HTMLElement>('[data-timeline-row-kind="message"]')!;
    let messageTop = 1050;
    message.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: messageTop - scroller.scrollTop, height: 200 });
    listHarness.state.positionByKey.mockImplementation(() => messageTop);

    act(() => listProps().onWheel?.({ deltaY: -400 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_000;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    props.onIsAtEndChange.mockClear();

    messageTop += 123;
    listHarness.contentHeight += 123;
    listHarness.state.isAtEnd = true;
    listHarness.state.scroll = scroller.scrollTop = listHarness.contentHeight - 600;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();

    expect(scroller.scrollTop).toBe(1_123);
    expect(message.getBoundingClientRect().top).toBe(50);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    // A resting finger is not a navigation gesture, even if a native scroll
    // event fires while the offset jumps.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    listHarness.state.scroll = scroller.scrollTop = listHarness.contentHeight - 600;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 200 }] }));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_123);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    // A subsequent thumb gesture is allowed to establish a new reading offset.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 230 }] }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_018;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchEnd?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();

    messageTop += 60;
    listHarness.contentHeight += 60;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_078);
    expect(message.getBoundingClientRect().top).toBe(155);
  });

  it("stays detached when tabbing back temporarily clamps the restored offset to the bottom", async () => {
    const props = buildProps({
      followEnd: false,
      initialScrollAtEnd: false,
      // Deeper than current maxScroll (2000 - 600 = 1400), simulating tabbing back
      // before offscreen rows above have expanded past their initial estimates.
      initialScrollOffset: 3200,
    });
    await renderTimelineWithParent(props);
    const scroller = listHarness.scroller!;
    // Model browser scrollTop clamping to maxScroll (scrollHeight - clientHeight).
    let clampedScrollTop = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => clampedScrollTop,
      set: (value: number) => {
        clampedScrollTop = Math.max(0, Math.min(value, listHarness.contentHeight - 600));
      },
    });
    props.onManualNavigation.mockClear();
    props.onIsAtEndChange.mockClear();

    act(() => listProps().onLoad?.());
    await flushAnimationFrames();

    expect(scroller.scrollTop).toBe(1400);
    expect(props.onManualNavigation).not.toHaveBeenCalledWith(true);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("opens a following chat at the footer even if startup padding extends the scroll range", async () => {
    const onInitialSettle = vi.fn();
    const props = buildProps({ canSettleInitialLoad: true, onInitialSettle });
    await renderTimeline(props);
    const scroller = listHarness.scroller!;
    const footer = scroller.querySelector<HTMLElement>("[data-timeline-footer]")!;
    const footerBottom = 2_000;
    footer.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: footerBottom - 16 - scroller.scrollTop, height: 16 });
    listHarness.contentHeight = 2_500;
    listHarness.state.scroll = scroller.scrollTop = 1_900;

    act(() => listProps().onLoad?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_400);
    expect(footer.getBoundingClientRect().bottom).toBe(scroller.clientHeight);
    expect(props.onManualNavigation).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(CHAT_LOAD_SETTLE_QUIET_MS));
    expect(onInitialSettle).toHaveBeenCalledTimes(1);

    listHarness.contentHeight = footerBottom;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_400);
  });

  it("does not page in older history from its own layout passes while a chat loads", async () => {
    const onLoadOlderHistory = vi.fn();
    const props = buildProps({
      canSettleInitialLoad: true,
      hasOlderHistory: true,
      olderHistoryLoading: false,
      onLoadOlderHistory,
    });
    await renderTimeline(props);
    const scroller = listHarness.scroller!;
    // The list starts at the top before its first measurement lands. Its own
    // reconcile passes used to read that as "near the top" and fetch a page,
    // which pushed rows in above the reader and made the chat jump while it
    // loaded, sometimes page after page.
    listHarness.contentHeight = 2_500;
    listHarness.state.scroll = scroller.scrollTop = 0;
    act(() => listProps().onLoad?.());
    await flushAnimationFrames(3);
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(3);
    act(() => listProps().onScroll?.());
    await flushAnimationFrames(3);

    expect(onLoadOlderHistory).not.toHaveBeenCalled();
  });

  it("loads one earlier page after touch momentum settles near the top", async () => {
    const onLoadOlderHistory = vi.fn();
    await renderTimeline(buildProps({ hasOlderHistory: true, onLoadOlderHistory }));
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    listHarness.state.scroll = scroller.scrollTop = 700;
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 150 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 220 }] }));
    listHarness.state.isAtEnd = false;
    for (const offset of [590, 400, 30, 0]) {
      listHarness.state.scroll = scroller.scrollTop = offset;
      act(() => listProps().onScroll?.());
    }
    expect(onLoadOlderHistory).not.toHaveBeenCalled();
    act(() => listProps().onTouchEnd?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
  });

  it("applies the saved offset before capturing a visible message on reopen", async () => {
    const props = buildProps({
      followEnd: false,
      initialScrollAtEnd: false,
      initialScrollOffset: 600,
    });
    await renderTimeline(props);
    const scroller = listHarness.scroller!;
    const message = scroller.querySelector<HTMLElement>('[data-timeline-row-kind="message"]')!;
    let messageTop = 650;
    message.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: messageTop - scroller.scrollTop, height: 200 });
    listHarness.state.positionByKey.mockImplementation(() => messageTop);
    listHarness.state.scroll = scroller.scrollTop = 800;
    await flushAnimationFrames();

    act(() => listProps().onLoad?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(600);
    expect(message.getBoundingClientRect().top).toBe(50);

    messageTop += 240;
    listHarness.contentHeight += 240;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(840);
    expect(message.getBoundingClientRect().top).toBe(50);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
  });

  it("keeps reading mode detached when tabbing back restores an offset genuinely above the bottom", async () => {
    const props = buildProps({
      followEnd: false,
      initialScrollAtEnd: false,
      initialScrollOffset: 600,
    });
    await renderTimelineWithParent(props);
    const scroller = listHarness.scroller!;
    props.onManualNavigation.mockClear();
    props.onIsAtEndChange.mockClear();

    act(() => listProps().onLoad?.());
    await flushAnimationFrames();

    expect(scroller.scrollTop).toBe(600);
    expect(props.onManualNavigation).not.toHaveBeenCalledWith(true);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));

    // Settling the load leaves a real reading position alone.
    await act(async () => vi.advanceTimersByTimeAsync(CHAT_LOAD_SETTLE_QUIET_MS));
    await flushAnimationFrames(2);
    expect(scroller.scrollTop).toBe(600);
    expect(props.onManualNavigation).not.toHaveBeenCalledWith(true);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toEqual(expect.any(Object));
  });

  it("follows the end again when a reopened chat settles at the bottom", async () => {
    const props = buildProps({
      followEnd: false,
      initialScrollAtEnd: false,
      // The saved offset no longer fits (2000 - 600 = 1400), so the restore
      // clamps to the bottom. Nothing is below the reader once the load settles,
      // so "Scroll to end" over the last message would be a lie.
      initialScrollOffset: 3200,
    });
    await renderTimelineWithParent(props);
    const scroller = listHarness.scroller!;
    let clampedScrollTop = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => clampedScrollTop,
      set: (value: number) => {
        clampedScrollTop = Math.max(0, Math.min(value, listHarness.contentHeight - 600));
      },
    });
    const calls: string[] = [];
    props.onManualNavigation.mockImplementation((towardEnd: boolean) => {
      calls.push(`navigate:${towardEnd}`);
    });
    props.onIsAtEndChange.mockImplementation((isAtEnd: boolean) => {
      calls.push(`atEnd:${isAtEnd}`);
    });

    act(() => listProps().onLoad?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1400);
    expect(calls).not.toContain("atEnd:true");

    await act(async () => vi.advanceTimersByTimeAsync(CHAT_LOAD_SETTLE_QUIET_MS));
    await flushAnimationFrames(2);

    // The parent only resumes follow for an at-end report that follows a
    // navigation toward the end, the same pair a scroll back down sends.
    const rejoin = calls.indexOf("navigate:true");
    expect(rejoin).toBeGreaterThanOrEqual(0);
    expect(calls[rejoin + 1]).toBe("atEnd:true");
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("leaves a reopened chat detached if the person scrolls before it settles", async () => {
    const props = buildProps({
      followEnd: false,
      initialScrollAtEnd: false,
      initialScrollOffset: 3200,
    });
    await renderTimelineWithParent(props);
    const scroller = listHarness.scroller!;
    let clampedScrollTop = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => clampedScrollTop,
      set: (value: number) => {
        clampedScrollTop = Math.max(0, Math.min(value, listHarness.contentHeight - 600));
      },
    });
    act(() => listProps().onLoad?.());
    await flushAnimationFrames();
    props.onManualNavigation.mockClear();
    props.onIsAtEndChange.mockClear();

    // An upward wheel at the clamped bottom that shrinking content cancels out:
    // the position is now the person's, not the restore's.
    act(() => listProps().onWheel?.({ deltaY: -8 }));
    await act(async () => vi.advanceTimersByTimeAsync(CHAT_LOAD_SETTLE_QUIET_MS));
    await flushAnimationFrames(2);

    expect(scroller.scrollTop).toBe(1400);
    expect(props.onManualNavigation).not.toHaveBeenCalledWith(true);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);
  });

  it("keeps following when a tap at the bottom wobbles a pixel downward", async () => {
    const props = buildProps();
    await renderTimeline(props);
    await flushAnimationFrames();
    expect(listHarness.scroller!.scrollTop).toBe(1400);

    // A tap or a resting thumb drifts a pixel or two. iOS doesn't scroll until
    // the finger passes its touch slop, so nothing moved and nothing was left.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 300 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 301 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 302 }] }));
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 302 }] }));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();

    expect(props.onManualNavigation).not.toHaveBeenCalledWith(false);
    expect(listHarness.scroller!.scrollTop).toBe(1400);
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    // A real drag toward older content still lets go of the end at once.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 300 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 303 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 306 }] }));
    expect(props.onManualNavigation).toHaveBeenLastCalledWith(false);
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 306 }] }));
  });

  it("holds near the bottom during streaming until an explicit animated return finishes", async () => {
    const props = buildProps({ isWorking: true });
    await renderTimeline(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    act(() => listProps().onWheel?.({ deltaY: -15 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_385;
    act(() => listProps().onScroll?.());
    await renderTimeline({ ...props, followEnd: false });
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_385);

    listHarness.state.isProgrammaticScrollActive = true;
    await renderTimeline({ ...props, followEnd: true });
    listHarness.contentHeight += 80;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_385);

    listHarness.state.isProgrammaticScrollActive = false;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_480);
  });

  it("tracks a downward scrollbar drag started via mousedown without snapping back to the reading anchor", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const message = scroller.querySelector<HTMLElement>('[data-timeline-row-kind="message"]')!;
    const messageTop = 1_050;
    message.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: messageTop - scroller.scrollTop, height: 200 });
    listHarness.state.positionByKey.mockImplementation(() => messageTop);

    // Detach and settle so a reading anchor is active at 1000.
    act(() => listProps().onWheel?.({ deltaY: -400 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_000;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: false });

    // Chromium can suppress pointerdown on native scrollbars and only send mousedown.
    act(() =>
      listProps().onMouseDown?.({
        button: 0,
        target: scroller,
        currentTarget: scroller,
      }),
    );
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: true });

    listHarness.state.scroll = scroller.scrollTop = 1_180;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_180);

    act(() => window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_180);
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: false });
  });

  it("tracks an overlay scrollbar drag when both pointerdown and mousedown are suppressed", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const timeline = container.querySelector<HTMLElement>("[data-chat-timeline-bottom-inset]")!;
    scroller.getBoundingClientRect = () =>
      DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 600 });
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, value: 800 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 800 });
    const message = scroller.querySelector<HTMLElement>('[data-timeline-row-kind="message"]')!;
    let messageTop = 1_050;
    message.getBoundingClientRect = () =>
      DOMRect.fromRect({ y: messageTop - scroller.scrollTop, height: 200 });
    listHarness.state.positionByKey.mockImplementation(() => messageTop);

    // Park mouse over the right-edge overlay scrollbar strip while following the end.
    act(() => {
      timeline.dispatchEvent(
        new PointerEvent("pointermove", { pointerType: "mouse", clientX: 794, bubbles: true }),
      );
    });

    // Streamed content growth followed by followTimelineEnd must not detach follow mode.
    listHarness.contentHeight = 2_200;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_600);
    listHarness.state.scroll = 1_600;
    listHarness.state.isAtEnd = true;
    act(() => listProps().onScroll?.());
    expect(props.onManualNavigation).not.toHaveBeenCalledWith(false);
    expect(listProps().maintainVisibleContentPosition).toBe(false);

    // Detach and settle with a reading anchor at 1000.
    act(() => listProps().onWheel?.({ deltaY: -400 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_000;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();

    // Move mouse over the scrollbar strip and drag downward without pointerdown/mousedown.
    act(() => {
      timeline.dispatchEvent(
        new PointerEvent("pointermove", { pointerType: "mouse", clientX: 794, bubbles: true }),
      );
    });
    listHarness.state.scroll = scroller.scrollTop = 1_220;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_220);
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: true });

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_220);
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: false });

    // A layout shift above the reading anchor while hovering the scrollbar still restores it.
    messageTop += 120;
    listHarness.contentHeight += 120;
    listHarness.state.scroll = scroller.scrollTop = listHarness.contentHeight - 600;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(1_340);
  });

  it("enables MVCP size ownership during downward keyboard scrolling", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const timeline = container.querySelector<HTMLElement>("[data-chat-timeline-bottom-inset]")!;

    act(() => listProps().onWheel?.({ deltaY: -400 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 900;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: false });

    act(() => {
      timeline.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    });
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: true });

    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(listProps().maintainVisibleContentPosition).toMatchObject({ size: false });
  });

  it("resumes live follow when a command card collapses to the physical bottom after scrolling its output", async () => {
    const props = buildProps({
      isWorking: true,
      timelineEntries: [
        ...timelineEntries,
        {
          id: "cmd-card",
          kind: "work",
          createdAt,
          entry: {
            id: "cmd-card",
            createdAt,
            tone: "tool",
            label: "Run command",
            command: "echo hello",
            detail: "line 1\nline 2\nline 3",
            sourceActivityKind: "tool.completed",
          },
        },
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;

    // Expand from the bottom; card grows below viewport.
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    listHarness.contentHeight = 2_340;
    listHarness.rowHeight = listHarness.measuredRowHeight = 440;
    listHarness.state.isAtEnd = false;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);

    // Scroll down into the expanded command output, clearing disclosureMayResumeFollow.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 300 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 180 }] }));
    listHarness.state.scroll = scroller.scrollTop = 1_530;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 180 }] }));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    props.onIsAtEndChange.mockClear();

    // Tap to collapse: browser clamps scrollTop back to the physical end (1400).
    // Even if LegendList defers its web shrink measurement by one frame,
    // collapsing to the physical bottom must hide "Scroll to end" and resume follow.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 280 }] }));
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 280 }] }));
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(
      container
        .querySelector("[data-chat-timeline-bottom-inset]")
        ?.getAttribute("data-timeline-scrolling"),
    ).toBeNull();

    // Frame 1: DOM already shrank, browser clamped scrollTop to 1400, LegendList
    // still holds the pre-shrink measuredRowHeight (440) for one frame.
    listHarness.rowHeight = 100;
    listHarness.contentHeight = 2_000;
    listHarness.state.scroll = scroller.scrollTop = 1_400;
    listHarness.state.isAtEnd = true;
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    // Frame 2: deferred web shrink measurement commits (retry frame picks it up).
    listHarness.measuredRowHeight = 100;
    await flushAnimationFrames();
    expect(props.onIsAtEndChange).toHaveBeenLastCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("stays detached when collapsing a command card leaves content below the viewport", async () => {
    const props = buildProps({
      timelineEntries: [
        ...timelineEntries,
        {
          id: "cmd-card",
          kind: "work",
          createdAt,
          entry: {
            id: "cmd-card",
            createdAt,
            tone: "tool",
            label: "Run command",
            command: "echo hello",
            detail: "line 1\nline 2",
            sourceActivityKind: "tool.completed",
          },
        },
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const disclosure = container.querySelector<HTMLElement>('[role="button"][aria-expanded]')!;

    // Deliberately scroll up 8px away from the bottom.
    act(() => listProps().onWheel?.({ deltaY: -8 }));
    listHarness.state.isAtEnd = false;
    listHarness.state.scroll = scroller.scrollTop = 1_392;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();

    act(() => disclosure.click());
    listHarness.contentHeight = 2_300;
    listHarness.rowHeight = listHarness.measuredRowHeight = 400;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    props.onIsAtEndChange.mockClear();

    // Collapsing back leaves distanceFromEnd = 8px (> physical bottom epsilon).
    act(() => disclosure.click());
    listHarness.contentHeight = 2_000;
    listHarness.rowHeight = listHarness.measuredRowHeight = 100;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(scroller.scrollTop).toBe(1_392);
    expect(props.onIsAtEndChange).not.toHaveBeenCalledWith(true);

    // Subsequent streamed growth must not snap back to the live edge.
    listHarness.contentHeight = 2_200;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);
    expect(scroller.scrollTop).toBe(1_392);
  });

  it("resumes live follow when tapping an expanded thought body collapses to the bottom", async () => {
    const props = buildProps({
      timelineEntries: [
        ...timelineEntries,
        {
          id: "thought-entry",
          kind: "work",
          createdAt,
          entry: {
            id: "thought-entry",
            createdAt,
            tone: "thinking",
            label: "Thinking",
            folded: true,
            detail: "Checking layout details\nSecond line of reasoning\nThird line of reasoning",
            sourceActivityKind: "reasoning.updated",
          },
        },
      ],
    });
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;
    const thoughtTrigger = container.querySelector<HTMLButtonElement>(
      '[data-timeline-thought] button[aria-expanded="false"]',
    )!;

    act(() => thoughtTrigger.click());
    listHarness.contentHeight = 2_300;
    listHarness.rowHeight = listHarness.measuredRowHeight = 400;
    listHarness.state.isAtEnd = false;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);

    // Scroll down into the expanded thought, then settle with a reading anchor.
    act(() => listProps().onWheel?.({ deltaY: 120 }));
    listHarness.state.scroll = scroller.scrollTop = 1_520;
    act(() => listProps().onScroll?.());
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    props.onIsAtEndChange.mockClear();

    // Tap the expanded thought body (not the left button) to collapse back to the bottom.
    const thoughtBody = container.querySelector<HTMLElement>(
      '[data-thought-expanded="true"] .chat-markdown',
    )!;
    act(() => thoughtBody.click());
    listHarness.contentHeight = 2_000;
    listHarness.rowHeight = listHarness.measuredRowHeight = 100;
    listHarness.state.scroll = scroller.scrollTop = 1_400;
    listHarness.state.isAtEnd = true;
    act(() => listProps().onItemSizeChanged?.());
    await flushAnimationFrames(2);

    expect(props.onIsAtEndChange).toHaveBeenLastCalledWith(true);
    expect(listProps().maintainVisibleContentPosition).toBe(false);
  });

  it("adopts a native scroll without layout shift instead of snapping back to a stale reading anchor", async () => {
    const props = buildProps();
    await renderTimelineWithParent(props);
    await flushAnimationFrames();
    const scroller = listHarness.scroller!;

    // Leave the bottom via touch and settle so a reading anchor is captured at scrollTop=900.
    act(() => listProps().onTouchStart?.({ touches: [{ clientY: 200 }] }));
    act(() => listProps().onTouchMove?.({ touches: [{ clientY: 280 }] }));
    listHarness.state.scroll = scroller.scrollTop = 900;
    listHarness.state.isAtEnd = false;
    act(() => listProps().onScroll?.());
    act(() => listProps().onTouchEnd?.({ changedTouches: [{ clientY: 280 }] }));
    await act(async () => vi.advanceTimersByTimeAsync(TIMELINE_MOMENTUM_SETTLE_MS + 1));
    await flushAnimationFrames();
    expect(scroller.scrollTop).toBe(900);

    // Simulate iOS Safari natively scrolling (swallowed touchstart) with no layout shift above.
    listHarness.state.scroll = scroller.scrollTop = 620;
    act(() => listProps().onScroll?.());
    await flushAnimationFrames();

    expect(scroller.scrollTop).toBe(620);
  });
});
