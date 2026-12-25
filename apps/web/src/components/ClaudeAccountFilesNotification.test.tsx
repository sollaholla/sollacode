// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => void store.delete(key),
    setItem: (key: string, value: string) => void store.set(key, value),
  } satisfies Storage;
  Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
  return {
    storage,
    environments: [] as ReadonlyArray<unknown>,
    navigate: vi.fn(),
    add: vi.fn((_options: Record<string, unknown>) => `toast-${fixture.add.mock.calls.length}`),
    close: vi.fn(),
  };
});

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => fixture.navigate }));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: fixture.environments }),
  usePrimaryEnvironmentId: () => "mac",
}));
vi.mock("./ui/toast", () => ({
  toastManager: fixture,
  stackedThreadToast: (options: Record<string, unknown>) => options,
}));

import { ClaudeAccountFilesNotificationHost } from "./ClaudeAccountFilesNotification";
import { separateAccountFilesText } from "./ClaudeAccountFilesNotification.logic";

const login = (
  files: ReadonlyArray<readonly [file: string, since: string]>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claude_account_2"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude 2",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...(files.length > 0
    ? { separateAccountFiles: files.map(([file, since]) => ({ file, since })) }
    : {}),
  ...overrides,
});

const computer = (id: string, label: string, provider: ServerProvider, phase = "connected") => ({
  environmentId: EnvironmentId.make(id),
  label,
  connection: { phase },
  serverConfig: { providers: [provider] },
});

const titleOf = (call: number) =>
  renderToStaticMarkup(<>{fixture.add.mock.calls[call]?.[0].title as ReactNode}</>);

async function withHost(
  run: (host: {
    readonly update: (...environments: ReadonlyArray<unknown>) => Promise<void>;
    readonly reload: () => Promise<void>;
  }) => Promise<void>,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  let root = createRoot(container);
  const render = () => act(async () => root.render(<ClaudeAccountFilesNotificationHost />));
  try {
    await run({
      update: async (...environments) => {
        fixture.environments = environments;
        await render();
      },
      reload: async () => {
        await act(async () => root.unmount());
        root = createRoot(container);
        await render();
      },
    });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}

const JANUARY = "2026-01-02T00:00:00.000Z";
const FEBRUARY = "2026-02-02T00:00:00.000Z";

beforeEach(() => {
  fixture.storage.clear();
  vi.clearAllMocks();
});

it("tells the person once, and again only for a new difference", () =>
  withHost(async ({ update, reload }) => {
    await update(computer("mac", "Studio Mac", login([])));
    expect(fixture.add).not.toHaveBeenCalled();

    const kept = computer("mac", "Studio Mac", login([["CLAUDE.md", JANUARY]]));
    await update(kept);
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(fixture.add.mock.calls[0]?.[0]).toMatchObject({
      timeout: 0,
      description: separateAccountFilesText([{ file: "CLAUDE.md", since: JANUARY }]),
    });
    expect(titleOf(0)).toBe("Claude 2");

    // Showing it saved it: neither its own update nor a restart repeats it,
    // though nobody closed it.
    await update({ ...kept });
    await reload();
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(fixture.close).not.toHaveBeenCalled();

    await update(computer("mac", "Studio Mac", login([["CLAUDE.md", FEBRUARY]])));
    expect(fixture.add).toHaveBeenCalledTimes(2);
    // Shared again: the open notice no longer applies.
    await update(computer("mac", "Studio Mac", login([])));
    expect(fixture.close).toHaveBeenCalledWith("toast-2");
  }));

it("lists a login's files in one notice and opens Settings for this computer", () =>
  withHost(async ({ update }) => {
    await update(
      computer(
        "mac",
        "Studio Mac",
        login([
          ["settings.json", JANUARY],
          ["CLAUDE.md", JANUARY],
        ]),
      ),
    );
    expect(fixture.add).toHaveBeenCalledTimes(1);
    const options = fixture.add.mock.calls[0]![0];
    expect(options.description).toContain("its own settings.json and CLAUDE.md, which differ");
    (options.actionProps as { readonly onClick: () => void }).onClick();
    expect(fixture.close).toHaveBeenCalledWith("toast-1");
    expect(fixture.navigate).toHaveBeenCalledWith({ to: "/settings/providers" });
  }));

it("names another computer, without a Settings action that couldn't reach it", () =>
  withHost(async ({ update }) => {
    const provider = login([["CLAUDE.md", JANUARY]], { displayName: "work@example.com" });
    await update(computer("pc", "Office PC", provider, "reconnecting"));
    await update(computer("pc", "Office PC", { ...provider, enabled: false }));
    expect(fixture.add).not.toHaveBeenCalled();

    await update(computer("pc", "Office PC", provider));
    expect(fixture.add).toHaveBeenCalledTimes(1);
    expect(titleOf(0)).toContain(" on Office PC");
    // People name a login after its email.
    expect(titleOf(0)).not.toContain("work@example.com");
    expect(fixture.add.mock.calls[0]?.[0]).not.toHaveProperty("actionProps");
  }));
