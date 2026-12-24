import { useAtomValue } from "@effect/atom-react";
import type { DesktopLaunchAtStartupState } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { APP_VERSION, HOSTED_APP_CHANNEL, HOSTED_APP_CHANNEL_LABEL } from "../../../branding";
import {
  buildHostedChannelSelectionUrl,
  configuredHostedAppUrl,
  type HostedAppChannel,
} from "../../../hostedPairing";
import {
  desktopLaunchAtStartupStateAtom,
  refreshDesktopLaunchAtStartupState,
} from "../../../state/desktopLaunchAtStartup";
import { AppUpdateSettingsRow } from "../../appUpdate/AppUpdateControls";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Switch } from "../../ui/switch";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";

export function AboutVersionTitle() {
  return (
    <span className="inline-flex items-baseline gap-2">
      <span>Version</span>
      <code className="text-caption font-medium text-muted-foreground">{APP_VERSION}</code>
    </span>
  );
}

export function AboutVersionSection() {
  const hasDesktopBridge = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const selectedHostedAppChannel =
    hasDesktopBridge || !configuredHostedAppUrl() ? null : HOSTED_APP_CHANNEL;

  return (
    <>
      <SettingsRow
        title={<AboutVersionTitle />}
        description="Current version of the application."
      />
      {hasDesktopBridge ? <AppUpdateSettingsRow /> : null}
      {selectedHostedAppChannel ? (
        <SettingsRow
          title="Update track"
          description="Switches the hosted app release channel."
          control={
            <Select
              value={selectedHostedAppChannel}
              onValueChange={(value) => {
                if (value === selectedHostedAppChannel) return;
                const url = buildHostedChannelSelectionUrl({ channel: value as HostedAppChannel });
                if (url) window.location.assign(url);
              }}
            >
              <SelectTrigger className="w-full sm:w-40" aria-label="Update track">
                <SelectValue>{HOSTED_APP_CHANNEL_LABEL}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value="latest">
                  Latest
                </SelectItem>
                <SelectItem hideIndicator value="nightly">
                  Nightly
                </SelectItem>
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
    </>
  );
}

export function DesktopLaunchAtStartupSection() {
  const launchStateResult = useAtomValue(desktopLaunchAtStartupStateAtom);
  const [updating, setUpdating] = useState(false);
  const [latestState, setLatestState] = useState<DesktopLaunchAtStartupState | null>(null);

  useEffect(() => {
    const handleFocus = () => {
      refreshDesktopLaunchAtStartupState();
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  const loadedState = launchStateResult._tag === "Success" ? launchStateResult.value : null;
  const state = latestState ?? loadedState;

  useEffect(() => {
    if (loadedState) {
      setLatestState(loadedState);
    }
  }, [loadedState]);

  if (state?.unavailableReason === "unsupported-platform") {
    return null;
  }

  const isLoading = state === null && launchStateResult.waiting;
  const isDisabled = updating || isLoading || (state !== null && !state.supported);
  const checked = state?.enabled === true;

  let description = "Automatically start Solla Code when you sign in to this computer.";
  if (state && !state.supported && state.unavailableReason === "packaged-only") {
    description =
      "Available in the installed Solla Code desktop app (disabled in development builds).";
  } else if (state?.disabledBySystem) {
    description =
      "Blocked by system startup settings (Windows Startup Apps or macOS Login Items). Turn this on to re-enable it, or approve Solla Code in your system settings.";
  }

  const handleToggle = async (nextEnabled: boolean) => {
    const setLaunchAtStartupEnabled = window.desktopBridge?.setLaunchAtStartupEnabled;
    if (!setLaunchAtStartupEnabled || updating) return;
    setUpdating(true);
    try {
      const updated = await setLaunchAtStartupEnabled(nextEnabled);
      setLatestState(updated);
      refreshDesktopLaunchAtStartupState();
      if (nextEnabled && updated.disabledBySystem) {
        toastManager.add({
          type: "info",
          title: "Approve in system settings",
          description:
            "Solla Code registered for login, but your OS requires approval in Startup Apps / Login Items.",
        });
      }
    } catch (error) {
      refreshDesktopLaunchAtStartupState();
      toastManager.add({
        type: "error",
        title: "Couldn't update launch at startup",
        description:
          error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "The operating system rejected the startup change.",
      });
    } finally {
      setUpdating(false);
    }
  };

  return (
    <SettingsSection title="Desktop">
      <SettingsRow
        id="setting-launch-at-startup"
        title="Launch at startup"
        description={description}
        control={
          <Switch
            checked={checked}
            disabled={isDisabled}
            onCheckedChange={(value) => {
              void handleToggle(Boolean(value));
            }}
            aria-label="Launch Solla Code at startup"
          />
        }
      />
    </SettingsSection>
  );
}
