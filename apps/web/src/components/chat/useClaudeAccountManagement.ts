import type {
  EnvironmentId,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { PendingClaudeAccountLogin } from "./useChatProviderAccountSwitch";

export interface UseClaudeAccountManagementInput {
  readonly environmentId: EnvironmentId;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly providerAccountSwitch: ProviderAccountSwitchState | null;
  readonly newClaudeAccountLoginRef: RefObject<PendingClaudeAccountLogin | null>;
  readonly beginProviderAccountSwitch: (instanceId: ProviderInstanceId) => Promise<void>;
  readonly clearProviderAccountSwitchState: (dismissedId?: string | null) => void;
  readonly onAccountAddedAndSignedIn?: PendingClaudeAccountLogin["onSignedIn"];
  readonly activeModel?: string | null;
}

/**
 * Manages environment-scoped Claude multi-account creation, removal, and
 * first-login completion (selecting the newly signed-in account or removing
 * an unfinished account if its initial sign-in is cancelled).
 */
export function useClaudeAccountManagement(input: UseClaudeAccountManagementInput) {
  const {
    environmentId,
    providerStatuses,
    providerAccountSwitch,
    newClaudeAccountLoginRef,
    beginProviderAccountSwitch,
    clearProviderAccountSwitchState,
    onAccountAddedAndSignedIn,
    activeModel,
  } = input;

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const createClaudeAccount = useAtomCommand(
    serverEnvironment.createClaudeAccount,
    "add Claude account",
  );
  const [pendingAdd, setPendingAdd] = useState<PendingClaudeAccountLogin | null>(null);
  const pendingAddRef = useRef<object | null>(null);

  useLayoutEffect(() => {
    setPendingAdd(null);
    newClaudeAccountLoginRef.current = null;
    return () => {
      pendingAddRef.current = null;
    };
  }, [environmentId, newClaudeAccountLoginRef]);

  const addClaudeAccount = useCallback(
    (options?: {
      readonly preferredModel?: string | null;
      readonly onSignedIn?: PendingClaudeAccountLogin["onSignedIn"];
    }) => {
      if (pendingAddRef.current !== null) return false;
      const request = {};
      pendingAddRef.current = request;
      void createClaudeAccount({ environmentId, input: {} }).then((result) => {
        if (pendingAddRef.current !== request) return;
        if (result._tag !== "Success") {
          pendingAddRef.current = null;
          return;
        }
        setPendingAdd({
          environmentId,
          instanceId: result.value.instanceId,
          preferredModel: options?.preferredModel ?? activeModel ?? null,
          onSignedIn: options?.onSignedIn ?? onAccountAddedAndSignedIn,
        });
      });
      return true;
    },
    [activeModel, createClaudeAccount, environmentId, onAccountAddedAndSignedIn],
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
    }, 15_000);
    return () => window.clearTimeout(timeoutId);
  }, [pendingAdd]);

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent") return;
      updateEnvironmentSettings({ providerInstanceChanges: { [instanceId]: null } });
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
      removeClaudeAccount(instanceId);
      // Its panel would only describe a login that no longer exists.
      clearProviderAccountSwitchState(providerAccountSwitch.id);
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
    if (model !== undefined) pendingLogin.onSignedIn?.(instanceId, model);
  }, [
    clearProviderAccountSwitchState,
    environmentId,
    newClaudeAccountLoginRef,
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
