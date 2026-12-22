import {
  EnvironmentId,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type DiscoveredLocalServer,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { messageImageId, type ThreadImage } from "@t3tools/client-runtime/state/thread-images";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ThreadShell } from "../../types";
import { ChatOverviewCollapsedToggle, ChatOverviewPanel } from "./ChatOverviewPanel";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-main"),
};

function makeSideChat(overrides: Partial<ThreadShell> = {}): ThreadShell {
  const id = overrides.id ?? ThreadId.make("side-1");
  return {
    id,
    environmentId: THREAD_REF.environmentId,
    projectId: ProjectId.make("project-1"),
    title: "Inspect cache behavior (side chat)",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: {
      threadId: id,
      status: "running",
      providerName: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      runtimeMode: "full-access",
      activeTurnId: TurnId.make("turn-1"),
      lastError: null,
      updatedAt: "2026-10-01T10:05:00.000Z",
    },
    branch: "feat/overview",
    worktreePath: null,
    createdAt: "2026-10-01T10:00:00.000Z",
    updatedAt: "2026-10-01T10:05:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    isSideChat: true,
    sideChatParentThreadId: THREAD_REF.threadId,
    latestTurn: null,
    latestUserMessageAt: "2026-10-01T10:01:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    backgroundTasks: null,
    pendingWork: null,
    ...overrides,
  };
}

function makeGitStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    refName: "feat/overview-rail",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [
        { path: "apps/web/src/components/ChatView.tsx", insertions: 84, deletions: 12 },
        { path: "apps/web/src/uiStateStore.ts", insertions: 14, deletions: 2 },
      ],
      insertions: 98,
      deletions: 14,
    },
    aheadCount: 2,
    behindCount: 1,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    hasUpstream: true,
    pr: {
      number: 42,
      title: "Add desktop chat overview rail",
      url: "https://example.com/acme/repo/pull/42",
      baseRef: "main",
      headRef: "feat/overview-rail",
      state: "open",
    },
    ...overrides,
  };
}

describe("ChatOverviewPanel", () => {
  it("renders git stats, clickable side chats with status dot and last output, tasks, and workspace items", () => {
    const sideChat = makeSideChat();
    const discoveredPorts: DiscoveredLocalServer[] = [
      {
        host: "127.0.0.1",
        port: 5173,
        url: "http://127.0.0.1:5173",
        processName: "node",
        pid: 4242,
        terminal: null,
        label: "Vite dev",
        command: "vite",
      },
    ];
    const browserTabs: PreviewSessionSnapshot[] = [
      {
        threadId: THREAD_REF.threadId,
        tabId: PreviewTabId.make("tab-1"),
        navStatus: {
          _tag: "Success",
          url: "http://127.0.0.1:5173/dashboard",
          title: "Acme Dashboard",
        },
        canGoBack: false,
        canGoForward: false,
        updatedAt: "2026-10-01T10:05:00.000Z",
      },
    ];

    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread
        resolvedTheme="dark"
        panelWidth={260}
        gitStatus={makeGitStatus()}
        isGitRepo
        isWorktree
        sideChats={[sideChat]}
        sideChatAvailable
        sideChatPreviewOverrides={{
          [sideChat.id]: {
            kind: "assistant",
            text: "Found the stale cache entry in store.ts and verified the fix.",
          },
        }}
        artifactsOverride={[]}
        discoveredPortsOverride={discoveredPorts}
        taskList={{
          steps: [
            { step: "Add width gating", status: "completed" },
            { step: "Wire ChatView rail", status: "inProgress" },
            { step: "Update user docs", status: "pending" },
          ],
        }}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[
          {
            taskId: "bg-1",
            taskType: "local_bash",
            title: "Running focused unit tests",
            summary: null,
            lastToolName: "bash",
            status: "running",
            startedAt: "2026-10-01T10:04:00.000Z",
            updatedAt: "2026-10-01T10:05:00.000Z",
            toolUses: 2,
          },
        ]}
        terminals={[{ terminalId: "term-1", label: "dev server", running: true }]}
        browserTabs={browserTabs}
        filesAvailable
        diffAvailable
        remoteEnvironmentLabel="Studio Mac"
        messageCount={12}
        checkpointCount={3}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    expect(markup).toContain('data-chat-overview-panel="true"');
    expect(markup).toContain("width:260px");
    expect(markup).toContain("feat/overview-rail");
    expect(markup).toContain("Worktree");
    expect(markup).toContain("↑2");
    expect(markup).toContain("↓1");
    expect(markup).toContain("#42");
    expect(markup).toContain("2 files");
    expect(markup).toContain("+98");
    expect(markup).toContain("-14");
    expect(markup).toContain("ChatView.tsx");
    expect(markup).toContain('data-chat-overview-side-chat="side-1"');
    expect(markup).toContain('data-side-chat-status-dot="working"');
    expect(markup).toContain("Inspect cache behavior");
    expect(markup).toContain("Found the stale cache entry in store.ts and verified the fix.");
    expect(markup).toContain("1/3");
    expect(markup).toContain("Wire ChatView rail");
    expect(markup).toContain("Running focused unit tests");
    expect(markup).toContain("dev server");
    expect(markup).toContain(":5173");
    expect(markup).toContain("Acme Dashboard");
    expect(markup).toContain("Studio Mac");
    expect(markup).toContain("12 messages");
    expect(markup).toContain("3 checkpoints");
    // Ensure no continuously repainting animation utilities are emitted.
    expect(markup).not.toContain("animate-pulse");
    expect(markup).not.toContain("animate-spin");
  });

  it("renders a quiet clean-tree state and quick side-chat action when there are no side chats yet", () => {
    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread
        resolvedTheme="light"
        panelWidth={224}
        gitStatus={makeGitStatus({
          hasWorkingTreeChanges: false,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          aheadCount: 0,
          behindCount: 0,
          pr: null,
        })}
        isGitRepo
        isWorktree={false}
        sideChats={[]}
        sideChatAvailable
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[]}
        terminals={[]}
        browserTabs={[]}
        filesAvailable
        diffAvailable
        remoteEnvironmentLabel={null}
        messageCount={4}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenNewTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    expect(markup).toContain("Working tree clean");
    expect(markup).toContain("Side chat");
    expect(markup).toContain("Files");
    expect(markup).toContain("Terminal");
    expect(markup).not.toContain('aria-label="Side chats"');
  });

  it("renders a compact restore button when collapsed", () => {
    const markup = renderToStaticMarkup(
      <ChatOverviewCollapsedToggle hasActiveIndicator onExpand={vi.fn()} />,
    );

    expect(markup).toContain('data-chat-overview-restore="true"');
    expect(markup).toContain('aria-label="Show chat overview"');
    expect(markup).toContain("Overview");
  });

  it("shows uncommitted changes label when working tree changes have no line-stat entries", () => {
    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread
        resolvedTheme="dark"
        panelWidth={240}
        gitStatus={makeGitStatus({
          hasWorkingTreeChanges: true,
          workingTree: { files: [], insertions: 0, deletions: 0 },
          pr: null,
        })}
        isGitRepo
        isWorktree={false}
        sideChats={[]}
        sideChatAvailable={false}
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[]}
        terminals={[]}
        browserTabs={[]}
        filesAvailable
        diffAvailable
        remoteEnvironmentLabel={null}
        messageCount={1}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    expect(markup).toContain("Uncommitted changes");
    expect(markup).not.toContain("0 files");
    expect(markup).toContain("overscroll-contain");
  });

  it("ensures git summary, Diff, changed file, and overflow buttons meet 24px min-height with focus rings", () => {
    const manyFiles = Array.from({ length: 8 }, (_, index) => ({
      path: `src/file-${index + 1}.ts`,
      insertions: index + 1,
      deletions: 1,
    }));
    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread
        resolvedTheme="dark"
        panelWidth={260}
        gitStatus={makeGitStatus({
          hasWorkingTreeChanges: true,
          workingTree: { files: manyFiles, insertions: 36, deletions: 8 },
        })}
        isGitRepo
        isWorktree={false}
        sideChats={[]}
        sideChatAvailable={false}
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[]}
        terminals={[]}
        browserTabs={[]}
        filesAvailable
        diffAvailable
        remoteEnvironmentLabel={null}
        messageCount={1}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    const buttons = [...markup.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    const gitButtons = buttons.filter((match) =>
      /8[\s\S]*files|Diff|file-\d+\.ts|more[\s\S]*files/.test(match[2] ?? ""),
    );
    expect(gitButtons.length).toBeGreaterThanOrEqual(4);
    for (const match of gitButtons) {
      const attrs = match[1] ?? "";
      expect(attrs).toContain("min-h-6");
      expect(attrs).toContain("focus-visible:ring-2");
    }
  });

  it("renders the Images sidebar section for display_image and preview thumbnails even when other sections are empty", () => {
    const images: ThreadImage[] = [
      {
        id: messageImageId("att-display-1"),
        name: "screenshot.png",
        source: { kind: "src", src: "https://host/api/attachments/att-display-1" },
      },
      {
        id: messageImageId("att-display-2"),
        name: "screenshot.png",
        source: { kind: "src", src: "https://host/api/attachments/att-display-2" },
      },
    ];
    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread={false}
        resolvedTheme="dark"
        panelWidth={260}
        gitStatus={null}
        isGitRepo={false}
        isWorktree={false}
        sideChats={[]}
        sideChatAvailable={false}
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[]}
        images={images}
        terminals={[]}
        browserTabs={[]}
        filesAvailable={false}
        diffAvailable={false}
        remoteEnvironmentLabel={null}
        messageCount={0}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    expect(markup).toContain('aria-label="Images"');
    expect(markup).toContain('data-chat-overview-images="true"');
    expect(markup).toContain('data-chat-overview-image="message-attachment:att-display-1"');
    expect(markup).toContain('data-chat-overview-image="message-attachment:att-display-2"');
    expect(markup).toContain("thumbnail=1");
    expect(markup).toContain(">2<");
  });

  it("applies a bounded scrollable grid when a chat has more than 9 images", () => {
    const manyImages: ThreadImage[] = Array.from({ length: 12 }, (_, index) => ({
      id: messageImageId(`att-${index + 1}`),
      name: `capture-${index + 1}.png`,
      source: { kind: "src", src: `https://host/api/attachments/att-${index + 1}` },
    }));
    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread={false}
        resolvedTheme="light"
        panelWidth={260}
        gitStatus={null}
        isGitRepo={false}
        isWorktree={false}
        sideChats={[]}
        sideChatAvailable={false}
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Tasks"
        runningBackgroundTasks={[]}
        images={manyImages}
        terminals={[]}
        browserTabs={[]}
        filesAvailable={false}
        diffAvailable={false}
        remoteEnvironmentLabel={null}
        messageCount={0}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenPlan={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
      />,
    );

    expect(markup).toContain("max-h-56 overflow-y-auto overscroll-contain");
    expect(markup).toContain(">12<");
  });

  it("renders pin indicators on pinned side chats and an expandable archived side chats section", () => {
    const pinnedSideChat = makeSideChat({
      id: ThreadId.make("side-pinned"),
      title: "Pinned investigation (side chat)",
      pinnedAt: "2026-10-01T10:02:00.000Z",
    });
    const archivedSideChat = makeSideChat({
      id: ThreadId.make("side-archived-1"),
      title: "Older scheduled check (side chat)",
      archivedAt: "2026-10-01T09:00:00.000Z",
      session: null,
    });

    const markup = renderToStaticMarkup(
      <ChatOverviewPanel
        threadRef={THREAD_REF}
        isServerThread
        resolvedTheme="dark"
        panelWidth={260}
        gitStatus={null}
        isGitRepo={false}
        isWorktree={false}
        sideChats={[pinnedSideChat]}
        archivedSideChats={[archivedSideChat]}
        sideChatAvailable
        sideChatPreviewOverrides={{
          [pinnedSideChat.id]: { kind: "assistant", text: "Pinned summary" },
        }}
        taskList={null}
        hasProposedPlan={false}
        planSidebarLabel="Plan"
        runningBackgroundTasks={[]}
        terminals={[]}
        browserTabs={[]}
        filesAvailable={false}
        diffAvailable={false}
        remoteEnvironmentLabel={null}
        messageCount={4}
        checkpointCount={0}
        onCollapse={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFiles={vi.fn()}
        onOpenSideChat={vi.fn()}
        onOpenArchivedSideChat={vi.fn()}
        onRestoreArchivedSideChat={vi.fn()}
        onAddSideChat={vi.fn()}
        onOpenArtifact={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenPort={vi.fn()}
        onOpenBrowserTab={vi.fn()}
        artifactsOverride={[]}
        discoveredPortsOverride={[]}
      />,
    );

    expect(markup).toContain('aria-label="Pinned"');
    expect(markup).toContain('data-chat-overview-archived-side-chats="true"');
    expect(markup).toContain("Archived side chats");
  });
});
