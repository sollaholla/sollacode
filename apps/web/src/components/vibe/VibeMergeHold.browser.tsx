import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
  VibeItemWait,
  VibeMergeGroupId,
  VibeMergeHeldItem,
  VibeNote,
  VibeReview,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import "../../index.css";

const fixture = vi.hoisted(() => ({
  itemImagesAtom: { _tag: "vibe-item-images" },
  itemDetailAtom: { _tag: "vibe-item-detail" },
  setMergeAfter: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  liftMergeAfter: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  setContainedIn: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  setMergeGroup: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  clearMergeGroup: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  mergeAnyway: vi.fn(
    async (_args?: unknown) => ({ _tag: "Success", value: { status: "merging" } }) as unknown,
  ),
  clearMergeWait: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  continueAnyway: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.itemImagesAtom) return AsyncResult.success({ images: [] });
      if (atom === fixture.itemDetailAtom) return AsyncResult.initial();
      return actual.useAtomValue(atom as never);
    },
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({ children, ...rest }: { readonly children?: ReactNode }) => <a {...rest}>{children}</a>,
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    itemImages: () => fixture.itemImagesAtom,
    itemDetail: () => fixture.itemDetailAtom,
    updateItem: { _tag: "updateItem" },
    moveItem: { _tag: "moveItem" },
    deleteItem: { _tag: "deleteItem" },
    previewItemReset: { _tag: "previewItemReset" },
    resetItem: { _tag: "resetItem" },
    setMergeAfter: { _tag: "setMergeAfter" },
    liftMergeAfter: { _tag: "liftMergeAfter" },
    setContainedIn: { _tag: "setContainedIn" },
    setMergeGroup: { _tag: "setMergeGroup" },
    clearMergeGroup: { _tag: "clearMergeGroup" },
    mergeAnyway: { _tag: "mergeAnyway" },
    cancelMerge: { _tag: "cancelMerge" },
    retryItem: { _tag: "retryItem" },
    decideReviewerEdit: { _tag: "decideReviewerEdit" },
    inspectReviewerEdit: { _tag: "inspectReviewerEdit" },
    requeueItem: { _tag: "requeueItem" },
    durableJobs: { _tag: "durableJobs" },
    startItem: { _tag: "startItem" },
    clearMergeWait: { _tag: "clearMergeWait" },
    continueAnyway: { _tag: "continueAnyway" },
    steerItem: { _tag: "steerItem" },
    acceptItem: { _tag: "acceptItem" },
    shipRelease: { _tag: "shipRelease" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    revokeResourceLease: { _tag: "revokeResourceLease" },
    decideHold: { _tag: "decideHold" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: { _tag: string }) => {
    const commands: Record<string, typeof fixture.noopCommand> = {
      setMergeAfter: fixture.setMergeAfter,
      liftMergeAfter: fixture.liftMergeAfter,
      setContainedIn: fixture.setContainedIn,
      setMergeGroup: fixture.setMergeGroup,
      clearMergeGroup: fixture.clearMergeGroup,
      mergeAnyway: fixture.mergeAnyway,
      clearMergeWait: fixture.clearMergeWait,
      continueAnyway: fixture.continueAnyway,
    };
    return commands[command._tag] ?? fixture.noopCommand;
  },
}));

import { centerOf, createPointer, settle } from "../../../test/browserGeometry";
import { TooltipProvider } from "../ui/tooltip";
import { VibeContainedInDialog } from "./VibeContainedIn";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";
import { VibeMergeGroupDialog } from "./VibeMergeGroup";
import { VibeHeldItemList, VibeMergeAfterDialog, VibeMergeAnywayDialog } from "./VibeMergeHold";

const ENV_ID = "env-1" as EnvironmentId;
const ITEM: VibeItem = {
  itemId: "held" as VibeItemId,
  projectId: "proj-1" as ProjectId,
  title: "Build dashboard card",
  description: "Show this week's numbers on the dashboard.",
  status: "ready-to-release",
  position: 0,
  workerThreadId: null,
  advisorThreadId: null,
  workspaceKind: "worktree",
  branch: "vibe/dashboard-card",
  baseBranch: "main",
  worktreePath: "/tmp/dashboard-card",
  reviewRound: 1,
  reviewRoundLimit: 6,
  submittedSummary: null,
  attention: null,
  mergedCommit: null,
  releaseApprovedAt: null,
  releaseThreadId: null,
  releaseDecision: null,
  releaseSummary: null,
  releaseVersion: null,
  mergePriority: false,
  itemType: null,
  priority: null,
  tags: [],
  attachments: [],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:05:00.000Z",
  startedAt: "2026-12-20T10:00:30.000Z",
  completedAt: null,
};
const SCHEMA: VibeItem = {
  ...ITEM,
  itemId: "schema" as VibeItemId,
  title: "Add the shared schema every dashboard card reads its numbers from",
  status: "working",
};
const HELD: VibeItem = {
  ...ITEM,
  mergeAfter: {
    condition: {
      kind: "items",
      targets: [{ itemId: SCHEMA.itemId, title: SCHEMA.title, state: "waiting" }],
    },
    reason: "Needs the new field, and the names of its columns are still being settled there",
    mergeWhenMet: false,
    setBy: { kind: "chat", threadId: "release-planning" as ThreadId, title: "Release planning" },
    setAt: "2026-12-20T10:00:00.000Z",
  },
};

const CONTAINED: VibeItem = {
  ...HELD,
  mergeAfter: {
    condition: {
      kind: "contained",
      target: { itemId: SCHEMA.itemId, title: SCHEMA.title, state: "waiting" },
    },
    mergeWhenMet: false,
    setBy: { kind: "chat", threadId: "release-planning" as ThreadId, title: "Release planning" },
    setAt: "2026-12-20T10:00:00.000Z",
  },
};

const GROUPED: VibeItem = {
  ...ITEM,
  mergeGroup: {
    groupId: "group-1" as VibeMergeGroupId,
    members: [
      { itemId: ITEM.itemId, title: ITEM.title, ready: true },
      { itemId: SCHEMA.itemId, title: SCHEMA.title, ready: false },
      { itemId: "api" as VibeItemId, title: "Ship the API", ready: true },
    ],
    reason: "The dashboard only makes sense with the new numbers and the API that serves them",
    setBy: { kind: "chat", threadId: "release-planning" as ThreadId, title: "Release planning" },
    setAt: "2026-12-20T10:00:00.000Z",
  },
};

const WAIT: VibeItemWait = {
  target: { kind: "chat", threadId: "scans" as ThreadId, title: "Nightly dashboard test results" },
  sentence: "Ten scans are still running, and their totals decide what the dashboard card shows",
  setBy: { kind: "builder" },
  setAt: "2026-12-20T10:00:00.000Z",
  latestAt: "2026-12-21T10:00:00.000Z",
  criteria: [
    { id: "C2", text: "The totals on the card match the ten finished scans to the last digit." },
    { id: "C5", text: "The scan report is attached." },
  ],
  state: "waiting",
};

/** Enough tickets for the dialogs to offer the filter. The shared schema is the one chosen. */
const TICKETS: ReadonlyArray<VibeItem> = [
  SCHEMA,
  ...["Ship the API", "Raise the prices", "Repair the build", "Sort the menu"].map(
    (title, index): VibeItem => ({ ...SCHEMA, itemId: `more-${index}` as VibeItemId, title }),
  ),
  { ...SCHEMA, itemId: "export" as VibeItemId, title: "Export the numbers" },
  { ...SCHEMA, itemId: "print" as VibeItemId, title: "Print a dashboard card" },
];

/** The dialogs with a ticket list, each opened on a ticket that already names the shared schema. */
const PICKER_DIALOGS = [
  {
    name: "merge hold",
    save: fixture.setMergeAfter,
    saved: { itemId: HELD.itemId, condition: { kind: "items", itemIds: [SCHEMA.itemId] } },
    hasReason: true,
    render: (onClose: () => void) => (
      <VibeMergeAfterDialog
        environmentId={ENV_ID}
        item={HELD}
        items={[HELD, ...TICKETS]}
        releaseApproval="manual"
        onClose={onClose}
      />
    ),
  },
  {
    name: "merge group",
    save: fixture.setMergeGroup,
    saved: { itemId: GROUPED.itemId, itemIds: [SCHEMA.itemId] },
    hasReason: true,
    render: (onClose: () => void) => (
      <VibeMergeGroupDialog
        environmentId={ENV_ID}
        item={GROUPED}
        items={[GROUPED, ...TICKETS]}
        releaseApproval="manual"
        onClose={onClose}
      />
    ),
  },
  {
    name: "contained in",
    save: fixture.setContainedIn,
    saved: { itemId: CONTAINED.itemId, containedInItemId: SCHEMA.itemId },
    hasReason: false,
    render: (onClose: () => void) => (
      <VibeContainedInDialog
        environmentId={ENV_ID}
        item={CONTAINED}
        items={[CONTAINED, ...TICKETS]}
        onClose={onClose}
      />
    ),
  },
];

/** The details and the dialogs, wired together the way the board does it. */
function Details({ item, onClose }: { readonly item: VibeItem; readonly onClose: () => void }) {
  const [editing, setEditing] = useState<"hold" | "contained-in" | "group" | null>(null);
  const [merging, setMerging] = useState<VibeMergeHeldItem | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  return (
    <TooltipProvider>
      <VibeItemDetailPanel
        environmentId={ENV_ID}
        item={item}
        notes={[] as ReadonlyArray<VibeNote>}
        reviews={[] as ReadonlyArray<VibeReview>}
        releaseApproval="manual"
        onEditMergeAfter={(element) => {
          trigger.current = element;
          setEditing("hold");
        }}
        onEditContainedIn={(element) => {
          trigger.current = element;
          setEditing("contained-in");
        }}
        onEditMergeGroup={(element) => {
          trigger.current = element;
          setEditing("group");
        }}
        onMergeAnyway={(held, element) => {
          trigger.current = element;
          setMerging(held);
        }}
        canContinueAnyway
        onClose={onClose}
      />
      {editing === "group" ? (
        <VibeMergeGroupDialog
          environmentId={ENV_ID}
          item={item}
          items={[item, SCHEMA, { ...SCHEMA, itemId: "api" as VibeItemId, title: "Ship the API" }]}
          releaseApproval="manual"
          finalFocus={() => trigger.current}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {merging ? (
        <VibeMergeAnywayDialog
          environmentId={ENV_ID}
          held={merging}
          live={item}
          boardPaused={false}
          blockerTitle={SCHEMA.title}
          finalFocus={() => trigger.current}
          onClose={() => setMerging(null)}
        />
      ) : null}
      {editing === "contained-in" ? (
        <VibeContainedInDialog
          environmentId={ENV_ID}
          item={item}
          items={[item, SCHEMA]}
          finalFocus={() => trigger.current}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {editing === "hold" ? (
        <VibeMergeAfterDialog
          environmentId={ENV_ID}
          item={item}
          items={[item, SCHEMA]}
          releaseApproval="manual"
          finalFocus={() => trigger.current}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </TooltipProvider>
  );
}

describe("a merge hold in a ticket's details", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
  });

  it.each([1280, 430, 375, 320])("reads and works at %ipx", async (width) => {
    await page.viewport(width, 760);
    document.documentElement.classList.toggle("dark", width === 1280 || width === 320);
    fixture.liftMergeAfter.mockClear();
    fixture.mergeAnyway.mockClear();
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
    document.body.append(container);
    const root = createRoot(container);
    const onClose = vi.fn();
    const show = (item: VibeItem) =>
      act(async () => root.render(<Details item={item} onClose={onClose} />));
    const section = () =>
      document.querySelector<HTMLElement>('[data-testid="vibe-detail-merge-hold"]');
    const dialog = () =>
      document.querySelector<HTMLElement>('[data-testid="vibe-merge-after-dialog"]');
    const button = (scope: ParentNode, label: string) =>
      [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
        (entry) => entry.textContent === label,
      )!;
    const pointer = await createPointer();
    try {
      await show(HELD);
      await settle(300);
      section()!.scrollIntoView({ block: "center" });
      expect(section()!.textContent).toContain(`Merges after ${SCHEMA.title}`);
      expect(section()!.textContent).toContain(HELD.mergeAfter!.reason);
      expect(section()!.textContent).toContain("Release planning");
      expect(section()!.textContent).toContain(
        "Once the hold ends, it waits in Staged for your approval.",
      );
      expect(document.body.textContent).toContain("Merge held");
      expect(document.body.textContent).not.toContain("Ready to merge");
      const bounds = section()!.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(width);
      for (const element of section()!.querySelectorAll("p, button")) {
        const rect = element.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
        expect(rect.right).toBeLessThanOrEqual(bounds.right);
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
      }

      // The dialog opens above the details, and Escape closes only the dialog.
      const change = button(section()!, "Change");
      await pointer.click(centerOf(change));
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      await settle(300);
      expect(dialog()!.contains(document.elementFromPoint(width / 2, 600))).toBe(true);
      const box = dialog()!.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(width);
      await act(async () => userEvent.keyboard("{Escape}"));
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(onClose).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(change));

      await pointer.click(centerOf(button(section()!, "Lift hold")));
      await vi.waitFor(() =>
        expect(fixture.liftMergeAfter).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "held" },
        }),
      );

      // Merge anyway asks first, above the details, and fits. Escape changes nothing.
      const confirmation = () =>
        document.querySelector<HTMLElement>('[data-testid="vibe-merge-anyway-dialog"]');
      const mergeAnyway = button(section()!, "Merge anyway");
      expect(mergeAnyway.getBoundingClientRect().height).toBeLessThanOrEqual(32);
      await pointer.click(centerOf(mergeAnyway));
      await vi.waitFor(() => expect(confirmation()).not.toBeNull());
      await settle(300);
      const popup = confirmation()!;
      expect(popup.getAttribute("role")).toBe("alertdialog");
      expect(document.getElementById(popup.getAttribute("aria-describedby")!)?.textContent).toBe(
        `${HELD.title} waits for ${SCHEMA.title}: ${HELD.mergeAfter!.reason}.`,
      );
      const frame = popup.getBoundingClientRect();
      expect(frame.left).toBeGreaterThanOrEqual(0);
      expect(frame.right).toBeLessThanOrEqual(width);
      for (const element of popup.querySelectorAll("p, h2, button")) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0) continue;
        expect(rect.left).toBeGreaterThanOrEqual(frame.left);
        expect(rect.right).toBeLessThanOrEqual(frame.right);
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      await act(async () => userEvent.keyboard("{Escape}"));
      await vi.waitFor(() => expect(confirmation()).toBeNull());
      expect(onClose).not.toHaveBeenCalled();
      expect(fixture.mergeAnyway).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(mergeAnyway));
      await pointer.click(centerOf(mergeAnyway));
      await vi.waitFor(() => expect(confirmation()).not.toBeNull());
      await settle(300);
      await pointer.click(centerOf(button(confirmation()!, "Merge anyway")));
      await vi.waitFor(() => expect(confirmation()).toBeNull());
      expect(fixture.mergeAnyway).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: "held", expectedSetAt: HELD.mergeAfter!.setAt },
      });

      await show(ITEM);
      expect(section()).toBeNull();
      const start = button(document, "Merge after…");
      start.scrollIntoView({ block: "center" });
      await pointer.click(centerOf(start));
      await vi.waitFor(() => expect(dialog()?.textContent).toContain("Hold merge"));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([1280, 430, 375, 320])(
    "says at %ipx which ticket contains this one, and changes and undoes it",
    async (width) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", width === 1280 || width === 320);
      fixture.setContainedIn.mockClear();
      const container = document.createElement("div");
      container.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
      document.body.append(container);
      const root = createRoot(container);
      const onClose = vi.fn();
      const show = (item: VibeItem) =>
        act(async () => root.render(<Details item={item} onClose={onClose} />));
      const find = (testId: string) =>
        document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const section = () => find("vibe-detail-contained-in");
      const dialog = () => find("vibe-contained-in-dialog");
      const button = (scope: ParentNode, label: string) =>
        [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
          (entry) => entry.textContent === label,
        )!;
      const pointer = await createPointer();
      try {
        await show(CONTAINED);
        await settle(300);
        section()!.scrollIntoView({ block: "center" });
        expect(section()!.textContent).toContain(`Contained in ${SCHEMA.title}`);
        expect(section()!.textContent).toContain('Set by the chat "Release planning".');
        expect(find("vibe-detail-merge-hold")).toBeNull();
        expect(document.body.textContent).not.toContain("Ready to merge");
        expect(document.body.textContent).not.toContain("Merge anyway");
        const bounds = section()!.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(width);
        for (const element of section()!.querySelectorAll("p, button")) {
          const rect = element.getBoundingClientRect();
          expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
          expect(rect.right).toBeLessThanOrEqual(bounds.right);
          expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
        }

        const change = button(section()!, "Change");
        await pointer.click(centerOf(change));
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        await settle(300);
        const box = dialog()!.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(dialog()).toBeNull());
        expect(onClose).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(document.activeElement).toBe(change));

        await pointer.click(centerOf(button(section()!, "Undo")));
        await vi.waitFor(() =>
          expect(fixture.setContainedIn).toHaveBeenCalledExactlyOnceWith({
            environmentId: ENV_ID,
            input: { itemId: "held", containedInItemId: null },
          }),
        );

        await show(ITEM);
        expect(section()).toBeNull();
        const start = button(document, "Contained in…");
        start.scrollIntoView({ block: "center" });
        await pointer.click(centerOf(start));
        await vi.waitFor(() => expect(dialog()?.textContent).toContain("Mark as contained"));
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it.each([1280, 430, 375, 320])(
    "says at %ipx what a ticket waits for, and continues or ends the wait by keyboard",
    async (width) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", width === 1280 || width === 320);
      fixture.clearMergeWait.mockClear();
      fixture.continueAnyway.mockClear();
      const container = document.createElement("div");
      container.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
      document.body.append(container);
      const root = createRoot(container);
      const onClose = vi.fn();
      const find = (testId: string) =>
        document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      const section = () => find("vibe-detail-merge-wait")!;
      const dialog = () => find("vibe-continue-anyway-dialog");
      const button = (scope: ParentNode, label: string) =>
        [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
          (entry) => entry.textContent === label,
        )!;
      const inside = (scope: HTMLElement) => {
        const bounds = scope.getBoundingClientRect();
        expect(bounds.left).toBeGreaterThanOrEqual(0);
        expect(bounds.right).toBeLessThanOrEqual(width);
        for (const element of scope.querySelectorAll("p:not(:empty), li, button")) {
          const rect = element.getBoundingClientRect();
          expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
          expect(rect.right).toBeLessThanOrEqual(bounds.right);
          expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
        }
      };
      try {
        await act(async () =>
          root.render(
            <Details item={{ ...ITEM, status: "waiting-merge", wait: WAIT }} onClose={onClose} />,
          ),
        );
        await settle(300);
        section().scrollIntoView({ block: "center" });
        expect(section().textContent).toContain("Waiting for Nightly dashboard test results chat");
        inside(section());

        const skip = button(section(), "Continue anyway…");
        expect(skip.getBoundingClientRect().height).toBeLessThanOrEqual(32);
        skip.focus();
        await act(async () => userEvent.keyboard("{Enter}"));
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        await settle(300);
        expect(dialog()!.getAttribute("role")).toBe("alertdialog");
        expect(dialog()!.textContent).toContain("These 2 checks will be skipped:");
        inside(dialog()!);
        expect(dialog()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(760);
        // It opens on Cancel, so a second Enter skips nothing.
        expect(document.activeElement).toBe(button(dialog()!, "Cancel"));
        await act(async () => userEvent.keyboard("{Escape}"));
        await vi.waitFor(() => expect(dialog()).toBeNull());
        expect(onClose).not.toHaveBeenCalled();
        expect(fixture.continueAnyway).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(document.activeElement).toBe(skip));

        await act(async () => userEvent.keyboard("{Enter}"));
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        await settle(300);
        await act(async () => userEvent.keyboard("{Tab}{Enter}"));
        await vi.waitFor(() =>
          expect(fixture.continueAnyway).toHaveBeenCalledExactlyOnceWith({
            environmentId: ENV_ID,
            input: { itemId: ITEM.itemId, expectedSetAt: WAIT.setAt, criteria: ["C2", "C5"] },
          }),
        );

        button(section(), "End the wait").focus();
        await act(async () => userEvent.keyboard("{Enter}"));
        await vi.waitFor(() =>
          expect(fixture.clearMergeWait).toHaveBeenCalledExactlyOnceWith({
            environmentId: ENV_ID,
            input: { itemId: ITEM.itemId },
          }),
        );
      } finally {
        await act(async () => root.unmount());
      }
    },
  );

  it.each([1280, 430, 375, 320])("shows and changes a merge group at %ipx", async (width) => {
    await page.viewport(width, 760);
    document.documentElement.classList.toggle("dark", width === 1280 || width === 320);
    fixture.clearMergeGroup.mockClear();
    const container = document.createElement("div");
    container.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
    document.body.append(container);
    const root = createRoot(container);
    const onClose = vi.fn();
    const section = () =>
      document.querySelector<HTMLElement>('[data-testid="vibe-detail-merge-group"]')!;
    const dialog = () =>
      document.querySelector<HTMLElement>('[data-testid="vibe-merge-group-dialog"]');
    const button = (label: string) =>
      [...section().querySelectorAll("button")].find((entry) => entry.textContent === label)!;
    const inside = (element: Element, left: number, right: number) => {
      const box = element.getBoundingClientRect();
      expect(box.left).toBeGreaterThanOrEqual(left - 1);
      expect(box.right).toBeLessThanOrEqual(right + 1);
      if (element instanceof HTMLElement) {
        expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
      }
    };
    const pointer = await createPointer();
    try {
      await act(async () => root.render(<Details item={GROUPED} onClose={onClose} />));
      await settle(300);
      section().scrollIntoView({ block: "center" });
      expect(document.body.textContent).toContain("Waits for its group");
      expect(section().textContent).toContain(`${SCHEMA.title}Not ready yet`);
      expect(section().textContent).toContain("Ship the APIReady");
      inside(section(), 0, width);
      const bounds = section().getBoundingClientRect();
      for (const element of section().querySelectorAll("p, li, button")) {
        inside(element, bounds.left, bounds.right);
      }

      const change = button("Change");
      await pointer.click(centerOf(change));
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      await settle(300);
      inside(dialog()!, 0, width);
      expect(dialog()!.getBoundingClientRect().bottom).toBeLessThanOrEqual(761);
      const area = dialog()!.getBoundingClientRect();
      for (const element of dialog()!.querySelectorAll("label, p, button[type]")) {
        if ((element as HTMLElement).checkVisibility()) inside(element, area.left, area.right);
      }
      expect(dialog()!.querySelectorAll('[role="checkbox"][aria-checked="true"]')).toHaveLength(2);
      await act(async () => userEvent.keyboard("{Escape}"));
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(onClose).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(document.activeElement).toBe(change));

      await pointer.click(centerOf(button("Undo group")));
      await vi.waitFor(() =>
        expect(fixture.clearMergeGroup).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: { itemId: "held" },
        }),
      );
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it.each(PICKER_DIALOGS.flatMap((dialog) => [1280, 320].map((width) => ({ ...dialog, width }))))(
    "keeps the $name dialog open at $width px when Enter is pressed in the ticket filter",
    async ({ width, save, saved, hasReason, render }) => {
      await page.viewport(width, 760);
      document.documentElement.classList.toggle("dark", width === 1280);
      save.mockClear();
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const onClose = vi.fn();
      try {
        await act(async () => root.render(render(onClose)));
        await settle(300);
        const filter = page.getByRole("searchbox", { name: "Filter tickets" });
        await act(async () => userEvent.fill(filter, "prices"));
        await act(async () => userEvent.keyboard("{Enter}"));
        await settle(100);
        expect(save).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(filter.element());
        await expect.element(filter).toHaveValue("prices");
        expect(document.querySelector('[role="alert"]')!.textContent).toBe("");
        expect(
          [...document.querySelectorAll('[role="dialog"] label')].filter((label) =>
            TICKETS.some((ticket) => label.textContent!.startsWith(ticket.title)),
          ),
        ).toHaveLength(1);

        // The ticket chosen before is still the one that is saved, by Enter where there is a reason.
        if (hasReason) {
          await act(async () => userEvent.click(page.getByLabelText("Reason (optional)")));
          await act(async () => userEvent.keyboard("{Enter}"));
        } else {
          await act(async () => userEvent.click(page.getByRole("button", { name: "Save" })));
        }
        await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(save).toHaveBeenCalledExactlyOnceWith({
          environmentId: ENV_ID,
          input: expect.objectContaining(saved),
        });
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it.each([640, 430, 320])("lists held tickets of a release inside %ipx", async (width) => {
    await page.viewport(width, 760);
    const container = document.createElement("div");
    container.style.cssText = "padding:16px;";
    document.body.append(container);
    const root = createRoot(container);
    const onMergeAnyway = vi.fn();
    const held = { itemId: HELD.itemId, title: SCHEMA.title, mergeAfter: HELD.mergeAfter! };
    const over = { ...held, itemId: "over" as VibeItemId, title: "Raise the prices" };
    try {
      await act(async () =>
        root.render(
          <VibeHeldItemList
            heldItems={[
              held,
              { ...over, mergeAfter: { ...held.mergeAfter, metAt: held.mergeAfter.setAt } },
              { ...over, itemId: "inside" as VibeItemId, mergeAfter: CONTAINED.mergeAfter! },
            ]}
            blockerTitle="Repair the build"
            onMergeAnyway={onMergeAnyway}
          />,
        ),
      );
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      const [first, second, inside] = container.querySelectorAll("li");
      expect(second!.textContent).toBe("Raise the pricesWaiting to merge behind Repair the build");
      expect(inside!.textContent).toBe(`Raise the pricesContained in ${SCHEMA.title}`);
      const action = first!.querySelector("button")!;
      const row = first!.getBoundingClientRect();
      expect(action.getBoundingClientRect().right).toBeLessThanOrEqual(row.right);
      await act(async () => action.click());
      expect(onMergeAnyway).toHaveBeenCalledExactlyOnceWith(held, action);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("a pause in a ticket's details", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it.each([1280, 430, 320])("answers first and folds the note away at %ipx", async (width) => {
    await page.viewport(width, 820);
    const item: VibeItem = {
      ...ITEM,
      status: "needs-you",
      workerThreadId: "builder-chat" as ThreadId,
      attention: {
        kind: "no-submit",
        message: `Inspection blocked. ${Array.from({ length: 12 }, (_, index) => `C${index + 1} (The card opens) · no phone at 0123456789abcdef0123456789abcdef01234567`).join("\n")}`,
        at: "2026-12-20T10:05:00.000Z",
      },
    };
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Details item={item} onClose={() => undefined} />));
    await settle(200);
    const find = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const sentence = find("vibe-detail-attention");
    const note = find("vibe-detail-technical-note");
    const box = sentence.closest<HTMLElement>(".rounded-xl")!;
    const controls = [...box.querySelectorAll<HTMLElement>('[data-slot="button"]')];
    expect(sentence.textContent).toBe(
      "The Builder is stuck on a check, so open its chat to see what it needs.",
    );
    expect(controls[0]!.textContent).toBe("Open Builder chat");
    expect(note.textContent).not.toContain("0123456789abcdef");

    const folded = controls.map((control) => control.getBoundingClientRect().top);
    await act(async () => note.querySelector("button")!.click());
    await settle(200);
    // The whole note is there, scrolls inside its own box, and moves nothing above it.
    const text = note.querySelector<HTMLElement>('[role="region"]')!;
    expect(text.textContent).toContain("C12 (The card opens)");
    expect(text.scrollHeight).toBeGreaterThan(text.clientHeight);
    expect(controls.map((control) => control.getBoundingClientRect().top)).toEqual(folded);
    for (const element of [sentence, note, text, ...controls]) {
      const { left, right } = element.getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(width);
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
    }
    await act(async () => root.unmount());
  });
});

describe("the blocker tag in a ticket's details", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
  });

  it.each([1280, 430, 375, 320])("matches the status beside it at %ipx", async (width) => {
    await page.viewport(width, 760);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
    document.body.append(host);
    const root = createRoot(host);
    const item: VibeItem = {
      ...ITEM,
      status: "waiting-resource",
      mergePriority: true,
      lastWorkerActivityAt: "2026-12-20T10:04:00.000Z",
    };
    await act(async () => root.render(<Details item={item} onClose={() => undefined} />));
    await settle(200);
    const tag = document.querySelector<HTMLElement>('[data-testid="vibe-item-blocker-held"]')!;
    const status = tag.previousElementSibling as HTMLElement;
    expect(status.dataset.vibeStatus).toBe("waiting-resource");
    const row = tag.parentElement!.getBoundingClientRect();
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark);
      await settle(50);
      const box = tag.getBoundingClientRect();
      // The status has no border, so the tag is its two border lines taller.
      expect(box.height - status.getBoundingClientRect().height).toBeLessThanOrEqual(2);
      expect(box.height).toBeLessThan(24);
      expect(box.left).toBeGreaterThanOrEqual(row.left);
      expect(box.right).toBeLessThanOrEqual(row.right);
      expect(tag.scrollWidth).toBeLessThanOrEqual(tag.clientWidth);
      if (import.meta.env.VITE_CAPTURE_BLOCKER_SHOTS === "1") {
        await page.screenshot({
          path: `../../../../../.solla-cache/blocker-tag/details-${width}-${dark ? "dark" : "light"}.png`,
        });
      }
    }
    await act(async () => root.unmount());
  });
});

describe("the wait for a busy computer in a ticket's details", () => {
  beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    document.documentElement.classList.remove("dark");
  });

  it.each([1280, 430, 320])("fits, with a compact Retry now, at %ipx", async (width) => {
    await page.viewport(width, 760);
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;display:flex;justify-content:flex-end;";
    document.body.append(host);
    const root = createRoot(host);
    const item: VibeItem = {
      ...ITEM,
      status: "merging",
      computerWait: { since: new Date(Date.now() - 12 * 60_000 - 5_000).toISOString() },
    };
    await act(async () => root.render(<Details item={item} onClose={() => undefined} />));
    await settle(300);
    const section = document.querySelector<HTMLElement>(
      '[data-testid="vibe-detail-computer-wait"]',
    )!;
    section.scrollIntoView({ block: "center" });
    expect(section.textContent).toContain("It will carry on by itself. Waiting 12 min.");
    const bounds = section.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    const text = section.querySelector("p")!;
    const retry = section.querySelector("button")!;
    expect(retry.textContent).toBe("Retry now");
    expect(retry.getBoundingClientRect().height).toBeLessThanOrEqual(32);
    for (const element of [text, retry]) {
      expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(bounds.right);
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth);
    }
    if (import.meta.env.VITE_CAPTURE_COMPUTER_WAIT === "1") {
      for (const dark of [false, true]) {
        document.documentElement.classList.toggle("dark", dark);
        await settle(50);
        await page.screenshot({
          path: `../../../../../.solla-cache/computer-wait/details-${width}-${dark ? "dark" : "light"}.png`,
        });
      }
    }
    await act(async () => root.unmount());
  });
});
