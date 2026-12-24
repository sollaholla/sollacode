import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AGENT_BUILDER_THREAD_ID, type EnvironmentId, type VmAgent } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import {
  BellIcon,
  ChevronDownIcon,
  HandIcon,
  PencilIcon,
  PhoneIcon,
  PowerIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useConnectionLossShown } from "../../hooks/useConnectionLossShown";
import { useOnScreenKeyboard } from "../../hooks/useOnScreenKeyboard";
import { useScrollResilientRowPress } from "../../hooks/useScrollResilientRowPress";
import { useClientSettings } from "../../hooks/useSettings";
import { useTouchLongPress } from "../../hooks/useTouchLongPress";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { readLocalApi } from "../../localApi";
import { useThreadShell } from "../../state/entities";
import { useEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useUiStateStore } from "../../uiStateStore";
import { agentRowAvatarMood } from "../Sidebar.logic";
import { SIDEBAR_SECTION_PANEL_CLASS_NAME } from "../sidebar/sidebarSectionPanel";
import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  resolveThreadReadVisitedAt,
} from "../sidebarReadState";
import type { SidebarSwipeDirection } from "../sidebarRowSwipe";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";
import { SidebarMenuButton, useSidebar } from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSidebarRowSwipe } from "../useSidebarRowSwipe";
import { AgentDesktopNotificationObserver } from "./AgentDesktopNotificationObserver";
import { AgentGlyph } from "./AgentGlyph";
import {
  agentPowerActionLabel,
  agentPowerSwitchable,
  agentPowerTitle,
  useAgentPowerToggle,
} from "./AgentPowerToggle";
import { agentRegistryNoticeCopy, sortAgentEnvironments } from "./agentRegistryState";
import {
  AgentEnvironmentDialogs,
  AgentRowStatusIndicator,
  MeetAgentsButton,
  NewAgentButton,
  SECTION_ICON_BUTTON_CLASS_NAME,
} from "./AgentSidebarSectionControls";
import {
  activeDelegationsForAgent,
  AGENT_BUILDER_BUTTON_STATUS_PRESENTATION,
  attentionForAgent,
  resolveAgentBuilderButtonStatus,
  useOpenAgentBuilder,
  type AgentBuilderButtonStatus,
} from "./agentStackSidebarHelpers";
import { useAgentEnvironmentData } from "./useAgentEnvironmentData";
import { useAgentSidebarRowState } from "./useAgentSidebarRowState";

export {
  activeDelegationsForAgent,
  AGENT_BUILDER_BUTTON_STATUS_PRESENTATION,
  attentionForAgent,
  resolveAgentBuilderButtonStatus,
  type AgentBuilderButtonStatus,
};

const AGENT_SECTION_BODY_ID = "agent-stack-sections";

/**
 * The Agent Stack's sidebar section, rendered directly below the orchestrator
 * entry. Lists the user's named agents; clicking one opens its dedicated
 * chat and workspace. Hidden when `agentStackEnabled` is off.
 */
export function AgentStackSidebarEntry() {
  const enabled = useClientSettings((settings) => settings.agentStackEnabled);
  const desktopNotificationsEnabled = useClientSettings(
    (settings) => settings.agentDesktopNotificationsEnabled,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const expanded = useUiStateStore((state) => state.agentsSectionExpanded);
  const setExpanded = useUiStateStore((state) => state.setAgentsSectionExpanded);
  const [createForEnvironmentId, setCreateForEnvironmentId] = useState<EnvironmentId | null>(null);
  const openAgentBuilder = useOpenAgentBuilder();
  const orderedEnvironments = useMemo(() => {
    const entries = environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
    }));
    if (
      primaryEnvironmentId !== null &&
      !entries.some((entry) => entry.environmentId === primaryEnvironmentId)
    ) {
      entries.push({ environmentId: primaryEnvironmentId, label: "Local host" });
    }
    return sortAgentEnvironments(entries, primaryEnvironmentId);
  }, [environments, primaryEnvironmentId]);

  // Which host's create dialog is open, hoisted so the section header can
  // raise it for the single-host case without owning a dialog per host.
  const singleEnvironmentId =
    orderedEnvironments.length === 1 ? (orderedEnvironments[0]?.environmentId ?? null) : null;

  if (!enabled || orderedEnvironments.length === 0) return null;

  return (
    <>
      {desktopNotificationsEnabled
        ? orderedEnvironments.map((environment) => (
            <AgentDesktopNotificationObserver
              key={environment.environmentId}
              environmentId={environment.environmentId}
            />
          ))
        : null}
      <Collapsible
        open={expanded}
        className="mt-1 flex min-w-0 flex-col gap-0.5"
        data-agent-environment-list
      >
        {/* The add control belongs on this row, beside the section it adds to —
          not on a row of its own below it. It cannot go inside the toggle
          (nesting a button in a button), so the two share a flex row. */}
        {/* pr-0.5 centres the 28px buttons on the 32px action buttons above. */}
        <div className="flex min-w-0 items-center gap-1 pr-0.5">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            // Only while the body is mounted: collapsed unmounts it, and pointing
            // aria-controls at an id that is not in the document is worse than omitting it.
            aria-controls={expanded ? AGENT_SECTION_BODY_ID : undefined}
            data-testid="agents-section-toggle"
            className={cn(
              SECTION_LABEL_CLASS,
              "relative flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-sidebar-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <span className="min-w-0 truncate">Agents</span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 opacity-75 transition-transform",
                !expanded && "-rotate-90",
              )}
            />
          </button>
          {singleEnvironmentId ? (
            <>
              <BuildAgentButton
                environmentId={singleEnvironmentId}
                onClick={() => openAgentBuilder(singleEnvironmentId)}
              />
              <NewAgentButton onClick={() => setCreateForEnvironmentId(singleEnvironmentId)} />
            </>
          ) : null}
        </div>
        {/* Collapsed drops the sections entirely rather than hiding them: each one
          holds a live agent-registry subscription per host, and a closed section
          has no reason to keep streaming. The panel unmounts them once it has
          finished closing. Clipping only vertically keeps a row's focus ring
          whole at the sides. */}
        <CollapsiblePanel id={AGENT_SECTION_BODY_ID} className={SIDEBAR_SECTION_PANEL_CLASS_NAME}>
          <div className="flex min-w-0 flex-col gap-1">
            {orderedEnvironments.map((environment) => (
              <AgentEnvironmentSection
                key={environment.environmentId}
                environmentId={environment.environmentId}
                environmentLabel={environment.label}
                showEnvironmentLabel={orderedEnvironments.length > 1}
                createOpen={createForEnvironmentId === environment.environmentId}
                onCreateOpenChange={(open) =>
                  setCreateForEnvironmentId(open ? environment.environmentId : null)
                }
                onOpenBuilder={() => openAgentBuilder(environment.environmentId)}
              />
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </>
  );
}

/**
 * One agent in the sidebar, with the two ways to delete it.
 *
 * A pointer device gets an X beside the name, revealed on hover like every
 * other row action. Touch gets a slide to the right, because there is no hover
 * to reveal anything and a permanent X next to a navigation target is a
 * mis-tap waiting to happen. Both only *open* the confirmation — neither
 * deletes on its own.
 */
function AgentSidebarRow(props: {
  readonly agent: VmAgent;
  readonly activeWork: number;
  readonly openBlockers: number;
  readonly unreadNotifications: number;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly isActive: boolean;
  readonly onOpen: () => void;
  readonly onRequestDelete: () => void;
  readonly onRequestRename: () => void;
  readonly onTogglePower: () => void;
  readonly powerBusy: boolean;
}) {
  const { agent, onRequestDelete, onTogglePower } = props;
  const usesTouch = useOnScreenKeyboard();
  const {
    agentThreadKey,
    autoSettleAfterDays,
    done,
    markThreadUnread,
    markThreadVisited,
    markThreadsVisited,
    needsApproval,
    needsInput,
    onCall,
    presence,
    returnToCall,
    serverConfigs,
    sidebarV2Enabled,
    startupResumePendingByThreadKey,
    status,
    threadShell,
    threadShells,
    working,
    workingSideChatsByParent,
  } = useAgentSidebarRowState({
    agent,
    environmentId: props.environmentId,
  });
  const resolveAction = useCallback(
    (direction: SidebarSwipeDirection) => (direction === "right" ? "delete" : null),
    [],
  );
  const swipe = useSidebarRowSwipe<"delete">({
    enabled: usesTouch,
    resolveAction,
    onCommit: onRequestDelete,
  });
  const openContextMenu = useCallback(
    (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const allCompletedTargets = collectCompletedCheckmarkTargets({
        threads: threadShells,
        threadLastVisitedAtById: useUiStateStore.getState().threadLastVisitedAtById,
        workingSideChatsByParent,
        startupResumePendingByThreadKey,
        sidebarV2Enabled,
        includeAgents: true,
        serverConfigs,
        autoSettleAfterDays,
      });
      const readMenuItems = buildSingleThreadReadMenuItems({
        isTargetCompleted: done,
        hasAnyCompleted: done || allCompletedTargets.length > 0,
        includeMarkUnread: Boolean(agentThreadKey && threadShell?.latestTurn?.completedAt),
      });
      void api.contextMenu
        .show([...readMenuItems, { id: "rename", label: "Rename agent…" }], position)
        .then((selected) => {
          if (selected === "mark-read" && agentThreadKey && threadShell) {
            markThreadVisited(agentThreadKey, resolveThreadReadVisitedAt(threadShell));
            return;
          }
          if (selected === "mark-unread" && agentThreadKey && threadShell) {
            markThreadUnread(agentThreadKey, threadShell.latestTurn?.completedAt);
            return;
          }
          if (selected === "mark-all-read") {
            const entries =
              done &&
              agentThreadKey &&
              threadShell &&
              !allCompletedTargets.some((entry) => entry.threadId === agentThreadKey)
                ? [
                    ...allCompletedTargets,
                    {
                      threadId: agentThreadKey,
                      visitedAt: resolveThreadReadVisitedAt(threadShell),
                    },
                  ]
                : allCompletedTargets;
            markThreadsVisited(entries);
            return;
          }
          if (selected === "rename") props.onRequestRename();
        })
        .catch(() => undefined);
    },
    [
      agentThreadKey,
      autoSettleAfterDays,
      done,
      markThreadUnread,
      markThreadVisited,
      markThreadsVisited,
      props,
      serverConfigs,
      sidebarV2Enabled,
      startupResumePendingByThreadKey,
      threadShell,
      threadShells,
      workingSideChatsByParent,
    ],
  );
  const { consumeSuppressedClick } = swipe;
  const scrollResilientPress = useScrollResilientRowPress({
    shouldSuppressFallback: () => consumeSuppressedClick(),
    onFallbackActivate: () => props.onOpen(),
  });
  const longPress = useTouchLongPress((point) => {
    swipe.cancel();
    scrollResilientPress.cancel();
    openContextMenu(point);
  });
  const handleRowPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      swipe.handlers.onPointerDown(event);
      scrollResilientPress.onPointerDown(event);
      longPress.onPointerDown(event);
    },
    [longPress, scrollResilientPress, swipe.handlers],
  );
  const handleRowPointerMove = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerMove(event);
      swipe.handlers.onPointerMove(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerUp = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerUp();
      swipe.handlers.onPointerUp(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerCancel = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerCancel();
      swipe.handlers.onPointerCancel(event);
    },
    [longPress, swipe.handlers],
  );
  const handleOpen = useCallback(
    (event: React.MouseEvent) => {
      if (scrollResilientPress.consumeNativeClick(event)) return;
      // A row that slid must not also open the agent it slid.
      if (consumeSuppressedClick()) return;
      props.onOpen();
    },
    [consumeSuppressedClick, props, scrollResilientPress],
  );

  return (
    <div
      className={cn(
        "group/agent-row relative flex items-center overflow-x-clip rounded-md",
        !props.isActive && "hover:bg-sidebar-row-hover",
        props.isActive && "bg-sidebar-row-active",
      )}
    >
      {swipe.state.offset !== 0 ? (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 flex items-center gap-1.5 rounded-md bg-destructive/15 px-3 text-xs font-medium text-destructive"
          style={{
            width: `${Math.abs(swipe.state.offset)}px`,
            opacity: swipe.state.armed ? 1 : 0.45 + swipe.state.progress * 0.4,
          }}
        >
          <Trash2Icon className="size-3.5 shrink-0" />
          <span className="truncate">Delete</span>
        </div>
      ) : null}
      <SidebarMenuButton
        type="button"
        isActive={props.isActive}
        onClick={handleOpen}
        onClickCapture={longPress.onClickCapture}
        onKeyDown={(event) => {
          if (event.key === "F2" && event.target === event.currentTarget) {
            event.preventDefault();
            props.onRequestRename();
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          scrollResilientPress.cancel();
          if (longPress.claimContextMenu()) return;
          openContextMenu({ x: event.clientX, y: event.clientY });
        }}
        aria-label={`Open ${agent.name} on ${props.environmentLabel}, ${presence.description}${onCall ? ", on a call" : ""}${needsApproval ? ", waiting for your approval" : needsInput ? ", waiting for your input" : ""}${props.unreadNotifications > 0 ? `, ${props.unreadNotifications} unread ${props.unreadNotifications === 1 ? "alert" : "alerts"}` : ""}`}
        data-testid="agent-sidebar-entry"
        className={cn(
          // A hopping character rises past this short row; the name truncates on its own.
          "min-w-0 flex-1 overflow-visible bg-transparent! select-none [-webkit-touch-callout:none]",
          usesTouch && "touch-pan-y",
          !swipe.state.dragging && swipe.state.offset === 0 && "transition-transform duration-200",
        )}
        style={
          swipe.state.offset === 0
            ? undefined
            : { transform: `translateX(${swipe.state.offset}px)` }
        }
        onPointerDown={handleRowPointerDown}
        onPointerMove={handleRowPointerMove}
        onPointerUp={handleRowPointerUp}
        onPointerCancel={handleRowPointerCancel}
      >
        <AgentGlyph
          agentId={agent.vmAgentId}
          avatarColor={agent.avatarColor}
          online={presence.online}
          mood={agentRowAvatarMood({
            status,
            done,
            lastTurnFailed: threadShell?.latestTurn?.state === "error",
            onCall,
          })}
        />
        <span className="flex-1 truncate text-left">{agent.name}</span>
        {/* Deliberately identical to the thread rows' working indicator, minus
            their "Working 4m" label — same CircleDashedIcon, same sky tint,
            same duty-cycled fade from `animate-sidebar-working-text`. It span
            spun on `text-primary` before, which read as a different kind of
            state than the one the threads below it were showing. The span
            wrapper is load-bearing: SidebarMenuButton repaints direct <svg>
            children muted grey, which would eat the sky tint. */}
        <AgentRowStatusIndicator
          needsApproval={needsApproval}
          needsInput={needsInput}
          status={status}
          working={working}
          done={done}
        />
        {/* The wrapper keeps SidebarMenuButton from repainting the hand icon
            as its default muted direct-child SVG. */}
        {props.openBlockers > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center gap-1 rounded-full bg-warning px-1.5 text-micro font-semibold tabular-nums text-amber-950"
            aria-label={`${props.openBlockers} waiting on you`}
            title={`${props.openBlockers} waiting on you`}
          >
            <HandIcon className="size-2.5" aria-hidden />
            {props.openBlockers}
          </span>
        ) : null}
        {props.unreadNotifications > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center gap-1 rounded-full bg-primary px-1.5 text-micro font-semibold tabular-nums text-primary-foreground"
            aria-label={`${props.unreadNotifications} unread ${props.unreadNotifications === 1 ? "agent alert" : "agent alerts"}`}
            title="Open the newest unread alert"
          >
            <BellIcon className="size-2.5" aria-hidden />
            {props.unreadNotifications}
          </span>
        ) : null}
        {props.activeWork > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/12 px-1.5 text-micro font-medium tabular-nums text-primary"
            aria-label={`${props.activeWork} active ${props.activeWork === 1 ? "delegation" : "delegations"}`}
            title={`${props.activeWork} active ${props.activeWork === 1 ? "delegation" : "delegations"}`}
          >
            {props.activeWork}
          </span>
        ) : null}
        {/* In a fixed slot, not bare: a 6px dot right-aligned at the padding
            edge sits visibly right of the section's + buttons, which centre
            their glyphs inside a hit-target. The slot gives the dot the same
            centred geometry, so the two line up in the gutter. */}
        <span
          aria-hidden="true"
          title={presence.description}
          className={cn("flex shrink-0 items-center justify-center", !usesTouch && "-mr-1 size-5")}
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              presence.online ? "bg-ok" : "bg-muted-foreground/50",
            )}
          />
        </span>
      </SidebarMenuButton>
      {/* Row actions live as sibling native <button> controls rather than
          nested inside SidebarMenuButton so HTML semantics and assistive-tech
          trees keep every action independently focusable with >= 24px targets. */}
      <div className="flex shrink-0 items-center gap-0.5 pr-1">
        {onCall ? (
          <button
            type="button"
            aria-label={`Return to the call with ${agent.name}`}
            title={`On a call with ${agent.name}`}
            data-testid="agent-sidebar-on-call"
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-success-foreground hover:bg-foreground/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              returnToCall();
            }}
          >
            <PhoneIcon className="size-3.5 shrink-0" />
          </button>
        ) : null}
        {agentPowerSwitchable(agent.status) ? (
          <button
            type="button"
            aria-label={`${agentPowerActionLabel(agent.status)} ${agent.name}`}
            disabled={props.powerBusy}
            title={agentPowerTitle(agent)}
            className={cn(
              "size-6 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
              agent.status !== "running" && "text-gold-700 dark:text-gold-300",
              props.powerBusy && "animate-pulse",
              usesTouch
                ? "sr-only focus-visible:not-sr-only focus-visible:inline-flex"
                : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onTogglePower();
            }}
          >
            <PowerIcon className="size-3.5" />
          </button>
        ) : null}
        <button
          type="button"
          aria-label={`Rename ${agent.name}`}
          title={`Rename ${agent.name}`}
          className={cn(
            "size-6 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-foreground/10 hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
            usesTouch
              ? "sr-only focus-visible:not-sr-only focus-visible:inline-flex"
              : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            props.onRequestRename();
          }}
        >
          <PencilIcon className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label={`Delete ${agent.name}`}
          title={`Delete ${agent.name}`}
          className={cn(
            "size-6 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
            usesTouch
              ? "sr-only focus-visible:not-sr-only focus-visible:inline-flex"
              : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onRequestDelete();
          }}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

function BuildAgentButton(props: {
  readonly environmentId: EnvironmentId;
  readonly onClick: () => void;
}) {
  const threadShell = useThreadShell({
    environmentId: props.environmentId,
    threadId: AGENT_BUILDER_THREAD_ID,
  });
  const environment = useEnvironment(props.environmentId);
  const connectionLossShown = useConnectionLossShown(environment?.connection);
  const lastVisitedAt = useUiStateStore(
    (state) =>
      state.threadLastVisitedAtById[
        scopedThreadKey({
          environmentId: props.environmentId,
          threadId: AGENT_BUILDER_THREAD_ID,
        })
      ],
  );
  const status = resolveAgentBuilderButtonStatus(
    threadShell === null
      ? null
      : { ...threadShell, ...(lastVisitedAt === undefined ? {} : { lastVisitedAt }) },
    environment !== null && connectionLossShown,
  );
  const presentation = status === null ? null : AGENT_BUILDER_BUTTON_STATUS_PRESENTATION[status];
  const accessibleLabel =
    presentation === null
      ? "Build an agent with AI"
      : `Build an agent with AI — ${presentation.label}`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={accessibleLabel}
            data-testid="agents-build"
            className={SECTION_ICON_BUTTON_CLASS_NAME}
            onClick={props.onClick}
          />
        }
      >
        <span className="relative inline-flex">
          <SparklesIcon className="size-3.5" />
          {presentation ? (
            <span
              aria-hidden="true"
              className={cn(
                "absolute -right-1 -top-1 size-1.5 rounded-full ring-1 ring-sidebar",
                presentation.dotClass,
                presentation.pulse && "animate-status-pulse motion-reduce:animate-none",
              )}
            />
          ) : null}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="right">{accessibleLabel}</TooltipPopup>
    </Tooltip>
  );
}

function AgentEnvironmentSection(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentLabel: boolean;
  readonly createOpen: boolean;
  readonly onCreateOpenChange: (open: boolean) => void;
  readonly onOpenBuilder: () => void;
}) {
  const router = useRouter();
  const power = useAgentPowerToggle(props.environmentId);
  const { isMobile, setOpenMobile } = useSidebar();
  // Held as the agent rather than an id so the dialog can name it even if the
  // row disappears from the list mid-confirmation.
  const [pendingDelete, setPendingDelete] = useState<VmAgent | null>(null);
  const [pendingRename, setPendingRename] = useState<VmAgent | null>(null);
  const {
    activeAgentId,
    activeEnvironmentId,
    agents,
    attentionSnapshot,
    collaborationSnapshot,
    folded,
    foldedPreference,
    isLocalHost,
    needsAttention,
    noAgents,
    notice,
    setEnvironmentCollapsed,
    snapshot,
    visibleAgents,
  } = useAgentEnvironmentData({
    environmentId: props.environmentId,
    showEnvironmentLabel: props.showEnvironmentLabel,
  });
  // Close the confirmation as soon as its agent stops existing. The registry
  // stream is the truth about deletion; waiting only on the delete RPC's reply
  // left the dialog spinning on "Deleting…" after the agent was provably gone
  // (observed live: the row vanished, the server span succeeded in ~9s, and
  // the dialog never learned). This also covers another client deleting the
  // same agent while the dialog is open.
  const pendingDeleteId = pendingDelete?.vmAgentId ?? null;
  useEffect(() => {
    if (pendingDeleteId === null || snapshot === null) return;
    if (snapshot.agents.some((entry) => entry.vmAgentId === pendingDeleteId)) return;
    setPendingDelete(null);
  }, [pendingDeleteId, snapshot]);
  const [createWithIntro, setCreateWithIntro] = useState(noAgents);
  if (!props.createOpen && createWithIntro !== noAgents) setCreateWithIntro(noAgents);
  const bodyId = `agent-environment-body-${props.environmentId}`;

  return (
    <div className="flex min-w-0 flex-col gap-0.5" data-agent-environment={props.environmentId}>
      {/* Only when there is a host name to attach it to. With a single host
          the label is hidden, which left this row holding nothing but the
          button — a band of empty sidebar between the section header and the
          first agent. The header carries the button in that case. */}
      {props.showEnvironmentLabel ? (
        <div className="flex min-w-0 items-center justify-between gap-1 pr-0.5">
          <button
            type="button"
            onClick={() => setEnvironmentCollapsed(props.environmentId, !foldedPreference)}
            aria-expanded={!folded}
            aria-controls={bodyId}
            data-testid="agent-environment-toggle"
            title={folded ? `Show ${props.environmentLabel}'s agents` : props.environmentLabel}
            className="relative flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md px-2 text-left text-caption text-sidebar-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 truncate">{props.environmentLabel}</span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 opacity-75 transition-transform",
                folded && "-rotate-90",
              )}
            />
            {folded && agents.length > 0 ? (
              <span className="shrink-0 tabular-nums opacity-80">{agents.length}</span>
            ) : null}
            {folded && needsAttention ? (
              <span
                role="img"
                aria-label="An agent here needs you"
                className="size-1.5 shrink-0 rounded-full bg-amber-500 dark:bg-amber-300/90"
              />
            ) : null}
          </button>
          <div className="flex shrink-0 items-center gap-1">
            <BuildAgentButton environmentId={props.environmentId} onClick={props.onOpenBuilder} />
            <NewAgentButton onClick={() => props.onCreateOpenChange(true)} />
          </div>
        </div>
      ) : null}

      <div id={bodyId} className="contents">
        {folded ? null : agents.length === 0 && notice === "empty" ? (
          isLocalHost ? (
            <MeetAgentsButton onClick={() => props.onCreateOpenChange(true)} />
          ) : (
            <p className="min-w-0 break-words px-2 py-1 text-xs leading-relaxed text-sidebar-muted-foreground">
              No agents.
            </p>
          )
        ) : !folded && agents.length === 0 && notice !== null && notice !== "stale" ? (
          <p className="min-w-0 break-words px-2 py-1 text-xs leading-relaxed text-sidebar-muted-foreground">
            {agentRegistryNoticeCopy(notice)}
          </p>
        ) : (
          visibleAgents.map((agent) => {
            const activeWork = activeDelegationsForAgent(
              collaborationSnapshot?.agents ?? [],
              agent.vmAgentId,
            );
            const attention = attentionForAgent(attentionSnapshot?.agents ?? [], agent.vmAgentId);
            return (
              <AgentSidebarRow
                key={agent.vmAgentId}
                agent={agent}
                activeWork={activeWork}
                openBlockers={attention.openBlockerCount}
                unreadNotifications={attention.unreadNotificationCount}
                environmentId={props.environmentId}
                environmentLabel={props.environmentLabel}
                isActive={
                  agent.vmAgentId === activeAgentId && props.environmentId === activeEnvironmentId
                }
                onOpen={() =>
                  navigateAfterMobileSidebarClose({
                    isMobile,
                    closeMobileSidebar: () => setOpenMobile(false),
                    startTransition,
                    navigate: () => {
                      void router.navigate({
                        to: "/agents/$environmentId/$agentId",
                        params: {
                          environmentId: props.environmentId,
                          agentId: agent.vmAgentId,
                        },
                      });
                    },
                  })
                }
                onRequestDelete={() => setPendingDelete(agent)}
                onRequestRename={() => setPendingRename(agent)}
                onTogglePower={() => void power.toggle(agent)}
                powerBusy={power.busyAgentId === agent.vmAgentId}
              />
            );
          })
        )}
      </div>

      <AgentEnvironmentDialogs
        environmentId={props.environmentId}
        createOpen={props.createOpen}
        createWithIntro={createWithIntro}
        onCreateOpenChange={props.onCreateOpenChange}
        onOpenBuilder={props.onOpenBuilder}
        pendingRename={pendingRename}
        onCloseRename={() => setPendingRename(null)}
        pendingDelete={pendingDelete}
        onCloseDelete={() => setPendingDelete(null)}
      />
    </div>
  );
}
