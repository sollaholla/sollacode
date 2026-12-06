// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

function readSource(relativePath: string): string {
  return NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

describe("SidebarV2Row hidden hover action pointer-events", () => {
  it("keeps opacity-0 slim-row actions non-interactive until hovered or focused", () => {
    const source = readSource("./SidebarV2Row.tsx");
    for (const label of ["Wake thread now", "Un-settle thread", "Settle thread"]) {
      const idx = source.indexOf(`aria-label="${label}"`);
      expect(idx, `expected button with aria-label="${label}"`).toBeGreaterThan(-1);
      const classMatch = source.slice(idx, idx + 700).match(/className="([^"]+)"/);
      expect(classMatch, `expected className for ${label}`).not.toBeNull();
      const cls = classMatch![1]!;
      expect(cls).toContain("opacity-0");
      expect(cls).toContain("pointer-events-none");
      expect(cls).not.toMatch(/(?:^|\s)pointer-events-auto(?:\s|$)/);
      expect(cls).toContain("focus-visible:pointer-events-auto");
      expect(cls).toContain("group-hover/v2-row:pointer-events-auto");
    }
  });

  it("keeps the card-row Snooze/Settle action group non-interactive until hovered, focused, or open", () => {
    const rowSource = readSource("./SidebarV2Row.tsx");
    const partsSource = readSource("./SidebarV2RowParts.tsx");

    expect(rowSource).toContain(
      "pointer-events-none absolute inset-y-0 right-0 z-10 flex items-stretch gap-1 opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:static focus-within:opacity-100 group-hover/v2-row:pointer-events-auto group-hover/v2-row:static group-hover/v2-row:opacity-100",
    );
    expect(rowSource).toContain('snoozeMenuOpen && "pointer-events-auto static opacity-100"');

    // Child Snooze and Settle triggers inherit pointer-events from their wrapper so
    // they cannot intercept taps/clicks while the wrapper is opacity-0.
    const snoozeIdx = partsSource.indexOf('aria-label="Snooze thread"');
    expect(snoozeIdx).toBeGreaterThan(-1);
    const snoozeClass = partsSource.slice(snoozeIdx, snoozeIdx + 900).match(/className="([^"]+)"/);
    expect(snoozeClass).not.toBeNull();
    expect(snoozeClass![1]).not.toContain("pointer-events-auto");

    const cardSettleIdx = rowSource.lastIndexOf('aria-label="Settle thread"');
    expect(cardSettleIdx).toBeGreaterThan(-1);
    const cardSettleClass = rowSource
      .slice(cardSettleIdx, cardSettleIdx + 900)
      .match(/className="([^"]+)"/);
    expect(cardSettleClass).not.toBeNull();
    expect(cardSettleClass![1]).not.toContain("pointer-events-auto");
  });
});
