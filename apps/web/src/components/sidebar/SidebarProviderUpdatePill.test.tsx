// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

let mockProviders: ServerProvider[] = [];

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => mockProviders,
}));

vi.mock("../ui/sidebar", () => ({
  useSidebar: () => ({ isMobile: false, setOpenMobile: vi.fn() }),
}));

vi.mock("../ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipPopup: () => null,
  TooltipTrigger: ({ render }: { render: React.ReactNode }) => <>{render}</>,
}));

import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";

function makeFailedUpdateProvider(overrides?: {
  checkedAt?: string;
  finishedAt?: string;
  message?: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: overrides?.checkedAt ?? "2026-12-06T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    updateState: {
      status: "failed",
      startedAt: "2026-12-06T12:00:10.000Z",
      finishedAt: overrides?.finishedAt ?? "2026-12-06T12:01:00.000Z",
      message: overrides?.message ?? "Update failed",
    },
  } as unknown as ServerProvider;
}

describe("SidebarProviderUpdatePill exit state machine", () => {
  afterEach(() => {
    vi.useRealTimers();
    mockProviders = [];
  });

  it("completes dismissal immediately under prefers-reduced-motion without transitionend", () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    mockProviders = [makeFailedUpdateProvider()];
    act(() => {
      root.render(<SidebarProviderUpdatePill />);
    });

    const dismissButton = container.querySelector(
      'button[aria-label="Dismiss provider update notice"]',
    ) as HTMLButtonElement | null;
    expect(dismissButton).not.toBeNull();

    act(() => {
      dismissButton?.click();
    });
    // Without firing transitionend, reduced-motion 0ms timer must complete exit cleanly.
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(
      container.querySelector('button[aria-label="Dismiss provider update notice"]'),
    ).toBeNull();

    // A newer provider update result must mount cleanly (proving exitingKey did not deadlock).
    mockProviders = [
      makeFailedUpdateProvider({
        finishedAt: "2026-12-06T12:05:00.000Z",
        message: "Second attempt failed",
      }),
    ];
    act(() => {
      root.render(<SidebarProviderUpdatePill />);
    });
    expect(
      container.querySelector('button[aria-label="Dismiss provider update notice"]'),
    ).not.toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
    window.matchMedia = originalMatchMedia;
  });

  it("completes dismissal via fallback timer when transitionend never fires in hidden/collapsed views", () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    mockProviders = [makeFailedUpdateProvider()];
    act(() => {
      root.render(<SidebarProviderUpdatePill />);
    });

    const dismissButton = container.querySelector(
      'button[aria-label="Dismiss provider update notice"]',
    ) as HTMLButtonElement | null;
    expect(dismissButton).not.toBeNull();

    act(() => {
      dismissButton?.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(
      container.querySelector('button[aria-label="Dismiss provider update notice"]'),
    ).toBeNull();

    act(() => {
      root.unmount();
    });
    container.remove();
    window.matchMedia = originalMatchMedia;
  });
});
