// @vitest-environment happy-dom
import { preloadPatchDiff } from "@pierre/diffs/ssr";
import { expect, it, vi } from "vite-plus/test";

import { contrastRatio, relativeLuminance } from "../theme/colorThemes";
import {
  adjustDiffTokenContrast,
  adjustShikiHtmlContrast,
  syncDiffTokenContrast,
} from "./diffTokenContrast";

it.each([
  ["#6272a4", "#282a36"],
  ["#6272a4", "#51383e"],
  ["#6272a4", "#344c44"],
  ["#6272a4", "#664147"],
  ["#6272a4", "#3d6950"],
  ["#b0a397", "#f7ebe7"],
  ["#b0a397", "#edf6ed"],
  ["#919191", "#777777"],
])("corrects %s against %s to at least 4.5:1", (foreground, background) => {
  expect(contrastRatio(foreground, background)).toBeLessThan(4.5);
  const adjusted = adjustDiffTokenContrast(foreground, background)!;
  expect(contrastRatio(adjusted, background)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(adjusted, background)).toBeLessThan(4.6);
  if (foreground === "#6272a4") {
    expect(relativeLuminance(adjusted)).toBeGreaterThan(relativeLuminance(foreground));
    const red = Number.parseInt(adjusted.slice(1, 3), 16);
    const blue = Number.parseInt(adjusted.slice(5, 7), 16);
    expect(blue).toBeGreaterThan(red);
  }
});

it("keeps readable syntax colors in light and dark themes", () => {
  expect(adjustDiffTokenContrast("#ff79c6", "#282a36")).toBeNull();
  expect(adjustDiffTokenContrast("#374578", "#edf6ed")).toBeNull();
});

it("updates rendered Dracula comments independently on context, changed rows, and word highlights", async () => {
  const { prerenderedHTML } = await preloadPatchDiff({
    patch: [
      "diff --git a/Example.cs b/Example.cs",
      "--- a/Example.cs",
      "+++ b/Example.cs",
      "@@ -1,3 +1,3 @@",
      " /// <remarks>",
      "-/// Old text calls <c>Printer.Default</c>.",
      "+/// New text calls <c>Printer.Toggle</c>.",
      " /// </remarks>",
      "",
    ].join("\n"),
    options: { theme: "dracula", diffStyle: "unified", lineDiffType: "word-alt" },
  });
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = prerenderedHTML;
  document.body.append(host);

  // happy-dom cannot paint the real stylesheet. Supply known rendered colors
  // while retaining Pierre's actual row, highlight, and syntax-token markup.
  const backgrounds = new Map([
    ["context", "#282a36"],
    ["change-deletion", "#51383e"],
    ["change-addition", "#344c44"],
  ]);
  const wordBackgrounds = new Map([
    ["change-deletion", "#664147"],
    ["change-addition", "#3d6950"],
  ]);
  const computedStyle = vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
    const lineType = element.getAttribute("data-line-type") ?? "";
    const wordLineType = element
      .closest("[data-diff-span]")
      ?.closest("[data-line-type]")
      ?.getAttribute("data-line-type");
    return {
      backgroundColor:
        (wordLineType && wordBackgrounds.get(wordLineType)) ??
        backgrounds.get(lineType) ??
        "#282a36",
    } as CSSStyleDeclaration;
  });
  let pixel = "#000000";
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillStyle: "",
    fillRect(this: { fillStyle: string }) {
      const color = this.fillStyle;
      const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
      pixel = rgb
        ? `#${rgb
            .slice(1)
            .map((channel) => Number(channel).toString(16).padStart(2, "0"))
            .join("")}`
        : color;
    },
    clearRect() {},
    getImageData() {
      const suffix = Number.parseInt(pixel.slice(1), 16);
      return { data: [suffix >> 16, (suffix >> 8) & 255, suffix & 255, 255] };
    },
  } as unknown as CanvasRenderingContext2D);

  const frames: FrameRequestCallback[] = [];
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame");
  try {
    syncDiffTokenContrast(host, null, "mount");
    syncDiffTokenContrast(host, null, "update");
    expect(frames).toHaveLength(1);
    frames[0]!(0);

    const style = shadow.querySelector("style[data-diff-token-contrast]");
    const css = style?.textContent ?? "";
    for (const [lineType, background] of backgrounds) {
      const adjusted = adjustDiffTokenContrast("#6272a4", background);
      expect(css).toContain(
        `[data-line-type=${lineType}] span:not([data-diff-span], [data-diff-span] *)[style=${CSS.escape(
          "color:#6272A4",
        )}]{color:${adjusted}!important}`,
      );
    }
    for (const [lineType, background] of wordBackgrounds) {
      const adjusted = adjustDiffTokenContrast("#6272a4", background);
      expect(css).toContain(
        `[data-line-type=${lineType}] span:is([data-diff-span], [data-diff-span] *)[style=${CSS.escape(
          "color:#6272A4",
        )}]{color:${adjusted}!important}`,
      );
    }
    expect(css).not.toContain(`[data-line-type=context] span:is([data-diff-span]`);
    expect(
      css.split("\n").filter((rule) => rule.includes("[data-line-type=context]")),
    ).toHaveLength(1);
    expect(shadow.querySelector('span[style="color:#6272A4"]')).toBeTruthy();

    syncDiffTokenContrast(host, null, "update");
    syncDiffTokenContrast(host, null, "unmount");
    expect(cancelFrame).toHaveBeenCalledWith(2);
    expect(shadow.querySelector("style[data-diff-token-contrast]")).toBeNull();
  } finally {
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    computedStyle.mockRestore();
    canvas.mockRestore();
    host.remove();
  }
});

it("adjusts low-contrast inline Shiki HTML tokens to at least 4.5:1 while preserving high-contrast tokens", () => {
  const rawHtml =
    '<pre class="shiki"><code><span style="color:#6A737D">// comment</span><span style="color:#24292E">const x = 1;</span><span style="color:#E36209">123</span></code></pre>';
  const lightAdjusted = adjustShikiHtmlContrast(rawHtml, "#f4f4f5");
  expect(lightAdjusted).toContain('style="color:#24292E"');
  const adjustedColors = [...lightAdjusted.matchAll(/style="color:(#[0-9a-fA-F]{6})"/g)].map(
    (m) => m[1]!,
  );
  expect(adjustedColors).toHaveLength(3);
  for (const color of adjustedColors) {
    expect(contrastRatio(color, "#f4f4f5")).toBeGreaterThanOrEqual(4.5);
  }

  const darkRaw =
    '<pre class="shiki"><code><span style="color:#6A737D">// comment</span><span style="color:#F4F4F5">const y</span></code></pre>';
  const darkAdjusted = adjustShikiHtmlContrast(darkRaw, "#151517");
  expect(darkAdjusted).toContain('style="color:#F4F4F5"');
  const darkColors = [...darkAdjusted.matchAll(/style="color:(#[0-9a-fA-F]{6})"/g)].map(
    (m) => m[1]!,
  );
  for (const color of darkColors) {
    expect(contrastRatio(color, "#151517")).toBeGreaterThanOrEqual(4.5);
  }
});

it("immediately recalculates shadow-DOM token contrast when the root theme class flips", async () => {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML =
    '<div data-diff><div data-line data-line-type="context"><span style="color:#e6edf3">const x = 1;</span></div></div>';
  document.documentElement.className = "dark";
  document.body.append(host);

  const computedStyle = vi.spyOn(window, "getComputedStyle").mockImplementation(() => {
    const isDark = document.documentElement.classList.contains("dark");
    return {
      backgroundColor: isDark ? "rgb(21, 21, 23)" : "rgb(255, 255, 255)",
    } as CSSStyleDeclaration;
  });
  let pixel = "#000000";
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillStyle: "",
    fillRect(this: { fillStyle: string }) {
      const color = this.fillStyle;
      const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
      pixel = rgb
        ? `#${rgb
            .slice(1)
            .map((channel) => Number(channel).toString(16).padStart(2, "0"))
            .join("")}`
        : color;
    },
    clearRect() {},
    getImageData() {
      const suffix = Number.parseInt(pixel.slice(1), 16);
      return { data: [suffix >> 16, (suffix >> 8) & 255, suffix & 255, 255] };
    },
  } as unknown as CanvasRenderingContext2D);
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });

  try {
    syncDiffTokenContrast(host, null, "mount");
    // In dark mode, #e6edf3 on #151517 already exceeds 4.5:1 -> no override needed.
    expect(shadow.querySelector("style[data-diff-token-contrast]")).toBeNull();

    // Flip root theme from dark to light before Shiki finishes re-highlighting.
    document.documentElement.className = "";
    await Promise.resolve();

    const style = shadow.querySelector("style[data-diff-token-contrast]");
    expect(style?.textContent).toContain("color:");
    const match = /color:(#[0-9a-f]{6})!important/.exec(style?.textContent ?? "");
    expect(match).not.toBeNull();
    expect(contrastRatio(match![1]!, "#ffffff")).toBeGreaterThanOrEqual(4.5);

    syncDiffTokenContrast(host, null, "unmount");
    expect(shadow.querySelector("style[data-diff-token-contrast]")).toBeNull();
  } finally {
    requestFrame.mockRestore();
    computedStyle.mockRestore();
    canvas.mockRestore();
    document.documentElement.className = "";
    host.remove();
  }
});

it("preserves background-color and border-color while adjusting foreground color in Shiki HTML style attributes", () => {
  const input =
    '<pre class="shiki pierre-light" style="background-color:#ffffff;color:#aaaaaa" tabindex="0"><span style="background-color:#ffffff; border-color:#cccccc; color:#bbbbbb">x</span></pre>';
  const output = adjustShikiHtmlContrast(input, "#f4f4f5");

  expect(output).toContain('style="background-color:#ffffff;color:#');
  expect(output).toContain("border-color:#cccccc;");
  expect(output).not.toContain("background-color:#707070");
  expect(output).not.toContain("color:#aaaaaa");
  expect(output).not.toContain("color:#bbbbbb");

  const fgColors = [...output.matchAll(/(?:^|;\s*)color:(#[0-9a-f]{6})\b/gi)].map((m) => m[1]!);
  expect(fgColors.length).toBe(2);
  for (const color of fgColors) {
    expect(contrastRatio(color, "#f4f4f5")).toBeGreaterThanOrEqual(4.5);
  }
});
