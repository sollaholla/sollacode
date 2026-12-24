// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { TYPE_SCALE_SIZES } from "./lib/typeScale";

const SOURCE = import.meta.dirname;

/** Two provider initials have to fit a 12-14px circle, below the smallest step. */
const FIXED_SIZES: Record<string, ReadonlyArray<string>> = {
  "components/chat/ProviderInstanceIcon.tsx": ["text-[8px]"],
  "components/chat/ProviderModelPicker.tsx": ["text-[7px]"],
  "components/settings/ProviderInstanceCard.tsx": ["text-[7px]"],
};

const HELP = `Use the type scale from src/index.css instead of a one-off size:
  10px or less  text-micro
  11px          text-caption
  12px          text-xs
  13px          text-body
  14px          text-sm
  16px          text-base
Round a half size down. If a size really must be fixed, add it to FIXED_SIZES here and say why beside it.`;

describe("type scale", () => {
  it("tells cn about every size the theme adds, and no others", () => {
    const theme = NodeFS.readFileSync(NodePath.join(SOURCE, "index.css"), "utf8");
    const declared = [...theme.matchAll(/^\s*--text-([a-z]+):\s*[\d.]+rem;/gmu)].map(
      (match) => match[1],
    );
    expect(declared.toSorted()).toEqual([...TYPE_SCALE_SIZES].toSorted());
  });

  it("has no one-off text sizes in the app", () => {
    const offenders: string[] = [];
    for (const entry of NodeFS.readdirSync(SOURCE, { recursive: true, encoding: "utf8" })) {
      const file = entry.replaceAll("\\", "/");
      if (!/\.tsx?$/u.test(file) || /\.(?:test|browser)\.tsx?$/u.test(file)) continue;
      const contents = NodeFS.readFileSync(NodePath.join(SOURCE, entry), "utf8");
      for (const [size] of contents.matchAll(/text-\[\.?\d[\d.]*(?:px|rem)\]/gu)) {
        if (!FIXED_SIZES[file]?.includes(size)) offenders.push(`${file}: ${size}`);
      }
    }
    expect(offenders, `${HELP}\n${offenders.join("\n")}`).toEqual([]);
  });
});
