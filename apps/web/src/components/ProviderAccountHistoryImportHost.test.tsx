// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      key: (index: number) => [...store.keys()][index] ?? null,
      removeItem: (key: string) => void store.delete(key),
      setItem: (key: string, value: string) => void store.set(key, value),
    } satisfies Storage,
  });
  return { environments: [] as ReadonlyArray<unknown>, importHistory: vi.fn() };
});

vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: fixture.environments }),
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => fixture.importHistory }));

import { collectProviderAccountHistory } from "../providerAccountHistoryImport";
import { type PersistedProviderUsageEntry, useProviderUsageStore } from "../providerUsageStore";
import { ProviderAccountHistoryImportHost } from "./ProviderAccountHistoryImportHost";

const studio = EnvironmentId.make("env-studio");
const reportedAt = "2026-12-01T10:00:00.000Z";

const entry = (
  accountKey: string,
  driver: string,
  overrides: Partial<PersistedProviderUsageEntry> = {},
): PersistedProviderUsageEntry => ({
  accountKey,
  driver: ProviderDriverKind.make(driver),
  windows: [{ key: "weekly", label: "Weekly", usedPercent: 40, resetAt: 1_800_000_000_000 }],
  reportedAt,
  ...overrides,
});
const byKey = (...entries: ReadonlyArray<PersistedProviderUsageEntry>) =>
  Object.fromEntries(entries.map((value) => [value.accountKey, value]));

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: reportedAt,
  models: [],
  slashCommands: [],
  skills: [],
};
const computer = (overrides: Partial<ServerProvider> = {}, phase = "connected") => ({
  environmentId: studio,
  connection: { phase },
  serverConfig: { providers: [{ ...provider, ...overrides }] },
});

/** Opens the app once and closes it again. */
const openApp = async (...environments: ReadonlyArray<unknown>) => {
  fixture.environments = environments;
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<ProviderAccountHistoryImportHost />));
  await act(async () => root.unmount());
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  fixture.importHistory.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  useProviderUsageStore.setState({
    byAccountKey: byKey(entry(`${studio}\0codex:account:old@example.com`, "codex")),
  });
});

it("takes only accounts saved under their own email, for this computer", () => {
  const accounts = collectProviderAccountHistory(
    byKey(
      entry(`${studio}\0codex:account:old@example.com`, "codex", {
        windows: [
          {
            key: "weekly",
            label: "Weekly",
            usedPercent: 140,
            resetAt: 0,
            decreaseCandidate: { usedPercent: 3, resetAt: null, firstSeenAt: reportedAt },
          },
          { key: "five-hour", label: "5 hour", usedPercent: 10, resetAt: null },
        ],
        resetCredits: { availableCount: 1, credits: [] },
      }),
      entry(`${studio}\0cursor:account:newer@example.com`, "cursor", {
        reportedAt: "2026-12-05T10:00:00.000Z",
      }),
      entry(`${studio}\0grok:instance:grok:type:api-key`, "grok"),
      entry(`${studio}\0claudeAgent:account:me@example.com`, "claudeAgent"),
      entry(`env-other\0codex:account:else@example.com`, "codex"),
    ),
    studio,
  );
  expect(accounts).toEqual([
    {
      driver: "cursor",
      email: "newer@example.com",
      windows: [{ key: "weekly", label: "Weekly", usedPercent: 40, resetAt: 1_800_000_000_000 }],
      reportedAt: "2026-12-05T10:00:00.000Z",
    },
    {
      driver: "codex",
      email: "old@example.com",
      windows: [{ key: "weekly", label: "Weekly", usedPercent: 100, resetAt: null }],
      reportedAt,
    },
  ]);
});

it("hands a computer its past accounts once", async () => {
  await openApp(computer({ pastAccounts: [] }));
  expect(fixture.importHistory).toHaveBeenCalledExactlyOnceWith({
    environmentId: studio,
    input: { accounts: [expect.objectContaining({ email: "old@example.com" })] },
  });
  await openApp(computer({ pastAccounts: [] }));
  expect(fixture.importHistory).toHaveBeenCalledOnce();
});

it("tries again the next time the app opens when the computer didn't take them", async () => {
  fixture.importHistory.mockResolvedValueOnce({ _tag: "Failure" });
  await openApp(computer({ pastAccounts: [] }));
  await openApp(computer({ pastAccounts: [] }));
  expect(fixture.importHistory).toHaveBeenCalledTimes(2);
});

it("waits for a connected computer that keeps the history", async () => {
  await openApp(computer(), computer({ pastAccounts: [] }, "offline"));
  expect(fixture.importHistory).not.toHaveBeenCalled();
  await openApp(computer({ pastAccounts: [] }));
  expect(fixture.importHistory).toHaveBeenCalledOnce();
});
