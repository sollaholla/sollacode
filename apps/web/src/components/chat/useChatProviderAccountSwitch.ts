import type {
  EnvironmentId,
  ProviderAccountAuthenticationIntent,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { isLoopbackHostname } from "~/environments/primary/target";
import { safeHttpsExternalUrl } from "./providerModelAccess";
import { useProviderSignInRequestStore } from "../../providerSignInRequestStore";
import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import {
  providerAccountActionSurface,
  type ProviderAccountActionSurface,
  type RequestProviderAccountAction,
} from "./providerAccountActions";
import { chatActionErrorMessage } from "./chatViewHelpers";
import {
  isProviderAccountSwitchActive,
  reconcileProviderAccountSwitch,
} from "./providerAccountSwitchState";

export interface PendingClaudeAccountLogin<Target = unknown> {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly preferredModel: string | null;
  readonly target: Target | undefined;
  switchId?: string;
}

export interface UseChatProviderAccountSwitchInput {
  readonly environmentId: EnvironmentId;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly discoverOtherClaudeAccounts?: boolean;
  readonly discoverHostSwitches?: boolean;
  readonly discoverInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly consumeSignInRequests?: boolean;
  readonly autoDismiss?: boolean;
  readonly activeProviderStatus: ServerProvider | null;
  readonly newClaudeAccountLoginRef: RefObject<PendingClaudeAccountLogin | null>;
}

export interface PendingProviderAccountAction {
  readonly instanceId: ProviderInstanceId;
  readonly surface: Exclude<ProviderAccountActionSurface, "sign-in">;
}

export interface ChatProviderAccountSwitchController {
  readonly providerAccountSwitch: ProviderAccountSwitchState | null;
  readonly providerAccountSwitchCancelling: boolean;
  readonly providerAccountSwitchHidden: boolean;
  readonly providerAccountSwitchSubmittingCode: boolean;
  readonly pendingProviderAccountAction: PendingProviderAccountAction | null;
  readonly providerAuthOpensHere: boolean;
  readonly beginProviderAccountSwitch: (instanceId: ProviderInstanceId) => Promise<void>;
  readonly requestProviderAccountSwitch: RequestProviderAccountAction;
  readonly confirmProviderAccountSwitch: () => Promise<void>;
  readonly clearPendingProviderAccountSwitch: () => void;
  readonly dismissProviderAccountSwitch: () => void;
  readonly retryProviderAccountSwitch: () => void;
  readonly showProviderAccountSwitch: () => void;
  readonly cancelActiveProviderAccountSwitch: () => Promise<void>;
  readonly submitActiveProviderAuthenticationCode: (code: string) => Promise<boolean>;
  readonly openProviderAuthenticationLink: () => void;
  readonly openProviderAuthenticationLinkHere: () => void;
}

/**
 * Manages in-app provider account switching and sign-in flows: confirmation
 * staging, host discovery on focus/visibility, status polling, code submission,
 * remote auth-link opening, cancellation, and post-completion toast notifications.
 */
export function useChatProviderAccountSwitch(
  input: UseChatProviderAccountSwitchInput,
): ChatProviderAccountSwitchController {
  const {
    environmentId,
    providerStatuses,
    activeProviderStatus,
    newClaudeAccountLoginRef,
    discoverOtherClaudeAccounts = true,
    discoverHostSwitches = true,
    discoverInstanceIds,
    consumeSignInRequests = true,
    autoDismiss = true,
  } = input;

  const startProviderAccountSwitch = useAtomCommand(serverEnvironment.startProviderAccountSwitch, {
    reportFailure: false,
  });
  const getProviderAccountSwitch = useAtomCommand(serverEnvironment.getProviderAccountSwitch, {
    reportFailure: false,
  });
  const openProviderAccountSwitchAuthLink = useAtomCommand(
    serverEnvironment.openProviderAccountSwitchAuthLink,
    { reportFailure: false },
  );
  const submitProviderAccountSwitchCode = useAtomCommand(
    serverEnvironment.submitProviderAccountSwitchCode,
    { reportFailure: false },
  );
  const cancelProviderAccountSwitch = useAtomCommand(
    serverEnvironment.cancelProviderAccountSwitch,
    { reportFailure: false },
  );

  const [providerAccountSwitch, setProviderAccountSwitch] =
    useState<ProviderAccountSwitchState | null>(null);
  const [providerAccountSwitchCancelling, setProviderAccountSwitchCancelling] = useState(false);
  const [providerAccountSwitchHidden, setProviderAccountSwitchHidden] = useState(false);
  const [providerAccountSwitchSubmittingCode, setProviderAccountSwitchSubmittingCode] =
    useState(false);
  const [pendingProviderAccountAction, setPendingProviderAccountAction] =
    useState<PendingProviderAccountAction | null>(null);
  const dismissedProviderAccountSwitchIdRef = useRef<string | null>(null);
  const environmentGenerationRef = useRef(0);
  const startRequestIdRef = useRef(0);
  const lastEnvironmentIdRef = useRef(environmentId);
  const [stateEnvironmentId, setStateEnvironmentId] = useState(environmentId);
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (lastEnvironmentIdRef.current === environmentId) return;
    lastEnvironmentIdRef.current = environmentId;
    environmentGenerationRef.current += 1;
    dismissedProviderAccountSwitchIdRef.current = null;
  }, [environmentId]);

  // Reset before effects can poll a switch from the previous environment.
  if (stateEnvironmentId !== environmentId) {
    setStateEnvironmentId(environmentId);
    setPendingProviderAccountAction(null);
    setProviderAccountSwitch(null);
    setProviderAccountSwitchHidden(false);
    setProviderAccountSwitchCancelling(false);
    setProviderAccountSwitchSubmittingCode(false);
  }

  const startProviderAuthentication = useCallback(
    async (instanceId: ProviderInstanceId, intent: ProviderAccountAuthenticationIntent) => {
      const generation = environmentGenerationRef.current;
      const requestId = ++startRequestIdRef.current;
      const pendingLogin = newClaudeAccountLoginRef.current;
      if (
        pendingLogin !== null &&
        (pendingLogin.environmentId !== environmentId ||
          pendingLogin.instanceId !== instanceId ||
          intent !== "sign-in")
      ) {
        newClaudeAccountLoginRef.current = null;
      }
      dismissedProviderAccountSwitchIdRef.current = null;
      setProviderAccountSwitchHidden(false);
      setProviderAccountSwitchCancelling(false);
      setProviderAccountSwitchSubmittingCode(false);
      const result = await startProviderAccountSwitch({
        environmentId,
        input: { instanceId, intent },
      });
      if (
        !mountedRef.current ||
        environmentGenerationRef.current !== generation ||
        startRequestIdRef.current !== requestId
      ) {
        return;
      }
      if (result._tag === "Failure") {
        if (
          intent === "sign-in" &&
          pendingLogin?.environmentId === environmentId &&
          pendingLogin.instanceId === instanceId &&
          newClaudeAccountLoginRef.current === pendingLogin
        ) {
          newClaudeAccountLoginRef.current = null;
        }
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not switch provider account",
          description: chatActionErrorMessage(error),
        });
        return;
      }
      if (
        intent === "sign-in" &&
        pendingLogin?.environmentId === environmentId &&
        pendingLogin.instanceId === instanceId &&
        newClaudeAccountLoginRef.current === pendingLogin
      ) {
        pendingLogin.switchId = result.value.id;
      }
      setProviderAccountSwitch((current) =>
        result.value && current?.id === result.value.id
          ? reconcileProviderAccountSwitch(current, result.value.id, result.value)
          : result.value,
      );
    },
    [environmentId, newClaudeAccountLoginRef, startProviderAccountSwitch],
  );

  const routeProviderAccountAction = useCallback(
    async (
      instanceId: ProviderInstanceId,
      intent: NonNullable<Parameters<RequestProviderAccountAction>[1]>,
    ) => {
      if (
        providerAccountSwitch &&
        providerAccountSwitchHidden &&
        providerAccountSwitch.instanceId === instanceId &&
        isProviderAccountSwitchActive(providerAccountSwitch)
      ) {
        setProviderAccountSwitchHidden(false);
        return;
      }
      const provider = providerStatuses.find((entry) => entry.instanceId === instanceId);
      if (!provider) return;
      const surface = providerAccountActionSurface(provider, intent);
      if (surface === "sign-in") {
        await startProviderAuthentication(instanceId, "sign-in");
      } else {
        setPendingProviderAccountAction({ instanceId, surface });
      }
    },
    [
      providerAccountSwitch,
      providerAccountSwitchHidden,
      providerStatuses,
      startProviderAuthentication,
    ],
  );
  const requestProviderAccountSwitch = useCallback<RequestProviderAccountAction>(
    (instanceId, intent = "choose") => void routeProviderAccountAction(instanceId, intent),
    [routeProviderAccountAction],
  );
  const beginProviderAccountSwitch = useCallback(
    (instanceId: ProviderInstanceId) => routeProviderAccountAction(instanceId, "sign-in"),
    [routeProviderAccountAction],
  );
  const confirmingRef = useRef(false);
  const confirmProviderAccountSwitch = useCallback(() => {
    if (confirmingRef.current || pendingProviderAccountAction?.surface !== "confirmation") {
      return Promise.resolve();
    }
    confirmingRef.current = true;
    const { instanceId } = pendingProviderAccountAction;
    setPendingProviderAccountAction(null);
    return startProviderAuthentication(instanceId, "reauthenticate").finally(() => {
      confirmingRef.current = false;
    });
  }, [pendingProviderAccountAction, startProviderAuthentication]);

  const clearPendingProviderAccountSwitch = useCallback(() => {
    setPendingProviderAccountAction(null);
  }, []);

  const retryProviderAccountSwitch = useCallback(() => {
    if (!providerAccountSwitch) return;
    const { instanceId, intent } = providerAccountSwitch;
    setProviderAccountSwitch(null);
    if (intent === "reauthenticate") {
      requestProviderAccountSwitch(instanceId, "reauthenticate");
    } else {
      requestProviderAccountSwitch(instanceId, "sign-in");
    }
  }, [providerAccountSwitch, requestProviderAccountSwitch]);

  /**
   * Service a sign-in asked for from the provider settings route.
   */
  const pendingSignIn = useProviderSignInRequestStore((state) => state.pending);
  const consumeSignInRequest = useProviderSignInRequestStore((state) => state.consumeIf);
  useEffect(() => {
    if (
      !consumeSignInRequests ||
      pendingSignIn === null ||
      !pendingSignIn.supportsAccountSwitch ||
      pendingSignIn.environmentId !== environmentId ||
      !providerStatuses.some((entry) => entry.instanceId === pendingSignIn.instanceId)
    ) {
      return;
    }
    const request = consumeSignInRequest(
      (candidate) => candidate.supportsAccountSwitch && candidate.environmentId === environmentId,
    );
    if (request === null) return;
    requestProviderAccountSwitch(request.instanceId);
  }, [
    consumeSignInRequest,
    consumeSignInRequests,
    environmentId,
    pendingSignIn,
    providerStatuses,
    requestProviderAccountSwitch,
  ]);

  const dismissProviderAccountSwitch = useCallback(() => {
    if (providerAccountSwitch && isProviderAccountSwitchActive(providerAccountSwitch)) {
      setProviderAccountSwitchHidden(true);
      return;
    }
    if (
      providerAccountSwitch?.status === "failed" &&
      newClaudeAccountLoginRef.current?.environmentId === environmentId &&
      newClaudeAccountLoginRef.current.instanceId === providerAccountSwitch.instanceId &&
      newClaudeAccountLoginRef.current.switchId === providerAccountSwitch.id
    ) {
      newClaudeAccountLoginRef.current = null;
    }
    dismissedProviderAccountSwitchIdRef.current = providerAccountSwitch?.id ?? null;
    setProviderAccountSwitch(null);
    setProviderAccountSwitchHidden(false);
    setProviderAccountSwitchCancelling(false);
    setProviderAccountSwitchSubmittingCode(false);
  }, [environmentId, newClaudeAccountLoginRef, providerAccountSwitch]);

  const showProviderAccountSwitch = useCallback(() => setProviderAccountSwitchHidden(false), []);

  const cancellingRef = useRef(false);
  const cancelActiveProviderAccountSwitch = useCallback(async () => {
    if (
      cancellingRef.current ||
      !providerAccountSwitch ||
      !isProviderAccountSwitchActive(providerAccountSwitch)
    ) {
      return;
    }
    cancellingRef.current = true;
    const targetSwitchId = providerAccountSwitch.id;
    const targetInstanceId = providerAccountSwitch.instanceId;
    const generation = environmentGenerationRef.current;
    setProviderAccountSwitchCancelling(true);
    try {
      const result = await cancelProviderAccountSwitch({
        environmentId,
        input: {
          instanceId: targetInstanceId,
          switchId: targetSwitchId,
        },
      });
      if (!mountedRef.current || environmentGenerationRef.current !== generation) {
        return;
      }
      if (result._tag === "Failure") {
        const refreshed = await getProviderAccountSwitch({
          environmentId,
          input: {
            instanceId: targetInstanceId,
            switchId: targetSwitchId,
          },
        });
        if (!mountedRef.current || environmentGenerationRef.current !== generation) {
          return;
        }
        setProviderAccountSwitchCancelling(false);
        if (refreshed._tag !== "Failure") {
          setProviderAccountSwitch((current) =>
            reconcileProviderAccountSwitch(current, targetSwitchId, refreshed.value),
          );
          if (refreshed.value === null || !isProviderAccountSwitchActive(refreshed.value)) return;
        }
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not cancel account switch",
          description: chatActionErrorMessage(error),
        });
        return;
      }
      setProviderAccountSwitchCancelling(false);
      setProviderAccountSwitch((current) =>
        reconcileProviderAccountSwitch(current, targetSwitchId, result.value),
      );
    } finally {
      cancellingRef.current = false;
    }
  }, [cancelProviderAccountSwitch, environmentId, getProviderAccountSwitch, providerAccountSwitch]);

  const submittingCodeRef = useRef(false);
  const submitActiveProviderAuthenticationCode = useCallback(
    async (code: string): Promise<boolean> => {
      if (
        submittingCodeRef.current ||
        !providerAccountSwitch ||
        providerAccountSwitch.status !== "waiting_for_code"
      ) {
        return false;
      }
      submittingCodeRef.current = true;
      const targetSwitchId = providerAccountSwitch.id;
      const targetInstanceId = providerAccountSwitch.instanceId;
      const generation = environmentGenerationRef.current;
      setProviderAccountSwitchSubmittingCode(true);
      try {
        const result = await submitProviderAccountSwitchCode({
          environmentId,
          input: {
            instanceId: targetInstanceId,
            switchId: targetSwitchId,
            code,
          },
        });
        if (!mountedRef.current || environmentGenerationRef.current !== generation) {
          return false;
        }
        setProviderAccountSwitchSubmittingCode(false);
        if (result._tag === "Failure") {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not submit authentication code",
            description: chatActionErrorMessage(error),
          });
          return false;
        }
        setProviderAccountSwitch((current) =>
          reconcileProviderAccountSwitch(current, targetSwitchId, result.value),
        );
        return true;
      } finally {
        submittingCodeRef.current = false;
      }
    },
    [environmentId, providerAccountSwitch, submitProviderAccountSwitchCode],
  );

  const openProviderAuthenticationLink = useCallback(() => {
    if (!providerAccountSwitch?.authUrl) return;
    const generation = environmentGenerationRef.current;
    void openProviderAccountSwitchAuthLink({
      environmentId,
      input: {
        instanceId: providerAccountSwitch.instanceId,
        switchId: providerAccountSwitch.id,
      },
    }).then((result) => {
      if (!mountedRef.current || environmentGenerationRef.current !== generation) return;
      if (result._tag !== "Failure") return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "warning",
        title: "Could not open the provider login on the host",
        description: chatActionErrorMessage(error),
      });
    });
  }, [environmentId, openProviderAccountSwitchAuthLink, providerAccountSwitch]);

  const preparedConnectionForAuth = usePreparedConnection(environmentId);
  const providerAuthOpensHere = useMemo(() => {
    if (preparedConnectionForAuth._tag === "None") return false;
    const { target, httpBaseUrl } = preparedConnectionForAuth.value;
    if (target._tag === "SshConnectionTarget" || target._tag === "RelayConnectionTarget")
      return true;
    try {
      return !isLoopbackHostname(new URL(httpBaseUrl).hostname);
    } catch {
      return false;
    }
  }, [preparedConnectionForAuth]);

  const openProviderAuthenticationLinkHere = useCallback(() => {
    const safeUrl = safeHttpsExternalUrl(providerAccountSwitch?.authUrl, { rejectLoopback: true });
    if (!safeUrl) return;
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  }, [providerAccountSwitch?.authUrl]);

  const activeProviderAccountSwitchId =
    providerAccountSwitch && isProviderAccountSwitchActive(providerAccountSwitch)
      ? providerAccountSwitch.id
      : null;
  const activeProviderAccountSwitchInstanceId =
    providerAccountSwitch && isProviderAccountSwitchActive(providerAccountSwitch)
      ? providerAccountSwitch.instanceId
      : null;

  useEffect(() => {
    if (!activeProviderAccountSwitchId || !activeProviderAccountSwitchInstanceId) return;
    let disposed = false;
    let polling = false;
    let consecutiveFailures = 0;
    let timeout: number | null = null;
    const clearScheduled = () => {
      if (timeout !== null) {
        window.clearTimeout(timeout);
        timeout = null;
      }
    };
    const schedule = () => {
      clearScheduled();
      if (disposed || document.visibilityState !== "visible") return;
      const delayMs =
        consecutiveFailures === 0 ? 750 : Math.min(750 * 2 ** consecutiveFailures, 15_000);
      timeout = window.setTimeout(() => {
        timeout = null;
        void poll();
      }, delayMs);
    };
    const poll = async () => {
      if (polling || disposed || document.visibilityState !== "visible") return;
      clearScheduled();
      polling = true;
      const result = await getProviderAccountSwitch({
        environmentId,
        input: {
          instanceId: activeProviderAccountSwitchInstanceId,
          switchId: activeProviderAccountSwitchId,
        },
      });
      polling = false;
      if (!disposed) {
        if (result._tag === "Failure") {
          consecutiveFailures += 1;
        } else {
          consecutiveFailures = 0;
          setProviderAccountSwitch((current) =>
            reconcileProviderAccountSwitch(current, activeProviderAccountSwitchId, result.value),
          );
        }
      }
      schedule();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        consecutiveFailures = 0;
        clearScheduled();
        void poll();
      } else {
        clearScheduled();
      }
    };
    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      clearScheduled();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    activeProviderAccountSwitchId,
    activeProviderAccountSwitchInstanceId,
    environmentId,
    getProviderAccountSwitch,
  ]);

  useEffect(() => {
    if (!autoDismiss || !providerAccountSwitch) return;
    if (
      providerAccountSwitch.status !== "succeeded" &&
      providerAccountSwitch.status !== "cancelled"
    ) {
      return;
    }
    const timeout = window.setTimeout(
      dismissProviderAccountSwitch,
      providerAccountSwitch.status === "succeeded" ? 1_200 : 350,
    );
    return () => window.clearTimeout(timeout);
  }, [autoDismiss, dismissProviderAccountSwitch, providerAccountSwitch]);

  const accountSwitchDiscoveryIds = useMemo(() => {
    if (!discoverHostSwitches) return [];
    const ids: ProviderInstanceId[] = activeProviderStatus ? [activeProviderStatus.instanceId] : [];
    if (discoverInstanceIds) {
      for (const instanceId of discoverInstanceIds) {
        if (!ids.includes(instanceId)) ids.push(instanceId);
      }
    }
    if (!discoverOtherClaudeAccounts) return ids;
    for (const provider of providerStatuses) {
      if (
        provider.enabled &&
        provider.driver === "claudeAgent" &&
        provider.auth.status !== "authenticated" &&
        !ids.includes(provider.instanceId)
      ) {
        ids.push(provider.instanceId);
      }
    }
    return ids;
  }, [
    activeProviderStatus,
    discoverHostSwitches,
    discoverInstanceIds,
    discoverOtherClaudeAccounts,
    providerStatuses,
  ]);
  const accountSwitchDiscoveryKey = accountSwitchDiscoveryIds.join("\0");
  const accountSwitchOwnInstanceId = activeProviderStatus?.instanceId ?? null;

  const discoveryBackoffRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly untilMs: number;
  } | null>(null);
  const hasActiveSwitchRef = useRef(providerAccountSwitch !== null);
  hasActiveSwitchRef.current = providerAccountSwitch !== null;
  useEffect(() => {
    if (discoveryBackoffRef.current?.environmentId !== environmentId) {
      discoveryBackoffRef.current = null;
    }
    if (accountSwitchDiscoveryKey.length === 0) {
      return;
    }
    const instanceIds = accountSwitchDiscoveryKey.split("\0") as ProviderInstanceId[];
    let disposed = false;
    let polling = false;
    const discoverHostAccountSwitch = async () => {
      if (disposed || polling || hasActiveSwitchRef.current) return;
      const backoff = discoveryBackoffRef.current;
      if (backoff && backoff.environmentId === environmentId && Date.now() < backoff.untilMs) {
        return;
      }
      polling = true;
      try {
        const results = await Promise.all(
          instanceIds.map(async (instanceId) => ({
            instanceId,
            result: await getProviderAccountSwitch({ environmentId, input: { instanceId } }),
          })),
        );
        if (disposed || hasActiveSwitchRef.current) return;
        let sawAuthError = false;
        for (const { instanceId, result } of results) {
          if (result._tag === "Failure") {
            const failure = squashAtomCommandFailure(result);
            if (
              typeof failure === "object" &&
              failure !== null &&
              "_tag" in failure &&
              failure._tag === "EnvironmentAuthorizationError"
            ) {
              sawAuthError = true;
            }
            continue;
          }
          discoveryBackoffRef.current = null;
          if (result.value === null) continue;
          if (result.value.id === dismissedProviderAccountSwitchIdRef.current) continue;
          if (
            instanceId !== accountSwitchOwnInstanceId &&
            !isProviderAccountSwitchActive(result.value)
          ) {
            continue;
          }
          setProviderAccountSwitch((current) =>
            result.value && current?.id === result.value.id
              ? reconcileProviderAccountSwitch(current, result.value.id, result.value)
              : result.value,
          );
          return;
        }
        if (sawAuthError) {
          discoveryBackoffRef.current = {
            environmentId,
            untilMs: Date.now() + 60_000,
          };
        }
      } finally {
        polling = false;
      }
    };
    void discoverHostAccountSwitch();
    const discoverWhenVisible = () => {
      if (document.visibilityState === "visible") void discoverHostAccountSwitch();
    };
    window.addEventListener("focus", discoverWhenVisible);
    document.addEventListener("visibilitychange", discoverWhenVisible);
    return () => {
      disposed = true;
      window.removeEventListener("focus", discoverWhenVisible);
      document.removeEventListener("visibilitychange", discoverWhenVisible);
    };
  }, [
    accountSwitchDiscoveryKey,
    accountSwitchOwnInstanceId,
    environmentId,
    getProviderAccountSwitch,
  ]);

  useEffect(() => {
    if (
      !providerAccountSwitchHidden ||
      !providerAccountSwitch ||
      isProviderAccountSwitchActive(providerAccountSwitch)
    ) {
      return;
    }
    const finished = providerAccountSwitch;
    const isAddedClaudeSuccess =
      newClaudeAccountLoginRef.current?.environmentId === environmentId &&
      newClaudeAccountLoginRef.current.instanceId === finished.instanceId &&
      finished.status === "succeeded";
    if (!isAddedClaudeSuccess) {
      const name =
        providerStatuses.find((provider) => provider.instanceId === finished.instanceId)
          ?.displayName ?? "The provider";
      if (finished.status === "succeeded") {
        toastManager.add({ type: "success", title: `${name} is signed in` });
      } else if (finished.status === "failed") {
        if (
          newClaudeAccountLoginRef.current?.environmentId === environmentId &&
          newClaudeAccountLoginRef.current.instanceId === finished.instanceId &&
          newClaudeAccountLoginRef.current.switchId === finished.id
        ) {
          newClaudeAccountLoginRef.current = null;
        }
        toastManager.add({
          type: "error",
          title: `${name} could not sign in`,
          ...(finished.message ? { description: finished.message } : {}),
        });
      }
    }
    dismissedProviderAccountSwitchIdRef.current = finished.id;
    setProviderAccountSwitchHidden(false);
    setProviderAccountSwitch(null);
  }, [
    environmentId,
    newClaudeAccountLoginRef,
    providerAccountSwitch,
    providerAccountSwitchHidden,
    providerStatuses,
  ]);

  return useMemo(
    () => ({
      providerAccountSwitch,
      providerAccountSwitchCancelling,
      providerAccountSwitchHidden,
      providerAccountSwitchSubmittingCode,
      pendingProviderAccountAction,
      providerAuthOpensHere,
      beginProviderAccountSwitch,
      requestProviderAccountSwitch,
      confirmProviderAccountSwitch,
      clearPendingProviderAccountSwitch,
      dismissProviderAccountSwitch,
      retryProviderAccountSwitch,
      showProviderAccountSwitch,
      cancelActiveProviderAccountSwitch,
      submitActiveProviderAuthenticationCode,
      openProviderAuthenticationLink,
      openProviderAuthenticationLinkHere,
    }),
    [
      beginProviderAccountSwitch,
      cancelActiveProviderAccountSwitch,
      clearPendingProviderAccountSwitch,
      confirmProviderAccountSwitch,
      dismissProviderAccountSwitch,
      openProviderAuthenticationLink,
      openProviderAuthenticationLinkHere,
      pendingProviderAccountAction,
      providerAccountSwitch,
      providerAccountSwitchCancelling,
      providerAccountSwitchHidden,
      providerAccountSwitchSubmittingCode,
      providerAuthOpensHere,
      requestProviderAccountSwitch,
      retryProviderAccountSwitch,
      showProviderAccountSwitch,
      submitActiveProviderAuthenticationCode,
    ],
  );
}
