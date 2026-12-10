// @vitest-environment happy-dom

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeItem,
  VibeItemId,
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
  noopCommand: vi.fn(async () => ({ _tag: "Success" })),
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.itemImagesAtom) {
        return AsyncResult.success({ images: [] });
      }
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
    releaseSummary: null,
    releaseVersion: null,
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
}: {
  readonly item?: VibeItem;
  readonly notes?: ReadonlyArray<VibeNote>;
  readonly reviews?: ReadonlyArray<VibeReview>;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <TooltipProvider>
        <VibeItemDetailPanel
          environmentId={ENV_ID}
          workspaceRoot="/Users/me/acme"
          item={item}
          notes={notes}
          reviews={reviews}
          onClose={() => {}}
        />
      </TooltipProvider>,
    );
  });
  return {
    container,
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
  if (!heading?.parentElement) {
    throw new Error("Could not find Activity section");
  }
  return heading.parentElement;
}

describe("VibeItemDetailPanel Activity Markdown rendering", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders headings, emphasis, lists, inline code, code blocks, and links in Activity notes", async () => {
    const markdownNote = makeNote({
      noteId: "note-md",
      kind: "system",
      text: [
        "Reviewer summary: Submitted via `vibe_submit_review` for commit `abc1234`.",
        "",
        "### Grades & Key Findings",
        "",
        "- **Programming — A-** with *clean* structure",
        "- Checked [Example Report](https://example.com/reports/2026/12/10/very-long-segment-that-must-wrap-cleanly)",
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

      const heading = activitySection.querySelector<HTMLElement>("[data-md-heading='3']");
      expect(heading?.textContent).toBe("Grades & Key Findings");

      const strong = activitySection.querySelector("strong");
      expect(strong?.textContent).toBe("Programming — A-");

      const emphasis = activitySection.querySelector("em");
      expect(emphasis?.textContent).toBe("clean");

      const listItems = activitySection.querySelectorAll("ul > li");
      expect(listItems.length).toBe(2);

      const inlineCodes = Array.from(activitySection.querySelectorAll(":not(pre) > code")).map(
        (node) => node.textContent,
      );
      expect(inlineCodes).toEqual(["vibe_submit_review", "abc1234"]);

      const codeBlock = activitySection.querySelector("pre code");
      expect(codeBlock?.textContent).toContain("const ok = true;");

      const link = activitySection.querySelector<HTMLAnchorElement>(
        "a[href^='https://example.com/']",
      );
      expect(link).not.toBeNull();
      expect(link?.textContent).toContain("Example Report");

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

  it("applies distinct contrast styles for system and progress notes in reverse chronological order without horizontal overflow", async () => {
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
      const scrollContainer = activitySection.querySelector<HTMLElement>(
        ".overflow-x-hidden.overflow-y-auto",
      );
      expect(scrollContainer).not.toBeNull();
      expect(scrollContainer?.className).toContain("min-w-0");

      const cards = Array.from(scrollContainer?.children ?? []) as Array<HTMLElement>;
      expect(cards).toHaveLength(2);

      // Newest note (note-2, progress) renders first.
      expect(cards[0]?.textContent).toContain("Progress note with bold text");
      expect(cards[0]?.className).toContain("min-w-0");
      expect(cards[0]?.className).toContain("shrink-0");
      expect(cards[0]?.className).toContain("bg-background/80");
      expect(cards[0]?.className).toContain("text-foreground");
      const progressMarkdown = cards[0]?.querySelector<HTMLElement>(".chat-markdown");
      expect(progressMarkdown?.className).toContain("chat-markdown-compact");
      expect(progressMarkdown?.className).toContain("text-xs");
      expect(progressMarkdown?.className).toContain("text-foreground");

      // Older note (note-1, system) renders second.
      expect(cards[1]?.textContent).toContain("System note with code");
      expect(cards[1]?.className).toContain("min-w-0");
      expect(cards[1]?.className).toContain("shrink-0");
      expect(cards[1]?.className).toContain("bg-muted/30");
      expect(cards[1]?.className).toContain("text-muted-foreground");
      const systemMarkdown = cards[1]?.querySelector<HTMLElement>(".chat-markdown");
      expect(systemMarkdown?.className).toContain("chat-markdown-compact");
      expect(systemMarkdown?.className).toContain("text-xs");
      expect(systemMarkdown?.className).toContain("text-muted-foreground");
    } finally {
      await unmount();
    }
  });

  it("uses compact Markdown styling across sibling detail-panel sections", async () => {
    const { container, unmount } = await renderPanel({
      notes: [makeNote({ noteId: "note-1", text: "Done" })],
      reviews: [makeReview()],
    });
    try {
      const markdownRoots = Array.from(container.querySelectorAll<HTMLElement>(".chat-markdown"));
      // Brief, Builder summary, Review summary, Review findings, Activity note = 5 surfaces
      expect(markdownRoots.length).toBeGreaterThanOrEqual(5);
      for (const root of markdownRoots) {
        expect(root.className).toContain("chat-markdown-compact");
      }
    } finally {
      await unmount();
    }
  });
});
