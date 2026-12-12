// @vitest-environment happy-dom

import {
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  serverConfigAtom: { _tag: "serverConfig" },
  vcsActionStateAtom: { _tag: "vcsActionState" },
  vcsStatusByScope: new Map<string, VcsStatusResult | null>(),
  vcsQueries: [] as Array<{ readonly environmentId: string; readonly cwd: string }>,
  fileScripts: [] as Array<{ readonly name: string; readonly command: string }>,
  updateProject: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  refreshVcsStatus: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
  vcsPull: vi.fn(async (_args?: unknown) => ({
    _tag: "Success" as const,
    value: { status: "pulled", refName: "main", upstreamRef: "origin/main" },
  })),
  noopCommand: vi.fn(async (_args?: unknown) => ({ _tag: "Success" as const })),
}));

vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) => {
    if (atom === fixture.serverConfigAtom) return null;
    if (atom === fixture.vcsActionStateAtom) {
      return { isRunning: false, operation: null, error: null };
    }
    return null;
  },
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => fixture.serverConfigAtom,
    upsertKeybinding: { _tag: "upsertKeybinding" },
  },
}));

vi.mock("../../state/projects", () => ({
  projectEnvironment: {
    update: { _tag: "updateProject" },
  },
}));

vi.mock("../../state/vcs", () => ({
  vcsEnvironment: {
    status: (target: {
      readonly environmentId: string;
      readonly input: { readonly cwd: string };
    }) => ({
      _tag: "vcsStatus",
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    }),
    refreshStatus: { _tag: "refreshVcsStatus" },
    init: { _tag: "vcsInit" },
    pull: { _tag: "vcsPull" },
  },
  vcsActionManager: {
    stateAtom: () => fixture.vcsActionStateAtom,
    runStackedAction: () => ({ _tag: "runStackedAction" }),
    track: async (
      _registry: unknown,
      _scope: unknown,
      _meta: unknown,
      execute: () => Promise<unknown>,
    ) => execute(),
    resetError: vi.fn(),
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (
    atom: {
      readonly _tag?: string;
      readonly environmentId?: string;
      readonly cwd?: string;
    } | null,
  ) => {
    if (atom?._tag === "vcsStatus" && atom.environmentId && atom.cwd) {
      fixture.vcsQueries.push({ environmentId: atom.environmentId, cwd: atom.cwd });
      return {
        data: fixture.vcsStatusByScope.get(`${atom.environmentId}:${atom.cwd}`) ?? null,
        error: null,
        isPending: false,
        refresh: vi.fn(),
      };
    }
    return {
      data: null,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: { readonly _tag?: string }) => {
    if (cmd?._tag === "updateProject") return fixture.updateProject;
    if (cmd?._tag === "refreshVcsStatus") return fixture.refreshVcsStatus;
    if (cmd?._tag === "vcsPull") return fixture.vcsPull;
    return fixture.noopCommand;
  },
}));

vi.mock("../../hooks/useT3ProjectFileScripts", () => ({
  useT3ProjectFileScripts: () => ({
    scripts: fixture.fileScripts,
    refresh: vi.fn(),
  }),
}));

import { TooltipProvider } from "../ui/tooltip";
import {
  resolveVibeProjectGitCwd,
  VibeBoardProjectControls,
  vibeBoardTerminalThreadId,
  VibeGitInfoChip,
} from "./VibeBoardProjectControls";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const PROJECT_ID = ProjectId.make("proj-acme");

function makeGitStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    refName: "main",
    isDefaultRef: true,
    hasUpstream: true,
    hasPrimaryRemote: true,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    pr: null,
    ...overrides,
  };
}

describe("VibeBoardProjectControls", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.vcsStatusByScope.clear();
    fixture.vcsQueries.length = 0;
    fixture.fileScripts = [];
    fixture.updateProject.mockClear();
    fixture.refreshVcsStatus.mockClear();
    fixture.vcsPull.mockClear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("resolves Git cwd preferring repositoryRoot, then gitRepoPath, then project workspaceRoot", () => {
    expect(
      resolveVibeProjectGitCwd({
        snapshot: { repositoryRoot: "/Users/me/linked-repo", gitRepoPath: "./linked" },
        board: { gitRepoPath: "./board-repo" },
        project: { workspaceRoot: "/Users/me/acme" },
      }),
    ).toBe("/Users/me/linked-repo");

    expect(
      resolveVibeProjectGitCwd({
        snapshot: { repositoryRoot: null, gitRepoPath: "/Users/me/explicit-repo" },
        board: { gitRepoPath: "/Users/me/board-repo" },
        project: { workspaceRoot: "/Users/me/acme" },
      }),
    ).toBe("/Users/me/explicit-repo");

    expect(
      resolveVibeProjectGitCwd({
        snapshot: null,
        board: { gitRepoPath: "/Users/me/board-repo" },
        project: { workspaceRoot: "/Users/me/acme" },
      }),
    ).toBe("/Users/me/board-repo");

    expect(
      resolveVibeProjectGitCwd({
        snapshot: { repositoryRoot: null, gitRepoPath: null },
        board: { gitRepoPath: null },
        project: { workspaceRoot: "/Users/me/acme" },
      }),
    ).toBe("/Users/me/acme");

    expect(
      resolveVibeProjectGitCwd({
        snapshot: null,
        board: null,
        project: null,
      }),
    ).toBeNull();
  });

  it("derives a deterministic board-scoped terminal thread id", () => {
    expect(vibeBoardTerminalThreadId(PROJECT_ID)).toBe("vibe-board-proj-acme");
  });

  it("renders VibeGitInfoChip with branch, sync counts, and dirty file count, and hides when not a repo", async () => {
    fixture.vcsStatusByScope.set(
      `${ENV_REMOTE}:/srv/acme-repo`,
      makeGitStatus({
        refName: "feature/vibe-chips",
        isDefaultRef: false,
        aheadCount: 2,
        behindCount: 1,
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [
            { path: "src/a.ts", insertions: 10, deletions: 2 },
            { path: "src/b.ts", insertions: 5, deletions: 1 },
          ],
          insertions: 15,
          deletions: 3,
        },
      }),
    );

    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeGitInfoChip
            environmentId={ENV_REMOTE}
            gitCwd="/srv/acme-repo"
            projectWorkspaceRoot="/srv/acme"
          />
        </TooltipProvider>,
      ),
    );

    const chip = container.querySelector('[data-slot="vibe-git-info-chip"]');
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("role")).toBe("group");
    expect(chip?.getAttribute("tabindex")).toBe("0");
    expect(chip?.getAttribute("aria-label")).toContain("feature/vibe-chips");
    expect(chip?.getAttribute("aria-label")).toContain("2 ahead");
    expect(chip?.getAttribute("aria-label")).toContain("1 behind");
    expect(chip?.getAttribute("aria-label")).toContain("2 changed files");
    expect(chip?.textContent).toContain("feature/vibe-chips");
    expect(chip?.textContent).toContain("↑2");
    expect(chip?.textContent).toContain("↓1");
    expect(chip?.textContent).toContain("2 ahead");
    expect(chip?.textContent).toContain("1 behind");
    expect(chip?.textContent).toContain("2 changed files");
    expect(chip?.querySelector("button")).toBeNull();
    expect(fixture.vcsQueries).toContainEqual({
      environmentId: ENV_REMOTE,
      cwd: "/srv/acme-repo",
    });

    // Sensitive emails/IPs in branch names are redacted in both aria-label and text, with no nested buttons
    fixture.vcsStatusByScope.set(
      `${ENV_REMOTE}:/srv/acme-sensitive`,
      makeGitStatus({
        refName: "fix/work@example.com-10.0.0.5",
        isDefaultRef: false,
      }),
    );
    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeGitInfoChip
            environmentId={ENV_REMOTE}
            gitCwd="/srv/acme-sensitive"
            projectWorkspaceRoot="/srv/acme-sensitive"
          />
        </TooltipProvider>,
      ),
    );
    const redactedChip = container.querySelector('[data-slot="vibe-git-info-chip"]');
    expect(redactedChip).not.toBeNull();
    expect(redactedChip?.getAttribute("role")).toBe("group");
    expect(redactedChip?.getAttribute("aria-label")).not.toContain("work@example.com");
    expect(redactedChip?.getAttribute("aria-label")).not.toContain("10.0.0.5");
    expect(redactedChip?.textContent).not.toContain("work@example.com");
    expect(redactedChip?.textContent).not.toContain("10.0.0.5");
    expect(redactedChip?.querySelector("button")).toBeNull();

    // Non-repo hides cleanly
    fixture.vcsStatusByScope.set(
      `${ENV_REMOTE}:/srv/plain-folder`,
      makeGitStatus({ isRepo: false, refName: null }),
    );
    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeGitInfoChip
            environmentId={ENV_REMOTE}
            gitCwd="/srv/plain-folder"
            projectWorkspaceRoot="/srv/plain-folder"
          />
        </TooltipProvider>,
      ),
    );
    expect(container.querySelector('[data-slot="vibe-git-info-chip"]')).toBeNull();
  });

  it("runs project scripts and Git pull against the configured remote environment and repo root", async () => {
    const devScript: ProjectScript = {
      id: "dev",
      name: "Dev",
      command: "pnpm dev",
      icon: "play",
      runOnWorktreeCreate: false,
    };
    const onRunScript = vi.fn();
    const onToggleTerminalDrawer = vi.fn();

    fixture.vcsStatusByScope.set(
      `${ENV_REMOTE}:/srv/acme/packages/web`,
      makeGitStatus({
        refName: "main",
        behindCount: 3,
        aheadCount: 0,
      }),
    );

    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeBoardProjectControls
            environmentId={ENV_REMOTE}
            project={{
              id: PROJECT_ID,
              title: "Acme",
              workspaceRoot: "/srv/acme",
              scripts: [devScript],
            }}
            snapshot={{
              repositoryRoot: "/srv/acme/packages/web",
              gitRepoPath: "./packages/web",
            }}
            board={{ gitRepoPath: "./packages/web" }}
            keybindings={[]}
            preferredScriptId={null}
            onRunScript={onRunScript}
            terminalSessionCount={1}
            terminalWorking
            terminalDrawerOpen={false}
            onToggleTerminalDrawer={onToggleTerminalDrawer}
          />
        </TooltipProvider>,
      ),
    );

    // Run primary project script
    const runBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Run Dev"]');
    expect(runBtn).not.toBeNull();
    await act(async () => runBtn!.click());
    expect(onRunScript).toHaveBeenCalledWith(devScript);

    // Toggle terminal drawer button is shown when a board terminal session exists
    const terminalToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show project terminal"]',
    );
    expect(terminalToggle).not.toBeNull();
    expect(terminalToggle?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => terminalToggle!.click());
    expect(onToggleTerminalDrawer).toHaveBeenCalledTimes(1);

    // Git info chip + Git actions target the remote environment and board repositoryRoot
    const gitInfoChip = container.querySelector('[data-slot="vibe-git-info-chip"]');
    expect(gitInfoChip?.textContent).toContain("main");
    expect(gitInfoChip?.textContent).toContain("↓3");
    // Git branch chip and split-button dividers share the unified strong toolbar border token
    expect(gitInfoChip?.className).toContain("h-7");
    expect(gitInfoChip?.className).toContain("rounded-[10px]");
    expect(gitInfoChip?.className).toContain("border-[var(--line-strong)]");
    expect(gitInfoChip?.className).not.toContain("border-border/75");
    const splitSeparators = Array.from(container.querySelectorAll('[data-slot="separator"]'));
    expect(splitSeparators.length).toBeGreaterThanOrEqual(2);
    for (const separator of splitSeparators) {
      expect(separator.className).toContain("bg-[var(--line-strong)]");
    }

    const pullBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("Pull"),
    );
    expect(pullBtn).toBeDefined();
    await act(async () => pullBtn!.click());
    expect(fixture.vcsPull).toHaveBeenCalledWith({
      environmentId: ENV_REMOTE,
      input: { cwd: "/srv/acme/packages/web" },
    });
  });

  it("degrades cleanly when project has no scripts and is not a Git repository", async () => {
    fixture.vcsStatusByScope.set(
      `${ENV_LOCAL}:/Users/me/notes`,
      makeGitStatus({ isRepo: false, refName: null }),
    );

    await act(async () =>
      root.render(
        <TooltipProvider>
          <VibeBoardProjectControls
            environmentId={ENV_LOCAL}
            project={{
              id: PROJECT_ID,
              title: "Notes",
              workspaceRoot: "/Users/me/notes",
              scripts: [],
            }}
            snapshot={{ repositoryRoot: null, gitRepoPath: null }}
            board={{ gitRepoPath: null }}
            keybindings={[]}
            preferredScriptId={null}
            onRunScript={vi.fn()}
            terminalSessionCount={0}
            terminalWorking={false}
            terminalDrawerOpen={false}
            onToggleTerminalDrawer={vi.fn()}
          />
        </TooltipProvider>,
      ),
    );

    // Actions menu trigger is still available so users can add/import actions
    expect(container.querySelector('button[aria-label="Actions"]')).not.toBeNull();
    // No Git info chip, no Git actions group, and no "Initialize Git" button
    expect(container.querySelector('[data-slot="vibe-git-info-chip"]')).toBeNull();
    expect(container.querySelector('[aria-label="Git actions"]')).toBeNull();
    expect(container.textContent).not.toContain("Initialize Git");
    // No terminal toggle until a session exists
    expect(container.querySelector('button[aria-label*="project terminal"]')).toBeNull();
  });
});
