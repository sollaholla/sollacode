import {
  useNotificationDismissals,
  useNotificationHighlight,
} from "../../state/threadNotifications";
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { agentPresence } from "@t3tools/client-runtime/state/agent-appearance";
import { type EnvironmentId, type VmAgent, VmAgentId } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  GitForkIcon,
  LayoutDashboardIcon,
  ListTodoIcon,
  PanelRightIcon,
  PanelTopCloseIcon,
  PencilIcon,
  ScrollTextIcon,
} from "lucide-react";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { memo, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { PanelLayoutControls } from "../chat/PanelLayoutControls";
import { HostVitalsChip } from "../chat/HostVitalsChip";
import { shortcutLabelForCommand } from "../../keybindings";
import { RemoteConnectionControl } from "../remoteControl/RemoteConnectionControl";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { useRightPanelStore } from "../../rightPanelStore";
import { isElectron } from "../../env";
import { useIsMobile } from "../../hooks/useMediaQuery";
import { useUiStateStore } from "../../uiStateStore";
import { useStartupResumeStore } from "../../startupResumeStore";
import { deriveWorkingSideChatsByParent, sideChatParentActivityKey } from "../../sideChat";
import {
  agentRowAvatarMood,
  promoteAgentRowStatus,
  resolveSidebarV2Status,
} from "../Sidebar.logic";
import { isAgentCallPhaseOpen } from "../../agentCall/agentCallLogic";
import { useAgentCallContext } from "../../agentCall/AgentCallProvider";
import { useMobileTopBarTrailingSlot } from "../mobile/mobileTopBarSlot";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { Button } from "../ui/button";
import { ToolbarControl } from "../ui/toolbar-control";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { AgentCallButton } from "../agentCall/AgentCallButton";
import { AgentChatSurface } from "./AgentChatSurface";
import { AgentGlyph } from "./AgentGlyph";
import { AgentMessagesToggle } from "./AgentMessagesToggle";
import { AgentPowerToggle } from "./AgentPowerToggle";
import { RenameAgentDialog } from "./RenameAgentDialog";
import { AgentVoiceMenu } from "./AgentVoiceMenu";
import { AgentCollaborationPanel } from "./AgentCollaborationPanel";
import { AgentRulesPanel } from "./AgentRulesPanel";
import { AgentAttentionStack } from "./AgentAttentionStack";
import {
  resolveAgentChatAttention,
  resolveInlineAgentNotification,
  summarizeAgentAlerts,
} from "./agentNotifications";
import { hasAgentDashboard } from "./agentWorkspaceNavigation";
import { pruneWaitingOnYouAttachment } from "./waitingOnYouAttachment";
import { AgentArtifactPanel, AgentTasksPanel } from "./AgentWorkspacePanels";
import { useAgentHeaderFold } from "./useAgentHeaderFold";

export type AgentWorkspaceView = "chat" | "activity" | "tasks" | "dashboard" | "rules";

const VIEW_LABELS: Record<AgentWorkspaceView, string> = {
  chat: "Chat",
  activity: "Activity",
  tasks: "Scheduled work",
  dashboard: "Dashboard",
  rules: "Rules",
};

/**
 * The full surface for one agent: its single-thread chat (the real {@link
 * ChatView} — model picker, effort, usage, everything), with the full right
 * panel (Browser, Simulator, Terminal, Code, Files, Artifacts, Diff, and Side
 * Chat). Contextual history and settings stay behind one compact tools menu.
 */
export function AgentWorkspace(props: {
  readonly agentId: string;
  readonly environmentId?: EnvironmentId | null;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = props.environmentId ?? primaryEnvironmentId;
  if (!environmentId) {
    return <CenteredNote text="Connect an environment to use agents." />;
  }
  return <AgentWorkspaceResolved agentId={props.agentId} environmentId={environmentId} />;
}

function AgentWorkspaceResolved(props: {
  readonly agentId: string;
  readonly environmentId: EnvironmentId;
}) {
  const { environmentId } = props;
  const [view, setView] = useState<AgentWorkspaceView>("chat");
  const [renameTarget, setRenameTarget] = useState<VmAgent | null>(null);
  const [projectScriptsPortalTarget, setProjectScriptsPortalTarget] =
    useState<HTMLDivElement | null>(null);

  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId, input: {} }),
    [environmentId],
  );
  const result = useAtomValue(agentsAtom);
  const registryUnavailable = AsyncResult.isFailure(result);
  const latest = Option.getOrNull(AsyncResult.value(result));
  const registrySnapshot = latest && latest.type === "snapshot" ? latest : null;
  const agents: ReadonlyArray<VmAgent> = registrySnapshot?.agents ?? [];
  const agent = agents.find((candidate) => candidate.vmAgentId === props.agentId) ?? null;
  const workspaceAtom = useMemo(
    () =>
      vmAgentEnvironment.workspace({
        environmentId,
        input: { vmAgentId: VmAgentId.make(props.agentId) },
      }),
    [environmentId, props.agentId],
  );
  const workspaceResult = useAtomValue(workspaceAtom);
  const workspaceItem = Option.getOrNull(AsyncResult.value(workspaceResult));
  const workspace = workspaceItem?.type === "snapshot" ? workspaceItem : null;
  const agentKey = `${environmentId}:${props.agentId}`;
  const [revealedNotification, setRevealedNotification] = useState<{
    readonly agentKey: string;
    readonly notificationId: string | null;
  }>({ agentKey, notificationId: null });
  useEffect(() => {
    if (view !== "chat" || workspace === null) return;
    setRevealedNotification((current) => {
      const currentId = current.agentKey === agentKey ? current.notificationId : null;
      const next = resolveInlineAgentNotification(workspace.notifications, currentId);
      const nextId = next?.notificationId ?? null;
      if (current.agentKey === agentKey && current.notificationId === nextId) return current;
      return { agentKey, notificationId: nextId };
    });
  }, [agentKey, view, workspace]);
  const automaticAlert =
    revealedNotification.agentKey === agentKey
      ? (workspace?.notifications.find(
          (notification) => notification.notificationId === revealedNotification.notificationId,
        ) ?? null)
      : null;
  // The header toggle opens the panel without changing the selected surface.
  const agentThreadId = agent?.threadId ?? null;
  const selectedNotification = useNotificationHighlight((state) => state.selected);
  const selectedDismissed = useNotificationDismissals(
    (state) => selectedNotification !== null && state.dismissed.includes(selectedNotification.key),
  );
  const selectedForAgent =
    selectedNotification?.environmentId === environmentId &&
    selectedNotification.threadId === agentThreadId &&
    !selectedDismissed
      ? selectedNotification
      : null;
  const notificationCard = useMemo(
    () =>
      resolveAgentChatAttention(
        workspace?.blockers ?? [],
        workspace?.notifications ?? [],
        automaticAlert,
        selectedForAgent,
      ),
    [automaticAlert, selectedForAgent, workspace?.blockers, workspace?.notifications],
  );
  const alertSummary = useMemo(
    () =>
      summarizeAgentAlerts(workspace?.notifications ?? [], automaticAlert?.notificationId ?? null),
    [automaticAlert?.notificationId, workspace?.notifications],
  );
  const showingSideChat = useRightPanelStore(
    (state) =>
      agentThreadId !== null &&
      selectedNotification?.environmentId === environmentId &&
      state.byThreadKey[scopedThreadKey({ environmentId, threadId: agentThreadId })]
        ?.activeSurfaceId === `side-chat:${selectedNotification.threadId}`,
  );
  useEffect(() => {
    if (
      selectedNotification?.environmentId === environmentId &&
      (selectedNotification.threadId === agentThreadId || showingSideChat)
    ) {
      setView("chat");
    }
  }, [selectedNotification, environmentId, agentThreadId, showingSideChat]);
  const agentThreadRef = useMemo(
    () => (agentThreadId ? { environmentId, threadId: agentThreadId } : null),
    [agentThreadId, environmentId],
  );
  const hasOpenBlocker = useMemo(
    () => (workspace?.blockers ?? []).some((blocker) => blocker.resolvedAt === null),
    [workspace?.blockers],
  );

  // A request can close without the composer ever knowing: resolved from
  // another window, dismissed, or answered by the agent itself. A tag
  // promising to close a request that is already gone has to come off.
  useEffect(() => {
    if (!agentThreadRef || !workspace) return;
    pruneWaitingOnYouAttachment(
      scopedThreadKey(agentThreadRef),
      new Set(
        workspace.blockers
          .filter((blocker) => blocker.resolvedAt === null)
          .map((blocker) => blocker.blockerId),
      ),
    );
  }, [agentThreadRef, workspace]);
  const panelOpen = useRightPanelStore((state) =>
    agentThreadId
      ? (state.byThreadKey[scopedThreadKey({ environmentId, threadId: agentThreadId })]?.isOpen ??
        false)
      : false,
  );
  const dashboardAvailable = hasAgentDashboard(workspace);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const togglePanel = () => {
    if (!agentThreadId) return;
    const threadRef = { environmentId, threadId: agentThreadId };
    const store = useRightPanelStore.getState();
    // From another view, always reveal the chat with the panel open; from
    // the chat, behave as a plain open/close toggle.
    if (view !== "chat") {
      setView("chat");
      store.setOpen(threadRef, true);
      return;
    }
    store.setOpen(threadRef, !panelOpen);
  };
  // On a phone the header card can fold into the top bar as just the agent's
  // avatar, beside the panel toggle. Only the chat folds: the other views
  // need the card's way back to it.
  const topBarSlot = useMobileTopBarTrailingSlot((state) => state.element);
  const foldEnabled = useIsMobile() && topBarSlot !== null;
  const collapsedPreference = useUiStateStore((state) => state.agentHeaderCollapsed);
  const setAgentHeaderCollapsed = useUiStateStore((state) => state.setAgentHeaderCollapsed);
  const headerFolded = foldEnabled && collapsedPreference && view === "chat";
  const headerFold = useAgentHeaderFold({
    enabled: foldEnabled && view === "chat",
    slot: topBarSlot,
    setCollapsed: setAgentHeaderCollapsed,
  });

  if (registryUnavailable && registrySnapshot === null) {
    return <CenteredNote text="Agents are unavailable. Reconnect to the host and try again." />;
  }

  if (registrySnapshot === null) {
    return <CenteredNote text="Loading agent…" />;
  }

  if (!agent) {
    return <CenteredNote text="This agent no longer exists." />;
  }
  const agentOnline = agentPresence(agent.status).online;
  const panelToggle = agentThreadId ? (
    <ToolbarControl
      type="button"
      size="icon-xs"
      aria-label="Panel"
      aria-pressed={view === "chat" && panelOpen}
      title="Toggle right panel"
      onClick={togglePanel}
      className={cn(
        view === "chat" && panelOpen
          ? "border-gold-500 text-foreground"
          : "text-foreground hover:border-foreground/40",
      )}
    >
      <PanelRightIcon className="size-3.5" aria-hidden />
    </ToolbarControl>
  ) : null;

  // Over the chat it sits inside the chat column, so an open right panel runs
  // the full height beside it and keeps its own controls in the top corner.
  const headerInChatColumn = view === "chat" && Boolean(agent.threadId);
  const panelOwnsTitleBar = headerInChatColumn && panelOpen;
  const headerBand = (
    <>
      {/* Folded, the card closes to nothing (its contents keep their layout,
          clipped) and its avatar and panel toggle wait in the top bar. */}
      <div
        data-agent-header-folded={headerFolded ? "true" : "false"}
        inert={headerFolded}
        className={cn(
          "grid shrink-0 transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none",
          headerFolded ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
      >
        <div className="min-h-0 max-md:overflow-hidden">
          {/* Same inset every other top-level header carries: with the sidebar
          collapsed, its open button floats over this row, and without the
          reserve it lands on top of the agent's name and purpose. */}
          <header
            className={cn(
              "@container/header-actions flex min-w-0 flex-row items-center justify-between gap-3 px-3 py-2 md:relative sm:px-4 md:min-h-[var(--workspace-topbar-height)] md:border-b md:py-1.5",
              // On a phone the header is the project card from the mockup: a
              // rounded turn-box card under the top bar rather than a full-width
              // band. The floating sidebar control is hidden there too, so the
              // collapsed-sidebar reserve is only wanted from `md` up.
              "max-md:mx-3 max-md:mt-2 max-md:rounded-[14px] max-md:border max-md:border-[var(--line)] max-md:bg-card max-md:p-3",
              "md:" + COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
              // Reaching the window's right edge, this row sits under Windows'
              // native controls, so it keeps their reserve; an open right panel
              // takes that corner instead. Only from `md` up: on a phone the
              // panel toggle sits in this row's actions, so nothing overlays it.
              !panelOwnsTitleBar && "md:pr-[var(--workspace-titlebar-content-right)]",
              // This row is the desktop title bar, so it has to drag the window
              // like every other header that owns that band. Unprefixed on
              // purpose: `.drag-region` is a plain rule in index.css, not a
              // Tailwind utility, so `md:drag-region` would compile to nothing at
              // all. Gating on Electron is what keeps it off touch web, where the
              // header is a card in a scroll container. `.drag-region` already
              // exempts nested buttons and inputs, so the tools menu, the power
              // toggle and Panel keep their clicks.
              isElectron && "drag-region",
            )}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {view !== "chat" ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="shrink-0"
                  aria-label="Back to agent chat"
                  title="Back to chat"
                  onClick={() => setView("chat")}
                >
                  <ChevronLeftIcon />
                </Button>
              ) : null}
              {/* The agent's character, then name and purpose. The
              name is the tools-menu trigger: the chevron beside it says so,
              and the menu is where Activity, Scheduled work, Rules and the
              Dashboard live. */}
              {/* On a phone, drag the avatar up and to the right to fold the
              card into the top bar. */}
              <div
                {...headerFold.cardAvatarProps}
                data-agent-header-avatar=""
                className={cn(
                  "flex shrink-0",
                  foldEnabled &&
                    view === "chat" &&
                    "cursor-grab touch-none select-none [-webkit-app-region:no-drag]",
                  headerFold.flying && "invisible",
                )}
              >
                <AgentWorkspaceAvatar
                  environmentId={environmentId}
                  agent={agent}
                  online={agentOnline}
                  hasOpenBlocker={hasOpenBlocker}
                  className="size-10 md:size-8"
                />
              </div>
              <div className="min-w-0">
                <Menu>
                  <MenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Agent tools"
                        title={agent.purpose}
                        className="flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    }
                  >
                    <h1 className="truncate text-[15px] font-semibold leading-5 text-foreground">
                      {agent.name}
                    </h1>
                    <ChevronDownIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      strokeWidth={2.25}
                      aria-hidden
                    />
                  </MenuTrigger>
                  <MenuPopup align="start" className="w-52">
                    <MenuItem
                      className={view === "activity" ? "bg-foreground/[0.08]" : undefined}
                      onClick={() => setView("activity")}
                    >
                      <GitForkIcon /> Activity
                    </MenuItem>
                    <MenuItem
                      className={view === "tasks" ? "bg-foreground/[0.08]" : undefined}
                      onClick={() => setView("tasks")}
                    >
                      <ListTodoIcon /> Scheduled work
                    </MenuItem>
                    <MenuItem
                      className={view === "rules" ? "bg-foreground/[0.08]" : undefined}
                      onClick={() => setView("rules")}
                    >
                      <ScrollTextIcon /> Rules
                    </MenuItem>
                    {dashboardAvailable ? (
                      <MenuItem
                        className={view === "dashboard" ? "bg-foreground/[0.08]" : undefined}
                        onClick={() => setView("dashboard")}
                      >
                        <LayoutDashboardIcon /> Dashboard
                      </MenuItem>
                    ) : null}
                    <MenuItem onClick={() => setRenameTarget(agent)}>
                      <PencilIcon /> Rename agent
                    </MenuItem>
                    <AgentVoiceMenu environmentId={environmentId} agent={agent} />
                    {foldEnabled && view === "chat" ? (
                      <MenuItem onClick={headerFold.fold}>
                        <PanelTopCloseIcon /> Collapse to top bar
                      </MenuItem>
                    ) : null}
                  </MenuPopup>
                </Menu>
                {renameTarget ? (
                  <RenameAgentDialog
                    environmentId={environmentId}
                    agent={renameTarget}
                    onClose={() => setRenameTarget(null)}
                  />
                ) : null}
                {/* Not selectable: it is one line of chrome in a drag region, and
                a click-drag across it selected the text instead of moving the
                window. Only said when there is something to say. */}
                {view !== "chat" || agent.status === "stopped" ? (
                  <p className="truncate text-xs leading-4 text-muted-foreground select-none">
                    {view !== "chat" ? VIEW_LABELS[view] : "Stopped · scheduled tasks paused"}
                  </p>
                ) : null}
              </div>
            </div>
            {/* The same controls, order and spacing as a thread's header. */}
            <div
              data-chat-header-actions
              className={cn(
                "flex shrink-0 items-center justify-end gap-2 @3xl/header-actions:gap-3",
                // One ordinary gap before the parked panel toggle; the row
                // itself reserves the toggle's footprint.
                !panelOwnsTitleBar && "md:mr-2 md:@3xl/header-actions:mr-3",
              )}
            >
              {/* Power leads: it governs everything after it. */}
              <AgentPowerToggle agent={agent} environmentId={environmentId} />
              <AgentCallButton environmentId={environmentId} agent={agent} />
              <AgentMessagesToggle agent={agent} environmentId={environmentId} />
              {/* Collapsed while the project has no actions to portal in, so an
                  empty slot never adds a second gap to the row. */}
              {view === "chat" && agentThreadId ? (
                <div
                  ref={setProjectScriptsPortalTarget}
                  className="flex shrink-0 items-center empty:hidden"
                />
              ) : null}
              {/* Agent threads reach the same remote machines as ordinary threads,
              so the control that connects to one belongs here too — a device
              driving an agent had no way to start a session from this header. */}
              <RemoteConnectionControl activeEnvironmentId={environmentId} />
              <HostVitalsChip environmentId={environmentId} className="max-md:hidden" />
              <span className="md:hidden">{panelToggle}</span>
            </div>
            {/* Pinned to the title bar's corner like a thread's; an open panel has its own. */}
            {agentThreadId && !panelOwnsTitleBar ? (
              <div className="workspace-titlebar-controls pointer-events-auto z-50 gap-1 max-md:hidden [-webkit-app-region:no-drag]">
                <PanelLayoutControls
                  rightPanelAvailable
                  rightPanelOpen={view === "chat" && panelOpen}
                  rightPanelShortcutLabel={shortcutLabelForCommand(
                    keybindings,
                    "rightPanel.toggle",
                  )}
                  onToggleRightPanel={togglePanel}
                />
              </div>
            ) : null}
          </header>
        </div>
      </div>
    </>
  );

  const chatNotificationCard =
    notificationCard === null ? undefined : agentThreadRef &&
      notificationCard.attention.items.length > 0 ? (
      <AgentAttentionStack
        key={notificationCard.highlighted ? selectedForAgent?.key : undefined}
        environmentId={environmentId}
        attention={notificationCard.attention}
        alertSummary={notificationCard.highlighted ? undefined : alertSummary}
        threadRef={agentThreadRef}
        onRevealChat={() => setView("chat")}
        highlighted={notificationCard.highlighted}
        onHighlightedDismiss={() => {
          if (notificationCard.highlighted && selectedForAgent?.kind === "agent-alert") {
            useNotificationDismissals.getState().hide([selectedForAgent.key]);
          }
        }}
      />
    ) : null;

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      {headerInChatColumn ? null : headerBand}
      {headerFolded && topBarSlot
        ? createPortal(
            <>
              <button
                type="button"
                aria-label={`Show ${agent.name}'s header`}
                title="Show agent header"
                onClick={headerFold.unfold}
                className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  ref={headerFold.barAvatarRef}
                  className={cn("flex size-8", headerFold.flying && "invisible")}
                >
                  <AgentWorkspaceAvatar
                    environmentId={environmentId}
                    agent={agent}
                    online={agentOnline}
                    hasOpenBlocker={hasOpenBlocker}
                    className="size-8"
                  />
                </span>
              </button>
              {/* Folded, the card's actions are gone; calling must not go with them. */}
              <AgentCallButton environmentId={environmentId} agent={agent} />
              {panelToggle}
            </>,
            topBarSlot,
          )
        : null}
      {headerFold.standIn(
        <AgentGlyph
          agentId={agent.vmAgentId}
          avatarColor={agent.avatarColor}
          online={agentOnline}
        />,
      )}

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {agent.threadId ? (
          <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
            {view === "chat" ? (
              <AgentChatSurface
                environmentId={environmentId}
                agentId={props.agentId}
                threadId={agent.threadId}
                projectScriptsPortalTarget={projectScriptsPortalTarget}
                chatColumnHeader={headerBand}
                notificationCard={chatNotificationCard}
              />
            ) : view === "activity" ? (
              <AgentCollaborationPanel
                environmentId={environmentId}
                agent={agent}
                onOpenChat={() => setView("chat")}
              />
            ) : view === "tasks" ? (
              <AgentTasksPanel environmentId={environmentId} agent={agent} workspace={workspace} />
            ) : view === "rules" ? (
              <AgentRulesPanel environmentId={environmentId} agent={agent} />
            ) : (
              <AgentArtifactPanel workspace={workspace} />
            )}
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <CenteredNote text="This agent has no chat thread. Create a new agent for the full chat." />
          </div>
        )}
      </div>
    </div>
  );
}

function CenteredNote({ text }: { readonly text: string }) {
  return (
    <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
      {text}
    </div>
  );
}

/** Isolates thread/call store subscriptions so unrelated thread updates do not re-render the full workspace. */
const AgentWorkspaceAvatar = memo(function AgentWorkspaceAvatar(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: VmAgent;
  readonly online: boolean;
  readonly hasOpenBlocker: boolean;
  readonly className: string;
}) {
  const { environmentId, agent, online, hasOpenBlocker, className } = props;
  const agentThreadId = agent.threadId;
  const agentThreadRef = useMemo(
    () => (agentThreadId ? { environmentId, threadId: agentThreadId } : null),
    [agentThreadId, environmentId],
  );
  const agentThreadShell = useThreadShell(agentThreadRef);
  const threadShells = useThreadShells();
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const hasWorkingSideChat = useMemo(() => {
    if (!agentThreadId) return false;
    const workingByParent = deriveWorkingSideChatsByParent(
      threadShells,
      startupResumePendingByThreadKey,
    );
    return workingByParent.has(sideChatParentActivityKey(environmentId, agentThreadId));
  }, [agentThreadId, environmentId, startupResumePendingByThreadKey, threadShells]);
  const agentCalls = useAgentCallContext();
  const activeCall = agentCalls?.activeCall ?? null;
  const onCall =
    activeCall !== null &&
    isAgentCallPhaseOpen(activeCall.phase) &&
    activeCall.environmentId === environmentId &&
    activeCall.agent.vmAgentId === agent.vmAgentId;
  const mood = useMemo(() => {
    const ownStatus = agentThreadShell === null ? null : resolveSidebarV2Status(agentThreadShell);
    const status = promoteAgentRowStatus({
      ownStatus,
      hasWorkingSideChat,
      environmentUnreachable: false,
    });
    const baseMood = agentRowAvatarMood({
      status,
      done: false,
      lastTurnFailed: agentThreadShell?.latestTurn?.state === "error",
      onCall,
    });
    if (baseMood === "idle" && hasOpenBlocker) return "waiting";
    return baseMood;
  }, [agentThreadShell, hasOpenBlocker, hasWorkingSideChat, onCall]);

  return (
    <AgentGlyph
      agentId={agent.vmAgentId}
      avatarColor={agent.avatarColor}
      online={online}
      mood={mood}
      className={className}
    />
  );
});
