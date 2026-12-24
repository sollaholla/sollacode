// @vitest-environment happy-dom

import {
  EnvironmentAuthorizationError,
  type BackupWorktreesStatus,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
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
      ["studio", { environment: { capabilities: { backupWorktreesControls: fixture.supported } } }],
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
  serverEnvironment: { backupWorktreesStatus: () => "status", updateSettings: "update" },
}));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.save }));

import { BackupWorktreesRow, describeBackupStatus, parseBelowGb } from "./BackupWorktreesRow";

const GB = 1024 ** 3;
const FOLDER = "/Volumes/ExternalSSD/solla-worktrees";
const ready: BackupWorktreesStatus = { state: "ready", freeBytes: (300 * GB) as never };

async function mountRow(settings: ServerSettingsPatch = {}) {
  let current = { ...DEFAULT_SERVER_SETTINGS, ...settings };
  fixture.settings = current;
  fixture.save.mockImplementation(async ({ input }) =>
    AsyncResult.success({ ...current, ...input.patch }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () => act(async () => root.render(<BackupWorktreesRow />));
  await render();
  const field = (label: string) =>
    document.getElementById(
      Array.from(container.querySelectorAll("label")).find((entry) => entry.textContent === label)
        ?.htmlFor ?? "",
    ) as HTMLInputElement;
  return {
    container,
    folder: () => field("Folder"),
    below: () => field("Use when free space is below"),
    toggle: () => container.querySelector<HTMLElement>('[role="switch"]'),
    status: () => container.querySelector('[role="status"]')?.textContent ?? null,
    alert: () => container.querySelector('[role="alert"]')?.textContent ?? "",
    patches: () => fixture.save.mock.calls.map(([call]) => call.input.patch),
    publish: (next: ServerSettingsPatch, status?: BackupWorktreesStatus) => {
      current = { ...current, ...next } as typeof current;
      fixture.settings = current;
      if (status) fixture.status = status;
      return render();
    },
    type: (input: HTMLInputElement, value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    submit: () =>
      act(async () => {
        container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }),
    click: (element: HTMLElement) => act(async () => element.click()),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("BackupWorktreesRow", () => {
  let row: Awaited<ReturnType<typeof mountRow>>;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.status = { state: "notSet" };
    fixture.supported = true;
  });
  afterEach(async () => {
    await row.unmount();
    fixture.save.mockReset();
    fixture.refresh.mockReset();
    vi.unstubAllGlobals();
  });

  it("saves a folder and number together, then asks for the new folder's state", async () => {
    row = await mountRow();
    expect(row.toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(row.toggle()?.hasAttribute("data-disabled")).toBe(true);
    expect(row.below().placeholder).toBe("25");
    expect(row.status()).toBe("");

    await row.type(row.folder(), ` ${FOLDER} `);
    await row.type(row.below(), "80");
    await row.submit();
    expect(row.patches()).toEqual([{ backupWorktreesDir: FOLDER, backupWorktreesBelowGb: 80 }]);
    // Kept while the settings stream catches up. The old answer isn't shown for the new folder.
    expect(row.folder().value).toBe(FOLDER);
    expect(row.below().value).toBe("80");
    expect(row.status()).toBe("Checking the folder…");
    expect(fixture.refresh).toHaveBeenCalledTimes(1);

    await row.publish({ backupWorktreesDir: FOLDER, backupWorktreesBelowGb: 80 }, ready);
    expect(row.status()).toBe("Connected, 300 GB free.");
    expect(row.toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("shows why a folder was refused and keeps what was typed", async () => {
    row = await mountRow();
    fixture.save.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new ServerSettingsError({
            settingsPath: "backup worktrees folder",
            operation: "normalize",
            detail: "The drive for this folder isn't connected.",
            cause: "refused",
          }),
        ),
      ),
    );
    await row.type(row.folder(), FOLDER);
    await row.submit();
    expect(row.alert()).toBe("The drive for this folder isn't connected.");
    expect(row.folder().value).toBe(FOLDER);
    expect(row.folder().getAttribute("aria-invalid")).toBe("true");
  });

  it("refuses an unusable number without sending or changing it", async () => {
    row = await mountRow({ backupWorktreesDir: FOLDER });
    for (const text of ["0", "2.5", "99999", "lots"]) {
      await row.type(row.below(), text);
      await row.submit();
      expect(row.alert()).toContain("whole number of GB from 1 to 16384");
      expect(row.below().value).toBe(text);
    }
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it("switches off without touching the folder, and resets everything at once", async () => {
    fixture.status = ready;
    row = await mountRow({ backupWorktreesDir: FOLDER, backupWorktreesBelowGb: 80 });
    await row.click(row.toggle()!);
    expect(row.patches()).toEqual([{ backupWorktreesEnabled: false }]);
    expect(row.folder().value).toBe(FOLDER);
    expect(row.status()).toBe("Switched off. Connected, 300 GB free.");

    await row.type(row.below(), "");
    await row.submit();
    expect(row.patches()[1]).toEqual({ backupWorktreesBelowGb: null });

    await row.click(
      row.container.querySelector<HTMLElement>(
        '[aria-label="Reset backup worktrees folder to default"]',
      )!,
    );
    expect(row.patches()[2]).toEqual({
      backupWorktreesDir: "",
      backupWorktreesEnabled: true,
      backupWorktreesBelowGb: null,
    });
  });

  it("says when this device may not see or change the folder", async () => {
    fixture.status = { state: "noAccess" };
    row = await mountRow({ backupWorktreesBelowGb: 80 });
    expect(row.status()).toContain("needs terminal access");
    expect(row.folder().disabled).toBe(true);
    expect(row.below().disabled).toBe(true);
    expect(row.toggle()?.hasAttribute("data-disabled")).toBe(true);
    expect(row.container.querySelector('[aria-label^="Reset"]')).toBeNull();
  });

  it("explains a refusal that comes from missing access", async () => {
    row = await mountRow({ backupWorktreesDir: FOLDER });
    fixture.save.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: "missing required scope",
            requiredScope: "terminal:operate",
          }),
        ),
      ),
    );
    await row.click(row.toggle()!);
    expect(row.alert()).toContain("needs terminal access");
    expect(row.toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("offers only the folder on a server without the other settings", async () => {
    fixture.supported = false;
    row = await mountRow({ backupWorktreesDir: FOLDER });
    expect(row.folder().value).toBe(FOLDER);
    expect(row.toggle()).toBeNull();
    expect(row.below()).toBeNull();
    expect(row.status()).toBeNull();
    await row.click(row.container.querySelector<HTMLElement>('[aria-label^="Reset"]')!);
    expect(row.patches()).toEqual([{ backupWorktreesDir: "" }]);
  });
});

describe("describeBackupStatus", () => {
  it("puts each state in plain words", () => {
    expect(describeBackupStatus({ state: "notSet" }, true)).toBeNull();
    expect(describeBackupStatus({ state: "ready", freeBytes: null }, true)).toBe("Connected.");
    expect(describeBackupStatus({ state: "notConnected" }, true)).toBe(
      "Drive not connected. New worktrees stay on this computer’s drive until it’s back.",
    );
    expect(describeBackupStatus({ state: "notConnected" }, false)).toBe(
      "Switched off. Drive not connected.",
    );
    expect(describeBackupStatus({ state: "missing" }, true)).toContain("Folder not found");
    expect(
      describeBackupStatus({ state: "unusable", reason: "This drive is full." as never }, true),
    ).toBe("Can’t be used. This drive is full.");
  });
});

describe("parseBelowGb", () => {
  it("reads whole amounts in range and treats empty as the default", () => {
    expect(parseBelowGb("  ")).toBeNull();
    expect(parseBelowGb(" 25 ")).toBe(25);
    expect(parseBelowGb("16384")).toBe(16_384);
    for (const text of ["0", "16385", "-1", "1e3", "2,5"])
      expect(parseBelowGb(text)).toBeUndefined();
  });
});
