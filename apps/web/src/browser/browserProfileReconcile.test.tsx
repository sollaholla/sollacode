// @vitest-environment happy-dom
import type { EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import { AGENTS_PROJECT_ID, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { reconcile, state } = vi.hoisted(() => ({
  reconcile: vi.fn<(inventory: unknown) => Promise<void>>(),
  state: {
    environmentId: "",
    shell: null as unknown,
    archived: { data: null as { threads: ReadonlyArray<unknown> } | null, error: null as unknown },
  },
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.shell }));
vi.mock("~/state/shell", () => ({ environmentShell: { stateValueAtom: () => null } }));
vi.mock("~/state/orchestration", () => ({
  orchestrationEnvironment: { archivedShellSnapshot: () => null },
}));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => state.archived }));
vi.mock("~/state/environments", () => ({
  useEnvironments: () => ({
    // A new list every render, as when another computer's connection changes.
    environments: [
      {
        environmentId: state.environmentId,
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
      },
    ],
  }),
}));
vi.mock("~/components/preview/previewBridge", () => ({
  previewBridge: { reconcileBrowserProfiles: reconcile },
}));

import { BrowserProfileReconcilers, useBrowserProfilesReady } from "./browserProfileReconcile";

let testNumber = 0;
let ready: ReadonlySet<string> = new Set();

function Probe() {
  ready = useBrowserProfilesReady();
  return null;
}

/** This computer's chat list, with one project per id and one agent per id. */
const shell = (
  status: EnvironmentShellState["status"],
  projectIds: ReadonlyArray<string>,
  agentIds: ReadonlyArray<string> = [],
) => ({
  status,
  error: Option.none(),
  snapshot: Option.some({
    projects: [...projectIds, AGENTS_PROJECT_ID].map((id) => ({ id })),
    threads: agentIds.map((id) => ({ id, projectId: AGENTS_PROJECT_ID })),
  }),
});

describe("BrowserProfileReconcilers", () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (next: ReturnType<typeof shell>) =>
    act(async () => {
      state.shell = next;
      root.render(
        <StrictMode>
          <BrowserProfileReconcilers />
          <Probe />
        </StrictMode>,
      );
    });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // The ready set lasts as long as the page, so each test is its own computer.
    testNumber += 1;
    state.environmentId = EnvironmentId.make(`env-${testNumber}`);
    state.archived = { data: { threads: [] }, error: null };
    reconcile.mockReset().mockResolvedValue(undefined);
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not report the same owners again after a reconnect", async () => {
    await render(shell("live", ["project-a", "project-b"], ["agent-a"]));
    await render(shell("synchronizing", ["project-a", "project-b"], ["agent-a"]));
    await render(shell("live", ["project-b", "project-a"], ["agent-a"]));
    expect(reconcile).toHaveBeenCalledTimes(1);

    await render(shell("live", ["project-b", "project-a"], ["agent-a", "agent-b"]));
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentRootThreadIds: ["agent-a", "agent-b"] }),
    );
  });

  it("lets browsers attach when a report finishes after the list has changed state", async () => {
    let finish = () => {};
    reconcile.mockReturnValue(new Promise((resolve) => (finish = () => resolve())));
    await render(shell("live", ["project-a"]));
    await render(shell("synchronizing", ["project-a"]));
    await render(shell("live", ["project-a"]));
    expect(ready.has(state.environmentId)).toBe(false);

    await act(async () => finish());
    expect(ready.has(state.environmentId)).toBe(true);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("waits for a live list, so a cached one cannot retire a new owner's profile", async () => {
    await render(shell("cached", ["project-a"]));
    expect(reconcile).not.toHaveBeenCalled();
    expect(ready.has(state.environmentId)).toBe(false);
  });

  it("lets browsers attach without a report when the archived list cannot be read", async () => {
    state.archived = { data: null, error: "Could not read archived chats." };
    await render(shell("cached", ["project-a"]));
    expect(reconcile).not.toHaveBeenCalled();
    expect(ready.has(state.environmentId)).toBe(true);
  });

  it("reports again after a failed call once the list is live again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    reconcile.mockRejectedValueOnce(new Error("The desktop did not answer"));
    await render(shell("live", ["project-a"]));
    expect(ready.has(state.environmentId)).toBe(true);
    expect(logged).toHaveBeenCalledTimes(1);

    await render(shell("synchronizing", ["project-a"]));
    await render(shell("live", ["project-a"]));
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
});
