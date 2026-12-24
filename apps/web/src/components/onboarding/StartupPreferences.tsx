import { useAtomValue } from "@effect/atom-react";
import {
  ArrowRightIcon,
  BellIcon,
  BotIcon,
  CheckIcon,
  GaugeIcon,
  LayersIcon,
  MicIcon,
  MonitorIcon,
  MoonIcon,
  SunIcon,
  Volume2Icon,
} from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";

import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { useTheme } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { primaryServerProvidersAtom } from "../../state/server";
import { useUiStateStore } from "../../uiStateStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  deriveProviderSetupOptions,
  formatSharedModeProviderNames,
  resolveSharedModeEligibleProviders,
} from "./providerSetup.logic";

const THEME_OPTIONS = [
  { value: "system", label: "Auto", Icon: MonitorIcon },
  { value: "solla-light", label: "Light", Icon: SunIcon },
  { value: "solla-dark", label: "Dark", Icon: MoonIcon },
] as const;

function PreferenceRow({
  icon,
  title,
  description,
  checked,
  onCheckedChange,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly description: ReactNode;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <li>
      <label
        htmlFor={id}
        className="flex min-h-14 cursor-pointer items-center gap-3.5 px-4 py-3 transition-colors hover:bg-muted/35"
      >
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/45 text-muted-foreground"
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-foreground">{title}</span>
          <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
            {description}
          </span>
        </span>
        <Switch id={id} checked={checked} onCheckedChange={(next) => onCheckedChange(next)} />
      </label>
    </li>
  );
}

/**
 * What someone wants in the app, on one screen. Each control writes the real
 * setting the moment it changes, so there is nothing to save and nothing lost by
 * skipping. Everything here also lives in Settings.
 */
export function StartupPreferences({
  onContinue,
  onSkip,
}: {
  readonly onContinue: () => void;
  readonly onSkip: () => void;
}) {
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const { choice, setChoice } = useTheme();
  const showUsageBar = useUiStateStore((state) => state.showProviderUsageBar);
  const setShowUsageBar = useUiStateStore((state) => state.setShowProviderUsageBar);
  const [savingChatMode, setSavingChatMode] = useState(false);
  const [chatModeError, setChatModeError] = useState(false);

  const eligibleSharedProviders = useMemo(() => {
    const options = deriveProviderSetupOptions({ settings, providers });
    return resolveSharedModeEligibleProviders(options);
  }, [providers, settings]);
  const sharedModeNames = formatSharedModeProviderNames(eligibleSharedProviders);
  const sharedModeEnabled = settings.chatMode === "shared-backend";

  const setSharedMode = async (enabled: boolean) => {
    const targetMode = enabled ? "shared-backend" : "standard";
    if (savingChatMode || settings.chatMode === targetMode) return;
    setChatModeError(false);
    setSavingChatMode(true);
    try {
      const saved = await updateSettings({ chatMode: targetMode });
      if (saved === false) setChatModeError(true);
    } catch {
      setChatModeError(true);
    } finally {
      setSavingChatMode(false);
    }
  };

  // The browser asks first. A refusal leaves the switch off, as Settings does.
  const setAgentAlerts = async (enabled: boolean) => {
    if (!enabled) {
      updateSettings({ agentDesktopNotificationsEnabled: false });
      return;
    }
    const permission =
      Notification.permission === "default"
        ? await Notification.requestPermission()
        : Notification.permission;
    if (permission === "granted") updateSettings({ agentDesktopNotificationsEnabled: true });
  };

  return (
    <div
      className="mx-auto flex min-h-full w-full max-w-xl flex-1 flex-col px-5 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:justify-center sm:px-8 sm:py-10"
      data-testid="startup-preferences"
    >
      {/* Up here as in the tour, never under the spot where the tour's Back sits:
          a double tap there must not end setup. */}
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center rounded-full border border-border/70 bg-muted/50 px-2.5 py-0.5 text-caption font-medium tracking-wide text-muted-foreground">
          Workspace preferences
        </span>
        <Button variant="ghost" size="sm" onClick={onSkip}>
          Skip
        </Button>
      </div>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
        Make it yours
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground sm:text-[15px]">
        Pick your theme and workflow defaults. Every choice saves immediately and can be changed
        anytime in Settings.
      </p>

      <div role="radiogroup" aria-label="Theme" className="mt-6 grid grid-cols-3 gap-2.5">
        {THEME_OPTIONS.map(({ value, label, Icon }) => {
          const selected = choice === value;
          return (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setChoice(value)}
              className={cn(
                "relative flex h-15 flex-col items-center justify-center gap-1 rounded-xl border text-xs font-medium transition-[border-color,background-color,color,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm",
                selected
                  ? "border-gold-500/80 bg-gold-500/12 text-foreground shadow-2xs ring-1 ring-gold-500/25"
                  : "border-border/80 bg-card/50 text-muted-foreground hover:border-border hover:bg-card hover:text-foreground",
              )}
            >
              <Icon
                aria-hidden
                className={cn("size-4", selected && "text-gold-600 dark:text-gold-400")}
              />
              <span>{label}</span>
              {selected ? (
                <span
                  aria-hidden
                  className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full bg-gold-500 text-black"
                >
                  <CheckIcon className="size-2.5 stroke-[2.5]" />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {eligibleSharedProviders.length > 0 ? (
        <section
          aria-label="Shared Mode"
          data-testid="onboarding-shared-mode-card"
          className={cn(
            "mt-5 rounded-2xl border p-4 shadow-2xs transition-colors",
            sharedModeEnabled
              ? "border-gold-500/55 bg-gold-500/[0.08]"
              : "border-border/85 bg-card/70",
          )}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-lg border",
                  sharedModeEnabled
                    ? "border-gold-500/45 bg-gold-500/15 text-gold-700 dark:text-gold-300"
                    : "border-border/70 bg-muted/60 text-foreground/80",
                )}
              >
                <LayersIcon className="size-4" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <h2 className="text-sm font-semibold text-foreground">Shared Mode</h2>
                  <Badge variant={sharedModeEnabled ? "warning" : "secondary"} size="sm">
                    {sharedModeEnabled ? "On" : `Ready with ${sharedModeNames}`}
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  Coordinate concurrent chats and Vibe work through one shared {sharedModeNames}{" "}
                  session so context stays in sync without starting separate backends.
                </p>
              </div>
            </div>
          </div>

          <div
            role="radiogroup"
            aria-label="Choose chat session mode"
            className="mt-3.5 grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!sharedModeEnabled}
              disabled={savingChatMode}
              data-testid="onboarding-shared-mode-off"
              onClick={() => void setSharedMode(false)}
              className={cn(
                "flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                !sharedModeEnabled
                  ? "border-foreground/35 bg-background text-foreground shadow-2xs"
                  : "border-border/75 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              <span className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-foreground">
                Keep off (Standard)
                {!sharedModeEnabled ? (
                  <CheckIcon aria-hidden className="size-3.5 shrink-0 text-foreground" />
                ) : null}
              </span>
              <span className="text-caption leading-snug text-muted-foreground">
                Each chat runs in its own separate session.
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={sharedModeEnabled}
              disabled={savingChatMode}
              data-testid="onboarding-shared-mode-on"
              onClick={() => void setSharedMode(true)}
              className={cn(
                "flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                sharedModeEnabled
                  ? "border-gold-500/75 bg-background text-foreground shadow-2xs ring-1 ring-gold-500/25"
                  : "border-border/75 bg-background/50 text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              <span className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-foreground">
                Enable Shared Mode
                {sharedModeEnabled ? (
                  <CheckIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400"
                  />
                ) : null}
              </span>
              <span className="text-caption leading-snug text-muted-foreground">
                One live session shares context across concurrent chats.
              </span>
            </button>
          </div>

          <p className="mt-2.5 text-caption leading-relaxed text-muted-foreground">
            In Shared Mode, the agent has full access to files your user account can reach. Change
            this anytime in Settings → Shared Backend.
          </p>
          {chatModeError ? (
            <p role="alert" className="mt-2 text-xs font-medium text-destructive">
              Could not save Shared Mode right now. Check your connection and try again.
            </p>
          ) : null}
        </section>
      ) : null}

      <ul className="mt-5 divide-y divide-border/75 overflow-hidden rounded-2xl border border-border/80 bg-card/60 shadow-2xs">
        <PreferenceRow
          icon={<BotIcon className="size-4" />}
          title="Agents"
          description="Scheduled AI helpers for repeat tasks."
          checked={settings.agentStackEnabled}
          onCheckedChange={(checked) => updateSettings({ agentStackEnabled: checked })}
        />
        <PreferenceRow
          icon={<MicIcon className="size-4" />}
          title="Voice assistant"
          description="Talk to Solla Code hands-free. Finish setup in Settings."
          checked={settings.orchestrator.enabled}
          onCheckedChange={(checked) => updateSettings({ orchestrator: { enabled: checked } })}
        />
        <PreferenceRow
          icon={<GaugeIcon className="size-4" />}
          title="Usage bar"
          description="Track remaining capacity across your connected plans."
          checked={showUsageBar}
          onCheckedChange={setShowUsageBar}
        />
        {typeof Notification === "undefined" ? null : (
          <PreferenceRow
            icon={<BellIcon className="size-4" />}
            title="Agent alerts"
            description="Get notified when a build or review needs your input."
            checked={settings.agentDesktopNotificationsEnabled}
            onCheckedChange={(checked) => void setAgentAlerts(checked)}
          />
        )}
        <PreferenceRow
          icon={<Volume2Icon className="size-4" />}
          title="Sounds"
          description="Subtle audio cues for voice and completed runs."
          checked={settings.soundCues}
          onCheckedChange={(checked) => updateSettings({ soundCues: checked })}
        />
      </ul>

      <div className="mt-auto flex items-center gap-2 pt-6 sm:mt-6">
        <Button size="lg" className="ms-auto min-w-36 max-sm:flex-1" onClick={onContinue}>
          Take the quick tour
          <ArrowRightIcon aria-hidden className="size-4" />
        </Button>
      </div>
    </div>
  );
}
