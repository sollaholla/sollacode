// @vitest-environment happy-dom
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useLatestRef } from "./useLatestRef";

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!NodeFS.existsSync(dir)) return out;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      collectSourceFiles(fullPath, out);
    } else if (
      (fullPath.endsWith(".ts") || fullPath.endsWith(".tsx")) &&
      !fullPath.endsWith(".test.ts") &&
      !fullPath.endsWith(".test.tsx")
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

describe("useLatestRef", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("synchronizes ref.current during commit before passive effects run", async () => {
    const seenInEffect: number[] = [];
    const holder: { read: (() => number) | null } = { read: null };

    function Probe(props: { readonly value: number }) {
      const valueRef = useLatestRef(props.value);
      useEffect(() => {
        seenInEffect.push(valueRef.current);
        holder.read = () => valueRef.current;
      }, [props.value, valueRef]);
      return <span>{props.value}</span>;
    }

    await act(async () => {
      root.render(<Probe value={1} />);
    });
    await act(async () => {
      root.render(<Probe value={2} />);
    });

    expect(seenInEffect).toEqual([1, 2]);
    expect(holder.read?.()).toBe(2);
  });

  it("forbids top-level render-phase ref.current mutations across web and mobile sources", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
    const files = [
      ...collectSourceFiles(NodePath.join(repoRoot, "apps/web/src")),
      ...collectSourceFiles(NodePath.join(repoRoot, "apps/mobile/src")),
    ];

    const violations: string[] = [];
    for (const file of files) {
      const source = NodeFS.readFileSync(file, "utf8");
      // Skip non-React imperative modules (no JSX file extension and no React hook calls).
      if (!file.endsWith(".tsx") && !/\buse[A-Z]\w*\s*\(/.test(source)) {
        continue;
      }
      const lines = source.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (/^ {2}[a-zA-Z0-9_]+\.current\s*=/.test(line)) {
          violations.push(`${NodePath.relative(repoRoot, file)}:${index + 1} ${line.trim()}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
