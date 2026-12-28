// @vitest-environment happy-dom

import {
  EnvironmentAuthorizationError,
  GlobalStandingRulesError,
  type GlobalStandingRulesImportResult,
  type GlobalStandingRulesStatus,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  MAX_GLOBAL_STANDING_RULES_BYTES,
} from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
  importRules: vi.fn(),
  refresh: vi.fn(),
  settings: null as unknown,
  status: null as unknown,
  supported: true,
}));

vi.mock("../../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: unknown) => unknown) => select(fixture.settings),
}));
vi.mock("../../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "studio" }),
}));
vi.mock("../../../state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      ["studio", { environment: { capabilities: { globalStandingRules: fixture.supported } } }],
    ]),
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === null ? null : fixture.status,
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

import {
  describeNativeFilesSummary,
  GlobalStandingRulesSection,
} from "./GlobalStandingRulesSection";

const DRIFT_STATUS: Extract<GlobalStandingRulesStatus, { state: "ready" }> = {
  state: "ready",
  hasDrift: true,
  activeFallbackSource: "codex",
  files: [
    {
      source: "claudeAgent",
      state: "present",
      byteLength: 512 as never,
      truncated: false,
      contentHash: "hash-claude" as never,
      differsFromOthers: true,
    },
    {
      source: "codex",
      state: "present",
      byteLength: 1024 as never,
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

async function mountSection(settings: ServerSettingsPatch = {}) {
  let current = { ...DEFAULT_SERVER_SETTINGS, ...settings };
  fixture.settings = current;
  fixture.save.mockImplementation(async ({ input }) => {
    current = { ...current, ...input.patch };
    return AsyncResult.success(current);
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => act(async () => root.render(<GlobalStandingRulesSection />));
  await render();

  const textarea = () => container.querySelector<HTMLTextAreaElement>("textarea");
  const buttonByText = (text: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === text,
    );

  return {
    container,
    textarea,
    buttonByText,
    alert: () => container.querySelector('[role="alert"]')?.textContent ?? "",
    statuses: () =>
      Array.from(container.querySelectorAll('[role="status"]')).map(
        (node) => node.textContent ?? "",
      ),
    patches: () => fixture.save.mock.calls.map(([call]) => call.input.patch),
    type: (value: string) =>
      act(async () => {
        const element = textarea()!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          element,
          value,
        );
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    submit: () =>
      act(async () => {
        container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }),
    click: (button: HTMLButtonElement) => act(async () => button.click()),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("GlobalStandingRulesSection", () => {
  let view: Awaited<ReturnType<typeof mountSection>>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.status = DRIFT_STATUS;
    fixture.supported = true;
  });

  afterEach(async () => {
    await view.unmount();
    fixture.save.mockReset();
    fixture.importRules.mockReset();
    fixture.refresh.mockReset();
    vi.unstubAllGlobals();
  });

  it("edits, saves, and clears global standing rules with live character and 16 KiB counts", async () => {
    view = await mountSection();
    expect(view.container.textContent).toContain("0 chars · 0 B / 16 KiB");
    expect(view.buttonByText("Save")?.disabled).toBe(true);
    expect(view.buttonByText("Clear")?.disabled).toBe(true);

    await view.type("  Keep verification targeted.  ");
    expect(view.container.textContent).toContain("27 chars · 27 B / 16 KiB");
    expect(view.buttonByText("Save")?.disabled).toBe(false);

    await view.submit();
    expect(view.patches()).toEqual([{ globalStandingRules: "Keep verification targeted." }]);
    expect(view.textarea()?.value).toBe("Keep verification targeted.");
    expect(view.buttonByText("Clear")?.disabled).toBe(false);

    await view.click(view.buttonByText("Clear")!);
    expect(view.patches()[1]).toEqual({ globalStandingRules: "" });
    expect(view.textarea()?.value).toBe("");
  });

  it("blocks saving rules over the 16 KiB cap with a clear counter state", async () => {
    view = await mountSection();
    await view.type("x".repeat(MAX_GLOBAL_STANDING_RULES_BYTES + 20));
    expect(view.textarea()?.getAttribute("aria-invalid")).toBe("true");
    expect(view.buttonByText("Save")?.disabled).toBe(true);
    await view.submit();
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it("displays path-free native file status, drift badges, and one-click import (including truncation notice)", async () => {
    view = await mountSection();
    const text = view.container.textContent ?? "";
    expect(text).toContain("Claude (CLAUDE.md)");
    expect(text).toContain("Codex (AGENTS.md)");
    expect(text).toContain("Antigravity (GEMINI.md)");
    expect(text).toContain("Differs");
    expect(text).toContain("Missing");
    expect(text).toContain("Active fallback");
    expect(text).not.toContain("/Users/");
    expect(text).not.toContain("~/.");

    const imported: GlobalStandingRulesImportResult = {
      source: "codex",
      content:
        "Imported from Codex\n\n<!-- Solla Code: global standing rules truncated to 16 KiB -->" as never,
      truncated: true,
      originalByteLength: 20_480 as never,
    };
    fixture.importRules.mockResolvedValueOnce(AsyncResult.success(imported));

    await view.click(view.buttonByText("Import from Codex")!);
    expect(fixture.importRules).toHaveBeenCalledWith({
      environmentId: "studio",
      input: { source: "codex" },
    });
    expect(view.patches()).toEqual([{ globalStandingRules: imported.content }]);
    expect(view.textarea()?.value).toBe(imported.content);
    expect(view.statuses().join(" ")).toContain(
      "Imported from Codex (AGENTS.md) and truncated to 16 KiB",
    );
  });

  it("surfaces import and authorization errors cleanly", async () => {
    view = await mountSection();
    fixture.importRules.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new GlobalStandingRulesError({ detail: "Codex (AGENTS.md) is empty on this host." }),
        ),
      ),
    );
    await view.click(view.buttonByText("Import from Codex")!);
    expect(view.alert()).toBe("Codex (AGENTS.md) is empty on this host.");

    fixture.save.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: "missing scope",
            requiredScope: "terminal:operate",
          }),
        ),
      ),
    );
    await view.type("New rule");
    await view.submit();
    expect(view.alert()).toContain("needs terminal access");
  });

  it("disables controls when the client lacks terminal access", async () => {
    fixture.status = { state: "noAccess" };
    view = await mountSection();
    expect(view.textarea()?.disabled).toBe(true);
    expect(view.buttonByText("Save")?.disabled).toBe(true);
    expect(view.buttonByText("Clear")?.disabled).toBe(true);
    expect(view.statuses().join(" ")).toContain("needs terminal access");
  });

  it("hides cleanly on older servers without the globalStandingRules capability", async () => {
    fixture.supported = false;
    view = await mountSection();
    expect(view.container.innerHTML).toBe("");
  });
});

describe("describeNativeFilesSummary", () => {
  it("explains configured override, differing files, missing fallback, and aligned states", () => {
    expect(describeNativeFilesSummary(DRIFT_STATUS, true)).toContain(
      "read-only and never modified",
    );
    expect(describeNativeFilesSummary(DRIFT_STATUS, false)).toContain("differ across providers");
    expect(
      describeNativeFilesSummary(
        {
          state: "ready",
          hasDrift: true,
          activeFallbackSource: "codex",
          files: [
            {
              source: "claudeAgent",
              state: "present",
              byteLength: 100 as never,
              truncated: false,
              contentHash: "same" as never,
              differsFromOthers: false,
            },
            {
              source: "codex",
              state: "present",
              byteLength: 100 as never,
              truncated: false,
              contentHash: "same" as never,
              differsFromOthers: false,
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
        },
        false,
      ),
    ).toContain("Codex (AGENTS.md)");
  });
});
