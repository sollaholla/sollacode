import { resolvePlanImplementationInteractionMode } from "@t3tools/client-runtime/state/composer-drafts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  MessageId,
  type OrchestrationProposedPlan,
  type OrchestrationThread,
} from "@t3tools/contracts";
import { buildPlanImplementationPrompt, waitingProposedPlan } from "@t3tools/shared/proposedPlans";
import { useCallback, useMemo, useRef, useState } from "react";

import { isLatestTurnSettled } from "../../features/threads/threadPresentation";
import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { enqueueThreadOutboxMessage } from "../thread-outbox";
import { threadEnvironment } from "../threads";
import { useAtomCommand } from "../use-atom-command";
import { getComposerDraftSnapshot, updateComposerDraftSettings } from "../use-composer-drafts";
import { setPendingConnectionError } from "../use-remote-environment-registry";

export function useProposedPlanActions(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadDetail: OrchestrationThread | null;
  readonly selectedThreadKey: string | null;
}) {
  const { selectedThreadDetail, selectedThreadKey, selectedThreadShell } = input;

  // The plan this thread is waiting on: its newest plan, still open, once the
  // turn that proposed it has settled. Rule: @t3tools/shared/proposedPlans.
  const pendingProposedPlan = useMemo(() => {
    if (
      !selectedThreadDetail ||
      !isLatestTurnSettled(selectedThreadDetail.latestTurn, selectedThreadDetail.session)
    ) {
      return null;
    }
    return waitingProposedPlan(selectedThreadDetail.proposedPlans);
  }, [selectedThreadDetail]);

  const implementInFlightRef = useRef(false);
  const [isImplementingProposedPlan, setIsImplementingProposedPlan] = useState(false);

  // Same message, mode, and plan reference as the web Implement button, so the
  // server marks exactly this plan implemented. Agent stays Agent.
  const onImplementProposedPlan = useCallback(async () => {
    const plan = pendingProposedPlan;
    if (!selectedThreadShell || !selectedThreadDetail || !plan || implementInFlightRef.current) {
      return;
    }
    const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
    const draft = getComposerDraftSnapshot(threadKey);
    const implementationMode = resolvePlanImplementationInteractionMode(
      draft.interactionMode ?? selectedThreadDetail.interactionMode,
    );
    const metadata = makeQueuedMessageMetadata();
    implementInFlightRef.current = true;
    setIsImplementingProposedPlan(true);
    try {
      await enqueueThreadOutboxMessage({
        environmentId: selectedThreadShell.environmentId,
        threadId: selectedThreadShell.id,
        messageId: MessageId.make(metadata.messageId),
        commandId: CommandId.make(metadata.commandId),
        text: buildPlanImplementationPrompt(plan.planMarkdown),
        attachments: [],
        modelSelection: draft.modelSelection ?? selectedThreadDetail.modelSelection,
        runtimeMode: draft.runtimeMode ?? selectedThreadDetail.runtimeMode,
        interactionMode: implementationMode,
        sourceProposedPlanId: plan.id,
        createdAt: metadata.createdAt,
      });
      updateComposerDraftSettings(threadKey, { interactionMode: implementationMode });
    } catch (error) {
      setPendingConnectionError(
        error instanceof Error ? error.message : "Could not start implementing the plan.",
      );
    } finally {
      implementInFlightRef.current = false;
      setIsImplementingProposedPlan(false);
    }
  }, [pendingProposedPlan, selectedThreadDetail, selectedThreadShell]);

  const closeProposedPlanCommand = useAtomCommand(
    threadEnvironment.closeProposedPlan,
    "plan close",
  );
  const reopenProposedPlanCommand = useAtomCommand(
    threadEnvironment.reopenProposedPlan,
    "plan reopen",
  );

  // The plan just closed here, kept so the phone can offer Reopen: it shows no
  // plan history, and undoing a slip should not need another device.
  const [closedProposedPlan, setClosedProposedPlan] = useState<{
    readonly threadKey: string;
    readonly plan: OrchestrationProposedPlan;
  } | null>(null);
  const recentlyClosedProposedPlan =
    pendingProposedPlan === null && closedProposedPlan?.threadKey === selectedThreadKey
      ? closedProposedPlan.plan
      : null;

  // Sets the plan aside without sending the agent anything, for a plan the
  // person will not answer.
  const onCloseProposedPlan = useCallback(async () => {
    const plan = pendingProposedPlan;
    if (!selectedThreadShell || !plan) return;
    const result = await closeProposedPlanCommand({
      environmentId: selectedThreadShell.environmentId,
      input: { threadId: selectedThreadShell.id, planId: plan.id },
    });
    if (result._tag === "Success") {
      setClosedProposedPlan({
        threadKey: scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id),
        plan,
      });
    }
  }, [closeProposedPlanCommand, pendingProposedPlan, selectedThreadShell]);

  const onReopenProposedPlan = useCallback(async () => {
    const plan = recentlyClosedProposedPlan;
    if (!selectedThreadShell || !plan) return;
    const result = await reopenProposedPlanCommand({
      environmentId: selectedThreadShell.environmentId,
      input: { threadId: selectedThreadShell.id, planId: plan.id },
    });
    if (result._tag === "Success") setClosedProposedPlan(null);
  }, [recentlyClosedProposedPlan, reopenProposedPlanCommand, selectedThreadShell]);

  return {
    pendingProposedPlan,
    isImplementingProposedPlan,
    onImplementProposedPlan,
    onCloseProposedPlan,
    recentlyClosedProposedPlan,
    onReopenProposedPlan,
  };
}
