import {
  isVibeReadOnlyThreadId,
  type EnvironmentId,
  type EditorId,
  type ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveVibeThreadRole } from "@t3tools/shared/vibe";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import { isElectron } from "~/env";
import {
  EllipsisIcon,
  KanbanSquareIcon,
  MessageSquareIcon,
  MonitorSmartphoneIcon,
  SearchIcon,
} from "lucide-react";
import { memo, useState } from "react";
import GitActionsControl from "../GitActionsControl";
import { type DraftId } from "~/composerDraftStore";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ProjectScriptsControlForProject,
  type NewProjectScriptInput,
  type ProjectActionAgentRequest,
  type ProjectScriptActionResult,
} from "../ProjectScriptsControl";
import { isSingletonChat } from "~/lib/chatThreadActions";
import { HostVitalsChip } from "./HostVitalsChip";
import { SharedBackendHeaderControl } from "./SharedBackendHeaderControl";
import { ThreadTitle } from "./ThreadTitle";
import { OpenInPicker } from "./OpenInPicker";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { ProjectFavicon } from "../ProjectFavicon";
import { cn } from "~/lib/utils";
import {
  RemoteConnectionControl,
  type RemoteConnectionHeaderActionHandle,
} from "../remoteControl/RemoteConnectionControl";
import { TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL, ToolbarControl } from "../ui/toolbar-control";
import { TERMINAL_WORKING_DOT_CLASS, TerminalSessionIcon } from "./TerminalSessionIcon";
import {
  openActiveChatLocalSearch,
  useHasAvailableChatLocalSearchTarget,
} from "./search/chatLocalSearchRegistry";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeProjectId?: ProjectId | undefined;
  draftId?: DraftId;
  activeThreadTitle: string;
  activeProjectName: string | undefined;
  /**
   * The thread lives in a workspace Solla Code keeps for itself (Storage
   * cleanup): its name is shown as plain text, and nothing offers a new
   * thread, scripts, an editor or git there.
   */
  projectReadOnly?: boolean;
  activeProjectCwd: string | null;
  openInCwd: string | null;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  rightPanelOpen: boolean;
  gitCwd: string | null;
  /** Which surface fills the thread's main column; drives the header switch. */
  mainSurface?: "chat" | "terminal";
  onMainSurfaceChange?: (surface: "chat" | "terminal") => void;
  /** A subprocess is actively working in one of this thread's terminals. */
  terminalsWorking?: boolean;
  /** The thread's own agent turn is in flight (the chat surface is working). */
  chatWorking?: boolean;
  onNewThreadInProject: () => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: (input: NewProjectScriptInput) => Promise<ProjectScriptActionResult>;
  onUpdateProjectScript: (
    scriptId: string,
    input: NewProjectScriptInput,
  ) => Promise<ProjectScriptActionResult>;
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  projectActionAgentRequest?: ProjectActionAgentRequest | undefined;
}

/**
 * Whether to offer "open in editor / reveal in the file manager".
 *
 * The action opens a directory on the machine running the app, so it only
 * means anything on a client that IS that machine. A phone, or a browser
 * connected over the network, is looking at the same project through a
 * transport that cannot open anything locally — the button either does
 * nothing visible or acts on a machine the user is not sitting at, and it
 * costs header room that a narrow layout does not have.
 *
 * The desktop bridge is the honest test: it exists only in the local desktop
 * app. Environment identity is not enough on its own — a remote browser is
 * still looking at the primary environment.
 */
export function shouldShowOpenInPicker(input: {
  readonly activeProjectName: string | undefined;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** The client is the local desktop app, not a browser reaching it. */
  readonly isDesktopClient: boolean;
}): boolean {
  return (
    Boolean(input.activeProjectName) &&
    input.isDesktopClient &&
    input.primaryEnvironmentId !== null &&
    input.activeThreadEnvironmentId === input.primaryEnvironmentId
  );
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeProjectId,
  draftId,
  activeThreadTitle,
  activeProjectName,
  projectReadOnly = false,
  activeProjectCwd,
  openInCwd,
  activeProjectScripts,
  preferredScriptId,
  keybindings,
  availableEditors,
  rightPanelOpen,
  gitCwd,
  mainSurface,
  onMainSurfaceChange,
  terminalsWorking = false,
  chatWorking = false,
  onNewThreadInProject,
  onRunProjectScript,
  onAddProjectScript,
  onUpdateProjectScript,
  onDeleteProjectScript,
  projectActionAgentRequest,
}: ChatHeaderProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const hasChatLocalSearchTarget = useHasAvailableChatLocalSearchTarget();
  const [mobileRemoteAction, setMobileRemoteAction] =
    useState<RemoteConnectionHeaderActionHandle | null>(null);
  const canShowMobileChatSearch = mainSurface !== "terminal" && hasChatLocalSearchTarget;
  const hasMobileOverflowActions =
    canShowMobileChatSearch ||
    (mainSurface !== undefined && onMainSurfaceChange !== undefined) ||
    mobileRemoteAction !== null;
  const showOpenInPicker =
    !projectReadOnly &&
    shouldShowOpenInPicker({
      activeProjectName,
      activeThreadEnvironmentId,
      primaryEnvironmentId,
      isDesktopClient: isElectron,
    });
  const vibeThreadRole = resolveVibeThreadRole(activeThreadId);
  const isVibeReadOnly = isVibeReadOnlyThreadId(activeThreadId);
  const vibeBoardTo = activeProjectId ? "/vibe/$environmentId/$projectId" : "/vibe";
  return (
    <div className="@container/header-actions flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
        {/* The project always leads the header: knowing which project a
            thread lives in is priority zero, and the thread title alone
            doesn't answer it. It is the one that gives way when the row is
            tight: it shrinks (its name truncates) down to a floor, while the
            title keeps a tappable minimum of its own. As `shrink-0` a long
            project name left the title a few pixels wide on a phone. */}
        {activeProjectName && projectReadOnly ? (
          activeProjectName.trim().toLowerCase() === activeThreadTitle.trim().toLowerCase() ? (
            <span className="inline-flex min-w-6 shrink-0 items-center text-foreground">
              <ProjectFavicon
                environmentId={activeThreadEnvironmentId}
                cwd={activeProjectCwd ?? ""}
                className="size-3.5 shrink-0 text-foreground opacity-100"
              />
            </span>
          ) : (
            <span className="inline-flex min-w-6 shrink-0 items-center gap-1.5 @md/header-actions:min-w-0 @md/header-actions:max-w-[44%] @md/header-actions:shrink">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground">
                <ProjectFavicon
                  environmentId={activeThreadEnvironmentId}
                  cwd={activeProjectCwd ?? ""}
                  className="size-3.5 shrink-0 text-foreground opacity-100"
                />
                <span className="hidden min-w-0 max-w-40 truncate text-sm font-medium @md/header-actions:inline">
                  {activeProjectName}
                </span>
              </span>
              <span
                aria-hidden
                className="hidden shrink-0 text-muted-foreground @md/header-actions:inline"
              >
                /
              </span>
            </span>
          )
        ) : activeProjectName && !isSingletonChat(activeThreadId) ? (
          <span className="inline-flex min-w-6 shrink-0 items-center gap-1.5 @md/header-actions:min-w-0 @md/header-actions:max-w-[44%] @md/header-actions:shrink">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={`New thread in ${activeProjectName}`}
                    onClick={onNewThreadInProject}
                    className="relative inline-flex min-h-6 min-w-6 max-w-full cursor-pointer items-center justify-center gap-1.5 rounded-md px-0.5 text-foreground transition-colors max-md:size-8 max-sm:size-8 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <ProjectFavicon
                  environmentId={activeThreadEnvironmentId}
                  cwd={activeProjectCwd ?? ""}
                  className="size-3.5 shrink-0 text-foreground opacity-100"
                />
                <span className="hidden min-w-0 max-w-40 truncate text-sm font-medium @md/header-actions:inline">
                  {activeProjectName}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="top">New thread in {activeProjectName}</TooltipPopup>
            </Tooltip>
            <span
              aria-hidden
              className="hidden shrink-0 text-muted-foreground @md/header-actions:inline"
            >
              /
            </span>
          </span>
        ) : null}
        <ThreadTitle title={activeThreadTitle} />
        {vibeThreadRole ? (
          <Link
            to={vibeBoardTo as never}
            {...(activeProjectId
              ? {
                  params: {
                    environmentId: activeThreadEnvironmentId,
                    projectId: activeProjectId,
                  } as never,
                }
              : {})}
            data-slot="vibe-thread-board-link"
            aria-label={`Back to Vibe board (${vibeThreadRole.label})`}
            className="relative inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9"
          >
            <KanbanSquareIcon className="size-3 shrink-0" aria-hidden="true" />
            <span>{vibeThreadRole.shortLabel}</span>
          </Link>
        ) : null}
      </div>
      <div
        data-chat-header-actions
        className={cn(
          "flex shrink-0 items-center justify-end gap-[var(--chat-header-actions-gap)] [--chat-header-actions-gap:0.375rem] sm:[--chat-header-actions-gap:0.5rem] @3xl/header-actions:[--chat-header-actions-gap:0.75rem]",
          // The right-panel toggle is parked absolutely over this row's end
          // while the panel is closed. Stop one ordinary gap before it: its
          // footprint plus this row's gap, less the header's own padding.
          rightPanelOpen
            ? "pr-0"
            : "pr-[max(0px,calc(var(--workspace-titlebar-content-right)+var(--chat-header-actions-gap)-var(--chat-header-pad-right,0px)))]",
        )}
      >
        {mainSurface !== undefined && onMainSurfaceChange ? (
          <span className="hidden sm:inline-flex">
            <Tooltip>
              <TooltipTrigger
                render={
                  <ToolbarControl
                    className={TOOLBAR_CONTROL_SQUARE_UNTIL_LABEL}
                    aria-label={
                      mainSurface === "terminal" ? "Switch to chat mode" : "Switch to terminal mode"
                    }
                    onClick={() =>
                      onMainSurfaceChange(mainSurface === "terminal" ? "chat" : "terminal")
                    }
                  />
                }
              >
                {mainSurface === "terminal" ? (
                  // The dot advertises activity on the surface the button
                  // switches TO: on the chat icon it means the agent is
                  // mid-turn, not that a terminal is busy — that activity is
                  // already visible right behind this header.
                  <span className="relative inline-flex size-4 items-center justify-center">
                    <MessageSquareIcon className="size-4" aria-hidden />
                    {chatWorking ? (
                      <span
                        aria-label="Chat working"
                        className={TERMINAL_WORKING_DOT_CLASS}
                        role="status"
                      />
                    ) : null}
                  </span>
                ) : (
                  <TerminalSessionIcon
                    className="size-4"
                    working={terminalsWorking}
                    workingLabel="Terminals working"
                  />
                )}
                {/* Names the surface the button switches to, like every sibling
                    control's label: shown once the header is wide enough. */}
                <span
                  aria-hidden
                  className="sr-only @3xl/header-actions:not-sr-only @3xl/header-actions:ml-0.5"
                >
                  {mainSurface === "terminal" ? "Chat" : "Terminal"}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="bottom">
                {mainSurface === "terminal" ? "Switch to chat mode" : "Switch to terminal mode"}
              </TooltipPopup>
            </Tooltip>
          </span>
        ) : null}
        {activeProjectScripts && !projectReadOnly && !isVibeReadOnly && (
          <div className="inline-flex">
            <ProjectScriptsControlForProject
              environmentId={activeThreadEnvironmentId}
              cwd={activeProjectCwd}
              scripts={activeProjectScripts}
              keybindings={keybindings}
              preferredScriptId={preferredScriptId}
              onRunScript={onRunProjectScript}
              onAddScript={onAddProjectScript}
              onUpdateScript={onUpdateProjectScript}
              onDeleteScript={onDeleteProjectScript}
              agentRequest={projectActionAgentRequest}
            />
          </div>
        )}
        <RemoteConnectionControl
          activeEnvironmentId={activeThreadEnvironmentId}
          className="hidden sm:inline-flex"
          onActionChange={setMobileRemoteAction}
        />
        <SharedBackendHeaderControl environmentId={activeThreadEnvironmentId} />
        {showOpenInPicker && (
          <OpenInPicker
            environmentId={activeThreadEnvironmentId}
            keybindings={keybindings}
            availableEditors={availableEditors}
            openInCwd={openInCwd}
          />
        )}
        {activeProjectName && !projectReadOnly && !isVibeReadOnly && (
          <GitActionsControl
            gitCwd={gitCwd}
            activeThreadRef={scopeThreadRef(activeThreadEnvironmentId, activeThreadId)}
            {...(draftId ? { draftId } : {})}
          />
        )}
        {hasMobileOverflowActions ? (
          <span className="inline-flex sm:hidden">
            <Menu>
              <MenuTrigger
                render={
                  <ToolbarControl
                    className="max-sm:h-8 max-sm:w-8 max-sm:border-0 max-sm:bg-transparent max-sm:px-0"
                    aria-label="More chat actions"
                  />
                }
              >
                <span className="max-sm:inline-flex max-sm:size-8 max-sm:items-center max-sm:justify-center max-sm:rounded-[9px] max-sm:border max-sm:border-[var(--line-strong)] sm:contents">
                  <EllipsisIcon className="size-4" aria-hidden />
                </span>
              </MenuTrigger>
              <MenuPopup align="end" side="bottom">
                {canShowMobileChatSearch ? (
                  <MenuItem
                    onClick={() => {
                      requestAnimationFrame(() => {
                        openActiveChatLocalSearch();
                      });
                    }}
                  >
                    <SearchIcon className="size-4" aria-hidden />
                    <span>Find in chat</span>
                  </MenuItem>
                ) : null}
                {mainSurface !== undefined && onMainSurfaceChange ? (
                  <MenuItem
                    onClick={() =>
                      onMainSurfaceChange(mainSurface === "terminal" ? "chat" : "terminal")
                    }
                  >
                    {mainSurface === "terminal" ? (
                      <MessageSquareIcon className="size-4" aria-hidden />
                    ) : (
                      <TerminalSessionIcon className="size-4" working={terminalsWorking} />
                    )}
                    <span>
                      {mainSurface === "terminal"
                        ? "Switch to chat mode"
                        : "Switch to terminal mode"}
                    </span>
                  </MenuItem>
                ) : null}
                {mobileRemoteAction ? (
                  <MenuItem
                    disabled={mobileRemoteAction.isConnecting}
                    onClick={mobileRemoteAction.trigger}
                  >
                    <MonitorSmartphoneIcon className="size-4" aria-hidden />
                    <span>{mobileRemoteAction.label}</span>
                  </MenuItem>
                ) : null}
              </MenuPopup>
            </Menu>
          </span>
        ) : null}
        {/* Last, so it ends the header row on a wide layout. Hidden when the
            header narrows (phones or desktop split panes) so the thread title
            stays readable. */}
        <HostVitalsChip
          environmentId={activeThreadEnvironmentId}
          className="hidden @5xl/header-actions:inline-flex"
        />
      </div>
    </div>
  );
});
