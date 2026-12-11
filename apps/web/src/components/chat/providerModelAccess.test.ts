import { describe, expect, it } from "vite-plus/test";

import { describeProviderModelAccess, safeHttpsExternalUrl } from "./providerModelAccess.ts";
import type { ServerProvider } from "@t3tools/contracts";

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: "i",
    driver: "muse",
    displayName: "Muse Code",
    enabled: true,
    installed: true,
    version: "1.1.1",
    status: "ready",
    supportsAccountSwitch: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-09-11T00:00:00.000Z",
    availability: "available",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as unknown as ServerProvider;
}

describe("describeProviderModelAccess", () => {
  it("sends a signed-in account with no plan to the plans page", () => {
    const notice = describeProviderModelAccess(
      provider({
        modelAccess: {
          state: "no-plan",
          detail: "This Meta account has no Muse plan, so it serves no models.",
          url: "https://accountscenter.meta.com/muse_code/",
        },
      }),
      { canSwitchAccount: true },
    );
    expect(notice?.title).toBe("No plan on this account");
    expect(notice?.action).toEqual({
      kind: "link",
      label: "View plans",
      href: "https://accountscenter.meta.com/muse_code/",
    });
  });

  it("offers a sign-in button for API-key and CLI providers alike", () => {
    const deepcode = describeProviderModelAccess(
      provider({
        driver: "deepcode" as ServerProvider["driver"],
        auth: { status: "unauthenticated" },
      }),
      { canSwitchAccount: true },
    );
    expect(deepcode?.action).toEqual({
      kind: "switch-account",
      label: "Sign in",
      intent: "sign-in",
    });

    // A CLI that owns its own browser login gets the same button. The app runs
    // the login for the person - either through the in-app account switch or
    // by running the command in a terminal pane - so there is no longer a
    // reason to name a command and send them elsewhere to type it.
    const muse = describeProviderModelAccess(
      provider({
        auth: { status: "unauthenticated", signInCommand: "muse login" },
      }),
      { canSwitchAccount: true },
    );
    expect(muse?.action).toEqual({ kind: "switch-account", label: "Sign in", intent: "sign-in" });
  });

  it.each([false, true])(
    "routes current and legacy Muse repair to confirmation (legacy: %s)",
    (legacy) => {
      const notice = describeProviderModelAccess(
        provider(
          legacy
            ? {
                auth: { status: "unknown" },
                modelAccess: {
                  state: "signed-out",
                  detail: "Sign in to your Meta account to load Muse models.",
                },
              }
            : { auth: { status: "unknown", recovery: "repair-required" } },
        ),
        { canSwitchAccount: true, environmentLabel: "Workshop PC" },
      );
      expect(notice?.detail).toContain("Workshop PC");
      expect(notice?.action).toEqual({
        kind: "switch-account",
        label: "Repair sign-in",
        intent: "reauthenticate",
      });
      const readOnlyNotice = describeProviderModelAccess(
        provider(
          legacy
            ? {
                auth: { status: "unknown" },
                modelAccess: {
                  state: "signed-out",
                  detail: "Sign in to your Meta account to load Muse models.",
                },
              }
            : { auth: { status: "unknown", recovery: "repair-required" } },
        ),
        { canSwitchAccount: false, environmentLabel: "Workshop PC" },
      );
      expect(readOnlyNotice?.action).toBeNull();
      expect(readOnlyNotice?.detail).toContain("Workshop PC");
      expect(readOnlyNotice?.detail).toContain("needs repair");
      expect(readOnlyNotice?.detail).not.toContain("Settings");
    },
  );

  it("never tells the person to run a command themselves", () => {
    // The regression this guards: the notice used to append
    // "Run `muse login` on the host", making the app's own sign-in an errand.
    const notice = describeProviderModelAccess(
      provider({ auth: { status: "unauthenticated", signInCommand: "muse login" } }),
      { canSwitchAccount: false },
    );
    expect(notice?.title).toBe("Not signed in");
    expect(notice?.detail).not.toContain("muse login");
    expect(notice?.detail).not.toMatch(/\brun\b/i);
    expect(notice?.detail).not.toMatch(/terminal/i);
  });

  it("says nothing when the provider is simply still probing", () => {
    // An empty list with no actionable cause must not accuse the person of
    // anything; the picker keeps its plain empty text.
    expect(describeProviderModelAccess(provider(), { canSwitchAccount: true })).toBeNull();
  });

  it("covers disabled and not-installed before auth", () => {
    expect(
      describeProviderModelAccess(provider({ enabled: false }), { canSwitchAccount: true })?.title,
    ).toBe("Provider disabled");
    expect(
      describeProviderModelAccess(provider({ installed: false }), { canSwitchAccount: true })
        ?.title,
    ).toBe("Not installed");
  });

  it("validates external https URLs and rejects unsafe schemes, credentials, and remote loopback", () => {
    expect(safeHttpsExternalUrl("https://auth.meta.com/device")).toBe(
      "https://auth.meta.com/device",
    );
    expect(safeHttpsExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpsExternalUrl("data:text/html,<h1>x</h1>")).toBeNull();
    expect(safeHttpsExternalUrl("http://example.com/plans")).toBeNull();
    expect(safeHttpsExternalUrl("https://user:pass@example.com/plans")).toBeNull();
    expect(safeHttpsExternalUrl("https://localhost:3000/cb", { rejectLoopback: true })).toBeNull();
    expect(safeHttpsExternalUrl("https://127.0.0.1:3000/cb", { rejectLoopback: true })).toBeNull();
    expect(safeHttpsExternalUrl("https://[::1]:3000/cb", { rejectLoopback: true })).toBeNull();

    const unsafeNotice = describeProviderModelAccess(
      provider({
        modelAccess: {
          state: "no-plan",
          detail: "Add a plan.",
          url: "javascript:alert(1)",
        },
      }),
      { canSwitchAccount: true },
    );
    expect(unsafeNotice?.action).toBeNull();
  });
});
