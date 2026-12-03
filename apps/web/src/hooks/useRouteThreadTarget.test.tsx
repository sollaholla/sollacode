// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ThreadRouteTarget } from "../threadRoutes";

const mocks = vi.hoisted(() => ({
  params: {} as Record<string, string | undefined>,
  useParamsOptions: [] as Array<Record<string, unknown>>,
  primaryEnvironmentId: "env-primary" as string | null,
  readAtoms: [] as Array<unknown>,
  queriedAtoms: [] as Array<unknown>,
  agentsSnapshot: null as {
    readonly type: "snapshot";
    readonly agents: ReadonlyArray<{
      readonly vmAgentId: string;
      readonly threadId: string | null;
    }>;
  } | null,
  primaryAtomSentinel: Symbol("primaryEnvironmentIdAtom"),
}));

vi.mock("@tanstack/react-router", () => ({
  useParams: (options: {
    select: (params: Record<string, string | undefined>) => unknown;
    structuralSharing?: boolean;
  }) => {
    mocks.useParamsOptions.push(options as unknown as Record<string, unknown>);
    return options.select(mocks.params);
  },
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    mocks.readAtoms.push(atom);
    return atom === mocks.primaryAtomSentinel ? mocks.primaryEnvironmentId : null;
  },
}));

vi.mock("../state/primaryEnvironment", () => ({
  primaryEnvironmentIdAtom: mocks.primaryAtomSentinel,
}));

vi.mock("../state/vmAgents", () => ({
  vmAgentEnvironment: {
    agents: (input: { readonly environmentId: string }) => ({
      kind: "agents-atom",
      environmentId: input.environmentId,
    }),
  },
}));

vi.mock("../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) => {
    mocks.queriedAtoms.push(atom);
    return {
      data: atom === null ? null : mocks.agentsSnapshot,
      error: null,
      isPending: false,
    };
  },
}));

import { useRouteThreadTarget } from "./useRouteThreadTarget";

describe("useRouteThreadTarget", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.params = {};
    mocks.useParamsOptions = [];
    mocks.primaryEnvironmentId = "env-primary";
    mocks.readAtoms = [];
    mocks.queriedAtoms = [];
    mocks.agentsSnapshot = null;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("keeps referential stability on thread routes and skips agent/primary subscriptions", async () => {
    mocks.params = { environmentId: "env-1", threadId: "thread-1" };
    const seen: Array<ThreadRouteTarget | null> = [];
    function Harness(_props: { tick: number }) {
      seen.push(useRouteThreadTarget());
      return null;
    }

    await act(async () => {
      root.render(<Harness tick={1} />);
    });
    await act(async () => {
      root.render(<Harness tick={2} />);
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      kind: "server",
      threadRef: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make("thread-1"),
      },
    });
    expect(seen[1]).toBe(seen[0]);
    expect(mocks.useParamsOptions.every((opts) => opts.structuralSharing === true)).toBe(true);
    expect(mocks.readAtoms).not.toContain(mocks.primaryAtomSentinel);
    expect(mocks.queriedAtoms).toEqual([null, null]);
  });

  it("resolves canonical agent routes with stable references and without primaryEnvironmentId subscription", async () => {
    mocks.params = { environmentId: "env-remote", agentId: "agent-1" };
    mocks.agentsSnapshot = {
      type: "snapshot",
      agents: [{ vmAgentId: "agent-1", threadId: "agent-thread-1" }],
    };
    const seen: Array<ThreadRouteTarget | null> = [];
    function Harness(_props: { tick: number }) {
      seen.push(useRouteThreadTarget());
      return null;
    }

    await act(async () => {
      root.render(<Harness tick={1} />);
    });
    await act(async () => {
      root.render(<Harness tick={2} />);
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      kind: "server",
      threadRef: {
        environmentId: EnvironmentId.make("env-remote"),
        threadId: ThreadId.make("agent-thread-1"),
      },
    });
    expect(seen[1]).toBe(seen[0]);
    expect(mocks.readAtoms).not.toContain(mocks.primaryAtomSentinel);
    expect(mocks.queriedAtoms[0]).toEqual({ kind: "agents-atom", environmentId: "env-remote" });
  });

  it("falls back to primaryEnvironmentId only on legacy /agents/$agentId routes", async () => {
    mocks.params = { agentId: "agent-1" };
    mocks.primaryEnvironmentId = "env-primary";
    mocks.agentsSnapshot = {
      type: "snapshot",
      agents: [{ vmAgentId: "agent-1", threadId: "agent-thread-legacy" }],
    };
    let resolved: ThreadRouteTarget | null = null;
    function Harness() {
      resolved = useRouteThreadTarget();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(mocks.readAtoms).toContain(mocks.primaryAtomSentinel);
    expect(resolved).toEqual({
      kind: "server",
      threadRef: {
        environmentId: EnvironmentId.make("env-primary"),
        threadId: ThreadId.make("agent-thread-legacy"),
      },
    });
  });
});
