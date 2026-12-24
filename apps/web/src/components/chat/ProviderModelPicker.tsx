import type { SharedProviderDisplay } from "@t3tools/client-runtime/state/provider-capacity";
import { SharedProviderMenu } from "./SharedProviderMenu";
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
  sharedDisplay?: SharedProviderDisplay;
  canEditSharedSettings?: boolean;
  /** Label shown on the trigger when `activeInstanceId` is unknown or unavailable. */
  unavailableLabel?: string;
  /** Optional muted trigger label shown when no model is explicitly selected (e.g., an optional role). */
  placeholderLabel?: string;
  onOpenChange?: (open: boolean) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
}) {
  const [uncontrolledIsMenuOpen, setUncontrolledIsMenuOpen] = useState(false);
  const isMenuOpen = props.open ?? uncontrolledIsMenuOpen;
  const isPhonePortrait = useMediaQuery(
    "(max-width: 639px) and (orientation: portrait) and (pointer: coarse)",
  );
  const shared = props.sharedDisplay;
  const iconOnly = Boolean(shared || props.iconOnly);
  const useFullScreenModal = !shared && shouldUseFullScreenModelPicker({ isPhonePortrait });

  // Resolve the active instance entry by exact routing key. The composer
  // resolves fallbacks before rendering this component; if the selected
  // instance disappears, do not infer a replacement from its driver kind.
  const activeInstanceId = shared?.selection.instanceId ?? props.activeInstanceId;
  const activeEntry = useMemo(
    () => props.instanceEntries.find((entry) => entry.instanceId === activeInstanceId) ?? null,
    [activeInstanceId, props.instanceEntries],
  );
  const isPlaceholder = Boolean(props.placeholderLabel);
  const isActiveProviderUnavailable =
    !isPlaceholder && (activeEntry === null || !activeEntry.enabled || !activeEntry.isAvailable);
  const unavailableTriggerLabel =
    props.unavailableLabel ??
    (activeEntry ? `${activeEntry.displayName} unavailable` : "Provider unavailable");
  const selectedInstanceOptions = props.modelOptionsByInstance.get(activeInstanceId) ?? [];
  // If the current slug belongs to a different instance (for example after
  // a provider switch or disable), prefer the active instance's first
  // option so the trigger icon and label stay in sync instead of showing
  // a stale foreign slug.
  const selectedModel =
    selectedInstanceOptions.find((option) => option.slug === props.model) ??
    selectedInstanceOptions[0];
  const triggerTitle = isPlaceholder
    ? props.placeholderLabel!
    : isActiveProviderUnavailable
      ? unavailableTriggerLabel
      : selectedModel
        ? getTriggerDisplayModelName(selectedModel)
        : props.model;
  const triggerLabel = isPlaceholder
    ? props.placeholderLabel!
    : isActiveProviderUnavailable
      ? unavailableTriggerLabel
      : selectedModel
        ? getTriggerDisplayModelLabel(selectedModel)
        : props.model;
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
    if (!isMenuOpen || useFullScreenModal || shared) {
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
  }, [isMenuOpen, useFullScreenModal, shared]);

  const handleInstanceModelChange = (instanceId: ProviderInstanceId, model: string) => {
    if (props.disabled || props.getModelDisabledReason?.(instanceId, model)) return;
    props.onInstanceModelChange(instanceId, model);
    setIsMenuOpen(false);
  };

  const trigger = (
    <ComposerControl
      aria-label={
        props.triggerAriaLabel ??
        (shared
          ? `Provider details, ${shared.title}`
          : isActiveProviderUnavailable
            ? `Choose provider, currently ${unavailableTriggerLabel}`
            : iconOnly
              ? `Choose model, currently ${triggerLabel}`
              : undefined)
      }
      title={shared?.title ?? (iconOnly || isActiveProviderUnavailable ? triggerLabel : undefined)}
      variant={props.triggerVariant ?? "ghost"}
      data-chat-provider-model-picker="true"
      data-chat-provider-unavailable={isActiveProviderUnavailable ? "true" : undefined}
      data-chat-composer-control-display={iconOnly ? "icon" : "label"}
      className={cn(
        "min-w-0 justify-between whitespace-nowrap",
        (isPlaceholder || isActiveProviderUnavailable) && "text-muted-foreground",
        iconOnly
          ? "size-8 shrink-0 justify-center px-0"
          : props.compact
            ? "max-w-42 shrink-0"
            : "max-w-48 shrink-0 sm:max-w-56",
        props.triggerClassName,
      )}
      disabled={props.disabled}
    >
      <span
        className={cn("flex min-w-0 items-center gap-1.5", iconOnly ? "justify-center" : "flex-1")}
      >
        {isPlaceholder ? null : isActiveProviderUnavailable ? (
          <CircleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-warning-foreground" />
        ) : activeEntry ? (
          <ProviderInstanceIcon
            driverKind={activeEntry.driverKind}
            displayName={activeEntry.displayName}
            accentColor={activeEntry.accentColor}
            showBadge={!shared && showInstanceBadge}
            className="size-4"
            iconClassName={cn("size-4", props.activeProviderIconClassName)}
            indicatorBackground="var(--input)"
            badgeClassName={cn(
              "right-[-0.125rem] bottom-[-0.125rem] h-3 min-w-3",
              // Below the type scale on purpose: two initials have to fit a 12px circle.
              "px-0.5 text-[7px]",
            )}
          />
        ) : null}
        {iconOnly ? null : (
          <Tooltip>
            <TooltipTrigger render={<span className="min-w-0 flex-1 overflow-hidden truncate" />}>
              {triggerTitle}
            </TooltipTrigger>
            <TooltipPopup side="top">{triggerLabel}</TooltipPopup>
          </Tooltip>
        )}
      </span>
      {iconOnly ? null : (
        <span aria-hidden="true" className="flex items-center">
          <ComposerControlChevron />
        </span>
      )}
    </ComposerControl>
  );

  if (shared) {
    const identity = activeEntry?.snapshot?.auth.email ?? activeEntry?.snapshot?.auth.label;
    return (
      <Popover open={isMenuOpen} onOpenChange={setIsMenuOpen}>
        <PopoverTrigger render={trigger} />
        <PopoverPopup
          side="top"
          align="start"
          sideOffset={8}
          className="w-[min(19rem,calc(100vw-1.5rem))] rounded-2xl"
          viewportClassName="p-2"
        >
          <SharedProviderMenu
            shared={shared}
            identity={identity}
            canEdit={props.canEditSharedSettings !== false}
            onClose={() => setIsMenuOpen(false)}
            onSelect={handleInstanceModelChange}
            onManageRestrictions={props.onManageModelRestrictions}
            disabledReason={(instanceId, model) => {
              const entry = props.instanceEntries.find((item) => item.instanceId === instanceId);
              if (
                !entry?.enabled ||
                !entry.isAvailable ||
                (props.lockedProvider && entry.driverKind !== props.lockedProvider) ||
                (props.lockedContinuationGroupKey &&
                  entry.continuationGroupKey !== props.lockedContinuationGroupKey)
              ) {
                return "Unavailable for this chat";
              }
              return props.getModelDisabledReason?.(instanceId, model) ?? null;
            }}
          />
        </PopoverPopup>
      </Popover>
    );
  }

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
