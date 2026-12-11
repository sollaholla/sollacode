import type {
  EnvironmentId,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { toastManager } from "../ui/toast";
import { chatActionErrorMessage } from "./chatViewHelpers";
import {
  applyClientSettingsPatch,
  getClientSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import type { PendingClaudeAccountLogin } from "./useChatProviderAccountSwitch";

export interface UseClaudeAccountManagementInput<Target> {
  readonly environmentId: EnvironmentId;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly providerAccountSwitch: ProviderAccountSwitchState | null;
  readonly newClaudeAccountLoginRef: RefObject<PendingClaudeAccountLogin<Target> | null>;
  readonly scopeKey?: string | undefined;
  readonly beginProviderAccountSwitch: (instanceId: ProviderInstanceId) => Promise<void>;
  readonly onAccountAddedAndSignedIn?: (
    instanceId: ProviderInstanceId,
    model: string,
    target: Target | undefined,
  ) => void;
  readonly activeModel?: string | null;
}

/**
 * Manages environment-scoped Claude multi-account creation, removal, and
 * first-login completion (selecting the newly signed-in account or removing
 * an unfinished account if its initial sign-in is cancelled).
 */
export function useClaudeAccountManagement<Target>(input: UseClaudeAccountManagementInput<Target>) {
  const {
    environmentId,
    scopeKey,
    providerStatuses,
    providerAccountSwitch,
    newClaudeAccountLoginRef,
    beginProviderAccountSwitch,
    onAccountAddedAndSignedIn,
    activeModel,
  } = input;

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const createClaudeAccount = useAtomCommand(serverEnvironment.createClaudeAccount, {
    reportFailure: false,
  });
  const [creatingClaudeAccount, setCreatingClaudeAccount] = useState(false);
  const [pendingAdd, setPendingAdd] = useState<PendingClaudeAccountLogin<Target> | null>(null);
  const pendingAddRef = useRef<object | null>(null);
  const [completion, setCompletion] = useState<{
    readonly login: PendingClaudeAccountLogin<Target>;
    readonly switchId: string;
    readonly status: "succeeded" | "cancelled";
  } | null>(null);
  const scopeRef = useRef<object | null>(null);

  useLayoutEffect(() => {
    setCreatingClaudeAccount(false);
    setPendingAdd(null);
    setCompletion(null);
    scopeRef.current = {};
    newClaudeAccountLoginRef.current = null;
    return () => {
      pendingAddRef.current = null;
      scopeRef.current = null;
    };
  }, [environmentId, scopeKey, newClaudeAccountLoginRef]);

  const addClaudeAccount = useCallback(
    async (options?: {
      readonly preferredModel?: string | null;
      readonly target?: Target;
    }): Promise<boolean> => {
      if (pendingAddRef.current !== null) return false;
      const request = {};
      pendingAddRef.current = request;
      setCreatingClaudeAccount(true);
      const result = await createClaudeAccount({ environmentId, input: {} });
      if (pendingAddRef.current !== request) return false;
      setCreatingClaudeAccount(false);
      if (result._tag !== "Success") {
        pendingAddRef.current = null;
        toastManager.add({
          type: "error",
          title: "Could not add Claude account",
          description: chatActionErrorMessage(squashAtomCommandFailure(result)),
        });
        return false;
      }
      setPendingAdd({
        environmentId,
        instanceId: result.value.instanceId,
        preferredModel: options?.preferredModel ?? activeModel ?? null,
        target: options?.target,
      });
      return true;
    },
    [activeModel, createClaudeAccount, environmentId],
  );

  // Login needs the server to have built the new instance first.
  useEffect(() => {
    if (pendingAdd === null || pendingAdd.environmentId !== environmentId) return;
    if (providerStatuses.some((provider) => provider.instanceId === pendingAdd.instanceId)) {
      pendingAddRef.current = null;
      setPendingAdd(null);
      newClaudeAccountLoginRef.current = pendingAdd;
      void beginProviderAccountSwitch(pendingAdd.instanceId);
    }
  }, [
    beginProviderAccountSwitch,
    environmentId,
    newClaudeAccountLoginRef,
    pendingAdd,
    providerStatuses,
  ]);

  useEffect(() => {
    if (pendingAdd === null) return;
    const request = pendingAddRef.current;
    const timeoutId = window.setTimeout(() => {
      if (pendingAddRef.current !== request) return;
      pendingAddRef.current = null;
      setPendingAdd(null);
      toastManager.add({
        type: "warning",
        title: "Claude account created",
        description: "Open the account chooser to sign in when the host finishes loading it.",
      });
    }, 15_000);
    return () => window.clearTimeout(timeoutId);
  }, [pendingAdd]);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const removeClaudeAccount = useCallback(
    async (instanceId: ProviderInstanceId, options?: { readonly reportFailure?: boolean }) => {
      if (instanceId === "claudeAgent") return false;
      const saved = await updateEnvironmentSettings(
        { providerInstanceChanges: { [instanceId]: null } },
        options,
      );
      if (saved && primaryEnvironmentId === environmentId) {
        const current = getClientSettings();
        const nextPreferences = current.providerModelPreferences
          ? Object.fromEntries(
              Object.entries(current.providerModelPreferences).filter(
                ([key]) => key !== instanceId,
              ),
            )
          : undefined;
        applyClientSettingsPatch({
          ...(nextPreferences ? { providerModelPreferences: nextPreferences } : {}),
          favorites: (current.favorites ?? []).filter((fav) => fav.provider !== instanceId),
        });
      }
      return saved;
    },
    [environmentId, primaryEnvironmentId, updateEnvironmentSettings],
  );

  // Capture the terminal receipt before the independently timed overlay can close.
  useLayoutEffect(() => {
    const login = newClaudeAccountLoginRef.current;
    if (
      !login ||
      login.environmentId !== environmentId ||
      !providerAccountSwitch ||
      providerAccountSwitch.id !== login.switchId ||
      providerAccountSwitch.instanceId !== login.instanceId
    )
      return;
    const { status, id } = providerAccountSwitch;
    if (status === "succeeded" || status === "cancelled") {
      setCompletion({ login, switchId: id, status });
    }
  }, [environmentId, newClaudeAccountLoginRef, providerAccountSwitch]);

  useEffect(() => {
    if (
      !completion ||
      newClaudeAccountLoginRef.current !== completion.login ||
      completion.login.switchId !== completion.switchId
    )
      return;
    const { login, status } = completion;
    if (status === "cancelled") {
      const scope = scopeRef.current;
      newClaudeAccountLoginRef.current = null;
      setCompletion(null);
      void removeClaudeAccount(login.instanceId, { reportFailure: false }).then((removed) => {
        if (removed || scopeRef.current !== scope) return;
        toastManager.add({
          type: "warning",
          title: "Claude account kept",
          description: "Use Remove in the account chooser after reconnecting.",
        });
      });
      return;
    }
    const account = providerStatuses.find((provider) => provider.instanceId === login.instanceId);
    const model =
      account?.models.find((candidate) => candidate.slug === login.preferredModel)?.slug ??
      account?.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account?.models[0]?.slug;
    if (model === undefined) return;
    newClaudeAccountLoginRef.current = null;
    setCompletion(null);
    onAccountAddedAndSignedIn?.(login.instanceId, model, login.target);
  }, [
    completion,
    newClaudeAccountLoginRef,
    onAccountAddedAndSignedIn,
    providerStatuses,
    removeClaudeAccount,
  ]);

  return {
    updateEnvironmentSettings,
    addingClaudeAccount: creatingClaudeAccount || pendingAdd?.environmentId === environmentId,
    addedClaudeAccountId:
      pendingAdd?.environmentId === environmentId ? pendingAdd.instanceId : null,
    addClaudeAccount,
    removeClaudeAccount,
  };
}
