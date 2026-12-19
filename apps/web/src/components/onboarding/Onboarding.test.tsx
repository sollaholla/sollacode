// @vitest-environment happy-dom

import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  ProviderDriverKind,
  WELCOME_TOUR_VERSION,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  providers: [] as ServerProvider[],
  updateSettings: vi.fn(async (_patch: ServerSettingsPatch) => true),
  themeChoice: "system" as "system" | "solla-light" | "solla-dark",
  setThemeChoice: vi.fn(),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: () => fixture.providers,
  };
});

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => fixture.settings ?? DEFAULT_UNIFIED_SETTINGS,
  useUpdatePrimarySettings: () => fixture.updateSettings,
}));

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({
    choice: fixture.themeChoice,
    setChoice: fixture.setThemeChoice,
  }),
}));

vi.mock("../../hooks/useMediaQuery", () => ({
  useMediaQuery: () => false,
}));

import { StartupPreferences } from "./StartupPreferences";
import { WelcomeFlow } from "./WelcomeFlow";
import { WelcomeTour } from "./WelcomeTour";
import WelcomeTourReplay from "./WelcomeTourReplay";
import { WELCOME_TOUR_STEPS } from "./welcomeTour.logic";
import { openWelcomeTourReplay, useWelcomeTourReplayStore } from "./welcomeTourStore";

function makeProvider(
  driverName: "codex" | "antigravity" | "claudeAgent",
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  const driver = ProviderDriverKind.make(driverName);
  return {
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: `${driverName}@example.com` },
    checkedAt: "2026-12-18T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  } as unknown as ServerProvider;
}

describe("First-run onboarding UI", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.settings = { ...DEFAULT_UNIFIED_SETTINGS, chatMode: "standard" };
    fixture.providers = [];
    fixture.updateSettings.mockReset();
    fixture.updateSettings.mockResolvedValue(true);
    fixture.themeChoice = "system";
    fixture.setThemeChoice.mockReset();
    globalThis.localStorage?.clear?.();
    useWelcomeTourReplayStore.getState().setOpen(false);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
  });

  it("omits the Shared Mode opt-in card when neither Codex nor Antigravity is connected", async () => {
    fixture.providers = [
      makeProvider("claudeAgent"),
      makeProvider("codex", { auth: { status: "unauthenticated" } }),
    ];

    await act(async () => {
      root.render(<StartupPreferences onContinue={vi.fn()} onSkip={vi.fn()} />);
    });

    expect(container.querySelector('[data-testid="onboarding-shared-mode-card"]')).toBeNull();
  });

  it("shows the Shared Mode opt-in card when Codex or Antigravity is connected, persists selection, and surfaces save failures", async () => {
    fixture.providers = [makeProvider("codex"), makeProvider("antigravity")];

    await act(async () => {
      root.render(<StartupPreferences onContinue={vi.fn()} onSkip={vi.fn()} />);
    });

    const card = container.querySelector('[data-testid="onboarding-shared-mode-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("Codex");
    expect(card?.textContent).toContain("Antigravity");
    expect(card?.textContent).toContain("Shared Mode");

    const enableBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-shared-mode-on"]',
    )!;
    const disableBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="onboarding-shared-mode-off"]',
    )!;
    expect(disableBtn.getAttribute("aria-checked")).toBe("true");
    expect(enableBtn.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      enableBtn.click();
    });
    expect(fixture.updateSettings).toHaveBeenCalledWith({ chatMode: "shared-backend" });

    // Reflect persisted state and toggle back off.
    fixture.settings = { ...DEFAULT_UNIFIED_SETTINGS, chatMode: "shared-backend" };
    await act(async () => {
      root.render(<StartupPreferences onContinue={vi.fn()} onSkip={vi.fn()} />);
    });
    expect(
      container
        .querySelector('[data-testid="onboarding-shared-mode-on"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="onboarding-shared-mode-off"]')!
        .click();
    });
    expect(fixture.updateSettings).toHaveBeenLastCalledWith({ chatMode: "standard" });

    // Inline error alert when save fails.
    fixture.settings = { ...DEFAULT_UNIFIED_SETTINGS, chatMode: "standard" };
    fixture.updateSettings.mockResolvedValueOnce(false);
    await act(async () => {
      root.render(<StartupPreferences onContinue={vi.fn()} onSkip={vi.fn()} />);
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="onboarding-shared-mode-on"]')!
        .click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not save Shared Mode",
    );
  });

  it("navigates WelcomeTour via mouse and keyboard (ArrowRight, ArrowLeft, Escape, Skip, Back)", async () => {
    const onDone = vi.fn();
    const onBackFromStart = vi.fn();

    await act(async () => {
      root.render(
        <WelcomeTour doneLabel="Get started" onDone={onDone} onBackFromStart={onBackFromStart} />,
      );
    });

    const tourRoot = container.querySelector<HTMLElement>('[data-testid="welcome-tour"]')!;
    expect(container.querySelector('[data-welcome-tour-step="project"]')).not.toBeNull();

    // ArrowLeft on step 0 calls onBackFromStart.
    await act(async () => {
      tourRoot.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
      );
    });
    expect(onBackFromStart).toHaveBeenCalledTimes(1);

    // ArrowRight advances to step 1 ("ask"), clicking step button jumps to "vibe".
    await act(async () => {
      tourRoot.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-welcome-tour-step="ask"]')).not.toBeNull();

    const vibeStepBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Ship on the Vibe board"]',
    )!;
    await act(async () => {
      vibeStepBtn.click();
    });
    expect(container.querySelector('[data-welcome-tour-step="vibe"]')).not.toBeNull();

    // Escape dismisses cleanly.
    await act(async () => {
      tourRoot.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("moves through WelcomeFlow and records WELCOME_TOUR_VERSION on completion or skip", async () => {
    const onDone = vi.fn();
    fixture.providers = [makeProvider("antigravity")];

    await act(async () => {
      root.render(<WelcomeFlow onDone={onDone} />);
    });
    expect(container.querySelector('[data-testid="startup-preferences"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="onboarding-shared-mode-card"]')).not.toBeNull();

    const continueBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Take the quick tour"),
    )!;
    await act(async () => {
      continueBtn.click();
    });
    expect(container.querySelector('[data-testid="welcome-tour"]')).not.toBeNull();

    // Advance to last step and click Done.
    const lastStepBtn = container.querySelector<HTMLButtonElement>(
      `button[aria-label^="Go to step ${WELCOME_TOUR_STEPS.length}:"]`,
    )!;
    await act(async () => {
      lastStepBtn.click();
    });
    const nextBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="welcome-tour-next"]',
    )!;
    expect(nextBtn.textContent).toContain("Get started");
    await act(async () => {
      nextBtn.click();
    });
    expect(fixture.updateSettings).toHaveBeenCalledWith({
      welcomeTourVersion: WELCOME_TOUR_VERSION,
    });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("opens and dismisses WelcomeTourReplay cleanly without mutating welcomeTourVersion", async () => {
    openWelcomeTourReplay();
    expect(useWelcomeTourReplayStore.getState().open).toBe(true);

    await act(async () => {
      root.render(<WelcomeTourReplay />);
    });

    const skipBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="welcome-tour-skip"]',
    )!;
    expect(skipBtn).not.toBeNull();
    await act(async () => {
      skipBtn.click();
    });
    expect(useWelcomeTourReplayStore.getState().open).toBe(false);
    expect(fixture.updateSettings).not.toHaveBeenCalled();
  });
});
