import { RegistryContext } from "@effect/atom-react";
import { DEFAULT_SERVER_SETTINGS, type BackgroundTurnLimits } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "../../../index.css";

const fixture = vi.hoisted(() => ({
  save: vi.fn(),
  toast: vi.fn(),
  settings: null as Atom.Writable<unknown> | null,
}));
vi.mock("../../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "studio" }),
}));
vi.mock("../../../state/server", async () => {
  const contracts = await import("@t3tools/contracts");
  const { Atom } = await import("effect/unstable/reactivity");
  const settings = Atom.make(contracts.DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
  fixture.settings = settings as unknown as Atom.Writable<unknown>;
  return {
    primaryServerSettingsAtom: settings,
    primaryServerConfigAtom: settings,
    serverEnvironment: { updateSettings: "update" },
  };
});
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.save }));
vi.mock("../../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import { SettingsSection } from "../settingsLayout";
import { BackgroundTurnLimitRows } from "./BackgroundTurnLimitRows";

const PER_PROVIDER = "Automatic turns per provider";
const TOTAL = "Automatic turns in total";

/** The rows against a host that answers saves the way the server does. */
async function mountRows(initial: BackgroundTurnLimits) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  let limits = initial;
  const publish = (next: BackgroundTurnLimits) => {
    limits = next;
    registry.set(fixture.settings!, { ...DEFAULT_SERVER_SETTINGS, backgroundTurnLimits: next });
  };
  publish(initial);
  fixture.toast.mockReset();
  fixture.save.mockReset().mockImplementation(async ({ input }) => {
    const next = { ...limits, ...input.patch.backgroundTurnLimits };
    if (next.global < next.perProvider) {
      return { _tag: "Failure", cause: Cause.fail(new Error("The pair contradicts itself.")) };
    }
    publish(next);
    return { _tag: "Success" };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <div className="bg-background p-3">
          <SettingsSection title="Threads">
            <BackgroundTurnLimitRows />
          </SettingsSection>
        </div>
      </RegistryContext>,
    ),
  );
  const field = (label: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  return {
    container,
    field,
    publish: (next: BackgroundTurnLimits) => act(async () => publish(next)),
    type: async (label: string, text: string, finish: string) => {
      await act(async () => userEvent.click(field(label)));
      await act(async () => userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${text}`));
      await act(async () => userEvent.keyboard(finish));
    },
    saved: () => fixture.save.mock.calls.map(([call]) => call.input.patch.backgroundTurnLimits),
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
      document.documentElement.classList.remove("dark");
      vi.unstubAllGlobals();
    },
  };
}

it("shows both limits at phone and desktop widths without sideways overflow", async () => {
  await page.viewport(320, 640);
  const rows = await mountRows({ perProvider: 4, global: 10 });
  try {
    expect(rows.field(PER_PROVIDER).value).toBe("4");
    expect(rows.field(TOTAL).value).toBe("10");
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      for (const width of [320, 430, 1000]) {
        await page.viewport(width, 640);
        const { scrollWidth, clientWidth } = document.documentElement;
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        for (const row of rows.container.querySelectorAll<HTMLElement>(".settings-row")) {
          expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
        }
        if (import.meta.env.VITE_TURN_LIMIT_SHOTS) {
          await Promise.allSettled(document.getAnimations().map((motion) => motion.finished));
          await page.screenshot({
            path: `${import.meta.env.VITE_TURN_LIMIT_SHOTS}/rows-${width}-${dark ? "dark" : "light"}.png`,
          });
        }
      }
    }
  } finally {
    await rows.unmount();
  }
});

it("saves a typed number once it is finished, and steps with the keyboard", async () => {
  await page.viewport(1000, 640);
  const rows = await mountRows({ perProvider: 6, global: 14 });
  try {
    await rows.type(PER_PROVIDER, "12", "{Enter}");
    expect(rows.saved()).toEqual([{ perProvider: 12 }]);
    expect(rows.field(PER_PROVIDER).value).toBe("12");

    // Leaving the field saves too, held to what the other limit allows.
    await rows.type(PER_PROVIDER, "99", "{Tab}");
    expect(rows.saved().at(-1)).toEqual({ perProvider: 14 });
    await expect.poll(() => rows.field(PER_PROVIDER).value).toBe("14");
    await rows.type(TOTAL, "2", "{Enter}");
    expect(rows.field(TOTAL).value).toBe("14");

    // An emptied field goes back to the saved value.
    const before = fixture.save.mock.calls.length;
    await rows.type(TOTAL, "{Backspace}", "{Enter}");
    expect(rows.field(TOTAL).value).toBe("14");
    expect(fixture.save).toHaveBeenCalledTimes(before);

    await act(async () => userEvent.click(rows.field(TOTAL)));
    await act(async () => userEvent.keyboard("{ArrowUp}"));
    expect(rows.saved().at(-1)).toEqual({ global: 15 });

    // A change made on another device shows up.
    await rows.publish({ perProvider: 3, global: 9 });
    await expect.poll(() => rows.field(PER_PROVIDER).value).toBe("3");
    expect(fixture.toast).not.toHaveBeenCalled();
  } finally {
    await rows.unmount();
  }
});

it("keeps a number typed while an earlier save is still on its way", async () => {
  await page.viewport(1000, 640);
  const rows = await mountRows({ perProvider: 6, global: 12 });
  try {
    let refuse = (_result: unknown) => {};
    fixture.save.mockReturnValueOnce(new Promise((resolve) => (refuse = resolve)));
    await rows.type(PER_PROVIDER, "8", "{Enter}");
    await rows.type(PER_PROVIDER, "9", "{Shift}");
    await act(async () => refuse({ _tag: "Failure", cause: Cause.fail(new Error("Offline.")) }));
    expect(rows.field(PER_PROVIDER).value).toBe("9");
    await act(async () => userEvent.keyboard("{Enter}"));
    expect(rows.saved()).toEqual([{ perProvider: 8 }, { perProvider: 9 }]);
    expect(rows.field(PER_PROVIDER).value).toBe("9");
  } finally {
    await rows.unmount();
  }
});

it("resets both limits in one save, which either default alone could contradict", async () => {
  await page.viewport(1000, 640);
  const rows = await mountRows({ perProvider: 20, global: 30 });
  try {
    await act(async () =>
      page
        .getByRole("button", { name: "Reset both automatic turn limits to default" })
        .first()
        .click(),
    );
    expect(rows.saved()).toEqual([{ perProvider: 6, global: 12 }]);
    expect(rows.field(PER_PROVIDER).value).toBe("6");
    expect(rows.field(TOTAL).value).toBe("12");
    expect(rows.container.querySelector('[aria-label^="Reset"]')).toBeNull();
  } finally {
    await rows.unmount();
  }
});

it("says why a refused limit was not saved and shows the saved one again", async () => {
  await page.viewport(1000, 640);
  const rows = await mountRows({ perProvider: 6, global: 12 });
  try {
    fixture.save.mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("The total limit must be at least the limit per provider.")),
    });
    await rows.type(PER_PROVIDER, "10", "{Enter}");
    await expect.poll(() => rows.field(PER_PROVIDER).value).toBe("6");
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not save the automatic turn limits",
      description: "The total limit must be at least the limit per provider.",
    });
  } finally {
    await rows.unmount();
  }
});
