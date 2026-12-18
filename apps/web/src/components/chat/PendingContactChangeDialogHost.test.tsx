// @vitest-environment happy-dom

import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VmAgentId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  CONTACT_CHANGE_QUESTION_ID,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const envId = EnvironmentId.make("studio-mac");
const agentThreadId = ThreadId.make("thread-agent");
const standaloneThreadId = ThreadId.make("thread-plain");
const agentId = VmAgentId.make("agent-acme");
const otherAgentId = VmAgentId.make("agent-other");

const sampleRequest: ContactChangeRequest = {
  action: "update",
  displayName: "Alex Rivera",
  reason: "Alex shared a new work phone number.",
  matchedContactName: "Alex Rivera",
  fields: {
    firstName: "Alex",
    lastName: "Rivera",
    phones: [{ value: "+15550101234", label: "work" }],
  },
};

const mocks = vi.hoisted(() => ({
  pathname: "/",
  navigate: vi.fn(),
  threads: [] as EnvironmentThreadShell[],
  listeners: new Set<() => void>(),
  agentsResult: null as unknown as AsyncResult.AsyncResult<
    {
      readonly type: "snapshot";
      readonly agents: ReadonlyArray<{
        readonly vmAgentId: VmAgentId;
        readonly threadId: ThreadId;
        readonly name: string;
      }>;
    },
    unknown
  >,
  respondToUserInput: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useLocation: (opts?: { select?: (loc: { pathname: string }) => unknown }) =>
    opts?.select ? opts.select({ pathname: mocks.pathname }) : { pathname: mocks.pathname },
  useNavigate: () => mocks.navigate,
}));

vi.mock("@effect/atom-react", async () => {
  const React = await import("react");
  return {
    useAtomValue: () =>
      React.useSyncExternalStore(
        (listener) => {
          mocks.listeners.add(listener);
          return () => mocks.listeners.delete(listener);
        },
        () => mocks.agentsResult,
      ),
  };
});

vi.mock("../../state/entities", () => ({
  useThreadShells: () => mocks.threads,
  useThreadDetail: (ref: { threadId: ThreadId }) => ({
    activities: [
      {
        id: `act-${ref.threadId}`,
        kind: "user-input.requested",
        createdAt: "2026-10-01T12:00:00.000Z",
        payload: {
          requestId: ApprovalRequestId.make(`contact-change:${ref.threadId}`),
          questions: [
            {
              id: CONTACT_CHANGE_QUESTION_ID,
              header: "Contact",
              question: "Approve contact update?",
              options: [
                { label: CONTACT_CHANGE_APPROVE_CHOICE, description: "Approve" },
                { label: CONTACT_CHANGE_DENY_CHOICE, description: "Deny" },
              ],
            },
          ],
          contactChangeRequest: sampleRequest,
        },
      },
    ],
  }),
}));

vi.mock("../../session-logic", () => ({
  derivePendingUserInputs: (
    activities: ReadonlyArray<{
      payload: {
        requestId: ApprovalRequestId;
        questions: ReadonlyArray<{ id: string }>;
        contactChangeRequest: ContactChangeRequest;
      };
      createdAt: string;
    }>,
  ) =>
    activities.map((activity) => ({
      requestId: activity.payload.requestId,
      createdAt: activity.createdAt,
      questions: activity.payload.questions,
      contactChangeRequest: activity.payload.contactChangeRequest,
    })),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.respondToUserInput,
}));

vi.mock("../../state/vmAgents", () => ({
  vmAgentEnvironment: {
    agents: () => "agents-atom",
  },
}));

vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

import { PendingContactChangeDialogHost } from "./PendingContactChangeDialogHost";

function makeThread(id: ThreadId, title: string): EnvironmentThreadShell {
  const time = "2026-10-01T12:00:00.000Z";
  return {
    environmentId: envId,
    id,
    projectId: ProjectId.make("project-1"),
    title,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model-1" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: time,
    updatedAt: time,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: true,
    hasActionableProposedPlan: false,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.pathname = "/";
  mocks.navigate.mockReset();
  mocks.respondToUserInput.mockReset();
  mocks.threads = [];
  mocks.agentsResult = AsyncResult.initial();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("PendingContactChangeDialogHost", () => {
  it("suppresses modal on the thread route, defers until agents resolve on agent routes, and routes Open chat", () => {
    mocks.threads = [makeThread(agentThreadId, "Ops Agent")];

    // 1. Direct thread route suppresses modal immediately.
    mocks.pathname = `/${envId}/${agentThreadId}`;
    act(() => root.render(<PendingContactChangeDialogHost />));
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 2. Agent route with unresolved agents snapshot defers modal (no flash).
    mocks.pathname = `/agents/${envId}/${agentId}`;
    mocks.agentsResult = AsyncResult.initial();
    act(() => root.render(<PendingContactChangeDialogHost />));
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 3. Once snapshot resolves and identifies this agent as owner, modal stays suppressed.
    mocks.agentsResult = AsyncResult.success({
      type: "snapshot",
      agents: [{ vmAgentId: agentId, threadId: agentThreadId, name: "Ops Agent" }],
    });
    act(() => {
      for (const listener of mocks.listeners) listener();
      root.render(<PendingContactChangeDialogHost />);
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 4. Navigating to a DIFFERENT agent route shows the modal and "Open chat" targets the owning agent.
    mocks.pathname = `/agents/${envId}/${otherAgentId}`;
    act(() => root.render(<PendingContactChangeDialogHost />));
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Alex Rivera");

    const openChatBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Open chat",
    );
    expect(openChatBtn).toBeDefined();
    act(() => openChatBtn?.click());
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agents/$environmentId/$agentId",
      params: { environmentId: envId, agentId },
    });
  });

  it("routes Open chat for non-agent threads to the direct thread route", () => {
    mocks.threads = [makeThread(standaloneThreadId, "Plain chat")];
    mocks.pathname = "/settings";
    mocks.agentsResult = AsyncResult.success({
      type: "snapshot",
      agents: [],
    });
    act(() => root.render(<PendingContactChangeDialogHost />));

    const openChatBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Open chat",
    );
    expect(openChatBtn).toBeDefined();
    act(() => openChatBtn?.click());
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: envId, threadId: standaloneThreadId },
    });
  });

  it("does not permanently suppress modals on agent routes when the agents stream fails", () => {
    mocks.threads = [makeThread(standaloneThreadId, "Plain chat")];
    mocks.pathname = `/agents/${envId}/${otherAgentId}`;
    mocks.agentsResult = AsyncResult.fail(new Error("RPC failed"));
    act(() => root.render(<PendingContactChangeDialogHost />));
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
