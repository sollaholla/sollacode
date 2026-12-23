import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type VibeBoardStatus,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "../../index.css";

const fixture = vi.hoisted(() => ({
  overview: new Map<string, unknown>(),
  settings: new Map<string, unknown>(),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, hash, ...rest }: { to: string; hash: string; children: ReactNode }) => (
    <a {...rest} href={`${to}#${hash}`} />
  ),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => [
    { environmentId: "studio", id: "web", title: "Acme Web" },
    { environmentId: "studio", id: "api", title: "Acme API" },
    { environmentId: "studio", id: "docs", title: "AcmeDocumentationPlatform".repeat(3) },
    { environmentId: "laptop", id: "shop", title: "Acme Shop" },
  ],
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "studio",
  useEnvironment: () => ({ label: "Spare Laptop" }),
}));
vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    overview: ({ environmentId }: { environmentId: string }) => fixture.overview.get(environmentId),
  },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { settingsValueAtom: (id: string) => fixture.settings.get(id) },
}));

import { VibeBackgroundLimitNotice } from "./VibeBackgroundLimitNotice";

type Board = readonly [id: string, agents: number, status?: VibeBoardStatus];

it("appears when the boards reach the limit together and leaves when they drop below", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await page.viewport(320, 480);
  const registry = AtomRegistry.make();
  const makeHost = (id: string) => {
    const overview = Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial(true)).pipe(
      Atom.keepAlive,
    );
    const settings = Atom.make<unknown>(null).pipe(Atom.keepAlive);
    fixture.overview.set(id, overview);
    fixture.settings.set(id, settings);
    return {
      boards: (...boards: ReadonlyArray<Board>) =>
        act(async () =>
          registry.set(
            overview,
            AsyncResult.success({
              boards: boards.map(([project, maxConcurrentAgents, status = "running"]) => ({
                projectId: ProjectId.make(project),
                status,
                maxConcurrentAgents,
              })),
            }),
          ),
        ),
      limit: (perProvider: number) =>
        act(async () =>
          registry.set(settings, {
            ...DEFAULT_SERVER_SETTINGS,
            backgroundTurnLimits: { perProvider, global: 12 },
          }),
        ),
    };
  };
  const studio = makeHost("studio");
  const laptop = makeHost("laptop");
  const container = document.createElement("div");
  container.className = "bg-background p-3";
  document.body.append(container);
  const root = createRoot(container);
  const show = (id: string) =>
    act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <VibeBackgroundLimitNotice environmentId={EnvironmentId.make(id)} />
        </RegistryContext>,
      ),
    );
  const notice = () => container.querySelector<HTMLElement>('[role="status"]');

  try {
    // Nothing while either half is still loading.
    await show("studio");
    expect(notice()).toBeNull();
    await studio.boards(["api", 2], ["web", 4]);
    expect(notice()).toBeNull();

    await studio.limit(6);
    expect(notice()?.textContent).toBe(
      "Boards on this computer can run 6 agents at once, and the limit is 6 automatic turns per provider. Scheduled tasks may be unable to start while these boards’ chats continue on their own: Acme Web (4), Acme API (2). Change the limit",
    );
    expect(notice()!.querySelector("a")!.getAttribute("href")).toBe(
      "/settings/general#setting-automatic-turns-per-provider",
    );

    // Fewer agents, a paused board, a removed project or a higher limit each clear it.
    await studio.boards(["api", 1], ["web", 4]);
    expect(notice()).toBeNull();
    await studio.boards(["api", 2, "paused"], ["web", 4]);
    expect(notice()).toBeNull();
    await studio.boards(["removed", 2], ["web", 4]);
    expect(notice()).toBeNull();
    await studio.boards(["api", 2], ["web", 4]);
    expect(notice()).not.toBeNull();
    await studio.limit(7);
    expect(notice()).toBeNull();

    // Another computer is judged by its own boards and limit, and named.
    await laptop.boards(["shop", 3], ["web", 9]);
    await laptop.limit(3);
    await show("laptop");
    expect(notice()?.textContent).toContain("Boards on Spare Laptop can run 3 agents at once");
    expect(notice()?.textContent).toContain("Acme Shop (3).");
    // Settings edits this window's own computer, so there is nowhere to send them.
    expect(notice()!.querySelector("a")).toBeNull();

    await laptop.boards(["shop", 1]);
    await laptop.limit(1);
    expect(notice()?.textContent).toContain(
      "can run 1 agent at once, and the limit is 1 automatic turn per provider.",
    );

    await studio.limit(6);
    await studio.boards(["docs", 3], ["web", 4], ["api", 2]);
    await show("studio");
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      for (const width of [320, 430, 1000]) {
        await page.viewport(width, 480);
        const { scrollWidth, clientWidth } = document.documentElement;
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        expect(notice()!.scrollWidth).toBeLessThanOrEqual(notice()!.clientWidth + 1);
        if (import.meta.env.VITE_TURN_LIMIT_SHOTS) {
          await Promise.allSettled(document.getAnimations().map((motion) => motion.finished));
          await page.screenshot({
            path: `${import.meta.env.VITE_TURN_LIMIT_SHOTS}/notice-${width}-${dark ? "dark" : "light"}.png`,
          });
        }
      }
    }
  } finally {
    document.documentElement.classList.remove("dark");
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
