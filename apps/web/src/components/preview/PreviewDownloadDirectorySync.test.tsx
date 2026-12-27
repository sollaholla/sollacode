// @vitest-environment happy-dom
import { AGENTS_PROJECT_ID, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { setDirectory, state } = vi.hoisted(() => ({
  setDirectory: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<void>>(),
  state: { primaryEnvironmentId: null as string | null },
}));

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironmentId: () => state.primaryEnvironmentId,
}));
vi.mock("~/state/entities", () => ({ useThreadShell: () => null }));

import { PreviewDownloadDirectorySync } from "./PreviewDownloadDirectorySync";

const thisComputer = EnvironmentId.make("env-this-computer");
const otherComputer = EnvironmentId.make("env-other-computer");
const threadId = ThreadId.make("thread-1");

const localChat = {
  environmentId: thisComputer,
  threadId,
  projectId: "project-1",
  browserProfileThreadId: null,
  cwd: "/Users/me/acme",
} satisfies ComponentProps<typeof PreviewDownloadDirectorySync>;

describe("PreviewDownloadDirectorySync", () => {
  let root: Root;
  let logged: ReturnType<typeof vi.spyOn>;

  const render = (props: ComponentProps<typeof PreviewDownloadDirectorySync>) =>
    act(async () => root.render(<PreviewDownloadDirectorySync {...props} />));

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("desktopBridge", { preview: { setPreviewDownloadDirectory: setDirectory } });
    setDirectory.mockReset().mockResolvedValue(undefined);
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
    state.primaryEnvironmentId = thisComputer;
    root = createRoot(document.createElement("div"));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    expect(logged).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends the workspace of a chat on this computer", async () => {
    await render(localChat);
    expect(setDirectory.mock.calls).toEqual([
      [
        "/Users/me/acme/downloads",
        thisComputer,
        threadId,
        { kind: "project", projectId: "project-1" },
      ],
    ]);
  });

  it.each([
    { cwd: "C:\\Users\\me\\acme", projectId: "project-1" },
    { cwd: "/Users/me/acme", projectId: "project-1" },
    { cwd: "C:\\Users\\me\\acme", projectId: AGENTS_PROJECT_ID },
    { cwd: "/Users/me/acme", projectId: AGENTS_PROJECT_ID },
  ])("sends nothing for $cwd in $projectId on another computer", async (chat) => {
    await render({ ...localChat, ...chat, environmentId: otherComputer });
    expect(setDirectory).not.toHaveBeenCalled();
  });

  it("waits until it knows which environment is this computer", async () => {
    state.primaryEnvironmentId = null;
    await render(localChat);
    expect(setDirectory).not.toHaveBeenCalled();

    state.primaryEnvironmentId = thisComputer;
    await render(localChat);
    expect(setDirectory).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more when the view moves to a chat on another computer", async () => {
    await render(localChat);
    await render({ ...localChat, environmentId: otherComputer });
    expect(setDirectory).toHaveBeenCalledTimes(1);
  });
});
