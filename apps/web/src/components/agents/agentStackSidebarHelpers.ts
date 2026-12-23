import { useRouter } from "@tanstack/react-router";
import type { EnvironmentId, VmAgentCollaborationAgentSummary } from "@t3tools/contracts";
import { WAITING_FOR_SLOT_LABEL } from "@t3tools/client-runtime/state/slot-wait";
import { startTransition, useCallback } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import type { SidebarThreadSummary } from "../../types";
import { hasUnseenCompletion, resolveSidebarV2Status } from "../Sidebar.logic";
import { useSidebar } from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";
import { toastManager } from "../ui/toast";

export type AgentBuilderButtonStatus =
  | "working"
  | "waiting-for-slot"
  | "success"
  | "input"
  | "error";

export const AGENT_BUILDER_BUTTON_STATUS_PRESENTATION = {
  working: {
    label: "Working",
    dotClass: "bg-gold-500 dark:bg-gold-300/80",
    pulse: true,
  },
  "waiting-for-slot": {
    label: WAITING_FOR_SLOT_LABEL,
    dotClass: "bg-muted-foreground",
    pulse: false,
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
> &
  Partial<Pick<SidebarThreadSummary, "backgroundTasks" | "pendingWork">> & {
    readonly lastVisitedAt?: string;
  };

/**
 * Project the singleton builder thread onto the states its icon can show.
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
  if (status === "working" || status === "waiting-for-slot") return status;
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
export function useOpenAgentBuilder() {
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
