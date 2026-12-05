import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsxFiles(fullPath, out);
    } else if (fullPath.endsWith(".tsx") && !fullPath.endsWith(".test.tsx")) {
      out.push(fullPath);
    }
  }
  return out;
}

function findOpeningTagEnd(source: string, startIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = startIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (quote) {
      if (ch === "\\" && quote !== "`") {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    } else if (ch === ">" && depth === 0) {
      return index;
    }
  }
  return -1;
}

describe("mobile interactive accessibility contract", () => {
  it("gives every Pressable and TouchableOpacity an explicit accessibilityRole and accessible name", () => {
    const mobileRoot = path.resolve(import.meta.dirname, "..");
    const files = [
      ...collectTsxFiles(path.join(mobileRoot, "src")),
      ...collectTsxFiles(path.join(mobileRoot, "app")),
    ];

    const violations: string[] = [];
    const tagPattern = /<(Pressable|TouchableOpacity)\b/g;

    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      const relative = path.relative(mobileRoot, file);
      let match: RegExpExecArray | null;
      tagPattern.lastIndex = 0;

      while ((match = tagPattern.exec(source)) !== null) {
        const end = findOpeningTagEnd(source, match.index + 1);
        if (end < 0) continue;
        const openingTag = source.slice(match.index, end + 1);
        if (/\.\.\./.test(openingTag)) continue;
        if (
          /\baccessible=\{false\}/.test(openingTag) ||
          /\baccessibilityElementsHidden\b/.test(openingTag)
        ) {
          continue;
        }

        const line = source.slice(0, match.index).split("\n").length;
        const hasRole = /\baccessibilityRole\s*=/.test(openingTag) || /\brole\s*=/.test(openingTag);
        const hasLabel = /\baccessibilityLabel\s*=/.test(openingTag);

        const selfClosing = openingTag.endsWith("/>");
        const closeIndex = selfClosing ? end : source.indexOf(`</${match[1]}>`, end);
        const body = closeIndex > end ? source.slice(end + 1, Math.min(closeIndex, end + 600)) : "";
        const hasTextChild = /<(?:App)?Text\b/.test(body);

        if (!hasRole) {
          violations.push(`${relative}:${line} missing accessibilityRole`);
        }
        if (!hasLabel && !hasTextChild) {
          violations.push(`${relative}:${line} icon-only control missing accessibilityLabel`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
