import { VibeSharedProvider, vibeSharedRoute } from "./VibeSharedProvider";
import {
  ProviderDriverKind,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
  type VibeItem,
  type VibeItemId,
} from "@t3tools/contracts";
import {
  buildVibeTicketRoleModelPatch,
  buildVibeTicketRoleResetAllPatch,
  diffVibeTicketRoleModelDraft,
  formatVibeTicketRoleSourceTag,
  formatVibeTicketRoleUpdateTiming,
  mergeVibeTicketRoleModelDraft,
  resolveVibeTicketRoleModels,
  summarizeVibeTicketModelChip,
  VIBE_TICKET_ROLE_LABELS,
  vibeTicketRoleFieldName,
  type VibeTicketBoardRoleDefaults,
  type VibeTicketModelRole,
  type VibeTicketRoleModelOverrides,
  type VibeTicketRoleModelState,
} from "@t3tools/client-runtime/state/vibe-item-models";
import { createModelSelection, EFFORT_OPTION_DESCRIPTOR_IDS } from "@t3tools/shared/model";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CompassIcon,
  GitMergeIcon,
  HammerIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Undo2Icon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useIsMobile } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import {
  getCustomModelOptionsByInstance,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import { NO_PROVIDER_MODEL_SELECTION, type ProviderInstanceEntry } from "../../providerInstances";
import type { RequestProviderAccountAction } from "../chat/providerAccountActions";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "../ui/sheet";
import { Spinner } from "../ui/spinner";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
} from "./vibeCardControls";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

export type VibeItemRoleModelUpdateOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface VibeItemRoleModelConfig {
  readonly environmentId: EnvironmentId;
  readonly boardDefaults: VibeTicketBoardRoleDefaults;
  readonly projectDefaultSelection: ModelSelection | null;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly envProviders: ReadonlyArray<ServerProvider>;
  readonly environmentSettings: UnifiedSettings;
  readonly onSwitchProviderAccount?: RequestProviderAccountAction | undefined;
  readonly onUpdateRoleModels: (
    itemId: VibeItemId,
    patch: Partial<VibeTicketRoleModelOverrides>,
  ) => Promise<VibeItemRoleModelUpdateOutcome>;
}

function stopSurfacePropagation(event: ReactMouseEvent | ReactPointerEvent) {
  event.stopPropagation();
}

function formatCompactEffortLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  switch (value.toLowerCase()) {
    case "minimal":
      return "Min";
    case "low":
      return "Low";
    case "medium":
      return "Med";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    default:
      return value.length > 0 ? value : null;
  }
}

export function formatTicketCompactModel(
  selection: ModelSelection,
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>,
  options?: { readonly includeInstance?: boolean },
): string {
  const entry = instanceEntries.find((candidate) => candidate.instanceId === selection.instanceId);
  const lower = selection.model.toLowerCase();
  const model = entry?.models.find((candidate) => candidate.slug.toLowerCase() === lower);
  const name = model?.shortName ?? model?.name ?? selection.model;
  const effortOption = selection.options?.find((opt) =>
    EFFORT_OPTION_DESCRIPTOR_IDS.includes(opt.id),
  );
  const effort = formatCompactEffortLabel(effortOption?.value);
  const modelLabel = effort ? `${name} (${effort})` : name;
  if (options?.includeInstance) {
    const rawInstanceLabel = entry?.displayName ?? String(selection.instanceId);
    const safeInstanceLabel = redactSensitiveTextInline(rawInstanceLabel);
    if (safeInstanceLabel.trim().length > 0) {
      return `${safeInstanceLabel} · ${modelLabel}`;
    }
  }
  return modelLabel;
}

function roleIcon(role: VibeTicketModelRole): ReactNode {
  switch (role) {
    case "builder":
      return <HammerIcon className="size-3" aria-hidden="true" />;
    case "reviewer":
      return <ShieldCheckIcon className="size-3" aria-hidden="true" />;
    case "advisor":
      return <CompassIcon className="size-3" aria-hidden="true" />;
    case "release":
      return <GitMergeIcon className="size-3" aria-hidden="true" />;
  }
}

function roleAccentClass(role: VibeTicketModelRole): string {
  switch (role) {
    case "builder":
      return "border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400";
    case "reviewer":
      return "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
    case "advisor":
      return "border-violet-500/25 bg-violet-500/10 text-violet-600 dark:text-violet-400";
    case "release":
      return "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-400";
  }
}

/** The staged choices that are left once those of `roles` are saved or taken back. */
function withoutRoles(
  draft: Partial<VibeTicketRoleModelOverrides>,
  roles: ReadonlyArray<VibeTicketModelRole>,
): Partial<VibeTicketRoleModelOverrides> {
  const fields = new Set<string>(roles.map(vibeTicketRoleFieldName));
  return Object.fromEntries(Object.entries(draft).filter(([field]) => !fields.has(field)));
}

function VibeTicketRoleRow({
  itemTitle,
  state,
  isDirty,
  fallbackPickerSelection,
  config,
  disabled,
  onSelectModel,
  onResetRole,
  onApplyRole,
  onRevertRole,
}: {
  readonly itemTitle: string;
  readonly state: VibeTicketRoleModelState;
  readonly isDirty: boolean;
  readonly fallbackPickerSelection: ModelSelection;
  readonly config: VibeItemRoleModelConfig;
  readonly disabled: boolean;
  readonly onSelectModel: (role: VibeTicketModelRole, next: ModelSelection) => void;
  readonly onResetRole: (role: VibeTicketModelRole) => void;
  readonly onApplyRole: (role: VibeTicketModelRole) => void;
  readonly onRevertRole: (role: VibeTicketModelRole) => void;
}) {
  const roleLabel = VIBE_TICKET_ROLE_LABELS[state.role];
  const isAdvisorOff = state.role === "advisor" && state.effective === null;
  const pickerSelection = state.effective ?? fallbackPickerSelection;
  const activeEntry = useMemo(
    () =>
      config.instanceEntries.find((entry) => entry.instanceId === pickerSelection.instanceId) ??
      null,
    [config.instanceEntries, pickerSelection.instanceId],
  );
  const activeDriverKind = activeEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const modelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(
        config.environmentSettings,
        config.envProviders,
        pickerSelection.instanceId,
        pickerSelection.model,
      ),
    [
      config.envProviders,
      config.environmentSettings,
      pickerSelection.instanceId,
      pickerSelection.model,
    ],
  );
  const sourceTag = formatVibeTicketRoleSourceTag(state);

  return (
    <div
      data-slot="vibe-ticket-role-row"
      data-role={state.role}
      data-overridden={state.isOverridden ? "true" : "false"}
      data-dirty={isDirty ? "true" : "false"}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-lg border px-2.5 py-2 transition-colors",
        isDirty
          ? "border-primary/55 bg-primary/[0.04] ring-1 ring-primary/20"
          : state.isOverridden
            ? "border-primary/35 bg-primary/[0.04]"
            : "border-border/70 bg-background/60",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex size-4.5 shrink-0 items-center justify-center rounded border",
              roleAccentClass(state.role),
            )}
          >
            {roleIcon(state.role)}
          </span>
          <span className="text-xs font-semibold text-foreground">{roleLabel}</span>
          <span
            data-slot="vibe-ticket-role-source"
            className={cn(
              "truncate rounded-full px-1.5 py-0.5 text-micro font-medium leading-none",
              state.isOverridden
                ? "bg-primary/12 text-primary"
                : "bg-muted/80 text-muted-foreground",
            )}
          >
            {sourceTag}
          </span>
        </div>
        {isDirty ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={disabled}
              aria-label={`Revert ${roleLabel} changes`}
              title={`Revert ${roleLabel} changes`}
              className="h-5.5 sm:h-5.5 shrink-0 gap-1 px-1.5 text-micro leading-none sm:text-micro sm:leading-none text-muted-foreground hover:text-foreground [&_svg]:mx-0"
              onClick={() => onRevertRole(state.role)}
            >
              <Undo2Icon className="size-2.5" aria-hidden="true" />
              Revert
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={disabled}
              aria-label={`Apply ${roleLabel} changes`}
              title={`Apply ${roleLabel} changes`}
              className="h-5.5 sm:h-5.5 shrink-0 gap-1 px-1.5 text-micro leading-none sm:text-micro sm:leading-none [&_svg]:mx-0"
              onClick={() => onApplyRole(state.role)}
            >
              <CheckIcon className="size-2.5" aria-hidden="true" />
              Apply
            </Button>
          </div>
        ) : state.isOverridden ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            aria-label={`Reset ${roleLabel} to board default`}
            title={`Reset ${roleLabel} to board default`}
            className="h-5.5 sm:h-5.5 shrink-0 gap-1 px-1.5 text-micro leading-none sm:text-micro sm:leading-none text-muted-foreground hover:text-foreground [&_svg]:mx-0"
            onClick={() => onResetRole(state.role)}
          >
            <RotateCcwIcon className="size-2.5" aria-hidden="true" />
            Reset
          </Button>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {config.environmentSettings.chatMode === "shared-backend" ? (
          <VibeSharedProvider
            settings={config.environmentSettings}
            providers={config.envProviders}
            assigned={pickerSelection}
            label={roleLabel}
            off={isAdvisorOff}
            disabled={disabled}
            onSelect={(next) => onSelectModel(state.role, next)}
          />
        ) : (
          <>
            <ProviderModelPicker
              environmentId={config.environmentId}
              activeInstanceId={pickerSelection.instanceId}
              model={pickerSelection.model}
              lockedProvider={null}
              instanceEntries={config.instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              {...(isAdvisorOff ? { placeholderLabel: "Off (board default)" } : {})}
              disabled={disabled}
              triggerVariant="outline"
              triggerClassName="h-7 sm:h-7 min-w-0 flex-[1_1_9rem] max-w-none bg-background/85 text-xs sm:text-xs text-foreground/90 hover:text-foreground"
              triggerAriaLabel={`${roleLabel} model for ${itemTitle}`}
              onSwitchProviderAccount={config.onSwitchProviderAccount}
              onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) => {
                const nextSelection = selectAppModelWithHighEffort(
                  pickerSelection,
                  createModelSelection(instanceId, model),
                  config.envProviders,
                );
                onSelectModel(state.role, nextSelection);
              }}
            />
            {!isAdvisorOff && state.effective !== null ? (
              <TraitsPicker
                provider={activeDriverKind}
                models={activeEntry?.models ?? []}
                model={state.effective.model}
                prompt=""
                onPromptChange={() => {}}
                modelOptions={state.effective.options}
                allowPromptInjectedEffort={false}
                triggerVariant="outline"
                triggerClassName="h-7 sm:h-7 max-w-full shrink-0 bg-background/85 text-xs sm:text-xs text-foreground/90 hover:text-foreground"
                onModelOptionsChange={(nextOptions) => {
                  if (!state.effective) return;
                  onSelectModel(
                    state.role,
                    createModelSelection(
                      state.effective.instanceId,
                      state.effective.model,
                      nextOptions,
                    ),
                  );
                }}
              />
            ) : null}{" "}
          </>
        )}
      </div>
    </div>
  );
}

export interface VibeItemRoleModelChipProps {
  readonly item: VibeItem;
  readonly config: VibeItemRoleModelConfig;
  /** `action`: the main button of a pause that needs another model or account. */
  readonly variant?: "card" | "detail" | "action";
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/**
 * Single compact chip on Vibe ticket cards and ticket details showing effective
 * or overridden role models. Clicking/tapping opens an inline popover (desktop)
 * or bottom sheet (mobile) to configure each role's provider/account, model,
 * and effort, or reset back to board defaults.
 */
export function VibeItemRoleModelChip({
  item,
  config,
  variant = "card",
  disabled,
  className,
}: VibeItemRoleModelChipProps) {
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftOverrides, setDraftOverrides] = useState<Partial<VibeTicketRoleModelOverrides>>({});
  const mountedRef = useRef(true);
  const activeItemIdRef = useRef(item.itemId);
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeItemIdRef.current = item.itemId;
    savingRef.current = false;
    setOpen(false);
    setSaving(false);
    setError(null);
    setDraftOverrides({});
  }, [item.itemId]);

  const savedItemOverrides = useMemo<VibeTicketRoleModelOverrides>(
    () => ({
      builderModelSelection: item.builderModelSelection ?? null,
      reviewerModelSelection: item.reviewerModelSelection ?? null,
      advisorModelSelection: item.advisorModelSelection ?? null,
      ...(item.releaseModelSelection === undefined
        ? {}
        : { releaseModelSelection: item.releaseModelSelection }),
    }),
    [
      item.advisorModelSelection,
      item.builderModelSelection,
      item.releaseModelSelection,
      item.reviewerModelSelection,
    ],
  );

  const committedResolved = useMemo(
    () =>
      resolveVibeTicketRoleModels({
        item: savedItemOverrides,
        boardDefaults: config.boardDefaults,
        projectDefault: config.projectDefaultSelection,
      }),
    [config.boardDefaults, config.projectDefaultSelection, savedItemOverrides],
  );

  const draftItemOverrides = useMemo(
    () => mergeVibeTicketRoleModelDraft(savedItemOverrides, draftOverrides),
    [draftOverrides, savedItemOverrides],
  );

  const draftResolved = useMemo(
    () =>
      resolveVibeTicketRoleModels({
        item: draftItemOverrides,
        boardDefaults: config.boardDefaults,
        projectDefault: config.projectDefaultSelection,
      }),
    [config.boardDefaults, config.projectDefaultSelection, draftItemOverrides],
  );

  const draftDiff = useMemo(
    () => diffVibeTicketRoleModelDraft(savedItemOverrides, draftOverrides),
    [draftOverrides, savedItemOverrides],
  );

  const dirtyRoleSet = useMemo(() => new Set(draftDiff.dirtyRoles), [draftDiff.dirtyRoles]);

  const enabledInstancesPerDriver = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of config.instanceEntries) {
      if (!entry.enabled) continue;
      counts.set(entry.driverKind, (counts.get(entry.driverKind) ?? 0) + 1);
    }
    return counts;
  }, [config.instanceEntries]);

  const sharedMode = config.environmentSettings.chatMode === "shared-backend";
  const summary = useMemo(
    () =>
      summarizeVibeTicketModelChip({
        resolved: committedResolved,
        formatModel: (selection, options) =>
          sharedMode
            ? (vibeSharedRoute(config.environmentSettings, config.envProviders, selection)?.model ??
              "Unavailable")
            : formatTicketCompactModel(selection, config.instanceEntries, options),
        shouldShowInstanceForRole: (state) => {
          if (!state.effective) return false;
          if (
            state.isOverridden &&
            state.inherited &&
            state.effective.instanceId !== state.inherited.instanceId
          ) {
            return true;
          }
          const entry = config.instanceEntries.find(
            (candidate) => candidate.instanceId === state.effective?.instanceId,
          );
          if (!entry) return false;
          if (!entry.isDefault) return true;
          return state.isOverridden && (enabledInstancesPerDriver.get(entry.driverKind) ?? 0) > 1;
        },
      }),
    [
      committedResolved,
      config.instanceEntries,
      enabledInstancesPerDriver,
      sharedMode,
      config.environmentSettings,
      config.envProviders,
    ],
  );

  const primaryEntry = useMemo(
    () =>
      summary.primarySelection
        ? (config.instanceEntries.find(
            (entry) => entry.instanceId === summary.primarySelection?.instanceId,
          ) ?? null)
        : null,
    [config.instanceEntries, summary.primarySelection],
  );

  const fallbackPickerSelection = useMemo<ModelSelection>(() => {
    if (draftResolved.builder.effective) return draftResolved.builder.effective;
    if (config.projectDefaultSelection) return config.projectDefaultSelection;
    const firstEntry = config.instanceEntries.find((entry) => entry.enabled);
    if (firstEntry) {
      const firstModel = firstEntry.models[0]?.slug ?? "";
      return createModelSelection(firstEntry.instanceId, firstModel);
    }
    return NO_PROVIDER_MODEL_SELECTION;
  }, [config.instanceEntries, config.projectDefaultSelection, draftResolved.builder.effective]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen && !savingRef.current) {
      setDraftOverrides({});
      setError(null);
    }
  }, []);

  const commitPatch = useCallback(
    async (
      patch: Partial<VibeTicketRoleModelOverrides>,
      rolesToClear: ReadonlyArray<VibeTicketModelRole>,
    ) => {
      if (savingRef.current || rolesToClear.length === 0) return;
      const targetItemId = item.itemId;
      savingRef.current = true;
      setError(null);
      setSaving(true);
      let outcome: VibeItemRoleModelUpdateOutcome;
      try {
        outcome = await config.onUpdateRoleModels(targetItemId, patch);
      } catch (caught) {
        outcome = {
          ok: false,
          error:
            caught instanceof Error && caught.message.trim().length > 0
              ? caught.message
              : "Could not save role model overrides.",
        };
      }
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) {
        return;
      }
      savingRef.current = false;
      setSaving(false);
      if (!outcome.ok) {
        setError(outcome.error || "Could not save role model overrides.");
        return;
      }
      setDraftOverrides((prev) => withoutRoles(prev, rolesToClear));
    },
    [config, item.itemId],
  );

  const handleSelectModel = useCallback((role: VibeTicketModelRole, next: ModelSelection) => {
    setError(null);
    setDraftOverrides((prev) => ({ ...prev, ...buildVibeTicketRoleModelPatch(role, next) }));
  }, []);

  const handleResetRole = useCallback((role: VibeTicketModelRole) => {
    setError(null);
    setDraftOverrides((prev) => ({ ...prev, ...buildVibeTicketRoleModelPatch(role, null) }));
  }, []);

  const handleResetAll = useCallback(() => {
    setError(null);
    setDraftOverrides(buildVibeTicketRoleResetAllPatch());
  }, []);

  const handleRevertRole = useCallback((role: VibeTicketModelRole) => {
    setError(null);
    setDraftOverrides((prev) => withoutRoles(prev, [role]));
  }, []);

  const handleRevertAll = useCallback(() => {
    setError(null);
    setDraftOverrides({});
  }, []);

  const handleApplyRole = useCallback(
    (role: VibeTicketModelRole) => {
      if (!dirtyRoleSet.has(role)) return;
      const field = vibeTicketRoleFieldName(role);
      void commitPatch({ [field]: draftDiff.patch[field] ?? null }, [role]);
    },
    [commitPatch, dirtyRoleSet, draftDiff.patch],
  );

  const handleApplyAll = useCallback(() => {
    if (!draftDiff.isDirty) return;
    void commitPatch(draftDiff.patch, draftDiff.dirtyRoles);
  }, [commitPatch, draftDiff.dirtyRoles, draftDiff.isDirty, draftDiff.patch]);

  const timingNote = formatVibeTicketRoleUpdateTiming(item.status, item.attention?.kind);
  const isCard = variant === "card";
  const isAction = variant === "action";
  const triggerProps = {
    type: "button" as const,
    size: "xs" as const,
    disabled,
    ...(isAction
      ? { variant: "default" as const }
      : {
          variant: "outline" as const,
          "data-slot": "vibe-ticket-model-chip",
          "data-testid": `vibe-item-model-chip-${item.itemId}`,
          "data-overridden": summary.hasOverrides ? "true" : "false",
          "aria-label": summary.ariaLabel,
          title: summary.tooltip,
        }),
  };

  const triggerClassName = isAction
    ? className
    : cn(
        isCard
          ? cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "min-w-0 max-w-full shrink",
              summary.hasOverrides
                ? "border-primary/40 bg-primary/10 text-primary hover:border-primary/55 hover:bg-primary/15"
                : "border-border/75 bg-background/75 text-muted-foreground hover:border-border hover:bg-accent/50 hover:text-foreground",
            )
          : cn(
              VIBE_DETAIL_ACTION_CONTROL_CLASS,
              "min-w-0 max-w-full",
              summary.hasOverrides
                ? "border-primary/40 bg-primary/10 text-primary hover:border-primary/55 hover:bg-primary/15"
                : "border-border/80 bg-secondary/75 text-foreground hover:border-border hover:bg-accent",
            ),
        className,
      );

  const triggerInner = isAction ? (
    <>
      <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
      Choose model
    </>
  ) : (
    <>
      {primaryEntry ? (
        <ProviderInstanceIcon
          driverKind={primaryEntry.driverKind}
          displayName={primaryEntry.displayName}
          accentColor={primaryEntry.accentColor}
          className={cn("shrink-0", isCard ? "size-3" : "size-3.5")}
          iconClassName="size-3"
        />
      ) : (
        <SlidersHorizontalIcon
          className={cn("shrink-0 opacity-75", isCard ? "size-2.5" : "size-3")}
          aria-hidden="true"
        />
      )}
      <span className="min-w-0 truncate">{summary.label}</span>
      {saving ? (
        <Spinner className="size-2.5 shrink-0" />
      ) : (
        <ChevronDownIcon className="size-2.5 shrink-0 opacity-65" aria-hidden="true" />
      )}
    </>
  );

  const editorBody = (
    <div
      data-slot="vibe-ticket-role-models-editor"
      className="flex min-w-0 flex-col gap-2.5"
      onClick={stopSurfacePropagation}
      onPointerDown={stopSurfacePropagation}
      onMouseDown={stopSurfacePropagation}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold text-foreground">
              {sharedMode ? "Role providers" : "Role models"}
            </span>
            {draftResolved.hasOverrides ? (
              <span className="rounded-full bg-primary/12 px-1.5 py-0.5 text-micro font-medium leading-none text-primary">
                {draftResolved.overrideCount}{" "}
                {draftResolved.overrideCount === 1 ? "override" : "overrides"}
              </span>
            ) : (
              <span className="rounded-full bg-muted/80 px-1.5 py-0.5 text-micro font-medium leading-none text-muted-foreground">
                Board defaults
              </span>
            )}
          </div>
          <p className="mt-0.5 text-caption leading-snug text-muted-foreground">
            {sharedMode
              ? "Choose a provider for each role. Shared Backend settings control its account, model and effort."
              : "Override provider, account, model, or effort for this ticket. Select Apply to commit."}
          </p>
        </div>
        {draftResolved.hasOverrides ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={saving || disabled}
            aria-label="Reset all role models to board default"
            className={cn(
              VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
              "shrink-0 px-1.5 text-muted-foreground hover:text-foreground",
            )}
            onClick={handleResetAll}
          >
            <RotateCcwIcon className="size-3" aria-hidden="true" />
            Reset all
          </Button>
        ) : null}
      </div>

      {timingNote ? (
        <p
          data-slot="vibe-ticket-role-models-timing"
          className="rounded-md border border-border/65 bg-muted/35 px-2 py-1 text-caption leading-snug text-muted-foreground"
        >
          {timingNote}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="flex items-start gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-caption text-destructive"
        >
          <AlertTriangleIcon className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 wrap-anywhere">{error}</span>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-2">
        {draftResolved.roles.map((state) => (
          <VibeTicketRoleRow
            key={state.role}
            itemTitle={item.title}
            state={state}
            isDirty={dirtyRoleSet.has(state.role)}
            fallbackPickerSelection={fallbackPickerSelection}
            config={config}
            disabled={saving || Boolean(disabled)}
            onSelectModel={handleSelectModel}
            onResetRole={handleResetRole}
            onApplyRole={handleApplyRole}
            onRevertRole={handleRevertRole}
          />
        ))}
      </div>

      {draftDiff.isDirty ? (
        <div
          data-slot="vibe-ticket-role-models-actions"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/35 bg-primary/10 px-2.5 py-1.5 text-xs"
        >
          <span className="font-medium text-foreground">
            {draftDiff.dirtyCount === 1
              ? "1 role modified"
              : `${draftDiff.dirtyCount} roles modified`}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={saving || disabled}
              aria-label="Revert unsaved role model changes"
              className={cn(
                VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                "text-muted-foreground hover:text-foreground",
              )}
              onClick={handleRevertAll}
            >
              <Undo2Icon className="size-3" aria-hidden="true" />
              Revert
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={saving || disabled}
              data-slot="vibe-ticket-role-models-apply"
              aria-label={
                draftDiff.dirtyCount > 1
                  ? "Apply all role model changes"
                  : "Apply role model changes"
              }
              className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "px-2.5")}
              onClick={handleApplyAll}
            >
              {saving ? (
                <Spinner className="size-3" />
              ) : (
                <CheckIcon className="size-3" aria-hidden="true" />
              )}
              {draftDiff.dirtyCount > 1 ? "Apply all" : "Apply"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );

  if (isMobile) {
    return (
      <>
        <Button
          {...triggerProps}
          aria-expanded={open}
          className={triggerClassName}
          onPointerDown={stopSurfacePropagation}
          onMouseDown={stopSurfacePropagation}
          onClick={(event) => {
            event.stopPropagation();
            handleOpenChange(true);
          }}
        >
          {triggerInner}
        </Button>
        <Sheet open={open} onOpenChange={handleOpenChange}>
          <SheetPopup
            side="bottom"
            className="max-h-[85dvh] rounded-t-2xl"
            onClick={stopSurfacePropagation}
            onPointerDown={stopSurfacePropagation}
            onMouseDown={stopSurfacePropagation}
          >
            <SheetHeader className="pb-2">
              <SheetTitle className="text-sm">{item.title}</SheetTitle>
              <SheetDescription className="text-xs">
                {sharedMode ? "Shared mode" : "This ticket's own model for each role."}
              </SheetDescription>
            </SheetHeader>
            <SheetPanel className="pb-5">{editorBody}</SheetPanel>
          </SheetPopup>
        </Sheet>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            {...triggerProps}
            className={triggerClassName}
            onPointerDown={stopSurfacePropagation}
            onMouseDown={stopSurfacePropagation}
            onClick={stopSurfacePropagation}
          />
        }
      >
        {triggerInner}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-[min(23rem,calc(100vw-1.5rem))]"
        viewportClassName="p-3"
        onClick={stopSurfacePropagation}
        onPointerDown={stopSurfacePropagation}
        onMouseDown={stopSurfacePropagation}
      >
        {editorBody}
      </PopoverPopup>
    </Popover>
  );
}
