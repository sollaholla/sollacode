import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import type { ReactNode } from "react";
import { isElectron } from "../../../env";
import { cn } from "~/lib/utils";
import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
} from "~/workspaceTitlebar";
import { ChatHeader } from "../../chat/ChatHeader";
import type { ChatViewRightPanel } from "../useChatViewRightPanel";
import type { ChatViewThreadState } from "../useChatViewThreadState";
import type { ChatViewTimelineState } from "../useChatViewTimelineState";

export type ActiveChatThread = NonNullable<ChatViewThreadState["activeThread"]>;

export interface ChatViewHeaderProps {
  readonly activeThread: ActiveChatThread;
  readonly threadState: ChatViewThreadState;
  readonly timelineState: ChatViewTimelineState;
  readonly rightPanel: ChatViewRightPanel;
  readonly panelLayoutControls: ReactNode;
}

export function ChatViewHeader({
  activeThread,
  threadState,
  timelineState,
  rightPanel,
  panelLayoutControls,
}: ChatViewHeaderProps) {
  const {
    routeKind,
    reserveTitleBarControlInset,
    draftId,
    lastInvokedScriptByProjectId,
    terminalUiState,
    activeTerminalActivity,
    visibleRightPanelOpen,
    inlineRightPanelOwnsTitleBar,
    activeProject,
    visibleProjectScripts,
    handleNewThreadInActiveProject,
    handleMainSurfaceChange,
  } = threadState;
  const { timelineIsWorking, gitCwd, keybindings, availableEditors } = timelineState;
  const {
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
  } = rightPanel;

  return (
    <header
      data-chat-header
      className={cn(
        "bg-background transition-[padding-left] duration-200 ease-out motion-reduce:transition-none",
        // The right padding lives in `--chat-header-pad-right` so the
        // header actions can subtract it when they reserve room for
        // the parked right-panel toggle (see ChatHeader).
        isElectron
          ? cn(
              "workspace-topbar drag-region relative pl-3 sm:pl-5 pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:0.75rem] sm:[--chat-header-pad-right:1.25rem]",
              reserveTitleBarControlInset &&
                !inlineRightPanelOwnsTitleBar &&
                "wco:[--chat-header-pad-right:var(--workspace-native-controls-inset)]",
            )
          : "workspace-topbar pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:calc(env(safe-area-inset-right)+0.75rem)] sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:[--chat-header-pad-right:calc(env(safe-area-inset-right)+1.25rem)]",
        isElectron
          ? COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS
          : COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
      )}
    >
      <ChatHeader
        activeThreadEnvironmentId={activeThread.environmentId}
        activeThreadId={activeThread.id}
        activeProjectId={activeProject?.id}
        {...(routeKind === "draft" && draftId ? { draftId } : {})}
        activeThreadTitle={activeThread.title}
        activeProjectName={activeProject?.title}
        projectReadOnly={activeProject ? isBuiltInProject(activeProject) : false}
        activeProjectCwd={activeProject?.workspaceRoot ?? null}
        openInCwd={gitCwd}
        activeProjectScripts={visibleProjectScripts}
        preferredScriptId={
          activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
        }
        keybindings={keybindings}
        availableEditors={availableEditors}
        rightPanelOpen={visibleRightPanelOpen}
        gitCwd={gitCwd}
        mainSurface={terminalUiState.mainSurface}
        terminalsWorking={activeTerminalActivity !== null}
        chatWorking={timelineIsWorking}
        onMainSurfaceChange={handleMainSurfaceChange}
        onNewThreadInProject={handleNewThreadInActiveProject}
        onRunProjectScript={runProjectScript}
        onAddProjectScript={saveProjectScript}
        onUpdateProjectScript={updateProjectScript}
        onDeleteProjectScript={deleteProjectScript}
        projectActionAgentRequest={projectActionAgentRequest}
      />
      {!visibleRightPanelOpen ? panelLayoutControls : null}
    </header>
  );
}
