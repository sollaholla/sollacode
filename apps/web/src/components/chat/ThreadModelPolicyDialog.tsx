import { useCallback, useMemo, useState } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  findSharedBackendPolicyConflicts,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendModelSelection,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  modelAccessPoliciesAllow,
  threadModelPolicyChain,
} from "@t3tools/shared/modelAccessPolicy";
import { AlertTriangleIcon } from "lucide-react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { Dialog, DialogPopup, DialogTitle, DialogDescription } from "../ui/dialog";
import { ModelPolicyEditor, useSaveModelPolicy } from "../settings/ModelPolicyEditor";

export function useThreadModelPolicy(environmentId: EnvironmentId, threadId: ThreadId | null) {
  const settings = useEnvironmentSettings(environmentId);
  const shells = useThreadShells();
  const byId = useMemo(
    () =>
      new Map(
        shells
          .filter((thread) => thread.environmentId === environmentId)
          .map((thread) => [String(thread.id), thread]),
      ),
    [shells, environmentId],
  );
  const chain = useMemo(
    () =>
      threadId
        ? threadModelPolicyChain({
            threadId,
            policies: settings.threadModelPolicies,
            getParent: (id) => {
              const thread = byId.get(id);
              return thread ? (thread.sideChatParentThreadId ?? null) : undefined;
            },
          })
        : { policies: [], complete: true },
    [threadId, settings.threadModelPolicies, byId],
  );
  const directParent = threadId ? byId.get(threadId)?.sideChatParentThreadId : null;
  const disabledReason = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (
        (!chain.complete && Object.keys(settings.threadModelPolicies).length > 0) ||
        !modelAccessPoliciesAllow(chain.policies, { instanceId, model })
      )
        return "Blocked by this chat or its parent agent’s model restrictions";
      return null;
    },
    [chain, settings.threadModelPolicies],
  );
  return {
    settings,
    directParent,
    chain,
    disabledReason,
  };
}

export function ThreadModelPolicyDialog(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { settings, directParent, chain } = useThreadModelPolicy(
    props.environmentId,
    props.threadId,
  );
  const [scope, setScope] = useState<"chat" | "parent">("chat");
  const targetId = scope === "parent" && directParent ? directParent : props.threadId;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const save = useSaveModelPolicy(props.environmentId);

  const sharedBackendConflicts = useMemo(() => {
    if (!isSharedBackendChatMode(settings)) return [];
    const list = providers ?? [];
    const policiesToInspect =
      chain.policies.length > 0
        ? chain.policies
        : settings.threadModelPolicies[targetId]
          ? [settings.threadModelPolicies[targetId]]
          : [];
    if (policiesToInspect.length === 0) return [];
    const conflicts: Array<{
      readonly providerName: string;
      readonly modelName: string;
      readonly message: string;
    }> = [];
    for (const provider of list) {
      if (!provider.enabled || !isProviderSharedBackendSupported(provider)) continue;
      const sharedSelection = resolveSharedBackendModelSelection(
        settings,
        list,
        provider.instanceId,
      );
      if (!sharedSelection) continue;
      const matched = findSharedBackendPolicyConflicts(policiesToInspect, sharedSelection);
      if (matched.length > 0) {
        const modelLabel =
          provider.models.find((entry) => entry.slug === sharedSelection.model)?.name ??
          sharedSelection.model;
        conflicts.push({
          providerName: provider.displayName?.trim() || String(provider.instanceId),
          modelName: modelLabel,
          message: matched[0]!.message,
        });
      }
    }
    return conflicts;
  }, [chain.policies, providers, settings, targetId]);

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-h-[85dvh] overflow-y-auto p-5">
        <DialogTitle>Model restrictions</DialogTitle>
        <DialogDescription className="mt-2 mb-4">
          Control which models this chat and its side chats can use. Parent agent restrictions also
          apply. If no permitted fallback is available, work stops without switching to a blocked
          model.
        </DialogDescription>
        {sharedBackendConflicts.length > 0 ? (
          <div
            role="alert"
            data-shared-backend-policy-conflict="true"
            className="mb-4 flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200"
          >
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="font-semibold">Shared Backend model conflict</p>
              <p className="leading-relaxed">
                This restriction blocks the configured Shared Backend model for{" "}
                {sharedBackendConflicts
                  .map((item) => `${item.providerName} (${item.modelName})`)
                  .join(", ")}
                . Allow the shared model, switch the provider’s shared model, or use Standard Chat
                Mode to run turns on those providers.
              </p>
            </div>
          </div>
        ) : null}
        {directParent && (
          <label className="mb-4 grid gap-1 text-sm">
            Apply to
            <select
              aria-label="Restriction scope"
              className="h-11 rounded-md border border-border bg-background px-2.5 text-base sm:h-auto sm:p-2 sm:text-sm"
              value={scope}
              onChange={(event) => setScope(event.target.value as "chat" | "parent")}
            >
              <option value="chat">This side chat</option>
              <option value="parent">Parent agent or chat and all its side chats</option>
            </select>
          </label>
        )}
        <ModelPolicyEditor
          key={targetId}
          policy={settings.threadModelPolicies[targetId]}
          providers={providers ?? []}
          onSave={(policy) => save({ threadModelPolicies: { [targetId]: policy } })}
        />
      </DialogPopup>
    </Dialog>
  );
}
