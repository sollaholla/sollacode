import { EnvironmentId, ThreadId, VibeItemId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { ChatComposer, type ChatComposerProps, type ChatComposerHandle } from "./ChatComposer";
import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps, buildUserTimelineEntry } from "./MessagesTimeline.fixtures";
import { useComposerDraftStore } from "../../composerDraftStore";
import "../../index.css";

it("keeps history and draft on a resource wait, blocks keyboard sends and recovers without sending", async () => {
  const environmentId = EnvironmentId.make("test");
  const threadId = ThreadId.make("vibe-item:example:one");
  const target = scopeThreadRef(environmentId, threadId);
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;height:100vh";
  document.body.append(host);
  const root = createRoot(host);
  const draft = useComposerDraftStore.getState();
  draft.setPrompt(target, "Keep this draft");
  const file = new File(
    [
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m0AAAAASUVORK5CYII=",
        ),
        (c) => c.charCodeAt(0),
      ),
    ],
    "kept.png",
    { type: "image/png" },
  );
  const previewUrl = URL.createObjectURL(file);
  draft.addImage(target, {
    type: "image",
    id: "kept",
    name: file.name,
    mimeType: file.type,
    sizeBytes: file.size,
    previewUrl,
    file,
  });
  const composerRef: { current: ChatComposerHandle | null } = { current: null };
  const onSend = vi.fn();
  const message = "Vibe is waiting for a host resource. Sending is disabled.";
  const props = {
    environmentId,
    composerDraftTarget: target,
    routeThreadRef: target,
    routeKind: "server",
    activeThreadId: threadId,
    activeThreadEnvironmentId: environmentId,
    isServerThread: true,
    forceExpandedOnMobile: true,
    planSidebarLabel: "Plan",
    phase: "idle",
    activePendingApproval: null,
    pendingApprovals: [],
    pendingUserInputs: [],
    activePendingProgress: null,
    activePendingDraftAnswers: {},
    respondingRequestIds: [],
    respondingUserInputRequestIds: [],
    activeProposedPlan: null,
    sidebarProposedPlan: null,
    activePlan: null,
    lockedProvider: null,
    providerStatuses: [
      {
        driver: "codex",
        instanceId: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [],
        slashCommands: [],
        skills: [],
      },
    ],
    activeProviderAccountSwitch: null,
    environmentUnavailable: null,
    sendDisabledReason: null,
    pushToTalkStatus: null,
    keybindings: [],
    settings: DEFAULT_UNIFIED_SETTINGS,
    runtimeMode: "full-access",
    interactionMode: "default",
    resolvedTheme: "light",
    composerRef,
    promptRef: { current: "" },
    composerImagesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerElementContextsRef: { current: [] },
    onSend,
    scheduleComposerFocus: vi.fn(),
    setThreadError: vi.fn(),
  } as unknown as ChatComposerProps;
  const render = (locked: boolean) =>
    root.render(
      <>
        <MessagesTimeline
          {...buildProps()}
          timelineEntries={[buildUserTimelineEntry("Existing history")]}
        />
        <ChatComposer
          {...props}
          vibeComposerLock={
            locked ? { message, role: "builder", itemId: VibeItemId.make("example") } : null
          }
        />
      </>,
    );
  try {
    await page.viewport(1280, 560);
    render(false);
    await vi.waitFor(() =>
      expect(composerRef.current?.readSnapshot().value).toBe("Keep this draft"),
    );
    render(true);
    const button = () =>
      host.querySelector<HTMLButtonElement>(
        'button[aria-label="Send message"][aria-disabled="true"]',
      );
    await vi.waitFor(() => expect(button()).toBeTruthy());
    expect(composerRef.current!.insertTextAtEnd("no")).toBe(false);
    for (const width of [1280, 390]) {
      await page.viewport(width, 560);
      document.documentElement.classList.toggle("dark", width === 390);
      button()!.blur();
      button()!.focus();
      expect(document.activeElement).toBe(button());
      await vi.waitFor(
        () =>
          expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
            message,
          ),
        { timeout: 3000 },
      );
      expect(host.textContent).toContain("Existing history");
      expect(host.querySelector('[contenteditable="true"]')).toBeNull();
      host.querySelector("form")!.requestSubmit();
      const surface = host.querySelector("[data-chat-composer-surface]")!;
      const transfer = new DataTransfer();
      transfer.items.add(new File(["blocked"], "blocked.png", { type: "image/png" }));
      expect(
        surface.dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }),
        ),
      ).toBe(false);
      expect(
        surface.dispatchEvent(
          new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
        ),
      ).toBe(false);
      composerRef.current!.addFiles([new File(["blocked"], "blocked.png", { type: "image/png" })]);
      expect(composerRef.current!.getSendContext().images.map((image) => image.id)).toEqual([
        "kept",
      ]);
      await userEvent.keyboard("{Enter}");
      button()!.blur();
      await userEvent.hover(button()!);
      await vi.waitFor(
        () =>
          expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toContain(
            message,
          ),
        { timeout: 3000 },
      );
      await userEvent.unhover(button()!);
    }
    expect(onSend).not.toHaveBeenCalled();
    render(false);
    await vi.waitFor(() => expect(button()).toBeNull());
    await vi.waitFor(() => expect(host.querySelector('[contenteditable="true"]')).toBeTruthy());
    expect(composerRef.current!.getSendContext().images.map((image) => image.id)).toEqual(["kept"]);
    expect(composerRef.current!.readSnapshot().value).toBe("Keep this draft");
    expect(onSend).not.toHaveBeenCalled();
  } finally {
    root.unmount();
    host.remove();
    document.documentElement.classList.remove("dark");
    draft.setPrompt(target, "");
    draft.removeImage(target, "kept");
    URL.revokeObjectURL(previewUrl);
  }
});
