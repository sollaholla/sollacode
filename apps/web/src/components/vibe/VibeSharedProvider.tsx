import {
  sharedProviderChoices,
  sharedProviderDisplay,
} from "@t3tools/client-runtime/state/provider-capacity";
import type { ModelSelection, ServerProvider, UnifiedSettings } from "@t3tools/contracts";
import { ChevronDownIcon } from "lucide-react";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

/** Board assignments survive a return to Standard mode. Resolve the route only for display. */
export function vibeSharedRoute(
  settings: UnifiedSettings | undefined,
  providers: readonly ServerProvider[],
  assigned: ModelSelection,
) {
  if (settings?.chatMode !== "shared-backend") return undefined;
  return sharedProviderDisplay(settings, providers, assigned.instanceId);
}

export function VibeSharedProvider({
  settings,
  providers,
  assigned,
  label,
  disabled,
  off,
  onSelect,
}: {
  settings: UnifiedSettings;
  providers: readonly ServerProvider[];
  assigned: ModelSelection;
  label: string;
  disabled?: boolean;
  off?: boolean;
  onSelect: (next: ModelSelection) => void;
}) {
  const route = vibeSharedRoute(settings, providers, assigned);
  const options = route
    ? [route, ...route.alternatives]
    : sharedProviderChoices(settings, providers);
  const noEligibleChoice =
    options.length === 0 ||
    (route !== undefined && !route.available && route.alternatives.length === 0);
  const isDisabled = Boolean(disabled || noEligibleChoice);
  const placeholder = off ? "Off" : options.length ? "Choose provider" : "No providers available";
  return (
    <div
      className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
      data-slot="vibe-shared-provider"
    >
      <label
        data-disabled={isDisabled ? "" : undefined}
        className={`relative flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border/80 bg-background/80 px-2 text-xs font-medium focus-within:ring-2 focus-within:ring-ring ${
          isDisabled
            ? "cursor-default text-muted-foreground opacity-60"
            : "cursor-pointer hover:bg-accent"
        }`}
      >
        {!off && route && (
          <ProviderInstanceIcon
            driverKind={route.driver}
            displayName={route.title}
            iconClassName="size-3.5"
          />
        )}
        <span className="truncate">{!off && route ? route.title : placeholder}</span>
        <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        <select
          aria-label={label + " provider"}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
          value={!off && route ? route.driver : ""}
          disabled={isDisabled}
          onChange={(event) => {
            const choice = options.find((option) => option.driver === event.currentTarget.value);
            if (choice) onSelect(choice.selection);
          }}
        >
          {(off || !route) && (
            <option disabled value="">
              {placeholder}
            </option>
          )}
          {options.map((option) => (
            <option key={option.driver} value={option.driver}>
              {option.title}
            </option>
          ))}
        </select>
      </label>
      {!off && route && (
        <div className="min-w-0 flex-1 basis-32 text-xs leading-4">
          <div className="truncate text-foreground" title={route.model}>
            {route.model}
          </div>
          <div className="truncate text-caption text-muted-foreground" title={route.account}>
            {route.account}
          </div>
        </div>
      )}
    </div>
  );
}
