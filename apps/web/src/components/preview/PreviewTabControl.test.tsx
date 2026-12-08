// @vitest-environment happy-dom
import { formatPreviewControlAge } from "@t3tools/client-runtime/preview/tab-control";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  PreviewAgentControlCover,
  PreviewControlChip,
  PreviewControlOwner,
  PreviewTakeOverConfirm,
  previewControlChipState,
} from "./PreviewTabControl";

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: (props: {
    params: { environmentId: string; threadId: string };
    children: ReactNode;
    "aria-label": string;
  }) => (
    <a
      href={`/${props.params.environmentId}/${props.params.threadId}`}
      aria-label={props["aria-label"]}
    >
      {props.children}
    </a>
  ),
}));

vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useThreadTitle: () => "Studio draft",
}));

vi.mock("~/agentCall/agentCallData", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/agentCall/agentCallData")>()),
  useEnvironmentAgents: () => [
    { threadId: "agent-chat", vmAgentId: "fixture-agent", status: "running" },
  ],
}));

vi.mock("~/hooks/useNowMinute", () => ({
  useNowMinuteValue: (select: (minute: string) => unknown) => select("2026-10-01T00:05"),
}));

describe("previewControlChipState", () => {
  it("offers the take-over only where the page is covered", () => {
    expect(previewControlChipState({ view: "agent", driver: "agent", covered: true })).toEqual({
      kind: "agent",
      canTakeOver: true,
    });
    expect(previewControlChipState({ view: "agent", driver: "none", covered: true })).toEqual({
      kind: "agent",
      canTakeOver: true,
    });
    expect(previewControlChipState({ view: "none", driver: "agent", covered: false })).toBeNull();
  });

  it("puts the person's hold ahead of what the desktop reports", () => {
    expect(
      previewControlChipState({ view: "user", driver: "waiting-for-user", covered: false }),
    ).toEqual({ kind: "user" });
    expect(
      previewControlChipState({ view: "agent", driver: "waiting-for-user", covered: true }),
    ).toEqual({ kind: "agent", canTakeOver: true });
    expect(
      previewControlChipState({ view: "none", driver: "waiting-for-user", covered: false }),
    ).toEqual({ kind: "waiting" });
  });

  it("says nothing on a tab nobody controls", () => {
    expect(previewControlChipState({ view: "none", driver: "none", covered: false })).toBeNull();
    expect(previewControlChipState({ view: "none", driver: "human", covered: false })).toEqual({
      kind: "human",
    });
  });
});

describe("PreviewControlChip", () => {
  it("labels the start in elapsed minutes or hours", () => {
    const start = "2026-10-01T00:00:00.000Z";
    const ms = Date.parse(start);
    expect(formatPreviewControlAge(undefined, ms)).toBeNull();
    expect(formatPreviewControlAge(start, ms)).toBe("just now");
    expect(formatPreviewControlAge(start, ms + 5 * 60_000)).toBe("5 min ago");
    expect(formatPreviewControlAge(start, ms + 5 * 3_600_000)).toBe("5 hours ago");
  });

  it("links to the controlling chat with the reply avatar and its control age", () => {
    const browserThread = {
      environmentId: EnvironmentId.make("studio"),
      threadId: ThreadId.make("browser-chat"),
    };
    const renderOwner = (controllingThreadId: string) =>
      renderToStaticMarkup(
        <PreviewControlOwner
          browserThread={browserThread}
          controllingThreadId={controllingThreadId}
          startedAt="2026-10-01T00:00:00.000Z"
        />,
      );

    const regular = renderOwner("side-chat");
    expect(regular).toContain('href="/studio/side-chat"');
    expect(regular).toContain(
      'aria-label="Open controlling chat Studio draft, took control 5 min ago"',
    );
    expect(regular).toContain(">S</span>");
    expect(renderOwner("agent-chat")).toContain('data-agent-avatar="fixture-agent"');
  });

  it("sits at the bottom of the page with the take-over or the give-back", () => {
    const agent = renderToStaticMarkup(
      <PreviewControlChip state={{ kind: "agent", canTakeOver: true }} onGiveBack={() => {}} />,
    );
    expect(agent).toContain("bottom-4");
    expect(agent).toContain("Agent controlling");
    expect(agent).toContain("Click to take over");

    const user = renderToStaticMarkup(
      <PreviewControlChip state={{ kind: "user" }} onGiveBack={() => {}} />,
    );
    expect(user).toContain("bottom-4");
    expect(user).toContain("You&#x27;re in control");
    expect(user).toContain("Give back");

    const waiting = renderToStaticMarkup(
      <PreviewControlChip state={{ kind: "waiting" }} onGiveBack={() => {}} />,
    );
    expect(waiting).toContain("text-amber-800");
  });
});

describe("taking a tab over from an agent", () => {
  it("covers the page with a native focusable button without asking anything until clicked", () => {
    const cover = renderToStaticMarkup(<PreviewAgentControlCover onTakeOver={() => {}} />);
    expect(cover).toContain("<button");
    expect(cover).toContain("data-preview-agent-control-cover");
    expect(cover).toContain("focus-visible:ring-2");
    expect(cover).not.toContain('role="button"');
    expect(cover).not.toContain("alertdialog");
  });

  it("asks before the tab changes hands in an accessible modal alertdialog", () => {
    const question = renderToStaticMarkup(
      <PreviewTakeOverConfirm onCancel={() => {}} onConfirm={() => {}} />,
    );
    expect(question).toContain('role="alertdialog"');
    expect(question).toContain('aria-modal="true"');
    expect(question).toContain("Take over this tab?");
    expect(question).toContain("It waits while you have the tab");
    expect(question).toContain("Cancel");
    expect(question).toContain(">Take over<");
  });

  it("keeps pointer-events-auto inside a pointer-events-none parent, isolates #root, handles capture-phase Escape, and restores trigger focus under StrictMode", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    const bgRegion = document.createElement("section");
    const triggerBtn = document.createElement("button");
    triggerBtn.textContent = "Take over trigger";
    bgRegion.append(triggerBtn);
    const chipWrapper = document.createElement("div");
    chipWrapper.className = "pointer-events-none";
    appRoot.append(bgRegion, chipWrapper);
    document.body.append(appRoot);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "alertdialog") {
          return {
            width: 320,
            height: 160,
            top: 0,
            left: 0,
            bottom: 160,
            right: 320,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    const root = createRoot(chipWrapper);
    const onCancel = vi.fn();
    const outerEscapeSpy = vi.fn();
    document.addEventListener("keydown", outerEscapeSpy);

    try {
      triggerBtn.focus();
      await act(async () => {
        root.render(
          <StrictMode>
            <PreviewTakeOverConfirm inline onCancel={onCancel} onConfirm={vi.fn()} />
          </StrictMode>,
        );
      });

      const wrapper = chipWrapper.firstElementChild as HTMLElement;
      const dialog = chipWrapper.querySelector<HTMLElement>('[role="alertdialog"]')!;
      expect(wrapper.className).toContain("pointer-events-auto");
      expect(bgRegion.inert).toBe(true);
      expect(dialog.contains(document.activeElement)).toBe(true);

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(outerEscapeSpy).not.toHaveBeenCalled();

      await act(async () => root.unmount());
      expect(bgRegion.inert).toBe(false);
      expect(document.activeElement).toBe(triggerBtn);
    } finally {
      document.removeEventListener("keydown", outerEscapeSpy);
      rectSpy.mockRestore();
      appRoot.remove();
      vi.unstubAllGlobals();
    }
  });
});
