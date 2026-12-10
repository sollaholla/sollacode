import type {
  EnvironmentId,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { nextClaudeAccountInstance } from "../../providerInstances";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import type { PendingClaudeAccountLogin } from "./useChatProviderAccountSwitch";

export interface UseClaudeAccountManagementInput {
  readonly environmentId: EnvironmentId;
  readonly settings: Pick<UnifiedSettings, "providerInstances">;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly providerAccountSwitch: ProviderAccountSwitchState | null;
  readonly newClaudeAccountLoginRef: RefObject<PendingClaudeAccountLogin | null>;
  readonly beginProviderAccountSwitch: (instanceId: ProviderInstanceId) => Promise<void>;
  readonly clearProviderAccountSwitchState: (dismissedId?: string | null) => void;
  readonly onAccountAddedAndSignedIn: (instanceId: ProviderInstanceId, model: string) => void;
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
    settings,
    providerStatuses,
    providerAccountSwitch,
    newClaudeAccountLoginRef,
    beginProviderAccountSwitch,
    clearProviderAccountSwitchState,
    onAccountAddedAndSignedIn,
    activeModel,
  } = input;

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const persistAddClaudeAccount = useAtomCommand(
    serverEnvironment.updateSettings,
    "add Claude account",
  );
  const [addedClaudeAccountId, setAddedClaudeAccountId] = useState<ProviderInstanceId | null>(null);
  const environmentIdRef = useRef(environmentId);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    environmentIdRef.current = environmentId;
    setAddedClaudeAccountId(null);
    newClaudeAccountLoginRef.current = null;
  }, [environmentId, newClaudeAccountLoginRef]);

  const addClaudeAccount = useCallback(() => {
    if (addedClaudeAccountId !== null) return;
    const capturedEnvironmentId = environmentId;
    const { instanceId, config } = nextClaudeAccountInstance([
      ...Object.keys(settings.providerInstances ?? {}),
      ...providerStatuses.map((provider) => provider.instanceId),
    ]);
    setAddedClaudeAccountId(instanceId);
    void persistAddClaudeAccount({
      environmentId: capturedEnvironmentId,
      input: {
        patch: {
          providerInstances: { ...settings.providerInstances, [instanceId]: config },
        },
      },
    }).then((result) => {
      if (!mountedRef.current || environmentIdRef.current !== capturedEnvironmentId) {
        return;
      }
      if (result._tag !== "Success") {
        setAddedClaudeAccountId((current) => (current === instanceId ? null : current));
      }
    });
  }, [
    addedClaudeAccountId,
    environmentId,
    persistAddClaudeAccount,
    providerStatuses,
    settings.providerInstances,
  ]);

  // Login needs the server to have built the new instance first.
  useEffect(() => {
    if (addedClaudeAccountId === null) {
      return;
    }
    if (providerStatuses.some((provider) => provider.instanceId === addedClaudeAccountId)) {
      setAddedClaudeAccountId(null);
      newClaudeAccountLoginRef.current = {
        environmentId,
        instanceId: addedClaudeAccountId,
      };
      void beginProviderAccountSwitch(addedClaudeAccountId);
      return;
    }
    const timeoutId = window.setTimeout(() => {
      setAddedClaudeAccountId((current) => (current === addedClaudeAccountId ? null : current));
    }, 15_000);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [
    addedClaudeAccountId,
    beginProviderAccountSwitch,
    environmentId,
    newClaudeAccountLoginRef,
    providerStatuses,
  ]);

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent" || !settings.providerInstances?.[instanceId]) return;
      const { [instanceId]: _removed, ...rest } = settings.providerInstances;
      updateEnvironmentSettings({ providerInstances: rest });
    },
    [settings.providerInstances, updateEnvironmentSettings],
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
      account.models.find((candidate) => candidate.slug === activeModel)?.slug ??
      account.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account.models[0]?.slug;
    if (model !== undefined) onAccountAddedAndSignedIn(instanceId, model);
  }, [
    activeModel,
    clearProviderAccountSwitchState,
    environmentId,
    newClaudeAccountLoginRef,
    onAccountAddedAndSignedIn,
    providerAccountSwitch,
    providerStatuses,
    removeClaudeAccount,
  ]);

  return {
    updateEnvironmentSettings,
    addedClaudeAccountId,
    setAddedClaudeAccountId,
    addClaudeAccount,
    removeClaudeAccount,
  };
}
