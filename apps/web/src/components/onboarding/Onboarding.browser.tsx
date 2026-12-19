import "../../index.css";

import { DEFAULT_UNIFIED_SETTINGS, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const CONNECTED_PROVIDERS: ReadonlyArray<ServerProvider> = [
  {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: "2026-12-18T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider,
  {
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated", email: "user@example.com" },
    checkedAt: "2026-12-18T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider,
];

const mockState = vi.hoisted(() => ({
  settings: null as unknown as typeof DEFAULT_UNIFIED_SETTINGS,
  updateSettings: vi.fn(async (patch: Record<string, unknown>) => {
    mockState.settings = { ...mockState.settings, ...patch };
    return true;
  }),
  themeChoice: "solla-light" as "system" | "solla-light" | "solla-dark",
  setThemeChoice: vi.fn(),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => CONNECTED_PROVIDERS,
}));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => mockState.settings,
  useUpdatePrimarySettings: () => mockState.updateSettings,
}));

vi.mock("../../hooks/useTheme", () => ({
  useTheme: () => ({
    choice: mockState.themeChoice,
    theme: mockState.themeChoice === "solla-dark" ? "dark" : "light",
    setChoice: mockState.setThemeChoice,
    setTheme: vi.fn(),
  }),
}));

import { FirstRunSurface } from "./FirstRunSurface";
import { StartupPreferences } from "./StartupPreferences";
import { WelcomeTour } from "./WelcomeTour";

const CAPTURE_SHOTS = import.meta.env.VITE_CAPTURE_ONBOARDING_SHOTS === "1";

async function mountAndVerify(options: {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly dark: boolean;
  readonly screen: "preferences" | "tour";
  readonly initialStep?: number;
}) {
  await page.viewport(options.width, options.height);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mockState.themeChoice = options.dark ? "solla-dark" : "solla-light";
  mockState.settings = { ...DEFAULT_UNIFIED_SETTINGS, chatMode: "shared-backend" };
  document.documentElement.classList.toggle("dark", options.dark);

  const container = document.createElement("div");
  container.className = "min-h-screen w-full bg-background text-foreground";
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <FirstRunSurface>
          {options.screen === "preferences" ? (
            <StartupPreferences onContinue={vi.fn()} onSkip={vi.fn()} />
          ) : (
            <WelcomeTour
              initialStep={options.initialStep ?? 0}
              doneLabel="Start using Solla"
              onDone={vi.fn()}
              onBackFromStart={vi.fn()}
            />
          )}
        </FirstRunSurface>,
      );
    });

    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));

    // No horizontal overflow at either desktop or mobile viewports.
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

    if (options.screen === "preferences") {
      const sharedCard = container.querySelector<HTMLElement>(
        '[data-testid="onboarding-shared-mode-card"]',
      );
      expect(sharedCard).not.toBeNull();
      const rect = sharedCard!.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(260);
      expect(rect.right).toBeLessThanOrEqual(window.innerWidth + 1);
    } else {
      const heading = container.querySelector("h1");
      expect(heading?.textContent).toBeTruthy();
      expect(heading!.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth + 1);
      expect(Number(window.getComputedStyle(heading!).opacity)).toBeGreaterThan(0.9);
      if (CAPTURE_SHOTS) {
        // Wait for illustration entrance animations so screenshots show final settled scenes.
        await new Promise((resolve) => window.setTimeout(resolve, 2100));
      }
    }

    if (CAPTURE_SHOTS) {
      await page.screenshot({
        path: `../../../../../.solla-cache/onboarding-${options.name}.png`,
      });
    }
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.documentElement.classList.remove("dark");
  }
}

describe("First-run onboarding browser geometry", () => {
  it("renders StartupPreferences with Shared Mode cleanly across desktop/mobile and light/dark themes", async () => {
    await mountAndVerify({
      name: "prefs-desktop-light",
      width: 1280,
      height: 800,
      dark: false,
      screen: "preferences",
    });
    await mountAndVerify({
      name: "prefs-desktop-dark",
      width: 1280,
      height: 800,
      dark: true,
      screen: "preferences",
    });
    await mountAndVerify({
      name: "prefs-mobile-dark",
      width: 390,
      height: 844,
      dark: true,
      screen: "preferences",
    });
  });

  it("renders WelcomeTour cleanly across desktop/mobile and light/dark themes", async () => {
    await mountAndVerify({
      name: "tour-desktop-light",
      width: 1280,
      height: 800,
      dark: false,
      screen: "tour",
    });
    await mountAndVerify({
      name: "tour-desktop-dark",
      width: 1280,
      height: 800,
      dark: true,
      screen: "tour",
      initialStep: 3,
    });
    await mountAndVerify({
      name: "tour-mobile-light",
      width: 390,
      height: 844,
      dark: false,
      screen: "tour",
      initialStep: 2,
    });
  });
});
