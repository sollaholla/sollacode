// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ThreadProviderAssignments } from "./ThreadProviderAssignments";

const fixture = vi.hoisted(() => {
  const threads = Array.from({ length: 30 }, (_, index) => ({
    id: `thread-${index}`,
    environmentId: "host",
    title: `Chat ${index + 1}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    modelSelection: { instanceId: "existing", model: "model" },
    runtimeMode: "full-access",
    interactionMode: "agent",
    // Two chats are mid-turn (one with a background task), one is cleanly stopped,
    // one is usage paused, and one is in a resumable failure state.
    session:
      index < 2
        ? {
            status: "running",
            activeTurnId: `turn-${index}`,
            providerInstanceId: "existing",
            lastError: null,
          }
        : index === 3
          ? {
              status: "error",
              activeTurnId: null,
              providerInstanceId: "existing",
              lastError: "You hit your usage limit",
            }
          : index === 4
            ? {
                status: "error",
                activeTurnId: null,
                providerInstanceId: "existing",
                lastError: "Provider crashed unexpectedly",
              }
            : { status: index === 2 ? "stopped" : "ready", activeTurnId: null, lastError: null },
    backgroundTasks: index === 1 ? { count: 1 } : null,
    pendingWork: null,
  }));
  const provider = {
    instanceId: "studio-codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [
      { slug: "default-model", name: "Default model", isDefault: true },
      {
        slug: "studio-model",
        name: "Studio model",
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Effort",
              type: "select",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        },
      },
    ],
  };
  return {
    threads,
    configs: new Map([
      [
        "host",
        {
          settings: {},
          providers: [provider],
          environment: {
            capabilities: { turnStartActiveTurnGuard: true, pausedThreadBulkResume: true },
          },
        },
      ],
    ]),
    update: vi.fn(async () => ({ _tag: "Success" })),
    startTurn: vi.fn(async (_command: { readonly input: Record<string, unknown> }) => ({
      _tag: "Success",
    })),
    resumePausedThreads: vi.fn(
      async (command: { readonly input: { readonly threadIds: ReadonlyArray<string> } }) => ({
        _tag: "Success",
        value: { queued: command.input.threadIds.length },
      }),
    ),
    stopResumingThreads: vi.fn(async () => ({ _tag: "Success", value: { stopped: true } })),
  };
});

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => fixture.configs,
}));
vi.mock("../../state/entities", () => ({ useThreadShells: () => fixture.threads }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "host" }));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: {
    resumePausedThreads: "resumePausedThreads",
    stopResumingThreads: "stopResumingThreads",
  },
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../../state/threads", () => ({
  threadEnvironment: { updateMetadata: "updateMetadata", startTurn: "startTurn" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => {
    if (command === "startTurn") return fixture.startTurn;
    if (command === "resumePausedThreads") return fixture.resumePausedThreads;
    if (command === "stopResumingThreads") return fixture.stopResumingThreads;
    return fixture.update;
  },
}));

it("sorts the whole result set and selects matching chats beyond the displayed page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const firstChat = () =>
    container.querySelector<HTMLButtonElement>("tbody tr td:nth-child(2) button");
  const click = async (button: HTMLElement) => {
    await act(async () => button.click());
  };

  try {
    await act(async () => root.render(<ThreadProviderAssignments />));
    expect(container.querySelectorAll("tbody tr")).toHaveLength(25);
    expect(firstChat()?.textContent).toBe("Chat 30");
    const title = firstChat()!;
    Object.defineProperty(title.querySelector("span"), "scrollWidth", { value: 300 });
    const matches = title.matches.bind(title);
    vi.spyOn(title, "matches").mockImplementation(
      (selector) => selector === ":focus-visible" || matches(selector),
    );
    await act(async () => title.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Chat 30");
    await act(async () => title.blur());

    const sortByChat = Array.from(container.querySelectorAll("thead button")).find(
      (button) => button.textContent === "Chat",
    ) as HTMLButtonElement;
    await click(sortByChat);
    expect(firstChat()?.textContent).toBe("Chat 1");
    expect(sortByChat.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
    await click(sortByChat);
    expect(firstChat()?.textContent).toBe("Chat 30");
    expect(sortByChat.closest("th")?.getAttribute("aria-sort")).toBe("descending");

    await click(container.querySelector<HTMLElement>('[aria-label="Select all matching chats"]')!);
    expect(container.textContent).toContain("30 selected");
    const selectBulk = async (field: string, option: string) => {
      const control = container.querySelector<HTMLElement>(`[aria-label^="Bulk ${field}:"]`)!;
      expect(control.getAttribute("role")).toBe("combobox");
      expect(control.hasAttribute("disabled")).toBe(false);
      await click(control);
      expect(control.getAttribute("aria-expanded")).toBe("true");
      const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
      await click(options.find((item) => item.textContent === option)!);
    };
    await selectBulk("provider", "Codex");
    await selectBulk("model", "Studio model");
    await selectBulk("effort", "Low");
    const apply = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Apply",
    )!;
    expect(apply.disabled).toBe(false);
    await click(apply);
    expect(fixture.update).toHaveBeenCalledTimes(30);
    expect(fixture.update).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          modelSelection: {
            instanceId: "studio-codex",
            model: "studio-model",
            options: [{ id: "reasoningEffort", value: "low" }],
          },
        }),
      }),
    );
    expect(container.textContent).toContain(
      "30 chats updated. 2 working chats are switching now. 2 paused chats are resuming.",
    );
    // Usage-paused and resumable failed chats resume after their assignments are saved.
    expect(fixture.resumePausedThreads).toHaveBeenCalledTimes(1);
    expect(fixture.resumePausedThreads).toHaveBeenCalledWith({
      environmentId: "host",
      input: { threadIds: ["thread-4", "thread-3"] },
    });
    const stopResuming = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Stop resuming",
    );
    expect(stopResuming).toBeDefined();
    await click(stopResuming!);
    expect(fixture.stopResumingThreads).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Stopped resuming remaining chats.");
    // Only the chats that were mid-turn are handed over; cleanly stopped or idle
    // chats are saved and never started.
    expect(fixture.startTurn).toHaveBeenCalledTimes(2);
    const handOffs = new Map(
      fixture.startTurn.mock.calls.map(([call]) => {
        const { input } = call as unknown as {
          input: {
            threadId: string;
            expectedActiveTurnId: string;
            message: { messageId: string; text: string };
          };
        };
        return [input.threadId, input];
      }),
    );
    expect([...handOffs.keys()].sort()).toEqual(["thread-0", "thread-1"]);
    expect(handOffs.get("thread-0")).toMatchObject({
      expectedActiveTurnId: "turn-0",
      modelSelection: { instanceId: "studio-codex", model: "studio-model" },
      runtimeMode: "full-access",
      interactionMode: "agent",
    });
    expect(handOffs.get("thread-0")?.message.text).toMatch(
      /^Settings updated: studio-model with low effort\./,
    );
    expect(handOffs.get("thread-0")?.message.messageId).not.toContain("held-user-message");
    // Background work is not cut short: that hand-off waits for it.
    expect(handOffs.get("thread-1")?.message.messageId).toMatch(
      /^held-user-message:background:selection:/,
    );
    expect(container.textContent).not.toContain("Show more chats");
    const region = container.querySelector<HTMLElement>('[aria-label="Chat assignments table"]')!;
    Object.defineProperties(region, {
      clientHeight: { value: 440 },
      scrollHeight: { value: 1540, configurable: true },
      scrollTop: { value: 1000, writable: true },
    });
    await act(async () => region.dispatchEvent(new Event("scroll")));
    expect(container.querySelectorAll('tbody [role="checkbox"][aria-checked="true"]')).toHaveLength(
      30,
    );
    expect(region.className).toContain("mask-b-from");
    Object.defineProperty(region, "scrollHeight", { value: 1840 });
    region.scrollTop = 1400;
    await act(async () => region.dispatchEvent(new Event("scroll")));
    expect(region.className).not.toContain("mask-b-from");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("locks model and effort columns for Shared Backend providers and displays pool-level guidance", async () => {
  const originalConfig = fixture.configs.get("host")!;
  const sharedProvider = {
    instanceId: "antigravity",
    driver: "antigravity",
    displayName: "Antigravity",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    runtimeCapabilities: {
      taskStop: true,
      textGeneration: true,
      threadRollback: true,
      threadFork: false,
      modelSwitchRequiresNewThread: false,
      sharedBackend: true,
    },
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isDefault: true,
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "medium", label: "Medium" },
                { id: "high", label: "High", isDefault: true },
              ],
            },
          ],
        },
      },
    ],
  };
  const targetThread = fixture.threads[29]!;
  const originalThreadSelection = targetThread.modelSelection;
  targetThread.modelSelection = { instanceId: "antigravity", model: "gemini-4-neon" };
  // A side chat on the same provider runs dedicated, so it keeps its own model.
  const sideChat = fixture.threads[28]!;
  const originalSideChatSelection = sideChat.modelSelection;
  Object.assign(sideChat, {
    isSideChat: true,
    sideChatParentThreadId: targetThread.id,
    modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
  });
  fixture.configs.set("host", {
    ...originalConfig,
    settings: {
      chatMode: "shared-backend",
      sharedBackend: {
        maxActiveThreads: 4,
        contextRotationTokens: 300_000,
        defaultInstanceId: null,
        instances: {
          antigravity: {
            modelSelection: {
              instanceId: "antigravity",
              model: "gemini-4-neon",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      },
    },
    providers: [
      sharedProvider as unknown as (typeof originalConfig.providers)[number],
      ...originalConfig.providers,
    ],
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<ThreadProviderAssignments />);
    });

    expect(
      container.querySelector('[data-shared-backend-assignments-banner="true"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Shared Backend mode is active.");
    const lockedModelCell = container.querySelector(
      `[data-shared-backend-locked-model="${targetThread.id}"]`,
    );
    expect(lockedModelCell?.textContent).toContain("Gemini 4 Neon");
    expect(lockedModelCell?.textContent).toContain("Shared");
    const lockedEffortCell = container.querySelector(
      `[data-shared-backend-locked-effort="${targetThread.id}"]`,
    );
    expect(lockedEffortCell?.textContent).toContain("High");
    expect(lockedEffortCell?.textContent).toContain("Pool");
    expect(
      container.querySelector(`[aria-label="Provider for ${sideChat.title}: Antigravity"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-shared-backend-locked-model="${sideChat.id}"]`),
    ).toBeNull();
    expect(
      container.querySelector(`[data-shared-backend-locked-effort="${sideChat.id}"]`),
    ).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    targetThread.modelSelection = originalThreadSelection;
    sideChat.modelSelection = originalSideChatSelection;
    Reflect.deleteProperty(sideChat, "isSideChat");
    Reflect.deleteProperty(sideChat, "sideChatParentThreadId");
    fixture.configs.set("host", originalConfig);
  }
});
