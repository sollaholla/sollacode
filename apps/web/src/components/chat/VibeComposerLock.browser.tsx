import { resolveVibeActiveComposerLockForThread } from "@t3tools/shared/vibe";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VibeItemId,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { centerOf, createPointer, type Point, settle } from "../../../test/browserGeometry";
import { ChatComposer, type ChatComposerProps, type ChatComposerHandle } from "./ChatComposer";
import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps, buildUserTimelineEntry } from "./MessagesTimeline.fixtures";
import { useComposerDraftStore } from "../../composerDraftStore";
import "../../index.css";

const requestSuggestion = vi.hoisted(() =>
  vi.fn(async () => ({
    _tag: "Success",
    value: { messageId: "message-1", suggestion: "Continue with that plan" },
  })),
);
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => requestSuggestion }));

const environmentId = EnvironmentId.make("test");

function makeComposer(threadId: ThreadId) {
  const target = scopeThreadRef(environmentId, threadId);
  const composerRef: { current: ChatComposerHandle | null } = { current: null };
  const onSend = vi.fn((event?: { preventDefault(): void }) => event?.preventDefault());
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
  return { props, composerRef, onSend, threadId, target };
}

it("keeps history and draft on a resource wait, blocks keyboard sends and recovers without sending", async () => {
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
  const { composerRef, onSend, props } = makeComposer(threadId);
  const message =
    "The reviewer is waiting for a host resource. Send follow-ups in the reviewer chat.";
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
            locked ? { message, role: "reviewer", itemId: VibeItemId.make("example") } : null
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

it("follows the assignment across panes without moving drafts or sending on handoff", async () => {
  const itemId = VibeItemId.make("split");
  const builder = makeComposer(ThreadId.make("vibe-item:split:1"));
  const reviewer = makeComposer(ThreadId.make("vibe-review:split:1"));
  const draft = useComposerDraftStore.getState();
  draft.setPrompt(builder.target, "Builder draft");
  draft.setPrompt(reviewer.target, "Reviewer draft");
  const host = document.createElement("div");
  host.style.cssText = "display:grid;grid-template-columns:2fr 1fr;gap:12px";
  document.body.append(host);
  const root = createRoot(host);
  const render = (status: "working" | "reviewing") => {
    const item = { itemId, status, workerThreadId: builder.threadId, advisorThreadId: null };
    const review = { itemId, status: "running" as const, reviewerThreadId: reviewer.threadId };
    root.render(
      [builder, reviewer].map(({ props, threadId }) => (
        <section key={threadId} style={{ minWidth: 0 }}>
          <ChatComposer
            {...props}
            vibeComposerLock={resolveVibeActiveComposerLockForThread({
              threadId,
              items: [item],
              reviews: status === "reviewing" ? [review] : [],
            })}
          />
        </section>
      )),
    );
  };
  const editor = (index: number) =>
    host.children[index]?.querySelector<HTMLElement>('[contenteditable="true"]');
  const send = (index: number) =>
    host.children[index]?.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  try {
    await page.viewport(1440, 450);
    render("working");
    await vi.waitFor(() => {
      expect(editor(0)).toBeTruthy();
      expect(send(1)?.getAttribute("aria-disabled")).toBe("true");
    });
    expect(editor(1)).toBeNull();
    send(1)!.focus();
    await userEvent.keyboard("{Enter}");
    expect(reviewer.onSend).not.toHaveBeenCalled();
    expect(editor(0)).toBeTruthy();
    if (import.meta.env.VITE_CAPTURE_VIBE_LOCK === "1") {
      await page.screenshot({ path: "../../../../../.solla-cache/lock/desktop.png" });
    }
    editor(0)!.focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(builder.onSend).toHaveBeenCalledTimes(1));
    render("reviewing");
    await vi.waitFor(() => {
      expect(editor(1)).toBeTruthy();
      expect(send(0)?.getAttribute("aria-disabled")).toBe("true");
    });
    expect(editor(0)).toBeNull();
    expect(builder.composerRef.current?.readSnapshot().value).toBe("Builder draft");
    expect(reviewer.composerRef.current?.readSnapshot().value).toBe("Reviewer draft");
    expect(reviewer.onSend).not.toHaveBeenCalled();
    host.style.gridTemplateColumns = "1fr";
    document.documentElement.classList.add("dark");
    await page.viewport(390, 650);
    if (import.meta.env.VITE_CAPTURE_VIBE_LOCK === "1") {
      await page.screenshot({ path: "../../../../../.solla-cache/lock/mobile.png" });
    }
    send(0)!.click();
    send(1)!.click();
    expect(builder.onSend).toHaveBeenCalledTimes(1);
    expect(reviewer.onSend).toHaveBeenCalledTimes(1);
  } finally {
    root.unmount();
    host.remove();
    document.documentElement.classList.remove("dark");
    draft.setPrompt(builder.target, "");
    draft.setPrompt(reviewer.target, "");
  }
});

it("allows a live Builder steer and removes the stopped Advisor suggestion on handoff", async () => {
  const builder = makeComposer(ThreadId.make("vibe-item:pair:1"));
  const advisor = makeComposer(ThreadId.make("vibe-advisor:pair"));
  const itemId = VibeItemId.make("pair");
  const host = document.createElement("div");
  host.style.cssText = "display:grid;grid-template-columns:2fr 1fr;gap:12px";
  document.body.append(host);
  const root = createRoot(host);
  const draft = useComposerDraftStore.getState();
  const message = buildUserTimelineEntry("Plan ready").message;
  const advisorThread: ChatComposerProps["activeThread"] = {
    id: advisor.threadId,
    environmentId,
    projectId: ProjectId.make("project"),
    title: "Advisor",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "example" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    messages: [{ ...message, role: "assistant" }],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    session: null,
  };
  const render = (advising: boolean) => {
    const item = {
      itemId,
      status: "working" as const,
      workerThreadId: builder.threadId,
      advisorThreadId: advising ? advisor.threadId : null,
    };
    root.render(
      [builder, advisor].map(({ threadId, props }) => {
        const running = !advising && threadId === builder.threadId;
        return (
          <section key={threadId} style={{ minWidth: 0 }}>
            <ChatComposer
              {...props}
              phase={running ? "running" : "ready"}
              isInterruptible={running}
              settings={{ ...props.settings, followUpSuggestionsEnabled: true }}
              activeThread={threadId === advisor.threadId ? advisorThread : undefined}
              vibeComposerLock={resolveVibeActiveComposerLockForThread({
                threadId,
                items: [item],
                reviews: [],
              })}
            />
          </section>
        );
      }),
    );
  };
  const suggestion = () => host.querySelector('button[aria-label="Use this suggestion"]');
  try {
    await page.viewport(1440, 450);
    render(true);
    await vi.waitFor(() => expect(suggestion()).toBeTruthy(), { timeout: 4000 });
    host.children[1]!.querySelector<HTMLElement>('[contenteditable="true"]')!.focus();
    await userEvent.keyboard("Continue");
    expect(suggestion()).toBeTruthy();
    expect(host.children[0]?.querySelector('[contenteditable="true"]')).toBeNull();
    render(false);
    const editor = () => host.children[0]?.querySelector<HTMLElement>('[contenteditable="true"]');
    await vi.waitFor(() => expect(editor()).toBeTruthy());
    expect(suggestion()).toBeNull();
    const sibling = host.children[1]!;
    expect(sibling.querySelector('[contenteditable="true"]')).toBeNull();
    const locked = sibling.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
    expect(locked.getAttribute("aria-disabled")).toBe("true");
    locked.focus();
    await userEvent.keyboard("{Enter}");
    locked.click();
    sibling.querySelector("form")!.requestSubmit();
    expect(advisor.onSend).not.toHaveBeenCalled();
    expect(advisor.composerRef.current?.readSnapshot().value).toBe("Continue");
    editor()!.focus();
    await userEvent.keyboard("Check the new logs");
    await vi.waitFor(() =>
      expect(builder.composerRef.current?.readSnapshot().value).toBe("Check the new logs"),
    );
    if (import.meta.env.VITE_CAPTURE_VIBE_LOCK === "1") {
      await page.screenshot({ path: "../../../../../.solla-cache/lock/builder-advisor.png" });
    }
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(builder.onSend).toHaveBeenCalledTimes(1));
    expect(advisor.onSend).not.toHaveBeenCalled();
  } finally {
    root.unmount();
    host.remove();
    draft.setPrompt(builder.target, "");
    draft.setPrompt(advisor.target, "");
  }
});

function setTouchEmulation(enabled: boolean) {
  const session = cdp() as unknown as {
    send: (method: string, params: unknown) => Promise<unknown>;
  };
  return session.send("Emulation.setTouchEmulationEnabled", { enabled });
}

/** Resolves when `scroller` or anything in it comes to rest, or soon after if nothing scrolls. */
function scrollRest(scroller: HTMLElement) {
  return new Promise<void>((resolve) => {
    scroller.addEventListener("scrollend", () => resolve(), { capture: true, once: true });
    setTimeout(resolve, 3_000);
  });
}

/** A composer whose footer holds every control it can: model, mode, access and context meter. */
function makeFullFooterProps(threadId: ThreadId) {
  const { props } = makeComposer(threadId);
  return {
    ...props,
    providerStatuses: props.providerStatuses.map((provider) => ({
      ...provider,
      models: [{ slug: "example", name: "Example", isCustom: false, capabilities: null }],
    })),
    activeThreadActivities: [
      {
        kind: "context-window.updated",
        payload: { usedTokens: 50_000, maxTokens: 200_000 },
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ],
  } as unknown as ChatComposerProps;
}

// The new-thread page scrolls around its composer, on tablets and landscape phones too. A 240px pane
// is too narrow for the controls, so there the row has to keep sliding sideways.
it.each([
  { viewport: 820, pane: 820, slides: false },
  { viewport: 1024, pane: 1024, slides: false },
  { viewport: 820, pane: 240, slides: true },
])(
  "scrolls the page, not the footer controls, when swiped up or down in a $pane px pane",
  async ({ viewport, pane, slides }) => {
    const props = makeFullFooterProps(ThreadId.make("touch-footer"));
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await setTouchEmulation(true);
      await page.viewport(viewport, 640);
      await act(async () =>
        root.render(
          <div data-page className="h-160 overflow-y-auto overscroll-contain bg-background">
            <div className="h-150" />
            <div className="mx-auto" style={{ width: pane }}>
              <ChatComposer {...props} />
            </div>
            <div className="h-150" />
          </div>,
        ),
      );
      const scrollPage = host.querySelector<HTMLElement>("[data-page]")!;
      const model = host.querySelector<HTMLElement>('[aria-label^="Choose model"]')!;
      const strip = model.parentElement!;
      // The controls only outgrow their row with the enlarged touch areas a coarse pointer gets.
      expect(matchMedia("(pointer: coarse)").matches).toBe(true);
      expect(strip.querySelector('[aria-label^="Runtime mode"]') === null).toBe(slides);
      let travel = 0;
      strip.addEventListener("scroll", () => {
        travel = Math.max(travel, strip.scrollTop);
      });
      const pointer = await createPointer();

      /** Drags one finger from the model picker and reports how far the row and the page moved. */
      async function swipe({ x, y }: Point) {
        const pageStart = 300;
        const positioned = scrollRest(scrollPage);
        strip.scrollTo(0, 0);
        scrollPage.scrollTop = pageStart;
        await positioned;
        expect([strip.scrollLeft, strip.scrollTop, scrollPage.scrollTop]).toEqual([
          0,
          0,
          pageStart,
        ]);
        travel = 0;
        const start = centerOf(model);
        const steps = 12;
        const finished = scrollRest(scrollPage);
        await pointer.touch("touchStart", [start]);
        for (let step = 1; step <= steps; step += 1) {
          await pointer.touch("touchMove", [
            { x: start.x + (x * step) / steps, y: start.y + (y * step) / steps },
          ]);
          await settle(16);
        }
        await pointer.touch("touchEnd", []);
        await finished;
        return { travel, sideways: strip.scrollLeft, page: scrollPage.scrollTop - pageStart };
      }

      const up = await swipe({ x: 0, y: -120 });
      const down = await swipe({ x: 0, y: 120 });
      const sideways = await swipe({ x: -120, y: 0 });
      const measured = JSON.stringify({ up, down, sideways });
      expect([up.travel, down.travel, sideways.travel], measured).toEqual([0, 0, 0]);
      expect(up.page, measured).toBeGreaterThan(60);
      expect(down.page, measured).toBeLessThan(-60);
      expect(sideways.sideways > 0, measured).toBe(slides);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      await setTouchEmulation(false);
      vi.unstubAllGlobals();
    }
  },
);
