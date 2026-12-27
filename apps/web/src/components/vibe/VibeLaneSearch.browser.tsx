import type { ProjectId, VibeItem, VibeItemId } from "@t3tools/contracts";
import { ListChecksIcon, PlayIcon } from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { centerOf, createPointer } from "../../../test/browserGeometry";
import "../../index.css";
import { Button } from "../ui/button";
import { VibeLaneMatches, VibeLaneSearchField, VibeSearchableLane } from "./VibeLaneSearch";

const PROJECT_ID = "proj-acme" as ProjectId;

function makeItem(id: string, title: string, position: number): VibeItem {
  return {
    itemId: id as VibeItemId,
    projectId: PROJECT_ID,
    title,
    description: "",
    status: "queued",
    position,
    workerThreadId: null,
    advisorThreadId: null,
    workspaceKind: "folder",
    branch: null,
    baseBranch: null,
    worktreePath: null,
    reviewRound: 0,
    reviewRoundLimit: 6,
    submittedSummary: null,
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: null,
    releaseVersion: null,
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T11:00:00.000Z",
    updatedAt: "2026-12-10T11:00:00.000Z",
    startedAt: null,
    completedAt: null,
  };
}

const ITEMS: ReadonlyArray<VibeItem> = [
  makeItem("q1", "Fix login dialog spacing", 0),
  makeItem("q2", "Update billing banner copy", 1),
  makeItem("q3", "Refine login keyboard focus", 2),
  makeItem("q4", "Add archive filter shortcut", 3),
];

function setTouchEmulation(enabled: boolean) {
  const session = cdp() as unknown as {
    send: (method: string, params: unknown) => Promise<unknown>;
  };
  return session.send("Emulation.setTouchEmulationEnabled", { enabled });
}

interface MountedSearch {
  readonly container: HTMLDivElement;
  readonly bar: () => HTMLDivElement;
  readonly input: () => HTMLInputElement;
  readonly icon: () => SVGElement;
  readonly status: () => HTMLSpanElement;
  readonly clearButton: () => HTMLButtonElement | null;
  readonly unmount: () => Promise<void>;
}

async function mountLaneSearch(): Promise<MountedSearch> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () =>
    root.render(
      <div className="min-h-screen bg-background text-foreground">
        <VibeSearchableLane
          boardKey="acme-board"
          lane="Queue"
          searchItems={ITEMS}
          tagStyles={undefined}
          className="flex flex-col md:max-w-xs md:border-r md:border-border/70"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-border/70 px-3 py-1.5 md:px-3.5 md:py-2.5">
            <div className="contents min-w-0 items-center gap-2 md:flex">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label="Select tickets in Queue"
                className="h-6 sm:h-6 gap-1 rounded-md px-2 text-caption leading-none font-medium whitespace-nowrap text-muted-foreground max-[399px]:w-6 max-[399px]:px-0 md:w-6 md:px-0"
              >
                <ListChecksIcon className="size-3.5" aria-hidden="true" />
                <span className="max-[399px]:hidden md:hidden">Select</span>
              </Button>
              <span className="hidden text-xs font-semibold tracking-tight text-foreground md:inline">
                Queue
              </span>
              <span className="hidden rounded-full bg-muted/80 px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground md:inline">
                {ITEMS.length}
              </span>
            </div>
            <VibeLaneSearchField />
            <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5">
              <span className="inline-flex h-6 items-center gap-1 rounded-md border border-border/80 bg-background/70 px-2 text-caption font-medium text-muted-foreground">
                <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
                Manual dequeue
              </span>
            </div>
          </div>
          <div className="flex flex-col gap-2 px-3 py-2.5">
            <VibeLaneMatches items={ITEMS}>
              {(shown) =>
                shown.map((item) => (
                  <div
                    key={item.itemId}
                    className="rounded-lg border border-border/70 bg-card px-2.5 py-2 text-body text-foreground"
                  >
                    {item.title}
                  </div>
                ))
              }
            </VibeLaneMatches>
          </div>
        </VibeSearchableLane>
      </div>,
    ),
  );

  const bar = () => container.querySelector<HTMLDivElement>('[data-slot="vibe-lane-search"]')!;
  const input = () => bar().querySelector<HTMLInputElement>("input")!;
  const icon = () => bar().querySelector<SVGElement>("svg")!;
  const status = () => bar().querySelector<HTMLSpanElement>('[role="status"]')!;
  const clearButton = () =>
    bar().querySelector<HTMLButtonElement>('button[aria-label="Clear search"]');

  return {
    container,
    bar,
    input,
    icon,
    status,
    clearButton,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function measureSearch(mounted: MountedSearch) {
  const bar = mounted.bar();
  const input = mounted.input();
  const icon = mounted.icon();
  const status = mounted.status();
  const clearButton = mounted.clearButton();
  const wrapper = input.parentElement === bar ? null : (input.parentElement as HTMLElement);
  const barRect = bar.getBoundingClientRect();
  const inputRect = input.getBoundingClientRect();
  const iconRect = icon.getBoundingClientRect();
  const statusRect = status.getBoundingClientRect();
  const wrapperRect = wrapper?.getBoundingClientRect() ?? null;
  const clearRect = clearButton?.getBoundingClientRect() ?? null;
  const inputStyle = getComputedStyle(input);
  const computedFontSize = parseFloat(inputStyle.fontSize);
  // Use computed CSS box size rather than integer-rounded offsetWidth/offsetHeight.
  const layoutWidth = parseFloat(inputStyle.width);
  const layoutHeight = parseFloat(inputStyle.height);
  const scaleX = inputRect.width / layoutWidth;
  const scaleY = inputRect.height / layoutHeight;
  const effectiveFontSize = computedFontSize * scaleY;
  const visualPaddingLeft = parseFloat(inputStyle.paddingLeft) * scaleX;
  return {
    bar,
    input,
    icon,
    status,
    clearButton,
    wrapper,
    barRect,
    inputRect,
    iconRect,
    statusRect,
    wrapperRect,
    clearRect,
    computedFontSize,
    layoutWidth,
    layoutHeight,
    scaleX,
    scaleY,
    effectiveFontSize,
    visualPaddingLeft,
  };
}

function expectInside(rect: DOMRect, outer: DOMRect, label: string) {
  expect(rect.width, `${label} width`).toBeGreaterThan(0);
  expect(rect.height, `${label} height`).toBeGreaterThan(0);
  expect(rect.left, `${label} left`).toBeGreaterThanOrEqual(outer.left - 0.5);
  expect(rect.right, `${label} right`).toBeLessThanOrEqual(outer.right + 0.5);
  expect(rect.top, `${label} top`).toBeGreaterThanOrEqual(outer.top - 0.5);
  expect(rect.bottom, `${label} bottom`).toBeLessThanOrEqual(outer.bottom + 0.5);
}

function expectBarChildrenCentered(bar: HTMLElement, label: string) {
  const barRect = bar.getBoundingClientRect();
  const middle = barRect.top + barRect.height / 2;
  for (const child of bar.children) {
    expect(
      Math.abs(centerOf(child).y - middle),
      `${label} child vertical center`,
    ).toBeLessThanOrEqual(1);
  }
}

function expectScaledLayout(mounted: MountedSearch, viewportWidth: number, label: string) {
  const m = measureSearch(mounted);
  expect(m.barRect.height, `${label} bar height`).toBe(28);
  expect(m.computedFontSize, `${label} computed fontSize`).toBe(16);
  expect(m.scaleX, `${label} scaleX`).toBeCloseTo(0.75, 2);
  expect(m.scaleY, `${label} scaleY`).toBeCloseTo(0.75, 2);
  expect(m.effectiveFontSize, `${label} effective fontSize`).toBeCloseTo(12, 1);

  expect(m.wrapper, `${label} clipping wrapper`).not.toBeNull();
  const wrapper = m.wrapper!;
  const wrapperRect = m.wrapperRect!;
  const wrapperStyle = getComputedStyle(wrapper);
  expect(wrapperStyle.overflowX, `${label} wrapper overflowX`).toBe("clip");
  expect(wrapperStyle.overflowY, `${label} wrapper overflowY`).toBe("clip");
  expect(m.layoutWidth / wrapperRect.width, `${label} inverse width`).toBeCloseTo(1 / 0.75, 2);
  expect(m.layoutHeight / wrapperRect.height, `${label} inverse height`).toBeCloseTo(1 / 0.75, 2);

  // Transformed input matches the clipping wrapper's visual box on all four edges.
  expect(Math.abs(m.inputRect.left - wrapperRect.left), `${label} input left`).toBeLessThanOrEqual(
    1,
  );
  expect(Math.abs(m.inputRect.top - wrapperRect.top), `${label} input top`).toBeLessThanOrEqual(1);
  expect(
    Math.abs(m.inputRect.right - wrapperRect.right),
    `${label} input right`,
  ).toBeLessThanOrEqual(1);
  expect(
    Math.abs(m.inputRect.bottom - wrapperRect.bottom),
    `${label} input bottom`,
  ).toBeLessThanOrEqual(1);

  expect(m.visualPaddingLeft, `${label} visual paddingLeft`).toBeCloseTo(28, 1);
  expectInside(m.iconRect, m.barRect, `${label} icon`);
  expect(m.iconRect.right, `${label} icon clears text inset`).toBeLessThanOrEqual(
    wrapperRect.left + m.visualPaddingLeft - 4,
  );
  expectBarChildrenCentered(m.bar, label);
  expect(wrapper.scrollTop, `${label} wrapper scrollTop`).toBe(0);
  expect(wrapper.scrollLeft, `${label} wrapper scrollLeft`).toBe(0);
  expect(document.documentElement.scrollWidth, `${label} page scrollWidth`).toBeLessThanOrEqual(
    viewportWidth,
  );

  // Tap-to-focus covers the icon and the full height/width of the input wrapper.
  const iconCenter = centerOf(m.icon);
  expect(document.elementFromPoint(iconCenter.x, iconCenter.y), `${label} hit icon`).toBe(m.input);
  expect(
    document.elementFromPoint(wrapperRect.left + wrapperRect.width * 0.5, wrapperRect.top + 3),
    `${label} hit top`,
  ).toBe(m.input);
  expect(
    document.elementFromPoint(wrapperRect.left + wrapperRect.width * 0.5, wrapperRect.bottom - 3),
    `${label} hit bottom`,
  ).toBe(m.input);
  expect(
    document.elementFromPoint(wrapperRect.right - 4, centerOf(wrapper).y),
    `${label} hit right`,
  ).toBe(m.input);

  return m;
}

describe("VibeLaneSearchField mobile and coarse-pointer sizing", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.documentElement.classList.remove("dark");
  });

  afterEach(async () => {
    await setTouchEmulation(false);
    document.documentElement.classList.remove("dark");
    vi.unstubAllGlobals();
  });

  it.each([320, 375, 430])(
    "renders compact ~12px visual text at %ipx coarse pointer with a 16px computed floor",
    async (width) => {
      await setTouchEmulation(true);
      await page.viewport(width, 420);
      expect(matchMedia("(pointer: coarse)").matches).toBe(true);

      const mounted = await mountLaneSearch();
      try {
        const initial = expectScaledLayout(mounted, width, `mobile coarse ${width}px placeholder`);

        // Real touch tap on the magnifying-glass icon focuses the input.
        const pointer = await createPointer();
        await pointer.tap(centerOf(initial.icon));
        expect(document.activeElement).toBe(initial.input);

        // Typing keeps visual text at ~12px (no size jump) and aligns count + clear cleanly.
        await act(async () => {
          await userEvent.type(initial.input, "login");
        });
        await vi.waitFor(() => {
          expect(mounted.status().textContent).toBe("2 of 4 tickets match");
        });

        const typed = expectScaledLayout(mounted, width, `mobile coarse ${width}px typed`);
        expectInside(typed.statusRect, typed.barRect, `mobile ${width}px status`);
        expect(typed.clearButton, `mobile ${width}px clear button`).not.toBeNull();
        expectInside(typed.clearRect!, typed.barRect, `mobile ${width}px clear`);
        expect(typed.clearRect!.width).toBeLessThanOrEqual(24);
        expect(typed.clearRect!.height).toBeLessThanOrEqual(24);
        expect(typed.inputRect.right).toBeLessThanOrEqual(typed.statusRect.left);
        expect(typed.statusRect.right).toBeLessThanOrEqual(typed.clearRect!.left);

        // Long input text never scrolls the clipping wrapper or widens the page.
        await act(async () => {
          await userEvent.clear(typed.input);
          await userEvent.type(typed.input, "unbreakablequery".repeat(5));
        });
        await vi.waitFor(() => {
          expect(mounted.status().textContent).toBe("0 of 4 tickets match");
        });
        expectScaledLayout(mounted, width, `mobile coarse ${width}px long query`);

        // Escape clears first (keeping focus), then blurs on the second press.
        await act(async () => {
          await userEvent.keyboard("{Escape}");
        });
        expect(mounted.input().value).toBe("");
        expect(document.activeElement).toBe(mounted.input());
        await act(async () => {
          await userEvent.keyboard("{Escape}");
        });
        expect(document.activeElement).not.toBe(mounted.input());

        // Clear button resets text and refocuses the input.
        await act(async () => {
          await userEvent.click(mounted.input());
          await userEvent.type(mounted.input(), "login");
          await userEvent.click(mounted.clearButton()!);
        });
        expect(mounted.input().value).toBe("");
        expect(document.activeElement).toBe(mounted.input());
      } finally {
        await mounted.unmount();
      }
    },
  );

  it("scales narrow fine-pointer viewports (375px) to ~12px while keeping a 16px computed floor", async () => {
    await setTouchEmulation(false);
    await page.viewport(375, 420);
    expect(matchMedia("(pointer: coarse)").matches).toBe(false);

    const mounted = await mountLaneSearch();
    try {
      expectScaledLayout(mounted, 375, "mobile fine 375px placeholder");
      await act(async () => {
        await userEvent.click(mounted.input());
        await userEvent.type(mounted.input(), "login");
      });
      await vi.waitFor(() => {
        expect(mounted.status().textContent).toBe("2 of 4 tickets match");
      });
      expectScaledLayout(mounted, 375, "mobile fine 375px typed");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps 16px floor scaled to ~12px on wide coarse-pointer viewports (landscape phone / tablet)", async () => {
    await setTouchEmulation(true);
    await page.viewport(852, 390);
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);

    const mounted = await mountLaneSearch();
    try {
      expectScaledLayout(mounted, 852, "wide coarse 852px placeholder");
      await act(async () => {
        await userEvent.click(mounted.input());
        await userEvent.type(mounted.input(), "login");
      });
      await vi.waitFor(() => {
        expect(mounted.status().textContent).toBe("2 of 4 tickets match");
      });
      expectScaledLayout(mounted, 852, "wide coarse 852px typed");
    } finally {
      await mounted.unmount();
    }
  });

  it("renders unscaled 12px text on desktop fine-pointer viewports in light and dark themes", async () => {
    await setTouchEmulation(false);
    await page.viewport(1280, 640);
    expect(matchMedia("(pointer: coarse)").matches).toBe(false);

    const mounted = await mountLaneSearch();
    try {
      for (const dark of [false, true]) {
        document.documentElement.classList.toggle("dark", dark);
        const theme = dark ? "dark" : "light";
        const m = measureSearch(mounted);
        expect(m.barRect.height, `desktop ${theme} bar height`).toBe(28);
        expect(m.computedFontSize, `desktop ${theme} computed fontSize`).toBe(12);
        expect(m.scaleX, `desktop ${theme} scaleX`).toBeCloseTo(1, 2);
        expect(m.scaleY, `desktop ${theme} scaleY`).toBeCloseTo(1, 2);
        expect(m.effectiveFontSize, `desktop ${theme} effective fontSize`).toBeCloseTo(12, 1);
        expect(m.visualPaddingLeft, `desktop ${theme} paddingLeft`).toBeCloseTo(28, 1);
        expect(m.iconRect.right, `desktop ${theme} icon clears text inset`).toBeLessThanOrEqual(
          m.inputRect.left + m.visualPaddingLeft - 4,
        );
        expectBarChildrenCentered(m.bar, `desktop ${theme}`);
        expect(
          document.elementFromPoint(centerOf(m.icon).x, centerOf(m.icon).y),
          `desktop ${theme} hit icon`,
        ).toBe(m.input);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1280);
      }

      document.documentElement.classList.remove("dark");
      await act(async () => {
        await userEvent.click(mounted.input());
        await userEvent.type(mounted.input(), "login");
      });
      await vi.waitFor(() => {
        expect(mounted.status().textContent).toBe("2 of 4 tickets match");
      });
      const typed = measureSearch(mounted);
      expectInside(typed.statusRect, typed.barRect, "desktop status");
      expectInside(typed.clearRect!, typed.barRect, "desktop clear");
      expectBarChildrenCentered(typed.bar, "desktop typed");
    } finally {
      await mounted.unmount();
    }
  });
});
