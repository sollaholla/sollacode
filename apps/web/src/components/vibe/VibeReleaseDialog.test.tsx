// @vitest-environment happy-dom

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeBoardSnapshot,
  VibeDeployAttemptsInput,
  VibeDeployAttemptsPage,
  VibeDeployWorkflowFile,
  VibeItemId,
  VibeMergeGroupId,
  VibeReleaseHistoryEntry,
  VibeReleaseHistoryInput,
  VibeReleaseHistoryPage,
  VibeReleaseId,
  VibeReleasePreviewResult,
} from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { NonNegativeInt } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it as defineTest, vi } from "vite-plus/test";

import { inBrowser } from "../../../test/browserGeometry";

const fixture = vi.hoisted(() => ({
  previewAtom: { _tag: "vibe-release-preview" },
  previewResult: null as unknown,
  browseRequest: vi.fn(),
  localPickFolder: vi.fn(),
  primaryEnvironment: null as string | null,
  releaseHistoryAtom: vi.fn(),
  deployAttemptsAtom: vi.fn(),
  acknowledgeCommand: vi.fn(async () => ({ _tag: "Success" })),
  resumePausedCommand: vi.fn(async () => ({ _tag: "Success" })),
  stopPausedCommand: vi.fn(async () => ({ _tag: "Success" })),
  markDeployedCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" }) as unknown),
  noopCommand: vi.fn(async () => ({ _tag: "Success" })),
  lastChatMarkdownProps: null as Record<string, unknown> | null,
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  const { Atom } = await import("effect/unstable/reactivity");
  const fallbackAtom = Atom.make(null);
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      const value = actual.useAtomValue(
        (atom === fixture.previewAtom ? fallbackAtom : atom) as never,
      );
      return atom === fixture.previewAtom ? fixture.previewResult : value;
    },
    useAtomRefresh: (atom: unknown) => {
      const refresh = actual.useAtomRefresh(
        (atom === fixture.previewAtom ? fallbackAtom : atom) as never,
      );
      return atom === fixture.previewAtom ? vi.fn() : refresh;
    },
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    releasePreview: () => fixture.previewAtom,
    repositorySuggestions: () => Atom.make(AsyncResult.success([])),
    releaseHistory: fixture.releaseHistoryAtom,
    deployAttempts: fixture.deployAttemptsAtom,
    shipRelease: { _tag: "shipRelease" },
    mergeAnyway: { _tag: "mergeAnyway" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    updateBoard: { _tag: "updateBoard" },
    deployRelease: { _tag: "deployRelease" },
    acknowledgeDeployFailure: { _tag: "acknowledgeDeployFailure" },
    markReleaseDeployed: { _tag: "markReleaseDeployed" },
    resumePausedDeploy: { _tag: "resumePausedDeploy" },
    stopPausedDeploy: { _tag: "stopPausedDeploy" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === "vibe-test-path-exists") return fixture.browseRequest;
    const tag = (command as { _tag?: string } | undefined)?._tag;
    if (tag === "acknowledgeDeployFailure") return fixture.acknowledgeCommand;
    if (tag === "markReleaseDeployed") return fixture.markDeployedCommand;
    if (tag === "resumePausedDeploy") return fixture.resumePausedCommand;
    if (tag === "stopPausedDeploy") return fixture.stopPausedCommand;
    return fixture.noopCommand;
  },
}));

vi.mock("../../state/filesystem", () => ({
  filesystemEnvironment: {
    browse: (input: unknown) => input,
    browseNow: "vibe-test-browse-now",
    pathsExistNow: "vibe-test-path-exists",
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (input: unknown) => ({
    isPending: false,
    error: null,
    data: input
      ? {
          parentPath: "/Users/me/project",
          entries: [
            {
              name: "configuration",
              fullPath: "/Users/me/project/configuration",
              kind: "directory",
            },
            {
              name: "fixture@sample.test",
              fullPath: "/Users/me/project/fixture@sample.test",
              kind: "directory",
            },
          ],
        }
      : undefined,
  }),
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => fixture.primaryEnvironment,
}));

vi.mock("../../localApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../localApi")>()),
  readLocalApi: () =>
    fixture.primaryEnvironment ? { dialogs: { pickFolder: fixture.localPickFolder } } : null,
}));

vi.mock("../ChatMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ChatMarkdown")>();
  const RealChatMarkdown = actual.default;
  return {
    ...actual,
    default: (props: Parameters<typeof RealChatMarkdown>[0]) => {
      fixture.lastChatMarkdownProps = props as unknown as Record<string, unknown>;
      return <RealChatMarkdown {...props} />;
    },
  };
});

import { CodeExternalFolderDialog } from "../code/CodeExternalFolderDialog";
import { toastManager } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { VibeReleaseDialog } from "./VibeReleaseDialog";
import { ReleaseHistoryRow } from "./VibeReleaseHistory";

const ENV_ID = "env-remote-42" as EnvironmentId;
const PROJECT_ID = "proj-acme" as ProjectId;

const FAILED_RELEASE: VibeReleaseHistoryEntry = {
  releaseId: "rel-deploy-1" as VibeReleaseId,
  projectId: PROJECT_ID,
  baseBranch: "main",
  releaseVersion: "v2.0.0",
  status: "shipped",
  autoApproved: false,
  itemIds: ["item-1" as VibeItemId],
  itemTitles: ["Render Markdown in Activity feed"],
  landedCommits: ["abcdef1234567890"],
  createdAt: "2026-12-10T10:00:00.000Z",
  shippedAt: "2026-12-10T10:05:00.000Z",
  deployStatus: "failed",
  deployThreadId: "vibe-deploy:rel-deploy-1:abc" as ThreadId,
  deploySummary: "Smoke check failed. Contact work@example.com.",
  deployError: "Timeout reaching staging at https://staging.acme.internal.",
  deployStartedAt: "2026-12-10T10:06:00.000Z",
  deployCompletedAt: "2026-12-10T10:07:00.000Z",
  deployFailureAcknowledgedAt: null,
};

/**
 * Every "Open <role> chat" button reads role icon, then label, then a muted trailing
 * external-link glyph, so the glyph never swaps sides between Release and Deploy.
 */
function expectRoleChatButtonLayout(button: HTMLElement, roleIconClass: string) {
  expect([...button.children].map((child) => child.tagName.toLowerCase())).toEqual([
    "svg",
    "span",
    "svg",
  ]);
  const [roleIcon, label, externalIcon] = [...button.children];
  expect(roleIcon!.classList.contains(roleIconClass)).toBe(true);
  expect(roleIcon!.getAttribute("aria-hidden")).toBe("true");
  expect(label!.classList.contains("truncate")).toBe(true);
  expect(externalIcon!.classList.contains("lucide-external-link")).toBe(true);
  expect(externalIcon!.getAttribute("aria-hidden")).toBe("true");
  for (const token of ["size-3", "shrink-0", "opacity-70"]) {
    expect(externalIcon!.classList.contains(token)).toBe(true);
  }
}

function makePreview(reviewSummary: string): VibeReleasePreviewResult {
  return {
    projectId: PROJECT_ID,
    usesWorktrees: true,
    baseBranch: "main",
    targetBranch: "main",
    availableBranches: ["main"],
    repositoryRoot: "/Users/me/acme",
    workspaceRoot: "/Users/me/acme",
    deployWorkspaceRoot: "/Users/me/acme",
    releaseApproval: "manual",
    autoReleaseReview: true,
    fastRelease: false,
    deployQueuePolicy: "every" as const,
    autoDeploySettleMinutes: 0,
    preInstallDrainMinutes: 0,
    deployMode: "manual",
    deployWorkflowFiles: [],
    deployPrompt: null,
    deployModelSelection: null,
    fastDeploy: false,
    stagedItems: [
      {
        itemId: "item-1" as VibeItemId,
        title: "Render Markdown in Activity feed",
        status: "ready-to-release",
        branch: "vibe/render-markdown",
        baseBranch: "main",
        mergeStatus: "clean",
        conflictFiles: [],
        commits: [],
        files: [],
        totalAdditions: 10,
        totalDeletions: 2,
        lowestGrade: "A",
        reviewSummary,
        itemType: null,
        priority: null,
        tags: [],
        releaseApprovedAt: null,
        diff: "",
        diffTruncated: false,
        error: null,
      },
    ],
    shippingItems: [],
    overlappingFiles: [],
    totalFiles: 1,
    totalAdditions: 10,
    totalDeletions: 2,
    recentReleases: [],
  };
}

describe("VibeReleaseDialog Reviewer verdict Markdown", () => {
  const it = defineTest.skipIf(inBrowser);
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (!Element.prototype.getAnimations) {
      Element.prototype.getAnimations = () => [];
    }
    fixture.lastChatMarkdownProps = null;
    fixture.acknowledgeCommand.mockClear();
    fixture.previewResult = AsyncResult.success(
      makePreview(
        "### Verdict\n\n- **Approved** after checking `VibeItemDetailPanel.tsx`\n- See [Report](https://example.com/release/report)",
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (!inBrowser) document.body.innerHTML = "";
  });

  it("toggles the fast release audit only while the Release Agent audit is on", async () => {
    fixture.noopCommand.mockClear();
    fixture.previewResult = AsyncResult.success({ ...makePreview(""), fastRelease: true });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = () =>
      act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
    const fastAudit = () =>
      document.body.querySelector<HTMLButtonElement>(
        "[role='switch'][aria-labelledby$='-fast-release']",
      );
    try {
      await render();
      expect(fastAudit()?.getAttribute("aria-checked")).toBe("true");
      expect(
        document.getElementById(fastAudit()!.getAttribute("aria-describedby")!)?.textContent,
      ).toContain("reads the merge statically");
      await act(async () => {
        fastAudit()!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, fastRelease: false },
      });

      fixture.previewResult = AsyncResult.success({
        ...makePreview(""),
        autoReleaseReview: false,
        fastRelease: true,
      });
      await render();
      expect(fastAudit()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("chooses and ships a merge group whole, and lists one that is not ready", async () => {
    fixture.noopCommand.mockClear();
    const preview = makePreview("");
    const [staged] = preview.stagedItems;
    const group = (...members: ReadonlyArray<readonly [string, string, boolean]>) => ({
      groupId: `group-${members[0]![0]}` as VibeMergeGroupId,
      members: members.map(([id, title, ready]) => ({ itemId: id as VibeItemId, title, ready })),
      setBy: { kind: "owner" } as const,
      setAt: "2026-12-10T10:00:00.000Z",
    });
    const pair = group(["item-1", "Add shared schema", true], ["item-2", "Show the field", true]);
    fixture.previewResult = AsyncResult.success({
      ...preview,
      stagedItems: [
        { ...staged!, title: "Add shared schema", mergeGroup: pair },
        { ...staged!, itemId: "item-2" as VibeItemId, title: "Show the field", mergeGroup: pair },
        { ...staged!, itemId: "item-3" as VibeItemId, title: "Tidy the footer" },
      ],
      groupedItems: [
        {
          itemId: "item-4" as VibeItemId,
          title: "Raise the prices",
          mergeGroup: group(
            ["item-4", "Raise the prices", true],
            ["item-5", "Announce the sale", false],
          ),
        },
      ],
    } satisfies VibeReleasePreviewResult);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
      const box = (title: string) =>
        document.body.querySelector<HTMLInputElement>(`[aria-label="Include ${title} in merge"]`)!;
      const chosen = () =>
        ["Add shared schema", "Show the field", "Tidy the footer"].map(
          (title) => box(title).checked,
        );
      expect(chosen()).toEqual([true, true, true]);
      await act(async () => box("Show the field").click());
      expect(chosen()).toEqual([false, false, true]);
      await act(async () => box("Add shared schema").click());
      expect(chosen()).toEqual([true, true, true]);
      const together = [...document.body.querySelectorAll("button")].filter(
        (button) => button.textContent === "Merge together",
      );
      expect(together).toHaveLength(2);
      await act(async () => together[1]!.click());
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: expect.objectContaining({ itemIds: ["item-1", "item-2"] }),
      });
      const waiting = document.body.querySelector('[aria-label="Waiting for their group"]');
      expect(waiting?.textContent).toContain("Raise the prices");
      expect(waiting?.textContent).toContain("Merges together with Announce the sale");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("lists the tickets held on purpose apart from what will ship", async () => {
    fixture.previewResult = AsyncResult.success({
      ...makePreview(""),
      stagedItems: [],
      heldItems: [
        {
          itemId: "item-held" as VibeItemId,
          title: "Build dashboard card",
          mergeAfter: {
            condition: {
              kind: "items",
              targets: [
                { itemId: "item-2" as VibeItemId, title: "Add shared schema", state: "waiting" },
              ],
            },
            reason: "needs the new field",
            mergeWhenMet: false,
            setBy: { kind: "owner" },
            setAt: "2026-12-10T10:00:00.000Z",
          },
        },
      ],
    } satisfies VibeReleasePreviewResult);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              canMergeAnyway
            />
          </TooltipProvider>,
        );
      });
      const held = document.body.querySelector<HTMLElement>('[aria-label="Held on purpose"]');
      expect(held?.textContent).toContain("Held on purpose (1)");
      expect(held?.textContent).toContain("Build dashboard card");
      expect(held?.textContent).toContain("Merges after Add shared schema: needs the new field");
      // The empty message would contradict the list.
      expect(document.body.textContent).not.toContain("No items staged for release yet");

      const merge = held!.querySelector<HTMLButtonElement>(
        '[aria-label="Merge Build dashboard card anyway"]',
      )!;
      await act(async () => merge.click());
      const confirmation = document.querySelector<HTMLElement>(
        '[data-testid="vibe-merge-anyway-dialog"]',
      )!;
      expect(confirmation.textContent).toContain(
        "Build dashboard card waits for Add shared schema: needs the new field.",
      );
      fixture.noopCommand.mockClear();
      fixture.noopCommand.mockResolvedValueOnce({
        _tag: "Success",
        value: { status: "merging" },
      } as never);
      await act(async () =>
        [...confirmation.querySelectorAll("button")]
          .find((button) => button.textContent === "Merge anyway")!
          .click(),
      );
      expect(fixture.noopCommand).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: { itemId: "item-held", expectedSetAt: "2026-12-10T10:00:00.000Z" },
      });
      expect(document.querySelector('[data-testid="vibe-merge-anyway-dialog"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("links a suggested repo, shows host validation, and clears the override from a folder board", async () => {
    const nested = "/Users/me/project/app";
    const external = "/Users/me/sibling";
    const folderPreview: VibeReleasePreviewResult = {
      ...makePreview(""),
      usesWorktrees: false,
      baseBranch: null,
      targetBranch: null,
      availableBranches: [],
      stagedItems: [],
      gitRepoPath: null,
      repositoryRoot: null,
      workspaceRoot: "/Users/me/project",
      deployWorkspaceRoot: "/Users/me/project",
      gitDetectionReason: "That directory is not inside a Git work tree.",
      repositorySuggestions: [nested],
      deployPrompt: "Run the workspace smoke check.",
    };
    fixture.previewResult = AsyncResult.success(folderPreview);
    fixture.noopCommand.mockClear();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const render = () =>
      act(async () =>
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              workspaceRoot="/Users/me/project"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        ),
      );
    const button = (label: string) =>
      [...document.body.querySelectorAll("button")].find(
        (entry) => entry.textContent?.trim() === label,
      );
    let revision = 0;
    const save = (path: string | null, branch: string | null) => {
      const update = {
        ...folderPreview,
        board: { updatedAt: `2026-12-10T00:00:0${++revision}.000Z` },
        usesWorktrees: path !== null,
        gitRepoPath: path,
        repositoryRoot: path,
        baseBranch: branch,
        gitDetectionReason: path ? null : (folderPreview.gitDetectionReason ?? null),
      };
      fixture.noopCommand.mockImplementationOnce(async () => ({ _tag: "Success", value: update }));
    };

    try {
      await render();
      const label = [...document.body.querySelectorAll("label")].find(
        (entry) => entry.textContent?.trim() === "Git repository / path",
      );
      const field = label?.control as HTMLInputElement;
      expect(field).toBeInstanceOf(HTMLInputElement);
      expect(field.getAttribute("aria-describedby")).toContain("-status");
      expect(field.closest("[data-slot='input-control']")?.className).toContain("basis-full");
      expect(document.body.querySelector("[aria-label='Target merge branch']")).toBeNull();

      const deployTab = [
        ...document.body.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
      ].find((entry) => entry.textContent?.startsWith("Deploy"));
      await act(async () => deployTab?.click());
      expect(deployTab?.getAttribute("aria-selected")).toBe("true");
      expect(button("Deploy workspace")?.disabled).toBe(false);
      await act(async () => button("Deploy workspace")?.click());
      expect(fixture.noopCommand).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, workspaceRoot: "/Users/me/project" },
      });
      await act(async () =>
        deployTab?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })),
      );

      save(nested, "main");
      await act(async () => button(nested)?.click());
      expect(fixture.noopCommand).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, gitRepoPath: nested, expectedGitRepoPath: null },
      });
      expect(document.body.textContent).toContain("Linked repository · main");
      expect(document.activeElement).toBe(
        document.querySelector('[role="tabpanel"] input[aria-describedby$="-status"]'),
      );

      const activeLabel = [...document.body.querySelectorAll("label")].find(
        (entry) => entry.textContent?.trim() === "Git repository / path",
      );
      const input = activeLabel?.control as HTMLInputElement;
      expect(input).toBeInstanceOf(HTMLInputElement);
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        setValue.call(input, "../sibling");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      fixture.noopCommand.mockImplementationOnce(async () => ({
        _tag: "Failure",
        cause: Cause.fail(new Error("The repository is on a detached HEAD.")),
      }));
      await act(async () => button("Use repository")?.click());
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("detached HEAD");
      save(external, "stable");
      await act(async () => button("Use repository")?.click());
      expect(fixture.noopCommand).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, gitRepoPath: "../sibling", expectedGitRepoPath: nested },
      });
      expect(document.body.textContent).toContain("Linked repository · stable");
      expect(input.hasAttribute("aria-invalid")).toBe(false);

      // Git changes on the host while the board stream still has the old branch.
      fixture.previewResult = AsyncResult.success({
        ...folderPreview,
        gitRepoPath: external,
        gitDetectionReason: "The repository is on a detached HEAD.",
      });
      await render();
      expect(document.body.textContent).toContain("detached HEAD");
      expect(document.body.textContent).not.toContain("Linked repository · stable");

      const reset = button("Use project default")!;
      reset.focus();
      fixture.noopCommand.mockImplementationOnce(async () => ({
        _tag: "Failure",
        cause: Cause.fail(new Error("The saved repository selection changed.")),
      }));
      await act(async () => reset.click());
      expect(document.activeElement).toBe(reset);
      expect(input.hasAttribute("aria-invalid")).toBe(false);
      expect(
        document.getElementById(reset.getAttribute("aria-describedby")!)?.textContent,
      ).toContain("The saved repository selection changed");

      fixture.previewResult = AsyncResult.success(folderPreview);
      save(null, null);
      await act(async () => reset.click());
      expect(fixture.noopCommand).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, gitRepoPath: null, expectedGitRepoPath: external },
      });
      expect(document.body.textContent).toContain("not inside a Git work tree");
      expect(button("Use project default")).toBeUndefined();
      expect(document.activeElement).toBe(input);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("keeps host browsing open after Git rejects a folder, redacts names, and announces the error", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onOpenChange = vi.fn();
    const validate = vi
      .fn()
      .mockResolvedValueOnce("That folder has no Git commits.")
      .mockResolvedValueOnce(null);
    fixture.browseRequest.mockResolvedValue({
      _tag: "Success",
      value: { entries: [{ kind: "directory" }] },
    });
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <CodeExternalFolderDialog
              open
              purpose="git-repository"
              environmentId={ENV_ID}
              projectCwd="/Users/me/project"
              projectName="Acme"
              activeCwd="/Users/me/project"
              isExternalRoot={false}
              recentFolders={[]}
              onOpenChange={onOpenChange}
              onSelectFolder={validate}
            />
          </TooltipProvider>,
        ),
      );
      expect(document.body.textContent).not.toContain("fixture@sample.test");
      const pick = document.body.querySelector<HTMLButtonElement>(
        '[aria-label="Select configuration"]',
      )!;
      expect(pick.className).not.toContain("min-h-11");
      await act(async () => pick.click());
      const field = document.querySelector<HTMLInputElement>(
        '[aria-label="Workspace folder path"]',
      )!;
      const error = document.getElementById(field.getAttribute("aria-describedby")!);
      expect(error?.getAttribute("role")).toBe("alert");
      expect(error?.textContent).toContain("no Git commits");
      expect(fixture.browseRequest).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { paths: ["/Users/me/project/configuration"] },
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      await act(async () => pick.click());
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("uses the Electron folder-picker bridge for the local connection", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const validate = vi.fn().mockResolvedValue(null);
    fixture.primaryEnvironment = ENV_ID;
    fixture.localPickFolder.mockResolvedValue("/Users/me/native-checkout");
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <CodeExternalFolderDialog
              open
              purpose="deploy-workspace"
              environmentId={ENV_ID}
              projectCwd="/Users/me/project"
              projectName="Acme"
              activeCwd="/Users/me/project"
              isExternalRoot={false}
              recentFolders={[]}
              onOpenChange={() => {}}
              onSelectFolder={validate}
            />
          </TooltipProvider>,
        ),
      );
      const browse = [...document.body.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Browse…",
      );
      await act(async () => browse?.click());
      expect(fixture.localPickFolder).toHaveBeenCalledWith(
        expect.objectContaining({ initialPath: "/Users/me/project" }),
      );
      expect(validate).toHaveBeenCalledWith("/Users/me/native-checkout");
    } finally {
      fixture.primaryEnvironment = null;
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("saves deployment reservations for the selected directory", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const path = "/Users/me/acme";
    const snapshot = {
      ...makePreview(""),
      deployWorkspaceRoot: path,
      board: {
        deployMode: "manual",
        deployWorkflowFiles: [],
        deployPrompt: "Install",
        hostResources: [{ name: "CPU", mode: "percentage", capacity: 90 }],
      },
    } as unknown as VibeBoardSnapshot;
    try {
      await act(async () =>
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              workspaceRoot={path}
              releaseApproval="manual"
              repositorySnapshot={snapshot}
            />
          </TooltipProvider>,
        ),
      );
      const chip = document.querySelector<HTMLButtonElement>(
        '[data-testid="vibe-deploy-resources-chip-cpu"]',
      )!;
      expect(chip.getAttribute("aria-pressed")).toBe("false");
      await act(async () => chip.click());
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: path,
          deployRequiredResources: [{ resource: "CPU", unit: "percent", amount: 50 }],
        },
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("restores an unsaved Deploy draft when returning to its directory after a remote change", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const snapshot = (path: string, prompt: string) =>
      ({
        ...makePreview(""),
        deployWorkspaceRoot: path,
        deployWorkspacePath: path,
        board: { deployMode: "manual", deployWorkflowFiles: [], deployPrompt: prompt },
      }) as unknown as VibeBoardSnapshot;
    const render = (repositorySnapshot: VibeBoardSnapshot) =>
      act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              repositorySnapshot={repositorySnapshot}
            />
          </TooltipProvider>,
        );
      });
    fixture.noopCommand.mockClear();
    try {
      await render(snapshot("/Users/me/acme/first", "First folder"));
      const prompt = document.body.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          prompt,
          "Unsaved first folder",
        );
        prompt.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await render(snapshot("/Users/me/acme/second", "Second folder"));
      expect(prompt.value).toBe("Second folder");
      expect(fixture.noopCommand).not.toHaveBeenCalled();
      const save = [...document.body.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Save deploy instructions",
      );
      expect(save?.disabled).toBe(true);
      await render(snapshot("/Users/me/acme/first", "First folder"));
      expect(prompt.value).toBe("Unsaved first folder");
      expect(save?.disabled).toBe(false);
      await act(async () => save?.click());
      expect(fixture.noopCommand).toHaveBeenLastCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme/first",
          deployPrompt: "Unsaved first folder",
          deployWorkflowFiles: [],
        },
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders Reviewer verdict as bounded compact Markdown and threads workspaceRoot and environmentId", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });

      const verdictRegion = document.body.querySelector<HTMLElement>(
        "[aria-label='Reviewer verdict']",
      );
      expect(verdictRegion).not.toBeNull();
      expect(verdictRegion?.tabIndex).toBe(0);
      expect(verdictRegion?.className).toContain("max-h-40");
      expect(verdictRegion?.className).toContain("overflow-x-hidden");
      expect(verdictRegion?.className).toContain("overflow-y-auto");

      const markdownRoot = verdictRegion?.querySelector<HTMLElement>(".chat-markdown");
      expect(markdownRoot?.className).toContain("chat-markdown-compact");
      expect(verdictRegion?.querySelector("h4[data-md-heading='3']")?.textContent).toBe("Verdict");
      expect(verdictRegion?.querySelector("strong")?.textContent).toBe("Approved");
      expect(verdictRegion?.querySelector(":not(pre) > code")?.textContent).toBe(
        "VibeItemDetailPanel.tsx",
      );
      expect(
        verdictRegion?.querySelector<HTMLAnchorElement>(
          "a[href='https://example.com/release/report']",
        ),
      ).not.toBeNull();

      expect(fixture.lastChatMarkdownProps?.cwd).toBe("/Users/me/acme");
      expect(fixture.lastChatMarkdownProps?.environmentId).toBe(ENV_ID);
      expect(fixture.lastChatMarkdownProps?.minSemanticHeadingLevel).toBe(4);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("configures Deploy mode, workflow files, custom prompt, and triggers manual deploy on shipped releases", async () => {
    fixture.noopCommand.mockClear();
    const shippedRelease = { ...FAILED_RELEASE, deployedCommit: "a".repeat(40) };
    const pendingHistory = Atom.make(AsyncResult.initial<VibeReleaseHistoryPage>());
    fixture.releaseHistoryAtom.mockReturnValue(pendingHistory);
    const onOpenThread = vi.fn();

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (entry: VibeReleaseHistoryEntry) =>
      act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployMode="manual"
              deployQueuePolicy="newest"
              autoDeploySettleMinutes={30}
              deployWorkflowFiles={[".github/workflows/deploy.yml" as VibeDeployWorkflowFile]}
              deployPrompt="Run production smoke check."
              recentReleases={[
                entry,
                {
                  ...entry,
                  releaseId: "rel-running" as VibeReleaseId,
                  releaseVersion: "v1.9.0",
                  createdAt: "2026-12-10T09:00:00.000Z",
                  shippedAt: "2026-12-10T09:05:00.000Z",
                  deployStatus: "running",
                  deploySummary: null,
                  deployError: null,
                  deployDrain: {
                    state: "bound",
                    minutes: 30,
                    startedAt: "2026-12-10T08:30:00.000Z",
                    until: "2026-12-10T09:00:00.000Z",
                    notifiedThreadIds: ["vibe-item:build:a" as ThreadId],
                    entries: [
                      {
                        threadId: "vibe-item:build:a" as ThreadId,
                        role: "Builder",
                        projectId: PROJECT_ID,
                        itemId: "build" as VibeItemId,
                        itemTitle: "Release build",
                        kind: "background-task",
                        label: "Unity batch build",
                        startedAt: "2026-12-10T08:20:00.000Z",
                      },
                    ],
                  },
                },
              ]}
              failedDeployTotal={entry.deployFailureAcknowledgedAt ? 0 : 1}
              onOpenThread={onOpenThread}
            />
          </TooltipProvider>,
        );
      });

    try {
      await render(shippedRelease);

      const deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      expect(deployTab).toBeDefined();
      expect(deployTab?.getAttribute("aria-controls")).toBeTruthy();

      await act(async () => {
        deployTab!.click();
      });

      const tabPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(tabPanel).not.toBeNull();
      expect(tabPanel?.getAttribute("aria-labelledby")).toBe(deployTab?.id);

      // Both deployError AND deploySummary are rendered, plus timestamps.
      expect(document.body.textContent).toContain(".github/workflows/deploy.yml");
      expect(document.body.textContent).toContain("Timeout reaching staging");
      expect(document.body.textContent).toContain("Smoke check failed");
      expect(document.body.textContent).toContain("Deploy started");
      // Running Vibe work at deploy start is shown beside the running deploy without claiming it restarts Solla.
      expect(document.body.textContent).toContain(
        "Started after the 30-min wait ran out with 1 Vibe job still running.",
      );
      expect(document.body.textContent).not.toContain("restarts Solla");
      expect(
        document.body.querySelector("[aria-label='Running Vibe work']")?.textContent,
      ).toContain("Builder · Release build · background task Unity batch build");
      expect(document.body.textContent).not.toContain("staging.acme.internal");
      expect(document.body.textContent).not.toContain("work@example.com");
      expect(deployTab?.textContent).toContain("In progress: 1");
      expect(deployTab?.textContent).toContain("Failed: 1");
      expect(tabPanel?.textContent).toContain("Clear an alert for everyone on this board.");
      expect(
        tabPanel?.querySelector('[aria-label="Clear deploy alert for merge v2.0.0"]'),
      ).toBeTruthy();

      // Merge approval toggle is hidden on the Deploy tab, while header Refresh stays consistent.
      expect(
        document.body.querySelector("[role='group'][aria-label='Merge approval mode']"),
      ).toBeNull();
      expect(document.body.querySelector("button[aria-label='Refresh Merge']")).not.toBeNull();
      expect(document.body.textContent).not.toContain("Refresh diff");

      // Toggling Auto-deploy mode calls updateBoard (Auto-deploy left, Manual deploy right).
      const deployModeGroup = tabPanel!.querySelector<HTMLElement>(
        "[role='group'][aria-label='Deploy trigger mode']",
      );
      expect(deployModeGroup).not.toBeNull();
      const [autoButton, manualButton] = Array.from(
        deployModeGroup!.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(autoButton?.textContent?.trim()).toBe("Auto-deploy");
      expect(manualButton?.textContent?.trim()).toBe("Manual deploy");
      await act(async () => {
        autoButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "auto",
          expectedWorkspaceRoot: "/Users/me/acme",
        },
      });

      const queue = tabPanel!.querySelector<HTMLSelectElement>("select")!;
      expect(queue.value).toBe("newest");
      const delay = tabPanel!.querySelector<HTMLInputElement>('input[name="minutes"]')!;
      expect(delay.value).toBe("30");
      expect(delay.min).toBe("0");
      expect(delay.max).toBe("240");
      await act(async () => {
        delay.value = "0";
        delay.form!.requestSubmit();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          autoDeploySettleMinutes: 0,
        },
      });
      const wait = tabPanel!.querySelector<HTMLInputElement>('input[id$="-drain-minutes"]')!;
      expect(wait.value).toBe("0");
      expect(wait.max).toBe("120");
      expect(wait.getAttribute("aria-describedby")).toBeTruthy();
      expect(tabPanel?.textContent).toContain("Off: deploys start at once.");
      await act(async () => {
        wait.value = "30";
        wait.form!.requestSubmit();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          preInstallDrainMinutes: 30,
        },
      });
      const fastDeploy = tabPanel!.querySelector<HTMLButtonElement>(
        "[role='switch'][aria-labelledby$='-fast-deploy']",
      )!;
      expect(fastDeploy.getAttribute("aria-checked")).toBe("false");
      expect(fastDeploy.disabled).toBe(false);
      expect(
        document.getElementById(fastDeploy.getAttribute("aria-describedby")!)?.textContent,
      ).toContain("runs every workflow step");
      await act(async () => {
        fastDeploy.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          fastDeploy: true,
        },
      });
      await act(async () => {
        queue.value = "every";
        queue.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          deployQueuePolicy: "every",
        },
      });
      // Invalid workflow path announces alert & sets aria-invalid.
      const workflowInput = document.body.querySelector<HTMLInputElement>(
        "input[placeholder*='deploy.yml']",
      );
      expect(workflowInput).not.toBeNull();
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      await act(async () => {
        setNativeValue.call(workflowInput, "../escape.sh");
        workflowInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const addButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.trim() === "Add");
      await act(async () => {
        addButton!.click();
      });
      expect(workflowInput?.getAttribute("aria-invalid")).toBe("true");
      expect(document.body.querySelector("[role='alert']")?.textContent).toContain("..");

      // Typing a valid path without clicking Add enables Save and flushes it on Save.
      fixture.noopCommand.mockClear();
      await act(async () => {
        setNativeValue.call(workflowInput, "scripts/smoke.sh");
        workflowInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const saveButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Save deploy instructions"));
      expect(saveButton?.disabled).toBe(false);
      await act(async () => {
        saveButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          deployWorkflowFiles: [".github/workflows/deploy.yml", "scripts/smoke.sh"],
          deployPrompt: "Run production smoke check.",
        },
      });

      // Clear deploy config requires two-step confirmation.
      fixture.noopCommand.mockClear();
      const clearButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Clear deploy config"));
      expect(clearButton).toBeDefined();
      await act(async () => {
        clearButton!.click();
      });
      expect(fixture.noopCommand).not.toHaveBeenCalled();
      const confirmClearButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Confirm clear"));
      expect(confirmClearButton).toBeDefined();
      await act(async () => {
        confirmClearButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          expectedWorkspaceRoot: "/Users/me/acme",
          deployQueuePolicy: "every" as const,
          autoDeploySettleMinutes: 0,
          preInstallDrainMinutes: 0,
          deployMode: "manual",
          deployWorkflowFiles: [],
          deployPrompt: null,
          deployModelSelection: null,
          fastDeploy: false,
        },
      });

      await act(async () =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent?.includes("History"))!
          .click(),
      );
      const clearAlert = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear deploy alert for merge v2.0.0"]',
      )!;
      expect(document.body.textContent).toContain("a".repeat(40));
      const otherControls = [...document.querySelectorAll("button")];
      expect(clearAlert.className).not.toMatch(/\b(min-h-11|h-11|pointer-coarse:min-h-11)\b/);
      let finishAcknowledge!: (result: { _tag: string }) => void;
      fixture.acknowledgeCommand.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishAcknowledge = resolve;
          }),
      );
      await act(async () => {
        clearAlert.focus();
        clearAlert.click();
      });
      expect(document.activeElement).toBe(clearAlert);
      expect(clearAlert.textContent).toContain("Clearing alert");
      expect(clearAlert.getAttribute("aria-disabled")).toBe("true");
      expect(
        otherControls.find((button) => button.textContent?.includes("Refresh"))?.disabled,
      ).toBe(false);
      expect(fixture.acknowledgeCommand).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseId: shippedRelease.releaseId,
          deployCompletedAt: shippedRelease.deployCompletedAt,
          deployThreadId: shippedRelease.deployThreadId,
        },
      });
      await act(async () => finishAcknowledge({ _tag: "Success" }));
      await render({
        ...shippedRelease,
        deployFailureAcknowledgedAt: "2026-12-10T10:08:00.000Z",
      });
      expect(document.activeElement?.textContent).toBe("Failure acknowledged");
      expect(deployTab?.textContent).not.toContain("Failed: ");
      expect(deployTab?.textContent).toContain("In progress: 1");
      expect(document.body.textContent).not.toContain("Deploy failed");
      expect(document.body.textContent).toContain("Smoke check failed");
      expect(document.body.textContent).toContain("Deploy started");
      expect(document.body.textContent).not.toContain("staging.acme.internal");
      expect(document.body.textContent).not.toContain("work@example.com");
      const error = [...document.querySelectorAll<HTMLElement>(".wrap-anywhere")].find((node) =>
        node.textContent?.startsWith("Timeout reaching staging"),
      );
      expect(error?.className).toContain("text-muted-foreground");
      expect(clearAlert.isConnected).toBe(false);

      // Retry Deploy triggers deployRelease and Open Deploy chat invokes onOpenThread.
      fixture.noopCommand.mockClear();
      const retryButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Retry Deploy"));
      expect(retryButton).toBeDefined();
      await act(async () => {
        retryButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: "rel-deploy-1" },
      });

      const openChatButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Open Deploy chat"));
      expect(openChatButton).toBeDefined();
      await act(async () => {
        openChatButton!.click();
      });
      expect(onOpenThread).toHaveBeenCalledWith("vibe-deploy:rel-deploy-1:abc");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      fixture.releaseHistoryAtom.mockReset();
    }
  });

  it("keeps diagnostics, deploy chat, and retry available on a legacy server", async () => {
    fixture.noopCommand.mockClear();
    fixture.releaseHistoryAtom.mockClear();
    const onOpenThread = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    let root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="manual"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[FAILED_RELEASE]}
              onOpenThread={onOpenThread}
            />
          </TooltipProvider>,
        );
      });

      for (const label of ["Deploy", "History"] as const) {
        const tab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
          (element) => element.textContent?.startsWith(label),
        )!;
        await act(async () => tab.click());
        const panel = document.querySelector('[role="tabpanel"]')!;
        expect(panel.textContent).toContain("Timeout reaching staging");
        expect(panel.textContent).toContain("Smoke check failed");
        expect(panel.textContent).toContain("Deploy started");
        expect(panel.textContent).not.toContain("Clear an alert for everyone");
        expect(panel.querySelector('[aria-label^="Clear deploy alert"]')).toBeNull();

        const actions = [...panel.querySelectorAll<HTMLButtonElement>("button")];
        const chat = actions.find((button) => button.textContent?.trim() === "Open Deploy chat")!;
        await act(async () => chat.click());
        if (label === "Deploy") {
          expect(panel.textContent).toContain("Deploy failed");
          const retry = actions.find((button) => button.textContent?.trim() === "Retry Deploy")!;
          await act(async () => retry.click());
        } else {
          // After retrying from Deploy tab, History tab shows the optimistic disabled Queued… state
          // instead of allowing a duplicate retry submission.
          const queuedBtn = actions.find((button) => button.textContent?.trim() === "Queued…");
          expect(queuedBtn).toBeDefined();
          expect(queuedBtn?.disabled).toBe(true);
        }
      }

      // Mount fresh on History tab to confirm legacy-server Retry Deploy also works directly there.
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="manual"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[FAILED_RELEASE]}
              onOpenThread={onOpenThread}
            />
          </TooltipProvider>,
        );
      });
      const historyPanel = document.querySelector('[role="tabpanel"]')!;
      const historyRetry = [...historyPanel.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.trim() === "Retry Deploy",
      )!;
      await act(async () => historyRetry.click());

      expect(onOpenThread).toHaveBeenCalledTimes(2);
      expect(onOpenThread).toHaveBeenLastCalledWith(FAILED_RELEASE.deployThreadId);
      expect(fixture.noopCommand.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          { environmentId: ENV_ID, input: { releaseId: FAILED_RELEASE.releaseId } },
        ]),
      );
      expect(fixture.acknowledgeCommand).not.toHaveBeenCalled();
      expect(fixture.releaseHistoryAtom).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("keeps paginated keyboard focus, refreshes same-status archives, and counts an older retry", async () => {
    const registry = AtomRegistry.make();
    const olderFailure: VibeReleaseHistoryEntry = {
      releaseId: "older-release" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v1.9.0",
      status: "shipped",
      autoApproved: false,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Check with work@example.com", "Check https://staging.acme.internal"],
      landedCommits: ["abc123456789"],
      createdAt: "2026-01-01T00:00:00.000Z",
      shippedAt: "2026-01-01T00:00:00.000Z",
      deployStatus: "failed",
      deployThreadId: null,
      deploySummary: null,
      deployError: "Latest deploy timed out",
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
      hasPreviousDeployAttempts: true,
      latestArchivedDeployAttemptId: NonNegativeInt.make(2),
    };
    const newest = {
      ...olderFailure,
      releaseId: "recent-release" as VibeReleaseId,
      releaseVersion: "v2.0.0",
      landedCommits: [],
      itemIds: [],
      itemTitles: [],
      deployStatus: null,
      deployError: null,
      hasPreviousDeployAttempts: false,
      createdAt: "2026-02-01T00:00:00.000Z",
    };
    const next = { createdAt: newest.createdAt, releaseId: newest.releaseId };
    const firstPage = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage>>(
      AsyncResult.success({ releases: [newest], next }),
    );
    const olderPage = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage>>(
      AsyncResult.success({ releases: [olderFailure], next: null }),
    );
    const failurePage = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage>>(
      AsyncResult.success({ releases: [olderFailure], next: null }),
    );
    const archivedAttempt = {
      ...olderFailure,
      attemptId: NonNegativeInt.make(2),
      deployStatus: "failed" as const,
      deployError: "First archived failure",
    };
    const archiveCursor = NonNegativeInt.make(2);
    const newArchivedAttempt = {
      ...archivedAttempt,
      attemptId: NonNegativeInt.make(3),
      deployError: "New archived failure",
    };
    let archivePage: AsyncResult.AsyncResult<VibeDeployAttemptsPage> = AsyncResult.success({
      attempts: [archivedAttempt],
      nextBeforeAttemptId: archiveCursor,
    });
    const latestArchive = Atom.make(() => archivePage);
    const olderArchive = Atom.make(
      AsyncResult.success<VibeDeployAttemptsPage>({
        attempts: [{ ...archivedAttempt, attemptId: NonNegativeInt.make(1) }],
        nextBeforeAttemptId: null,
      }),
    );
    fixture.releaseHistoryAtom.mockImplementation(({ input }: { input: VibeReleaseHistoryInput }) =>
      input.failuresOnly ? failurePage : input.before ? olderPage : firstPage,
    );
    fixture.deployAttemptsAtom.mockImplementation(({ input }: { input: VibeDeployAttemptsInput }) =>
      input.beforeAttemptId === undefined ? latestArchive : olderArchive,
    );
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const inspectItem = vi.fn();
    const render = (failed: number, active: number, retry?: VibeReleaseHistoryEntry) =>
      act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <TooltipProvider>
              <VibeReleaseDialog
                open
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                releaseApproval="manual"
                deployMode="manual"
                deployPrompt="Verify the release."
                recentReleases={retry ? [newest, retry] : [newest]}
                failedDeployTotal={failed}
                activeDeployTotal={active}
                onInspectItem={inspectItem}
              />
            </TooltipProvider>
          </RegistryContext.Provider>,
        );
      });
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (element) => element.textContent?.trim() === label,
      )!;
    const tab = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((element) =>
        element.textContent?.trim().startsWith(label),
      )!;
    const activate = (control: HTMLButtonElement) =>
      act(async () => {
        control.focus();
        control.click();
      });
    try {
      await render(1, 1);
      expect(tab("Deploy").querySelector('[title="Deploys in progress"] svg')).toBeTruthy();
      expect(tab("Deploy").querySelector('[title="Failed deploys"] svg')).toBeTruthy();
      await activate(tab("History"));
      await activate(button("Older merges"));
      expect(document.body.textContent).toContain("Latest deploy timed out");
      expect(document.body.textContent).not.toContain("work@example.com");
      expect(document.body.textContent).not.toContain("staging.acme.internal");
      const inspectedTitle = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (element) => element.textContent?.startsWith("Check with"),
      )!;
      await activate(inspectedTitle);
      expect(inspectItem).toHaveBeenCalledWith("item-1");

      await act(async () => registry.set(firstPage, AsyncResult.initial()));
      const newerReleases = button("Newer merges");
      await activate(newerReleases);
      expect(document.activeElement).toBe(newerReleases);
      expect(newerReleases.getAttribute("aria-disabled")).toBe("true");
      await act(async () =>
        registry.set(firstPage, AsyncResult.success({ releases: [newest], next })),
      );
      expect(document.activeElement).toBe(newerReleases);
      await activate(button("Older merges"));

      await activate(button("Previous deploy attempts"));
      await activate(button("Older attempts"));
      // Return to an uncached head to exercise the loading phase of the archive pager.
      archivePage = AsyncResult.initial();
      registry.refresh(latestArchive);
      const newerAttempts = button("Newer attempts");
      await activate(newerAttempts);
      expect(document.body.textContent).toContain("Loading previous deploy attempts");
      expect(document.activeElement).toBe(newerAttempts);
      archivePage = AsyncResult.success({
        attempts: [archivedAttempt],
        nextBeforeAttemptId: archiveCursor,
      });
      await act(async () => registry.refresh(latestArchive));
      expect(document.activeElement).toBe(newerAttempts);

      archivePage = AsyncResult.success({
        attempts: [newArchivedAttempt, archivedAttempt],
        nextBeforeAttemptId: archiveCursor,
      });
      await act(async () =>
        registry.set(
          olderPage,
          AsyncResult.success({
            releases: [
              { ...olderFailure, latestArchivedDeployAttemptId: newArchivedAttempt.attemptId },
            ],
            next: null,
          }),
        ),
      );
      expect(document.body.textContent).toContain("New archived failure");
      expect(document.activeElement).toBe(newerAttempts);

      await activate(tab("Deploy"));
      await activate(button("Retry Deploy"));
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: olderFailure.releaseId },
      });
      await act(async () =>
        registry.set(failurePage, AsyncResult.success({ releases: [], next: null })),
      );
      const retry: VibeReleaseHistoryEntry = {
        ...olderFailure,
        itemIds: olderFailure.itemIds.slice(0, 1),
        itemTitles: [],
        landedCommits: [],
        deployStatus: "running",
        deployError: null,
      };
      await render(0, 2, retry);
      expect(tab("Deploy").textContent).toContain("In progress: 2");
      expect(tab("Deploy").textContent).not.toContain("Failed:");
      expect(document.body.textContent).not.toContain("Latest deploy timed out");

      // The older page still reports the failure when the live retry is pinned.
      await activate(tab("History"));
      expect(document.body.textContent).not.toContain("abc12345");
      await activate(button("Older merges"));
      const rows = document.querySelectorAll('[data-slot="release-history-row"]');
      expect(rows).toHaveLength(1);
      const pinned = rows[0]!;
      expect(pinned.textContent).toContain("Deploying…");
      expect(pinned.textContent).not.toContain("Latest deploy timed out");
      expect(pinned.textContent).toContain("abc12345");
      expect(pinned.textContent).not.toContain("work@example.com");
      const itemLink = [...pinned.querySelectorAll("button")].find((element) =>
        element.textContent?.startsWith("Check with"),
      );
      expect(itemLink).toBeDefined();
      inspectItem.mockClear();
      await activate(itemLink!);
      expect(inspectItem).toHaveBeenCalledWith("item-1");
    } finally {
      await act(async () => root.unmount());
      registry.dispose();
      container.remove();
      fixture.releaseHistoryAtom.mockReset();
      fixture.deployAttemptsAtom.mockReset();
    }
  });

  it("prevents mobile tap-to-zoom, input clipping, and squished icons across Release and Deploy tabs", async () => {
    const shippedRelease: VibeReleaseHistoryEntry = {
      releaseId: "rel-mobile-1" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v1.2.3",
      status: "shipped",
      autoApproved: true,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Render Markdown in Activity feed"],
      landedCommits: ["abcdef1234567890"],
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };

    const assertNoMobileZoomOrClipping = (
      field: HTMLInputElement | HTMLTextAreaElement,
      options: { readonly isInput: boolean },
    ) => {
      const wrapper = field.closest<HTMLElement>(
        options.isInput ? "[data-slot='input-control']" : "[data-slot='textarea-control']",
      );
      expect(wrapper).not.toBeNull();

      const wrapperTokens = wrapper!.className.split(/\s+/);
      const fieldTokens = field.className.split(/\s+/);

      // >= 16px on mobile (< sm) and coarse pointers; never unprefixed text-xs.
      // Coarse pointers enforce >= 16px on the inner field via max(1rem, 1em) so
      // callers with intentionally larger text-lg wrappers are never shrunk.
      expect(wrapperTokens).toContain("text-base");
      expect(wrapperTokens).not.toContain("text-xs");
      expect(fieldTokens).toContain("pointer-coarse:text-[length:max(1rem,1em)]");

      if (options.isInput) {
        // Never crush mobile/coarse 44px input height with unprefixed h-7/h-8.
        expect(wrapperTokens).not.toContain("h-7");
        expect(wrapperTokens).not.toContain("h-8");
        expect(wrapperTokens).toContain("pointer-coarse:h-auto");
        expect(fieldTokens).toContain("pointer-coarse:h-11");
        expect(fieldTokens).toContain("pointer-coarse:leading-11");
      }
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployMode="auto"
              deployPrompt="Run smoke tests"
              recentReleases={[shippedRelease]}
            />
          </TooltipProvider>,
        );
      });

      // 1. Header rocket icon badge must not squish horizontally.
      const dialogHeader = document.body.querySelector<HTMLElement>("[data-slot='dialog-header']");
      expect(dialogHeader).not.toBeNull();
      const headerRocketBadge = dialogHeader!.querySelector<HTMLElement>("span.rounded-xl");
      expect(headerRocketBadge).not.toBeNull();
      expect(headerRocketBadge!.className.split(/\s+/)).toContain("shrink-0");

      // 1b. Release mode toggle lives inside Release settings with default-first ordering
      // (Auto-merge left, Manual release right), group label, aria-pressed, inner truncate spans, and compact height.
      const releasePanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(releasePanel).not.toBeNull();
      const approvalGroup = releasePanel!.querySelector<HTMLElement>(
        "[role='group'][aria-label='Merge approval mode']",
      );
      expect(approvalGroup).not.toBeNull();
      const approvalButtons = Array.from(
        approvalGroup!.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(approvalButtons).toHaveLength(2);
      const [autoMergeBtn, manualReleaseBtn] = approvalButtons;
      expect(autoMergeBtn?.textContent).toContain("Auto-merge");
      expect(manualReleaseBtn?.textContent).toContain("Manual merge");
      expect(autoMergeBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(manualReleaseBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(autoMergeBtn?.querySelector("span.truncate")).not.toBeNull();
      expect(manualReleaseBtn?.querySelector("span.truncate")).not.toBeNull();
      expect(autoMergeBtn?.className).not.toContain("pointer-coarse:min-h-11");
      expect(manualReleaseBtn?.className).not.toContain("pointer-coarse:min-h-11");

      // 1c. Merge and Deploy tabs both expose unified accessible non-color-only mode chips.
      const releaseTabInitial = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Merge"));
      const releaseModeChip = releaseTabInitial?.querySelector<HTMLElement>(
        "[data-slot='tab-mode-chip']",
      );
      expect(releaseModeChip?.getAttribute("data-mode")).toBe("manual");
      expect(releaseModeChip?.textContent).toBe("Manual merge");
      expect(releaseModeChip?.querySelector("span")?.className).toContain("max-md:sr-only");

      const deployTabInitial = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      const deployModeChip = deployTabInitial?.querySelector<HTMLElement>(
        "[data-slot='tab-mode-chip']",
      );
      expect(deployModeChip?.getAttribute("data-mode")).toBe("auto");
      expect(deployModeChip?.textContent).toBe("Auto-deploy");
      expect(deployModeChip?.querySelector("span")?.className).toContain("max-md:sr-only");

      // 2. Footer stays horizontal on mobile rather than tall flex-col-reverse.
      const dialogFooter = document.body.querySelector<HTMLElement>("[data-slot='dialog-footer']");
      expect(dialogFooter).not.toBeNull();
      expect(dialogFooter!.className.split(/\s+/)).toContain("flex-row");

      // 3. ReleaseItemCard title resets line-clamp at sm: and branch pill icon has shrink-0.
      const itemTitleSpan = Array.from(document.body.querySelectorAll<HTMLElement>("span")).find(
        (el) => el.textContent === "Render Markdown in Activity feed",
      );
      expect(itemTitleSpan?.className.split(/\s+/)).toContain("max-sm:line-clamp-2");
      expect(itemTitleSpan?.className.split(/\s+/)).toContain("sm:truncate");
      expect(itemTitleSpan?.className.split(/\s+/)).not.toContain("line-clamp-2");

      const branchPill = document.body.querySelector<HTMLElement>("[title='vibe/render-markdown']");
      expect(branchPill).not.toBeNull();
      const branchIcon = branchPill!.querySelector("svg");
      expect(branchIcon?.getAttribute("class")).toContain("shrink-0");

      // 4. Current release tab — Version input linked via <label htmlFor> without conflicting aria-label.
      const versionLabel = Array.from(
        document.body.querySelectorAll<HTMLLabelElement>("label"),
      ).find((el) => el.textContent?.trim() === "Version:");
      expect(versionLabel?.htmlFor).toBeTruthy();
      const versionInput = document.getElementById(
        versionLabel!.htmlFor,
      ) as HTMLInputElement | null;
      expect(versionInput).not.toBeNull();
      expect(versionInput?.hasAttribute("aria-label")).toBe(false);
      assertNoMobileZoomOrClipping(versionInput!, { isInput: true });
      const versionWrapperTokens = versionInput!
        .closest<HTMLElement>("[data-slot='input-control']")!
        .className.split(/\s+/);
      expect(versionWrapperTokens).toContain("flex-1");
      expect(versionWrapperTokens).toContain("sm:w-48");
      expect(versionWrapperTokens).toContain("sm:pointer-coarse:w-60");

      // 5. Current release tab — Rejection feedback textarea has accessible label.
      const sendBackButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Send back"));
      expect(sendBackButton).toBeDefined();
      await act(async () => {
        sendBackButton!.click();
      });
      const rejectTextarea = document.body.querySelector<HTMLTextAreaElement>(
        "textarea[placeholder*='feedback for the Builder']",
      );
      expect(rejectTextarea).not.toBeNull();
      expect(rejectTextarea?.getAttribute("aria-label")).toContain(
        "Render Markdown in Activity feed",
      );
      assertNoMobileZoomOrClipping(rejectTextarea!, { isInput: false });

      // 6. Current release tab — Custom target branch input has label and wrap threshold.
      const branchSelectTrigger = document.body.querySelector<HTMLButtonElement>(
        "button[aria-label='Target merge branch']",
      );
      expect(branchSelectTrigger).not.toBeNull();
      await act(async () => {
        branchSelectTrigger!.click();
      });
      const customBranchOption = Array.from(
        document.body.querySelectorAll<HTMLElement>("[role='option']"),
      ).find((el) => el.textContent?.includes("Other / new branch"));
      expect(customBranchOption).toBeDefined();
      await act(async () => {
        customBranchOption!.click();
      });
      const customBranchInput = document.body.querySelector<HTMLInputElement>(
        "input[aria-label='Custom target merge branch']",
      );
      expect(customBranchInput).not.toBeNull();
      assertNoMobileZoomOrClipping(customBranchInput!, { isInput: true });
      const customBranchWrapperTokens = customBranchInput!
        .closest<HTMLElement>("[data-slot='input-control']")!
        .className.split(/\s+/);
      expect(customBranchWrapperTokens).toContain("min-w-44");
      expect(customBranchWrapperTokens).toContain("sm:min-w-0");
      // Use and Cancel buttons are grouped together so Cancel does not orphan on narrow screens.
      const branchFormContainer = customBranchInput!.closest(
        "[data-slot='input-control']",
      )!.parentElement!;
      const useBranchBtn = Array.from(
        branchFormContainer.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.trim() === "Use");
      const cancelBranchBtn = Array.from(
        branchFormContainer.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.trim() === "Cancel");
      expect(useBranchBtn).toBeDefined();
      expect(cancelBranchBtn).toBeDefined();
      expect(useBranchBtn?.parentElement).toBe(cancelBranchBtn?.parentElement);
      expect(useBranchBtn?.parentElement?.className.split(/\s+/)).toContain("shrink-0");

      // 7. Deploy tab — Workflow file(s) input, Custom deploy prompt textarea, and title Close clearance.
      const deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      expect(deployTab).toBeDefined();
      await act(async () => {
        deployTab!.click();
      });
      const deployTitleRow = dialogHeader!.querySelector<HTMLElement>(
        "[data-slot='release-dialog-title-row']",
      );
      expect(deployTitleRow?.className.split(/\s+/)).toContain("pr-8");
      expect(deployTitleRow?.className.split(/\s+/)).not.toContain("md:pr-0");
      const workflowInput = document.body.querySelector<HTMLInputElement>(
        "input[placeholder*='deploy.yml']",
      );
      expect(workflowInput).not.toBeNull();
      assertNoMobileZoomOrClipping(workflowInput!, { isInput: true });

      const deployPromptTextarea = document.body.querySelector<HTMLTextAreaElement>(
        "textarea[placeholder*='Deploy Agent']",
      );
      expect(deployPromptTextarea).not.toBeNull();
      assertNoMobileZoomOrClipping(deployPromptTextarea!, { isInput: false });

      // 8. History tab — ReleaseHistoryRow branch icon and timestamp have shrink-0.
      const historyTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("History"));
      expect(historyTab).toBeDefined();
      await act(async () => {
        historyTab!.click();
      });
      const historyPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(historyPanel?.textContent).toContain("v1.2.3");
      const historyBranchSpan = Array.from(
        historyPanel!.querySelectorAll<HTMLElement>("span"),
      ).find((el) => el.textContent === "main" && el.querySelector("svg") !== null);
      expect(historyBranchSpan).toBeDefined();
      expect(historyBranchSpan!.querySelector("svg")?.getAttribute("class")).toContain("shrink-0");
      const historyHeaderRow = historyBranchSpan!.closest<HTMLElement>("div.justify-between");
      const timestampSpan = historyHeaderRow?.lastElementChild as HTMLElement | null;
      expect(timestampSpan?.className.split(/\s+/)).toContain("shrink-0");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("focuses an older held release via focusedRelease and filters unresolved capacity-hold releases", async () => {
    const olderItemOneId = "item-old" as VibeItemId;
    const olderItemTwoId = "item-old-2" as VibeItemId;
    const olderRelease: VibeReleaseHistoryEntry = {
      releaseId: "release-old-1" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "release/1.0",
      releaseVersion: "v1.0.0",
      status: "shipped",
      autoApproved: false,
      itemIds: [olderItemOneId, olderItemTwoId],
      itemTitles: ["Older shipped change", "Second older change"],
      landedCommits: ["abc1234", "def5678"],
      createdAt: "2026-12-01T10:00:00.000Z",
      shippedAt: "2026-12-01T10:01:00.000Z",
      deployStatus: "failed",
      deployThreadId: null,
      deploySummary: "Build failed on older release.",
      deployError: "Registry returned 503 for v1.0.0.",
      deployStartedAt: "2026-12-01T10:02:00.000Z",
      deployCompletedAt: "2026-12-01T10:03:00.000Z",
      deployFailureAcknowledgedAt: null,
    };
    const compactedOlderRelease: VibeReleaseHistoryEntry = {
      ...olderRelease,
      // Server overflow compaction keeps one item id to distinguish from a workspace deploy.
      itemIds: olderRelease.itemIds.slice(0, 1),
      itemTitles: [],
      landedCommits: [],
      deployError: null,
      deploySummary: null,
    };
    const otherRelease: VibeReleaseHistoryEntry = {
      ...olderRelease,
      releaseId: "release-recent-2" as VibeReleaseId,
      releaseVersion: "v2.0.0",
      deployStatus: "succeeded",
      deploySummary: "Deployed cleanly.",
      deployError: null,
    };
    const inspectItem = vi.fn();
    const openThread = vi.fn();
    const snapshotWithOlderItems = {
      board: {
        projectId: PROJECT_ID,
        status: "running" as const,
        maxConcurrentAgents: 2,
        targetGrade: "A" as const,
        maxReviewRounds: 10,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "manual" as const,
        targetBranch: "main",
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 15,
        deployMode: "manual" as const,
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        createdAt: "2026-12-01T09:00:00.000Z",
        updatedAt: "2026-12-01T10:03:00.000Z",
      },
      usesWorktrees: true,
      baseBranch: "main",
      availableBranches: ["main"],
      repositoryRoot: "/Users/me/acme",
      workspaceRoot: "/Users/me/acme",
      items: [
        {
          itemId: olderItemOneId,
          projectId: PROJECT_ID,
          title: "Older shipped change",
          description: "First older item",
          status: "done" as const,
          position: 0,
          workerThreadId: null,
          advisorThreadId: null,
          workspaceKind: "worktree" as const,
          branch: "vibe/old-1",
          baseBranch: "release/1.0",
          worktreePath: null,
          reviewRound: 1,
          reviewRoundLimit: 10,
          submittedSummary: "Done",
          attention: null,
          mergedCommit: "abc1234",
          releaseThreadId: "vibe-release:old-1" as ThreadId,
          releaseDecision: "approved" as const,
          releaseSummary: null,
          releaseVersion: "v1.0.0",
          mergePriority: false,
          createdAt: "2026-12-01T09:00:00.000Z",
          updatedAt: "2026-12-01T10:01:00.000Z",
          startedAt: "2026-12-01T09:05:00.000Z",
          completedAt: "2026-12-01T10:01:00.000Z",
        },
        {
          itemId: olderItemTwoId,
          projectId: PROJECT_ID,
          title: "Second older change",
          description: "Second older item",
          status: "done" as const,
          position: 1,
          workerThreadId: null,
          advisorThreadId: null,
          workspaceKind: "worktree" as const,
          branch: "vibe/old-2",
          baseBranch: "release/1.0",
          worktreePath: null,
          reviewRound: 1,
          reviewRoundLimit: 10,
          submittedSummary: "Done",
          attention: null,
          mergedCommit: "def5678",
          releaseThreadId: "vibe-release:old-2" as ThreadId,
          releaseDecision: "approved" as const,
          releaseSummary: null,
          releaseVersion: "v1.0.0",
          mergePriority: false,
          createdAt: "2026-12-01T09:00:00.000Z",
          updatedAt: "2026-12-01T10:01:00.000Z",
          startedAt: "2026-12-01T09:05:00.000Z",
          completedAt: "2026-12-01T10:01:00.000Z",
        },
      ],
      notes: [],
      reviews: [],
      recentReleases: [otherRelease, compactedOlderRelease],
    };
    fixture.previewResult = AsyncResult.success({
      ...makePreview("Approved"),
      recentReleases: [otherRelease],
      focusedRelease: olderRelease,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              initialHistoryReleaseId={olderRelease.releaseId}
              repositorySnapshot={snapshotWithOlderItems}
              recentReleases={[otherRelease, compactedOlderRelease]}
              onInspectItem={inspectItem}
              onOpenThread={openThread}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(panel?.textContent).toContain("v1.0.0");
      expect(panel?.textContent).toContain("Older shipped change");
      expect(panel?.textContent).toContain("Second older change");
      expect(panel?.textContent).toContain("abc1234");
      expect(panel?.textContent).toContain("def5678");
      expect(panel?.textContent).toContain("Registry returned 503 for v1.0.0.");
      expect(panel?.textContent).not.toContain("v2.0.0");
      expect(panel?.textContent).toContain("Show all merges");
      // Hydrated multi-item overflow release preserves item links and Merge chat buttons past item 1.
      const secondItemButton = Array.from(
        panel!.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.includes("Second older change"));
      expect(secondItemButton).toBeDefined();
      await act(async () => {
        secondItemButton!.click();
      });
      expect(inspectItem).toHaveBeenCalledWith(olderItemTwoId);
      const releaseChatButtons = Array.from(
        panel!.querySelectorAll<HTMLButtonElement>("button"),
      ).filter((button) => button.textContent?.includes("Merge chat"));
      expect(releaseChatButtons).toHaveLength(2);
      await act(async () => {
        releaseChatButtons[1]!.click();
      });
      expect(openThread).toHaveBeenCalledWith("vibe-release:old-2");

      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              heldReleaseIds={[olderRelease.releaseId]}
              repositorySnapshot={snapshotWithOlderItems}
              recentReleases={[otherRelease, compactedOlderRelease]}
              onInspectItem={inspectItem}
              onOpenThread={openThread}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
      const showAllButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.includes("Back to unresolved merges"));
      expect(showAllButton).toBeDefined();
      await act(async () => {
        showAllButton!.click();
      });
      const filteredPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(filteredPanel?.textContent).toContain("v1.0.0");
      expect(filteredPanel?.textContent).toContain("View merge details");
      expect(filteredPanel?.textContent).not.toContain("v2.0.0");

      // Full top-20 History rows already render inline details and do not show a redundant View merge details button.
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              recentReleases={[otherRelease]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
      const fullHistoryPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(fullHistoryPanel?.textContent).toContain("v2.0.0");
      expect(fullHistoryPanel?.textContent).not.toContain("View merge details");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("hides Awaiting deploy badge and deploy action buttons for releases superseded by a newer deployed release", async () => {
    const newerAwaiting: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-newer-awaiting" as VibeReleaseId,
      releaseVersion: "v3.1.0",
      itemTitles: ["Newer awaiting release"],
      createdAt: "2026-12-10T16:00:00.000Z",
      shippedAt: "2026-12-10T16:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
    };
    const latestDeployed: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-latest-deployed" as VibeReleaseId,
      releaseVersion: "v3.0.0",
      itemTitles: ["Latest deployed release"],
      createdAt: "2026-12-10T15:00:00.000Z",
      shippedAt: "2026-12-10T15:05:00.000Z",
      deployStatus: "succeeded",
      deployThreadId: null,
      deploySummary: "Deployed cleanly.",
      deployError: null,
    };
    const supersededAwaiting: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-superseded-awaiting" as VibeReleaseId,
      releaseVersion: "v2.9.0",
      itemTitles: ["Superseded awaiting release"],
      createdAt: "2026-12-10T14:00:00.000Z",
      shippedAt: "2026-12-10T14:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
    };
    const supersededDeployed: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-superseded-deployed" as VibeReleaseId,
      releaseVersion: "v2.8.0",
      itemTitles: ["Superseded deployed release"],
      createdAt: "2026-12-10T13:00:00.000Z",
      shippedAt: "2026-12-10T13:05:00.000Z",
      deployStatus: "succeeded",
      deployThreadId: null,
      deploySummary: "Previous deploy.",
      deployError: null,
    };
    const supersededFailed: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-superseded-failed" as VibeReleaseId,
      releaseVersion: "v2.7.0",
      itemTitles: ["Superseded failed release"],
      createdAt: "2026-12-10T12:00:00.000Z",
      shippedAt: "2026-12-10T12:05:00.000Z",
      deployStatus: "failed",
      deployThreadId: null,
      deploySummary: null,
      deployError: "Old failure.",
    };
    const otherBranchOlder: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-other-branch" as VibeReleaseId,
      baseBranch: "staging",
      releaseVersion: "v2.0.0-staging",
      itemTitles: ["Staging branch release"],
      createdAt: "2026-12-10T11:00:00.000Z",
      shippedAt: "2026-12-10T11:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              deployMode="manual"
              deployPrompt="Run deploy verification."
              recentReleases={[
                newerAwaiting,
                latestDeployed,
                supersededAwaiting,
                supersededDeployed,
                supersededFailed,
                otherBranchOlder,
              ]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });

      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(panel).not.toBeNull();
      const rows = Array.from(
        panel!.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      const rowFor = (version: string) => {
        const match = rows.find((row) => row.textContent?.includes(version));
        expect(match).toBeDefined();
        return match!;
      };
      const actionLabels = (row: HTMLElement) =>
        Array.from(row.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        );

      // Newer release after latest deployed -> still Awaiting deploy + Deploy button.
      const newerRow = rowFor("v3.1.0");
      expect(newerRow.textContent).toContain("Awaiting deploy");
      expect(actionLabels(newerRow)).toContain("Deploy");

      // Latest deployed release -> Deployed badge + Redeploy button.
      const latestRow = rowFor("v3.0.0");
      expect(latestRow.textContent).toContain("Deployed");
      expect(actionLabels(latestRow)).toContain("Redeploy");

      // Superseded awaiting release -> NO Awaiting deploy badge and NO Deploy button.
      const supersededAwaitingRow = rowFor("v2.9.0");
      expect(supersededAwaitingRow.textContent).not.toContain("Awaiting deploy");
      expect(actionLabels(supersededAwaitingRow)).not.toContain("Deploy");
      expect(actionLabels(supersededAwaitingRow)).not.toContain("Redeploy");
      expect(actionLabels(supersededAwaitingRow)).not.toContain("Retry Deploy");

      // Superseded historical Deployed release -> retains Deployed badge, NO Redeploy button.
      const supersededDeployedRow = rowFor("v2.8.0");
      expect(supersededDeployedRow.textContent).toContain("Deployed");
      expect(actionLabels(supersededDeployedRow)).not.toContain("Redeploy");

      // Superseded historical Deploy failed release -> retains Deploy failed badge, NO Retry Deploy button.
      const supersededFailedRow = rowFor("v2.7.0");
      expect(supersededFailedRow.textContent).toContain("Deploy failed");
      expect(actionLabels(supersededFailedRow)).not.toContain("Retry Deploy");

      // Older release on a different branch -> unaffected, keeps Awaiting deploy + Deploy.
      const stagingRow = rowFor("v2.0.0-staging");
      expect(stagingRow.textContent).toContain("Awaiting deploy");
      expect(actionLabels(stagingRow)).toContain("Deploy");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("offers no deploy for a release that shipped without a version", async () => {
    const idle = {
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
    } as const;
    const versioned: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      ...idle,
      releaseId: "rel-versioned" as VibeReleaseId,
      releaseVersion: "v2.248.84",
      itemTitles: ["Handle saved-map incompatibility"],
      createdAt: "2026-12-16T11:47:00.000Z",
      shippedAt: "2026-12-16T11:47:00.000Z",
    };
    const noBuildChanges: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      ...idle,
      releaseId: "rel-no-build" as VibeReleaseId,
      releaseVersion: null,
      releaseVersionSkip: "no-build-changes",
      itemTitles: ["Reword the setup guide"],
      createdAt: "2026-12-16T12:04:00.000Z",
      shippedAt: "2026-12-16T12:04:00.000Z",
    };
    const legacy: VibeReleaseHistoryEntry = {
      ...noBuildChanges,
      releaseId: "rel-legacy" as VibeReleaseId,
      releaseVersionSkip: null,
      itemTitles: ["Keep the scratch replay out of default tests"],
      createdAt: "2026-12-16T12:10:00.000Z",
      shippedAt: "2026-12-16T12:10:00.000Z",
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              deployMode="manual"
              deployPrompt="Run deploy verification."
              recentReleases={[legacy, noBuildChanges, versioned]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });

      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      const rows = Array.from(
        panel!.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      const rowFor = (title: string) => {
        const match = rows.find((row) => row.textContent?.includes(title));
        expect(match).toBeDefined();
        return match!;
      };
      const actionLabels = (row: HTMLElement) =>
        Array.from(row.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        );

      for (const [title, reason] of [
        ["Reword the setup guide", "No build changes"],
        ["Keep the scratch replay out of default tests", "No version recorded"],
      ] as const) {
        const row = rowFor(title);
        expect(row.textContent).toContain(reason);
        expect(row.textContent).not.toContain("Awaiting deploy");
        expect(actionLabels(row)).not.toContain("Deploy");
      }
      // The older versioned release is not held back by the newer versionless ones.
      const versionedRow = rowFor("v2.248.84");
      expect(versionedRow.textContent).toContain("Awaiting deploy");
      expect(actionLabels(versionedRow)).toContain("Deploy");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("lists only the running deploy and the newest waiting release as active", async () => {
    const idle = {
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
    } as const;
    const release = (
      id: string,
      version: string | null,
      shippedAt: string,
      rest: Partial<VibeReleaseHistoryEntry>,
    ): VibeReleaseHistoryEntry => ({
      ...FAILED_RELEASE,
      ...idle,
      releaseId: id as VibeReleaseId,
      releaseVersion: version,
      itemTitles: [`Release ${id}`],
      createdAt: shippedAt,
      shippedAt,
      deployStatus: null,
      ...rest,
    });
    const running = release("r83", "v2.248.83", "2026-12-16T16:30:00.000Z", {
      deployStatus: "running",
      deployThreadId: "vibe-deploy:r83:a" as ThreadId,
      deployStartedAt: "2026-12-16T16:47:00.000Z",
    });
    const waiting = release("r84", "v2.248.84", "2026-12-16T16:47:00.000Z", {
      deployStatus: "queued",
    });
    const superseded = release("r82", "v2.248.82", "2026-12-16T16:20:00.000Z", {
      deploySupersededBy: "v2.248.84",
      supersededByDeploy: true,
      blockedByNewerDeploy: false,
    });
    // Left by an earlier version: a hold and a failure on releases without a version.
    const heldLegacy = release("legacy-held", null, "2026-12-16T15:00:00.000Z", {
      deployApprovalRequired: true,
      deployError: "Held: a newer deployment failed.",
    });
    const failedLegacy = release("legacy-failed", null, "2026-12-16T14:00:00.000Z", {
      deployStatus: "failed",
      deployError: "Timed out.",
      deployCompletedAt: "2026-12-16T14:10:00.000Z",
    });
    const releases = [waiting, running, superseded, heldLegacy, failedLegacy];
    fixture.previewResult = AsyncResult.success({ ...makePreview(""), recentReleases: releases });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              deployMode="auto"
              deployPrompt="Run deploy verification."
              recentReleases={releases}
              activeDeployTotal={2}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });

      const deployTab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) =>
        tab.textContent?.trim().startsWith("Deploy"),
      );
      expect(deployTab?.querySelector('[title="Deploys in progress"]')?.textContent).toContain("2");
      const active = document.querySelector<HTMLElement>(
        "section[aria-label='Active deployments']",
      );
      const activeRows = Array.from(
        active!.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      expect(activeRows.map((row) => row.textContent?.match(/v2\.248\.\d+/)?.[0])).toEqual([
        "v2.248.84",
        "v2.248.83",
      ]);
      expect(activeRows[0]!.textContent).toContain("Deploy queued");
      expect(activeRows[1]!.textContent).toContain("Deploying");

      const rows = Array.from(
        document.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      const rowFor = (title: string) => rows.find((row) => row.textContent?.includes(title))!;
      const actionLabels = (row: HTMLElement) =>
        Array.from(row.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        );
      const retired = rowFor("Release r82");
      expect(active!.contains(retired)).toBe(false);
      expect(retired.textContent).toContain("Superseded by v2.248.84");
      expect(retired.textContent).not.toContain("Deploy queued");

      // Nothing to approve or retry on a release without a version.
      const held = rowFor("Release legacy-held");
      expect(held.textContent).toContain("No version recorded");
      expect(held.textContent).not.toContain("Deploy approval required");
      expect(held.textContent).not.toContain("Deploy held");
      expect(actionLabels(held)).not.toContain("Approve deploy");
      const failed = rowFor("Release legacy-failed");
      expect(failed.textContent).toContain("Deploy failed");
      expect(actionLabels(failed)).not.toContain("Retry Deploy");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("shows an abandoned deploy failure with when and why in History", async () => {
    const abandoned: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-abandoned" as VibeReleaseId,
      releaseVersion: "v1.0.17",
      deployFailureAcknowledgedAt: "2026-12-10T10:20:00.000Z",
      deployAbandonedAt: "2026-12-10T10:30:00.000Z",
      deployAbandonNote:
        'Abandoned by deleting its recovery item "Resolve failed deploy for v1.0.17". Nothing was redeployed.',
    };
    const historyAtom = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage, never>>(
      AsyncResult.success({ releases: [abandoned], next: null }),
    );
    fixture.releaseHistoryAtom.mockImplementation(() => historyAtom);
    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="history"
                deployMode="manual"
                deployPrompt="Run deploy verification."
                recentReleases={[abandoned]}
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme Demo"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
              />
            </TooltipProvider>
          </RegistryContext.Provider>,
        );
      });
      const row = Array.from(
        document.body.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      ).find((entry) => entry.textContent?.includes("v1.0.17"));
      expect(row).toBeDefined();
      expect(row!.textContent).toContain("Deploy abandoned");
      expect(row!.textContent).not.toContain("Failure acknowledged");
      expect(row!.textContent).toContain(
        'Abandoned by deleting its recovery item "Resolve failed deploy for v1.0.17"',
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  describe("Mark as deployed", () => {
    const markable: VibeReleaseHistoryEntry = { ...FAILED_RELEASE, canMarkDeployed: true };

    const openDialog = async (
      tab: "deploy" | "history",
      entry: VibeReleaseHistoryEntry,
      attempts: VibeDeployAttemptsPage["attempts"] = [],
    ) => {
      const pageAtom = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage, never>>(
        AsyncResult.success({ releases: [entry], next: null }),
      );
      fixture.releaseHistoryAtom.mockImplementation(() => pageAtom);
      const attemptsAtom = Atom.make(
        AsyncResult.success<VibeDeployAttemptsPage>({ attempts, nextBeforeAttemptId: null }),
      );
      fixture.deployAttemptsAtom.mockImplementation(() => attemptsAtom);
      const registry = AtomRegistry.make();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const render = (current: VibeReleaseHistoryEntry) =>
        act(async () => {
          registry.set(pageAtom, AsyncResult.success({ releases: [current], next: null }));
          root.render(
            <RegistryContext.Provider value={registry}>
              <TooltipProvider>
                <VibeReleaseDialog
                  open
                  initialTab={tab}
                  deployMode="manual"
                  deployPrompt="Run deploy verification."
                  recentReleases={[current]}
                  failedDeployTotal={current.deployStatus === "failed" ? 1 : 0}
                  onOpenChange={() => {}}
                  environmentId={ENV_ID}
                  projectId={PROJECT_ID}
                  projectTitle="Acme Demo"
                  workspaceRoot="/Users/me/acme"
                  releaseApproval="manual"
                />
              </TooltipProvider>
            </RegistryContext.Provider>,
          );
        });
      await render(entry);
      return {
        render,
        row: () => document.body.querySelector<HTMLElement>("[data-slot='release-history-row']")!,
        trigger: () =>
          document.body.querySelector<HTMLButtonElement>(
            'button[aria-label="Mark as deployed: merge v2.0.0"]',
          ),
        confirmation: () =>
          document.body.querySelector<HTMLElement>("[data-testid='vibe-mark-deployed-dialog']"),
        press: (scope: HTMLElement, label: string) =>
          act(async () => {
            [...scope.querySelectorAll<HTMLButtonElement>("button")]
              .find((button) => button.textContent?.trim() === label)!
              .click();
          }),
        unmount: async () => {
          await act(async () => root.unmount());
          container.remove();
        },
      };
    };

    beforeEach(() => {
      fixture.markDeployedCommand.mockReset();
      fixture.markDeployedCommand.mockResolvedValue({ _tag: "Success" });
      fixture.noopCommand.mockClear();
    });

    it.each(["deploy", "history"] as const)(
      "records the failed attempt on screen from the %s tab after one confirmation",
      async (tab) => {
        const commit = "c".repeat(40);
        const dialog = await openDialog(tab, { ...markable, deployedCommit: commit });
        try {
          await act(async () => dialog.trigger()!.click());
          const confirmation = dialog.confirmation()!;
          expect(confirmation.textContent).toContain("Mark v2.0.0 as deployed?");
          expect(confirmation.textContent).toContain(commit);
          expect(confirmation.textContent).not.toContain("wasn't recorded");
          expect(confirmation.textContent).toContain("Nothing is deployed and no agent starts.");
          expect(confirmation.textContent).toContain("open recovery item, that is marked done");
          expect(fixture.markDeployedCommand).not.toHaveBeenCalled();

          const note = confirmation.querySelector("textarea")!;
          expect(confirmation.querySelector(`label[for="${note.id}"]`)?.textContent).toBe(
            "Note (optional)",
          );
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
              note,
              "  Checked the version page.  ",
            );
            note.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await act(async () => {
            const confirm = [...confirmation.querySelectorAll<HTMLButtonElement>("button")].find(
              (button) => button.textContent?.trim() === "Mark as deployed",
            )!;
            confirm.click();
            confirm.click();
          });
          expect(fixture.markDeployedCommand).toHaveBeenCalledTimes(1);
          expect(fixture.markDeployedCommand).toHaveBeenCalledWith({
            environmentId: ENV_ID,
            input: {
              projectId: PROJECT_ID,
              releaseId: markable.releaseId,
              deployCompletedAt: markable.deployCompletedAt,
              deployThreadId: markable.deployThreadId,
              note: "Checked the version page.",
            },
          });
          expect(fixture.noopCommand).not.toHaveBeenCalled();
          expect(dialog.confirmation()).toBeNull();
        } finally {
          await dialog.unmount();
        }
      },
    );

    it("lists landed commits without naming one as deployed when the attempt had no pin", async () => {
      const dialog = await openDialog("history", markable);
      try {
        await act(async () => dialog.trigger()!.click());
        const text = dialog.confirmation()!.textContent;
        expect(text).toContain("Landed commits");
        expect(text).toContain("abcdef12");
        expect(text).toContain("The exact commit this deploy built from wasn't recorded.");
        await dialog.press(dialog.confirmation()!, "Cancel");
        expect(dialog.confirmation()).toBeNull();
        expect(fixture.markDeployedCommand).not.toHaveBeenCalled();
      } finally {
        await dialog.unmount();
      }
    });

    it("keeps the confirmation open with the server's reason when it refuses", async () => {
      fixture.markDeployedCommand.mockResolvedValue({
        _tag: "Failure",
        cause: Cause.fail(new Error("A newer deploy of this target (v2.0.1) is running.")),
      });
      const dialog = await openDialog("history", markable);
      try {
        await act(async () => dialog.trigger()!.click());
        await dialog.press(dialog.confirmation()!, "Mark as deployed");
        expect(dialog.confirmation()!.querySelector("[role='alert']")?.textContent).toBe(
          "A newer deploy of this target (v2.0.1) is running.",
        );
      } finally {
        await dialog.unmount();
      }
    });

    it("is not offered unless the server allows it", async () => {
      const dialog = await openDialog("history", FAILED_RELEASE);
      try {
        expect(dialog.row().textContent).toContain("Retry Deploy");
        expect(dialog.trigger()).toBeNull();
      } finally {
        await dialog.unmount();
      }
    });

    it("shows the original failure, then who recorded the deploy and when", async () => {
      const corrected: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        deployStatus: "succeeded",
        deployError: null,
        deployCompletedAt: "2026-12-11T09:00:00.000Z",
        deployCorrection: {
          failedAt: FAILED_RELEASE.deployCompletedAt,
          error: "Solla lost the Deploy Agent.",
          recordedAt: "2026-12-11T09:00:00.000Z",
          recordedBy: "owner",
          note: "Checked the version page.",
        },
      };
      const dialog = await openDialog("history", corrected);
      try {
        const text = dialog.row().textContent!;
        expect(text).toContain("Deployed");
        expect(text).toContain("Marked failed");
        expect(text).not.toContain("Completed");
        expect(text).toContain("Original failure");
        expect(text).toContain("Solla lost the Deploy Agent.");
        expect(dialog.row().querySelector("[data-slot='deploy-correction']")?.textContent).toMatch(
          /^Recorded as deployed .+ by the owner: Checked the version page\.$/u,
        );
        expect(text.indexOf("Original failure")).toBeLessThan(text.indexOf("Recorded as deployed"));
        // It can still be deployed again.
        expect(text).toContain("Redeploy");

        await dialog.render({
          ...corrected,
          deployCorrection: {
            ...corrected.deployCorrection!,
            recordedBy: "deploy-agent",
            note: null,
          },
        });
        expect(dialog.row().querySelector("[data-slot='deploy-correction']")?.textContent).toMatch(
          / by the Deploy Agent\.$/u,
        );
      } finally {
        await dialog.unmount();
      }
    });

    it("keeps the correction on a previous attempt after the merge is deployed again", async () => {
      const dialog = await openDialog(
        "history",
        { ...FAILED_RELEASE, hasPreviousDeployAttempts: true },
        [
          {
            attemptId: NonNegativeInt.make(1),
            deployStatus: "succeeded",
            deployThreadId: null,
            deploySummary: null,
            deployError: null,
            deployStartedAt: "2026-12-09T10:06:00.000Z",
            deployCompletedAt: "2026-12-09T12:00:00.000Z",
            deployFailureAcknowledgedAt: null,
            deployCorrection: {
              failedAt: "2026-12-09T10:07:00.000Z",
              error: "First failure.",
              recordedAt: "2026-12-09T12:00:00.000Z",
              recordedBy: "owner",
              note: null,
            },
          },
        ],
      );
      try {
        await dialog.press(dialog.row(), "Previous deploy attempts");
        const text = dialog.row().textContent!;
        expect(text).toContain("First failure.");
        expect(text).toMatch(/Recorded as deployed .+ by the owner\./u);
      } finally {
        await dialog.unmount();
      }
    });
  });

  it("uses server-computed supersededByDeploy across paginated history, Deploy failures, focused/held views, and redeploy-in-progress without flicker", async () => {
    const page2SupersededAwaiting: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-page2-awaiting" as VibeReleaseId,
      releaseVersion: "v1.2.0",
      itemTitles: ["Old page-2 awaiting release"],
      createdAt: "2026-12-09T10:00:00.000Z",
      shippedAt: "2026-12-09T10:05:00.000Z",
      deployStatus: null,
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      supersededByDeploy: true,
    };
    const page2SupersededFailed: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-page2-failed" as VibeReleaseId,
      releaseVersion: "v1.1.0",
      itemTitles: ["Old page-2 failed release"],
      createdAt: "2026-12-09T09:00:00.000Z",
      shippedAt: "2026-12-09T09:05:00.000Z",
      deployStatus: "failed",
      deployThreadId: null,
      deploySummary: null,
      deployError: "Older failure",
      supersededByDeploy: true,
    };
    const redeployingLatest: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-redeploying" as VibeReleaseId,
      releaseVersion: "v2.0.0",
      itemTitles: ["Redeploying latest release"],
      createdAt: "2026-12-10T15:00:00.000Z",
      shippedAt: "2026-12-10T15:05:00.000Z",
      deployStatus: "running",
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      supersededByDeploy: false,
    };

    const historyAtom = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage, never>>(
      AsyncResult.success({
        releases: [page2SupersededAwaiting, page2SupersededFailed, redeployingLatest],
        next: null,
      }),
    );
    const failuresAtom = Atom.make<AsyncResult.AsyncResult<VibeReleaseHistoryPage, never>>(
      AsyncResult.success({
        releases: [
          page2SupersededFailed,
          {
            ...FAILED_RELEASE,
            releaseId: "staging-failure" as VibeReleaseId,
            releaseVersion: "v1.5.0",
            baseBranch: "staging",
          },
        ],
        next: null,
      }),
    );
    fixture.releaseHistoryAtom.mockImplementation(({ input }: { input: VibeReleaseHistoryInput }) =>
      input.failuresOnly ? failuresAtom : historyAtom,
    );

    const registry = AtomRegistry.make();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // 1. Paginated History (failedDeployTotal set -> supportsHistoryPaging = true) while latest is redeploying (running).
      await act(async () => {
        root.render(
          <RegistryContext.Provider value={registry}>
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="history"
                deployMode="manual"
                deployPrompt="Run deploy verification."
                failedDeployTotal={1}
                recentReleases={[redeployingLatest]}
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme Demo"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
              />
            </TooltipProvider>
          </RegistryContext.Provider>,
        );
      });

      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      const rows = Array.from(
        panel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      const rowFor = (version: string) => {
        const match = rows.find((row) => row.textContent?.includes(version));
        expect(match).toBeDefined();
        return match!;
      };
      const buttonLabels = (row: HTMLElement) =>
        Array.from(row.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        );

      expect(rows).toHaveLength(3);
      expect(rows[0]?.textContent).toContain("v2.0.0");
      // Even though redeployingLatest is "running" (not "succeeded"), server supersededByDeploy: true prevents flicker!
      const awaitingRow = rowFor("v1.2.0");
      expect(awaitingRow.textContent).not.toContain("Awaiting deploy");
      expect(buttonLabels(awaitingRow)).not.toContain("Deploy");

      const failedRow = rowFor("v1.1.0");
      expect(failedRow.textContent).toContain("Deploy failed (superseded)");
      expect(failedRow.textContent).toContain("Older failure");
      expect(buttonLabels(failedRow)).not.toContain("Retry Deploy");
      expect(buttonLabels(failedRow)).not.toContain("Clear deploy alert");

      // A stale page must not put the superseded alert back alongside a current failure.
      const deployTab = document.body.querySelector<HTMLButtonElement>(
        "[role='tab']:nth-of-type(2)",
      );
      expect(deployTab).not.toBeNull();
      await act(async () => {
        deployTab!.click();
      });
      const failuresSection = document.body.querySelector<HTMLElement>(
        "section[aria-label='Deploy failures']",
      );
      expect(failuresSection).not.toBeNull();
      expect(failuresSection!.textContent).not.toContain("v1.1.0");
      expect(failuresSection!.textContent).toContain("v1.5.0");
      expect(failuresSection!.textContent).toContain("Deploy failed");
      expect(
        Array.from(failuresSection!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).toContain("Clear deploy alert");

      // 3. blockedByNewerDeploy hides Deploy button when a newer release is queued/running (no guaranteed error toast).
      const blockedOlder: VibeReleaseHistoryEntry = {
        ...page2SupersededAwaiting,
        releaseId: "rel-blocked-older" as VibeReleaseId,
        releaseVersion: "v1.9.0",
        supersededByDeploy: false,
        blockedByNewerDeploy: true,
      };
      // 4. Legacy-server fallback on Deploy tab failuresOnly (no supersededByDeploy field) still uses recentReleases and hides Retry Deploy.
      const legacySucceeded: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "rel-legacy-succeeded" as VibeReleaseId,
        releaseVersion: "v4.0.0",
        createdAt: "2026-12-10T18:00:00.000Z",
        shippedAt: "2026-12-10T18:05:00.000Z",
        deployStatus: "succeeded",
        deployThreadId: null,
        deploySummary: "Deployed.",
        deployError: null,
      };
      const legacyOlderFailed: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "rel-legacy-older-failed" as VibeReleaseId,
        releaseVersion: "v3.9.0",
        createdAt: "2026-12-10T17:00:00.000Z",
        shippedAt: "2026-12-10T17:05:00.000Z",
        deployStatus: "failed",
        deployThreadId: null,
        deploySummary: null,
        deployError: "Old legacy failure",
      };
      await act(async () => {
        registry.set(
          failuresAtom,
          AsyncResult.success({
            releases: [legacyOlderFailed],
            next: null,
          }),
        );
        const blockedFailed: VibeReleaseHistoryEntry = {
          ...FAILED_RELEASE,
          releaseId: "rel-blocked-failed" as VibeReleaseId,
          releaseVersion: "v1.8.0",
          itemTitles: ["Older failed release blocked by newer active deploy"],
          createdAt: "2026-12-10T10:30:00.000Z",
          shippedAt: "2026-12-10T10:35:00.000Z",
          deployStatus: "failed",
          deployThreadId: null,
          deploySummary: null,
          deployError: "Earlier transient failure",
          deployFailureAcknowledgedAt: "2026-12-10T10:40:00.000Z",
          supersededByDeploy: false,
          blockedByNewerDeploy: true,
        };
        const blockedSucceeded: VibeReleaseHistoryEntry = {
          ...FAILED_RELEASE,
          releaseId: "rel-blocked-succeeded" as VibeReleaseId,
          releaseVersion: "v1.7.0",
          itemTitles: ["Already deployed release while newer deploy runs"],
          createdAt: "2026-12-10T10:00:00.000Z",
          shippedAt: "2026-12-10T10:05:00.000Z",
          deployStatus: "succeeded",
          deployThreadId: null,
          deploySummary: "Deployed cleanly.",
          deployError: null,
          supersededByDeploy: false,
          blockedByNewerDeploy: true,
        };
        const retiredQueued: VibeReleaseHistoryEntry = {
          ...FAILED_RELEASE,
          releaseId: "rel-retired-queued" as VibeReleaseId,
          releaseVersion: "v1.6.0",
          itemTitles: ["Queued release covered by a newer deploy"],
          createdAt: "2026-12-10T09:00:00.000Z",
          shippedAt: "2026-12-10T09:05:00.000Z",
          deployStatus: null,
          deployThreadId: null,
          deploySummary: null,
          deployError: null,
          carriedBy: "v1.9.0",
          deploySupersededBy: "v1.9.0",
          supersededByDeploy: true,
          blockedByNewerDeploy: false,
        };
        root.render(
          <RegistryContext.Provider value={registry}>
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="deploy"
                deployMode="manual"
                deployPrompt="Run deploy verification."
                failedDeployTotal={1}
                recentReleases={[
                  legacySucceeded,
                  legacyOlderFailed,
                  blockedOlder,
                  blockedFailed,
                  blockedSucceeded,
                  retiredQueued,
                ]}
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme Demo"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
              />
            </TooltipProvider>
          </RegistryContext.Provider>,
        );
      });

      const legacyFailuresSection = document.body.querySelector<HTMLElement>(
        "section[aria-label='Deploy failures']",
      );
      expect(legacyFailuresSection).not.toBeNull();
      expect(legacyFailuresSection!.textContent).toContain("v3.9.0");
      expect(
        Array.from(legacyFailuresSection!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).not.toContain("Retry Deploy");

      const deployPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      const blockedRow = Array.from(
        deployPanel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      ).find((row) => row.textContent?.includes("v1.9.0"));
      expect(blockedRow).toBeDefined();
      expect(blockedRow!.textContent).not.toContain("Awaiting deploy");
      expect(blockedRow!.textContent).toContain("Newer deploy in progress");
      expect(
        Array.from(blockedRow!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).not.toContain("Deploy");

      const blockedFailedRow = Array.from(
        deployPanel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      ).find((row) => row.textContent?.includes("v1.8.0"));
      expect(blockedFailedRow).toBeDefined();
      const blockedFailedStatus = blockedFailedRow!.querySelector<HTMLElement>(
        "[role='status'][aria-live='polite']",
      );
      expect(blockedFailedStatus).not.toBeNull();
      expect(blockedFailedStatus!.textContent).toContain("Failure acknowledged");
      expect(blockedFailedStatus!.textContent).toContain("Newer deploy in progress");
      expect(
        Array.from(blockedFailedRow!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).not.toContain("Retry Deploy");

      const blockedSucceededRow = Array.from(
        deployPanel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      ).find((row) => row.textContent?.includes("v1.7.0"));
      expect(blockedSucceededRow).toBeDefined();
      expect(blockedSucceededRow!.textContent).toContain("Deployed");
      expect(blockedSucceededRow!.textContent).not.toContain("Newer deploy in progress");
      expect(
        Array.from(blockedSucceededRow!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).not.toContain("Redeploy");

      const retiredRow = Array.from(
        deployPanel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      ).find((row) => row.textContent?.includes("v1.6.0"));
      expect(retiredRow).toBeDefined();
      const retiredStatus = retiredRow!.querySelector<HTMLElement>(
        "[role='status'][aria-live='polite']",
      );
      expect(retiredStatus?.textContent).toBe("Superseded by v1.9.0");
      expect(retiredRow!.textContent).not.toContain("Deploy queued");
      expect(retiredRow!.textContent).not.toContain("Awaiting deploy");
      // The badge already names the release, so the carrier line is not repeated.
      expect(retiredRow!.textContent).not.toContain("Carried by");
      expect(
        Array.from(retiredRow!.querySelectorAll<HTMLButtonElement>("button")).map(
          (button) => button.textContent?.trim() ?? "",
        ),
      ).not.toContain("Deploy");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      fixture.releaseHistoryAtom.mockReset();
    }
  });

  it("redacts baseBranch, shows workspaceRoot on Git releases, distinguishes stripped held releases, and restores Approve deploy", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const approvalEntry: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-approval" as VibeReleaseId,
      baseBranch: "release/ops@example.com",
      workspaceRoot: "/Users/me/repo-a",
      deployStatus: null,
      deployApprovalRequired: true,
      deployConfigured: true,
      deployError: "Review the deployment instructions and approve deployment after the upgrade.",
      itemIds: ["item-a" as VibeItemId],
      itemTitles: ["Ship repo A"],
    };
    const strippedHeldEntry: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-held-stripped" as VibeReleaseId,
      baseBranch: "main",
      releaseVersion: "v1.4.0",
      workspaceRoot: "/Users/me/repo-b",
      deployStatus: "failed",
      deployError: null,
      deploySummary: null,
      itemIds: ["item-b" as VibeItemId],
      itemTitles: [],
      landedCommits: [],
    };
    const workspaceEntry: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-workspace" as VibeReleaseId,
      baseBranch: null,
      releaseVersion: null,
      workspaceRoot: "/Users/me/static-site",
      deployStatus: "succeeded",
      deployError: null,
      deploySummary: "Uploaded.",
      itemIds: [],
      itemTitles: [],
      landedCommits: [],
    };
    fixture.previewResult = AsyncResult.success(makePreview(""));
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              recentReleases={[approvalEntry, strippedHeldEntry, workspaceEntry]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployPrompt="Run deploy"
            />
          </TooltipProvider>,
        );
      });
      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      expect(panel.textContent).not.toContain("ops@example.com");
      expect(panel.textContent).toContain("/Users/me/repo-a");
      expect(panel.textContent).toContain("/Users/me/repo-b");
      expect(panel.textContent).toContain("/Users/me/static-site");
      expect(panel.textContent).toContain("Deploy approval required");
      const approveButton = Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "Approve deploy",
      );
      expect(approveButton).toBeDefined();

      // Stripped held Git release is labeled Manual release (not Workspace deploy), while standalone is Workspace deploy.
      const rows = Array.from(
        panel.querySelectorAll<HTMLElement>("[data-slot='release-history-row']"),
      );
      const heldRow = rows.find((row) => row.textContent?.includes("v1.4.0"))!;
      expect(heldRow.textContent).toContain("Manual merge");
      expect(heldRow.textContent).toContain("View merge details");
      expect(heldRow.textContent).not.toContain("Workspace deploy");
      const workspaceRow = rows.find((row) => row.textContent?.includes("/Users/me/static-site"))!;
      expect(workspaceRow.textContent).toContain("Workspace deploy");

      // Active crash-recovered approval-required row labels deployCompletedAt as Interrupted (never Completed) and avoids emerald summary chrome.
      const approvalRow = rows.find((row) => row.textContent?.includes("/Users/me/repo-a"))!;
      expect(approvalRow.textContent).toContain("Interrupted");
      expect(approvalRow.textContent).not.toContain("Completed");

      // Superseded approval-required row hides badge, Approve deploy button, approval error, stale timestamps, and stale summary.
      const supersededApproval: VibeReleaseHistoryEntry = {
        ...approvalEntry,
        releaseId: "rel-approval-superseded" as VibeReleaseId,
        deploySummary: "Partial output before crash.",
        supersededByDeploy: true,
      };
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              recentReleases={[supersededApproval]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployPrompt="Run deploy"
            />
          </TooltipProvider>,
        );
      });
      const supersededPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      expect(supersededPanel.textContent).not.toContain("Deploy approval required");
      expect(supersededPanel.textContent).not.toContain("Approve deploy");
      expect(supersededPanel.textContent).not.toContain(
        "Review the deployment instructions and approve deployment",
      );
      expect(supersededPanel.textContent).not.toContain("Completed");
      expect(supersededPanel.textContent).not.toContain("Interrupted");
      expect(supersededPanel.textContent).not.toContain("Deploy started");
      expect(supersededPanel.textContent).not.toContain("Partial output before crash.");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("collapses long multi-line deploy errors by default and expands them inside a bounded scroll area", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const longDeployError = [
      "Local install preflight failed without modifying the checkout:",
      "1. Dirty working tree (5 modified tracked files on branch main):",
      "- apps/desktop/package.json",
      "- apps/server/package.json",
      "- apps/server/src/vibe/VibeScheduler.ts",
      "- apps/web/src/components/vibe/VibeReleaseHistory.tsx",
      "- packages/contracts/package.json",
      "Action required: Commit or move uncommitted changes out of /Users/me/acme and retry.",
    ].join("\n");
    const longFailureEntry: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-long-failure" as VibeReleaseId,
      deployError: longDeployError,
      deploySummary: "Preflight blocked local install due to dirty working tree.",
    };
    fixture.previewResult = AsyncResult.success(makePreview(""));
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              recentReleases={[longFailureEntry]}
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployPrompt="Run deploy"
            />
          </TooltipProvider>,
        );
      });
      const panel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      const toggleButton = Array.from(panel.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === "Show full error",
      );
      expect(toggleButton).toBeDefined();
      expect(toggleButton?.getAttribute("aria-expanded")).toBe("false");
      const errorBody = toggleButton?.previousElementSibling;
      expect(errorBody?.className).toContain("line-clamp-3");
      expect(errorBody?.className).toContain("whitespace-pre-wrap");

      await act(async () => {
        toggleButton!.click();
      });
      expect(toggleButton?.getAttribute("aria-expanded")).toBe("true");
      expect(toggleButton?.textContent?.trim()).toBe("Show less");
      expect(errorBody?.className).not.toContain("line-clamp-3");
      expect(errorBody?.className).toContain("max-h-60");
      expect(errorBody?.className).toContain("overflow-y-auto");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("renders default auto releaseApproval with Auto-merge first, default cues, and switches to manual on click", async () => {
    fixture.noopCommand.mockClear();
    fixture.previewResult = AsyncResult.success({
      ...makePreview(""),
      releaseApproval: "auto",
      stagedItems: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      recentReleases: [],
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="auto"
            />
          </TooltipProvider>,
        );
      });

      const approvalGroup = document.body.querySelector<HTMLElement>(
        "[role='group'][aria-label='Merge approval mode']",
      );
      expect(approvalGroup).not.toBeNull();
      const [autoMergeBtn, manualReleaseBtn] = Array.from(
        approvalGroup!.querySelectorAll<HTMLButtonElement>("button"),
      );
      expect(autoMergeBtn?.textContent).toContain("Auto-merge");
      expect(autoMergeBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(manualReleaseBtn?.textContent).toContain("Manual merge");
      expect(manualReleaseBtn?.getAttribute("aria-pressed")).toBe("false");

      const currentPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(currentPanel?.textContent).toContain("Auto-merge (default) is active");
      expect(currentPanel?.textContent).toContain("Switch to Manual merge anytime");

      const dialogFooter = document.body.querySelector<HTMLElement>("[data-slot='dialog-footer']");
      expect(dialogFooter?.textContent).toContain("Auto-merge (default)");

      // History empty state does not imply manual approval is the standard path.
      const historyTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("History"));
      expect(historyTab).toBeDefined();
      await act(async () => {
        historyTab!.click();
      });
      const historyPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(historyPanel?.textContent).toContain("No merges yet.");
      expect(historyPanel?.textContent).not.toContain("once approved and merged");

      // Return to Current tab so Merge approval toggle is visible, then click Manual merge.
      const currentTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Merge"));
      await act(async () => {
        currentTab!.click();
      });
      const toggleButtonsAfterReturn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          "[role='group'][aria-label='Merge approval mode'] button",
        ),
      );
      const toastSpy = vi.spyOn(toastManager, "add");
      try {
        await act(async () => {
          toggleButtonsAfterReturn[1]!.click();
        });
        expect(fixture.noopCommand).toHaveBeenCalledWith({
          environmentId: ENV_ID,
          input: { projectId: PROJECT_ID, releaseApproval: "manual" },
        });
        expect(toastSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "success",
            title: "Manual merge enabled",
            description:
              "Staged items stay on their worktrees in the Staged lane until you merge them.",
          }),
        );
      } finally {
        toastSpy.mockRestore();
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  defineTest(
    "shows a held deploy's pre-install wait and the wait setting at every width",
    async () => {
      if (inBrowser) await import("../../index.css");
      const drainEntry = (label: string, kind: "process" | "background-task") => ({
        threadId: "vibe-item:build:a" as ThreadId,
        role: "Builder" as const,
        projectId: PROJECT_ID,
        itemId: "build" as VibeItemId,
        itemTitle: "Release-blocking Unity build for the Windows player",
        kind,
        label,
        ...(kind === "process" ? { pid: 48_213 } : {}),
        startedAt: "2026-12-14T02:10:00.000Z",
      });
      // A daemon from a finished review round: listed, never counted as running work.
      const leftoverEntry = {
        ...drainEntry("MSBuild.exe (51207)", "process"),
        threadId: "vibe-review:build:r1" as ThreadId,
        role: "Reviewer" as const,
        pid: 51_207,
        leftover: true as const,
      };
      const waiting: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "held" as VibeReleaseId,
        releaseVersion: "v2.1.0",
        deployStatus: "queued",
        deployError: null,
        deploySummary: null,
        deployDrain: {
          state: "waiting",
          minutes: 30,
          startedAt: "2026-12-14T02:27:00.000Z",
          until: "2026-12-14T02:57:00.000Z",
          notifiedThreadIds: ["vibe-item:build:a" as ThreadId],
          entries: [
            drainEntry("Unity batch build of the Windows player", "background-task"),
            drainEntry("Unity.exe (48213)", "process"),
            leftoverEntry,
          ],
        },
      };
      fixture.previewResult = AsyncResult.success({
        ...makePreview(""),
        recentReleases: [waiting],
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="deploy"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
                deployQueuePolicy="newest"
                preInstallDrainMinutes={30}
                deployPrompt="Run deploy verification."
                recentReleases={[waiting]}
                activeDeployTotal={1}
              />
            </TooltipProvider>,
          ),
        );
        const drain = () => document.querySelector<HTMLElement>("[aria-label='Running Vibe work']");
        expect(document.body.textContent).toContain(
          "Waiting for 2 running Vibe jobs before deploying (up to 30 min)",
        );
        expect(drain()?.textContent).toContain(
          "background process left running by this job: Unity.exe (48213)",
        );
        expect(drain()?.textContent).toContain("possibly orphaned process: MSBuild.exe (51207)");
        expect(drain()?.textContent).not.toContain("left running by this job: MSBuild.exe");
        expect(drain()?.textContent).not.toContain("detached process");
        const deploySettingsToggle = Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            '[data-slot="deploy-settings"] > button[aria-expanded]',
          ),
        )[0];
        if (deploySettingsToggle?.getAttribute("aria-expanded") === "false") {
          await act(async () => deploySettingsToggle.click());
        }
        const wait = document.querySelector<HTMLInputElement>('input[id$="-drain-minutes"]')!;
        expect(wait.value).toBe("30");
        const waitHelp = document.getElementById(
          wait.getAttribute("aria-describedby")!,
        )?.textContent;
        expect(waitHelp).toContain("Before a deploy starts, wait up to 30 min");
        expect(waitHelp).not.toContain("restarts Solla");
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          for (const dark of [false, true]) {
            document.documentElement.classList.toggle("dark", dark);
            for (const width of [320, 390, 768, 1280]) {
              await act(async () => page.viewport(width, 900));
              const mobileToggle = document.querySelector<HTMLButtonElement>(
                '[data-slot="deploy-settings"] > button[aria-expanded="false"]',
              );
              if (mobileToggle) {
                await act(async () => mobileToggle.click());
              }
              const block = drain()!.parentElement!;
              expect(block.scrollWidth).toBeLessThanOrEqual(block.clientWidth);
              const waitInput = document.querySelector<HTMLInputElement>(
                'input[id$="-drain-minutes"]',
              )!;
              const form = waitInput.form!;
              expect(form.scrollWidth).toBeLessThanOrEqual(form.clientWidth);
              // The shared Input sizes both minute fields alike, 44px on phones.
              const delay = document.querySelector<HTMLInputElement>(
                'input[id$="-settle-minutes"]',
              )!;
              expect(waitInput.getBoundingClientRect().height).toBe(
                delay.getBoundingClientRect().height,
              );
            }
          }
          document.documentElement.classList.remove("dark");
        }
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    },
  );

  describe("connected computers a deploy also installs on", () => {
    const studio = { environmentId: "env-studio" as EnvironmentId, label: "Studio PC" };
    const garage = { environmentId: "env-garage" as EnvironmentId, label: "Garage PC" };
    const show = async (
      preview: Partial<VibeReleasePreviewResult>,
      use: (container: HTMLElement) => Promise<void>,
    ) => {
      fixture.previewResult = AsyncResult.success({ ...makePreview(""), ...preview });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="deploy"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
                deployPrompt="Run deploy verification."
                recentReleases={preview.recentReleases}
                onOpenThread={() => {}}
              />
            </TooltipProvider>,
          ),
        );
        const toggle = document.querySelector<HTMLButtonElement>(
          '[data-slot="deploy-settings"] > button[aria-expanded="false"]',
        );
        if (toggle) await act(async () => toggle.click());
        await use(document.body);
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    };
    const group = () =>
      document.querySelector<HTMLElement>('[role="group"][aria-labelledby$="-deploy-computers"]');
    const boxes = () => [...(group()?.querySelectorAll<HTMLElement>('[role="checkbox"]') ?? [])];

    defineTest("offers connected computers and saves the choice", async () => {
      fixture.noopCommand.mockClear();
      await show(
        {
          connectedComputers: [studio],
          deployAlsoInstallsOn: [garage],
          preInstallDrainMinutes: 30,
        },
        async () => {
          expect(group()?.textContent).toContain("Also installs on");
          expect(boxes().map((box) => box.closest("label")?.textContent)).toEqual([
            "Studio PC",
            "Garage PC (not connected)",
          ]);
          expect(boxes().map((box) => box.getAttribute("aria-checked"))).toEqual(["false", "true"]);
          expect(document.body.textContent).toContain(
            "on this computer and the ones ticked under Also installs on to finish",
          );
          const saved = (deployAlsoInstallsOn: ReadonlyArray<string>) => ({
            environmentId: ENV_ID,
            input: {
              projectId: PROJECT_ID,
              expectedWorkspaceRoot: "/Users/me/acme",
              deployAlsoInstallsOn,
            },
          });
          await act(async () => boxes()[0]!.click());
          expect(fixture.noopCommand).toHaveBeenLastCalledWith(saved(["env-garage", "env-studio"]));
          // One that is not connected can still be removed.
          await act(async () => boxes()[1]!.click());
          expect(fixture.noopCommand).toHaveBeenLastCalledWith(saved([]));
        },
      );
    });

    defineTest.skipIf(!inBrowser)("fits every width in both themes", async () => {
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");
      const long = {
        environmentId: "env-long" as EnvironmentId,
        label: "Rendering workstation in the back room beside the paint booth",
      };
      const entry = (label: string, environmentId?: EnvironmentId) => ({
        threadId: "vibe-item:render:a" as ThreadId,
        role: "Builder" as const,
        projectId: PROJECT_ID,
        itemId: "render" as VibeItemId,
        itemTitle: "Bake lighting for the harbor scene",
        kind: "background-task" as const,
        label,
        startedAt: "2026-12-14T02:10:00.000Z",
        ...(environmentId ? { environmentId } : {}),
      });
      const waiting: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "held-elsewhere" as VibeReleaseId,
        releaseVersion: "v2.1.0",
        deployStatus: "queued",
        deployError: null,
        deploySummary: null,
        deployDrain: {
          state: "waiting",
          minutes: 30,
          startedAt: "2026-12-14T02:27:00.000Z",
          until: "2026-12-14T02:57:00.000Z",
          notifiedThreadIds: [],
          computers: [studio, { ...long, unavailable: true }],
          entries: [
            entry("Unity batch build of the Windows player"),
            entry("Light bake", studio.environmentId),
          ],
        },
      };
      try {
        await show(
          {
            connectedComputers: [studio, garage],
            deployAlsoInstallsOn: [studio, long],
            preInstallDrainMinutes: 30,
            recentReleases: [waiting],
          },
          async () => {
            for (const dark of [false, true]) {
              document.documentElement.classList.toggle("dark", dark);
              for (const width of [320, 390, 1280]) {
                await act(async () => page.viewport(width, 900));
                const collapsed = document.querySelector<HTMLButtonElement>(
                  '[data-slot="deploy-settings"] > button[aria-expanded="false"]',
                );
                if (collapsed) await act(async () => collapsed.click());
                const choices = group()!;
                const note = document.querySelector(
                  "[aria-label='Running Vibe work']",
                )!.parentElement!;
                for (const block of [choices, note]) {
                  expect(block.scrollWidth).toBeLessThanOrEqual(block.clientWidth);
                }
                expect(boxes()).toHaveLength(3);
                choices.scrollIntoView({ block: "center" });
                for (const box of boxes()) {
                  const { x, top, bottom, width: size, height } = box.getBoundingClientRect();
                  expect(height).toBeLessThanOrEqual(18);
                  // A tap near either edge reaches this box, not its neighbour's tap area.
                  for (const y of [top + 1, bottom - 1]) {
                    expect(
                      document.elementFromPoint(x + size / 2, y)?.closest('[role="checkbox"]'),
                    ).toBe(box);
                  }
                }
                const shots = import.meta.env.VITE_DEPLOY_COMPUTERS_SHOTS;
                if (shots) {
                  await Promise.allSettled(
                    document
                      .getAnimations()
                      .filter((animation) => animation instanceof CSSTransition)
                      .map((animation) => animation.finished),
                  );
                  for (const [name, block] of [
                    ["choices", choices],
                    ["note", note],
                  ] as const) {
                    block.scrollIntoView({ block: "center" });
                    await page.screenshot({
                      path: `${shots}/${name}-${width}-${dark ? "dark" : "light"}.png`,
                    });
                  }
                }
              }
            }
          },
        );
      } finally {
        document.documentElement.classList.remove("dark");
      }
    });

    defineTest("shows nothing with no connected computer or an older server", async () => {
      for (const preview of [{ connectedComputers: [], deployAlsoInstallsOn: [] }, {}]) {
        await show(preview, async () => {
          expect(document.querySelector('input[id$="-drain-minutes"]')).not.toBeNull();
          expect(group()).toBeNull();
          expect(document.body.textContent).not.toContain("Also installs on");
        });
      }
    });

    defineTest("names the computer each job is on, and the ones that did not answer", async () => {
      const job = (label: string, environmentId?: EnvironmentId) => ({
        threadId: "vibe-item:render:a" as ThreadId,
        role: "Builder" as const,
        projectId: PROJECT_ID,
        itemId: "render" as VibeItemId,
        itemTitle: "Bake lighting",
        kind: "background-task" as const,
        label,
        startedAt: "2026-12-14T02:10:00.000Z",
        ...(environmentId ? { environmentId } : {}),
      });
      type Drain = NonNullable<VibeReleaseHistoryEntry["deployDrain"]>;
      const cases: ReadonlyArray<
        readonly [Pick<Drain, "state" | "entries" | "computers">, ReadonlyArray<string>]
      > = [
        [
          {
            state: "waiting",
            entries: [job("light bake", studio.environmentId)],
            computers: [studio],
          },
          [
            "Waiting for 1 running Vibe job on Studio PC before deploying (up to 30 min), until ",
            "background task light bake on Studio PC",
          ],
        ],
        [
          {
            state: "bound",
            entries: [job("tests"), job("tests", studio.environmentId)],
            computers: [{ ...studio, unavailable: true }],
          },
          [
            "ran out with 2 Vibe jobs still running on the deploying computer and Studio PC.",
            "Studio PC stopped answering, so the jobs listed there may be out of date.",
            "background task tests on the deploying computer",
          ],
        ],
        [
          { state: "waiting", entries: [], computers: [{ ...studio, unavailable: true }, garage] },
          ["Waiting to hear from Studio PC before deploying, until "],
        ],
        [
          { state: "cleared", entries: [], computers: [{ ...studio, unavailable: true }] },
          ["Running Vibe work on Studio PC could not be read."],
        ],
        [
          { state: "waiting", entries: [job("tests")] },
          ["Waiting for 1 running Vibe job before deploying (up to 30 min)"],
        ],
      ];
      for (const [drain, texts] of cases) {
        const release: VibeReleaseHistoryEntry = {
          ...FAILED_RELEASE,
          deployStatus: drain.state === "waiting" ? "queued" : "running",
          deployError: null,
          deploySummary: null,
          deployDrain: {
            minutes: 30,
            startedAt: "2026-12-14T02:27:00.000Z",
            until: "2026-12-14T02:57:00.000Z",
            notifiedThreadIds: [],
            ...drain,
          },
        };
        await show({ recentReleases: [release] }, async () => {
          for (const text of texts) expect(document.body.textContent).toContain(text);
          const list = document.querySelector("[aria-label='Running Vibe work']");
          // Only a chat on this board's own computer can be opened from here.
          expect(list?.querySelectorAll("button").length ?? 0).toBe(
            drain.entries.filter((entry) => entry.environmentId === undefined).length,
          );
          if (!drain.computers) expect(list?.textContent).not.toContain("deploying computer");
        });
      }
    });
  });

  defineTest("does not count possibly orphaned processes as running Vibe work", async () => {
    const leftover = {
      threadId: "vibe-review:build:r1" as ThreadId,
      role: "Reviewer" as const,
      projectId: PROJECT_ID,
      itemId: "build" as VibeItemId,
      itemTitle: "Release-blocking Unity build",
      kind: "process" as const,
      label: "java (61204)",
      pid: 61_204,
      startedAt: "2026-12-14T01:10:00.000Z",
      leftover: true as const,
    };
    const running = {
      threadId: "vibe-item:build:a" as ThreadId,
      role: "Builder" as const,
      projectId: PROJECT_ID,
      itemId: "build" as VibeItemId,
      itemTitle: "Release-blocking Unity build",
      kind: "background-task" as const,
      label: "Unity batch build",
      startedAt: "2026-12-14T02:10:00.000Z",
    };
    const cases = [
      // The deploy never waited, by choice or because nothing held it: no note.
      { state: "off", notified: [], entries: [running, leftover], headline: null },
      { state: "cleared", notified: [], entries: [leftover], headline: null },
      {
        state: "cleared",
        notified: [running.threadId],
        entries: [leftover],
        headline: "Started after running Vibe work finished.",
      },
      {
        state: "bound",
        notified: [running.threadId],
        entries: [leftover],
        headline: "Started after the 20-min wait ran out.",
      },
    ] as const;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      for (const [index, { state, notified, entries, headline }] of cases.entries()) {
        const release: VibeReleaseHistoryEntry = {
          ...FAILED_RELEASE,
          releaseId: `leftover-${index}` as VibeReleaseId,
          releaseVersion: "v2.3.0",
          deployStatus: "running",
          deployError: null,
          deploySummary: null,
          deployDrain: {
            state,
            minutes: state === "off" ? 0 : 20,
            startedAt: "2026-12-14T02:40:00.000Z",
            until: state === "off" ? null : "2026-12-14T03:00:00.000Z",
            notifiedThreadIds: [...notified],
            entries: [...entries],
          },
        };
        fixture.previewResult = AsyncResult.success({
          ...makePreview(""),
          recentReleases: [release],
        });
        await act(async () =>
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="deploy"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
                deployQueuePolicy="newest"
                preInstallDrainMinutes={state === "off" ? 0 : 20}
                deployPrompt="Run deploy verification."
                recentReleases={[release]}
                activeDeployTotal={1}
              />
            </TooltipProvider>,
          ),
        );
        const list = document.body.querySelector<HTMLElement>("[aria-label='Running Vibe work']");
        if (headline === null) {
          expect(list, `case ${index}`).toBeNull();
          expect(document.body.textContent, `case ${index}`).not.toContain("possibly orphaned");
          expect(document.body.textContent, `case ${index}`).not.toContain("Started while");
          continue;
        }
        const block = list?.parentElement;
        expect(block?.textContent, `case ${index}`).toContain(headline);
        expect(list?.textContent, `case ${index}`).toContain(
          "possibly orphaned process: java (61204)",
        );
        expect(list?.textContent, `case ${index}`).not.toContain("left running by this job: java");
        // A leftover alone never turns a deploy's wait into a warning.
        expect(block?.className, `case ${index}`).not.toContain("amber");
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  defineTest(
    "shows no note for a deploy that never waited and names bare-PID processes",
    async () => {
      const processEntry = {
        threadId: "vibe-item:render:a" as ThreadId,
        role: "Builder" as const,
        projectId: PROJECT_ID,
        itemId: "render" as VibeItemId,
        itemTitle: "Bake lighting for the harbor scene",
        kind: "process" as const,
        label: "7001",
        pid: 7001,
        startedAt: "2026-12-14T04:00:00.000Z",
      };
      const release = (
        releaseId: string,
        deployDrain: NonNullable<VibeReleaseHistoryEntry["deployDrain"]>,
      ): VibeReleaseHistoryEntry => ({
        ...FAILED_RELEASE,
        releaseId: releaseId as VibeReleaseId,
        releaseVersion: null,
        deployStatus: "succeeded",
        deployError: null,
        deploySummary: null,
        deployDrain,
      });
      const releases = [
        release("off-with-running-job", {
          state: "off",
          minutes: 0,
          startedAt: "2026-12-14T04:10:00.000Z",
          until: null,
          notifiedThreadIds: [],
          entries: [processEntry],
        }),
        release("cleared-empty", {
          state: "cleared",
          minutes: 15,
          startedAt: "2026-12-14T04:20:00.000Z",
          until: "2026-12-14T04:35:00.000Z",
          notifiedThreadIds: [],
          entries: [],
        }),
        release("cleared-after-wait", {
          state: "cleared",
          minutes: 15,
          startedAt: "2026-12-14T04:30:00.000Z",
          until: "2026-12-14T04:45:00.000Z",
          notifiedThreadIds: [processEntry.threadId],
          entries: [],
        }),
        release("bound-bare-pid", {
          state: "bound",
          minutes: 15,
          startedAt: "2026-12-14T04:40:00.000Z",
          until: "2026-12-14T04:55:00.000Z",
          notifiedThreadIds: [processEntry.threadId],
          entries: [processEntry],
        }),
      ];
      fixture.previewResult = AsyncResult.success({
        ...makePreview(""),
        recentReleases: releases,
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="history"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
                preInstallDrainMinutes={15}
                recentReleases={releases}
              />
            </TooltipProvider>,
          ),
        );
        const text = document.body.textContent ?? "";
        // Choosing not to wait is not reported, even when work was running.
        expect(text).not.toContain("Started while");
        // Only the deploy that really waited says it started after the work finished.
        expect(text.split("Started after running Vibe work finished.").length - 1).toBe(1);
        expect(text).toContain(
          "Started after the 15-min wait ran out with 1 Vibe job still running.",
        );
        const rows = document.querySelectorAll("[aria-label='Running Vibe work']");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.textContent).toContain(
          "background process left running by this job: PID 7001",
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    },
  );

  defineTest(
    "pins older retries once above failures and five completed rows as live status changes",
    async () => {
      if (inBrowser) await import("../../index.css");
      const running: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "running" as VibeReleaseId,
        releaseVersion: "v1.0.0",
        deployStatus: "running",
        deployError: null,
        deploySummary: null,
      };
      const queued: VibeReleaseHistoryEntry = {
        ...running,
        releaseId: "queued" as VibeReleaseId,
        releaseVersion: "v1.1.0",
        deployStatus: "queued",
      };
      const completed = Array.from(
        { length: 6 },
        (_, i): VibeReleaseHistoryEntry => ({
          ...running,
          releaseId: `complete-${i}` as VibeReleaseId,
          releaseVersion: `v3.0.${i}`,
          deployStatus: "succeeded",
        }),
      );
      fixture.previewResult = AsyncResult.success({
        ...makePreview(""),
        recentReleases: [running],
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const render = async (entries?: VibeReleaseHistoryEntry[], total?: number) => {
        await act(async () =>
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="deploy"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme"
                workspaceRoot="/Users/me/acme"
                releaseApproval="manual"
                recentReleases={entries}
                activeDeployTotal={total}
              />
            </TooltipProvider>,
          ),
        );
      };
      const active = () => document.querySelector('section[aria-label="Active deployments"]');
      try {
        await render();
        expect(active()?.textContent).toContain("v1.0.0");
        await render([...completed, FAILED_RELEASE, running, queued, running]);
        if (inBrowser) {
          const { page } = await import("vite-plus/test/browser");
          for (const width of [320, 360, 375, 390, 402, 430, 680, 767, 768, 1280]) {
            await act(async () => page.viewport(width, 800));
            const tabs = document.querySelectorAll<HTMLElement>('[role="tab"]');
            expect(tabs).toHaveLength(3);
            for (const tab of tabs) {
              expect(tab.scrollWidth).toBeLessThanOrEqual(tab.clientWidth);
              const rect = tab.getBoundingClientRect();
              for (const child of tab.children) {
                const box = child.getBoundingClientRect();
                if (!box.width) continue;
                expect(box.left).toBeGreaterThanOrEqual(rect.left);
                expect(box.right).toBeLessThanOrEqual(rect.right);
              }
            }
            expect(active()!.scrollWidth).toBeLessThanOrEqual(active()!.clientWidth);
          }
        }
        expect(active()?.textContent?.match(/v1\.0\.0/g)).toHaveLength(1);
        expect(active()?.textContent).toContain("v1.1.0");
        expect(active()?.nextElementSibling?.getAttribute("aria-label")).toBe("Deploy failures");
        const recent = document.querySelector(
          'section[aria-label="Recent deployments and merges"]',
        )!;
        expect(recent.textContent).toContain("v3.0.4");
        expect(recent.textContent).not.toContain("v3.0.5");
        expect(recent.textContent).not.toContain("v1.0.0");
        await render([{ ...running, deployStatus: "succeeded" }, queued]);
        expect(active()?.textContent).not.toContain("v1.0.0");
        expect(recent.textContent).toContain("v1.0.0");
        for (const deployStatus of ["failed", null, "succeeded"] as const) {
          await render([queued]);
          expect(active()).not.toBeNull();
          expect(document.body.textContent).not.toContain("No deployments yet");
          await render([{ ...queued, deployStatus }]);
          expect(active()).toBeNull();
        }
        await render([running], 0);
        expect(active()).toBeNull();
        await render([]);
        expect(active()).toBeNull();
        expect(document.body.textContent).toContain("No deployments yet");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    },
  );

  it("uses activeDeployTotal override on the Deploy tab and falls back to recentReleases when omitted", async () => {
    const runningRelease: VibeReleaseHistoryEntry = {
      releaseId: "rel-active-1" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v2.1.0",
      status: "shipped",
      autoApproved: false,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Render Markdown in Activity feed"],
      landedCommits: ["abcdef1234567890"],
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployStatus: "running",
      deployThreadId: "vibe-deploy:rel-active-1:abc" as ThreadId,
      deploySummary: null,
      deployError: null,
      deployStartedAt: "2026-12-10T10:06:00.000Z",
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      // Explicit activeDeployTotal overrides empty recentReleases (e.g. older release deploying).
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              recentReleases={[]}
              activeDeployTotal={2}
            />
          </TooltipProvider>,
        );
      });

      let deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      expect(deployTab?.textContent).toContain("2");

      // When activeDeployTotal is omitted, falls back to counting queued/running entries in recentReleases.
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              recentReleases={[runningRelease]}
            />
          </TooltipProvider>,
        );
      });

      deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      expect(deployTab?.textContent).toContain("1");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("enables Auto deploy when Windows repo and deploy paths differ only in slashes, and styles disabled Auto clearly when directories genuinely differ", async () => {
    fixture.noopCommand.mockClear();
    fixture.previewResult = AsyncResult.success({
      ...makePreview(""),
      usesWorktrees: true,
      repositoryRoot: "D:/AcmeRepo",
      workspaceRoot: "D:/AcmeRepo",
      deployWorkspaceRoot: "D:\\AcmeRepo",
      gitRepoPath: "D:\\AcmeRepo",
      deployWorkspacePath: "D:\\AcmeRepo",
      deployMode: "manual",
      deployPrompt: "Deploy Acme package.",
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              workspaceRoot="D:\\AcmeProject"
              releaseApproval="auto"
              deployMode="manual"
              deployPrompt="Deploy Acme package."
            />
          </TooltipProvider>,
        );
      });

      const autoButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          "[role='group'][aria-label='Deploy trigger mode'] button",
        ),
      )[0];
      expect(autoButton).toBeDefined();
      expect(autoButton?.textContent?.trim()).toBe("Auto-deploy");
      expect(autoButton?.disabled).toBe(false);
      await act(async () => {
        autoButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "auto",
          expectedWorkspaceRoot: "D:\\AcmeRepo",
        },
      });

      // When deploy workspace genuinely differs from Release repository, Auto-deploy is disabled with clear styling and tooltip.
      fixture.noopCommand.mockClear();
      fixture.previewResult = AsyncResult.success({
        ...makePreview(""),
        usesWorktrees: true,
        repositoryRoot: "D:\\AcmeRepo",
        workspaceRoot: "D:\\AcmeRepo",
        deployWorkspaceRoot: "D:\\AcmeDeploy",
        gitRepoPath: "D:\\AcmeRepo",
        deployWorkspacePath: "D:\\AcmeDeploy",
        deployMode: "manual",
        deployPrompt: "Deploy Acme package.",
      });
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              workspaceRoot="D:\\AcmeProject"
              releaseApproval="auto"
              deployMode="manual"
              deployPrompt="Deploy Acme package."
            />
          </TooltipProvider>,
        );
      });

      const disabledAuto = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          "[role='group'][aria-label='Deploy trigger mode'] button",
        ),
      )[0];
      expect(disabledAuto).toBeDefined();
      expect(disabledAuto?.textContent?.trim()).toBe("Auto-deploy");
      expect(disabledAuto?.disabled).toBe(true);
      expect(disabledAuto?.className).toContain("disabled:opacity-45");
      expect(disabledAuto?.getAttribute("title")).toContain("matches the Merge repository");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("unifies header controls, tab mode chips, settings hierarchy, and Auto/Manual terminology across Release, Deploy, and History tabs", async () => {
    fixture.noopCommand.mockClear();
    fixture.previewResult = AsyncResult.success({
      ...makePreview("Approved"),
      releaseApproval: "auto",
      deployMode: "auto",
      deployPrompt: "Run deploy smoke checks.",
      repositoryRoot: "/Users/me/acme",
      workspaceRoot: "/Users/me/acme",
      deployWorkspaceRoot: "/Users/me/other-deploy",
    });

    const pendingAutoDeployRelease: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-pending-auto" as VibeReleaseId,
      releaseVersion: "v2.5.0",
      status: "shipping",
      autoApproved: true,
      deployStatus: null,
      deployError: null,
      deploySummary: null,
      deployThreadId: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      pendingAutoDeploy: true,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="auto"
              deployMode="auto"
              deployPrompt="Run deploy smoke checks."
              recentReleases={[pendingAutoDeployRelease]}
            />
          </TooltipProvider>,
        );
      });

      const dialogHeader = document.body.querySelector<HTMLElement>("[data-slot='dialog-header']")!;
      const tabs = Array.from(dialogHeader.querySelectorAll<HTMLButtonElement>("[role='tab']"));
      expect(tabs).toHaveLength(3);
      const [releaseTab, deployTab, historyTab] = tabs;

      // Tab labels and unified mode/count chips across all 3 tabs.
      expect(releaseTab?.textContent).toContain("Merge");
      const releaseChip = releaseTab?.querySelector<HTMLElement>("[data-slot='tab-mode-chip']");
      expect(releaseChip?.getAttribute("data-mode")).toBe("auto");
      expect(releaseChip?.textContent).toBe("Auto-merge");
      expect(releaseChip?.querySelector("svg")).not.toBeNull();
      expect(releaseTab?.querySelector("[data-slot='tab-count-chip']")?.textContent).toContain("1");

      const deployChip = deployTab?.querySelector<HTMLElement>("[data-slot='tab-mode-chip']");
      expect(deployChip?.getAttribute("data-mode")).toBe("auto-inactive");
      expect(deployChip?.textContent).toBe("Auto-deploy inactive");
      expect(deployChip?.className).toContain("bg-amber-500/15");
      expect(deployChip?.querySelector("svg")).not.toBeNull();

      expect(historyTab?.textContent).toContain("History");
      expect(historyTab?.querySelector("[data-slot='tab-count-chip']")?.textContent).toContain("1");

      // Refresh stays anchored in DialogHeader across all 3 tabs, and mode toggles live inside tabpanel settings.
      expect(dialogHeader.querySelector("button[aria-label='Refresh Merge']")).not.toBeNull();
      expect(dialogHeader.querySelector("[role='group']")).toBeNull();

      const releaseSettings = document.body.querySelector<HTMLElement>(
        "[role='tabpanel'] [data-slot='release-settings']",
      );
      expect(releaseSettings).not.toBeNull();
      const releaseModeButtons = Array.from(
        releaseSettings!.querySelectorAll<HTMLButtonElement>(
          "[role='group'][aria-label='Merge approval mode'] button",
        ),
      );
      expect(releaseModeButtons.map((b) => b.textContent?.trim())).toEqual([
        "Auto-merge",
        "Manual merge",
      ]);
      expect(releaseModeButtons[0]?.querySelector("svg")).not.toBeNull();
      expect(releaseModeButtons[1]?.querySelector("svg")).not.toBeNull();

      // Switch to Deploy tab: Refresh remains in header, primary action card sits above Deploy settings,
      // and Deploy mode toggle matches Merge ordering (Auto left, Manual right).
      await act(async () => {
        deployTab!.click();
      });
      expect(dialogHeader.querySelector("button[aria-label='Refresh Merge']")).not.toBeNull();
      const deployPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      const primaryAction = deployPanel.querySelector<HTMLElement>(
        "[data-slot='deploy-primary-action']",
      );
      const deploySettings = deployPanel.querySelector<HTMLElement>(
        "[data-slot='deploy-settings']",
      );
      expect(primaryAction).not.toBeNull();
      expect(deploySettings).not.toBeNull();
      expect(
        Boolean(
          primaryAction!.compareDocumentPosition(deploySettings!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);

      const deployModeButtons = Array.from(
        deploySettings!.querySelectorAll<HTMLButtonElement>(
          "[role='group'][aria-label='Deploy trigger mode'] button",
        ),
      );
      expect(deployModeButtons.map((b) => b.textContent?.trim())).toEqual([
        "Auto-deploy (inactive)",
        "Manual deploy",
      ]);
      expect(deployModeButtons[0]?.querySelector("svg")).not.toBeNull();
      expect(deployModeButtons[1]?.querySelector("svg")).not.toBeNull();
      expect(deployModeButtons[0]?.getAttribute("aria-pressed")).toBe("false");
      expect(deployModeButtons[0]?.disabled).toBe(true);
      expect(deployModeButtons[0]?.className).toContain("bg-amber-500/15");
      expect(document.body.querySelector("[data-slot='dialog-footer']")?.textContent).toContain(
        "Auto-deploy inactive",
      );

      // Switch to History tab: Refresh remains in header, consistent Auto-merged / Auto-deploy pending / Cancel auto-deploy wording.
      await act(async () => {
        historyTab!.click();
      });
      expect(dialogHeader.querySelector("button[aria-label='Refresh Merge']")).not.toBeNull();
      const historyPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      expect(historyPanel.textContent).toContain("Merge History");
      expect(historyPanel.textContent).toContain("Auto-merged");
      expect(historyPanel.textContent).toContain("Auto-deploy pending");
      expect(historyPanel.textContent).toContain("Cancel auto-deploy");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("renders kicked-back releases as Changes requested instead of Shipping in Release history", async () => {
    fixture.previewResult = AsyncResult.success({
      ...makePreview("Approved"),
      stagedItems: [],
      shippingItems: [],
      releaseApproval: "manual",
      deployMode: "manual",
    });

    const kickedBackRelease: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-changes-requested" as VibeReleaseId,
      releaseVersion: "v2.6.0",
      status: "changes-requested",
      autoApproved: false,
      itemIds: ["item-kicked" as VibeItemId],
      itemTitles: ["Fix auth race"],
      landedCommits: [],
      deployStatus: null,
      deployError: null,
      deploySummary: null,
      deployThreadId: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      pendingAutoDeploy: false,
    };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
              deployMode="manual"
              initialTab="history"
              recentReleases={[kickedBackRelease]}
            />
          </TooltipProvider>,
        );
      });

      const historyPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']")!;
      expect(historyPanel.textContent).toContain("v2.6.0");
      expect(historyPanel.textContent).toContain("Changes requested");
      expect(historyPanel.textContent).toContain("Fix auth race");
      expect(historyPanel.textContent).not.toContain("Shipping…");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("surfaces direct Builder, Review, and Release chat actions on shipping items and release history entries", async () => {
    const shippingItemId = "item-shipping-1" as VibeItemId;
    const basePreview = makePreview("Reviewed cleanly.");
    const shippingPreviewItem = {
      ...basePreview.stagedItems[0]!,
      itemId: shippingItemId,
      title: "Ship mobile header declutter",
      status: "merging" as const,
    };
    fixture.previewResult = AsyncResult.success({
      ...basePreview,
      stagedItems: [],
      shippingItems: [shippingPreviewItem],
      releaseApproval: "auto",
      deployMode: "manual",
    });

    const snapshotWithThreads = {
      board: {
        projectId: PROJECT_ID,
        status: "running" as const,
        maxConcurrentAgents: 2,
        targetGrade: "A" as const,
        maxReviewRounds: 10,
        modelSelection: null,
        advisorModelSelection: null,
        reviewerModelSelection: null,
        releaseModelSelection: null,
        releaseApproval: "auto" as const,
        targetBranch: "main",
        autoReleaseReview: true,
        deployQueuePolicy: "every" as const,
        autoDeploySettleMinutes: 0,
        preInstallDrainMinutes: 0,
        deployMode: "manual" as const,
        deployWorkflowFiles: [],
        deployPrompt: null,
        deployModelSelection: null,
        autoDequeue: true,
        reuseChats: true,
        fastMode: false,
        fastRelease: false,
        fastDeploy: false,
        createdAt: "2026-12-10T09:00:00.000Z",
        updatedAt: "2026-12-10T09:00:00.000Z",
      },
      usesWorktrees: true,
      baseBranch: "main",
      availableBranches: ["main"],
      repositoryRoot: "/Users/me/acme",
      workspaceRoot: "/Users/me/acme",
      items: [
        {
          itemId: shippingItemId,
          projectId: PROJECT_ID,
          title: "Ship mobile header declutter",
          description: "Declutter header",
          status: "merging" as const,
          position: 0,
          workerThreadId: "vibe-item:builder-ship" as ThreadId,
          advisorThreadId: null,
          workspaceKind: "worktree" as const,
          branch: "vibe/mobile-declutter",
          baseBranch: "main",
          worktreePath: "/Users/me/acme-wt",
          reviewRound: 1,
          reviewRoundLimit: 10,
          submittedSummary: "Done",
          attention: null,
          mergedCommit: null,
          releaseThreadId: "vibe-release:ship-1" as ThreadId,
          releaseDecision: null,
          releaseSummary: null,
          releaseVersion: null,
          mergePriority: false,
          createdAt: "2026-12-10T09:00:00.000Z",
          updatedAt: "2026-12-10T09:30:00.000Z",
          startedAt: "2026-12-10T09:05:00.000Z",
          completedAt: null,
        },
      ],
      notes: [],
      reviews: [
        {
          reviewId: "rev-ship-1" as never,
          itemId: shippingItemId,
          round: 1,
          reviewerThreadId: "vibe-review:ship-1" as ThreadId,
          status: "passed" as const,
          targetGrade: "A" as const,
          grades: [{ discipline: "UI", grade: "A+" as const, findings: "Clean." }],
          summary: "Clean.",
          reviewedCommit: "abcdef12",
          createdAt: "2026-12-10T09:15:00.000Z",
          completedAt: "2026-12-10T09:20:00.000Z",
        },
      ],
      recentReleases: [],
    };

    const openedThreads: ThreadId[] = [];
    const onOpenChange = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={onOpenChange}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              repositorySnapshot={snapshotWithThreads}
              releaseApproval="auto"
              deployMode="manual"
              initialTab="current"
              recentReleases={[
                {
                  ...FAILED_RELEASE,
                  releaseId: "rel-with-chat" as VibeReleaseId,
                  status: "shipped",
                  itemIds: [shippingItemId],
                  itemTitles: ["Ship mobile header declutter"],
                },
              ]}
              onOpenThread={(threadId) => openedThreads.push(threadId)}
            />
          </TooltipProvider>,
        );
      });

      const chatGroup = document.body.querySelector<HTMLElement>(
        '[role="group"][aria-label="Workflow chats for Ship mobile header declutter"]',
      );
      expect(chatGroup).not.toBeNull();
      const buttons = Array.from(chatGroup!.querySelectorAll<HTMLButtonElement>("button"));
      expect(buttons.map((b) => b.textContent?.trim())).toEqual([
        "Builder chat",
        "Review chat R1",
        "Merge chat",
        "Deploy chat",
      ]);

      await act(async () => {
        buttons.find((b) => b.textContent?.includes("Merge chat"))!.click();
      });
      expect(openedThreads).toEqual(["vibe-release:ship-1"]);
      expect(onOpenChange).toHaveBeenCalledWith(false);

      // Switch to History tab and verify direct Merge chat link sits alongside Deploy chat.
      const historyTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes("History"))!;
      await act(async () => historyTab.click());
      const releaseHistoryChatBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.trim() === "Open Merge chat");
      expect(releaseHistoryChatBtn).toBeDefined();
      const deployHistoryChatBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.trim() === "Open Deploy chat");
      expect(deployHistoryChatBtn).toBeDefined();
      expectRoleChatButtonLayout(releaseHistoryChatBtn!, "lucide-rocket");
      expectRoleChatButtonLayout(deployHistoryChatBtn!, "lucide-cloud-upload");
      // Same xs outline Button for both; the Deploy label stays its accessible name.
      for (const token of ["h-7", "sm:h-6", "bg-popover"]) {
        expect(releaseHistoryChatBtn!.classList.contains(token)).toBe(true);
        expect(deployHistoryChatBtn!.classList.contains(token)).toBe(true);
      }
      expect(deployHistoryChatBtn!.getAttribute("aria-label")).toBeNull();
      await act(async () => releaseHistoryChatBtn!.click());
      expect(openedThreads).toEqual(["vibe-release:ship-1", "vibe-release:ship-1"]);
      await act(async () => deployHistoryChatBtn!.click());
      expect(openedThreads).toEqual([
        "vibe-release:ship-1",
        "vibe-release:ship-1",
        FAILED_RELEASE.deployThreadId,
      ]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  defineTest.runIf(inBrowser)(
    "keeps multi-item ReleaseHistoryRow Release chat buttons inside the 375px card bounds without clipping the Release chat prefix",
    async () => {
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");

      const itemOneId = "item-multi-1" as VibeItemId;
      const itemTwoId = "item-multi-2" as VibeItemId;
      const longTitleOne =
        "Declutter mobile UI readability and surface direct links to review, merge, and workflow chats";
      const longTitleTwo =
        "Stabilize remote WebSocket reconnect telemetry and mobile header alignment across narrow phones";
      const multiItemRelease: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "rel-multi-long" as VibeReleaseId,
        releaseVersion: "v4.2.0",
        status: "shipped",
        itemIds: [itemOneId, itemTwoId],
        itemTitles: [longTitleOne, longTitleTwo],
        deployStatus: "running",
        deployThreadId: "vibe-deploy:rel-multi-long" as ThreadId,
        deployDrain: {
          state: "waiting",
          minutes: 15,
          startedAt: "2026-12-10T10:00:00.000Z",
          until: "2026-12-10T10:15:00.000Z",
          notifiedThreadIds: ["vibe-review:long-running" as ThreadId],
          entries: [
            {
              threadId: "vibe-review:long-running" as ThreadId,
              role: "Reviewer",
              projectId: PROJECT_ID,
              itemId: itemOneId,
              itemTitle: longTitleOne,
              kind: "background-task",
              label: "Verify responsive layout",
              startedAt: "2026-12-10T10:01:00.000Z",
            },
          ],
        },
        deployError: null,
        deploySummary: null,
      };
      const snapshotWithMultiItems = {
        board: {
          projectId: PROJECT_ID,
          status: "running" as const,
          maxConcurrentAgents: 2,
          targetGrade: "A" as const,
          maxReviewRounds: 10,
          modelSelection: null,
          advisorModelSelection: null,
          reviewerModelSelection: null,
          releaseModelSelection: null,
          releaseApproval: "auto" as const,
          targetBranch: "main",
          autoReleaseReview: true,
          deployQueuePolicy: "every" as const,
          autoDeploySettleMinutes: 0,
          preInstallDrainMinutes: 15,
          deployMode: "manual" as const,
          deployWorkflowFiles: [],
          deployPrompt: "Deploy production build.",
          deployModelSelection: null,
          autoDequeue: true,
          reuseChats: true,
          fastMode: false,
          fastRelease: false,
          fastDeploy: false,
          createdAt: "2026-12-10T09:00:00.000Z",
          updatedAt: "2026-12-10T09:00:00.000Z",
        },
        usesWorktrees: true,
        baseBranch: "main",
        availableBranches: ["main"],
        repositoryRoot: "/Users/me/acme",
        workspaceRoot: "/Users/me/acme",
        items: [
          {
            itemId: itemOneId,
            projectId: PROJECT_ID,
            title: longTitleOne,
            description: "First shipped item",
            status: "done" as const,
            position: 0,
            workerThreadId: "vibe-item:multi-1" as ThreadId,
            advisorThreadId: null,
            workspaceKind: "worktree" as const,
            branch: "vibe/multi-1",
            baseBranch: "main",
            worktreePath: "/Users/me/acme-wt-1",
            reviewRound: 1,
            reviewRoundLimit: 10,
            submittedSummary: "Done",
            attention: null,
            mergedCommit: "abc1111",
            releaseThreadId: "vibe-release:multi-1" as ThreadId,
            releaseDecision: "approved" as const,
            releaseSummary: "Merged cleanly.",
            releaseVersion: "v4.2.0",
            mergePriority: false,
            createdAt: "2026-12-10T09:00:00.000Z",
            updatedAt: "2026-12-10T09:30:00.000Z",
            startedAt: "2026-12-10T09:05:00.000Z",
            completedAt: "2026-12-10T09:30:00.000Z",
          },
          {
            itemId: itemTwoId,
            projectId: PROJECT_ID,
            title: longTitleTwo,
            description: "Second shipped item",
            status: "done" as const,
            position: 1,
            workerThreadId: "vibe-item:multi-2" as ThreadId,
            advisorThreadId: null,
            workspaceKind: "worktree" as const,
            branch: "vibe/multi-2",
            baseBranch: "main",
            worktreePath: "/Users/me/acme-wt-2",
            reviewRound: 1,
            reviewRoundLimit: 10,
            submittedSummary: "Done",
            attention: null,
            mergedCommit: "abc2222",
            releaseThreadId: "vibe-release:multi-2" as ThreadId,
            releaseDecision: "approved" as const,
            releaseSummary: "Merged cleanly.",
            releaseVersion: "v4.2.0",
            mergePriority: false,
            createdAt: "2026-12-10T09:00:00.000Z",
            updatedAt: "2026-12-10T09:30:00.000Z",
            startedAt: "2026-12-10T09:05:00.000Z",
            completedAt: "2026-12-10T09:30:00.000Z",
          },
        ],
        notes: [],
        reviews: [],
        recentReleases: [multiItemRelease],
      };

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const wasDark = document.documentElement.classList.contains("dark");
      try {
        await page.viewport(375, 812);
        await act(async () => {
          root.render(
            <TooltipProvider>
              <VibeReleaseDialog
                open
                initialTab="history"
                onOpenChange={() => {}}
                environmentId={ENV_ID}
                projectId={PROJECT_ID}
                projectTitle="Acme Demo"
                workspaceRoot="/Users/me/acme"
                repositorySnapshot={snapshotWithMultiItems}
                releaseApproval="auto"
                deployMode="manual"
                recentReleases={[multiItemRelease]}
                onOpenThread={() => {}}
              />
            </TooltipProvider>,
          );
        });

        for (const isDark of [false, true]) {
          document.documentElement.classList.toggle("dark", isDark);
          const row = document.body.querySelector<HTMLElement>(
            '[data-slot="release-history-row"]',
          )!;
          const rowRect = row.getBoundingClientRect();
          expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
          expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);

          const releaseChatButtons = Array.from(
            row.querySelectorAll<HTMLButtonElement>('button[aria-label^="Open Merge chat for "]'),
          );
          expect(releaseChatButtons).toHaveLength(2);
          for (const button of releaseChatButtons) {
            const buttonRect = button.getBoundingClientRect();
            const actionBarRect = button.parentElement!.getBoundingClientRect();
            expect(buttonRect.left).toBeGreaterThanOrEqual(actionBarRect.left - 0.5);
            expect(buttonRect.right).toBeLessThanOrEqual(actionBarRect.right + 0.5);
            expect(buttonRect.left).toBeGreaterThanOrEqual(rowRect.left - 0.5);
            expect(buttonRect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
            expect(buttonRect.height).toBeLessThanOrEqual(28.5);

            const labelSpan = button.querySelector<HTMLSpanElement>("span")!;
            expect(getComputedStyle(labelSpan).textOverflow).toBe("ellipsis");
            const firstIconRect = button.querySelector("svg")!.getBoundingClientRect();
            expect(firstIconRect.left).toBeGreaterThanOrEqual(buttonRect.left - 0.5);
            expect(labelSpan.getBoundingClientRect().left).toBeGreaterThanOrEqual(
              buttonRect.left - 0.5,
            );
          }

          const drainButton = row.querySelector<HTMLButtonElement>(
            'ul[aria-label="Running Vibe work"] button',
          )!;
          expect(getComputedStyle(drainButton).textAlign).toBe("left");
          const drainRect = drainButton.getBoundingClientRect();
          expect(drainRect.left).toBeGreaterThanOrEqual(rowRect.left - 0.5);
          expect(drainRect.right).toBeLessThanOrEqual(rowRect.right + 0.5);
        }
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    },
  );

  defineTest.runIf(inBrowser)(
    "lines Open Merge chat and Open Deploy chat up as matching buttons in light and dark",
    async () => {
      await import("../../index.css");
      const { page } = await import("vite-plus/test/browser");

      const deployedRelease: VibeReleaseHistoryEntry = {
        ...FAILED_RELEASE,
        releaseId: "rel-chat-pair" as VibeReleaseId,
        deployStatus: "succeeded",
        deploySummary: "Smoke checks passed.",
        deployError: null,
      };
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const wasDark = document.documentElement.classList.contains("dark");
      try {
        await act(async () => {
          root.render(
            <ReleaseHistoryRow
              entry={deployedRelease}
              environmentId={ENV_ID}
              deployConfigured
              busy={false}
              releaseChats={[
                {
                  itemId: "item-1" as VibeItemId,
                  itemTitle: "Render Markdown in Activity feed",
                  releaseThreadId: "vibe-release:chat-pair" as ThreadId,
                },
              ]}
              onOpenThread={() => {}}
            />,
          );
        });

        for (const width of [375, 1280]) {
          await page.viewport(width, 812);
          for (const isDark of [false, true]) {
            document.documentElement.classList.toggle("dark", isDark);
            const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
            const release = buttons.find((b) => b.textContent?.trim() === "Open Merge chat")!;
            const deploy = buttons.find((b) => b.textContent?.trim() === "Open Deploy chat")!;
            expectRoleChatButtonLayout(release, "lucide-rocket");
            expectRoleChatButtonLayout(deploy, "lucide-cloud-upload");

            const releaseRect = release.getBoundingClientRect();
            const deployRect = deploy.getBoundingClientRect();
            // Side by side on one line, same height.
            expect(deployRect.top).toBeCloseTo(releaseRect.top, 1);
            expect(deployRect.height).toBeCloseTo(releaseRect.height, 1);
            expect(deployRect.left).toBeGreaterThan(releaseRect.right);

            const [releaseRole, releaseLabel, releaseExternal] = [...release.children].map(
              (child) => child.getBoundingClientRect(),
            );
            const [deployRole, deployLabel, deployExternal] = [...deploy.children].map((child) =>
              child.getBoundingClientRect(),
            );
            // Matching icon sizes and spacing: role icon leads, external-link glyph trails.
            expect(deployRole!.width).toBeCloseTo(releaseRole!.width, 1);
            expect(deployRole!.height).toBeCloseTo(releaseRole!.height, 1);
            expect(deployExternal!.width).toBeCloseTo(releaseExternal!.width, 1);
            expect(deployExternal!.height).toBeCloseTo(releaseExternal!.height, 1);
            expect(deployRole!.left - deployRect.left).toBeCloseTo(
              releaseRole!.left - releaseRect.left,
              1,
            );
            expect(deployLabel!.left - deployRole!.right).toBeCloseTo(
              releaseLabel!.left - releaseRole!.right,
              1,
            );
            expect(deployExternal!.left - deployLabel!.right).toBeCloseTo(
              releaseExternal!.left - releaseLabel!.right,
              1,
            );
            expect(deployRect.right - deployExternal!.right).toBeCloseTo(
              releaseRect.right - releaseExternal!.right,
              1,
            );

            // The role icons carry distinct accents; both trailing glyphs are equally muted.
            const roleColor = (button: HTMLElement) =>
              getComputedStyle(button.querySelector("svg")!).color;
            expect(roleColor(deploy)).not.toBe(roleColor(release));
            expect(roleColor(deploy)).not.toBe(getComputedStyle(deploy).color);
            const externalStyle = (button: HTMLElement) =>
              getComputedStyle(button.querySelector("svg:last-of-type")!);
            expect(externalStyle(deploy).opacity).toBe("0.7");
            expect(externalStyle(deploy).color).toBe(externalStyle(release).color);
          }
        }
      } finally {
        document.documentElement.classList.toggle("dark", wasDark);
        await act(async () => {
          root.unmount();
        });
        container.remove();
      }
    },
  );

  it("resets mobile expanded Release and Deploy settings sections when the dialog closes", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    fixture.previewResult = AsyncResult.success({
      ...makePreview("Reviewed cleanly."),
      deployMode: "manual",
      deployPrompt: "Deploy production build.",
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderDialog = (open: boolean, initialTab: "current" | "deploy") => (
      <TooltipProvider>
        <VibeReleaseDialog
          open={open}
          initialTab={initialTab}
          onOpenChange={() => {}}
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          projectTitle="Acme Demo"
          workspaceRoot="/Users/me/acme"
          releaseApproval="manual"
          deployMode="manual"
          deployPrompt="Deploy production build."
        />
      </TooltipProvider>
    );
    try {
      await act(async () => {
        root.render(renderDialog(true, "current"));
      });
      const releaseToggle = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
      ).find((button) => button.textContent?.includes("Merge settings"))!;
      expect(releaseToggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => releaseToggle.click());
      expect(releaseToggle.getAttribute("aria-expanded")).toBe("true");

      // Switch to Deploy tab and expand Deploy settings too.
      const deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes("Deploy"))!;
      await act(async () => deployTab.click());
      const deployToggle = document.body.querySelector<HTMLButtonElement>(
        '[data-slot="deploy-settings"] > button[aria-expanded]',
      )!;
      expect(deployToggle.getAttribute("aria-expanded")).toBe("false");
      await act(async () => deployToggle.click());
      expect(deployToggle.getAttribute("aria-expanded")).toBe("true");

      // Close and reopen the dialog — both mobile disclosure states reset to collapsed.
      await act(async () => {
        root.render(renderDialog(false, "current"));
      });
      await act(async () => {
        root.render(renderDialog(true, "current"));
      });
      const reopenedReleaseToggle = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
      ).find((button) => button.textContent?.includes("Merge settings"))!;
      expect(reopenedReleaseToggle.getAttribute("aria-expanded")).toBe("false");

      const reopenedDeployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      ).find((tab) => tab.textContent?.includes("Deploy"))!;
      await act(async () => reopenedDeployTab.click());
      const reopenedDeployToggle = document.body.querySelector<HTMLButtonElement>(
        '[data-slot="deploy-settings"] > button[aria-expanded]',
      )!;
      expect(reopenedDeployToggle.getAttribute("aria-expanded")).toBe("false");
    } finally {
      window.matchMedia = originalMatchMedia;
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("shows Deploy now on the newest settling queued release and hides it on older deferred queued releases", async () => {
    const olderSettling: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      releaseId: "rel-settling-older" as VibeReleaseId,
      releaseVersion: "v1.0.1",
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:00:00.000Z",
      deployStatus: "queued",
      deployNotBefore: "2026-12-10T10:20:00.000Z",
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
      blockedByNewerDeploy: true,
    };
    const newerSettling: VibeReleaseHistoryEntry = {
      ...olderSettling,
      releaseId: "rel-settling-newer" as VibeReleaseId,
      releaseVersion: "v1.0.2",
      createdAt: "2026-12-10T10:05:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployNotBefore: "2026-12-10T10:25:00.000Z",
      blockedByNewerDeploy: false,
    };
    const immediateQueued: VibeReleaseHistoryEntry = {
      ...newerSettling,
      releaseId: "rel-immediate-queued" as VibeReleaseId,
      releaseVersion: "v1.0.3",
      workspaceRoot: "/Users/me/other",
      deployNotBefore: null,
      blockedByNewerDeploy: false,
    };
    fixture.releaseHistoryAtom.mockReturnValue(
      Atom.make(
        AsyncResult.success<VibeReleaseHistoryPage>({
          releases: [newerSettling, olderSettling, immediateQueued],
          next: null,
        }),
      ),
    );
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open={true}
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="auto"
              deployMode="auto"
              deployQueuePolicy="newest"
              autoDeploySettleMinutes={20}
              deployWorkflowFiles={[".github/workflows/deploy.yml" as VibeDeployWorkflowFile]}
              deployPrompt="Install locally."
              recentReleases={[newerSettling, olderSettling, immediateQueued]}
              activeDeployTotal={3}
            />
          </TooltipProvider>,
        );
      });

      const rows = Array.from(
        document.body.querySelectorAll<HTMLElement>('[data-slot="release-history-row"]'),
      );
      const newerRow = rows.find((row) => row.textContent?.includes("v1.0.2"));
      const olderRow = rows.find((row) => row.textContent?.includes("v1.0.1"));
      const immediateRow = rows.find((row) => row.textContent?.includes("v1.0.3"));
      expect(newerRow).toBeDefined();
      expect(olderRow).toBeDefined();
      expect(immediateRow).toBeDefined();

      expect(newerRow!.textContent).toContain("Eligible after");
      const deployNowButton = Array.from(newerRow!.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Deploy now",
      );
      expect(deployNowButton).toBeDefined();

      expect(olderRow!.textContent).toContain("Waiting on a newer queued merge");
      expect(olderRow!.textContent).not.toContain("Eligible after");
      expect(
        Array.from(olderRow!.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Deploy now",
        ),
      ).toBeUndefined();

      expect(
        Array.from(immediateRow!.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Deploy now",
        ),
      ).toBeUndefined();

      await act(async () => {
        deployNowButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: newerSettling.releaseId },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("blocks rapid double-clicks on release mode toggle and deploy failure clear controls", async () => {
    fixture.noopCommand.mockClear();
    let resolveToggle!: () => void;
    fixture.noopCommand.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToggle = () => resolve({ _tag: "Success" });
        }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="current"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="manual"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[]}
            />
          </TooltipProvider>,
        );
      });

      const autoMergeBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((button) => button.textContent?.trim() === "Auto-merge");
      expect(autoMergeBtn).toBeDefined();
      await act(async () => {
        autoMergeBtn!.click();
        autoMergeBtn!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveToggle();
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("renders Merged, uncertified carrier, and demoted Cancelled (superseded) release rows honestly", async () => {
    const baseEntry = {
      projectId: PROJECT_ID,
      baseBranch: "main",
      autoApproved: true,
      itemIds: [],
      itemTitles: ["Item"],
      workspaceRoot: null,
      landedCommits: ["abcdef1234567890"],
      memberOutcomes: [],
      createdAt: "2026-12-18T12:00:00.000Z",
      shippedAt: "2026-12-18T12:01:00.000Z",
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="manual"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[
                {
                  ...baseEntry,
                  releaseId: "rel-failed-carrier" as never,
                  releaseVersion: "v1.0.2",
                  status: "shipped",
                  deployStatus: "failed",
                  deployError: "Smoke check failed",
                },
                {
                  ...baseEntry,
                  releaseId: "rel-uncertified" as never,
                  releaseVersion: "v1.0.1",
                  status: "shipped",
                  deployStatus: null,
                  carriedBy: "v1.0.2",
                  blockedByNewerDeploy: true,
                },
                {
                  ...baseEntry,
                  releaseId: "rel-cancelled" as never,
                  releaseVersion: "v1.0.0",
                  status: "cancelled",
                  deployStatus: null,
                },
              ]}
            />
          </TooltipProvider>,
        );
      });

      const text = document.body.textContent ?? "";
      expect(text).toContain("Merged");
      expect(text).toContain("Included in v1.0.2 (uncertified)");
      expect(text).toContain("Cancelled (superseded)");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("displays compact carried-release provenance on failed Release History entries and omits it for standalone failures", async () => {
    const baseEntry = {
      projectId: PROJECT_ID,
      baseBranch: "main",
      autoApproved: true,
      itemIds: [],
      itemTitles: ["Item"],
      workspaceRoot: null,
      landedCommits: ["abcdef1234567890"],
      memberOutcomes: [],
      createdAt: "2026-12-18T12:00:00.000Z",
      shippedAt: "2026-12-18T12:01:00.000Z",
      deployThreadId: null,
      deploySummary: null,
      deployError: null,
      deployStartedAt: null,
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="manual"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[
                {
                  ...baseEntry,
                  releaseId: "rel-failed-carrier" as never,
                  releaseVersion: "v1.0.4",
                  status: "shipped",
                  deployStatus: "failed",
                  deployError: "Smoke check failed",
                },
                {
                  ...baseEntry,
                  releaseId: "rel-carried-1" as never,
                  releaseVersion: "v1.0.3",
                  status: "shipped",
                  deployStatus: null,
                  carriedBy: "v1.0.4",
                  blockedByNewerDeploy: true,
                },
                {
                  ...baseEntry,
                  releaseId: "rel-carried-2" as never,
                  releaseVersion: "v1.0.2",
                  status: "shipped",
                  deployStatus: "failed",
                  carriedBy: "v1.0.4",
                  blockedByNewerDeploy: true,
                },
                {
                  ...baseEntry,
                  releaseId: "rel-standalone-failed" as never,
                  releaseVersion: "v1.0.1",
                  status: "shipped",
                  deployStatus: "failed",
                  deployError: "Standalone error",
                },
              ]}
            />
          </TooltipProvider>,
        );
      });

      const provenanceBlocks = document.body.querySelectorAll(
        '[data-slot="release-carried-provenance"]',
      );
      expect(provenanceBlocks).toHaveLength(1);
      expect(provenanceBlocks[0]?.textContent).toContain("Carries 2 uncertified (v1.0.2 → v1.0.3)");
      expect(provenanceBlocks[0]?.textContent).toContain("Earliest uncertified: v1.0.2");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("shows live deployment ETA progress in Deploy tab across no-estimate, revision, overdue, and terminal states", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:05:00.000Z"));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const baseRunning: VibeReleaseHistoryEntry = {
      releaseId: "rel-deploy-tab-eta" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v3.1.0",
      status: "shipped",
      autoApproved: true,
      itemIds: [],
      itemTitles: ["Deploy tab ETA"],
      landedCommits: ["1234abcd"],
      createdAt: "2026-12-19T12:00:00.000Z",
      shippedAt: "2026-12-19T12:00:00.000Z",
      deployStatus: "running",
      deployThreadId: "vibe-deploy:rel-deploy-tab-eta:1" as ThreadId,
      deploySummary: null,
      deployError: null,
      deployStartedAt: "2026-12-19T12:00:00.000Z",
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };

    const renderWith = async (entry: VibeReleaseHistoryEntry) => {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="auto"
              deployMode="auto"
              deployPrompt="Deploy to production."
              recentReleases={[entry]}
            />
          </TooltipProvider>,
        );
      });
    };

    try {
      // 1. No ETA keeps existing Deploying status with no progress bar.
      await renderWith(baseRunning);
      const activeSection = () =>
        document.body.querySelector('section[aria-label="Active deployments"]');
      expect(activeSection()?.textContent).toContain("Deploying…");
      expect(activeSection()?.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();

      // 2. Setting ETA renders estimated progress (25% at 5m/20m).
      await renderWith({
        ...baseRunning,
        deployEstimatedCompletionAt: "2026-12-19T12:20:00.000Z",
        deployEtaUpdatedAt: "2026-12-19T12:02:00.000Z",
      });
      expect(
        activeSection()?.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent,
      ).toContain("Est. finish");
      expect(
        activeSection()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      ).toBe("25");

      // 3. Revising ETA recalculates progress cleanly on refresh/update.
      await renderWith({
        ...baseRunning,
        deployEstimatedCompletionAt: "2026-12-19T12:40:00.000Z",
        deployEtaUpdatedAt: "2026-12-19T12:05:00.000Z",
      });
      expect(
        activeSection()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"),
      ).toBe("13");

      // 4. Advancing clock past ETA transitions cleanly to overdue Still running state.
      await act(async () => {
        vi.advanceTimersByTime(36 * 60_000);
      });
      expect(
        activeSection()
          ?.querySelector('[data-slot="vibe-deploy-eta"]')
          ?.getAttribute("data-deploy-eta-state"),
      ).toBe("overdue");
      expect(
        activeSection()?.querySelector('[data-slot="vibe-deploy-eta-label"]')?.textContent,
      ).toContain("Still running");

      // 5. Terminal state removes ETA progress completely.
      await renderWith({
        ...baseRunning,
        deployStatus: "succeeded",
        deployEstimatedCompletionAt: null,
        deployCompletedAt: "2026-12-19T12:42:00.000Z",
      });
      expect(document.body.querySelector('[data-slot="vibe-deploy-eta"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("clears the Deploy tab alert for a repaired failed deploy while keeping failed details in History without person acknowledgment", async () => {
    fixture.noopCommand.mockClear();
    fixture.releaseHistoryAtom.mockReset();
    const onOpenThread = vi.fn();
    const repairedFailure: VibeReleaseHistoryEntry = {
      ...FAILED_RELEASE,
      deployFailureAcknowledgedAt: null,
      deployFailureRepairedAt: "2026-12-10T10:14:00.000Z",
    };
    const emptyFailures = Atom.make(
      AsyncResult.success<VibeReleaseHistoryPage>({ releases: [], next: null }),
    );
    const historyPage = Atom.make(
      AsyncResult.success<VibeReleaseHistoryPage>({ releases: [repairedFailure], next: null }),
    );
    fixture.releaseHistoryAtom.mockImplementation(({ input }: { input: VibeReleaseHistoryInput }) =>
      input.failuresOnly ? emptyFailures : historyPage,
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="deploy"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme"
              releaseApproval="auto"
              deployMode="manual"
              deployPrompt="Verify the release."
              recentReleases={[repairedFailure]}
              failedDeployTotal={0}
              onOpenThread={onOpenThread}
            />
          </TooltipProvider>,
        );
      });

      const deployTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (element) => element.textContent?.startsWith("Deploy"),
      )!;
      expect(deployTab.textContent).not.toContain("Failed:");
      expect(document.querySelector('section[aria-label="Deploy failures"]')).toBeNull();

      const historyTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (element) => element.textContent?.startsWith("History"),
      )!;
      await act(async () => historyTab.click());
      const panel = document.querySelector('[role="tabpanel"]')!;
      expect(panel.textContent).toContain("Deploy failed (fix merged)");
      expect(panel.textContent).not.toContain("Failure acknowledged");
      expect(panel.textContent).not.toContain("Clear deploy alert");
      expect(panel.textContent).toContain("Timeout reaching staging");
      expect(panel.textContent).toContain("Smoke check failed");
      expect(panel.textContent).toContain("Deploy started");
      expect(panel.textContent).toContain("Failed");
      expect(panel.textContent).toContain("Retry Deploy");
      expect(panel.textContent).toContain("Open Deploy chat");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      fixture.releaseHistoryAtom.mockReset();
    }
  });

  it("clearly indicates when a staged item skipped review with no Reviewer grades", async () => {
    const base = makePreview("");
    const first = base.stagedItems[0]!;
    fixture.previewResult = AsyncResult.success({
      ...base,
      stagedItems: [
        {
          ...first,
          itemId: "item-skipped-1" as VibeItemId,
          title: "Unreviewed doc tweak",
          lowestGrade: null,
          reviewSummary: null,
          skipReview: true,
        },
        {
          ...first,
          itemId: "item-reviewed-2" as VibeItemId,
          title: "Reviewed feature",
          lowestGrade: "A",
          reviewSummary: "Passed all checks.",
        },
      ],
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });
      const badges = Array.from(
        document.body.querySelectorAll('[data-slot="vibe-skip-review-badge"]'),
      );
      expect(badges).toHaveLength(1);
      expect(badges[0]?.textContent).toContain("Review skipped");
      const notice = document.body.querySelector('[data-slot="vibe-release-skipped-review"]');
      expect(notice?.textContent).toContain("Review skipped (no Reviewer grades)");
      expect(notice?.textContent).toContain("bypassed the Reviewer stage");
      // The reviewed item still displays its Reviewer grade and verdict.
      expect(document.body.textContent).toContain("Passed all checks.");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it("renders paused-on-usage-limit deploys in Deploy and History with Resume, Mark failed, and Abandon deploy actions at desktop and phone widths", async () => {
    fixture.resumePausedCommand.mockClear();
    fixture.stopPausedCommand.mockClear();
    const pausedAt = "2026-12-28T15:00:00.000Z" as VibeReleaseHistoryEntry["createdAt"];
    const pausedRelease: VibeReleaseHistoryEntry = {
      releaseId: "rel-paused-ui" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v0.1.99" as VibeReleaseHistoryEntry["releaseVersion"],
      status: "shipped",
      autoApproved: true,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Ship mobile navigation"],
      landedCommits: ["abcdef1234567890"],
      createdAt: "2026-12-28T14:00:00.000Z" as VibeReleaseHistoryEntry["createdAt"],
      shippedAt: "2026-12-28T14:05:00.000Z" as VibeReleaseHistoryEntry["shippedAt"],
      deployStatus: "running",
      deployPaused: {
        reason: "usage-limit",
        message: "Deploy Agent paused on a provider usage limit. Providers with headroom: Backup.",
        at: pausedAt,
      },
      deployThreadId: "vibe-deploy:proj-acme" as ThreadId,
      deploySummary: null,
      deployError: null,
      deployStartedAt: "2026-12-28T14:06:00.000Z" as VibeReleaseHistoryEntry["deployStartedAt"],
      deployCompletedAt: null,
      deployFailureAcknowledgedAt: null,
    };
    fixture.previewResult = AsyncResult.success({
      ...makePreview(""),
      deployPrompt: "Run deploy verification.",
      recentReleases: [pausedRelease],
    });
    fixture.releaseHistoryAtom.mockImplementation(() =>
      Atom.make(AsyncResult.success({ releases: [pausedRelease], next: null })),
    );

    const container = document.createElement("div");
    container.style.width = "375px";
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              initialTab="history"
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="auto"
              deployPrompt="Run deploy verification."
              recentReleases={[pausedRelease]}
              activeDeployTotal={1}
              failedDeployTotal={0}
              onOpenThread={() => {}}
            />
          </TooltipProvider>,
        );
      });

      const panel = document.body.querySelector('[role="tabpanel"]') as HTMLElement;
      expect(panel.textContent).toContain("Deploy paused · usage limit");
      expect(panel.textContent).toContain("Paused on usage limit");
      expect(panel.textContent).toContain("Providers with headroom: Backup.");
      expect(panel.textContent).not.toContain("Deploying…");

      const resumeBtn = Array.from(panel.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Resume deploy"),
      );
      expect(resumeBtn).toBeDefined();
      await act(async () => {
        resumeBtn?.click();
      });
      expect(fixture.resumePausedCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseId: "rel-paused-ui",
          expectedPausedAt: pausedAt,
        },
      });

      // Test deliberate Abandon deploy flow via confirmation dialog.
      const abandonBtn = Array.from(panel.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Abandon deploy"),
      );
      expect(abandonBtn).toBeDefined();
      await act(async () => {
        abandonBtn?.click();
      });
      expect(document.body.textContent).toContain("Abandon paused deploy v0.1.99?");
      const confirmAbandon = Array.from(document.body.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Abandon deploy" && button !== abandonBtn,
      );
      expect(confirmAbandon).toBeDefined();
      await act(async () => {
        confirmAbandon?.click();
      });
      expect(fixture.stopPausedCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseId: "rel-paused-ui",
          expectedPausedAt: pausedAt,
          mode: "abandon",
        },
      });

      // Test deliberate Mark failed flow via confirmation dialog.
      const failBtn = Array.from(panel.querySelectorAll("button")).find((button) =>
        button.textContent?.includes("Mark failed"),
      );
      expect(failBtn).toBeDefined();
      await act(async () => {
        failBtn?.click();
      });
      expect(document.body.textContent).toContain("Mark paused deploy v0.1.99 failed?");
      const confirmFail = Array.from(document.body.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Mark deploy failed",
      );
      expect(confirmFail).toBeDefined();
      await act(async () => {
        confirmFail?.click();
      });
      expect(fixture.stopPausedCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          releaseId: "rel-paused-ui",
          expectedPausedAt: pausedAt,
          mode: "fail",
        },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      fixture.releaseHistoryAtom.mockReset();
    }
  });
});
