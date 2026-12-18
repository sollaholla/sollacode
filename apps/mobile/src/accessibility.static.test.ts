import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  if (!NodeFS.existsSync(dir)) return out;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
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
    const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
    const files = [
      ...collectTsxFiles(NodePath.join(mobileRoot, "src")),
      ...collectTsxFiles(NodePath.join(mobileRoot, "app")),
    ];

    const violations: string[] = [];
    const tagPattern = /<(Pressable|TouchableOpacity)\b/g;

    for (const file of files) {
      const source = NodeFS.readFileSync(file, "utf8");
      const relative = NodePath.relative(mobileRoot, file);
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

  it("never nests Pressable/TouchableOpacity/ScrollView/FlatList inside another Pressable or TouchableOpacity", () => {
    const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
    const files = [
      ...collectTsxFiles(NodePath.join(mobileRoot, "src")),
      ...collectTsxFiles(NodePath.join(mobileRoot, "app")),
    ];

    const violations: string[] = [];
    const tokenPattern = /<(\/?)(Pressable|TouchableOpacity|ScrollView|FlatList)\b/g;

    for (const file of files) {
      const source = NodeFS.readFileSync(file, "utf8");
      const relative = NodePath.relative(mobileRoot, file);
      const pressableStack: Array<{ tag: string; line: number }> = [];
      let match: RegExpExecArray | null;
      tokenPattern.lastIndex = 0;

      while ((match = tokenPattern.exec(source)) !== null) {
        const isClosing = match[1] === "/";
        const tag = match[2]!;
        if (isClosing) {
          if (tag === "Pressable" || tag === "TouchableOpacity") {
            const top = pressableStack.at(-1);
            if (top?.tag === tag) {
              pressableStack.pop();
            }
          }
          continue;
        }

        const end = findOpeningTagEnd(source, match.index + 1);
        if (end < 0) continue;
        const openingTag = source.slice(match.index, end + 1);
        const selfClosing = openingTag.endsWith("/>");
        const line = source.slice(0, match.index).split("\n").length;

        if (pressableStack.length > 0) {
          const parent = pressableStack.at(-1)!;
          violations.push(
            `${relative}:${line} nests <${tag}> inside <${parent.tag}> opened at line ${parent.line}`,
          );
        }

        if (!selfClosing && (tag === "Pressable" || tag === "TouchableOpacity")) {
          pressableStack.push({ tag, line });
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("never marks a View accessible when it wraps interactive controls", () => {
    const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
    const files = [
      ...collectTsxFiles(NodePath.join(mobileRoot, "src")),
      ...collectTsxFiles(NodePath.join(mobileRoot, "app")),
    ];

    const violations: string[] = [];
    const tokenPattern = /<(\/?)(View|Pressable|TouchableOpacity|TextInput|Switch)\b/g;

    for (const file of files) {
      const source = NodeFS.readFileSync(file, "utf8");
      const relative = NodePath.relative(mobileRoot, file);
      const accessibleViewStack: Array<{ depth: number; line: number }> = [];
      let viewDepth = 0;
      let match: RegExpExecArray | null;
      tokenPattern.lastIndex = 0;

      while ((match = tokenPattern.exec(source)) !== null) {
        const isClosing = match[1] === "/";
        const tag = match[2]!;
        if (isClosing) {
          if (tag === "View") {
            if (accessibleViewStack.at(-1)?.depth === viewDepth) {
              accessibleViewStack.pop();
            }
            viewDepth = Math.max(0, viewDepth - 1);
          }
          continue;
        }

        const end = findOpeningTagEnd(source, match.index + 1);
        if (end < 0) continue;
        const openingTag = source.slice(match.index, end + 1);
        const selfClosing = openingTag.endsWith("/>");
        const line = source.slice(0, match.index).split("\n").length;

        if (tag === "View") {
          if (!selfClosing) {
            viewDepth += 1;
            const isAccessibleView =
              /\baccessible(?:\s*=\s*\{true\})?(?=[\s/>])/.test(openingTag) &&
              !/\baccessible\s*=\s*\{false\}/.test(openingTag);
            if (isAccessibleView) {
              accessibleViewStack.push({ depth: viewDepth, line });
            }
          }
          continue;
        }

        if (accessibleViewStack.length > 0) {
          const parent = accessibleViewStack.at(-1)!;
          violations.push(
            `${relative}:${line} places <${tag}> inside accessible <View> opened at line ${parent.line}`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("gives compact Pressable and TouchableOpacity controls a >=44pt touch target or hitSlop", () => {
    const mobileRoot = NodePath.resolve(import.meta.dirname, "..");
    const files = [
      ...collectTsxFiles(NodePath.join(mobileRoot, "src")),
      ...collectTsxFiles(NodePath.join(mobileRoot, "app")),
    ];

    const violations: string[] = [];
    const tagPattern = /<(Pressable|TouchableOpacity)\b/g;
    const compactSizePattern =
      /(?:^|[\s"'`])(?:py-0\.5|py-1|py-1\.5|h-6|h-7|h-8|size-6|size-7|size-8)(?=[\s"'`]|$)/;
    const adequateHeightPattern =
      /(?:^|[\s"'`])(?:min-h-11|min-h-12|min-h-\[44px\]|h-11|h-12|size-11|size-12)(?=[\s"'`]|$)/;

    for (const file of files) {
      const source = NodeFS.readFileSync(file, "utf8");
      const relative = NodePath.relative(mobileRoot, file);
      let match: RegExpExecArray | null;
      tagPattern.lastIndex = 0;

      while ((match = tagPattern.exec(source)) !== null) {
        const end = findOpeningTagEnd(source, match.index + 1);
        if (end < 0) continue;
        const openingTag = source.slice(match.index, end + 1);
        if (
          /\baccessible=\{false\}/.test(openingTag) ||
          /\baccessibilityElementsHidden\b/.test(openingTag)
        ) {
          continue;
        }
        if (!compactSizePattern.test(openingTag)) continue;
        if (adequateHeightPattern.test(openingTag)) continue;
        if (/\bhitSlop\s*=/.test(openingTag)) continue;
        if (/\bminHeight\s*:\s*(?:4[4-9]|[5-9]\d)/.test(openingTag)) continue;

        const line = source.slice(0, match.index).split("\n").length;
        violations.push(`${relative}:${line} compact <${match[1]}> lacks min-h-11 or hitSlop`);
      }
    }

    expect(violations).toEqual([]);
  });
});
