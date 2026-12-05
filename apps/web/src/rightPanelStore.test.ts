import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  THREAD_TERMINAL_SURFACE_ID,
  migratePersistedRightPanelState,
  pickDefaultSplitCompanionId,
  resolveRightPanelThreadFocus,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  selectVisibleRightPanelSurfaces,
  type RightPanelSurface,
  useRightPanelStore,
} from "./rightPanelStore";

const refA = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-A"));
const refB = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-B"));

beforeEach(() => {
  useRightPanelStore.setState({
    byThreadKey: {},
    openedEmptyThisSession: {},
  });
});

describe("rightPanelStore", () => {
  it("treats each thread arrival as focus, including returning after no active thread", () => {
    expect(resolveRightPanelThreadFocus(null, "env-1:thread-A")).toEqual({
      focusedThreadKey: "env-1:thread-A",
      shouldCloseEmptyPanel: true,
    });
    expect(resolveRightPanelThreadFocus("env-1:thread-A", "env-1:thread-A")).toEqual({
      focusedThreadKey: "env-1:thread-A",
      shouldCloseEmptyPanel: false,
    });
    expect(resolveRightPanelThreadFocus("env-1:thread-A", null)).toEqual({
      focusedThreadKey: null,
      shouldCloseEmptyPanel: false,
    });
    expect(resolveRightPanelThreadFocus(null, "env-1:thread-A")).toEqual({
      focusedThreadKey: "env-1:thread-A",
      shouldCloseEmptyPanel: true,
    });
  });

  it("opens a file outside the project as one native tab per path", () => {
    useRightPanelStore
      .getState()
      .openHostFile(refA, "/tmp/notes.md", { threadId: "side-chat-1", activityId: "activity-1" });
    useRightPanelStore.getState().openHostFile(refA, "/tmp/notes.md", { threadId: "side-chat-1" });
    useRightPanelStore.getState().openHostFile(refA, "/tmp/shot.png", { threadId: "thread-A" });

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe("host-file:/tmp/shot.png");
    expect(state.surfaces).toEqual([
      {
        id: "host-file:/tmp/notes.md",
        kind: "host-file",
        path: "/tmp/notes.md",
        sourceThreadId: "side-chat-1",
        sourceActivityId: null,
      },
      {
        id: "host-file:/tmp/shot.png",
        kind: "host-file",
        path: "/tmp/shot.png",
        sourceThreadId: "thread-A",
        sourceActivityId: null,
      },
    ]);
  });

  it("keeps a valid saved host-file tab and drops a malformed one", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "host-file:/tmp/a.txt",
            surfaces: [
              {
                id: "host-file:/tmp/a.txt",
                kind: "host-file",
                path: "/tmp/a.txt",
                sourceThreadId: "thread-A",
              },
              {
                id: "host-file:/tmp/b.txt",
                kind: "host-file",
                path: "/tmp/other.txt",
                sourceThreadId: "thread-A",
              },
              { id: "host-file:/tmp/c.txt", kind: "host-file", path: "/tmp/c.txt" },
            ],
          },
        },
      }).byThreadKey["env-1:thread-A"]?.surfaces,
    ).toEqual([
      {
        id: "host-file:/tmp/a.txt",
        kind: "host-file",
        path: "/tmp/a.txt",
        sourceThreadId: "thread-A",
        sourceActivityId: null,
      },
    ]);
  });

  it("drops the legacy singleton terminal surface during migration", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            activeSurfaceId: "terminal",
            surfaces: [
              { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
              { id: "terminal", kind: "terminal" },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: false,
          activeSurfaceId: null,
          surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
        },
      },
    });
  });

  it("folds saved per-terminal surfaces onto the one shared terminal surface", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "terminal:term-1",
            surfaces: [{ id: "terminal:term-1", kind: "terminal", resourceId: "term-1" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: THREAD_TERMINAL_SURFACE_ID,
          surfaces: [
            {
              id: THREAD_TERMINAL_SURFACE_ID,
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1"],
              activeTerminalId: "term-1",
            },
          ],
        },
      },
    });
  });

  it("folds several saved terminal surfaces into one, keeping order and selection", () => {
    // The case every existing panel hits on upgrade: a surface per terminal,
    // one of them active, with other kinds interleaved around them.
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "terminal:term-2",
          surfaces: [
            { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
            { id: "terminal:term-1", kind: "terminal", resourceId: "term-1" },
            { id: "diff", kind: "diff" },
            { id: "terminal:term-2", kind: "terminal", resourceId: "term-2" },
          ],
        },
      },
    });
    const thread = migrated.byThreadKey["env-1:thread-A"];

    // One terminal surface, left where the first one sat so the tab strip does
    // not visibly reshuffle, and carrying both shells as tabs.
    expect(thread?.surfaces.map((surface) => surface.id)).toEqual([
      "browser:tab-a",
      THREAD_TERMINAL_SURFACE_ID,
      "diff",
    ]);
    expect(thread?.surfaces[1]).toMatchObject({
      kind: "terminal",
      terminalIds: ["term-1", "term-2"],
    });
    // The active terminal tab was a terminal, so the selection survives the id
    // change rather than silently emptying.
    expect(thread?.activeSurfaceId).toBe(THREAD_TERMINAL_SURFACE_ID);
  });

  it("upgrades saved file surfaces with neutral reveal state", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "file:src/index.ts",
            surfaces: [{ id: "file:src/index.ts", kind: "file", relativePath: "src/index.ts" }],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "file:src/index.ts",
          surfaces: [
            {
              id: "file:src/index.ts",
              kind: "file",
              relativePath: "src/index.ts",
              revealLine: null,
              revealRequestId: 0,
            },
          ],
        },
      },
    });
  });

  it("normalizes persisted custom tab names", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "plan",
            surfaces: [
              { id: "plan", kind: "plan", customTitle: "  Release plan  " },
              { id: "diff", kind: "diff", customTitle: 42 },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "plan",
          surfaces: [
            { id: "plan", kind: "plan", customTitle: "Release plan" },
            { id: "diff", kind: "diff" },
          ],
        },
      },
    });
  });

  it("keeps pinned and live artifact surfaces and drops malformed revisions", () => {
    expect(
      migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "artifact:dashboard",
            surfaces: [
              {
                id: "artifact:dashboard",
                kind: "artifact",
                resourceId: "dashboard",
                revision: 3,
                title: "  Dashboard  ",
              },
              {
                id: "artifact:live",
                kind: "artifact",
                resourceId: "live",
                revision: 0,
                title: "Live",
              },
              {
                id: "artifact:broken",
                kind: "artifact",
                resourceId: "broken",
                revision: -1,
                title: "Broken",
              },
            ],
          },
        },
      }),
    ).toEqual({
      byThreadKey: {
        "env-1:thread-A": {
          isOpen: true,
          activeSurfaceId: "artifact:dashboard",
          surfaces: [
            {
              id: "artifact:dashboard",
              kind: "artifact",
              resourceId: "dashboard",
              revision: 3,
              title: "Dashboard",
            },
            {
              id: "artifact:live",
              kind: "artifact",
              resourceId: "live",
              revision: 0,
              title: "Live",
            },
          ],
        },
      },
    });
  });

  it("opens one pinned artifact surface and explicitly advances its revision", () => {
    useRightPanelStore.getState().openArtifact(refA, "dashboard", 2, "Dashboard");
    useRightPanelStore.getState().openArtifact(refA, "dashboard", 2, "Dashboard renamed");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "artifact:dashboard",
      surfaces: [
        {
          id: "artifact:dashboard",
          kind: "artifact",
          resourceId: "dashboard",
          revision: 2,
          title: "Dashboard renamed",
        },
      ],
    });

    useRightPanelStore.getState().updateArtifactRevision(refA, "dashboard", 3, "Dashboard");
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "artifact:dashboard",
      kind: "artifact",
      resourceId: "dashboard",
      revision: 3,
      title: "Dashboard",
    });
  });

  it("open sets the active panel for a thread", () => {
    useRightPanelStore.getState().open(refA, "preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refB)).toBeNull();
  });

  /** A panel left open with nothing in it from an earlier session. */
  const leftOpenEmpty = (ref: typeof refA) =>
    useRightPanelStore.setState((state) => ({
      byThreadKey: {
        ...state.byThreadKey,
        [scopedThreadKey(ref)]: {
          isOpen: true,
          activeSurfaceId: null,
          surfaces: [],
        },
      },
    }));

  it("closes an empty panel left open from before when its thread receives focus", () => {
    leftOpenEmpty(refA);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).isOpen,
    ).toBe(true);

    useRightPanelStore.getState().closeEmptyOnFocus(refA);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("keeps a populated panel open when its thread receives focus", () => {
    useRightPanelStore.getState().open(refA, "plan");

    useRightPanelStore.getState().closeEmptyOnFocus(refA);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
  });

  it("keeps a panel someone opened empty this session, to pick a surface", () => {
    useRightPanelStore.getState().toggleVisibility(refA);
    useRightPanelStore.getState().closeEmptyOnFocus(refA);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).isOpen,
    ).toBe(true);

    // The agent header's Panel from another view: open, then the chat mounts.
    useRightPanelStore.getState().setOpen(refB, true);
    useRightPanelStore.getState().closeEmptyOnFocus(refB);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).isOpen,
    ).toBe(true);
  });

  it("collapses only the focused empty thread", () => {
    leftOpenEmpty(refA);
    useRightPanelStore.getState().open(refB, "plan");

    useRightPanelStore.getState().closeEmptyOnFocus(refA);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).isOpen,
    ).toBe(false);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB)).toEqual({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
  });

  it("opening a different kind keeps both surfaces and activates the new one", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().open(refA, "preview");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("preview");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toHaveLength(2);
  });

  it("reorders tabs in place without disturbing the active tab", () => {
    useRightPanelStore.getState().open(refA, "diff");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().activateSurface(refA, "diff");

    useRightPanelStore.getState().reorderSurface(refA, "diff", "files");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      // Tab order is the persisted surface order, so the drop survives a reload.
      activeSurfaceId: "diff",
      surfaces: [
        { id: "plan", kind: "plan" },
        { id: "files", kind: "files" },
        { id: "diff", kind: "diff" },
      ],
    });
  });

  it("leaves the reordered thread untouched when the drop is a no-op", () => {
    useRightPanelStore.getState().open(refA, "diff");
    useRightPanelStore.getState().open(refA, "plan");
    const before = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);

    useRightPanelStore.getState().reorderSurface(refA, "diff", "diff");
    useRightPanelStore.getState().reorderSurface(refA, "diff", "missing");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toBe(
      before,
    );
  });

  it("reorders only the dragged thread's tabs", () => {
    useRightPanelStore.getState().open(refA, "diff");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().open(refB, "diff");
    useRightPanelStore.getState().open(refB, "plan");

    useRightPanelStore.getState().reorderSurface(refA, "diff", "plan");

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["plan", "diff"]);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual(["diff", "plan"]);
  });

  it("reopening an inactive singleton activates its existing surface", () => {
    useRightPanelStore.getState().open(refA, "diff");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().open(refA, "diff");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "diff",
      surfaces: [
        { id: "diff", kind: "diff" },
        { id: "plan", kind: "plan" },
      ],
    });
  });

  it("keeps files as a singleton surface", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().open(refA, "files");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });
  });

  it("replaces the standalone explorer with peer file surfaces", () => {
    useRightPanelStore.getState().open(refA, "files");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openFile(refA, "README.md");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:README.md",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 2,
        },
        {
          id: "file:README.md",
          kind: "file",
          relativePath: "README.md",
          revealLine: null,
          revealRequestId: 1,
        },
      ],
    });
  });

  it("retargets a missing file's tab in place, keeping its reveal line", () => {
    useRightPanelStore.getState().openFile(refA, "README.md");
    useRightPanelStore.getState().openFile(refA, "tests/a.rs", 12);
    useRightPanelStore.getState().openFile(refA, "notes.md");
    useRightPanelStore.getState().activateSurface(refA, "file:tests/a.rs");

    useRightPanelStore.getState().retargetFile(refA, "tests/a.rs", "crates/x/tests/a.rs");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe("file:crates/x/tests/a.rs");
    expect(state.surfaces.map((surface) => surface.id)).toEqual([
      "file:README.md",
      "file:crates/x/tests/a.rs",
      "file:notes.md",
    ]);
    expect(state.surfaces[1]).toMatchObject({
      relativePath: "crates/x/tests/a.rs",
      revealLine: 12,
    });
  });

  it("retargeting onto an open tab closes the dead one and shows the other", () => {
    useRightPanelStore.getState().openFile(refA, "crates/x/tests/a.rs");
    useRightPanelStore.getState().openFile(refA, "tests/a.rs");

    useRightPanelStore.getState().retargetFile(refA, "tests/a.rs", "crates/x/tests/a.rs");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.activeSurfaceId).toBe("file:crates/x/tests/a.rs");
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["file:crates/x/tests/a.rs"]);
  });

  it("leaves the panel alone when the tab to retarget is gone", () => {
    useRightPanelStore.getState().openFile(refA, "README.md");
    const before = useRightPanelStore.getState().byThreadKey;
    useRightPanelStore.getState().retargetFile(refA, "tests/a.rs", "crates/x/tests/a.rs");
    expect(useRightPanelStore.getState().byThreadKey).toBe(before);
  });

  it("updates line reveal requests when reopening a file surface", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 42);
    useRightPanelStore.getState().openFile(refA, "src/index.ts", 87);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: 87,
          revealRequestId: 2,
        },
      ],
    });

    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 3,
        },
      ],
    });
  });

  it("removes persisted file surfaces when their workspace no longer exists", () => {
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().openFile(refA, "README.md");

    useRightPanelStore.getState().reconcileFileSurfaces(refA, false);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });

    // Its only tab gone, the panel folds closed.
    useRightPanelStore.getState().openFile(refB, "conductor.json");
    useRightPanelStore.getState().reconcileFileSurfaces(refB, false);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("close hides the panel without clearing its selected surface", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().close(refA);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
  });

  it("toggles empty panel visibility without creating a surface", () => {
    useRightPanelStore.getState().toggleVisibility(refA);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: null,
      surfaces: [],
    });

    useRightPanelStore.getState().toggleVisibility(refA);
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
  });

  it("toggle hides the panel without discarding the active surface", () => {
    useRightPanelStore.getState().toggle(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("diff");
    useRightPanelStore.getState().toggle(refA, "diff");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: "diff",
      surfaces: [{ id: "diff", kind: "diff" }],
    });
  });

  it("toggle to a different kind switches active", () => {
    useRightPanelStore.getState().toggle(refA, "preview");
    useRightPanelStore.getState().toggle(refA, "plan");
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBe("plan");
  });

  it("removeThread clears persisted state", () => {
    useRightPanelStore.getState().open(refA, "plan");
    useRightPanelStore.getState().removeThread(refA);
    expect(selectActiveRightPanel(useRightPanelStore.getState().byThreadKey, refA)).toBeNull();
  });

  it("close on never-opened thread is a no-op", () => {
    useRightPanelStore.getState().close(refA);
    expect(useRightPanelStore.getState().byThreadKey).toEqual({});
  });

  it("tracks one surface per browser session", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openBrowser(refA, "tab-b");

    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces.map((surface) => surface.id)).toEqual(["browser:tab-a", "browser:tab-b"]);
    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: "browser:tab-b",
      kind: "preview",
      resourceId: "tab-b",
    });
  });

  it("keeps an opened blank Browser surface until a real server tab arrives", () => {
    useRightPanelStore.getState().open(refA, "preview");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, []);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "browser:new",
      surfaces: [{ id: "browser:new", kind: "preview", resourceId: null }],
    });

    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-a"]);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "browser:tab-a",
      surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
    });
  });

  it("opens side chats and reconciles them to the authoritative server children", () => {
    useRightPanelStore.getState().openSideChat(refA, "side-1", "Investigate auth");
    useRightPanelStore.getState().openSideChat(refA, "side-2", "Check scroll jank");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "side-chat:side-2",
      surfaces: [
        {
          id: "side-chat:side-1",
          kind: "side-chat",
          resourceId: "side-1",
          title: "Investigate auth",
        },
        {
          id: "side-chat:side-2",
          kind: "side-chat",
          resourceId: "side-2",
          title: "Check scroll jank",
        },
      ],
    });

    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(
        refA,
        [{ threadId: "side-2", title: "Check scroll anchoring" }],
        10,
      );

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "side-chat:side-2",
      surfaces: [
        {
          id: "side-chat:side-2",
          kind: "side-chat",
          resourceId: "side-2",
          title: "Check scroll anchoring",
        },
      ],
    });
  });

  it("keeps a fork selected until the live chat list reaches its receipt", () => {
    useRightPanelStore.getState().openSideChat(refA, "side-1", "Investigate auth", 30);
    // Restore the persisted tab into a new panel, with the list still behind.
    useRightPanelStore.setState(
      migratePersistedRightPanelState(
        JSON.parse(JSON.stringify({ byThreadKey: useRightPanelStore.getState().byThreadKey })),
      ),
    );
    useRightPanelStore.getState().reconcileSideChatSurfaces(refA, [], 29);
    useRightPanelStore.getState().reconcileSideChatSurfaces(refA, [], null);
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "side-chat:side-1",
      surfaces: [
        {
          id: "side-chat:side-1",
          kind: "side-chat",
          resourceId: "side-1",
          title: "Investigate auth",
          forkSequence: 30,
        },
      ],
    });

    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(refA, [{ threadId: "side-1", title: "Investigate auth" }], 30);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces[0],
    ).not.toHaveProperty("forkSequence");
    useRightPanelStore.getState().reconcileSideChatSurfaces(refA, [], null);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).activeSurfaceId,
    ).toBe("side-chat:side-1");
    useRightPanelStore.getState().reconcileSideChatSurfaces(refA, [], 31);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([]);
  });

  it("removes a fork archived before the live chat list first shows it", () => {
    useRightPanelStore.getState().openSideChat(refA, "side-1", "Investigate auth", 30);
    useRightPanelStore.getState().reconcileSideChatSurfaces(refA, [], 32);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
    ).toEqual([]);
  });

  it("keeps every terminal on one surface and focuses the one just opened", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().openTerminal(refA, "term-2");

    // One surface, not one per shell: the panel and the terminals view show the
    // same terminals, and the surface's own tab strip names them.
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(state.surfaces).toEqual([
      {
        id: THREAD_TERMINAL_SURFACE_ID,
        kind: "terminal",
        resourceId: "term-2",
        terminalIds: ["term-1", "term-2"],
        activeTerminalId: "term-2",
      },
    ]);
    expect(state.activeSurfaceId).toBe(THREAD_TERMINAL_SURFACE_ID);
  });

  it("selects a terminal the surface has not recorded yet", () => {
    // Terminals created in the terminals view reach the panel through the
    // thread's live session list, so the stored surface has never seen them.
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().activateTerminal(refA, THREAD_TERMINAL_SURFACE_ID, "term-9");

    expect(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
    ).toMatchObject({ activeTerminalId: "term-9" });
  });

  it("persists trimmed tab names on renamable surfaces and resets an empty name to the default", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-1");
    useRightPanelStore.getState().renameSurface(refA, "browser:tab-1", "  Docs  ");

    const renamedState = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      refA,
    );
    expect(renamedState.surfaces[0]).toMatchObject({ customTitle: "Docs" });

    useRightPanelStore.getState().renameSurface(refA, "browser:tab-1", "Docs");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toBe(
      renamedState,
    );

    useRightPanelStore.getState().renameSurface(refA, "browser:tab-1", "   ");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces[0],
    ).not.toHaveProperty("customTitle");
  });

  it("refuses custom names on the shared Terminal surface and strips legacy persisted ones", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    const before = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);

    useRightPanelStore.getState().renameSurface(refA, THREAD_TERMINAL_SURFACE_ID, "Deployment");
    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toBe(
      before,
    );
    expect(before.surfaces[0]).not.toHaveProperty("customTitle");

    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        [scopedThreadKey(refA)]: {
          isOpen: true,
          activeSurfaceId: THREAD_TERMINAL_SURFACE_ID,
          surfaces: [
            {
              id: THREAD_TERMINAL_SURFACE_ID,
              kind: "terminal",
              resourceId: "term-1",
              terminalIds: ["term-1", "term-2"],
              activeTerminalId: "term-2",
              customTitle: "Deployment",
            },
          ],
        },
      },
    });
    expect(migrated.byThreadKey[scopedThreadKey(refA)]?.surfaces[0]).not.toHaveProperty(
      "customTitle",
    );
  });

  it("keeps side-chat titles server-synced without shadowing customTitle overrides", () => {
    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(refA, [{ threadId: "side-1", title: "Original Tab" }], 1);
    useRightPanelStore.getState().renameSurface(refA, "side-chat:side-1", "  Renamed Tab  ");
    const renamed = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)
      .surfaces[0];
    expect(renamed).toMatchObject({ kind: "side-chat", title: "Renamed Tab" });
    expect(renamed).not.toHaveProperty("customTitle");

    // A remote rename arriving from the server replaces the tab title cleanly.
    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(refA, [{ threadId: "side-1", title: "Remote Synced Title" }], 2);
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces[0],
    ).toMatchObject({ kind: "side-chat", title: "Remote Synced Title" });

    // Legacy persisted customTitle on a side chat is stripped on migration.
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        [scopedThreadKey(refA)]: {
          isOpen: true,
          activeSurfaceId: "side-chat:side-1",
          surfaces: [
            {
              id: "side-chat:side-1",
              kind: "side-chat",
              resourceId: "side-1",
              title: "Server Title",
              customTitle: "Stale Local Override",
            },
          ],
        },
      },
    });
    expect(migrated.byThreadKey[scopedThreadKey(refA)]?.surfaces[0]).not.toHaveProperty(
      "customTitle",
    );
  });

  it("closes one terminal tab without taking the surface with it", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().openTerminal(refA, "term-2");
    useRightPanelStore.getState().closeTerminal(refA, THREAD_TERMINAL_SURFACE_ID, "term-2");

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      id: THREAD_TERMINAL_SURFACE_ID,
      kind: "terminal",
      resourceId: "term-2",
      terminalIds: ["term-1"],
      activeTerminalId: "term-1",
    });
  });

  it("closing the final terminal pane removes its surface and folds the panel", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeTerminal(refA, THREAD_TERMINAL_SURFACE_ID, "term-1");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("closing the active surface activates a neighboring surface", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, THREAD_TERMINAL_SURFACE_ID);

    expect(selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id).toBe(
      "browser:tab-a",
    );
  });

  it("closing the final surface folds the panel closed", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().closeSurface(refA, THREAD_TERMINAL_SURFACE_ID);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("an agent closing the last browser tab folds the panel closed", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, []);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("a panel opened with no tabs, to pick one, stays open", () => {
    useRightPanelStore.getState().show(refA);
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, []);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).isOpen,
    ).toBe(true);
  });

  it("closing other surfaces keeps the selected surface active", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openTerminal(refA, "term-1");

    useRightPanelStore.getState().closeOtherSurfaces(refA, "file:src/index.ts");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "file:src/index.ts",
      surfaces: [
        {
          id: "file:src/index.ts",
          kind: "file",
          relativePath: "src/index.ts",
          revealLine: null,
          revealRequestId: 1,
        },
      ],
    });
  });

  it("closing surfaces to the right activates the selected surface when active was removed", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");
    useRightPanelStore.getState().openTerminal(refA, "term-1");

    useRightPanelStore.getState().closeSurfacesToRight(refA, "browser:tab-a");

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: true,
      activeSurfaceId: "browser:tab-a",
      surfaces: [{ id: "browser:tab-a", kind: "preview", resourceId: "tab-a" }],
    });
  });

  it("closing all surfaces folds the panel closed", () => {
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openFile(refA, "src/index.ts");

    useRightPanelStore.getState().closeAllSurfaces(refA);

    expect(selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA)).toEqual({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("reconciles browser surfaces without deleting other surface kinds", () => {
    useRightPanelStore.getState().openTerminal(refA, "term-1");
    useRightPanelStore.getState().openBrowser(refA, "tab-a");
    useRightPanelStore.getState().openBrowser(refA, "tab-b");
    useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-b", "tab-c"]);

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
        (surface) => surface.id,
      ),
    ).toEqual([THREAD_TERMINAL_SURFACE_ID, "browser:tab-b", "browser:tab-c"]);
  });

  describe("split right panel", () => {
    it("pairs browser with diff/file first when toggling split", () => {
      useRightPanelStore.getState().openTerminal(refA, "term-1");
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().openBrowser(refA, "tab-a");

      useRightPanelStore.getState().toggleSplit(refA);

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("diff");
      expect(
        selectVisibleRightPanelSurfaces(useRightPanelStore.getState().byThreadKey, refA).map(
          (surface) => surface.id,
        ),
      ).toEqual(["browser:tab-a", "diff"]);
    });

    it("pairs code/diff with browser first when splitting from code", () => {
      const surfaces: RightPanelSurface[] = [
        {
          id: THREAD_TERMINAL_SURFACE_ID,
          kind: "terminal",
          resourceId: "t1",
          terminalIds: ["t1"],
          activeTerminalId: "t1",
        },
        { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
        {
          id: "file:src/App.tsx",
          kind: "file",
          relativePath: "src/App.tsx",
          revealLine: null,
          revealRequestId: 1,
        },
      ];

      expect(pickDefaultSplitCompanionId(surfaces, "file:src/App.tsx")).toBe("browser:tab-a");
    });

    it("swaps panes instead of collapsing split when activating the already-split tab", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().openFile(refA, "src/Button.tsx");
      useRightPanelStore.getState().openInSplit(refA, "browser:tab-a");

      useRightPanelStore.getState().activateSurface(refA, "browser:tab-a");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("file:src/Button.tsx");
    });

    it("promotes the secondary surface when the primary surface is closed", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().openFile(refA, "src/Button.tsx");
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().openInSplit(refA, "browser:tab-a");

      useRightPanelStore.getState().closeSurface(refA, "diff");

      const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
      expect(state.activeSurfaceId).toBe("browser:tab-a");
      expect(state.secondarySurfaceId).toBeUndefined();
    });

    it("clamps split ratio, switches direction, and swaps/closes cleanly", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().toggleSplit(refA);

      useRightPanelStore.getState().setSplitRatio(refA, 0.05);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).splitRatio,
      ).toBe(0.2);

      useRightPanelStore.getState().setSplitRatio(refA, 0.95);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).splitRatio,
      ).toBe(0.8);

      useRightPanelStore.getState().setSplitDirection(refA, "vertical");
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).splitDirection,
      ).toBe("vertical");

      useRightPanelStore.getState().swapSplitPanes(refA);
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("diff");

      useRightPanelStore.getState().closeSplit(refA);
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toBeNull();
    });

    it("retargets a split file tab without losing the split", () => {
      useRightPanelStore.getState().openFile(refA, "src/Old.tsx");
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().openInSplit(refA, "file:src/Old.tsx");

      useRightPanelStore.getState().retargetFile(refA, "src/Old.tsx", "src/New.tsx");

      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("file:src/New.tsx");
    });

    it("keeps persisted valid split state during migration and drops invalid split targets", () => {
      const migrated = migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "browser:tab-a",
            secondarySurfaceId: "diff",
            splitDirection: "vertical",
            splitRatio: 0.65,
            surfaces: [
              { id: "browser:tab-a", kind: "preview", resourceId: "tab-a" },
              { id: "diff", kind: "diff" },
            ],
          },
          "env-1:thread-B": {
            isOpen: true,
            activeSurfaceId: "diff",
            secondarySurfaceId: "missing",
            surfaces: [{ id: "diff", kind: "diff" }],
          },
        },
      });

      expect(migrated.byThreadKey["env-1:thread-A"]).toMatchObject({
        activeSurfaceId: "browser:tab-a",
        secondarySurfaceId: "diff",
        splitDirection: "vertical",
        splitRatio: 0.65,
      });
      expect(migrated.byThreadKey["env-1:thread-B"]).toEqual({
        isOpen: true,
        activeSurfaceId: "diff",
        surfaces: [{ id: "diff", kind: "diff" }],
      });
    });

    it("keeps primary intact when opening a file from a secondary Files explorer", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().open(refA, "files");
      useRightPanelStore.getState().activateSurface(refA, "browser:tab-a");
      useRightPanelStore.getState().openInSplit(refA, "files");

      useRightPanelStore.getState().openFile(refA, "src/Card.tsx", 12);

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toMatchObject({
        id: "file:src/Card.tsx",
        revealLine: 12,
      });
    });

    it("preserves split when adding a shell to a secondary terminal or updating a secondary artifact", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().openTerminal(refA, "term-1");
      useRightPanelStore.getState().activateSurface(refA, "browser:tab-a");
      useRightPanelStore.getState().openInSplit(refA, THREAD_TERMINAL_SURFACE_ID);

      useRightPanelStore.getState().openTerminal(refA, "term-2");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toMatchObject({
        id: THREAD_TERMINAL_SURFACE_ID,
        activeTerminalId: "term-2",
        terminalIds: ["term-1", "term-2"],
      });

      useRightPanelStore.getState().openArtifact(refA, "spec", 1, "Spec");
      useRightPanelStore.getState().activateSurface(refA, "browser:tab-a");
      useRightPanelStore.getState().openInSplit(refA, "artifact:spec");
      useRightPanelStore.getState().updateArtifactRevision(refA, "spec", 2, "Spec v2");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toMatchObject({
        id: "artifact:spec",
        revision: 2,
      });
    });

    it("opens a browser directly in split without replacing the primary pane", () => {
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().openBrowserInSplit(refA, "tab-live");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("diff");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-live");
    });

    it("closes split when toggling a kind currently docked in the secondary pane", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().activateSurface(refA, "browser:tab-a");
      useRightPanelStore.getState().openInSplit(refA, "diff");

      useRightPanelStore.getState().toggle(refA, "diff");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toBeNull();
    });

    it("promotes secondary on closeTerminal and migrates blank secondary browser during reconcile", () => {
      useRightPanelStore.getState().openBrowser(refA, "tab-a");
      useRightPanelStore.getState().openTerminal(refA, "term-1");
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().activateSurface(refA, THREAD_TERMINAL_SURFACE_ID);
      useRightPanelStore.getState().openInSplit(refA, "browser:tab-a");

      useRightPanelStore.getState().closeTerminal(refA, THREAD_TERMINAL_SURFACE_ID, "term-1");

      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("browser:tab-a");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA),
      ).toBeNull();

      useRightPanelStore.getState().open(refB, "diff");
      useRightPanelStore.getState().openBrowserInSplit(refB, null);
      useRightPanelStore.getState().reconcileBrowserSurfaces(refB, ["tab-real"]);
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id,
      ).toBe("browser:tab-real");

      // Symmetrically, migrating a primary blank browser keeps the split intact.
      useRightPanelStore.getState().removeThread(refB);
      useRightPanelStore.getState().open(refB, "preview");
      useRightPanelStore.getState().open(refB, "diff");
      useRightPanelStore.getState().activateSurface(refB, "browser:new");
      useRightPanelStore.getState().openInSplit(refB, "diff");
      useRightPanelStore.getState().reconcileBrowserSurfaces(refB, ["tab-primary"]);
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id,
      ).toBe("browser:tab-primary");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refB)?.id,
      ).toBe("diff");
    });
  });

  describe("per-thread drawer width", () => {
    it("saves panelWidth per thread without leaking to other threads", () => {
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().open(refB, "diff");

      useRightPanelStore.getState().setPanelWidth(refA, 820.4);

      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).panelWidth,
      ).toBe(820);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refB).panelWidth,
      ).toBeUndefined();
    });

    it("preserves a thread's saved panelWidth after closing its last surface, and clears on removeThread", () => {
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().setPanelWidth(refA, 760);
      useRightPanelStore.getState().closeSurface(refA, "diff");

      const closed = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
      expect(closed.isOpen).toBe(false);
      expect(closed.surfaces).toEqual([]);
      expect(closed.panelWidth).toBe(760);

      useRightPanelStore.getState().open(refA, "files");
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).panelWidth,
      ).toBe(760);

      useRightPanelStore.getState().removeThread(refA);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).panelWidth,
      ).toBeUndefined();
    });

    it("ignores non-positive or non-finite panelWidth values and migrates valid persisted widths", () => {
      useRightPanelStore.getState().setPanelWidth(refA, 0);
      useRightPanelStore.getState().setPanelWidth(refA, -100);
      useRightPanelStore.getState().setPanelWidth(refA, Number.NaN);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).panelWidth,
      ).toBeUndefined();

      const migrated = migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "diff",
            panelWidth: 812.6,
            surfaces: [{ id: "diff", kind: "diff" }],
          },
          "env-1:thread-B": {
            isOpen: true,
            activeSurfaceId: "diff",
            panelWidth: -40,
            surfaces: [{ id: "diff", kind: "diff" }],
          },
        },
      });
      expect(migrated.byThreadKey["env-1:thread-A"]?.panelWidth).toBe(813);
      expect(migrated.byThreadKey["env-1:thread-B"]?.panelWidth).toBeUndefined();
    });
  });

  describe("simulator surfaces", () => {
    const iphoneMeta = {
      platform: "ios" as const,
      deviceId: "SIM-IPHONE-17",
      deviceName: "iPhone 17 Pro",
      deviceKind: "phone" as const,
    };

    it("opens a simulator picker, binds a live session in-place, and resets back to the picker", () => {
      useRightPanelStore.getState().openSimulator(refA, null);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces,
      ).toEqual([{ id: "simulator:new", kind: "simulator", resourceId: null }]);

      useRightPanelStore
        .getState()
        .openSimulator(refA, { tabId: "tab-sim-1", simulator: iphoneMeta });
      const liveState = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(liveState.surfaces).toEqual([
        {
          id: "simulator:tab-sim-1",
          kind: "simulator",
          resourceId: "tab-sim-1",
          simulator: iphoneMeta,
        },
      ]);
      expect(liveState.activeSurfaceId).toBe("simulator:tab-sim-1");

      useRightPanelStore.getState().resetSimulatorToPicker(refA, "simulator:tab-sim-1");
      const resetState = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(resetState.surfaces).toEqual([
        { id: "simulator:new", kind: "simulator", resourceId: null },
      ]);
      expect(resetState.activeSurfaceId).toBe("simulator:new");
    });

    it("preserves split pane placement when binding a simulator picker in secondary pane", () => {
      useRightPanelStore.getState().open(refA, "code");
      useRightPanelStore.getState().openSimulatorInSplit(refA, null);
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("simulator:new");

      useRightPanelStore
        .getState()
        .openSimulator(
          refA,
          { tabId: "tab-sim-split", simulator: iphoneMeta },
          { replaceSurfaceId: "simulator:new" },
        );
      expect(
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("code");
      expect(
        selectSecondaryRightPanelSurface(useRightPanelStore.getState().byThreadKey, refA)?.id,
      ).toBe("simulator:tab-sim-split");
    });

    it("validates persisted simulator surfaces during migration and drops malformed entries", () => {
      const migrated = migratePersistedRightPanelState({
        byThreadKey: {
          "env-1:thread-A": {
            isOpen: true,
            activeSurfaceId: "simulator:tab-sim-1",
            surfaces: [
              {
                id: "simulator:tab-sim-1",
                kind: "simulator",
                resourceId: "tab-sim-1",
                simulator: iphoneMeta,
              },
              {
                id: "simulator:bad",
                kind: "simulator",
                resourceId: "bad",
                simulator: {
                  platform: "windows",
                  deviceId: "",
                  deviceName: "Bad",
                  deviceKind: "phone",
                },
              },
            ],
          },
        },
      });
      expect(migrated.byThreadKey["env-1:thread-A"]?.surfaces).toEqual([
        {
          id: "simulator:tab-sim-1",
          kind: "simulator",
          resourceId: "tab-sim-1",
          simulator: iphoneMeta,
        },
      ]);
    });

    it("preserves simulator:new when switching or opening a second simulator while another is running", () => {
      const pixelMeta = {
        platform: "android" as const,
        deviceId: "Pixel_9",
        deviceName: "Pixel 9",
        deviceKind: "phone" as const,
      };
      useRightPanelStore
        .getState()
        .openSimulator(refA, { tabId: "tab-sim-1", simulator: iphoneMeta });
      useRightPanelStore.getState().openSimulatorInSplit(refA, null);

      // Reconciling existing running simulators must not destroy the open picker or collapse split.
      useRightPanelStore
        .getState()
        .reconcileSimulatorSurfaces(refA, [{ tabId: "tab-sim-1", simulator: iphoneMeta }]);
      const withPicker = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(withPicker.surfaces.map((s) => s.id)).toEqual([
        "simulator:tab-sim-1",
        "simulator:new",
      ]);
      expect(withPicker.activeSurfaceId).toBe("simulator:tab-sim-1");
      expect(withPicker.secondarySurfaceId).toBe("simulator:new");

      // Once a second simulator arrives, it replaces simulator:new in-place in the split pane.
      useRightPanelStore.getState().reconcileSimulatorSurfaces(refA, [
        { tabId: "tab-sim-1", simulator: iphoneMeta },
        { tabId: "tab-sim-2", simulator: pixelMeta },
      ]);
      const withSecond = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(withSecond.surfaces.map((s) => s.id)).toEqual([
        "simulator:tab-sim-1",
        "simulator:tab-sim-2",
      ]);
      expect(withSecond.activeSurfaceId).toBe("simulator:tab-sim-1");
      expect(withSecond.secondarySurfaceId).toBe("simulator:tab-sim-2");

      // Clicking Switch on tab-sim-1 swaps it back to simulator:new while tab-sim-2 stays live.
      useRightPanelStore.getState().resetSimulatorToPicker(refA, "simulator:tab-sim-1");
      useRightPanelStore
        .getState()
        .reconcileSimulatorSurfaces(refA, [{ tabId: "tab-sim-2", simulator: pixelMeta }]);
      const afterSwitch = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        refA,
      );
      expect(afterSwitch.surfaces.map((s) => s.id)).toEqual([
        "simulator:new",
        "simulator:tab-sim-2",
      ]);
      expect(afterSwitch.activeSurfaceId).toBe("simulator:new");
      expect(afterSwitch.secondarySurfaceId).toBe("simulator:tab-sim-2");
    });

    it("preserves user tab ordering across Browser and Simulator reconciles", () => {
      useRightPanelStore
        .getState()
        .openSimulator(refA, { tabId: "tab-sim-1", simulator: iphoneMeta });
      useRightPanelStore.getState().open(refA, "diff");
      useRightPanelStore.getState().openBrowser(refA, "tab-web-1");
      useRightPanelStore.getState().open(refA, "code");

      useRightPanelStore
        .getState()
        .reconcileSimulatorSurfaces(refA, [{ tabId: "tab-sim-1", simulator: iphoneMeta }]);
      useRightPanelStore.getState().reconcileBrowserSurfaces(refA, ["tab-web-1"]);

      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA).surfaces.map(
          (surface) => surface.id,
        ),
      ).toEqual(["simulator:tab-sim-1", "diff", "browser:tab-web-1", "code"]);
    });
  });
});

describe("maximized panel", () => {
  it("is kept per chat, so visiting another chat leaves it alone", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.open(refB, "diff");
    store.setMaximized(refA, true);

    const panelOf = (ref: typeof refA) =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panelOf(refA).maximized).toBe(true);
    expect(panelOf(refB).maximized).toBeUndefined();

    // Working in B, maximizing and restoring it, never touches A.
    store.setMaximized(refB, true);
    store.setMaximized(refB, false);
    expect(panelOf(refA).maximized).toBe(true);
    expect(panelOf(refB).maximized).toBeUndefined();
  });

  it("is cleared when the panel closes", () => {
    const store = useRightPanelStore.getState();
    store.open(refA, "diff");
    store.setMaximized(refA, true);
    store.close(refA);
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, refA);
    expect(panel.isOpen).toBe(false);
    expect(panel.maximized).toBeUndefined();
  });

  it("survives the persisted-state migration only while the panel is open", () => {
    const keyA = scopedThreadKey(refA);
    const keyB = scopedThreadKey(refB);
    const surfaces = [{ id: "diff", kind: "diff", resourceId: null }];
    const migrated = migratePersistedRightPanelState({
      byThreadKey: {
        [keyA]: { isOpen: true, activeSurfaceId: "diff", surfaces, maximized: true },
        [keyB]: { isOpen: false, activeSurfaceId: "diff", surfaces, maximized: true },
      },
    });
    expect(migrated.byThreadKey[keyA]?.maximized).toBe(true);
    expect(migrated.byThreadKey[keyB]?.maximized).toBeUndefined();
  });
});
