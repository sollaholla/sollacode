import { readLocalApi } from "../../localApi";
import { isBrowserPushEnabled } from "../../browser/webPush";
import { useAtomValue } from "@effect/atom-react";
import { useParams, useRouter } from "@tanstack/react-router";
import {
  AGENT_BUILDER_THREAD_ID,
  type EnvironmentId,
  type VmAgent,
  type VmAgentCollaborationAgentSummary,
} from "@t3tools/contracts";
import {
  BellIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  HandIcon,
  MessageSquareDotIcon,
  PhoneIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  PauseIcon,
  ShieldAlertIcon,
  SparklesIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useSidebar } from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";

import { useClientSettings, useSidebarV2Enabled } from "../../hooks/useSettings";
import { useScrollResilientRowPress } from "../../hooks/useScrollResilientRowPress";
import { useTouchLongPress } from "../../hooks/useTouchLongPress";
import { environmentServerConfigsAtom } from "../../state/server";
import {
  buildSingleThreadReadMenuItems,
  collectCompletedCheckmarkTargets,
  hasAgentThreadCompletedCheckmark,
  resolveThreadReadVisitedAt,
} from "../sidebarReadState";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";
import { toastManager } from "../ui/toast";
import { useEnvironment, useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { deriveWorkingSideChatsByParent, sideChatParentActivityKey } from "../../sideChat";
import { useStartupResumeStore } from "../../startupResumeStore";
import {
  agentRowAvatarMood,
  hasUnseenCompletion,
  promoteAgentRowStatus,
  resolveSidebarV2Status,
} from "../Sidebar.logic";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { cn } from "../../lib/utils";
import { SidebarMenuButton } from "../ui/sidebar";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";
import { SIDEBAR_SECTION_PANEL_CLASS_NAME } from "../sidebar/sidebarSectionPanel";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useOnScreenKeyboard } from "../../hooks/useOnScreenKeyboard";
import { useSidebarRowSwipe } from "../useSidebarRowSwipe";
import type { SidebarSwipeDirection } from "../sidebarRowSwipe";
import type { SidebarThreadSummary } from "../../types";
import { AgentGlyph } from "./AgentGlyph";
import { AgentIntroDialog } from "./AgentIntroDialog";
import { agentPresence } from "@t3tools/client-runtime/state/agent-appearance";
import {
  agentPowerActionLabel,
  agentPowerSwitchable,
  agentPowerTitle,
  useAgentPowerToggle,
} from "./AgentPowerToggle";
import { CreateAgentDialog } from "./CreateAgentDialog";
import { RenameAgentDialog } from "./RenameAgentDialog";
import { DeleteAgentDialog } from "./DeleteAgentDialog";
import {
  agentRegistryNoticeCopy,
  environmentIdFromUnknown,
  resolveAgentRegistryNotice,
  sortAgentEnvironments,
} from "./agentRegistryState";
import { shouldSendAgentDesktopNotification } from "./agentNotifications";
import { isAgentCallPhaseOpen } from "../../agentCall/agentCallLogic";
import { useAgentCallContext } from "../../agentCall/AgentCallProvider";
import { useConnectionLossShown } from "../../hooks/useConnectionLossShown";

const AGENT_SECTION_BODY_ID = "agent-stack-sections";

export type AgentBuilderButtonStatus = "working" | "success" | "input" | "error";

export const AGENT_BUILDER_BUTTON_STATUS_PRESENTATION = {
  working: {
    label: "Working",
    dotClass: "bg-gold-500 dark:bg-gold-300/80",
    pulse: true,
  },
  success: {
    label: "Success",
    dotClass: "bg-emerald-500 dark:bg-emerald-300/90",
    pulse: false,
  },
  input: {
    label: "Input needed",
    dotClass: "bg-amber-500 dark:bg-amber-300/90",
    pulse: false,
  },
  error: {
    label: "Error",
    dotClass: "bg-red-500 dark:bg-red-300/90",
    pulse: false,
  },
} as const satisfies Record<
  AgentBuilderButtonStatus,
  { readonly label: string; readonly dotClass: string; readonly pulse: boolean }
>;

type AgentBuilderStatusThread = Pick<
  SidebarThreadSummary,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "interactionMode"
  | "latestTurn"
  | "session"
> & { readonly lastVisitedAt?: string };

/**
 * Project the singleton builder thread onto the four states its icon can show.
 * Pending interaction wins over all other state, matching ordinary thread
 * rows; connectivity does not change the last observed working state.
 */
export function resolveAgentBuilderButtonStatus(
  thread: AgentBuilderStatusThread | null,
  environmentUnreachable = false,
): AgentBuilderButtonStatus | null {
  if (thread === null) return null;

  const status = resolveSidebarV2Status({ ...thread, environmentUnreachable });
  if (status === "approval" || status === "input") return "input";
  if (status === "working") return "working";
  if (status === "failed" || thread.latestTurn?.state === "error") return "error";
  if (thread.latestTurn?.state === "completed" && hasUnseenCompletion(thread)) return "success";
  return null;
}

/**
 * Opens the singleton Agent Builder chat — one persistent thread per host,
 * created lazily on first click, that designs agents from a single prompt.
 * A dialog used to collect the prompt and model here; the chat's own composer
 * already does both, so the button is now just navigation. The thread is
 * deliberately listed nowhere — this button is its only doorway, so it reads
 * as a tool you summon rather than a chat you keep.
 */
function useOpenAgentBuilder() {
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebar();
  const builderOpen = useAtomCommand(vmAgentEnvironment.builderOpen, { reportFailure: false });
  return useCallback(
    (environmentId: EnvironmentId) => {
      void builderOpen({ environmentId, input: {} }).then((result) => {
        if (result._tag === "Success") {
          navigateAfterMobileSidebarClose({
            isMobile,
            closeMobileSidebar: () => setOpenMobile(false),
            startTransition,
            navigate: () => {
              void router.navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId: result.value.threadId },
              });
            },
          });
          return;
        }
        toastManager.add({
          type: "error",
          title: "The Agent Builder chat could not be opened.",
        });
      });
    },
    [builderOpen, isMobile, router, setOpenMobile],
  );
}

export function activeDelegationsForAgent(
  agents: ReadonlyArray<Pick<VmAgentCollaborationAgentSummary, "vmAgentId" | "activeDelegations">>,
  vmAgentId: string,
): number {
  return agents.find((agent) => agent.vmAgentId === vmAgentId)?.activeDelegations ?? 0;
}

export function attentionForAgent(
  agents: ReadonlyArray<{
    readonly vmAgentId: string;
    readonly unreadNotificationCount: number;
    readonly openBlockerCount: number;
  }>,
  vmAgentId: string,
) {
  return (
    agents.find((agent) => agent.vmAgentId === vmAgentId) ?? {
      vmAgentId,
      unreadNotificationCount: 0,
      openBlockerCount: 0,
    }
  );
}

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
        className="mt-1 flex min-w-0 flex-col gap-1"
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
            className="flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2.5 text-left text-[11px] font-semibold uppercase tracking-[0.08em] text-sidebar-muted-foreground transition-colors hover:text-sidebar-foreground"
          >
            <span className="min-w-0 truncate">Agents</span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 opacity-60 transition-transform",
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
 * Native alerts remain active even when the visual Agents section is folded.
 * This subscribes only to lightweight agent and attention summaries, never to
 * every agent's full workspace or notification bodies.
 */
function AgentDesktopNotificationObserver(props: { readonly environmentId: EnvironmentId }) {
  const router = useRouter();
  const activeAgentId = useParams({
    strict: false,
    select: (params) => (params as { agentId?: string }).agentId ?? null,
  });
  const activeEnvironmentId = useParams({
    strict: false,
    select: (params) =>
      environmentIdFromUnknown((params as { environmentId?: unknown }).environmentId),
  });
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const attentionAtom = useMemo(
    () => vmAgentEnvironment.attention({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const agentsResult = useAtomValue(agentsAtom);
  const attentionResult = useAtomValue(attentionAtom);
  const agentsItem = Option.getOrNull(AsyncResult.value(agentsResult));
  const attentionItem = Option.getOrNull(AsyncResult.value(attentionResult));
  const agents = agentsItem?.type === "snapshot" ? agentsItem.agents : [];
  const attention = attentionItem?.type === "snapshot" ? attentionItem.agents : null;
  const previousUnreadCounts = useRef<ReadonlyMap<string, number> | null>(null);

  useEffect(() => {
    if (attention === null) return;
    const nextCounts = new Map(
      attention.map((entry) => [String(entry.vmAgentId), entry.unreadNotificationCount]),
    );
    const previous = previousUnreadCounts.current;
    previousUnreadCounts.current = nextCounts;
    if (previous === null) return;

    for (const entry of attention) {
      const agent = agents.find((candidate) => candidate.vmAgentId === entry.vmAgentId);
      if (!agent) continue;
      const isAgentFocused =
        entry.vmAgentId === activeAgentId &&
        props.environmentId === activeEnvironmentId &&
        document.visibilityState === "visible" &&
        document.hasFocus();
      if (
        !shouldSendAgentDesktopNotification({
          enabled: !isBrowserPushEnabled(props.environmentId),
          permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
          previousUnreadCount: previous.get(String(entry.vmAgentId)) ?? 0,
          unreadCount: entry.unreadNotificationCount,
          isAgentFocused,
        })
      ) {
        continue;
      }
      const notification = new Notification(`${agent.name} has a new alert`, {
        body:
          entry.unreadNotificationCount === 1
            ? "Open the agent chat to read it."
            : `${entry.unreadNotificationCount} unread alerts. Open the agent chat to read the newest one.`,
        tag: `agent-alert:${props.environmentId}:${agent.vmAgentId}`,
      });
      notification.addEventListener("click", () => {
        window.focus();
        void router.navigate({
          to: "/agents/$environmentId/$agentId",
          params: {
            environmentId: props.environmentId,
            agentId: agent.vmAgentId,
          },
        });
        notification.close();
      });
    }
  }, [activeAgentId, activeEnvironmentId, agents, attention, props.environmentId, router]);

  return null;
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
  // The agent's chat thread is the truth about whether it is mid-turn; the
  // status dot only says its VM is up. Icon-only on purpose — these rows have
  // no room for the thread list's "Working 2m" pill.
  const threadShell = useThreadShell(
    agent.threadId ? { environmentId: props.environmentId, threadId: agent.threadId } : null,
  );
  const rowEnvironment = useEnvironment(props.environmentId);
  // Display only: a brief reconnect does not flash the row as unreachable.
  const connectionLossShown = useConnectionLossShown(rowEnvironment?.connection);
  const environmentUnreachable = rowEnvironment == null || connectionLossShown;
  const presence = agentPresence(agent.status);
  // An agent delegates its real work to side chats, and its own chat thread
  // sits "ready" while they run — so reading only its own shell lit nothing at
  // all while the agent was plainly busy. An ordinary thread row already gets
  // this promotion (SidebarV2); the agent row was the one surface that did
  // not, which is what "agent side-chats should show the working icon just
  // like normal working does" is asking for.
  const threadShells = useThreadShells();
  const sidebarV2Enabled = useSidebarV2Enabled();
  const autoSettleAfterDays = useClientSettings((settings) => settings.sidebarAutoSettleAfterDays);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const markThreadsVisited = useUiStateStore((state) => state.markThreadsVisited);
  const markThreadUnread = useUiStateStore((state) => state.markThreadUnread);
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const workingSideChatsByParent = useMemo(
    () => deriveWorkingSideChatsByParent(threadShells, startupResumePendingByThreadKey),
    [startupResumePendingByThreadKey, threadShells],
  );
  const sideChatActivity = useMemo(() => {
    if (!agent.threadId) return null;
    return (
      workingSideChatsByParent.get(
        sideChatParentActivityKey(props.environmentId, agent.threadId),
      ) ?? null
    );
  }, [agent.threadId, props.environmentId, workingSideChatsByParent]);
  const ownStatus =
    threadShell === null
      ? null
      : resolveSidebarV2Status({ ...threadShell, environmentUnreachable });
  const status = promoteAgentRowStatus({
    ownStatus,
    hasWorkingSideChat: sideChatActivity !== null,
    environmentUnreachable,
  });
  const working = status === "working";
  // An agent parked on an approval or a question is the one state on this row
  // the user has to act on, so it outranks "working" here exactly as it does
  // in resolveSidebarV2Status. Without it these rows read as busy, and a
  // background agent could sit waiting for a yes indefinitely, unnoticed.
  const needsApproval = status === "approval";
  const needsInput = status === "input";
  // "Done" on the same terms as a thread row: a turn that finished after the
  // last time this conversation was opened. Same store, same helper, so an
  // agent and its thread can never disagree about having finished.
  const agentThreadKey =
    agent.threadId === null
      ? null
      : scopedThreadKey({ environmentId: props.environmentId, threadId: agent.threadId });
  const lastVisitedAt = useUiStateStore((state) =>
    agentThreadKey === null ? undefined : state.threadLastVisitedAtById[agentThreadKey],
  );
  const done =
    threadShell !== null &&
    hasAgentThreadCompletedCheckmark({
      thread: threadShell,
      lastVisitedAt,
      hasWorkingSideChat: sideChatActivity !== null,
      environmentUnreachable,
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
  // This device's call with the agent, shown on its row wherever the person
  // goes in the app; tapping it brings the call screen back.
  const agentCalls = useAgentCallContext();
  const activeCall = agentCalls?.activeCall ?? null;
  const onCall =
    activeCall !== null &&
    isAgentCallPhaseOpen(activeCall.phase) &&
    activeCall.environmentId === props.environmentId &&
    activeCall.agent.vmAgentId === agent.vmAgentId;
  const returnToCall = () => agentCalls?.setMinimised(false);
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
    <div className="relative overflow-x-clip">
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
          "group/agent-row overflow-visible select-none [-webkit-touch-callout:none]",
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
        {onCall ? (
          <span
            role="button"
            tabIndex={0}
            aria-label={`Return to the call with ${agent.name}`}
            title={`On a call with ${agent.name}`}
            data-testid="agent-sidebar-on-call"
            className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-success hover:bg-foreground/10"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              returnToCall();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              returnToCall();
            }}
          >
            <PhoneIcon className="size-3.5 shrink-0" />
          </span>
        ) : null}
        {/* Deliberately identical to the thread rows' working indicator, minus
            their "Working 4m" label — same CircleDashedIcon, same sky tint,
            same duty-cycled fade from `animate-sidebar-working-text`. It span
            spun on `text-primary` before, which read as a different kind of
            state than the one the threads below it were showing. The span
            wrapper is load-bearing: SidebarMenuButton repaints direct <svg>
            children muted grey, which would eat the sky tint. */}
        {needsApproval ? (
          // Amber approval / indigo input, the hues sidebar v1, the thread rows
          // and the mobile Live Activity all use for these two states.
          <span
            title="Waiting for your approval"
            className="flex shrink-0 items-center text-amber-700 dark:text-amber-300"
          >
            <ShieldAlertIcon className="size-4 shrink-0" aria-label="Waiting for your approval" />
          </span>
        ) : needsInput ? (
          <span
            title="Waiting for your input"
            className="flex shrink-0 items-center text-blue-600 dark:text-blue-300"
          >
            <MessageSquareDotIcon className="size-4 shrink-0" aria-label="Waiting for your input" />
          </span>
        ) : status === "paused" ? (
          <span
            title="Paused for provider usage"
            className="flex shrink-0 items-center text-amber-700 dark:text-amber-300"
          >
            <PauseIcon
              className="size-4 shrink-0"
              role="img"
              aria-label="Paused for provider usage"
            />
          </span>
        ) : working ? (
          <span
            title="Working"
            className="flex shrink-0 items-center animate-sidebar-working-text text-gold-600 motion-reduce:animate-none dark:text-gold-400"
          >
            <CircleDashedIcon className="size-4 shrink-0" aria-label="Working" />
          </span>
        ) : done ? (
          // Same slot, same emerald as the thread rows' "Done", label dropped
          // for width exactly like the working icon above it.
          <span
            title="Done"
            className="flex shrink-0 items-center text-emerald-700 dark:text-emerald-300"
          >
            <CircleCheckIcon className="size-4 shrink-0" aria-label="Done" />
          </span>
        ) : null}
        {/* The wrapper keeps SidebarMenuButton from repainting the hand icon
            as its default muted direct-child SVG. */}
        {props.openBlockers > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center gap-1 rounded-full bg-warning px-1.5 text-[10px] font-semibold tabular-nums text-amber-950"
            aria-label={`${props.openBlockers} waiting on you`}
            title={`${props.openBlockers} waiting on you`}
          >
            <HandIcon className="size-2.5" aria-hidden />
            {props.openBlockers}
          </span>
        ) : null}
        {props.unreadNotifications > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center gap-1 rounded-full bg-primary px-1.5 text-[10px] font-semibold tabular-nums text-primary-foreground"
            aria-label={`${props.unreadNotifications} unread ${props.unreadNotifications === 1 ? "agent alert" : "agent alerts"}`}
            title="Open the newest unread alert"
          >
            <BellIcon className="size-2.5" aria-hidden />
            {props.unreadNotifications}
          </span>
        ) : null}
        {props.activeWork > 0 ? (
          <span
            className="inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/12 px-1.5 text-[10px] font-medium tabular-nums text-primary"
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
        {/* The on/off switch shares the X's reveal rules below: hidden until
            the row is hovered or focused, reachable but undrawn on touch. */}
        {agentPowerSwitchable(agent.status) ? (
          <span
            role="button"
            tabIndex={0}
            aria-label={`${agentPowerActionLabel(agent.status)} ${agent.name}`}
            aria-disabled={props.powerBusy || undefined}
            title={agentPowerTitle(agent)}
            className={cn(
              "-mr-1 size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground/70 hover:bg-foreground/10 hover:text-foreground",
              agent.status !== "running" && "text-gold-700 dark:text-gold-300",
              props.powerBusy && "animate-pulse",
              usesTouch
                ? "sr-only"
                : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onTogglePower();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              onTogglePower();
            }}
          >
            <PowerIcon className="size-3.5" />
          </span>
        ) : null}
        <span
          role="button"
          tabIndex={0}
          aria-label={`Rename ${agent.name}`}
          title={`Rename ${agent.name}`}
          className={cn(
            "-mr-1 size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground/70 hover:bg-foreground/10 hover:text-foreground",
            usesTouch
              ? "sr-only"
              : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            props.onRequestRename();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            props.onRequestRename();
          }}
        >
          <PencilIcon className="size-3.5" />
        </span>
        {/* Collapsed out of layout while hidden, not made transparent: a
            reserved-but-invisible box left the status dot sitting beside a
            hole at the row's edge. When the X appears the dot simply yields
            left; when it is away the dot holds the edge. Undrawn on touch
            rather than unmounted, because sliding is a gesture assistive tech
            cannot perform, so the control stays reachable where it is not
            painted. On pointer devices focus-within does the revealing — a
            display-collapsed element cannot be tabbed to, so focusing the row
            is what materialises the X, and the next tab stop is the X itself. */}
        <span
          role="button"
          tabIndex={0}
          aria-label={`Delete ${agent.name}`}
          title={`Delete ${agent.name}`}
          className={cn(
            "-mr-1 size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground/70 hover:bg-destructive/10 hover:text-destructive",
            usesTouch
              ? "sr-only"
              : "hidden group-hover/agent-row:inline-flex group-focus-within/agent-row:inline-flex",
          )}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRequestDelete();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            onRequestDelete();
          }}
        >
          <XIcon className="size-3.5" />
        </span>
      </SidebarMenuButton>
    </div>
  );
}

/** The empty Agents section: three of the cast and a way into the intro. */
function MeetAgentsButton(props: { readonly onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid="agents-meet"
      onClick={props.onClick}
      className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
    >
      <span className="isolate flex shrink-0 -space-x-2" aria-hidden>
        {[0, 4, 3].map((avatarColor, index) => (
          // A fixed stacking order: an animating character (a transform)
          // otherwise paints over its neighbours, so they swapped places.
          <span key={avatarColor} className="relative inline-flex" style={{ zIndex: index + 1 }}>
            <AgentGlyph
              agentId={`agent-intro-${avatarColor}`}
              avatarColor={avatarColor}
              online
              className="size-6"
            />
          </span>
        ))}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-xs font-medium">Meet your agents</span>
        <span className="truncate text-[11px] text-sidebar-muted-foreground/70">
          Create your first one
        </span>
      </span>
    </button>
  );
}

/**
 * The Threads header's + button, exactly, so the icons down the sidebar's right
 * edge line up and sit the same distance apart. On a touch screen the tap area
 * grows past the 28px button without moving the icon.
 */
const SECTION_ICON_BUTTON_CLASS_NAME =
  "relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 transition-colors after:absolute after:content-[''] pointer-coarse:after:-inset-x-0.5 pointer-coarse:after:-inset-y-2 hover:bg-sidebar-row-hover hover:text-sidebar-foreground";

function NewAgentButton(props: { readonly onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="New agent"
            data-testid="agents-add"
            className={SECTION_ICON_BUTTON_CLASS_NAME}
            onClick={props.onClick}
          />
        }
      >
        <PlusIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="right">New agent</TooltipPopup>
    </Tooltip>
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
  const environment = useEnvironment(props.environmentId);
  const power = useAgentPowerToggle(props.environmentId);
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const attentionAtom = useMemo(
    () => vmAgentEnvironment.attention({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  // Held as the agent rather than an id so the dialog can name it even if the
  // row disappears from the list mid-confirmation.
  const [pendingDelete, setPendingDelete] = useState<VmAgent | null>(null);
  const [pendingRename, setPendingRename] = useState<VmAgent | null>(null);
  const activeAgentId = useParams({
    strict: false,
    select: (params) => (params as { agentId?: string }).agentId ?? null,
  });
  const activeEnvironmentId = useParams({
    strict: false,
    select: (params) =>
      environmentIdFromUnknown((params as { environmentId?: unknown }).environmentId),
  });
  const result = useAtomValue(agentsAtom);
  const collaborationResult = useAtomValue(collaborationAtom);
  const attentionResult = useAtomValue(attentionAtom);
  const failureCause = AsyncResult.isFailure(result) ? result.cause : null;
  const latest = Option.getOrNull(AsyncResult.value(result));
  const snapshot = latest && latest.type === "snapshot" ? latest : null;
  const agents: ReadonlyArray<VmAgent> = snapshot?.agents ?? [];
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
  const collaborationItem = Option.getOrNull(AsyncResult.value(collaborationResult));
  const collaborationSnapshot = collaborationItem?.type === "snapshot" ? collaborationItem : null;
  const attentionItem = Option.getOrNull(AsyncResult.value(attentionResult));
  const attentionSnapshot = attentionItem?.type === "snapshot" ? attentionItem : null;
  const notice = resolveAgentRegistryNotice({
    hasSnapshot: snapshot !== null,
    agentCount: agents.length,
    failureCause,
    connectionPhase: environment?.connection.phase ?? null,
  });
  // This device's own host's first agent gets the intro instead of the plain
  // dialog; a remote computer with no agents gets neither the intro nor its
  // invitation. The choice is made while closed and held while open, so the
  // new agent landing in the registry doesn't swap the intro out mid-celebration.
  const isLocalHost = props.environmentId === usePrimaryEnvironmentId();
  const { isMobile, setOpenMobile } = useSidebar();
  const noAgents = isLocalHost && snapshot !== null && agents.length === 0;
  const [createWithIntro, setCreateWithIntro] = useState(noAgents);
  if (!props.createOpen && createWithIntro !== noAgents) setCreateWithIntro(noAgents);
  // Folding needs the computer's heading to click, so a single host never folds.
  const foldedPreference = useUiStateStore((state) =>
    state.collapsedAgentEnvironmentIds.includes(props.environmentId),
  );
  const setEnvironmentCollapsed = useUiStateStore((state) => state.setAgentEnvironmentCollapsed);
  const folded = props.showEnvironmentLabel && foldedPreference;
  const isActiveEnvironment = props.environmentId === activeEnvironmentId;
  const needsAttention = agents.some((agent) => {
    const attention = attentionForAgent(attentionSnapshot?.agents ?? [], agent.vmAgentId);
    return attention.openBlockerCount > 0 || attention.unreadNotificationCount > 0;
  });
  // The open agent stays in view under a folded heading, as an open thread does
  // under the settled shelf: folding must never hide where you are.
  const visibleAgents = folded
    ? agents.filter((agent) => isActiveEnvironment && agent.vmAgentId === activeAgentId)
    : agents;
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
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 pl-2 text-left text-[11px] text-sidebar-muted-foreground/65 transition-colors hover:text-sidebar-foreground"
          >
            <span className="min-w-0 truncate">{props.environmentLabel}</span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 opacity-60 transition-transform",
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
            <p className="min-w-0 break-words px-2 py-1 text-xs leading-relaxed text-sidebar-muted-foreground/60">
              No agents.
            </p>
          )
        ) : !folded && agents.length === 0 && notice !== null && notice !== "stale" ? (
          <p className="min-w-0 break-words px-2 py-1 text-xs leading-relaxed text-sidebar-muted-foreground/60">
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

      {createWithIntro ? (
        <AgentIntroDialog
          open={props.createOpen}
          onOpenChange={props.onCreateOpenChange}
          environmentId={props.environmentId}
          onBuildWithAi={props.onOpenBuilder}
        />
      ) : (
        <CreateAgentDialog
          open={props.createOpen}
          onOpenChange={props.onCreateOpenChange}
          environmentId={props.environmentId}
        />
      )}

      {pendingRename ? (
        <RenameAgentDialog
          environmentId={props.environmentId}
          agent={pendingRename}
          onClose={() => setPendingRename(null)}
        />
      ) : null}
      {pendingDelete ? (
        <DeleteAgentDialog
          open
          onOpenChange={(next) => {
            if (!next) setPendingDelete(null);
          }}
          environmentId={props.environmentId}
          agentId={pendingDelete.vmAgentId}
          agentName={pendingDelete.name}
        />
      ) : null}
    </div>
  );
}
