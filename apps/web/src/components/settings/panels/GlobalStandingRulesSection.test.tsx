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

import { AppConfirmHost } from "../../ui/appConfirm";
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

const CODEX_IMPORT: GlobalStandingRulesImportResult = {
  source: "codex",
  content: "Rules from the native file." as never,
  truncated: false,
  originalByteLength: 27 as never,
};

const confirmDialog = () => document.querySelector<HTMLElement>('[data-slot="dialog-popup"]');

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
  // The app mounts the confirm host once at its root. Without it every confirmation is declined.
  const render = () =>
    act(async () =>
      root.render(
        <>
          <GlobalStandingRulesSection />
          <AppConfirmHost />
        </>,
      ),
    );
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
    dialog: confirmDialog,
    // Looks only inside the dialog, because the section has a Cancel button of its own.
    answer: (label: "Cancel" | "Replace") =>
      act(async () => {
        const button = Array.from(
          confirmDialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [],
        ).find((candidate) => candidate.textContent?.trim() === label);
        if (!button) throw new Error(`The confirmation has no ${label} button.`);
        button.click();
      }),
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
    expect(view.dialog()).toBeNull();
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

  it.each([
    { name: "saved rules", saved: "Saved rule.", typed: null },
    { name: "an unsaved draft", saved: "", typed: "Typed rule." },
    { name: "saved rules behind an emptied editor", saved: "Saved rule.", typed: "" },
  ])("asks before an import replaces $name", async ({ saved, typed }) => {
    view = await mountSection({ globalStandingRules: saved });
    if (typed !== null) await view.type(typed);
    const shown = typed ?? saved;
    fixture.importRules.mockResolvedValue(AsyncResult.success(CODEX_IMPORT));

    await view.click(view.buttonByText("Import from Codex")!);
    expect(view.patches()).toEqual([]);
    expect(fixture.importRules).not.toHaveBeenCalled();
    expect(view.dialog()?.textContent).toContain(
      "Replace the current rules with Codex (AGENTS.md)?",
    );

    await view.answer("Cancel");
    expect(view.dialog()).toBeNull();
    expect(fixture.importRules).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
    expect(view.textarea()?.value).toBe(shown);

    await view.click(view.buttonByText("Import from Codex")!);
    await view.answer("Replace");
    expect(view.dialog()).toBeNull();
    expect(fixture.importRules).toHaveBeenCalledTimes(1);
    expect(view.patches()).toEqual([{ globalStandingRules: CODEX_IMPORT.content }]);
    expect(view.textarea()?.value).toBe(CODEX_IMPORT.content);
  });

  it("leaves the last result or error on screen when an import is cancelled", async () => {
    view = await mountSection();
    await view.type("Typed rule.");
    await view.submit();
    expect(view.statuses().join(" ")).toContain("Saved global standing rules.");
    await view.click(view.buttonByText("Import from Codex")!);
    await view.answer("Cancel");
    expect(view.statuses().join(" ")).toContain("Saved global standing rules.");

    fixture.importRules.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new GlobalStandingRulesError({ detail: "That file is empty." })),
      ),
    );
    await view.click(view.buttonByText("Import from Codex")!);
    await view.answer("Replace");
    expect(view.alert()).toBe("That file is empty.");
    expect(view.textarea()?.value).toBe("Typed rule.");
    await view.click(view.buttonByText("Import from Codex")!);
    await view.answer("Cancel");
    expect(view.alert()).toBe("That file is empty.");
  });

  it("does not import over another change that started while it was asking", async () => {
    view = await mountSection({ globalStandingRules: "Saved rule." });
    await view.click(view.buttonByText("Import from Codex")!);
    let finishClear!: (result: unknown) => void;
    fixture.save.mockImplementationOnce(
      () => new Promise((resolve) => void (finishClear = resolve)),
    );
    await view.click(view.buttonByText("Clear")!);
    await view.answer("Replace");
    expect(fixture.importRules).not.toHaveBeenCalled();

    await act(async () => finishClear(AsyncResult.success(DEFAULT_SERVER_SETTINGS)));
    expect(view.patches()).toEqual([{ globalStandingRules: "" }]);
    expect(view.textarea()?.value).toBe("");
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
