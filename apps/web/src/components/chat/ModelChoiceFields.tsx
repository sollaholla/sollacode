import { ProviderDriverKind } from "@t3tools/contracts";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { ExternalProviderIcon } from "../Icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { PROVIDER_ICON_BY_PROVIDER } from "./providerIconUtils";
import type { ThreadPauseDraftView } from "./threadPauseChoices";

function ProviderMark(props: { readonly driver: string; readonly className?: string }) {
  const Icon =
    PROVIDER_ICON_BY_PROVIDER[ProviderDriverKind.make(props.driver)] ?? ExternalProviderIcon;
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", props.className)} />;
}

function UsageLeft(props: { readonly percentLeft: number | null; readonly showUnknown: boolean }) {
  if (props.percentLeft === null) {
    return props.showUnknown ? (
      <span className="shrink-0 text-xs text-muted-foreground">Usage unknown</span>
    ) : null;
  }
  return (
    <span
      className={cn(
        "shrink-0 text-xs tabular-nums",
        props.percentLeft === 0 ? "text-destructive-foreground" : "text-muted-foreground",
      )}
    >
      {props.percentLeft === 0 ? "Out of usage" : `${props.percentLeft}% left`}
    </span>
  );
}

/**
 * One staged choice: a small caption over the current value. A changed field is
 * marked so the person can see what will change before anything does.
 */
function ChoiceField(props: {
  readonly caption: string;
  readonly changed: boolean;
  readonly disabled: boolean;
  readonly className?: string;
  readonly children: ReactNode;
  readonly menu: ReactNode;
}) {
  return (
    <Menu>
      <MenuTrigger
        disabled={props.disabled}
        className={cn(
          "group/field flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-0.5 rounded-xl border bg-background/60 px-3 py-1.5 text-start transition-colors",
          "hover:border-border hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          "disabled:pointer-events-none disabled:opacity-60 data-[popup-open]:border-border data-[popup-open]:bg-accent/40",
          props.changed ? "border-gold-500/55" : "border-border/70",
          props.className,
        )}
      >
        <span className="flex w-full items-center gap-1.5 text-caption leading-none text-muted-foreground">
          {props.caption}
          {props.changed ? (
            <span className="text-gold-700 dark:text-gold-400">· changed</span>
          ) : null}
        </span>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-sm leading-tight text-foreground">
          {props.children}
          <ChevronDownIcon
            aria-hidden
            className="ms-auto size-3.5 shrink-0 opacity-60 transition-transform group-data-[popup-open]/field:rotate-180"
          />
        </span>
      </MenuTrigger>
      {props.menu}
    </Menu>
  );
}

/**
 * Account, model and effort side by side, each with what is known to be left. The pickers only
 * stage a choice; the button beside them applies it.
 */
export function ModelChoiceFields(props: {
  /** Names the group for screen readers. */
  readonly label: string;
  readonly draft: ThreadPauseDraftView;
  readonly disabled: boolean;
  readonly menuSide: "top" | "bottom";
  /** Says so where a provider does not tell what is left, so it never passes for a full one. */
  readonly showUnknownUsage?: boolean;
  readonly className?: string;
  readonly onStageProvider: (instanceId: string) => void;
  readonly onStageModel: (model: string) => void;
  readonly onStageEffort: (effort: string) => void;
  /** Signs the provider that stopped in to a different account. */
  readonly onSignInAnother?: (() => void) | undefined;
}) {
  const { draft } = props;
  const showUnknown = props.showUnknownUsage === true;
  return (
    <div
      className={cn(
        "grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,1.25fr)_minmax(0,0.9fr)]",
        props.className,
      )}
      role="group"
      aria-label={props.label}
    >
      <ChoiceField
        caption="Provider"
        changed={draft.changed.provider}
        disabled={props.disabled || draft.providers.length === 0}
        className="col-span-2 sm:col-span-1"
        menu={
          <MenuPopup align="start" side={props.menuSide} className="max-h-80 min-w-64">
            <MenuGroup>
              <MenuGroupLabel>Provider and account</MenuGroupLabel>
              {draft.providers.map((provider) => (
                <MenuItem
                  key={provider.instanceId}
                  onClick={() => props.onStageProvider(provider.instanceId)}
                >
                  <ProviderMark driver={provider.driver} />
                  <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                  {provider.paused ? (
                    <span className="shrink-0 text-xs text-muted-foreground">Paused</span>
                  ) : (
                    <UsageLeft percentLeft={provider.percentLeft} showUnknown={showUnknown} />
                  )}
                  <CheckIcon
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0",
                      provider.instanceId === draft.provider?.instanceId
                        ? "opacity-100"
                        : "opacity-0",
                    )}
                  />
                </MenuItem>
              ))}
            </MenuGroup>
            {props.onSignInAnother ? (
              <>
                <MenuSeparator />
                <MenuItem onClick={props.onSignInAnother}>Sign in to another account…</MenuItem>
              </>
            ) : null}
          </MenuPopup>
        }
      >
        {draft.provider ? (
          <>
            <ProviderMark driver={draft.provider.driver} />
            <span className="min-w-0 truncate">{draft.provider.label}</span>
          </>
        ) : (
          <span className="text-muted-foreground">Choose a provider</span>
        )}
      </ChoiceField>

      <ChoiceField
        caption="Model"
        changed={draft.changed.model}
        disabled={props.disabled || draft.models.length === 0}
        menu={
          <MenuPopup align="start" side={props.menuSide} className="max-h-80 min-w-60">
            {draft.models.map((model) => (
              <MenuItem
                key={model.model}
                disabled={model.spent && model.model !== draft.model?.model}
                onClick={() => props.onStageModel(model.model)}
              >
                <span className="min-w-0 flex-1 truncate">{model.name}</span>
                <UsageLeft percentLeft={model.percentLeft} showUnknown={showUnknown} />
                <CheckIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0",
                    model.model === draft.model?.model ? "opacity-100" : "opacity-0",
                  )}
                />
              </MenuItem>
            ))}
          </MenuPopup>
        }
      >
        <span className="min-w-0 truncate">{draft.model?.name ?? "Choose a model"}</span>
        {draft.model && draft.model.percentLeft !== null ? (
          <span
            className={cn(
              "shrink-0 text-xs tabular-nums",
              draft.model.percentLeft === 0
                ? "text-destructive-foreground"
                : "text-muted-foreground",
            )}
          >
            {draft.model.percentLeft}%
          </span>
        ) : null}
      </ChoiceField>

      <ChoiceField
        caption="Effort"
        changed={draft.changed.effort}
        disabled={props.disabled || draft.efforts.length === 0}
        menu={
          <MenuPopup align="end" side={props.menuSide} className="min-w-40">
            {draft.efforts.map((effort) => (
              <MenuItem key={effort.id} onClick={() => props.onStageEffort(effort.id)}>
                <span className="flex-1">{effort.label}</span>
                <CheckIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0",
                    effort.id === draft.effort?.id ? "opacity-100" : "opacity-0",
                  )}
                />
              </MenuItem>
            ))}
          </MenuPopup>
        }
      >
        <span className="min-w-0 truncate">
          {draft.efforts.length === 0 ? "Default" : (draft.effort?.label ?? "Default")}
        </span>
      </ChoiceField>
    </div>
  );
}
