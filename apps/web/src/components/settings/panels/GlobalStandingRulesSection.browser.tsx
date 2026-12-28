import {
  DEFAULT_SERVER_SETTINGS,
  type GlobalStandingRulesImportResult,
  type GlobalStandingRulesStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../../index.css";
import { expectSeparateTargets } from "../../../../test/browserGeometry";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
  importRules: vi.fn(),
  refresh: vi.fn(),
  settings: null as unknown,
  status: null as unknown,
}));

vi.mock("../../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: unknown) => unknown) => select(fixture.settings),
}));
vi.mock("../../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "studio" }),
}));
vi.mock("../../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([["studio", { environment: { capabilities: { globalStandingRules: true } } }]]),
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: fixture.status,
    error: null,
    isPending: false,
    refresh: fixture.refresh,
  }),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    globalStandingRulesStatus: () => "status",
    updateSettings: "update",
    importGlobalStandingRules: "import",
  },
}));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "import" ? fixture.importRules : fixture.save),
}));

import { GlobalStandingRulesSection } from "./GlobalStandingRulesSection";

const STATUS: Extract<GlobalStandingRulesStatus, { state: "ready" }> = {
  state: "ready",
  hasDrift: true,
  activeFallbackSource: "codex",
  files: [
    {
      source: "claudeAgent",
      state: "present",
      byteLength: 1_240 as never,
      truncated: false,
      contentHash: "hash-claude" as never,
      differsFromOthers: true,
    },
    {
      source: "codex",
      state: "present",
      byteLength: 2_048 as never,
      truncated: false,
      contentHash: "hash-codex" as never,
      differsFromOthers: true,
    },
    {
      source: "antigravity",
      state: "missing",
      byteLength: 0 as never,
      truncated: false,
      contentHash: null,
      differsFromOthers: false,
    },
  ],
};

it("keeps layout compact and free of horizontal overflow across phone (320-430 px) and desktop in light and dark themes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let current = { ...DEFAULT_SERVER_SETTINGS, globalStandingRules: "" };
  fixture.settings = current;
  fixture.status = STATUS;
  fixture.save.mockImplementation(async ({ input }) => {
    current = { ...current, ...input.patch };
    return AsyncResult.success(current);
  });
  fixture.importRules.mockResolvedValue(
    AsyncResult.success({
      source: "codex",
      content: "Keep responses plain and verify only the affected scope." as never,
      truncated: false,
      originalByteLength: 56 as never,
    } satisfies GlobalStandingRulesImportResult),
  );

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <div className="min-h-screen bg-background p-3 text-foreground">
          <div className="mx-auto max-w-4xl">
            <GlobalStandingRulesSection />
          </div>
        </div>,
      ),
    );

    // Enter a draft rule so Save, Cancel, Clear, Refresh, and Import buttons are all enabled
    // and verified for non-overlapping visual and coarse-pointer hit targets.
    await act(async () => {
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        textarea,
        "Run targeted checks before reporting done.",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });

    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      for (const width of [320, 430, 1000]) {
        await page.viewport(width, 760);
        const { scrollWidth, clientWidth } = document.documentElement;
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

        const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
          (button) => !button.disabled,
        );
        expect(buttons.length).toBeGreaterThanOrEqual(6);
        expectSeparateTargets(buttons);
        // Keep compact controls proportional: never bloat visible buttons/pills to 44px.
        for (const button of buttons) {
          expect(button.getBoundingClientRect().height).toBeLessThanOrEqual(34);
        }

        if (import.meta.env.VITE_GLOBAL_RULES_SHOTS) {
          await Promise.allSettled(document.getAnimations().map((motion) => motion.finished));
          await page.screenshot({
            path: `${import.meta.env.VITE_GLOBAL_RULES_SHOTS}/global-rules-${width}-${dark ? "dark" : "light"}.png`,
          });
        }
      }
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    document.documentElement.classList.remove("dark");
    vi.unstubAllGlobals();
  }
});
