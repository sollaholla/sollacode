"use client";
import type { DesktopHostElevationStatus } from "@t3tools/contracts";
import { ShieldCheckIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Settings → Connections: per-host opt-in controls for remote Windows UAC
 * approval, macOS sudo/Xcode keychain unlock prompts, and interactive passkey
 * confirmation across connected devices.
 */
export function HostApprovalSettingsSection() {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const hostElevationBridge = window.desktopBridge?.hostElevation;

  const [status, setStatus] = useState<DesktopHostElevationStatus | null>(null);
  const [serviceBusy, setServiceBusy] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!hostElevationBridge) return;
    try {
      setStatus(await hostElevationBridge.getStatus());
    } catch {
      // Ignore probe error; Settings toggles still work across clients.
    }
  }, [hostElevationBridge]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const handleWindowsServiceAction = async (action: "install" | "uninstall") => {
    if (!hostElevationBridge || serviceBusy) return;
    setServiceBusy(true);
    try {
      const next =
        action === "install"
          ? await hostElevationBridge.installWindowsService()
          : await hostElevationBridge.uninstallWindowsService();
      setStatus(next);
    } finally {
      setServiceBusy(false);
    }
  };

  return (
    <SettingsSection
      id="setting-host-approvals"
      title="Remote elevation & verification"
      icon={<ShieldCheckIcon className="size-5" />}
    >
      <SettingsRow
        title="Remote elevation & verification approvals"
        description="Show an interactive Approve / Password / PIN card across your connected Solla devices (desktop, web, and phone) for privileged prompts on this computer: Windows UAC dialogs (with the optional Windows service below), macOS sudo in Solla terminals, and macOS login keychain unlocks for Xcode code signing. Touch ID itself always remains local to the Mac."
        control={
          <Switch
            checked={settings.remoteElevationApproval}
            onCheckedChange={(checked) =>
              updateSettings({ remoteElevationApproval: Boolean(checked) })
            }
            aria-label="Remote elevation and verification approvals"
          />
        }
      />

      <SettingsRow
        title="Ask before using Solla passkeys"
        description="Pause and show a user-driven Approve / Deny verification card on your connected devices whenever a site uses a passkey held by Solla's browser vault instead of signing in automatically."
        control={
          <Switch
            checked={settings.passkeyApprovalRequired}
            onCheckedChange={(checked) =>
              updateSettings({ passkeyApprovalRequired: Boolean(checked) })
            }
            aria-label="Ask before using Solla passkeys"
          />
        }
      />

      {status?.platform === "win32" ? (
        <SettingsRow
          title="Windows UAC elevation service"
          description={
            status.windowsServiceState === "running"
              ? "SollaElevationService is installed and running as LocalSystem. Remote Control can click and type into elevated apps, Windows Security passkey dialogs, and UAC secure-desktop prompts, and UAC prompts also appear as interactive cards when enabled above."
              : (status.windowsServiceDetail ??
                "Install the optional LocalSystem service once on this PC (requires one local UAC confirmation) so Remote Control can interact with Windows Security passkey dialogs, elevated apps, and UAC secure-desktop prompts.")
          }
          control={
            status.windowsServiceState === "running" || status.windowsServiceState === "stopped" ? (
              <div className="flex items-center gap-2">
                {status.windowsServiceState === "stopped" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={serviceBusy}
                    onClick={() => void handleWindowsServiceAction("install")}
                  >
                    Reinstall / Start
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={serviceBusy}
                  onClick={() => void handleWindowsServiceAction("uninstall")}
                >
                  {serviceBusy ? "Working…" : "Uninstall service"}
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={serviceBusy}
                onClick={() => void handleWindowsServiceAction("install")}
              >
                {serviceBusy ? "Installing…" : "Install Windows UAC service"}
              </Button>
            )
          }
        />
      ) : null}
    </SettingsSection>
  );
}
