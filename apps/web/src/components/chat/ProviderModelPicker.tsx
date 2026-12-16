import {
  isSharedBackendChatMode,
  selectInstanceSharedBackendSummary,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import { formatSharedBackendTriggerBadge } from "../../lib/sharedBackendPresentation";
import { Badge } from "../ui/badge";
import { type SharedBackendModelPickerConfig } from "./SharedBackendModelPickerView";
import type { RequestProviderAccountAction } from "./providerAccountActions";
import {
  type EnvironmentId,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { memo, useEffect, useMemo, useState } from "react";
import { CircleAlertIcon, XIcon } from "lucide-react";
import type { VariantProps } from "class-variance-authority";
import { buttonVariants } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { ModelPickerContent } from "./ModelPickerContent";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  ModelEsque,
  getTriggerDisplayModelLabel,
  getTriggerDisplayModelName,
} from "./providerIconUtils";
import {
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { ComposerControl, ComposerControlChevron } from "./ComposerControl";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "../ui/dialog";
import { shouldUseFullScreenModelPicker } from "./modelPickerPresentation";

/**
 * Whether the composer should mount the interactive model picker instead of a
 * dead disabled indicator.
 *
 * When the thread's persisted provider instance is unknown or unavailable on
 * this environment, the user still needs the picker to switch to any other
 * compatible provider that is configured here. Only when zero compatible
 * providers exist to pick from should the control fall back to disabled.
 */
export function canOpenModelPickerForSelection(input: {
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeProviderAvailable: boolean;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey?: string | null;
}): boolean {
  if (input.activeProviderAvailable) {
    return true;
  }
  return input.instanceEntries.some(
    (entry) =>
      isProviderInstancePickerVisible(entry) &&
      entry.instanceId !== input.activeInstanceId &&
      (input.lockedProvider === null || entry.driverKind === input.lockedProvider) &&
      (!input.lockedContinuationGroupKey ||
        entry.continuationGroupKey === input.lockedContinuationGroupKey),
  );
}

export const ProviderModelPicker = memo(function ProviderModelPicker(props: {
  /** Where the usage readings shown above each account's models were recorded. */
  environmentId?: EnvironmentId | undefined;
  /** Opens the provider's account screen from the picker's empty-pane notice. */
  onManageModelRestrictions?: () => void;
  onSwitchProviderAccount?: RequestProviderAccountAction | undefined;
  /**
   * The instance currently selected in the composer. Drives the trigger
   * icon, label and the default-highlighted combobox row.
   */
  activeInstanceId: ProviderInstanceId;
  model: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /** Instance entries rendered in the sidebar + used to resolve display name. */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  activeProviderIconClassName?: string;
  compact?: boolean;
  iconOnly?: boolean;
  disabled?: boolean;
  terminalOpen?: boolean;
  open?: boolean;
  triggerVariant?: VariantProps<typeof buttonVariants>["variant"];
  triggerClassName?: string;
  triggerAriaLabel?: string;
  /** Label shown on the trigger when `activeInstanceId` is unknown or unavailable. */
  unavailableLabel?: string;
  /** Optional muted trigger label shown when no model is explicitly selected (e.g., an optional role). */
  placeholderLabel?: string;
  onOpenChange?: (open: boolean) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  /** Opt-in Shared Backend configuration for chat composers; omitted for non-chat pickers. */
  sharedBackend?: SharedBackendModelPickerConfig | undefined;
}) {
  const [uncontrolledIsMenuOpen, setUncontrolledIsMenuOpen] = useState(false);
  const isMenuOpen = props.open ?? uncontrolledIsMenuOpen;
  const isPhonePortrait = useMediaQuery(
    "(max-width: 639px) and (orientation: portrait) and (pointer: coarse)",
  );
  const useFullScreenModal = shouldUseFullScreenModelPicker({ isPhonePortrait });

  // Resolve the active instance entry by exact routing key. The composer
  // resolves fallbacks before rendering this component; if the selected
  // instance disappears, do not infer a replacement from its driver kind.
  const activeEntry = useMemo(() => {
    return (
      props.instanceEntries.find((entry) => entry.instanceId === props.activeInstanceId) ?? null
    );
  }, [props.activeInstanceId, props.instanceEntries]);

  const activeInstanceId = props.activeInstanceId;
  const isPlaceholder = Boolean(props.placeholderLabel);
  const isActiveProviderUnavailable =
    !isPlaceholder && (activeEntry === null || !activeEntry.enabled || !activeEntry.isAvailable);
  const unavailableTriggerLabel =
    props.unavailableLabel ??
    (activeEntry ? `${activeEntry.displayName} unavailable` : "Provider unavailable");
  const sharedBackendActive = Boolean(
    props.sharedBackend && isSharedBackendChatMode(props.sharedBackend.settings),
  );
  const sharedBackendSummary = useMemo(() => {
    if (!sharedBackendActive || !props.sharedBackend || !activeEntry || isPlaceholder) {
      return null;
    }
    return selectInstanceSharedBackendSummary(
      props.sharedBackend.snapshot,
      props.sharedBackend.settings,
      activeEntry.snapshot,
    );
  }, [activeEntry, isPlaceholder, props.sharedBackend, sharedBackendActive]);
  const sharedBackendTriggerBadge = sharedBackendSummary
    ? formatSharedBackendTriggerBadge(sharedBackendSummary)
    : null;
  const effectiveModelSlug =
    sharedBackendSummary?.supported && sharedBackendSummary.modelSelection
      ? sharedBackendSummary.modelSelection.model
      : props.model;
  const selectedInstanceOptions = props.modelOptionsByInstance.get(activeInstanceId) ?? [];
  // If the current slug belongs to a different instance (for example after
  // a provider switch or disable), prefer the active instance's first
  // option so the trigger icon and label stay in sync instead of showing
  // a stale foreign slug.
  const selectedModel =
    selectedInstanceOptions.find((option) => option.slug === effectiveModelSlug) ??
    selectedInstanceOptions[0];
  const triggerTitle = isPlaceholder
    ? props.placeholderLabel!
    : isActiveProviderUnavailable
      ? unavailableTriggerLabel
      : selectedModel
        ? getTriggerDisplayModelName(selectedModel)
        : effectiveModelSlug;
  const triggerLabel = isPlaceholder
    ? props.placeholderLabel!
    : isActiveProviderUnavailable
      ? unavailableTriggerLabel
      : selectedModel
        ? getTriggerDisplayModelLabel(selectedModel)
        : effectiveModelSlug;
  const fullTriggerLabel = sharedBackendTriggerBadge
    ? `${triggerLabel} (${sharedBackendTriggerBadge})`
    : triggerLabel;
  const duplicateDriverCount = props.instanceEntries.filter(
    (entry) => activeEntry !== null && entry.driverKind === activeEntry.driverKind,
  ).length;
  const showInstanceBadge = Boolean(activeEntry?.accentColor) || duplicateDriverCount > 1;

  const setIsMenuOpen = (open: boolean) => {
    if (open && useFullScreenModal && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    props.onOpenChange?.(open);
    if (props.open === undefined) {
      setUncontrolledIsMenuOpen(open);
    }
  };

  useEffect(() => {
    // The portrait Dialog owns its modal scroll lock. Applying the popover
    // lock as well can snapshot an already-hidden body and restore that stale
    // value after close.
    if (!isMenuOpen || useFullScreenModal) {
      return;
    }

    const { documentElement, body } = document;
    const previousDocumentOverscrollBehavior = documentElement.style.overscrollBehavior;
    const previousBodyOverflow = body.style.overflow;
    const previousBodyPaddingRight = body.style.paddingRight;
    const scrollbarWidth = window.innerWidth - documentElement.clientWidth;

    documentElement.style.overscrollBehavior = "contain";
    body.style.overflow = "hidden";
    if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }

    const shouldAllowOverlayScroll = (target: EventTarget | null) => {
      return target instanceof Element && target.closest("[data-model-picker-content]");
    };
    const preventBackgroundWheel = (event: WheelEvent) => {
      if (shouldAllowOverlayScroll(event.target)) {
        return;
      }
      event.preventDefault();
    };
    const preventBackgroundTouchMove = (event: TouchEvent) => {
      if (shouldAllowOverlayScroll(event.target)) {
        return;
      }
      event.preventDefault();
    };

    document.addEventListener("wheel", preventBackgroundWheel, { capture: true, passive: false });
    document.addEventListener("touchmove", preventBackgroundTouchMove, {
      capture: true,
      passive: false,
    });

    return () => {
      document.removeEventListener("wheel", preventBackgroundWheel, { capture: true });
      document.removeEventListener("touchmove", preventBackgroundTouchMove, { capture: true });
      documentElement.style.overscrollBehavior = previousDocumentOverscrollBehavior;
      body.style.overflow = previousBodyOverflow;
      body.style.paddingRight = previousBodyPaddingRight;
    };
  }, [isMenuOpen, useFullScreenModal]);

  const handleInstanceModelChange = (instanceId: ProviderInstanceId, model: string) => {
    if (props.disabled || props.getModelDisabledReason?.(instanceId, model)) return;
    props.onInstanceModelChange(instanceId, model);
    setIsMenuOpen(false);
  };

  const trigger = (
    <ComposerControl
      aria-label={
        props.triggerAriaLabel ??
        (isActiveProviderUnavailable
          ? `Choose provider, currently ${unavailableTriggerLabel}`
          : props.iconOnly
            ? `Choose model, currently ${fullTriggerLabel}`
            : undefined)
      }
      title={props.iconOnly || isActiveProviderUnavailable ? fullTriggerLabel : undefined}
      variant={props.triggerVariant ?? "ghost"}
      data-chat-provider-model-picker="true"
      data-chat-provider-unavailable={isActiveProviderUnavailable ? "true" : undefined}
      data-chat-composer-control-display={props.iconOnly ? "icon" : "label"}
      data-shared-backend-mode={sharedBackendActive ? "true" : undefined}
      className={cn(
        "min-w-0 justify-between whitespace-nowrap",
        (isPlaceholder || isActiveProviderUnavailable) && "text-muted-foreground",
        props.iconOnly
          ? "size-8 shrink-0 justify-center px-0"
          : sharedBackendTriggerBadge
            ? props.compact
              ? "max-w-52 shrink-0"
              : "max-w-64 shrink-0 sm:max-w-72"
            : props.compact
              ? "max-w-42 shrink-0"
              : "max-w-48 shrink-0 sm:max-w-56",
        props.triggerClassName,
      )}
      disabled={props.disabled}
    >
      <span
        className={cn(
          "flex min-w-0 items-center gap-1.5",
          props.iconOnly ? "justify-center" : "flex-1",
        )}
      >
        {isPlaceholder ? null : isActiveProviderUnavailable ? (
          <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-warning-foreground" />
        ) : activeEntry ? (
          <ProviderInstanceIcon
            driverKind={activeEntry.driverKind}
            displayName={activeEntry.displayName}
            accentColor={activeEntry.accentColor}
            showBadge={showInstanceBadge}
            className="size-4"
            iconClassName={cn("size-4", props.activeProviderIconClassName)}
            indicatorBackground="var(--input)"
            badgeClassName={cn(
              "right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3",
              "px-0.5 text-[7px]",
            )}
          />
        ) : null}
        {props.iconOnly ? null : (
          <Tooltip>
            <TooltipTrigger render={<span className="min-w-0 flex-1 overflow-hidden truncate" />}>
              {triggerTitle}
            </TooltipTrigger>
            <TooltipPopup side="top">{fullTriggerLabel}</TooltipPopup>
          </Tooltip>
        )}
        {!props.iconOnly && sharedBackendTriggerBadge ? (
          <Badge
            variant="outline"
            data-shared-backend-trigger-badge="true"
            className={cn(
              "inline-flex h-4 shrink-0 items-center rounded-full px-1.5 py-0 font-medium text-[10px] leading-none tabular-nums",
              sharedBackendSummary?.supported
                ? "border-primary/35 bg-primary/10 text-primary"
                : "border-border/70 bg-muted/60 text-muted-foreground",
            )}
          >
            {sharedBackendTriggerBadge}
          </Badge>
        ) : null}
      </span>
      {props.iconOnly ? null : (
        <span aria-hidden="true" className="flex items-center">
          <ComposerControlChevron />
        </span>
      )}
    </ComposerControl>
  );

  const content = (
    <ModelPickerContent
      key={props.environmentId}
      activeInstanceId={activeInstanceId}
      model={props.model}
      lockedProvider={props.lockedProvider}
      lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
      instanceEntries={props.instanceEntries}
      {...(props.environmentId ? { environmentId: props.environmentId } : {})}
      {...(props.keybindings ? { keybindings: props.keybindings } : {})}
      modelOptionsByInstance={props.modelOptionsByInstance}
      terminalOpen={props.terminalOpen ?? false}
      fullScreen={useFullScreenModal}
      onRequestClose={() => setIsMenuOpen(false)}
      {...(props.getModelDisabledReason
        ? { getModelDisabledReason: props.getModelDisabledReason }
        : {})}
      onInstanceModelChange={handleInstanceModelChange}
      {...(props.onSwitchProviderAccount
        ? { onSwitchProviderAccount: props.onSwitchProviderAccount }
        : {})}
      {...(props.onManageModelRestrictions
        ? { onManageModelRestrictions: props.onManageModelRestrictions }
        : {})}
      {...(props.sharedBackend ? { sharedBackend: props.sharedBackend } : {})}
    />
  );

  if (useFullScreenModal) {
    return (
      <Dialog
        open={isMenuOpen}
        onOpenChange={(open) => {
          if (props.disabled) {
            setIsMenuOpen(false);
            return;
          }
          setIsMenuOpen(open);
        }}
      >
        <DialogTrigger render={trigger} />
        <DialogPopup
          bottomStickOnMobile={false}
          showCloseButton={false}
          className="fixed inset-0 h-dvh max-h-none w-screen max-w-none overflow-hidden rounded-none border-0 bg-popover p-0"
          data-model-picker-phone-portrait="true"
        >
          <div className="relative flex h-full min-h-0 flex-col overscroll-contain">
            <div className="flex shrink-0 items-center justify-between px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-2">
              <DialogTitle className="font-semibold text-lg">Model</DialogTitle>
              <button
                type="button"
                className="-mr-1 inline-flex size-9 cursor-pointer touch-manipulation items-center justify-center rounded-full bg-foreground/[0.07] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 active:bg-foreground/[0.12]"
                aria-label="Close model picker"
                onClick={() => setIsMenuOpen(false)}
              >
                <XIcon aria-hidden className="size-4.5" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden overscroll-contain">{content}</div>
          </div>
        </DialogPopup>
      </Dialog>
    );
  }

  return (
    <Popover
      open={isMenuOpen}
      onOpenChange={(open) => {
        if (props.disabled) {
          setIsMenuOpen(false);
          return;
        }
        setIsMenuOpen(open);
      }}
    >
      <PopoverTrigger render={trigger} />
      <PopoverPopup
        align="start"
        className="border-0 bg-transparent p-0 shadow-none before:hidden [-webkit-backdrop-filter:none]! [--viewport-inline-padding:0] [backdrop-filter:none]!"
        viewportClassName="rounded-xl !overflow-hidden p-0"
      >
        {content}
      </PopoverPopup>
    </Popover>
  );
});
