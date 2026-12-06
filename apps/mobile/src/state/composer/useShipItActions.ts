import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationThread,
} from "@t3tools/contracts";
import {
  backgroundHeldMessageId,
  type BackgroundSendInterruption,
} from "@t3tools/shared/heldMessages";
import {
  deriveActiveShipItCta,
  makeShipItMessageId,
  type ShipItCtaItem,
} from "@t3tools/shared/shipIt";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useMemo, useState } from "react";

import { makeQueuedMessageMetadata } from "../../lib/commandMetadata";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../preferences";
import { enqueueThreadOutboxMessage } from "../thread-outbox";
import type { QueuedThreadMessage } from "../thread-outbox-model";
import { getComposerDraftSnapshot } from "../use-composer-drafts";
import { setPendingConnectionError } from "../use-remote-environment-registry";

export function useShipItActions(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadDetail: OrchestrationThread | null;
  readonly selectedThreadQueuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly backgroundInterruptionFor: (
    selection: ModelSelection,
    text: string,
  ) => BackgroundSendInterruption | null;
}) {
  const {
    backgroundInterruptionFor,
    selectedThreadDetail,
    selectedThreadQueuedMessages,
    selectedThreadShell,
  } = input;

  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomSet(updateMobilePreferencesAtom);
  const persistedDismissedShipItIds = useMemo(
    () => Option.getOrUndefined(AsyncResult.value(preferencesResult))?.dismissedShipItCtaIds ?? [],
    [preferencesResult],
  );
  const [localDismissedShipItIds, setLocalDismissedShipItIds] = useState<readonly string[]>([]);
  const dismissedShipItCtaIds = useMemo(
    () => new Set<string>([...persistedDismissedShipItIds, ...localDismissedShipItIds]),
    [localDismissedShipItIds, persistedDismissedShipItIds],
  );

  const dismissShipItCta = useCallback(
    (ctaId: string) => {
      setLocalDismissedShipItIds((current) =>
        current.includes(ctaId) ? current : [...current, ctaId].slice(-100),
      );
      const merged = Array.from(
        new Set([...persistedDismissedShipItIds, ...localDismissedShipItIds, ctaId]),
      ).slice(-100);
      savePreferences({ dismissedShipItCtaIds: merged });
    },
    [localDismissedShipItIds, persistedDismissedShipItIds, savePreferences],
  );

  const activeShipItCta = useMemo(() => {
    if (!selectedThreadDetail) return null;
    const serverMessageIds = new Set<string>(selectedThreadDetail.messages.map((m) => m.id));
    const combinedMessages = [
      ...selectedThreadDetail.messages,
      ...selectedThreadQueuedMessages
        .filter((queued) => !serverMessageIds.has(queued.messageId))
        .map((queued) => ({
          id: queued.messageId,
          role: "user" as const,
          createdAt: queued.createdAt,
          text: queued.text,
        })),
    ];
    return deriveActiveShipItCta({
      activities: selectedThreadDetail.activities,
      messages: combinedMessages,
      dismissedCtaIds: dismissedShipItCtaIds,
    });
  }, [dismissedShipItCtaIds, selectedThreadDetail, selectedThreadQueuedMessages]);

  const onConfirmShipIt = useCallback(
    async (cta: ShipItCtaItem): Promise<boolean> => {
      if (!selectedThreadShell) return false;
      const threadKey = scopedThreadKey(selectedThreadShell.environmentId, selectedThreadShell.id);
      const draft = getComposerDraftSnapshot(threadKey);
      const thread = selectedThreadDetail ?? selectedThreadShell;
      const metadata = makeQueuedMessageMetadata();
      const baseShipId = makeShipItMessageId(cta.ctaId, metadata.messageId);
      const modelSelection = draft.modelSelection ?? thread.modelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, cta.prompt);
      const shipMessageId = MessageId.make(
        interruption ? backgroundHeldMessageId(baseShipId, interruption) : baseShipId,
      );
      try {
        await enqueueThreadOutboxMessage({
          environmentId: selectedThreadShell.environmentId,
          threadId: selectedThreadShell.id,
          messageId: shipMessageId,
          commandId: CommandId.make(metadata.commandId),
          text: cta.prompt,
          attachments: [],
          modelSelection,
          runtimeMode: draft.runtimeMode ?? thread.runtimeMode,
          interactionMode: draft.interactionMode ?? thread.interactionMode,
          createdAt: metadata.createdAt,
        });
        dismissShipItCta(cta.ctaId);
        return true;
      } catch (error) {
        setPendingConnectionError(
          error instanceof Error ? error.message : "Failed to send Ship it.",
        );
        return false;
      }
    },
    [backgroundInterruptionFor, dismissShipItCta, selectedThreadDetail, selectedThreadShell],
  );

  return {
    activeShipItCta,
    onConfirmShipIt,
    onDismissShipItCta: dismissShipItCta,
  };
}
