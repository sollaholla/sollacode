import "../../index.css";

import { ChevronDownIcon, PlayIcon, RotateCcwIcon, SquareIcon } from "lucide-react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { Button } from "./button";
import { Select, SelectTrigger, SelectValue } from "./select";

describe("Colored wire/outline button icon color (browser)", () => {
  it("matches icon color to button text color in light and dark modes while preserving neutral outline buttons", async () => {
    await page.viewport(960, 420);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderScene = async (dark: boolean) => {
      document.documentElement.classList.toggle("dark", dark);
      await act(async () => {
        root.render(
          <div className="flex min-h-[360px] flex-col gap-4 bg-background p-6 text-foreground">
            <div className="text-xs font-medium text-muted-foreground">
              {dark ? "Dark mode" : "Light mode"} — wire/outline icon color parity
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button data-testid="btn-neutral" variant="outline" size="xs" className="text-xs">
                <PlayIcon className="size-2.5" aria-hidden="true" />
                Neutral
              </Button>
              <Button
                data-testid="btn-amber"
                variant="outline"
                size="xs"
                className="border-amber-500/45 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
              >
                <PlayIcon className="size-2.5" aria-hidden="true" />
                Resume
              </Button>
              <Button
                data-testid="btn-sky"
                variant="outline"
                size="xs"
                className="border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
              >
                <PlayIcon className="size-2.5" aria-hidden="true" />
                Start
                <ChevronDownIcon className="size-2.5 opacity-75" aria-hidden="true" />
              </Button>
              <Button
                data-testid="btn-emerald"
                variant="outline"
                size="xs"
                className="border-emerald-500/40 bg-emerald-500/10 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200"
              >
                <PlayIcon className="size-2.5" aria-hidden="true" />
                Ready
              </Button>
              <Button
                data-testid="btn-rose"
                variant="outline"
                size="xs"
                className="border-rose-500/40 bg-rose-500/10 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
              >
                <RotateCcwIcon className="size-2.5" aria-hidden="true" />
                Retry
              </Button>
              <Button
                data-testid="btn-destructive"
                variant="outline"
                size="xs"
                className="border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/20"
              >
                <SquareIcon className="size-2.5" aria-hidden="true" />
                Stop
              </Button>
              <Button
                data-testid="btn-amber-disabled"
                variant="outline"
                size="xs"
                disabled
                className="border-amber-500/45 bg-amber-500/10 text-amber-800 dark:text-amber-200"
              >
                <PlayIcon className="size-2.5" aria-hidden="true" />
                Resume (disabled)
              </Button>
              <Button
                data-testid="btn-explicit-svg"
                variant="outline"
                size="xs"
                className="border-amber-500/45 bg-amber-500/10 text-amber-800 dark:text-amber-200"
              >
                <PlayIcon className="size-2.5 text-emerald-600" aria-hidden="true" />
                Explicit SVG
              </Button>
            </div>
          </div>,
        );
      });
    };

    try {
      for (const dark of [false, true]) {
        await renderScene(dark);

        const neutral = container.querySelector<HTMLButtonElement>('[data-testid="btn-neutral"]')!;
        const neutralSvg = neutral.querySelector("svg")!;
        expect(getComputedStyle(neutralSvg).color).not.toBe(getComputedStyle(neutral).color);
        expect(Number(getComputedStyle(neutralSvg).opacity)).toBeCloseTo(0.8, 2);

        for (const id of [
          "btn-amber",
          "btn-sky",
          "btn-emerald",
          "btn-rose",
          "btn-destructive",
          "btn-amber-disabled",
        ]) {
          const btn = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
          const svgs = [...btn.querySelectorAll("svg")];
          expect(svgs.length).toBeGreaterThan(0);
          const btnColor = getComputedStyle(btn).color;
          const primarySvg = svgs[0]!;
          expect(getComputedStyle(primarySvg).color).toBe(btnColor);
          expect(Number(getComputedStyle(primarySvg).opacity)).toBeCloseTo(1, 2);
        }

        // Trailing icon with explicit opacity-75 keeps its intentional dimmed opacity while matching color.
        const sky = container.querySelector<HTMLButtonElement>('[data-testid="btn-sky"]')!;
        const chevron = sky.querySelectorAll("svg")[1]!;
        expect(getComputedStyle(chevron).color).toBe(getComputedStyle(sky).color);
        expect(Number(getComputedStyle(chevron).opacity)).toBeCloseTo(0.75, 2);

        // Hover keeps icon color aligned with text color.
        await page.getByTestId("btn-amber").hover();
        const amber = container.querySelector<HTMLButtonElement>('[data-testid="btn-amber"]')!;
        expect(getComputedStyle(amber.querySelector("svg")!).color).toBe(
          getComputedStyle(amber).color,
        );

        // Disabled wire button preserves matching icon color and uniform disabled opacity.
        const disabledAmber = container.querySelector<HTMLButtonElement>(
          '[data-testid="btn-amber-disabled"]',
        )!;
        expect(Number(getComputedStyle(disabledAmber).opacity)).toBeCloseTo(0.64, 2);

        // Explicit SVG text-* class override is respected.
        const explicitBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="btn-explicit-svg"]',
        )!;
        expect(getComputedStyle(explicitBtn.querySelector("svg")!).color).not.toBe(
          getComputedStyle(explicitBtn).color,
        );
        if (import.meta.env.VITE_CAPTURE_BUTTON_SHOTS === "1") {
          await page.screenshot({
            path: `../../../../../.solla-cache/wire-buttons-${dark ? "dark" : "light"}.png`,
          });
        }
      }
    } finally {
      document.documentElement.classList.remove("dark");
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});

describe("Compact button sizes (browser)", () => {
  it("keeps 12px text in xs and sm buttons and pickers at phone and desktop widths, and leaves the default size alone", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <>
            <Button data-testid="xs" size="xs">
              <PlayIcon aria-hidden="true" />
              Start
            </Button>
            <Button data-testid="sm" size="sm">
              <PlayIcon aria-hidden="true" />
              Start
            </Button>
            <Button
              data-testid="caption"
              size="xs"
              className="text-caption text-muted-foreground sm:text-caption"
            >
              <PlayIcon aria-hidden="true" />
              Start
            </Button>
            <Button data-testid="default">
              <PlayIcon aria-hidden="true" />
              Start
            </Button>
            {(["xs", "sm"] as const).map((size) => (
              <Select key={size} defaultValue="main">
                <SelectTrigger data-testid={`select-${size}`} size={size} aria-label="Branch">
                  <PlayIcon aria-hidden="true" />
                  <SelectValue />
                </SelectTrigger>
              </Select>
            ))}
          </>,
        );
      });
      const measure = (testId: string) => {
        const button = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
        return {
          text: getComputedStyle(button).fontSize,
          icon: button.querySelector("svg")!.getBoundingClientRect().width,
          height: button.getBoundingClientRect().height,
        };
      };
      await page.viewport(960, 420);
      expect(measure("xs")).toEqual({ text: "12px", icon: 14, height: 24 });
      expect(measure("sm")).toEqual({ text: "12px", icon: 14, height: 28 });
      // A scale size survives beside a text color and replaces the button's own size.
      expect(measure("caption")).toEqual({ text: "11px", icon: 14, height: 24 });
      expect(measure("default")).toEqual({ text: "14px", icon: 16, height: 32 });
      expect(measure("select-xs")).toEqual({ text: "12px", icon: 14, height: 24 });
      expect(measure("select-sm")).toMatchObject({ text: "12px", height: 28 });
      await page.viewport(375, 420);
      expect(measure("select-xs")).toEqual({ text: "12px", icon: 14, height: 28 });
      expect(measure("select-sm")).toMatchObject({ text: "12px", height: 32 });
      expect(measure("xs")).toEqual({ text: "12px", icon: 14, height: 28 });
      expect(measure("sm")).toEqual({ text: "12px", icon: 14, height: 30 });
      expect(measure("caption")).toEqual({ text: "11px", icon: 14, height: 28 });
      expect(measure("default")).toEqual({ text: "16px", icon: 18, height: 34 });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
