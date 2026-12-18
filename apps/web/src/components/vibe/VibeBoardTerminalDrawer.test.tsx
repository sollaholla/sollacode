// @vitest-environment happy-dom

import { EnvironmentId, ThreadId, type TerminalSummary } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  knownSessions: [] as Array<{
    readonly target: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly terminalId: string;
    };
    readonly state: {
      readonly summary: TerminalSummary | null;
      readonly hasRunningSubprocess: boolean;
    };
  }>,
  metadataLoaded: true,
  openTerminal: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  closeTerminal: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  lastDrawerProps: null as null | {
    readonly terminalIds: readonly string[];
    readonly activeTerminalId: string;
    readonly terminalLabelsById?: ReadonlyMap<string, string>;
    readonly onCloseTerminal: (terminalId: string) => void;
  },
}));

vi.mock("../../state/terminal", () => ({
  terminalEnvironment: {
    open: { _tag: "terminalOpen" },
    close: { _tag: "terminalClose" },
  },
}));

vi.mock("../../state/terminalSessions", () => ({
  useKnownTerminalSessions: () => fixture.knownSessions,
  useTerminalMetadataLoaded: () => fixture.metadataLoaded,
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly _tag?: string }) => {
    if (cmd?._tag === "terminalOpen") return fixture.openTerminal;
    if (cmd?._tag === "terminalClose") return fixture.closeTerminal;
    return vi.fn(async () => ({ _tag: "Success" as const }));
  },
}));

vi.mock("../chat/PersistentThreadTerminal", () => ({
  ThreadTerminalDrawerMount: (props: {
    readonly terminalIds: readonly string[];
    readonly activeTerminalId: string;
    readonly terminalLabelsById?: ReadonlyMap<string, string>;
    readonly onCloseTerminal: (terminalId: string) => void;
  }) => {
    fixture.lastDrawerProps = props;
    return (
      <div
        data-testid="mock-terminal-drawer"
        data-terminal-ids={props.terminalIds.join(",")}
        data-active-terminal-id={props.activeTerminalId}
        data-active-label={props.terminalLabelsById?.get(props.activeTerminalId) ?? ""}
      />
    );
  },
}));

import { useTerminalUiStateStore } from "../../terminalUiStateStore";
import { TooltipProvider } from "../ui/tooltip";
import { VibeBoardTerminalDrawer } from "./VibeBoardTerminalDrawer";

const ENV_ID = EnvironmentId.make("env-remote");
const THREAD_ID = ThreadId.make("vibe-board-proj-1");

function makeSessionSummary(terminalId: string, label: string): TerminalSummary {
  return {
    threadId: THREAD_ID,
    terminalId,
    cwd: "/srv/acme",
    worktreePath: null,
    status: "running",
    pid: 4242,
    exitCode: null,
    exitSignal: null,
    hasRunningSubprocess: true,
    label,
    updatedAt: "2026-12-11T12:00:00.000Z",
  };
}

describe("VibeBoardTerminalDrawer", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.knownSessions = [];
    fixture.metadataLoaded = true;
    fixture.openTerminal.mockClear();
    fixture.closeTerminal.mockClear();
    fixture.lastDrawerProps = null;
    useTerminalUiStateStore.setState({
      terminalUiStateByThreadKey: {},
      pendingOpenTerminalIdsByThreadKey: {},
      suppressedTerminalIdsByThreadKey: {},
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("reconciles pre-existing server sessions into a fresh client store and forwards subprocess labels", async () => {
    fixture.knownSessions = [
      {
        target: { environmentId: ENV_ID, threadId: THREAD_ID, terminalId: "term-1" },
        state: {
          summary: makeSessionSummary("term-1", "pnpm dev"),
          hasRunningSubprocess: true,
        },
      },
    ];

    const renderDrawer = () =>
      act(async () =>
        root.render(
          <TooltipProvider>
            <VibeBoardTerminalDrawer
              environmentId={ENV_ID}
              threadId={THREAD_ID}
              cwd="/srv/acme"
              keybindings={[]}
              focusRequestId={1}
              onHide={vi.fn()}
            />
          </TooltipProvider>,
        ),
      );

    await renderDrawer();

    const mounted = container.querySelector('[data-testid="mock-terminal-drawer"]');
    expect(mounted).not.toBeNull();
    expect(mounted?.getAttribute("data-terminal-ids")).toBe("term-1");
    expect(mounted?.getAttribute("data-active-terminal-id")).toBe("term-1");
    expect(mounted?.getAttribute("data-active-label")).toBe("pnpm dev");

    // Reconciles remote close cleanly when server removes the session
    fixture.knownSessions = [];
    await renderDrawer();
    expect(mounted?.getAttribute("data-terminal-ids")).toBe("");
  });

  it("retries closing suppressed terminals that still exist on the server", async () => {
    const threadRef = scopeThreadRef(ENV_ID, THREAD_ID);
    const threadKey = scopedThreadKey(threadRef);
    useTerminalUiStateStore.setState({
      suppressedTerminalIdsByThreadKey: { [threadKey]: ["term-2"] },
    });
    fixture.knownSessions = [
      {
        target: { environmentId: ENV_ID, threadId: THREAD_ID, terminalId: "term-2" },
        state: {
          summary: makeSessionSummary("term-2", "pnpm test"),
          hasRunningSubprocess: true,
        },
      },
    ];

    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeBoardTerminalDrawer
            environmentId={ENV_ID}
            threadId={THREAD_ID}
            cwd="/srv/acme"
            keybindings={[]}
            focusRequestId={1}
            onHide={vi.fn()}
          />
        </TooltipProvider>,
      ),
    );

    expect(fixture.closeTerminal).toHaveBeenCalledWith({
      environmentId: ENV_ID,
      input: { threadId: THREAD_ID, terminalId: "term-2", deleteHistory: true },
    });
  });
});
