// @vitest-environment happy-dom

import type {
  AssetResource,
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
  VibeItemImage,
  VibeNote,
  VibeNoteId,
  VibeReview,
  VibeReviewId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  itemImagesAtom: { _tag: "vibe-item-images" },
  itemImages: [] as ReadonlyArray<VibeItemImage>,
  assetUrls: new Map<string, string>(),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" })),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.itemImagesAtom) {
        return AsyncResult.success({ images: fixture.itemImages });
      }
      return actual.useAtomValue(atom as never);
    },
  };
});

vi.mock("../../assets/assetUrls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../assets/assetUrls")>();
  const resolveMockUrl = (resource: AssetResource): string | null =>
    resource._tag === "attachment" ? (fixture.assetUrls.get(resource.attachmentId) ?? null) : null;
  return {
    ...actual,
    useAssetUrl: (_environmentId: EnvironmentId, resource: AssetResource) =>
      resolveMockUrl(resource),
    useAssetUrlState: (_environmentId: EnvironmentId, resource: AssetResource) => {
      const url = resolveMockUrl(resource);
      return url
        ? {
            _tag: "Success" as const,
            url,
            expiresAt: Date.now() + 60_000,
            baseUrl: "https://example.test",
          }
        : { _tag: "Loading" as const };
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
    updateItem: { _tag: "updateItem" },
    moveItem: { _tag: "moveItem" },
    deleteItem: { _tag: "deleteItem" },
    retryItem: { _tag: "retryItem" },
    requeueItem: { _tag: "requeueItem" },
    startItem: { _tag: "startItem" },
    acceptItem: { _tag: "acceptItem" },
    shipRelease: { _tag: "shipRelease" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    autoTag: { _tag: "autoTag" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.noopCommand,
}));

import { TooltipProvider } from "../ui/tooltip";
import { stripMarkdownPreview } from "./VibeBoardPage";
import { VibeItemDetailPanel } from "./VibeItemDetailPanel";

const ENV_ID = "env-1" as EnvironmentId;
const PROJECT_ID = "proj-1" as ProjectId;
const ITEM_ID = "item-1" as VibeItemId;

function makeItem(overrides: Partial<VibeItem> = {}): VibeItem {
  return {
    itemId: ITEM_ID,
    projectId: PROJECT_ID,
    title: "Render Markdown in Activity feed",
    description: "### Brief\n\nRender **formatted** notes.",
    status: "reviewing",
    position: 0,
    workerThreadId: "thread-worker-1" as ThreadId,
    advisorThreadId: null,
    workspaceKind: "worktree",
    branch: "vibe/render-markdown",
    baseBranch: "main",
    worktreePath: "/Users/me/acme",
    reviewRound: 1,
    reviewRoundLimit: 6,
    submittedSummary: "Updated **Activity** cards with `ChatMarkdown`.",
    attention: null,
    mergedCommit: null,
    releaseApprovedAt: null,
    releaseThreadId: null,
    releaseDecision: null,
    releaseSummary: "### Release Audit\n\nReady to ship **cleanly**.",
    releaseVersion: "v1.2.3",
    mergePriority: false,
    itemType: null,
    priority: null,
    tags: [],
    attachments: [],
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:05:00.000Z",
    startedAt: "2026-12-10T10:00:30.000Z",
    completedAt: null,
    ...overrides,
  };
}

function makeNote(
  overrides: Omit<Partial<VibeNote>, "noteId"> & { readonly noteId: string; readonly text: string },
): VibeNote {
  return {
    itemId: ITEM_ID,
    kind: "progress",
    createdAt: "2026-12-10T10:01:00.000Z",
    ...overrides,
    noteId: overrides.noteId as VibeNoteId,
  };
}

function makeReview(): VibeReview {
  return {
    reviewId: "review-1" as VibeReviewId,
    itemId: ITEM_ID,
    round: 1,
    status: "passed",
    targetGrade: "A",
    reviewerThreadId: "thread-reviewer-1" as ThreadId,
    reviewedCommit: null,
    summary: "### Summary\n\nLooks **solid**.",
    grades: [
      {
        discipline: "Frontend",
        grade: "A",
        findings: "- Verified `ChatMarkdown` formatting",
      },
    ],
    createdAt: "2026-12-10T10:04:00.000Z",
    completedAt: "2026-12-10T10:05:00.000Z",
  };
}

async function renderPanel({
  item = makeItem(),
  notes = [],
  reviews = [],
  onClose = () => {},
}: {
  readonly item?: VibeItem;
  readonly notes?: ReadonlyArray<VibeNote>;
  readonly reviews?: ReadonlyArray<VibeReview>;
  readonly onClose?: () => void;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const renderWith = async (next: {
    readonly item?: VibeItem;
    readonly notes?: ReadonlyArray<VibeNote>;
    readonly reviews?: ReadonlyArray<VibeReview>;
  }) => {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <VibeItemDetailPanel
            environmentId={ENV_ID}
            workspaceRoot="/Users/me/acme"
            item={next.item ?? item}
            notes={next.notes ?? notes}
            reviews={next.reviews ?? reviews}
            onClose={onClose}
          />
        </TooltipProvider>,
      );
    });
  };
  await renderWith({ item, notes, reviews });
  return {
    container,
    rerender: renderWith,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function findActivitySection(container: HTMLElement): HTMLElement {
  const heading = Array.from(container.querySelectorAll("h3")).find((node) =>
    node.textContent?.trim().startsWith("Activity ("),
  );
  const section = heading?.closest("section");
  if (!section) {
    throw new Error("Could not find Activity section");
  }
  return section;
}

describe("VibeItemDetailPanel Activity Markdown rendering", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders headings (at h4+ under h3 sections), emphasis, nested lists, inline code, code blocks, links, file:// links, tables, hr, and details", async () => {
    const markdownNote = makeNote({
      noteId: "note-md",
      kind: "system",
      text: [
        "Reviewer summary: Submitted via `vibe_submit_review` for commit `abc1234`.",
        "",
        "### Grades & Key Findings",
        "",
        "- **Programming — A-** with *clean* structure",
        "  - Nested detail pointing to [Panel.tsx](file:///Users/me/acme/src/Panel.tsx)",
        "- Checked [Example Report](https://example.com/reports/2026/12/10/very-long-segment-that-must-wrap-cleanly)",
        "",
        "---",
        "",
        "| Area | Grade |",
        "| --- | --- |",
        "| UI | A |",
        "",
        "<details><summary>Inspect details</summary>",
        "",
        "Collapsed body content.",
        "</details>",
        "",
        "```ts",
        "const ok = true;",
        "```",
      ].join("\n"),
    });

    const { container, unmount } = await renderPanel({ notes: [markdownNote] });
    try {
      const activitySection = findActivitySection(container);
      const markdownRoot = activitySection.querySelector<HTMLElement>(".chat-markdown");
      expect(markdownRoot).not.toBeNull();
      expect(markdownRoot?.className).toContain("chat-markdown-compact");

      // Heading inside <h3>Activity</h3> must render at <h4> (not <h2>/<h3>) while keeping data-md-heading="3".
      const heading = activitySection.querySelector<HTMLElement>("h4[data-md-heading='3']");
      expect(heading?.textContent).toBe("Grades & Key Findings");
      expect(activitySection.querySelector(".chat-markdown h2")).toBeNull();
      expect(activitySection.querySelector(".chat-markdown h3")).toBeNull();

      expect(activitySection.querySelector("strong")?.textContent).toBe("Programming — A-");
      expect(activitySection.querySelector("em")?.textContent).toBe("clean");

      // Nested bullet lists render inside ul > li > ul > li.
      expect(activitySection.querySelectorAll("ul > li").length).toBeGreaterThanOrEqual(3);
      expect(activitySection.querySelector("ul ul > li")).not.toBeNull();

      // Inline code & file link chip
      const inlineCodes = Array.from(activitySection.querySelectorAll(":not(pre) > code")).map(
        (node) => node.textContent,
      );
      expect(inlineCodes).toEqual(["vibe_submit_review", "abc1234"]);
      expect(activitySection.querySelector("a.chat-markdown-file-link")).not.toBeNull();

      // External link, hr, table, details (rehype-raw loads lazily), and fenced code block
      const link = activitySection.querySelector<HTMLAnchorElement>(
        "a[href^='https://example.com/']",
      );
      expect(link?.textContent).toContain("Example Report");
      expect(activitySection.querySelector("hr")).not.toBeNull();
      expect(activitySection.querySelector("table")).not.toBeNull();
      await vi.waitFor(() => {
        expect(activitySection.querySelector("[data-markdown-details-summary]")).not.toBeNull();
      });
      expect(activitySection.querySelector("pre code")?.textContent).toContain("const ok = true;");

      // Raw Markdown tokens should be parsed, not printed literally.
      expect(activitySection.textContent).not.toContain("### Grades");
      expect(activitySection.textContent).not.toContain("**Programming");
    } finally {
      await unmount();
    }
  });

  it("preserves line breaks in plain-text Activity notes", async () => {
    const plainNote = makeNote({
      noteId: "note-plain",
      kind: "progress",
      text: "First line of progress\nSecond line of progress",
    });

    const { container, unmount } = await renderPanel({ notes: [plainNote] });
    try {
      const activitySection = findActivitySection(container);
      const paragraph = activitySection.querySelector(".chat-markdown p");
      expect(paragraph).not.toBeNull();
      expect(paragraph?.querySelectorAll("br").length).toBe(1);
      expect(paragraph?.textContent).toContain("First line of progress");
      expect(paragraph?.textContent).toContain("Second line of progress");
    } finally {
      await unmount();
    }
  });

  it("uses semantic list markup, keyboard-scrollable container, and non-color differentiation for system vs progress notes", async () => {
    const notes = [
      makeNote({
        noteId: "note-1",
        kind: "system",
        text: "System note with `code`",
      }),
      makeNote({
        noteId: "note-2",
        kind: "progress",
        text: "Progress note with **bold** text",
      }),
    ];

    const { container, unmount } = await renderPanel({ notes });
    try {
      const activitySection = findActivitySection(container);
      const list = activitySection.querySelector<HTMLOListElement>("ol[aria-label='Activity']");
      expect(list).not.toBeNull();
      expect(list?.tabIndex).toBe(0);
      expect(list?.className).toContain("overflow-x-hidden");
      expect(list?.className).toContain("overflow-y-auto");
      expect(list?.className).toContain("min-w-0");

      const items = Array.from(list?.querySelectorAll<HTMLLIElement>(":scope > li") ?? []);
      expect(items).toHaveLength(2);

      // Newest note (note-2, progress) renders first without System badge.
      expect(items[0]?.getAttribute("aria-label")).toBe("Progress note");
      expect(items[0]?.textContent).toContain("Progress note with bold text");
      expect(items[0]?.textContent).not.toContain("System");
      expect(items[0]?.className).toContain("min-w-0");
      expect(items[0]?.className).toContain("shrink-0");
      expect(items[0]?.className).toContain("bg-background/80");
      expect(items[0]?.className).toContain("text-foreground");
      const progressMarkdown = items[0]?.querySelector<HTMLElement>(".chat-markdown");
      expect(progressMarkdown?.className).toContain("chat-markdown-compact");
      expect(progressMarkdown?.className).toContain("text-foreground");

      // Older note (note-1, system) renders second with explicit System badge.
      expect(items[1]?.getAttribute("aria-label")).toBe("System note");
      expect(items[1]?.textContent).toContain("System");
      expect(items[1]?.textContent).toContain("System note with code");
      expect(items[1]?.className).toContain("min-w-0");
      expect(items[1]?.className).toContain("shrink-0");
      expect(items[1]?.className).toContain("bg-muted/30");
      expect(items[1]?.className).toContain("text-muted-foreground");
      const systemMarkdown = items[1]?.querySelector<HTMLElement>(".chat-markdown");
      expect(systemMarkdown?.className).toContain("chat-markdown-compact");
      expect(systemMarkdown?.className).toContain("text-muted-foreground");
    } finally {
      await unmount();
    }
  });

  it("paginates long Activity feeds and loads older notes on demand", async () => {
    const notes = Array.from({ length: 14 }, (_, index) =>
      makeNote({
        noteId: `note-${index + 1}`,
        text: `Progress step ${index + 1}`,
      }),
    );

    const { container, unmount } = await renderPanel({ notes });
    try {
      const activitySection = findActivitySection(container);
      expect(activitySection.textContent).toContain("Showing 10 of 14");
      expect(activitySection.querySelectorAll(".chat-markdown")).toHaveLength(10);

      const loadOlderButton = Array.from(activitySection.querySelectorAll("button")).find((btn) =>
        btn.textContent?.includes("Load older (4 remaining)"),
      );
      expect(loadOlderButton).not.toBeUndefined();

      await act(async () => {
        loadOlderButton?.click();
      });

      expect(activitySection.textContent).toContain("Showing 14 of 14");
      expect(activitySection.querySelectorAll(".chat-markdown")).toHaveLength(14);
    } finally {
      await unmount();
    }
  });

  it("uses compact Markdown styling and h4+ headings across all sibling detail-panel sections including Release summary", async () => {
    const { container, unmount } = await renderPanel({
      notes: [makeNote({ noteId: "note-1", text: "Done" })],
      reviews: [makeReview()],
    });
    try {
      const markdownRoots = Array.from(container.querySelectorAll<HTMLElement>(".chat-markdown"));
      // Brief, Builder summary, Release summary, Review summary, Review findings, Activity note = 6 surfaces
      expect(markdownRoots).toHaveLength(6);
      for (const root of markdownRoots) {
        expect(root.className).toContain("chat-markdown-compact");
        expect(root.querySelector("h2, h3")).toBeNull();
      }
      expect(container.textContent).toContain("Release Audit");
    } finally {
      await unmount();
    }
  });

  it("uploads a single attachment when pasting a screenshot exposed via both files and items and ignores duplicate concurrent pastes", async () => {
    fixture.noopCommand.mockClear();
    let resolveUpdate: ((value: { readonly _tag: "Success" }) => void) | null = null;
    fixture.noopCommand.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const { container, unmount } = await renderPanel({
      item: makeItem({ status: "queued" }),
    });
    try {
      const panel = container.querySelector<HTMLElement>('aside[aria-label="Item details"]');
      expect(panel).not.toBeNull();

      // Plain text paste passes through without preventDefault or upload.
      const textPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(textPaste, "clipboardData", {
        value: {
          files: [],
          items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
        },
      });
      await act(async () => {
        panel!.dispatchEvent(textPaste);
      });
      expect(textPaste.defaultPrevented).toBe(false);
      expect(fixture.noopCommand).not.toHaveBeenCalled();

      const fileFromFiles = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_000,
      });
      const fileFromItems = new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", {
        type: "image/png",
        lastModified: 1_700_000_000_020,
      });

      const makePasteEvent = () => {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", {
          value: {
            files: [fileFromFiles],
            items: [{ kind: "file", type: "image/png", getAsFile: () => fileFromItems }],
          },
        });
        return event;
      };

      const outerPasteSpy = vi.fn();
      document.body.addEventListener("paste", outerPasteSpy);
      try {
        const firstPaste = makePasteEvent();
        const duplicatePaste = makePasteEvent();

        await act(async () => {
          panel!.dispatchEvent(firstPaste);
          // Second paste fires before React commits uploadingAttachments state.
          panel!.dispatchEvent(duplicatePaste);
        });

        await vi.waitFor(() => {
          expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
        });

        expect(firstPaste.defaultPrevented).toBe(true);
        expect(outerPasteSpy).not.toHaveBeenCalled();
        const callArgs = fixture.noopCommand.mock.calls[0]?.[0] as {
          readonly input: { readonly addAttachments?: ReadonlyArray<{ readonly name: string }> };
        };
        expect(callArgs.input.addAttachments).toHaveLength(1);
        expect(callArgs.input.addAttachments?.[0]?.name).toBe("screenshot.png");

        await act(async () => {
          resolveUpdate?.({ _tag: "Success" });
        });

        // Already defaultPrevented paste events are ignored.
        const preventedEvent = makePasteEvent();
        preventedEvent.preventDefault();
        await act(async () => {
          panel!.dispatchEvent(preventedEvent);
        });
        expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
      } finally {
        document.body.removeEventListener("paste", outerPasteSpy);
      }
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });

  it("ignores paste and drop when item status is done, cancels non-image drops, catches FileReader errors, and isolates item switches", async () => {
    fixture.noopCommand.mockClear();
    const { container, rerender, unmount } = await renderPanel({
      item: makeItem({ status: "done" }),
    });
    try {
      const panel = container.querySelector<HTMLElement>('aside[aria-label="Item details"]');
      expect(panel).not.toBeNull();

      // Done items cannot edit attachments: paste and drop are ignored.
      const shot = new File([new Uint8Array([1, 2, 3])], "done.png", { type: "image/png" });
      const donePaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(donePaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      const doneDrop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(doneDrop, "dataTransfer", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(donePaste);
        panel!.dispatchEvent(doneDrop);
      });
      expect(donePaste.defaultPrevented).toBe(false);
      expect(doneDrop.defaultPrevented).toBe(false);
      expect(fixture.noopCommand).not.toHaveBeenCalled();

      // Switch to editable queued item.
      await rerender({ item: makeItem({ itemId: "item-a" as VibeItemId, status: "queued" }) });

      // Dropping a non-image file calls preventDefault + stopPropagation and surfaces an error.
      const outerDropSpy = vi.fn();
      document.body.addEventListener("drop", outerDropSpy);
      try {
        const textDrop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(textDrop, "dataTransfer", {
          value: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })], items: [] },
        });
        await act(async () => {
          panel!.dispatchEvent(textDrop);
        });
        expect(textDrop.defaultPrevented).toBe(true);
        expect(outerDropSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(container.textContent).toContain(
            "Only image attachments are supported right now.",
          );
        });
      } finally {
        document.body.removeEventListener("drop", outerDropSpy);
      }

      // FileReader rejection is caught cleanly and releases the upload lock.
      const originalFileReader = globalThis.FileReader;
      class FailingFileReader {
        error = new DOMException("Read aborted", "AbortError");
        result: string | null = null;
        private listeners = new Map<string, Array<() => void>>();
        addEventListener(type: string, listener: () => void) {
          const list = this.listeners.get(type) ?? [];
          list.push(listener);
          this.listeners.set(type, list);
        }
        readAsDataURL() {
          queueMicrotask(() => {
            for (const listener of this.listeners.get("error") ?? []) listener();
          });
        }
      }
      vi.stubGlobal("FileReader", FailingFileReader);
      try {
        const badPaste = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(badPaste, "clipboardData", {
          value: { files: [shot], items: [] },
        });
        await act(async () => {
          panel!.dispatchEvent(badPaste);
        });
        await vi.waitFor(() => {
          expect(container.textContent).toContain("Read aborted");
        });
      } finally {
        vi.stubGlobal("FileReader", originalFileReader);
      }

      // Switching items while Item A's upload is in-flight resets the lock and does not bleed errors onto Item B.
      let resolveItemA: ((value: { readonly _tag: "Failure" }) => void) | null = null;
      fixture.noopCommand.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveItemA = resolve;
          }),
      );
      const itemAPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(itemAPaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(itemAPaste);
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
      });

      // Switch to Item B before Item A's upload finishes.
      await rerender({
        item: makeItem({ itemId: "item-b" as VibeItemId, title: "Item B", status: "queued" }),
      });

      // Item A's failure must not bleed onto Item B.
      await act(async () => {
        resolveItemA?.({ _tag: "Failure" });
      });
      expect(container.textContent).not.toContain("Could not add attachment.");

      // Item B is not blocked by Item A's in-flight upload lock.
      fixture.noopCommand.mockImplementationOnce(async () => ({ _tag: "Success" }));
      const itemBPaste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(itemBPaste, "clipboardData", {
        value: { files: [shot], items: [] },
      });
      await act(async () => {
        panel!.dispatchEvent(itemBPaste);
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(2);
      });
      const itemBCall = fixture.noopCommand.mock.calls[1]?.[0] as {
        readonly input: { readonly itemId: string };
      };
      expect(itemBCall.input.itemId).toBe("item-b");
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });

  it("prevents concurrent attachment removal and recovers the lock when remove fails", async () => {
    fixture.noopCommand.mockClear();
    let rejectRemove: ((reason: Error) => void) | null = null;
    fixture.noopCommand.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRemove = reject;
        }),
    );

    const { container, unmount } = await renderPanel({
      item: makeItem({
        status: "queued",
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "first.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      }),
    });
    try {
      const removeButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove first.png"]',
      );
      expect(removeButton).not.toBeNull();

      // Two synchronous clicks only fire one remove request.
      await act(async () => {
        removeButton!.click();
        removeButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledTimes(1);

      // Even if updateItem rejects, try/finally releases the lock and surfaces an error.
      await act(async () => {
        rejectRemove?.(new Error("Network offline"));
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Network offline");
      });

      // Subsequent remove succeeds because the lock was released.
      fixture.noopCommand.mockImplementationOnce(async () => ({ _tag: "Success" }));
      await act(async () => {
        removeButton!.click();
      });
      await vi.waitFor(() => {
        expect(fixture.noopCommand).toHaveBeenCalledTimes(2);
      });
    } finally {
      fixture.noopCommand.mockReset();
      fixture.noopCommand.mockImplementation(async () => ({ _tag: "Success" }));
      await unmount();
    }
  });
});

describe("VibeItemDetailPanel image preview lightbox", () => {
  const originalMatchMedia = window.matchMedia;

  function mockViewport(matchesMobilePortrait: boolean) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: matchesMobilePortrait && query.includes("max-width: 639px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    });
  }

  function sizeElement(element: Element, width: number, height: number) {
    for (const [key, value] of Object.entries({
      offsetWidth: width,
      offsetHeight: height,
      clientWidth: width,
      clientHeight: height,
    })) {
      Object.defineProperty(element, key, { configurable: true, value });
    }
  }

  function dispatchPointer(
    target: Element,
    type: "pointerdown" | "pointermove" | "pointerup",
    pointerId: number,
    clientX: number,
    clientY: number,
    pointerType: "touch" | "mouse",
  ) {
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId,
        pointerType,
        clientX,
        clientY,
        button: 0,
      }),
    );
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    HTMLElement.prototype.setPointerCapture ??= () => {};
    fixture.itemImages = [];
    fixture.assetUrls.clear();
  });

  afterEach(() => {
    fixture.itemImages = [];
    fixture.assetUrls.clear();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("opens Attachments in a centered zoomable lightbox with progressive loading and clean dismissal on desktop", async () => {
    mockViewport(false);
    const loadingImages: Array<{ src: string; listeners: Map<string, () => void> }> = [];
    class FakeImage {
      readonly listeners = new Map<string, () => void>();
      src = "";
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
        if (type === "load") loadingImages.push(this);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const fullUrl = "https://example.test/api/assets/att-desktop/design.png";
    fixture.assetUrls.set("att-desktop", fullUrl);
    const onClose = vi.fn();

    const { container, unmount } = await renderPanel({
      item: makeItem({
        attachments: [
          {
            type: "image",
            id: "att-desktop",
            name: "design.png",
            mimeType: "image/png",
            sizeBytes: 1024,
          },
        ],
      }),
      onClose,
    });

    try {
      const tileImg = container.querySelector<HTMLImageElement>('img[alt="design.png"]')!;
      expect(tileImg).not.toBeNull();
      expect(tileImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=1`);

      // Tile finishing load registers the cached thumbnail for progressive display.
      await act(async () => {
        tileImg.dispatchEvent(new Event("load"));
      });

      const tileButton = tileImg.closest("button")!;
      await act(async () => {
        tileButton.click();
      });

      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      );
      expect(dialog).not.toBeNull();
      expect(dialog?.className).toContain("flex items-center justify-center");
      expect(dialog?.querySelector('[data-slot="dialog-popup"]')).toBeNull();

      // Progressive loading: cached tile thumbnail displays immediately while screen copy loads.
      const lightboxSurface = dialog!.querySelector<HTMLElement>("[data-zoomable-image]")!;
      const lightboxImg = lightboxSurface.querySelector<HTMLImageElement>("img")!;
      expect(lightboxImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=1`);
      expect(loadingImages.some((entry) => entry.src === `${fullUrl}?thumbnail=2048`)).toBe(true);

      await act(async () => {
        for (const entry of loadingImages) {
          if (entry.src === `${fullUrl}?thumbnail=2048`) entry.listeners.get("load")?.();
        }
      });
      expect(lightboxImg.getAttribute("src")).toBe(`${fullUrl}?thumbnail=2048`);

      // Desktop zoom and pan work without dismissing the lightbox.
      sizeElement(lightboxSurface, 800, 600);
      sizeElement(lightboxImg, 800, 450);

      const wheelZoomEvent = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -100,
      });
      Object.defineProperties(wheelZoomEvent, {
        ctrlKey: { value: true },
        clientX: { value: 400 },
        clientY: { value: 300 },
      });
      await act(async () => {
        lightboxSurface.dispatchEvent(wheelZoomEvent);
      });
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(lightboxImg.style.transform).toContain("scale(");
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).not.toBeNull();

      // Drag-panning while zoomed keeps the lightbox open and clamps pan cleanly.
      await act(async () => {
        dispatchPointer(lightboxSurface, "pointerdown", 1, 0, 0, "mouse");
        dispatchPointer(lightboxSurface, "pointermove", 1, 40, 20, "mouse");
        dispatchPointer(lightboxSurface, "pointerup", 1, 40, 20, "mouse");
      });
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).not.toBeNull();

      // Mouse click resets zoom back to fit.
      await act(async () => {
        dispatchPointer(lightboxSurface, "pointerdown", 1, 0, 0, "mouse");
        dispatchPointer(lightboxSurface, "pointerup", 1, 0, 0, "mouse");
      });
      expect(lightboxSurface.getAttribute("data-zoomable-image")).toBe("fit");
      expect(lightboxImg.style.transform).toBe("");

      // Escape dismisses only the lightbox and does not close the underlying detail panel.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Reopen and verify backdrop click dismissal.
      await act(async () => {
        tileButton.click();
      });
      const reopened = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      )!;
      const backdrop = reopened.querySelector<HTMLElement>('[aria-hidden="true"].cursor-zoom-out')!;
      await act(async () => {
        backdrop.click();
      });
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });

  it("opens Verification screenshots centered full-screen on mobile portrait with pinch/double-tap zoom, gallery navigation, and abort cleanup on close", async () => {
    mockViewport(true);
    const loadingImages: Array<{ src: string; listeners: Map<string, () => void> }> = [];
    class FakeImage {
      readonly listeners = new Map<string, () => void>();
      src = "";
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
        if (type === "load") loadingImages.push(this);
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const shot1Url = "https://example.test/api/assets/shot-1/downtown.png";
    const shot2Url = "https://example.test/api/assets/shot-2/uptown.png";
    fixture.assetUrls.set("shot-1", shot1Url);
    fixture.assetUrls.set("shot-2", shot2Url);
    fixture.itemImages = [
      {
        threadId: "thread-worker-1" as ThreadId,
        attachmentId: "shot-1",
        title: "Downtown view",
        createdAt: "2026-12-10T10:02:00.000Z",
      },
      {
        threadId: "thread-worker-1" as ThreadId,
        attachmentId: "shot-2",
        title: "Uptown view",
        createdAt: "2026-12-10T10:01:00.000Z",
      },
    ];

    const onClose = vi.fn();
    const { container, unmount } = await renderPanel({ onClose });

    try {
      const tileImg = container.querySelector<HTMLImageElement>('img[alt="Downtown view"]')!;
      expect(tileImg).not.toBeNull();
      await act(async () => {
        tileImg.dispatchEvent(new Event("load"));
      });

      await act(async () => {
        tileImg.closest("button")!.click();
      });

      const dialog = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-label="Expanded image preview"]',
      );
      expect(dialog).not.toBeNull();
      // Full-screen centered mobile viewer (never a bottom-stuck sheet).
      expect(dialog?.hasAttribute("data-mobile-fullscreen-image-viewer")).toBe(true);
      expect(dialog?.className).toContain("fixed inset-0");
      expect(dialog?.className).toContain("h-[100dvh]");
      expect(dialog?.textContent).toContain("Downtown view (1/2)");

      // Starts on cached tile thumbnail while requesting the compact 1024px mobile screen copy.
      const surface = dialog!.querySelector<HTMLElement>("[data-zoomable-image]")!;
      const img = surface.querySelector<HTMLImageElement>("img")!;
      expect(img.getAttribute("src")).toBe(`${shot1Url}?thumbnail=1`);
      const activeLoader = loadingImages.find(
        (entry) => entry.src === `${shot1Url}?thumbnail=1024`,
      );
      expect(activeLoader).toBeDefined();

      // Pinch-to-zoom and double-tap reset work on touch.
      sizeElement(surface, 390, 700);
      sizeElement(img, 390, 220);

      await act(async () => {
        dispatchPointer(surface, "pointerdown", 1, -40, 0, "touch");
        dispatchPointer(surface, "pointerdown", 2, 40, 0, "touch");
        dispatchPointer(surface, "pointermove", 2, 120, 0, "touch");
        dispatchPointer(surface, "pointerup", 2, 120, 0, "touch");
        dispatchPointer(surface, "pointerup", 1, -40, 0, "touch");
      });
      expect(surface.getAttribute("data-zoomable-image")).toBe("zoomed");
      expect(img.style.transform).toContain("scale(2)");

      // Double-tap resets zoom to fit.
      await act(async () => {
        dispatchPointer(surface, "pointerdown", 3, 20, 0, "touch");
        dispatchPointer(surface, "pointerup", 3, 20, 0, "touch");
        dispatchPointer(surface, "pointerdown", 4, 20, 0, "touch");
        dispatchPointer(surface, "pointerup", 4, 20, 0, "touch");
      });
      expect(surface.getAttribute("data-zoomable-image")).toBe("fit");
      expect(img.style.transform).toBe("");

      // Closing while high-res load is still pending aborts the in-flight loader and releases img src.
      const backButton = dialog!.querySelector<HTMLButtonElement>(
        'button[aria-label="Back from image preview"]',
      )!;
      await act(async () => {
        backButton.click();
      });
      // In happy-dom window.history.back() may be async; Escape or popstate closes cleanly.
      if (document.querySelector('[role="dialog"][aria-label="Expanded image preview"]')) {
        await act(async () => {
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
      }
      expect(
        document.querySelector('[role="dialog"][aria-label="Expanded image preview"]'),
      ).toBeNull();
      expect(activeLoader?.src).toBe("");
      expect(img.getAttribute("src")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await unmount();
    }
  });
});

describe("stripMarkdownPreview", () => {
  it("strips headings, emphasis, code fences, inline code, links, and details tags for Kanban card previews", () => {
    const raw = [
      "### Grades & Key Findings",
      "- **Programming — A** (`Panel.tsx`) with *clean* [Report](file:///Users/me/acme/report.md)",
      "<details><summary>More</summary>Hidden</details>",
    ].join("\n");

    expect(stripMarkdownPreview(raw)).toBe(
      "Grades & Key Findings Programming — A (Panel.tsx) with clean Report More Hidden",
    );
  });
});
