import { isVibeItemChat } from "../../vibeItemChats";
import { useRightPanelStore } from "../../rightPanelStore";
import type {
  EditorId,
  EnvironmentId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  TimestampFormat,
} from "@t3tools/contracts";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { ArrowUpRightIcon, PinIcon, PinOffIcon } from "lucide-react";
import { lazy, Suspense, type ReactNode, type RefObject } from "react";

import type { DraftId } from "../../composerDraftStore";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import { RightPanelOwnerContext } from "../../rightPanelOwner";
import type { RightPanelSurface } from "../../rightPanelStore";
import type { PanelProposedPlan, TaskListState } from "../../session-logic";
import type { Project } from "../../types";
import { ThreadArtifactSurface } from "../artifacts/ThreadArtifactSurface";
import PlanSidebar from "../PlanSidebar";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { PersistentThreadTerminalPanel } from "./PersistentThreadTerminal";

const PreviewPanel = lazy(() =>
  import("../preview/PreviewPanel").then((module) => ({ default: module.PreviewPanel })),
);
const DiffPanel = lazy(() => import("../DiffPanel"));
const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));
const HostFilePreview = lazy(() => import("../files/HostFilePreview"));
const CodeSurface = lazy(() => import("../code/CodeSurface"));
const SimulatorSurface = lazy(() => import("../simulator/SimulatorSurface"));

export interface ChatRightPanelSurfaceContentProps {
  readonly surface: RightPanelSurface | null;
  readonly pane: "primary" | "secondary";
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly activeProject: Project | null;
  readonly activeWorkspaceRoot: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly configuredPreviewUrls: ReadonlyArray<string>;
  readonly promotingSideChatThreadId: string | null;
  readonly activeTerminalLaunchContext: {
    readonly threadId: ScopedThreadRef["threadId"];
    readonly cwd: string;
    readonly worktreePath: string | null;
  } | null;
  readonly terminalFocusRequestId: number;
  readonly newTerminalShortcutLabel: string | null;
  readonly closeTerminalShortcutLabel: string | null;
  readonly diffPanelGitStatusResolutionKey: string;
  readonly initialDiffPanelGitScope: "unstaged" | "branch";
  readonly taskList: TaskListState | null;
  readonly panelProposedPlan: PanelProposedPlan | null;
  readonly planSidebarLabel: string;
  readonly gitCwd: string | null;
  readonly timestampFormat: TimestampFormat;
  readonly shouldUsePlanSidebarSheet: boolean;
  readonly planSidebarOpen: boolean;
  readonly codeSurfaceSaveControlRef: RefObject<{
    readonly pauseAutoSave: () => void;
    readonly resumeAutoSave: () => void;
    readonly discard: () => void;
  } | null>;
  readonly onCloseSurface: (surface: RightPanelSurface) => void;
  readonly sideChatPinned?: boolean | undefined;
  readonly onTogglePinSideChat?: (
    surface: Extract<RightPanelSurface, { kind: "side-chat" }>,
  ) => void;
  readonly onPromoteSideChat: (surface: Extract<RightPanelSurface, { kind: "side-chat" }>) => void;
  readonly renderEmbeddedSideChat: (
    surface: Extract<RightPanelSurface, { kind: "side-chat" }>,
  ) => ReactNode;
  readonly onAddTerminalContext: (selection: TerminalContextSelection) => void;
  readonly onNewTerminal: () => void;
  readonly onActiveTerminalChange: (terminalId: string) => void;
  readonly onCloseTerminal: (terminalId: string) => void;
  readonly onCodePendingChange: (relativePath: string, pending: boolean) => void;
  readonly onClosePlanSidebar: () => void;
  readonly onClosePreviewPanel: () => void;
  readonly onOpenFileSurface: (relativePath: string) => void;
  readonly onOpenFileInCodeSurface: (relativePath: string, line?: number) => void;
  readonly onFilePendingChange: (relativePath: string, pending: boolean) => void;
}

const FILE_SURFACE_LOADING_FALLBACK = (
  <div
    role="status"
    aria-label="Loading file"
    className="flex min-h-0 flex-1 flex-col gap-3 bg-background p-5"
  >
    <div className="h-3.5 w-2/5 rounded bg-muted" />
    <div className="h-3 w-4/5 rounded bg-muted/80" />
    <div className="h-3 w-3/4 rounded bg-muted/80" />
    <div className="h-3 w-1/2 rounded bg-muted/60" />
  </div>
);

const DIFF_SURFACE_LOADING_FALLBACK = (
  <div
    role="status"
    aria-label="Loading diff"
    className="flex min-h-0 flex-1 flex-col gap-3 bg-background p-5"
  >
    <div className="h-3.5 w-1/3 rounded bg-muted" />
    <div className="h-3 w-4/5 rounded bg-muted/80" />
    <div className="h-3 w-2/3 rounded bg-muted/80" />
    <div className="h-3 w-1/2 rounded bg-muted/60" />
  </div>
);

const PREVIEW_SURFACE_LOADING_FALLBACK = (
  <div
    role="status"
    aria-label="Loading preview"
    className="flex min-h-0 flex-1 items-center justify-center bg-background text-xs text-muted-foreground"
  >
    Loading preview…
  </div>
);

/**
 * Renders an individual right-panel surface (artifact, side chat, preview,
 * simulator, terminal, diff, plan, code IDE, or file viewer) behind lazy
 * boundaries and error isolation.
 */
export function ChatRightPanelSurfaceContent(props: ChatRightPanelSurfaceContentProps) {
  const {
    surface,
    pane,
    activeThreadRef,
    activeThreadKey,
    activeProject,
    activeWorkspaceRoot,
    environmentId,
    composerDraftTarget,
    keybindings,
    availableEditors,
    configuredPreviewUrls,
    promotingSideChatThreadId,
    activeTerminalLaunchContext,
    terminalFocusRequestId,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
    diffPanelGitStatusResolutionKey,
    initialDiffPanelGitScope,
    taskList,
    panelProposedPlan,
    planSidebarLabel,
    gitCwd,
    timestampFormat,
    shouldUsePlanSidebarSheet,
    planSidebarOpen,
    codeSurfaceSaveControlRef,
    onCloseSurface,
    sideChatPinned,
    onTogglePinSideChat,
    onPromoteSideChat,
    renderEmbeddedSideChat,
    onAddTerminalContext,
    onNewTerminal,
    onActiveTerminalChange,
    onCloseTerminal,
    onCodePendingChange,
    onClosePlanSidebar,
    onClosePreviewPanel,
    onOpenFileSurface,
    onOpenFileInCodeSurface,
    onFilePendingChange,
  } = props;

  if (!activeThreadRef || !surface) return null;

  if (surface.kind === "artifact") {
    const artifactBoundaryKey = `${pane}:${activeThreadKey}:${surface.id}`;
    return (
      <RenderErrorBoundary
        key={artifactBoundaryKey}
        resetKey={artifactBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load this artifact. Close the tab and open it again.
          </div>
        }
      >
        <ThreadArtifactSurface
          threadRef={activeThreadRef}
          surface={surface}
          onCloseSurface={() => onCloseSurface(surface)}
        />
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "side-chat") {
    const workflow = isVibeItemChat(surface.resourceId);
    const sideChatBoundaryKey = `${pane}:${activeThreadKey}:${surface.id}:${surface.resourceId}`;
    return (
      <RenderErrorBoundary
        key={sideChatBoundaryKey}
        resetKey={sideChatBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the side chat. Close the tab and open it again.
          </div>
        }
      >
        <div className="flex min-h-0 flex-1 flex-col" data-side-chat-surface>
          <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border px-3">
            <span className="truncate text-xs text-muted-foreground">
              {workflow ? "Vibe item chat" : "Interactive sub-agent · isolated from the main chat"}
            </span>
            {workflow ? (
              <button
                type="button"
                className="h-7 shrink-0 rounded-md px-2 text-xs font-medium hover:bg-accent"
                onClick={() => useRightPanelStore.getState().setOpen(activeThreadRef, false)}
              >
                Back to main chat
              </button>
            ) : (
              <div className="flex shrink-0 items-center gap-1">
                {onTogglePinSideChat ? (
                  <button
                    type="button"
                    aria-pressed={sideChatPinned === true}
                    title={
                      sideChatPinned === true
                        ? "Unpin side chat"
                        : "Pin side chat so scheduled runs keep it visible"
                    }
                    className={
                      sideChatPinned === true
                        ? "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-amber-500/12 px-2 text-xs font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
                        : "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground"
                    }
                    onClick={() => onTogglePinSideChat(surface)}
                  >
                    {sideChatPinned === true ? (
                      <PinOffIcon className="size-3.5" aria-hidden />
                    ) : (
                      <PinIcon className="size-3.5" aria-hidden />
                    )}
                    {sideChatPinned === true ? "Pinned" : "Pin"}
                  </button>
                ) : null}
                {activeProject && !isAgentsProjectId(activeProject.id) ? (
                  <button
                    type="button"
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition hover:bg-accent hover:text-foreground disabled:cursor-wait disabled:opacity-50"
                    disabled={promotingSideChatThreadId === surface.resourceId}
                    onClick={() => onPromoteSideChat(surface)}
                  >
                    <ArrowUpRightIcon className="size-3.5" aria-hidden />
                    {promotingSideChatThreadId === surface.resourceId
                      ? "Promoting…"
                      : "Promote to thread"}
                  </button>
                ) : null}
              </div>
            )}
          </div>
          <RightPanelOwnerContext.Provider value={activeThreadRef}>
            {renderEmbeddedSideChat(surface)}
          </RightPanelOwnerContext.Provider>
        </div>
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "preview") {
    const previewBoundaryKey = `${pane}:${activeThreadKey}:${surface.id}:${surface.resourceId ?? ""}`;
    return (
      <RenderErrorBoundary
        key={previewBoundaryKey}
        resetKey={previewBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the preview surface. Close the tab and open it again.
          </div>
        }
      >
        <Suspense fallback={PREVIEW_SURFACE_LOADING_FALLBACK}>
          <PreviewPanel
            mode="embedded"
            threadRef={activeThreadRef}
            tabId={surface.resourceId}
            configuredUrls={configuredPreviewUrls}
            visible
            isPrimaryActionTarget={pane === "primary"}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "simulator") {
    const simulatorBoundaryKey = `${pane}:${activeThreadKey}:${surface.id}`;
    return (
      <RenderErrorBoundary
        key={simulatorBoundaryKey}
        resetKey={simulatorBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the Simulator surface. Close the tab and open it again.
          </div>
        }
      >
        <Suspense
          fallback={
            <div
              role="status"
              aria-label="Loading simulator"
              className="flex h-full items-center justify-center text-xs text-muted-foreground"
            >
              Loading Simulator…
            </div>
          }
        >
          <SimulatorSurface
            key={simulatorBoundaryKey}
            surfaceId={surface.id}
            threadRef={activeThreadRef}
            tabId={surface.resourceId}
            simulator={surface.resourceId !== null ? surface.simulator : null}
            visible
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "terminal") {
    return (
      <PersistentThreadTerminalPanel
        key={`${pane}:${activeThreadKey}:${surface.id}`}
        threadRef={activeThreadRef}
        surface={surface}
        launchContext={activeTerminalLaunchContext}
        focusRequestId={terminalFocusRequestId}
        keybindings={keybindings}
        onAddTerminalContext={onAddTerminalContext}
        onNewTerminal={onNewTerminal}
        onActiveTerminalChange={onActiveTerminalChange}
        onCloseTerminal={onCloseTerminal}
        newShortcutLabel={newTerminalShortcutLabel ?? undefined}
        closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
      />
    );
  }

  if (surface.kind === "diff") {
    const diffBoundaryKey = `${pane}:${activeThreadKey}:${diffPanelGitStatusResolutionKey}`;
    return (
      <RenderErrorBoundary
        key={diffBoundaryKey}
        resetKey={diffBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the diff surface. Close the tab and open it again.
          </div>
        }
      >
        <Suspense fallback={DIFF_SURFACE_LOADING_FALLBACK}>
          <DiffPanel
            key={diffBoundaryKey}
            mode="embedded"
            threadRef={activeThreadRef}
            composerDraftTarget={composerDraftTarget}
            initialGitScope={initialDiffPanelGitScope}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "plan") {
    const planBoundaryKey = `${pane}:${activeThreadKey}:plan`;
    return (
      <RenderErrorBoundary
        key={planBoundaryKey}
        resetKey={planBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the plan panel. Close the tab and open it again.
          </div>
        }
      >
        <PlanSidebar
          taskList={taskList}
          proposedPlan={panelProposedPlan}
          label={planSidebarLabel}
          environmentId={environmentId}
          threadRef={activeThreadRef}
          markdownCwd={gitCwd ?? undefined}
          workspaceRoot={activeWorkspaceRoot}
          timestampFormat={timestampFormat}
          mode="embedded"
        />
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "code" && activeProject && activeWorkspaceRoot) {
    const codeBoundaryKey = `${pane}:${activeThreadKey}:${activeWorkspaceRoot}`;
    return (
      <RenderErrorBoundary
        key={codeBoundaryKey}
        resetKey={codeBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the Code IDE. Close the Code panel and open it again.
          </div>
        }
      >
        <Suspense
          fallback={
            <div
              role="status"
              aria-label="Loading Code IDE"
              className="flex h-full items-center justify-center text-xs text-muted-foreground"
            >
              Loading Code IDE…
            </div>
          }
        >
          <CodeSurface
            key={codeBoundaryKey}
            environmentId={activeProject.environmentId}
            cwd={activeWorkspaceRoot}
            projectName={activeProject.title}
            threadRef={activeThreadRef}
            composerDraftTarget={composerDraftTarget}
            keybindings={keybindings}
            availableEditors={availableEditors}
            onPendingChange={onCodePendingChange}
            saveControlRef={codeSurfaceSaveControlRef}
            onReturnToChat={
              shouldUsePlanSidebarSheet
                ? planSidebarOpen
                  ? onClosePlanSidebar
                  : onClosePreviewPanel
                : undefined
            }
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  if (surface.kind === "host-file") {
    const hostFileBoundaryKey = `${pane}:${surface.id}:${surface.path}`;
    return (
      <RenderErrorBoundary
        key={hostFileBoundaryKey}
        resetKey={hostFileBoundaryKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t show this file. Close the tab and open it again.
          </div>
        }
      >
        <Suspense fallback={FILE_SURFACE_LOADING_FALLBACK}>
          <HostFilePreview
            key={`${pane}:${surface.id}`}
            threadRef={activeThreadRef}
            path={surface.path}
            sourceThreadId={surface.sourceThreadId}
            sourceActivityId={surface.sourceActivityId}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  if (
    (surface.kind === "files" || surface.kind === "file") &&
    activeProject &&
    activeWorkspaceRoot
  ) {
    const filePanelMountKey = `${pane}:${activeProject.environmentId}:${activeWorkspaceRoot}`;
    const fileBoundaryResetKey = `${filePanelMountKey}:${surface.kind === "file" ? (surface.relativePath ?? "") : "files"}`;
    return (
      <RenderErrorBoundary
        key={filePanelMountKey}
        resetKey={fileBoundaryResetKey}
        fallback={
          <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
            Couldn’t load the file preview. Close the Files panel and open it again.
          </div>
        }
      >
        <Suspense fallback={FILE_SURFACE_LOADING_FALLBACK}>
          <FilePreviewPanel
            key={filePanelMountKey}
            environmentId={activeProject.environmentId}
            cwd={activeWorkspaceRoot}
            projectName={activeProject.title}
            threadRef={activeThreadRef}
            composerDraftTarget={composerDraftTarget}
            keybindings={keybindings}
            availableEditors={availableEditors}
            relativePath={surface.kind === "file" ? surface.relativePath : null}
            revealLine={surface.kind === "file" ? surface.revealLine : null}
            revealRequestId={surface.kind === "file" ? surface.revealRequestId : 0}
            onOpenFile={onOpenFileSurface}
            onOpenInCode={onOpenFileInCodeSurface}
            onPendingChange={onFilePendingChange}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
  }

  return null;
}
