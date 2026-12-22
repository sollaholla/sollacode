import "../index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  deferredHostApprovalsAtom,
  hostApprovalKey,
  reviewDeferredHostApprovalAtom,
  type ScopedHostApprovalPrompt,
} from "@t3tools/client-runtime/state/host-approval";
import type { ThreadNotification } from "@t3tools/client-runtime/state/thread-notifications";
import { EnvironmentId, ThreadId, VmAgentId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { centerOf, createPointer, type Point, settle } from "../../test/browserGeometry";
import { useNotificationDismissals } from "../state/threadNotifications";
import { NotificationBell } from "./NotificationBell";

const fixture = vi.hoisted(() => ({
  notifications: [] as ReadonlyArray<unknown>,
  navigate: vi.fn(),
  command: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => fixture.navigate,
}));
vi.mock("../state/entities", () => ({ useThreadShellsWhen: () => [] }));
vi.mock("../state/vmAgents", () => ({ vmAgentEnvironment: {} }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => fixture.command }));
vi.mock("../state/threadNotifications", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  const { create } = await import("zustand");
  const useNotificationDismissals = create<{
    dismissed: ReadonlyArray<string>;
    hide: (keys: ReadonlyArray<string>) => void;
  }>((set) => ({
    dismissed: [],
    hide: (keys) => set((state) => ({ dismissed: [...state.dismissed, ...keys] })),
  }));
  return {
    inboxAttentionAtom: Atom.make(new Map()),
    useNotificationDismissals,
    useNotificationHighlight: create(() => ({ show: () => {} })),
    useInboxNotifications: () => {
      const dismissed = useNotificationDismissals((state) => state.dismissed);
      return (fixture.notifications as ReadonlyArray<ThreadNotification>).filter(
        (entry) => !dismissed.includes(entry.key),
      );
    },
  };
});

const environmentId = EnvironmentId.make("studio");

function makeNotification(name: string, preview: string): ThreadNotification {
  const threadId = ThreadId.make(name);
  const occurredAt = "2026-12-20T12:00:00.000Z";
  return {
    key: name,
    environmentId,
    threadId,
    chatTitle: "Acme",
    title: `Update from ${name}`,
    preview,
    occurredAt,
    kind: "agent-alert",
    attention: {
      id: name,
      vmAgentId: VmAgentId.make("scout"),
      threadId,
      kind: "agent-alert",
      title: `Update from ${name}`,
      preview,
      occurredAt,
    },
  };
}

const short = makeNotification("short", "The build finished.");
const long = makeNotification("long", "The nightly report covers every page. ".repeat(12));
const approval: ScopedHostApprovalPrompt = {
  environmentId,
  environmentLabel: "Studio Mac",
  deferred: true,
  prompt: {
    requestId: "request-1",
    kind: "macos-sudo",
    inputMode: "confirm",
    title: "Install a tool",
    message: "Acme wants to install a tool.",
    createdAt: "2026-12-20T12:00:00.000Z",
    expiresAt: "2026-12-20T12:05:00.000Z",
  },
};

let registry: AtomRegistry.AtomRegistry;
let container: HTMLElement;
let root: Root;
let pointer: Awaited<ReturnType<typeof createPointer>>;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await page.viewport(420, 760);
  fixture.notifications = [short, long];
  fixture.navigate.mockReset();
  fixture.command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  useNotificationDismissals.setState({ dismissed: [] });
  registry = AtomRegistry.make();
  registry.mount(deferredHostApprovalsAtom);
  registry.mount(reviewDeferredHostApprovalAtom);
  registry.set(deferredHostApprovalsAtom, [approval]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={registry}>
        <NotificationBell />
      </RegistryContext.Provider>,
    ),
  );
  pointer = await createPointer();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  registry.dispose();
  vi.unstubAllGlobals();
});

function popup() {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

/** Rows are measured only once the popup stops moving, so every point is where it looks. */
async function popupSettled() {
  while (popup()?.getAnimations({ subtree: true }).length !== 0) await settle(20);
}

async function openBell() {
  if (popup()?.hasAttribute("data-open")) return;
  while (popup()) await settle(20);
  await pointer.click(centerOf(container.querySelector('[aria-label^="Notifications"]')!));
  await popupSettled();
}

function row(entry: ThreadNotification) {
  return popup()!.querySelector(`[aria-label="Dismiss ${entry.title}"]`)!.closest("li")!;
}

function preview(entry: ThreadNotification) {
  return row(entry).querySelector<HTMLElement>('[data-slot="notification-preview"]')!;
}

const spots: Record<string, (entry: ThreadNotification) => Point> = {
  "top padding": (entry) => {
    const box = row(entry).getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + 4 };
  },
  "left padding": (entry) => {
    const box = row(entry).getBoundingClientRect();
    return { x: box.left + 4, y: box.top + box.height / 2 };
  },
  "bottom padding": (entry) => {
    const box = row(entry).getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.bottom - 4 };
  },
  "below Dismiss": (entry) => {
    const box = row(entry).getBoundingClientRect();
    return { x: box.right - 16, y: box.bottom - 8 };
  },
  icon: (entry) => centerOf(row(entry).querySelector("svg")!),
  title: (entry) => centerOf(row(entry).querySelector("button")!),
  preview: (entry) => {
    const box = preview(entry).getBoundingClientRect();
    return { x: box.left + 20, y: box.top + box.height / 2 };
  },
};

/** Presses every spot on both rows and returns the threads each press opened. */
async function openedFromEverySpot(press: (point: Point) => Promise<void>) {
  const opened: Record<string, ReadonlyArray<string>> = {};
  const expected: Record<string, ReadonlyArray<string>> = {};
  for (const entry of [short, long]) {
    for (const [name, spot] of Object.entries(spots)) {
      await openBell();
      // A faded preview paints differently from a short one, so both kinds have to be here.
      expect(preview(entry).hasAttribute("data-clipped")).toBe(entry === long);
      await press(spot(entry));
      await settle(50);
      opened[`${entry.key}: ${name}`] = fixture.navigate.mock.calls.map(
        ([target]) => target.params.threadId,
      );
      expected[`${entry.key}: ${name}`] = [entry.threadId];
      fixture.navigate.mockClear();
    }
  }
  return { opened, expected };
}

it("opens a notification once from a tap anywhere on its row", async () => {
  const { opened, expected } = await openedFromEverySpot(pointer.tap);
  expect(opened).toEqual(expected);
});

it("opens a notification once from a mouse click anywhere on its row", async () => {
  // Held past the 70 ms press animation, as a real click is.
  const { opened, expected } = await openedFromEverySpot((point) => pointer.click(point, 100));
  expect(opened).toEqual(expected);
});

it("opens a pending approval from a mouse click at the very edge of its row", async () => {
  await openBell();
  const button = [...popup()!.querySelectorAll("button")].find((element) =>
    element.textContent?.includes(approval.prompt.title),
  )!;
  const box = button.getBoundingClientRect();
  await pointer.click({ x: box.left + 2, y: box.top + box.height / 2 }, 100);
  expect(registry.get(reviewDeferredHostApprovalAtom)).toBe(hostApprovalKey(approval));
});

it("only dismisses from the Dismiss button", async () => {
  await openBell();
  for (const [entry, press] of [
    [short, pointer.tap],
    [long, (point: Point) => pointer.click(point, 100)],
  ] as const) {
    const dismiss = popup()!.querySelector(`[aria-label="Dismiss ${entry.title}"]`)!;
    await press(centerOf(dismiss));
    await settle(50);
    expect(dismiss.isConnected).toBe(false);
    expect(useNotificationDismissals.getState().dismissed.at(-1)).toBe(entry.key);
    expect(fixture.command).toHaveBeenCalledTimes(1);
    fixture.command.mockClear();
    expect(popup()?.hasAttribute("data-open")).toBe(true);
  }
  expect(useNotificationDismissals.getState().dismissed).toEqual([short.key, long.key]);
  expect(fixture.navigate).not.toHaveBeenCalled();
});

it("opens a notification from its row padding in the full list too", async () => {
  fixture.notifications = [
    short,
    ...Array.from({ length: 8 }, (_, index) => makeNotification(`more-${index}`, "Done.")),
  ];
  await openBell();
  const viewAll = [...popup()!.querySelectorAll("button")].find(
    (element) => element.textContent === "View all notifications",
  )!;
  await pointer.tap(centerOf(viewAll));
  while (!popup()?.querySelector('[aria-label="Close notifications"]')) await settle(20);
  await popupSettled();
  await pointer.tap(spots["bottom padding"]!(short));
  await settle(50);
  expect(fixture.navigate.mock.calls.map(([target]) => target.params.threadId)).toEqual([
    short.threadId,
  ]);
});
