import { MonitorUpIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AuthAccessWriteScope,
  AuthAdministrativeScopes,
  type AdvertisedEndpoint,
  type AuthClientSession,
  type AuthPairingLink,
  type DesktopServerExposureState,
} from "@t3tools/contracts";

import { cn } from "../../lib/utils";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { RemoteControlViewerDialog } from "../remoteControl/RemoteControlViewerDialog";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import {
  revokeOtherServerClientSessions,
  revokeServerClientSession,
  revokeServerPairingLink,
  usePrimarySessionState,
  type ServerClientSessionRecord,
} from "~/environments/primary";
import { useUiStateStore } from "~/uiStateStore";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
} from "~/versionSkew";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "~/state/desktopNetworkAccess";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironment,
} from "~/state/environments";
import { NearbySollaEnvironments } from "./NearbySollaEnvironments";
import { HostApprovalSettingsSection } from "./HostApprovalSettingsSection";
import { QuickConnectDevice } from "./QuickConnectDevice";
import { ServerUpdateAction } from "../ServerUpdateAction";
import { presentTailscaleServe } from "./tailscaleServePresentation";
import {
  accessRowClassName,
  DEFAULT_TAILSCALE_SERVE_PORT,
  EMPTY_ADVERTISED_ENDPOINTS,
  endpointDefaultPreferenceKey,
  isTailscaleHttpsEndpoint,
  preferVerifiedTailscalePairingEndpoint,
  selectPairingEndpoint,
  sortDesktopClientSessions,
  sortDesktopPairingLinks,
  toDesktopClientSessionRecord,
  toDesktopPairingLinkRecord,
  type AccessSectionPresentation,
} from "./connections/connectionHelpers";
import {
  AuthorizedClientsHeaderAction,
  PairingClientsList,
} from "./connections/AuthorizedClientsSection";
import {
  AdvertisedEndpointListRow,
  DesktopExposureDialogs,
  NetworkAccessDescription,
  NetworkAccessFallbackDescription,
} from "./connections/NetworkAccessSection";
import {
  useDesktopWslBackend,
  WslBackendConfirmDialog,
  WslBackendRows,
} from "./connections/WslBackendControls";
import { RemoteEnvironmentsSection } from "./connections/RemoteEnvironmentsSection";

export {
  preferVerifiedTailscalePairingEndpoint,
  resolveAdvertisedEndpointPairingUrl,
  resolveVerifiedTailscaleWebEndpoint,
} from "./connections/connectionHelpers";
export {
  NetworkAccessFallbackDescription,
  TailscaleHttpsQrPanel,
} from "./connections/NetworkAccessSection";

export function ConnectionsSettings() {
  const desktopBridge = window.desktopBridge;
  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const primarySessionState = usePrimarySessionState();
  const currentSessionScopes = desktopBridge
    ? AuthAdministrativeScopes
    : primarySessionState.data?.authenticated
      ? (primarySessionState.data.scopes ?? null)
      : null;
  const currentAuthPolicy = desktopBridge ? null : (primarySessionState.data?.auth.policy ?? null);
  const savedEnvironments = useMemo(
    () =>
      environments
        .filter((environment) => environment.entry.target._tag !== "PrimaryConnectionTarget")
        .toSorted((left, right) => left.label.localeCompare(right.label)),
    [environments],
  );

  const [desktopServerExposureMutationError, setDesktopServerExposureMutationError] = useState<
    string | null
  >(null);
  const [desktopAccessManagementMutationError, setDesktopAccessManagementMutationError] = useState<
    string | null
  >(null);
  const [revokingDesktopPairingLinkId, setRevokingDesktopPairingLinkId] = useState<string | null>(
    null,
  );
  const [revokingDesktopClientSessionId, setRevokingDesktopClientSessionId] = useState<
    string | null
  >(null);
  const [isRevokingOtherDesktopClients, setIsRevokingOtherDesktopClients] = useState(false);
  const [remoteControlTarget, setRemoteControlTarget] = useState<EnvironmentPresentation | null>(
    null,
  );
  const [isUpdatingDesktopServerExposure, setIsUpdatingDesktopServerExposure] = useState(false);
  const [isDesktopServerExposureDialogOpen, setIsDesktopServerExposureDialogOpen] = useState(false);
  const [isUpdatingTailscaleServe, setIsUpdatingTailscaleServe] = useState(false);
  const [pendingTailscaleServeEndpoint, setPendingTailscaleServeEndpoint] =
    useState<AdvertisedEndpoint | null>(null);
  const [isTailscaleServeSetupDialogOpen, setIsTailscaleServeSetupDialogOpen] = useState(false);
  const [disableTailscaleServeDialogOpen, setDisableTailscaleServeDialogOpen] = useState(false);
  const [tailscaleServePortInput, setTailscaleServePortInput] = useState(
    String(DEFAULT_TAILSCALE_SERVE_PORT),
  );
  const [pendingDesktopServerExposureMode, setPendingDesktopServerExposureMode] = useState<
    DesktopServerExposureState["mode"] | null
  >(null);
  const primaryServerConfig = primaryEnvironment?.serverConfig ?? null;
  const primaryVersionMismatch = resolveServerConfigVersionMismatch(primaryServerConfig);
  const [isAdvertisedEndpointListExpanded, setIsAdvertisedEndpointListExpanded] = useState(false);
  const defaultAdvertisedEndpointKey = useUiStateStore(
    (state) => state.defaultAdvertisedEndpointKey,
  );
  const setDefaultAdvertisedEndpointKey = useUiStateStore(
    (state) => state.setDefaultAdvertisedEndpointKey,
  );
  const canManageLocalBackend = currentSessionScopes?.includes(AuthAccessWriteScope) ?? false;
  const wslBackend = useDesktopWslBackend({
    canManageLocalBackend,
    environments,
  });
  const authAccessChanges = useEnvironmentQuery(
    canManageLocalBackend && primaryEnvironmentId !== null
      ? authEnvironment.accessChanges({
          environmentId: primaryEnvironmentId,
          input: null,
        })
      : null,
  );
  const desktopNetworkAccess = useEnvironmentQuery(
    canManageLocalBackend && desktopBridge ? desktopNetworkAccessStateAtom : null,
  );
  const desktopServerExposureState = desktopNetworkAccess.data?.serverExposureState ?? null;
  const desktopAdvertisedEndpoints =
    desktopNetworkAccess.data?.advertisedEndpoints ?? EMPTY_ADVERTISED_ENDPOINTS;
  const desktopServerExposureError =
    desktopServerExposureMutationError ?? desktopNetworkAccess.error;
  const desktopAccessManagementError =
    desktopAccessManagementMutationError ?? authAccessChanges.error;
  const isLoadingDesktopAccessManagement =
    authAccessChanges.isPending && authAccessChanges.data === null;
  const desktopPairingLinks = useMemo(() => {
    const event = authAccessChanges.data;
    if (event?.type !== "snapshot") return [];
    return sortDesktopPairingLinks(
      event.payload.pairingLinks.map((pairingLink: AuthPairingLink) =>
        toDesktopPairingLinkRecord(pairingLink),
      ),
    );
  }, [authAccessChanges.data]);
  const desktopClientSessions = useMemo(() => {
    const event = authAccessChanges.data;
    if (event?.type !== "snapshot") return [];
    return sortDesktopClientSessions(
      event.payload.clientSessions.map((clientSession: AuthClientSession) =>
        toDesktopClientSessionRecord(clientSession),
      ),
    );
  }, [authAccessChanges.data]);
  const isLocalBackendNetworkAccessible = desktopBridge
    ? desktopServerExposureState?.mode === "network-accessible"
    : currentAuthPolicy === "remote-reachable";
  const trimmedTailscaleServePortInput = tailscaleServePortInput.trim();
  const parsedTailscaleServePort = Number(trimmedTailscaleServePortInput);
  const isTailscaleServePortValid =
    /^\d+$/u.test(trimmedTailscaleServePortInput) &&
    Number.isInteger(parsedTailscaleServePort) &&
    parsedTailscaleServePort >= 1 &&
    parsedTailscaleServePort <= 65_535;

  const pendingTailscaleServeBaseUrl = useMemo(() => {
    if (!pendingTailscaleServeEndpoint) return null;
    if (!isTailscaleServePortValid) return pendingTailscaleServeEndpoint.httpBaseUrl;
    if (parsedTailscaleServePort === DEFAULT_TAILSCALE_SERVE_PORT) {
      return pendingTailscaleServeEndpoint.httpBaseUrl;
    }
    try {
      const url = new URL(pendingTailscaleServeEndpoint.httpBaseUrl);
      url.port = String(parsedTailscaleServePort);
      return url.toString().replace(/\/$/u, "");
    } catch {
      return pendingTailscaleServeEndpoint.httpBaseUrl;
    }
  }, [isTailscaleServePortValid, parsedTailscaleServePort, pendingTailscaleServeEndpoint]);

  const handleDesktopServerExposureChange = useCallback(
    async (checked: boolean) => {
      if (!desktopBridge) return;
      setIsUpdatingDesktopServerExposure(true);
      setDesktopServerExposureMutationError(null);
      try {
        await desktopBridge.setServerExposureMode(checked ? "network-accessible" : "local-only");
        refreshDesktopNetworkAccessState();
        setIsDesktopServerExposureDialogOpen(false);
        setIsUpdatingDesktopServerExposure(false);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to update network exposure.";
        setIsDesktopServerExposureDialogOpen(false);
        setDesktopServerExposureMutationError(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not update network access",
            description: message,
          }),
        );
        setIsUpdatingDesktopServerExposure(false);
      }
    },
    [desktopBridge],
  );

  const handleConfirmDesktopServerExposureChange = useCallback(() => {
    if (pendingDesktopServerExposureMode === null) return;
    const checked = pendingDesktopServerExposureMode === "network-accessible";
    void handleDesktopServerExposureChange(checked);
  }, [handleDesktopServerExposureChange, pendingDesktopServerExposureMode]);

  const handleConfirmTailscaleServeSetup = useCallback(async () => {
    if (!desktopBridge) return;
    if (!isTailscaleServePortValid) return;
    setIsUpdatingTailscaleServe(true);
    setDesktopServerExposureMutationError(null);
    try {
      await desktopBridge.setTailscaleServeEnabled({
        enabled: true,
        port: parsedTailscaleServePort,
      });
      refreshDesktopNetworkAccessState();
      setPendingTailscaleServeEndpoint(null);
      setIsTailscaleServeSetupDialogOpen(false);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to configure Tailscale HTTPS.";
      setDesktopServerExposureMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not set up Tailscale HTTPS",
          description: message,
        }),
      );
    } finally {
      setIsUpdatingTailscaleServe(false);
    }
  }, [desktopBridge, isTailscaleServePortValid, parsedTailscaleServePort]);

  const handleStartTailscaleServeSetup = useCallback(
    (endpoint: AdvertisedEndpoint | null) => {
      setTailscaleServePortInput(
        String(desktopServerExposureState?.tailscaleServePort ?? DEFAULT_TAILSCALE_SERVE_PORT),
      );
      setPendingTailscaleServeEndpoint(endpoint);
      setIsTailscaleServeSetupDialogOpen(true);
    },
    [desktopServerExposureState?.tailscaleServePort],
  );

  const handleConfirmTailscaleServeDisable = useCallback(async () => {
    if (!desktopBridge) return;
    setIsUpdatingTailscaleServe(true);
    setDesktopServerExposureMutationError(null);
    try {
      await desktopBridge.setTailscaleServeEnabled({
        enabled: false,
        port: desktopServerExposureState?.tailscaleServePort ?? DEFAULT_TAILSCALE_SERVE_PORT,
      });
      refreshDesktopNetworkAccessState();
      setDisableTailscaleServeDialogOpen(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to disable Tailscale HTTPS.";
      setDesktopServerExposureMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not disable Tailscale HTTPS",
          description: message,
        }),
      );
    } finally {
      setIsUpdatingTailscaleServe(false);
    }
  }, [desktopBridge, desktopServerExposureState?.tailscaleServePort]);

  const handleStartTailscaleServeDisable = useCallback((_endpoint: AdvertisedEndpoint | null) => {
    setDisableTailscaleServeDialogOpen(true);
  }, []);

  const handleRecheckTailscaleServe = useCallback(async () => {
    if (!desktopBridge) return;
    setIsUpdatingTailscaleServe(true);
    setDesktopServerExposureMutationError(null);
    try {
      await desktopBridge.reconcileTailscaleServe();
      refreshDesktopNetworkAccessState();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to check Tailscale HTTPS.";
      setDesktopServerExposureMutationError(message);
    } finally {
      setIsUpdatingTailscaleServe(false);
    }
  }, [desktopBridge]);

  const handleOpenTailscaleConsent = useCallback(async () => {
    const consentUrl = desktopServerExposureState?.tailscaleServeConsentUrl;
    if (!desktopBridge || !consentUrl) return;
    const opened = await desktopBridge.openExternal(consentUrl);
    if (!opened) {
      setDesktopServerExposureMutationError(
        "Could not open Tailscale approval. Use Check again after approving HTTPS in Tailscale.",
      );
    }
  }, [desktopBridge, desktopServerExposureState?.tailscaleServeConsentUrl]);

  useEffect(() => {
    if (desktopServerExposureState?.tailscaleServeStatus !== "https-consent-required") return;
    const recheckOnFocus = () => {
      void handleRecheckTailscaleServe();
    };
    window.addEventListener("focus", recheckOnFocus);
    return () => window.removeEventListener("focus", recheckOnFocus);
  }, [desktopServerExposureState?.tailscaleServeStatus, handleRecheckTailscaleServe]);

  const handleRevokeDesktopPairingLink = useCallback(async (id: string) => {
    setRevokingDesktopPairingLinkId(id);
    setDesktopAccessManagementMutationError(null);
    try {
      await revokeServerPairingLink(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to revoke pairing link.";
      setDesktopAccessManagementMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not revoke pairing link",
          description: message,
        }),
      );
    } finally {
      setRevokingDesktopPairingLinkId(null);
    }
  }, []);

  const handleRevokeDesktopClientSession = useCallback(
    async (sessionId: ServerClientSessionRecord["sessionId"]) => {
      setRevokingDesktopClientSessionId(sessionId);
      setDesktopAccessManagementMutationError(null);
      try {
        await revokeServerClientSession(sessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to revoke client access.";
        setDesktopAccessManagementMutationError(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not revoke client access",
            description: message,
          }),
        );
      } finally {
        setRevokingDesktopClientSessionId(null);
      }
    },
    [],
  );

  const handleRevokeOtherDesktopClients = useCallback(async () => {
    setIsRevokingOtherDesktopClients(true);
    setDesktopAccessManagementMutationError(null);
    try {
      const revokedCount = await revokeOtherServerClientSessions();
      toastManager.add({
        type: "success",
        title: revokedCount === 1 ? "Revoked 1 other client" : `Revoked ${revokedCount} clients`,
        description: "Other paired clients will need a new pairing link before reconnecting.",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to revoke other clients.";
      setDesktopAccessManagementMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not revoke other clients",
          description: message,
        }),
      );
    } finally {
      setIsRevokingOtherDesktopClients(false);
    }
  }, []);

  const visibleDesktopPairingLinks = desktopPairingLinks;
  const tailscaleHttpsEndpoint = useMemo(
    () => desktopAdvertisedEndpoints.find(isTailscaleHttpsEndpoint) ?? null,
    [desktopAdvertisedEndpoints],
  );
  const visibleDesktopNetworkAdvertisedEndpoints = useMemo(
    () =>
      isLocalBackendNetworkAccessible
        ? desktopAdvertisedEndpoints.filter((endpoint) => !isTailscaleHttpsEndpoint(endpoint))
        : [],
    [desktopAdvertisedEndpoints, isLocalBackendNetworkAccessible],
  );
  const visibleDesktopAdvertisedEndpoints = useMemo(
    () =>
      tailscaleHttpsEndpoint
        ? [...visibleDesktopNetworkAdvertisedEndpoints, tailscaleHttpsEndpoint]
        : visibleDesktopNetworkAdvertisedEndpoints,
    [tailscaleHttpsEndpoint, visibleDesktopNetworkAdvertisedEndpoints],
  );
  const tailscaleServePresentation = presentTailscaleServe(
    desktopServerExposureState,
    tailscaleHttpsEndpoint?.status === "available" ? tailscaleHttpsEndpoint.httpBaseUrl : null,
  );
  const isLocalBackendRemotelyReachable =
    isLocalBackendNetworkAccessible || desktopServerExposureState?.tailscaleServeEffective === true;
  const defaultDesktopNetworkAdvertisedEndpoint = useMemo(
    () =>
      selectPairingEndpoint(visibleDesktopNetworkAdvertisedEndpoints, defaultAdvertisedEndpointKey),
    [defaultAdvertisedEndpointKey, visibleDesktopNetworkAdvertisedEndpoints],
  );
  const defaultDesktopAdvertisedEndpoint = useMemo(
    () =>
      preferVerifiedTailscalePairingEndpoint(
        tailscaleHttpsEndpoint,
        defaultDesktopNetworkAdvertisedEndpoint ??
          selectPairingEndpoint(
            tailscaleHttpsEndpoint ? [tailscaleHttpsEndpoint] : [],
            defaultAdvertisedEndpointKey,
          ),
      ),
    [defaultAdvertisedEndpointKey, defaultDesktopNetworkAdvertisedEndpoint, tailscaleHttpsEndpoint],
  );
  const defaultDesktopAdvertisedEndpointKey = defaultDesktopAdvertisedEndpoint
    ? endpointDefaultPreferenceKey(defaultDesktopAdvertisedEndpoint)
    : null;
  const handleSetDefaultAdvertisedEndpoint = useCallback(
    (endpoint: AdvertisedEndpoint) => {
      setDefaultAdvertisedEndpointKey(endpointDefaultPreferenceKey(endpoint));
    },
    [setDefaultAdvertisedEndpointKey],
  );

  const renderNetworkAccessToggle = () => (
    <Switch
      checked={desktopServerExposureState?.mode === "network-accessible"}
      disabled={!desktopServerExposureState || isUpdatingDesktopServerExposure}
      onCheckedChange={(checked) => {
        setPendingDesktopServerExposureMode(checked ? "network-accessible" : "local-only");
        setIsDesktopServerExposureDialogOpen(true);
      }}
      aria-label="Enable network access"
    />
  );
  const renderEndpointRows = (presentation: AccessSectionPresentation) =>
    isAdvertisedEndpointListExpanded
      ? visibleDesktopNetworkAdvertisedEndpoints.map((endpoint) => {
          const endpointKey = endpointDefaultPreferenceKey(endpoint);
          return (
            <AdvertisedEndpointListRow
              key={endpoint.id}
              endpoint={endpoint}
              isDefault={endpointKey === defaultDesktopAdvertisedEndpointKey}
              presentation={presentation}
              onSetDefault={handleSetDefaultAdvertisedEndpoint}
              onSetupTailscaleServe={handleStartTailscaleServeSetup}
              onDisableTailscaleServe={handleStartTailscaleServeDisable}
              isUpdatingTailscaleServe={isUpdatingTailscaleServe}
            />
          );
        })
      : null;

  const renderTailscaleRow = () => (
    <SettingsRow
      title="Tailscale HTTPS"
      description={
        tailscaleServePresentation.endpointUrl ? (
          <>
            <RedactedSensitiveText
              value={tailscaleServePresentation.endpointUrl}
              ariaLabel="Toggle Tailscale HTTPS endpoint visibility"
              revealTooltip="Click to reveal Tailscale HTTPS endpoint"
              hideTooltip="Click to hide Tailscale HTTPS endpoint"
              className="mr-1.5 font-mono text-[12.5px] leading-[1.45]"
            />
            {tailscaleServePresentation.description}
          </>
        ) : (
          tailscaleServePresentation.description
        )
      }
      status={
        desktopServerExposureState?.tailscaleServeRequested ? (
          <span className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "text-xs",
                tailscaleServePresentation.isError ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {tailscaleServePresentation.label}
            </span>
            {desktopServerExposureState.tailscaleServeConsentUrl ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void handleOpenTailscaleConsent()}
                disabled={isUpdatingTailscaleServe}
              >
                Open Tailscale approval
              </Button>
            ) : null}
            {tailscaleServePresentation.canRetry ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void handleRecheckTailscaleServe()}
                disabled={isUpdatingTailscaleServe}
              >
                <RefreshCwIcon aria-hidden className="size-3" />
                {isUpdatingTailscaleServe ? "Checking…" : "Check again"}
              </Button>
            ) : null}
          </span>
        ) : null
      }
      control={
        desktopServerExposureState ? (
          <Switch
            checked={desktopServerExposureState.tailscaleServeRequested}
            disabled={isUpdatingTailscaleServe}
            onCheckedChange={(checked) => {
              if (checked) {
                handleStartTailscaleServeSetup(tailscaleHttpsEndpoint);
                return;
              }
              handleStartTailscaleServeDisable(tailscaleHttpsEndpoint);
            }}
            aria-label="Enable Tailscale HTTPS"
          />
        ) : null
      }
    />
  );
  const renderAuthorizedClients = (presentation: AccessSectionPresentation) => (
    <>
      {desktopAccessManagementError ? (
        <div className={accessRowClassName(presentation)}>
          <p className="text-xs text-destructive">{desktopAccessManagementError}</p>
        </div>
      ) : null}
      <PairingClientsList
        endpointUrl={desktopServerExposureState?.endpointUrl}
        endpoints={visibleDesktopAdvertisedEndpoints}
        defaultEndpointKey={defaultDesktopAdvertisedEndpointKey}
        presentation={presentation}
        isLoading={isLoadingDesktopAccessManagement}
        pairingLinks={visibleDesktopPairingLinks}
        clientSessions={desktopClientSessions}
        revokingPairingLinkId={revokingDesktopPairingLinkId}
        revokingClientSessionId={revokingDesktopClientSessionId}
        onRevokePairingLink={handleRevokeDesktopPairingLink}
        onRevokeClientSession={handleRevokeDesktopClientSession}
      />
    </>
  );
  const renderNetworkAccessRow = () => (
    <SettingsRow
      title="Network access"
      description={
        isLocalBackendNetworkAccessible ? (
          <NetworkAccessDescription
            endpoint={defaultDesktopNetworkAdvertisedEndpoint}
            hiddenEndpointCount={Math.max(visibleDesktopNetworkAdvertisedEndpoints.length - 1, 0)}
            expanded={isAdvertisedEndpointListExpanded}
            onToggleExpanded={() => setIsAdvertisedEndpointListExpanded((expanded) => !expanded)}
            fallback={
              <NetworkAccessFallbackDescription
                endpointUrl={desktopServerExposureState?.endpointUrl}
                advertisedHost={desktopServerExposureState?.advertisedHost}
              />
            }
          />
        ) : desktopServerExposureState ? (
          "Limited to this machine."
        ) : (
          "Loading…"
        )
      }
      status={
        desktopServerExposureError ? (
          <span className="block text-destructive">{desktopServerExposureError}</span>
        ) : null
      }
      control={renderNetworkAccessToggle()}
    />
  );
  const renderDisabledNetworkAccessRow = () => (
    <SettingsRow
      title="Network access"
      description={
        currentAuthPolicy === "remote-reachable"
          ? "This backend is already configured for remote access. Network exposure changes must be made where the server is launched."
          : "This backend is only reachable on this machine. Restart it with a non-loopback host to enable remote pairing."
      }
      control={
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="inline-flex">
                <Switch
                  checked={isLocalBackendNetworkAccessible}
                  disabled
                  aria-label="Enable network access"
                />
              </span>
            }
          />
          <TooltipPopup side="top">
            Network exposure changes restart the backend and must be controlled where the server
            process is launched.
          </TooltipPopup>
        </Tooltip>
      }
    />
  );

  return (
    <SettingsPageContainer>
      {canManageLocalBackend ? (
        <>
          <SettingsSection title="Connect another device">
            <SettingsRow
              title="Scan and connect"
              description={
                isLocalBackendRemotelyReachable
                  ? "Open your phone or another computer, scan the QR code, and Solla Code connects automatically. No access code is required."
                  : desktopBridge
                    ? "Turn on Network access in Advanced connection settings first. Tailscale is optional on the same private network."
                    : "This backend is only reachable on this machine. Restart it with a non-loopback host to enable QR pairing from other devices."
              }
              control={
                <QuickConnectDevice
                  pairingBaseUrl={
                    defaultDesktopAdvertisedEndpoint?.httpBaseUrl ??
                    desktopServerExposureState?.endpointUrl ??
                    null
                  }
                  clientSessions={desktopClientSessions}
                  unreachable={!isLocalBackendRemotelyReachable}
                />
              }
            />
          </SettingsSection>
          <NearbySollaEnvironments />
        </>
      ) : null}

      {canManageLocalBackend ? (
        <>
          <SettingsSection title="Advanced connection settings">
            {primaryVersionMismatch ? (
              <SettingsRow
                title="Version drift"
                description={
                  <span className="flex items-center gap-1 text-warning">
                    <TriangleAlertIcon className="size-3.5 shrink-0" />
                    Client {primaryVersionMismatch.clientVersion}, server{" "}
                    {primaryVersionMismatch.serverVersion}. Sync them if RPC calls or reconnects
                    fail.
                  </span>
                }
                control={
                  primaryEnvironmentId !== null ? (
                    <ServerUpdateAction
                      environmentId={primaryEnvironmentId}
                      serverLabel={primaryEnvironment?.label ?? "this server"}
                      selfUpdate={resolveServerSelfUpdateCapability(primaryServerConfig)}
                      targetVersion={primaryVersionMismatch.clientVersion}
                    />
                  ) : undefined
                }
              />
            ) : null}
            {desktopBridge ? (
              <>
                {renderNetworkAccessRow()}
                {renderEndpointRows("endpoint-rail")}
                {renderTailscaleRow()}
                <WslBackendRows controller={wslBackend} />
              </>
            ) : (
              <>{renderDisabledNetworkAccessRow()}</>
            )}
          </SettingsSection>

          {isLocalBackendRemotelyReachable ? (
            <SettingsSection
              title="Authorized clients"
              headerAction={
                <AuthorizedClientsHeaderAction
                  clientSessions={desktopClientSessions}
                  isRevokingOtherClients={isRevokingOtherDesktopClients}
                  onRevokeOtherClients={handleRevokeOtherDesktopClients}
                />
              }
            >
              <ScrollArea
                scrollFade
                chainVerticalScroll
                className="max-h-[22.5rem]"
                data-testid="authorized-clients-scroll-area"
              >
                {renderAuthorizedClients("current")}
              </ScrollArea>
            </SettingsSection>
          ) : null}
          <DesktopExposureDialogs
            isDesktopServerExposureDialogOpen={isDesktopServerExposureDialogOpen}
            isUpdatingDesktopServerExposure={isUpdatingDesktopServerExposure}
            pendingDesktopServerExposureMode={pendingDesktopServerExposureMode}
            onDesktopServerExposureDialogOpenChange={(open) => {
              if (isUpdatingDesktopServerExposure) return;
              setIsDesktopServerExposureDialogOpen(open);
            }}
            onDesktopServerExposureDialogOpenChangeComplete={(open) => {
              if (!open) setPendingDesktopServerExposureMode(null);
            }}
            onConfirmDesktopServerExposureChange={handleConfirmDesktopServerExposureChange}
            disableTailscaleServeDialogOpen={disableTailscaleServeDialogOpen}
            isUpdatingTailscaleServe={isUpdatingTailscaleServe}
            onDisableTailscaleServeDialogOpenChange={(open) => {
              if (isUpdatingTailscaleServe) return;
              setDisableTailscaleServeDialogOpen(open);
            }}
            onConfirmTailscaleServeDisable={() => void handleConfirmTailscaleServeDisable()}
            isTailscaleServeSetupDialogOpen={isTailscaleServeSetupDialogOpen}
            onTailscaleServeSetupDialogOpenChange={(open) => {
              if (isUpdatingTailscaleServe) return;
              setIsTailscaleServeSetupDialogOpen(open);
              if (!open) setPendingTailscaleServeEndpoint(null);
            }}
            tailscaleServePortInput={tailscaleServePortInput}
            onTailscaleServePortInputChange={setTailscaleServePortInput}
            isTailscaleServePortValid={isTailscaleServePortValid}
            pendingTailscaleServeBaseUrl={pendingTailscaleServeBaseUrl}
            onConfirmTailscaleServeSetup={() => void handleConfirmTailscaleServeSetup()}
          />
          <WslBackendConfirmDialog controller={wslBackend} />
        </>
      ) : (
        <SettingsSection title="This environment">
          <SettingsRow
            title="Administrative access"
            description="Pairing links and client-session management require the access:write scope for this backend."
          />
          {primaryEnvironment ? (
            <SettingsRow
              title="Remote control"
              description="Request a live view of this computer. Someone at the host must approve before its screen is shared."
              control={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setRemoteControlTarget(primaryEnvironment)}
                >
                  <MonitorUpIcon className="size-4" />
                  Control this computer
                </Button>
              }
            />
          ) : null}
        </SettingsSection>
      )}

      <HostApprovalSettingsSection />

      <RemoteEnvironmentsSection
        canManageLocalBackend={canManageLocalBackend}
        savedEnvironments={savedEnvironments}
        onRemoteControl={setRemoteControlTarget}
      />

      {remoteControlTarget ? (
        <RemoteControlViewerDialog
          environmentId={remoteControlTarget.environmentId}
          environmentLabel={remoteControlTarget.label}
          open
          onOpenChange={(open) => {
            if (!open) setRemoteControlTarget(null);
          }}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
