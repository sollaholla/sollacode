import { expect } from "vite-plus/test";

export const inBrowser = typeof window !== "undefined" && "__vitest_browser_runner__" in window;
export const phoneInset = 34;

/** Override the environment value in compiled CSS while leaving the layout rules intact. */
export async function simulateBottomSafeArea() {
  await import("../src/index.css");
  const restore: Array<() => void> = [];
  function visit(rules: CSSRuleList) {
    for (const rule of rules) {
      const { style, cssRules } = rule as CSSRule & {
        style?: CSSStyleDeclaration;
        cssRules?: CSSRuleList;
      };
      if (style) {
        for (const property of Array.from(style)) {
          const original = style.getPropertyValue(property);
          const simulated = original.replace(
            /env\(safe-area-inset-bottom(?:,\s*0px)?\)/g,
            `${phoneInset}px`,
          );
          if (simulated === original) continue;
          const priority = style.getPropertyPriority(property);
          style.setProperty(property, simulated, priority);
          restore.push(() => style.setProperty(property, original, priority));
        }
      }
      if (cssRules) visit(cssRules);
    }
  }
  for (const sheet of document.styleSheets) {
    if (!sheet.href || new URL(sheet.href).origin === location.origin) visit(sheet.cssRules);
  }
  expect(restore.length).toBeGreaterThan(0);
  return () => restore.forEach((reset) => reset());
}

export function expectSafeScrollport(scrollport: HTMLElement, target: HTMLElement) {
  const edge = innerHeight - phoneInset;
  // Place a middle card across the clip edge so both probes test the same card's geometry.
  scrollport.scrollTop += target.getBoundingClientRect().top - (edge - 16);
  expect(scrollport.scrollTop).toBeGreaterThan(0);
  expect(scrollport.scrollTop).toBeLessThan(scrollport.scrollHeight - scrollport.clientHeight);
  expect(scrollport.getBoundingClientRect().bottom).toBeCloseTo(edge, 0);

  const bounds = target.getBoundingClientRect();
  expect(bounds.top).toBeLessThan(edge - 4);
  expect(bounds.bottom).toBeGreaterThan(edge + 8);
  const x = bounds.left + bounds.width / 2;
  expect(target.contains(document.elementFromPoint(x, edge - 4))).toBe(true);
  expect(scrollport.contains(document.elementFromPoint(x, edge + 8))).toBe(false);
}
