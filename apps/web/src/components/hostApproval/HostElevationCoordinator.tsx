"use client";
import { useEffect, useRef } from "react";
import type { DesktopHostElevationDetectedPrompt, EnvironmentId } from "@t3tools/contracts";

import { usePrimarySettings } from "../../hooks/useSettings";
import { usePrimaryEnvironment } from "../../state/environments";
import { hostApprovalEnvironment } from "../../state/hostApproval";
import { useAtomCommand } from "../../state/use-atom-command";

const POLL_INTERVAL_MS = 1_500;

/**
 * Desktop-host coordinator for OS elevation prompts (Windows UAC service,
 * macOS SecurityAgent/coreautha detection & keychain unlock) and interactive
 * Solla passkey verification prompts.
 *
 * Completely dormant while both Settings toggles are off.
 */
export function HostElevationCoordinator() {
  const environment = usePrimaryEnvironment();
  const hostElevation = window.desktopBridge?.hostElevation;

  if (!hostElevation || !environment || environment.connection.phase !== "connected") {
    return null;
  }

  return (
    <HostElevationCoordinatorInner
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function HostElevationCoordinatorInner(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const hostElevation = window.desktopBridge!.hostElevation!;
  const settings = usePrimarySettings();
  const remoteElevationEnabled = settings.remoteElevationApproval;
  const passkeyApprovalRequired = settings.passkeyApprovalRequired;

  const requestApproval = useAtomCommand(hostApprovalEnvironment.request, {
    label: "host approval request",
    reportFailure: false,
  });
  const cancelApproval = useAtomCommand(hostApprovalEnvironment.cancel, {
    label: "cancel host approval",
    reportFailure: false,
  });

  // Keep Electron's passkey gate synced with the server setting.
  useEffect(() => {
    void hostElevation.setPasskeyApprovalRequired(passkeyApprovalRequired).catch(() => undefined);
    return () => {
      void hostElevation.setPasskeyApprovalRequired(false).catch(() => undefined);
    };
  }, [hostElevation, passkeyApprovalRequired]);

  // Forward interactive preview passkey verification prompts to the server broker
  // so any connected client (web, desktop, mobile) can approve or deny them.
  useEffect(() => {
    if (!passkeyApprovalRequired) return;
    return hostElevation.onPasskeyVerificationRequested((request) => {
      void (async () => {
        try {
          const actionLabel =
            request.operation === "create" ? "create a passkey" : "sign in with a passkey";
          const outcome = await requestApproval({
            environmentId,
            input: {
              requestId: request.requestId,
              kind: "passkey-verification",
              inputMode: "confirm",
              title: "Passkey verification",
              message: request.accountName
                ? `Approve ${actionLabel} for ${request.accountName} on ${request.rpId}?`
                : `Approve ${actionLabel} on ${request.rpId}?`,
              appName: request.rpId,
              ...(request.accountName ? { publisher: request.accountName } : {}),
            },
          });
          const approved = outcome._tag === "Success" && outcome.value.decision === "approve";
          await hostElevation.resolvePasskeyVerification(request.requestId, approved);
        } catch {
          await hostElevation
            .resolvePasskeyVerification(request.requestId, false)
            .catch(() => undefined);
        }
      })();
    });
  }, [environmentId, hostElevation, passkeyApprovalRequired, requestApproval]);

  // Poll the local OS elevation surface while remoteElevationApproval is enabled.
  const activePromptRef = useRef<DesktopHostElevationDetectedPrompt | null>(null);
  const handledPromptRef = useRef<string | null>(null);
  const retryDetailRef = useRef<{ readonly promptId: string; readonly message: string } | null>(
    null,
  );

  useEffect(() => {
    if (!remoteElevationEnabled) {
      return;
    }

    let cancelled = false;
    let polling = false;

    const tick = async () => {
      if (cancelled || polling) return;
      polling = true;
      try {
        const detected = await hostElevation.pollPrompt();
        if (cancelled) return;

        const current = activePromptRef.current;
        if (!detected) {
          handledPromptRef.current = null;
          retryDetailRef.current = null;
          if (current) {
            activePromptRef.current = null;
            void cancelApproval({ environmentId, input: { requestId: current.promptId } });
          }
          return;
        }

        if (current && current.promptId === detected.promptId) {
          return;
        }

        if (handledPromptRef.current === detected.promptId) {
          return;
        }
        handledPromptRef.current = null;

        if (current) {
          void cancelApproval({ environmentId, input: { requestId: current.promptId } });
        }

        activePromptRef.current = detected;
        const retryDetail =
          retryDetailRef.current?.promptId === detected.promptId ? retryDetailRef.current : null;
        retryDetailRef.current = null;
        void (async () => {
          try {
            const outcome = await requestApproval({
              environmentId,
              input: {
                requestId: detected.promptId,
                kind: detected.kind,
                inputMode: detected.inputMode,
                deferWhileOpen: true,
                title: detected.title,
                message: retryDetail
                  ? `${retryDetail.message} ${detected.message}`.slice(0, 1_000)
                  : detected.message,
                ...(detected.appName ? { appName: detected.appName } : {}),
                ...(detected.publisher ? { publisher: detected.publisher } : {}),
                ...(detected.commandLine ? { commandLine: detected.commandLine } : {}),
                ...(detected.promptImageBase64
                  ? {
                      promptImageBase64: detected.promptImageBase64,
                      promptImageMimeType: detected.promptImageMimeType ?? "image/jpeg",
                    }
                  : {}),
                ...(detected.canUnlockKeychainFallback !== undefined
                  ? { canUnlockKeychainFallback: detected.canUnlockKeychainFallback }
                  : {}),
                ...(detected.macosPrivacyPrompt ? { macosPrivacyPrompt: true as const } : {}),
                ...(detected.nativeChoices ? { nativeChoices: detected.nativeChoices } : {}),
              },
            });
            if (cancelled || activePromptRef.current !== detected) return;
            handledPromptRef.current = detected.promptId;
            if (outcome._tag === "Success") {
              const resolution = outcome.value;
              if (resolution.decision === "approve" || resolution.decision === "deny") {
                const result = await hostElevation
                  .applyPromptResponse({
                    promptId: detected.promptId,
                    kind: detected.kind,
                    decision: resolution.decision,
                    ...(resolution.secret !== undefined ? { secret: resolution.secret } : {}),
                    ...(resolution.action !== undefined ? { action: resolution.action } : {}),
                    ...(resolution.keychainPreference
                      ? { keychainPreference: resolution.keychainPreference }
                      : {}),
                    ...(resolution.nativeChoice !== undefined
                      ? { nativeChoice: resolution.nativeChoice }
                      : {}),
                  })
                  .catch(() => undefined);
                if (!cancelled && activePromptRef.current === detected) {
                  if (resolution.keychainPreference?.mode === "dismiss" && result?.applied) {
                    handledPromptRef.current = null;
                  } else if (!result?.applied && resolution.action === "unlock-keychain") {
                    handledPromptRef.current = null;
                    retryDetailRef.current = {
                      promptId: detected.promptId,
                      message: result?.detail ?? "Could not unlock the login keychain. Try again.",
                    };
                  } else if (!result?.applied && resolution.nativeChoice !== undefined) {
                    // The dialog is still open: show the card again with what went wrong.
                    handledPromptRef.current = null;
                    retryDetailRef.current = {
                      promptId: detected.promptId,
                      message: result?.detail ?? "Could not press that button. Try again.",
                    };
                  }
                }
              }
            }
          } finally {
            if (activePromptRef.current === detected) {
              activePromptRef.current = null;
            }
          }
        })();
      } catch {
        // Transient native probe error; retry on the next tick.
      } finally {
        polling = false;
      }
    };

    void tick();
    const interval = window.setInterval(() => {
      void tick();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      const active = activePromptRef.current;
      activePromptRef.current = null;
      handledPromptRef.current = null;
      retryDetailRef.current = null;
      void hostElevation.pollPrompt({ enabled: false }).catch(() => undefined);
      if (active) {
        void cancelApproval({ environmentId, input: { requestId: active.promptId } });
      }
    };
  }, [cancelApproval, environmentId, hostElevation, remoteElevationEnabled, requestApproval]);

  return null;
}
