import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";

// Dismissals are local. Keep inbox connections out of the storage fixture.
vi.mock("./connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./state/threads", () => ({ environmentThreadShells: {} }));
vi.mock("./state/vmAgents", () => ({ vmAgentEnvironment: {} }));

const ref = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));
const threadKey = scopedThreadKey(ref);

function denyAccess(): never {
  throw new DOMException("Storage access denied.", "SecurityError");
}

function installFullStorage(initial: Record<string, string> = {}) {
  vi.resetModules();
  const storage = createMemoryStorage();
  for (const [name, value] of Object.entries(initial)) storage.setItem(name, value);
  const write = vi.spyOn(storage, "setItem").mockImplementation(() => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  });
  const remove = vi.spyOn(storage, "removeItem").mockImplementation(denyAccess);
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("window", { localStorage: storage });
  return { storage, write, remove };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("persisted UI stores", () => {
  it("closes a saved empty panel on focus and reconciles files without losing the plan", async () => {
    const key = "t3code:right-panel-state:v2";
    const empty = { isOpen: true, activeSurfaceId: null, surfaces: [] };
    const saved = JSON.stringify({ version: 13, state: { byThreadKey: { [threadKey]: empty } } });
    const { storage, write, remove } = installFullStorage({ [key]: saved });
    const { useRightPanelStore: panel, selectThreadRightPanelState } =
      await import("./rightPanelStore");
    const current = () => selectThreadRightPanelState(panel.getState().byThreadKey, ref);
    expect(panel.persist.hasHydrated()).toBe(true);
    expect(current()).toEqual(empty);
    const actions = panel.getState();
    actions.closeEmptyOnFocus(ref);
    expect(current().isOpen).toBe(false);
    actions.openFile(ref, "src/index.ts");
    expect(current().surfaces[0]?.kind).toBe("file");
    actions.open(ref, "plan");
    actions.reconcileFileSurfaces(ref, false);
    expect(current()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "plan",
      surfaces: [{ id: "plan", kind: "plan" }],
    });
    expect(write).toHaveBeenCalledTimes(4);
    expect(write).toHaveBeenLastCalledWith(key, expect.any(String));
    expect(storage.getItem(key)).toBe(saved);
    expect(remove).not.toHaveBeenCalled();
    panel.persist.clearStorage();
    expect(remove).toHaveBeenCalledWith(key);
  });

  it("keeps hide and restore live and saves the latest dismissals once space returns", async () => {
    const key = "solla-notification-dismissals";
    const saved = JSON.stringify({ state: { dismissed: ["old"] }, version: 0 });
    const { storage, write, remove } = installFullStorage({ [key]: saved, theme: "dark" });
    const { useNotificationDismissals: inbox } = await import("./state/threadNotifications");
    expect(inbox.persist.hasHydrated()).toBe(true);
    expect(inbox.getState().dismissed).toEqual(["old"]);
    inbox.getState().hide(["new"]);
    expect(inbox.getState().dismissed).toEqual(["old", "new"]);
    inbox.getState().restore(["old"]);
    expect(inbox.getState().dismissed).toEqual(["new"]);
    expect(write).toHaveBeenCalledTimes(2);
    expect(storage.getItem(key)).toBe(saved);
    expect(storage.getItem("theme")).toBe("dark");
    expect(remove).not.toHaveBeenCalled();
    write.mockRestore();
    inbox.getState().hide(["latest"]);
    expect(storage.getItem(key)).toBe(
      JSON.stringify({ state: { dismissed: ["new", "latest"] }, version: 0 }),
    );
    inbox.persist.clearStorage();
    expect(remove).toHaveBeenCalledWith(key);
  });

  it("retains the persistence API when the browser blocks the localStorage getter", async () => {
    vi.resetModules();
    vi.stubGlobal("localStorage", undefined);
    vi.stubGlobal("window", Object.defineProperty({}, "localStorage", { get: denyAccess }));
    const { useNotificationDismissals: inbox } = await import("./state/threadNotifications");
    expect(inbox.persist.hasHydrated()).toBe(true);
    inbox.getState().hide(["notice"]);
    expect(inbox.getState().dismissed).toEqual(["notice"]);
    inbox.persist.clearStorage();
  });

  it("keeps terminal, board, diff, editor and download changes live with denied reads", async () => {
    const { storage, write, remove } = installFullStorage();
    const read = vi.spyOn(storage, "getItem").mockImplementation(denyAccess);
    const { useTerminalUiStateStore: terminal } = await import("./terminalUiStateStore");
    const { useVibeNavigationStore: vibe } = await import("./vibeStore");
    const { useDiffPanelStore: diff } = await import("./diffPanelStore");
    const { useCodeIdeStore: editor } = await import("./components/code/codeIdeStore");
    const { usePreviewDownloadNoticeStore: downloads } =
      await import("./components/preview/previewDownloadNotices");

    terminal.getState().setMainSurface(ref, "terminal");
    expect(terminal.getState().terminalUiStateByThreadKey[threadKey]?.mainSurface).toBe("terminal");
    const board = { environmentId: ref.environmentId, projectId: ProjectId.make("project") };
    vibe.getState().setLastBoard(board);
    expect(vibe.getState().lastBoard).toEqual(board);
    diff.getState().setDiffRenderMode("split");
    expect(diff.getState().diffRenderMode).toBe("split");
    editor.getState().setSidebarView(ref, "search");
    expect(editor.getState().byThreadKey[threadKey]?.sidebarView).toBe("search");
    downloads.getState().dismiss(["download"]);
    expect(downloads.getState().dismissed).toEqual(["download"]);

    expect(remove).not.toHaveBeenCalled();
    for (const store of [terminal, vibe, diff, editor, downloads]) {
      const { name } = store.persist.getOptions();
      expect(store.persist.hasHydrated()).toBe(true);
      expect(read).toHaveBeenCalledWith(name);
      expect(write).toHaveBeenCalledWith(name, expect.any(String));
      store.persist.clearStorage();
      expect(remove).toHaveBeenCalledWith(name);
    }
  });
});
