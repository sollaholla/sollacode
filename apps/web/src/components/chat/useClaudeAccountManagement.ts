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
import { useLatestRef } from "../../hooks/useLatestRef";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { PendingClaudeAccountLogin } from "./useChatProviderAccountSwitch";

export interface UseClaudeAccountManagementInput<Target> {
  readonly environmentId: EnvironmentId;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly providerAccountSwitch: ProviderAccountSwitchState | null;
  readonly newClaudeAccountLoginRef: RefObject<PendingClaudeAccountLogin<Target> | null>;
  readonly scopeKey?: string | undefined;
  readonly beginProviderAccountSwitch: (instanceId: ProviderInstanceId) => Promise<void>;
  readonly clearProviderAccountSwitchState: (dismissedId?: string | null) => void;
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
    clearProviderAccountSwitchState,
    onAccountAddedAndSignedIn,
    activeModel,
  } = input;

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const createClaudeAccount = useAtomCommand(serverEnvironment.createClaudeAccount, {
    reportFailure: false,
  });
  const [pendingAdd, setPendingAdd] = useState<PendingClaudeAccountLogin<Target> | null>(null);
  const pendingAddRef = useRef<object | null>(null);
  const cancelledLoginCleanupRef = useRef<string | null>(null);
  const latestSwitch = useLatestRef(providerAccountSwitch);

  useLayoutEffect(() => {
    setPendingAdd(null);
    newClaudeAccountLoginRef.current = null;
    return () => {
      pendingAddRef.current = null;
      cancelledLoginCleanupRef.current = null;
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
      const result = await createClaudeAccount({ environmentId, input: {} });
      if (pendingAddRef.current !== request) return false;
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

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent") return Promise.resolve(false);
      return updateEnvironmentSettings({ providerInstanceChanges: { [instanceId]: null } });
    },
    [updateEnvironmentSettings],
  );

  // The first sign-in of an account added from the switcher decides what
  // happens to it: signed in, the caller uses it; cancelled, it was never
  // wanted and leaves the list. A failure keeps it so "Try again" still works.
  useEffect(() => {
    const pendingLogin = newClaudeAccountLoginRef.current;
    if (
      pendingLogin === null ||
      pendingLogin.environmentId !== environmentId ||
      providerAccountSwitch?.instanceId !== pendingLogin.instanceId
    ) {
      return;
    }
    const { instanceId } = pendingLogin;
    if (providerAccountSwitch.status === "cancelled") {
      newClaudeAccountLoginRef.current = null;
      const switchId = providerAccountSwitch.id;
      cancelledLoginCleanupRef.current = switchId;
      void removeClaudeAccount(instanceId).then((removed) => {
        if (cancelledLoginCleanupRef.current !== switchId) return;
        cancelledLoginCleanupRef.current = null;
        if (removed && latestSwitch.current?.id === switchId) {
          clearProviderAccountSwitchState(switchId);
        }
      });
      return;
    }
    if (providerAccountSwitch.status !== "succeeded") return;
    const account = providerStatuses.find((provider) => provider.instanceId === instanceId);
    if (account === undefined || account.models.length === 0) return;
    newClaudeAccountLoginRef.current = null;
    const model =
      account.models.find((candidate) => candidate.slug === pendingLogin.preferredModel)?.slug ??
      account.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account.models[0]?.slug;
    if (model !== undefined) onAccountAddedAndSignedIn?.(instanceId, model, pendingLogin.target);
  }, [
    clearProviderAccountSwitchState,
    environmentId,
    latestSwitch,
    newClaudeAccountLoginRef,
    onAccountAddedAndSignedIn,
    providerAccountSwitch,
    providerStatuses,
    removeClaudeAccount,
  ]);

  return {
    updateEnvironmentSettings,
    addedClaudeAccountId:
      pendingAdd?.environmentId === environmentId ? pendingAdd.instanceId : null,
    addClaudeAccount,
    removeClaudeAccount,
  };
}
