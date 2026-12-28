// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import {
  GlobalStandingRules as GlobalStandingRulesSchema,
  MAX_GLOBAL_STANDING_RULES_BYTES,
  ProviderDriverKind,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect } from "vite-plus/test";

import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import {
  boundGlobalStandingRules,
  formatGlobalStandingRulesBlock,
  GLOBAL_STANDING_RULES_DRIVER_POLICY,
  GlobalStandingRules,
  globalStandingRulesPolicyForDriver,
  SOLLA_GLOBAL_RULES_CLOSE,
  SOLLA_GLOBAL_RULES_OPEN,
} from "./globalStandingRules.ts";

const decodeGlobalStandingRules = Schema.decodeUnknownSync(GlobalStandingRulesSchema);

const makeTempHome = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-global-rules-home-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
);

async function writeRelativeFile(root: string, relativePath: string, content: string) {
  const fullPath = NodePath.join(root, relativePath);
  await NodeFSP.mkdir(NodePath.dirname(fullPath), { recursive: true });
  await NodeFSP.writeFile(fullPath, content, "utf8");
  return fullPath;
}

describe("boundGlobalStandingRules", () => {
  it("returns trimmed text unchanged when within 16 KiB", () => {
    const result = boundGlobalStandingRules("  Line one\nLine two  \n");
    expect(result.truncated).toBe(false);
    expect(result.content).toBe("Line one\nLine two");
    expect(result.byteLength).toBe(Buffer.byteLength("Line one\nLine two", "utf8"));
  });

  it("cuts oversized rules cleanly at a line boundary with a truncation notice", () => {
    const lines = Array.from(
      { length: 400 },
      (_, index) => `Rule ${String(index + 1).padStart(3, "0")}: Always keep verification focused.`,
    );
    const raw = lines.join("\n");
    const rawBytes = Buffer.byteLength(raw, "utf8");
    expect(rawBytes).toBeGreaterThan(MAX_GLOBAL_STANDING_RULES_BYTES);

    const bounded = boundGlobalStandingRules(raw);
    expect(bounded.truncated).toBe(true);
    expect(bounded.byteLength).toBeLessThanOrEqual(MAX_GLOBAL_STANDING_RULES_BYTES);
    expect(Buffer.byteLength(bounded.content, "utf8")).toBeLessThanOrEqual(
      MAX_GLOBAL_STANDING_RULES_BYTES,
    );
    expect(bounded.originalByteLength).toBe(rawBytes);
    expect(bounded.content).toContain("truncated to 16 KiB");
    expect(bounded.content).toContain(rawBytes.toLocaleString("en-US"));

    // Confirm the cut did not slice through the middle of a numbered rule line.
    const bodyBeforeNotice = bounded.content.split("\n\n<!-- Solla Code:")[0]!;
    const lastKeptLine = bodyBeforeNotice.split("\n").at(-1)!;
    expect(lastKeptLine).toMatch(/^Rule \d{3}: Always keep verification focused\.$/);

    // Output must always satisfy the ServerSettings contract schema.
    expect(decodeGlobalStandingRules(bounded.content)).toBe(bounded.content);
  });

  it("bounds multi-byte UTF-8 content without corrupting characters", () => {
    const line = "规则 🎯 keep communication plain and direct.";
    const raw = Array.from({ length: 450 }, (_, index) => `${index + 1}. ${line}`).join("\n");
    const bounded = boundGlobalStandingRules(raw);
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.content, "utf8")).toBeLessThanOrEqual(
      MAX_GLOBAL_STANDING_RULES_BYTES,
    );
    expect(bounded.content).not.toContain("\uFFFD");
    expect(decodeGlobalStandingRules(bounded.content)).toBe(bounded.content);
  });
});

describe("GLOBAL_STANDING_RULES_DRIVER_POLICY", () => {
  it("defines an explicit decision for every built-in driver", () => {
    for (const driver of BUILT_IN_DRIVERS) {
      expect(Object.hasOwn(GLOBAL_STANDING_RULES_DRIVER_POLICY, driver.driverKind)).toBe(true);
    }
    expect(globalStandingRulesPolicyForDriver("claudeAgent")).toEqual({
      mode: "native",
      nativeSource: "claudeAgent",
    });
    expect(globalStandingRulesPolicyForDriver("codex")).toEqual({
      mode: "native",
      nativeSource: "codex",
    });
    expect(globalStandingRulesPolicyForDriver("antigravity")).toEqual({
      mode: "native-or-fallback",
      nativeSource: "antigravity",
      fallbackOrder: ["codex", "claudeAgent"],
    });
    for (const driver of ["cursor", "grok", "opencode", "kimi", "muse", "deepcode", "customFork"]) {
      expect(globalStandingRulesPolicyForDriver(driver)).toEqual({
        mode: "fallback",
        fallbackOrder: ["codex", "claudeAgent", "antigravity"],
      });
    }
  });
});

describe("GlobalStandingRules service", () => {
  it.effect(
    "delivers configured Settings rules to every provider without reading native files",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* makeTempHome;
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".claude/CLAUDE.md", "Native Claude rule"),
        );
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".codex/AGENTS.md", "Native Codex rule"),
        );
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".gemini/GEMINI.md", "Native Antigravity rule"),
        );

        const service = yield* GlobalStandingRules;
        for (const driver of [
          "claudeAgent",
          "codex",
          "antigravity",
          "cursor",
          "grok",
          "opencode",
          "kimi",
          "muse",
          "deepcode",
        ]) {
          const resolved = yield* service.resolveForDriver(
            ProviderDriverKind.make(driver),
            "Unified standing rule from Settings.",
          );
          expect(resolved).not.toBeNull();
          expect(resolved?.source).toBe("settings");
          expect(resolved?.content).toBe("Unified standing rule from Settings.");
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          GlobalStandingRules.layer({ homeDir: NodePath.join(NodeOS.tmpdir(), "unused-path") }),
        ),
      ),
  );

  it.effect(
    "falls back read-only for Antigravity and non-native providers while never double-injecting Claude or Codex",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* makeTempHome;
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".claude/CLAUDE.md", "Claude global standing rule"),
        );
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".codex/AGENTS.md", "Codex global standing rule"),
        );

        const service = yield* GlobalStandingRules.pipe(
          Effect.provide(GlobalStandingRules.layer({ homeDir })),
        );

        // Claude and Codex keep using their native files with zero double-injection.
        expect(yield* service.resolveForDriver("claudeAgent", "")).toBeNull();
        expect(yield* service.resolveForDriver("codex", "")).toBeNull();

        // Antigravity has no ~/.gemini/GEMINI.md yet -> inherits Codex first.
        const agyFromCodex = yield* service.resolveForDriver("antigravity", "");
        expect(agyFromCodex?.source).toBe("codex");
        expect(agyFromCodex?.content).toBe("Codex global standing rule");

        // Other providers follow Codex -> Claude -> Antigravity.
        for (const driver of ["cursor", "grok", "opencode", "kimi", "muse", "deepcode"]) {
          const resolved = yield* service.resolveForDriver(driver, "");
          expect(resolved?.source).toBe("codex");
          expect(resolved?.content).toBe("Codex global standing rule");
        }

        // Whitespace-only ~/.gemini/GEMINI.md still triggers fallback cleanly.
        yield* Effect.promise(() => writeRelativeFile(homeDir, ".gemini/GEMINI.md", "   \n\t  "));
        const agyWhenGeminiEmpty = yield* service.resolveForDriver("antigravity", "");
        expect(agyWhenGeminiEmpty?.source).toBe("codex");

        // Removing Codex falls back to Claude for Antigravity.
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(homeDir, ".codex/AGENTS.md")));
        const agyFromClaude = yield* service.resolveForDriver("antigravity", "");
        expect(agyFromClaude?.source).toBe("claudeAgent");
        expect(agyFromClaude?.content).toBe("Claude global standing rule");

        // Once ~/.gemini/GEMINI.md is present and non-empty, Antigravity is not double-injected.
        yield* Effect.promise(() =>
          writeRelativeFile(homeDir, ".gemini/GEMINI.md", "Antigravity native rule"),
        );
        expect(yield* service.resolveForDriver("antigravity", "")).toBeNull();

        // If only GEMINI.md exists, other providers still inherit it read-only.
        yield* Effect.promise(() => NodeFSP.rm(NodePath.join(homeDir, ".claude/CLAUDE.md")));
        const cursorFromGemini = yield* service.resolveForDriver("cursor", "");
        expect(cursorFromGemini?.source).toBe("antigravity");
        expect(cursorFromGemini?.content).toBe("Antigravity native rule");
      }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects symlinks escaping homeDir while allowing symlinks inside homeDir, and bounds huge files on disk",
    () =>
      Effect.gen(function* () {
        const homeDir = yield* makeTempHome;
        const outsideDir = yield* makeTempHome;
        const outsideSecret = yield* Effect.promise(() =>
          writeRelativeFile(outsideDir, "secret.md", "Outside home secret"),
        );
        const insideDotfile = yield* Effect.promise(() =>
          writeRelativeFile(homeDir, "dotfiles/shared-rules.md", "Safe inside-home symlink rules"),
        );

        // Escaping symlink for Codex -> treated as unreadable.
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(homeDir, ".codex"), { recursive: true });
          await NodeFSP.symlink(outsideSecret, NodePath.join(homeDir, ".codex/AGENTS.md"));
        });
        // Safe in-home symlink for Claude -> readable.
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(homeDir, ".claude"), { recursive: true });
          await NodeFSP.symlink(insideDotfile, NodePath.join(homeDir, ".claude/CLAUDE.md"));
        });

        const service = yield* GlobalStandingRules.pipe(
          Effect.provide(GlobalStandingRules.layer({ homeDir })),
        );

        // Antigravity skips the unsafe Codex symlink and inherits Claude's safe symlink.
        const resolved = yield* service.resolveForDriver("antigravity", "");
        expect(resolved?.source).toBe("claudeAgent");
        expect(resolved?.content).toBe("Safe inside-home symlink rules");

        const status = yield* service.inspectStatus;
        expect(status.files.find((f) => f.source === "codex")?.state).toBe("unreadable");
        expect(status.files.find((f) => f.source === "claudeAgent")?.state).toBe("present");
        expect(status.files.find((f) => f.source === "antigravity")?.state).toBe("missing");
        expect(status.hasDrift).toBe(true);
        expect(status.activeFallbackSource).toBe("claudeAgent");

        // Importing the unsafe symlink fails with a path-free error.
        const importError = yield* service.importFromSource("codex").pipe(Effect.flip);
        expect(importError.message).toContain("Codex (AGENTS.md)");
        expect(importError.message).not.toContain(homeDir);
        expect(importError.message).not.toContain(outsideDir);

        // Oversized native file (~28 KiB) is bounded cleanly and passes schema validation.
        const hugeContent = Array.from(
          { length: 700 },
          (_, index) => `Standing line ${index + 1}: keep workspace clean.`,
        ).join("\n");
        const hugeBytes = Buffer.byteLength(hugeContent, "utf8");
        expect(hugeBytes).toBeGreaterThan(24 * 1024);
        yield* Effect.promise(() => writeRelativeFile(homeDir, ".gemini/GEMINI.md", hugeContent));

        const imported = yield* service.importFromSource("antigravity");
        expect(imported.truncated).toBe(true);
        expect(imported.originalByteLength).toBe(hugeBytes);
        expect(Buffer.byteLength(imported.content, "utf8")).toBeLessThanOrEqual(
          MAX_GLOBAL_STANDING_RULES_BYTES,
        );
        expect(imported.content).toContain("truncated to 16 KiB");
        expect(decodeGlobalStandingRules(imported.content)).toBe(imported.content);

        // Native file on disk must remain untouched (read-only guarantee).
        const onDisk = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(homeDir, ".gemini/GEMINI.md"), "utf8"),
        );
        expect(onDisk).toBe(hugeContent);
      }).pipe(Effect.scoped),
  );

  it.effect("reports drift and live updates across inspectStatus calls", () =>
    Effect.gen(function* () {
      const homeDir = yield* makeTempHome;
      const service = yield* GlobalStandingRules.pipe(
        Effect.provide(GlobalStandingRules.layer({ homeDir })),
      );

      // Nothing exists yet -> no drift.
      const emptyStatus = yield* service.inspectStatus;
      expect(emptyStatus.hasDrift).toBe(false);
      expect(emptyStatus.activeFallbackSource).toBeNull();

      // Claude and Codex agree, Antigravity missing -> drift because Antigravity is missing.
      yield* Effect.promise(() => writeRelativeFile(homeDir, ".claude/CLAUDE.md", "Shared rule"));
      yield* Effect.promise(() => writeRelativeFile(homeDir, ".codex/AGENTS.md", "Shared rule"));
      const partialStatus = yield* service.inspectStatus;
      expect(partialStatus.hasDrift).toBe(true);
      expect(partialStatus.activeFallbackSource).toBe("codex");
      expect(partialStatus.files.every((f) => !f.differsFromOthers)).toBe(true);

      // Antigravity has stale divergent rules -> flagged as differsFromOthers.
      yield* Effect.promise(() => writeRelativeFile(homeDir, ".gemini/GEMINI.md", "Older rule"));
      const divergentStatus = yield* service.inspectStatus;
      expect(divergentStatus.hasDrift).toBe(true);
      expect(divergentStatus.files.find((f) => f.source === "antigravity")?.differsFromOthers).toBe(
        true,
      );
      expect(divergentStatus.files.find((f) => f.source === "codex")?.differsFromOthers).toBe(
        false,
      );

      // All three match -> no drift.
      yield* Effect.promise(() => writeRelativeFile(homeDir, ".gemini/GEMINI.md", "Shared rule"));
      const alignedStatus = yield* service.inspectStatus;
      expect(alignedStatus.hasDrift).toBe(false);
      expect(alignedStatus.files.every((f) => !f.differsFromOthers)).toBe(true);
    }).pipe(Effect.scoped),
  );

  it("wraps rules clearly and warns never to copy them into repo files", () => {
    const wrapped = formatGlobalStandingRulesBlock({
      content: "Never push without explicit permission.",
      source: "settings",
      reason: "initial",
    });
    expect(wrapped.startsWith(SOLLA_GLOBAL_RULES_OPEN)).toBe(true);
    expect(wrapped.endsWith(SOLLA_GLOBAL_RULES_CLOSE)).toBe(true);
    expect(wrapped).toContain("never write or copy them into repository instruction files");
    expect(wrapped).toContain("Never push without explicit permission.");
  });
});
