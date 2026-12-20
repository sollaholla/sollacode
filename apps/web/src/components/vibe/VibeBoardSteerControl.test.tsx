// @vitest-environment happy-dom

import {
  EnvironmentId,
  IsoDateTime,
  ThreadId,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_STEER_THREAD_ID_PREFIX,
  type VibeBoardSteeringState,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    readonly to?: string;
    readonly params?: Record<string, string>;
    readonly children?: ReactNode;
    readonly [key: string]: unknown;
  }) => {
    const href =
      to === "/$environmentId/$threadId" && params?.environmentId && params?.threadId
        ? `/${encodeURIComponent(params.environmentId)}/${encodeURIComponent(params.threadId)}`
        : (to ?? "#");
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

import {
  resolveEffectiveBoardSteering,
  VibeBoardSteerDialog,
  VibeBoardSteeringChatLink,
  VibeBoardSteeringStrip,
  type VibeBoardSteerHandler,
  type VibeBoardSteerOutcome,
} from "./VibeBoardSteerControl";

const ENV_ID = EnvironmentId.make("env-local");
const STEER_THREAD_ID = ThreadId.make(`${VIBE_STEER_THREAD_ID_PREFIX}proj-1:run1`);
const NOW_MS = Date.parse("2026-12-15T10:05:00.000Z");

function makeSteering(overrides: Partial<VibeBoardSteeringState> = {}): VibeBoardSteeringState {
  return {
    active: true,
    threadId: STEER_THREAD_ID,
    startedAt: IsoDateTime.make("2026-12-15T10:00:00.000Z"),
    promptSummary: "Clean up outdated tickets",
    ...overrides,
  };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
    textarea,
    value,
  );
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function makePngFile(name: string, content = "png-bytes"): File {
  return new File([content], name, { type: "image/png" });
}

function dispatchImagePaste(target: HTMLElement, files: ReadonlyArray<File>): Event {
  const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteEvent, "clipboardData", {
    value: {
      files,
      items: files.map((file) => ({
        kind: "file",
        type: file.type,
        getAsFile: () => file,
      })),
    },
  });
  target.dispatchEvent(pasteEvent);
  return pasteEvent;
}

async function waitForCondition(predicate: () => boolean, maxTicks = 80) {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof Element.prototype.getAnimations !== "function") {
    Element.prototype.getAnimations = () => [];
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
});

describe("resolveEffectiveBoardSteering", () => {
  it("returns null when snapshot has no steering state", () => {
    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: null,
        threadShell: null,
        nowMs: NOW_MS,
      }),
    ).toBeNull();
  });

  it("clears active status when thread shell reports completion, error, stop, or archive", () => {
    const active = makeSteering({ active: true });
    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: active,
        threadShell: {
          archivedAt: null,
          session: { status: "ready", activeTurnId: null },
          latestTurn: { state: "completed", completedAt: "2026-12-15T10:01:00.000Z" },
          pendingWork: null,
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(false);

    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: active,
        threadShell: {
          archivedAt: null,
          session: { status: "error", activeTurnId: null },
          latestTurn: null,
          pendingWork: null,
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(false);

    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: active,
        threadShell: {
          archivedAt: null,
          session: { status: "stopped", activeTurnId: "stale-turn" },
          latestTurn: {
            state: "running",
            startedAt: "2026-12-15T10:00:00.000Z",
            completedAt: null,
          },
          pendingWork: null,
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(false);

    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: active,
        threadShell: {
          archivedAt: null,
          session: { status: "interrupted", activeTurnId: null },
          latestTurn: null,
          pendingWork: null,
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(false);

    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: makeSteering({ active: false }),
        threadShell: {
          archivedAt: null,
          session: { status: "ready", activeTurnId: null },
          latestTurn: { state: "completed", completedAt: "2026-12-15T10:01:00.000Z" },
          pendingWork: null,
          backgroundTasks: {
            count: 1,
            startedAt: "2026-12-15T10:04:00.000Z",
            lastActivityAt: "2026-12-15T10:04:50.000Z",
          },
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(true);

    expect(
      resolveEffectiveBoardSteering({
        snapshotSteering: active,
        threadShell: {
          archivedAt: "2026-12-15T10:02:00.000Z",
          session: { status: "running", activeTurnId: "turn-1" },
          latestTurn: { state: "running" },
          pendingWork: null,
        },
        nowMs: NOW_MS,
      })?.active,
    ).toBe(false);
  });

  it("reactivates Steering status when a follow-up turn runs in the steering chat", () => {
    const idle = makeSteering({ active: false });
    const resolved = resolveEffectiveBoardSteering({
      snapshotSteering: idle,
      threadShell: {
        archivedAt: null,
        session: { status: "running", activeTurnId: "turn-2" },
        latestTurn: { state: "running", startedAt: "2026-12-15T10:04:50.000Z", completedAt: null },
        pendingWork: null,
      },
      nowMs: NOW_MS,
    });
    expect(resolved?.active).toBe(true);
    expect(resolved?.threadId).toBe(STEER_THREAD_ID);
  });
});

describe("VibeBoardSteeringStrip & VibeBoardSteeringChatLink", () => {
  it("shows Steering status, prompt summary, clickable steering chat link, and Stop while active, then clears cleanly when inactive", async () => {
    const onStop = vi.fn();
    await act(async () => {
      root!.render(
        <div>
          <VibeBoardSteeringStrip
            environmentId={ENV_ID}
            steering={makeSteering({ active: true })}
            onStop={onStop}
          />
          <VibeBoardSteeringChatLink
            environmentId={ENV_ID}
            steering={makeSteering({ active: true })}
          />
        </div>,
      );
    });

    const status = container!.querySelector<HTMLElement>(
      '[data-testid="vibe-board-steering-status"]',
    );
    expect(status?.textContent).toBe("Steering");
    expect(status?.getAttribute("role")).toBe("status");
    expect(container!.textContent).toContain("Clean up outdated tickets");

    const link = container!.querySelector<HTMLAnchorElement>(
      '[data-testid="vibe-board-steering-chat-link"]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(STEER_THREAD_ID)}`,
    );

    const stopBtn = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop board steering"]',
    )!;
    expect(stopBtn.className).toContain("h-6");
    expect(stopBtn.className).toContain("text-[11px]");
    expect(stopBtn.className).toContain("sm:text-[11px]");
    expect(stopBtn.className).not.toMatch(/\bsm:text-sm\b/);
    expect(link!.className).toContain("h-6");
    expect(link!.className).toContain("text-[11px]");
    expect(link!.className).toContain("leading-none");
    await act(async () => {
      stopBtn.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);

    // Once inactive, Steering status strip clears while standalone follow-up link remains reachable.
    await act(async () => {
      root!.render(
        <div>
          <VibeBoardSteeringStrip
            environmentId={ENV_ID}
            steering={makeSteering({ active: false })}
            onStop={onStop}
          />
          <VibeBoardSteeringChatLink
            environmentId={ENV_ID}
            steering={makeSteering({ active: false })}
          />
        </div>,
      );
    });

    expect(container!.querySelector('[data-testid="vibe-board-steering-status"]')).toBeNull();
    expect(container!.querySelector('[data-testid="vibe-board-steering-strip"]')).toBeNull();
    const followUpLink = container!.querySelector<HTMLAnchorElement>(
      '[data-testid="vibe-board-steering-chat-link"]',
    );
    expect(followUpLink).not.toBeNull();
    expect(followUpLink!.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(STEER_THREAD_ID)}`,
    );
    expect(followUpLink!.className).toContain("h-7");
    expect(followUpLink!.className).toContain("rounded-[10px]");
    expect(followUpLink!.className).toContain("border-[var(--line-strong)]");
  });
});

describe("VibeBoardSteerDialog", () => {
  it("submits a prompt, preserves draft on error, and exposes previous/active steering chat links", async () => {
    const onOpenChange = vi.fn();
    let nextOutcome: VibeBoardSteerOutcome = { ok: false, error: "Board model not configured." };
    const onSteer = vi.fn<VibeBoardSteerHandler>(async () => nextOutcome);

    await act(async () => {
      root!.render(
        <VibeBoardSteerDialog
          open
          onOpenChange={onOpenChange}
          environmentId={ENV_ID}
          projectTitle="Acme"
          steering={makeSteering({ active: false })}
          onSteer={onSteer}
        />,
      );
    });

    // Previous steering chat link is reachable inside the dialog for follow-ups
    const prevLink = document.querySelector<HTMLAnchorElement>(
      '[data-testid="vibe-board-steer-dialog-chat-link"]',
    );
    expect(prevLink).not.toBeNull();
    expect(prevLink!.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(STEER_THREAD_ID)}`,
    );

    const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.type === "submit",
    )!;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.querySelectorAll('svg[data-vibe-action-icon="steer"]')).toHaveLength(1);

    // Clicking a suggestion chip fills the textarea
    const chip = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("Clean up unneeded or outdated tickets"),
    )!;
    await act(async () => {
      chip.click();
    });
    expect(textarea.value).toBe("Clean up unneeded or outdated tickets");
    expect(submitBtn.disabled).toBe(false);

    // Error keeps draft text and displays alert
    await act(async () => {
      submitBtn.click();
    });
    expect(onSteer).toHaveBeenCalledWith("Clean up unneeded or outdated tickets");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Board model not configured.",
    );
    expect(textarea.value).toBe("Clean up unneeded or outdated tickets");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // Retry succeeds -> clears draft and closes dialog
    nextOutcome = { ok: true, steering: makeSteering({ active: true }) };
    await act(async () => {
      setTextareaValue(textarea, "Audit stale queued tickets");
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(onSteer).toHaveBeenLastCalledWith("Audit stale queued tickets");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // While active, dialog displays Steering status, Open steering chat link, and Stop steering
    const onStop = vi.fn();
    await act(async () => {
      root!.render(
        <VibeBoardSteerDialog
          open
          onOpenChange={onOpenChange}
          environmentId={ENV_ID}
          projectTitle="Acme"
          steering={makeSteering({ active: true })}
          onStop={onStop}
          onSteer={onSteer}
        />,
      );
    });
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Steering");
    const activeLink = document.querySelector<HTMLAnchorElement>(
      '[data-testid="vibe-board-steer-dialog-chat-link"]',
    );
    expect(activeLink?.getAttribute("href")).toBe(
      `/${encodeURIComponent(ENV_ID)}/${encodeURIComponent(STEER_THREAD_ID)}`,
    );
    const stopBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("Stop steering"),
    )!;
    await act(async () => {
      stopBtn.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("supports pasting, previewing, removing, max-count validation, and submitting images with object URL cleanup", async () => {
    const createdUrls: Array<string> = [];
    const revokedUrls: Array<string> = [];
    const createObjectURLSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:board-steer-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURLSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url);
    });

    try {
      const onOpenChange = vi.fn();
      let nextOutcome: VibeBoardSteerOutcome = { ok: false, error: "Temporary board error." };
      const onSteer = vi.fn<VibeBoardSteerHandler>(async () => nextOutcome);

      await act(async () => {
        root!.render(
          <VibeBoardSteerDialog
            open
            onOpenChange={onOpenChange}
            environmentId={ENV_ID}
            projectTitle="Acme"
            steering={null}
            onSteer={onSteer}
          />,
        );
      });

      const textarea = document.querySelector<HTMLTextAreaElement>("textarea")!;
      const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
        (btn) => btn.type === "submit",
      )!;
      expect(submitBtn.disabled).toBe(true);

      // Plain text paste is not intercepted.
      let textPaste!: Event;
      await act(async () => {
        textPaste = dispatchImagePaste(textarea, []);
      });
      expect(textPaste.defaultPrevented).toBe(false);

      // Pasting two screenshots prevents default (no junk text) and shows compact thumbnail chips.
      let imagePaste!: Event;
      await act(async () => {
        imagePaste = dispatchImagePaste(textarea, [
          makePngFile("layout-bug.png"),
          makePngFile("mobile-view.png"),
        ]);
      });
      await waitForCondition(
        () => document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]').length === 2,
      );
      expect(imagePaste.defaultPrevented).toBe(true);
      expect(textarea.value).toBe("");
      expect(submitBtn.disabled).toBe(false);

      const chips = document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]');
      expect(chips).toHaveLength(2);
      const firstImg = chips[0]!.querySelector("img")!;
      expect(firstImg.getAttribute("src")).toBe("blob:board-steer-1");
      expect(firstImg.getAttribute("alt")).toBe("layout-bug.png");
      expect(document.querySelector('[data-slot="vibe-steer-attachment-count"]')?.textContent).toBe(
        `2/${VIBE_MAX_ITEM_ATTACHMENTS}`,
      );

      // Removing an attached image removes the chip and revokes its object URL immediately.
      const removeFirst = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove layout-bug.png"]',
      )!;
      expect(removeFirst.className).not.toMatch(/\b(?:min-h-11|h-11|min-w-11|size-11)\b/);
      await act(async () => {
        removeFirst.click();
      });
      expect(document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(1);
      expect(revokedUrls).toEqual(["blob:board-steer-1"]);

      // Enforcing max attachment count caps at VIBE_MAX_ITEM_ATTACHMENTS with inline alert error.
      const overflowFiles = Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS }, (_, i) =>
        makePngFile(`batch-${i + 1}.png`),
      );
      await act(async () => {
        dispatchImagePaste(textarea, overflowFiles);
      });
      await waitForCondition(
        () =>
          document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]').length ===
            VIBE_MAX_ITEM_ATTACHMENTS && document.querySelector('[role="alert"]') !== null,
      );
      expect(document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(
        VIBE_MAX_ITEM_ATTACHMENTS,
      );
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        `At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments`,
      );

      // Failed submit preserves draft and pending attachments without revoking object URLs.
      const revokedCountBeforeError = revokedUrls.length;
      await act(async () => {
        setTextareaValue(textarea, "Triage these screenshots");
      });
      await act(async () => {
        submitBtn.click();
      });
      expect(onSteer).toHaveBeenCalledTimes(1);
      expect(onSteer.mock.calls[0]?.[0]).toBe("Triage these screenshots");
      expect(onSteer.mock.calls[0]?.[1]).toHaveLength(VIBE_MAX_ITEM_ATTACHMENTS);
      expect(document.querySelector('[role="alert"]')?.textContent).toBe("Temporary board error.");
      expect(document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(
        VIBE_MAX_ITEM_ATTACHMENTS,
      );
      expect(revokedUrls.length).toBe(revokedCountBeforeError);

      // Successful submit clears pending attachments, revokes all remaining object URLs, and closes dialog.
      nextOutcome = { ok: true, steering: makeSteering({ active: true }) };
      await act(async () => {
        submitBtn.click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(document.querySelectorAll('[data-slot="vibe-steer-attachment-chip"]')).toHaveLength(0);
      expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
    } finally {
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    }
  });
});
