import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import {
  describeSharedBackendAffectedChats,
  formatSharedBackendModelLabel,
  isProviderSharedBackendSupported,
  resolveSharedBackendConcurrency,
  resolveSharedBackendModelSelection,
  selectInstanceSharedBackendSummary,
  type SharedBackendAffectedChats,
  type SharedBackendSettingsLike,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  MAX_SHARED_BACKEND_CONCURRENCY,
  MIN_SHARED_BACKEND_CONCURRENCY,
  type EnvironmentId,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ResolvedKeybindingsConfig,
  type SharedBackendConcurrency,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  resolveSelectableModel,
} from "@t3tools/shared/model";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  GitBranchIcon,
  LayersIcon,
  LockIcon,
  MinusIcon,
  PlusIcon,
  SearchIcon,
  Settings2Icon,
  ShieldIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  formatSharedBackendAggregateCounts,
  formatSharedBackendCacheHitRate,
  formatSharedBackendWorktreeCount,
  summarizeSharedBackendSnapshot,
} from "../../lib/sharedBackendPresentation";
import {
  isProviderInstancePickerSelectable,
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import {
  getDisplayModelName,
  getTriggerDisplayModelLabel,
  type ModelEsque,
} from "./providerIconUtils";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export interface SharedBackendModelPickerConfig {
  readonly environmentId: EnvironmentId;
  readonly settings: SharedBackendSettingsLike;
  readonly snapshot: SharedBackendStatusSnapshot | null;
  readonly onUpdateInstanceModel: (
    instanceId: ProviderInstanceId,
    modelSelection: ModelSelection | null,
  ) => void | Promise<unknown>;
  readonly onSetConcurrency?:
    | ((maxActiveThreads: SharedBackendConcurrency) => void | Promise<unknown>)
    | undefined;
  readonly onOpenSettings?: (() => void) | undefined;
  /**
   * Chats a change to `instanceId`'s shared model would reach, read once when
   * the change is staged so the picker never subscribes to every chat.
   */
  readonly previewAffectedChats?:
    | ((
        instanceId: ProviderInstanceId,
        modelSelection: ModelSelection | null,
      ) => SharedBackendAffectedChats)
    | undefined;
}

interface PendingSharedModelChange {
  readonly instanceId: ProviderInstanceId;
  readonly selection: ModelSelection;
  readonly resolvedSlug: string;
  readonly label: string;
  readonly affected: SharedBackendAffectedChats | null;
}

type SharedBackendPickerSubView =
  | { readonly kind: "pools" }
  | { readonly kind: "change-shared-model"; readonly instanceId: ProviderInstanceId }
  | { readonly kind: "dedicated-models"; readonly instanceId: ProviderInstanceId };

interface SharedPoolRowItem {
  readonly kind: "shared-pool" | "dedicated-provider";
  readonly key: string;
  readonly entry: ProviderInstanceEntry;
  readonly supported: boolean;
  readonly lockedOut: boolean;
  readonly selectable: boolean;
  readonly effectiveModelSlug: string | null;
  readonly effectiveModelLabel: string;
  readonly effortLabel: string | null;
  readonly badgeText: string;
  readonly activeWorktreeCount: number;
  readonly disabledReason: string | null;
  readonly isSelected: boolean;
}

function resolveEffortLabelForSelection(
  entry: ProviderInstanceEntry,
  selection: ModelSelection | null,
): string | null {
  if (!selection) return null;
  const model = entry.models.find((item) => item.slug === selection.model);
  if (!model?.capabilities) return null;
  const descriptors = getProviderOptionDescriptors({
    caps: model.capabilities,
    selections: selection.options,
  });
  const primary = descriptors.find((descriptor) => descriptor.type === "select");
  return primary ? (getProviderOptionCurrentLabel(primary) ?? null) : null;
}

function poolBadgeToneClass(input: {
  readonly supported: boolean;
  readonly poolState: string | null;
  readonly activeCount: number;
  readonly queuedCount: number;
}): string {
  if (!input.supported) {
    return "border-border/70 bg-muted/50 text-muted-foreground";
  }
  if (input.poolState === "error") {
    return "border-destructive/40 bg-destructive/10 text-destructive";
  }
  if (input.poolState === "rotating" || input.poolState === "draining") {
    return "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300";
  }
  if (input.activeCount > 0 || input.queuedCount > 0) {
    return "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
  }
  return "border-border/70 bg-muted/50 text-muted-foreground";
}

export const SharedBackendModelPickerView = memo(function SharedBackendModelPickerView(props: {
  readonly activeInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey?: string | null;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly terminalOpen: boolean;
  readonly fullScreen?: boolean;
  readonly onRequestClose?: () => void;
  readonly getModelDisabledReason?: (
    instanceId: ProviderInstanceId,
    model: string,
  ) => string | null;
  readonly onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  readonly onManageModelRestrictions?: () => void;
  readonly sharedBackend: SharedBackendModelPickerConfig;
}) {
  const {
    activeInstanceId,
    model,
    lockedProvider,
    lockedContinuationGroupKey,
    instanceEntries,
    keybindings,
    modelOptionsByInstance,
    terminalOpen,
    fullScreen,
    onRequestClose,
    getModelDisabledReason,
    onInstanceModelChange,
    onManageModelRestrictions,
    sharedBackend,
  } = props;

  const [subView, setSubViewState] = useState<SharedBackendPickerSubView>({ kind: "pools" });
  // A shared model change waits here for an explicit Apply; leaving the
  // sub-view drops it.
  const [pendingSharedChange, setPendingSharedChange] = useState<PendingSharedModelChange | null>(
    null,
  );
  const setSubView = useCallback((next: SharedBackendPickerSubView) => {
    setPendingSharedChange(null);
    setSubViewState(next);
  }, []);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [updatingConcurrency, setUpdatingConcurrency] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // The search input drives the list as a combobox; the highlighted option is
  // exposed via aria-activedescendant so arrow keys are announced.
  const listboxId = useId();
  const optionId = (index: number) => `${listboxId}-option-${index}`;

  const visibleEntries = useMemo(
    () => instanceEntries.filter(isProviderInstancePickerVisible),
    [instanceEntries],
  );
  const allProviders = useMemo(
    () => instanceEntries.map((entry) => entry.snapshot),
    [instanceEntries],
  );
  const entryByInstanceId = useMemo(
    () => new Map(instanceEntries.map((entry) => [entry.instanceId, entry])),
    [instanceEntries],
  );

  const matchesLockedProvider = useCallback(
    (entry: ProviderInstanceEntry): boolean => {
      if (lockedProvider === null) return true;
      if (entry.driverKind !== lockedProvider) return false;
      if (!lockedContinuationGroupKey) return true;
      return entry.continuationGroupKey === lockedContinuationGroupKey;
    },
    [lockedContinuationGroupKey, lockedProvider],
  );

  const aggregateSummary = useMemo(
    () => summarizeSharedBackendSnapshot(sharedBackend.snapshot),
    [sharedBackend.snapshot],
  );
  const globalConcurrency = resolveSharedBackendConcurrency(sharedBackend.settings);
  const cacheHitLabel = formatSharedBackendCacheHitRate(aggregateSummary.cacheHitRate);
  const worktreeSummaryLabel =
    aggregateSummary.activeWorktreeCount > 1
      ? formatSharedBackendWorktreeCount(aggregateSummary.activeWorktreeCount)
      : null;

  const poolRows = useMemo((): {
    readonly supporting: ReadonlyArray<SharedPoolRowItem>;
    readonly dedicated: ReadonlyArray<SharedPoolRowItem>;
  } => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    const supporting: SharedPoolRowItem[] = [];
    const dedicated: SharedPoolRowItem[] = [];

    for (const entry of visibleEntries) {
      const supported = isProviderSharedBackendSupported(entry.snapshot);
      const lockedOut = !matchesLockedProvider(entry);
      const selectable = isProviderInstancePickerSelectable(entry) && !lockedOut;
      const options = modelOptionsByInstance.get(entry.instanceId) ?? [];

      if (supported) {
        const summary = selectInstanceSharedBackendSummary(
          sharedBackend.snapshot,
          sharedBackend.settings,
          entry.snapshot,
        );
        const resolvedSelection =
          summary.modelSelection ??
          resolveSharedBackendModelSelection(
            sharedBackend.settings,
            allProviders,
            entry.instanceId,
          );
        const resolvedSlug = resolvedSelection?.model ?? options[0]?.slug ?? null;
        const matchedOption =
          (resolvedSlug ? options.find((item) => item.slug === resolvedSlug) : undefined) ??
          options[0];
        const effectiveModelLabel = matchedOption
          ? getTriggerDisplayModelLabel(matchedOption)
          : (resolvedSlug ?? "Default model");
        const effortLabel = resolveEffortLabelForSelection(entry, resolvedSelection);
        const disabledReason = lockedOut
          ? `${entry.displayName} is unavailable while this provider turn is active.`
          : resolvedSlug
            ? (getModelDisabledReason?.(entry.instanceId, resolvedSlug) ?? null)
            : null;

        if (normalizedQuery.length > 0) {
          const haystack = [
            entry.displayName,
            entry.driverKind,
            effectiveModelLabel,
            resolvedSlug ?? "",
            summary.badgeText,
            "shared backend",
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(normalizedQuery)) continue;
        }

        supporting.push({
          kind: "shared-pool",
          key: `shared:${entry.instanceId}`,
          entry,
          supported: true,
          lockedOut,
          selectable,
          effectiveModelSlug: resolvedSlug,
          effectiveModelLabel,
          effortLabel,
          badgeText: summary.badgeText,
          activeWorktreeCount: summary.activeWorktreeCount,
          disabledReason,
          isSelected: entry.instanceId === activeInstanceId,
        });
      } else {
        const activeOption =
          entry.instanceId === activeInstanceId
            ? options.find((item) => item.slug === model)
            : undefined;
        const defaultModelSlug =
          entry.models.find((item) => item.isDefault)?.slug ?? options[0]?.slug;
        const defaultOption =
          activeOption ??
          (defaultModelSlug ? options.find((item) => item.slug === defaultModelSlug) : undefined) ??
          options[0];
        const effectiveModelLabel = defaultOption
          ? getTriggerDisplayModelLabel(defaultOption)
          : "Dedicated session";

        if (normalizedQuery.length > 0) {
          const modelMatches = options.some((item) =>
            `${item.name} ${item.shortName ?? ""} ${item.slug}`
              .toLowerCase()
              .includes(normalizedQuery),
          );
          const providerMatches = `${entry.displayName} ${entry.driverKind} dedicated session`
            .toLowerCase()
            .includes(normalizedQuery);
          if (!modelMatches && !providerMatches) continue;
        }

        dedicated.push({
          kind: "dedicated-provider",
          key: `dedicated:${entry.instanceId}`,
          entry,
          supported: false,
          lockedOut,
          selectable,
          effectiveModelSlug: defaultOption?.slug ?? null,
          effectiveModelLabel,
          effortLabel: null,
          badgeText: "Dedicated session",
          activeWorktreeCount: 0,
          disabledReason: lockedOut
            ? `${entry.displayName} is unavailable while this provider turn is active.`
            : null,
          isSelected: entry.instanceId === activeInstanceId,
        });
      }
    }

    return { supporting, dedicated };
  }, [
    activeInstanceId,
    allProviders,
    getModelDisabledReason,
    matchesLockedProvider,
    model,
    modelOptionsByInstance,
    searchQuery,
    sharedBackend.settings,
    sharedBackend.snapshot,
    visibleEntries,
  ]);

  const orderedPoolRows = useMemo(
    () => [...poolRows.supporting, ...poolRows.dedicated],
    [poolRows.dedicated, poolRows.supporting],
  );

  // Sub-view model items (for "Change shared model" or "Dedicated provider models").
  const subViewEntry =
    subView.kind === "pools" ? null : (entryByInstanceId.get(subView.instanceId) ?? null);
  const subViewCurrentSharedSelection = useMemo(() => {
    if (subView.kind !== "change-shared-model" || !subViewEntry) return null;
    return resolveSharedBackendModelSelection(
      sharedBackend.settings,
      allProviders,
      subViewEntry.instanceId,
    );
  }, [allProviders, sharedBackend.settings, subView.kind, subViewEntry]);

  const subViewModels = useMemo((): ReadonlyArray<ModelEsque> => {
    if (subView.kind === "pools" || !subViewEntry) return [];
    const options = modelOptionsByInstance.get(subViewEntry.instanceId) ?? [];
    const normalizedQuery = searchQuery.trim().toLowerCase();
    if (normalizedQuery.length === 0) return options;
    return options.filter((item) =>
      `${item.name} ${item.shortName ?? ""} ${item.slug} ${item.subProvider ?? ""}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [modelOptionsByInstance, searchQuery, subView.kind, subViewEntry]);

  const activeListLength = subView.kind === "pools" ? orderedPoolRows.length : subViewModels.length;

  useEffect(() => {
    setHighlightedIndex(0);
  }, [searchQuery, subView]);

  useEffect(() => {
    if (!fullScreen) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [fullScreen, subView]);

  const handleSelectPoolRow = useCallback(
    (row: SharedPoolRowItem) => {
      if (!row.selectable) return;
      if (row.kind === "shared-pool") {
        if (row.disabledReason || !row.effectiveModelSlug) return;
        const options = modelOptionsByInstance.get(row.entry.instanceId) ?? [];
        const resolved =
          resolveSelectableModel(row.entry.driverKind, row.effectiveModelSlug, options) ??
          row.effectiveModelSlug;
        onInstanceModelChange(row.entry.instanceId, resolved);
        return;
      }
      // Dedicated provider: open its model selector sub-view so users retain full per-chat model control.
      setSearchQuery("");
      setSubView({ kind: "dedicated-models", instanceId: row.entry.instanceId });
    },
    [modelOptionsByInstance, onInstanceModelChange, setSubView],
  );

  const handleSelectSubViewModel = useCallback(
    (modelOption: ModelEsque) => {
      if (!subViewEntry) return;
      const disabledReason = getModelDisabledReason?.(subViewEntry.instanceId, modelOption.slug);
      if (disabledReason) return;
      const options = modelOptionsByInstance.get(subViewEntry.instanceId) ?? [];
      const resolvedSlug =
        resolveSelectableModel(subViewEntry.driverKind, modelOption.slug, options) ??
        modelOption.slug;

      if (subView.kind === "change-shared-model") {
        const providerModel = subViewEntry.models.find((item) => item.slug === resolvedSlug);
        if (resolvedSlug === subViewCurrentSharedSelection?.model) {
          // Already the pool's model: nothing to apply.
          setPendingSharedChange(null);
          return;
        }
        const nextSelection = selectModelWithHighEffort(
          subViewCurrentSharedSelection,
          { instanceId: subViewEntry.instanceId, model: resolvedSlug },
          providerModel?.capabilities,
        );
        // Staged, not written: the strip below shows who it reaches and waits for Apply.
        setPendingSharedChange({
          instanceId: subViewEntry.instanceId,
          selection: nextSelection,
          resolvedSlug,
          label: formatSharedBackendModelLabel(subViewEntry, nextSelection),
          affected:
            sharedBackend.previewAffectedChats?.(subViewEntry.instanceId, nextSelection) ?? null,
        });
        return;
      }

      if (subView.kind === "dedicated-models") {
        onInstanceModelChange(subViewEntry.instanceId, resolvedSlug);
      }
    },
    [
      getModelDisabledReason,
      modelOptionsByInstance,
      onInstanceModelChange,
      sharedBackend,
      subView.kind,
      subViewCurrentSharedSelection,
      subViewEntry,
    ],
  );

  const applyPendingSharedChange = useCallback(() => {
    const pending = pendingSharedChange;
    if (!pending) return;
    void sharedBackend.onUpdateInstanceModel(pending.instanceId, pending.selection);
    // Pool-scoped: only a chat already on this pool follows the new model.
    // Chats on other providers stay put; selecting the pool row is a separate choice.
    if (pending.instanceId === activeInstanceId) {
      setPendingSharedChange(null);
      onInstanceModelChange(pending.instanceId, pending.resolvedSlug);
    } else {
      setSearchQuery("");
      setSubView({ kind: "pools" });
    }
  }, [activeInstanceId, onInstanceModelChange, pendingSharedChange, setSubView, sharedBackend]);

  const modelJumpShortcutContext = useMemo(
    () =>
      ({
        terminalFocus: false,
        terminalOpen,
        modelPickerOpen: true,
      }) as const,
    [terminalOpen],
  );

  const jumpTargets = useMemo(() => {
    const labels = new Map<string, string>();
    const keys: Array<() => void> = [];
    const shortcutOptions = {
      platform: typeof navigator === "undefined" ? "" : navigator.platform,
      context: modelJumpShortcutContext,
    };

    if (subView.kind === "pools") {
      let jumpIndex = 0;
      for (const row of orderedPoolRows) {
        if (!row.selectable || row.disabledReason) continue;
        const command = modelPickerJumpCommandForIndex(jumpIndex);
        if (!command) break;
        const label = shortcutLabelForCommand(keybindings, command, shortcutOptions);
        if (label) labels.set(row.key, label);
        keys.push(() => handleSelectPoolRow(row));
        jumpIndex += 1;
      }
    } else if (subViewEntry) {
      let jumpIndex = 0;
      for (const option of subViewModels) {
        if (getModelDisabledReason?.(subViewEntry.instanceId, option.slug)) continue;
        const command = modelPickerJumpCommandForIndex(jumpIndex);
        if (!command) break;
        const label = shortcutLabelForCommand(keybindings, command, shortcutOptions);
        if (label) labels.set(option.slug, label);
        keys.push(() => handleSelectSubViewModel(option));
        jumpIndex += 1;
      }
    }

    return { labels, keys };
  }, [
    getModelDisabledReason,
    handleSelectPoolRow,
    handleSelectSubViewModel,
    keybindings,
    modelJumpShortcutContext,
    orderedPoolRows,
    subView.kind,
    subViewEntry,
    subViewModels,
  ]);

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: typeof navigator === "undefined" ? "" : navigator.platform,
        context: modelJumpShortcutContext,
      });
      const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      const action = jumpTargets.keys[jumpIndex];
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action();
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [jumpTargets.keys, keybindings, modelJumpShortcutContext]);

  const stepConcurrency = async (delta: number) => {
    if (!sharedBackend.onSetConcurrency || updatingConcurrency) return;
    const next = Math.min(
      MAX_SHARED_BACKEND_CONCURRENCY,
      Math.max(MIN_SHARED_BACKEND_CONCURRENCY, globalConcurrency + delta),
    ) as SharedBackendConcurrency;
    if (next === globalConcurrency) return;
    setUpdatingConcurrency(true);
    try {
      await sharedBackend.onSetConcurrency(next);
    } finally {
      setUpdatingConcurrency(false);
    }
  };

  const pendingSummary = pendingSharedChange?.affected
    ? describeSharedBackendAffectedChats(pendingSharedChange.affected, {
        kind: "model",
        targetLabel: pendingSharedChange.label,
      })
    : null;

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (subView.kind !== "pools") {
        setSearchQuery("");
        setSubView({ kind: "pools" });
      } else {
        onRequestClose?.();
      }
      return;
    }
    if (event.key === "ArrowDown" && activeListLength > 0) {
      event.preventDefault();
      event.stopPropagation();
      setHighlightedIndex((current) => (current + 1) % activeListLength);
      return;
    }
    if (event.key === "ArrowUp" && activeListLength > 0) {
      event.preventDefault();
      event.stopPropagation();
      setHighlightedIndex((current) => (current - 1 + activeListLength) % activeListLength);
      return;
    }
    if (event.key === "Enter" && activeListLength > 0) {
      event.preventDefault();
      event.stopPropagation();
      if (subView.kind === "pools") {
        const target = orderedPoolRows[highlightedIndex];
        if (target) handleSelectPoolRow(target);
      } else {
        const target = subViewModels[highlightedIndex];
        // Enter on the staged model applies it; Enter elsewhere stages.
        if (target && pendingSharedChange?.resolvedSlug === target.slug) {
          applyPendingSharedChange();
        } else if (target) {
          handleSelectSubViewModel(target);
        }
      }
      return;
    }
    event.stopPropagation();
  };

  return (
    <TooltipProvider delay={0}>
      <div
        className={cn(
          "relative flex flex-col overflow-hidden text-popover-foreground",
          fullScreen
            ? "size-full overscroll-contain bg-popover pb-[env(safe-area-inset-bottom)]"
            : "dropdown-glass model-picker-surface h-screen max-h-[28rem] w-screen max-w-96 rounded-xl [clip-path:inset(0_round_var(--radius-xl))]",
        )}
        data-model-picker-content="true"
        data-model-picker-mode="shared-backend"
        data-model-picker-full-screen={fullScreen ? "true" : "false"}
      >
        {/* Shared Backend summary banner */}
        <div
          className={cn(
            "shrink-0 border-b border-border/60 bg-foreground/[0.03] px-3 py-2",
            fullScreen && "px-4 py-2.5",
          )}
          data-shared-backend-picker-banner="true"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <LayersIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate font-semibold text-foreground text-xs">Shared Backend</span>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {formatSharedBackendAggregateCounts(aggregateSummary)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {sharedBackend.onSetConcurrency ? (
                <div
                  className="inline-flex items-center rounded-md border border-border/70 bg-background/70"
                  role="group"
                  aria-label="Default slots per pool"
                >
                  <button
                    type="button"
                    aria-label="Decrease shared backend concurrency"
                    disabled={
                      updatingConcurrency || globalConcurrency <= MIN_SHARED_BACKEND_CONCURRENCY
                    }
                    onClick={() => void stepConcurrency(-1)}
                    className="relative inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-l-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
                  >
                    <MinusIcon className="size-3" aria-hidden="true" />
                  </button>
                  <span
                    className="min-w-6 px-1 text-center font-mono text-[11px] font-medium tabular-nums text-foreground"
                    title="Default slots per pool (per-provider overrides win)"
                  >
                    {globalConcurrency}
                  </span>
                  <button
                    type="button"
                    aria-label="Increase shared backend concurrency"
                    disabled={
                      updatingConcurrency || globalConcurrency >= MAX_SHARED_BACKEND_CONCURRENCY
                    }
                    onClick={() => void stepConcurrency(1)}
                    className="relative inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
                  >
                    <PlusIcon className="size-3" aria-hidden="true" />
                  </button>
                </div>
              ) : null}
              {sharedBackend.onOpenSettings ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Shared Backend settings"
                        onClick={() => {
                          onRequestClose?.();
                          sharedBackend.onOpenSettings?.();
                        }}
                        className="relative inline-flex h-5 items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
                      />
                    }
                  >
                    <Settings2Icon className="size-3" aria-hidden="true" />
                    <span className="sr-only sm:not-sr-only">Settings</span>
                  </TooltipTrigger>
                  <TooltipPopup side="top">Open Shared Backend settings</TooltipPopup>
                </Tooltip>
              ) : null}
            </div>
          </div>
          {cacheHitLabel || worktreeSummaryLabel ? (
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-muted-foreground">
              {cacheHitLabel ? (
                <span className="tabular-nums">{cacheHitLabel} cache hit</span>
              ) : null}
              {worktreeSummaryLabel ? (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                  {worktreeSummaryLabel}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Sub-view navigation header */}
        {subView.kind !== "pools" && subViewEntry ? (
          <div className="shrink-0 border-b border-border/60 px-3 py-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setSubView({ kind: "pools" });
                }}
                className="relative inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back
              </button>
              <ProviderInstanceIcon
                driverKind={subViewEntry.driverKind}
                displayName={subViewEntry.displayName}
                accentColor={subViewEntry.accentColor}
                className="size-4"
                iconClassName="size-4"
              />
              <span className="min-w-0 truncate font-medium text-foreground text-xs">
                {subView.kind === "change-shared-model"
                  ? `Change ${subViewEntry.displayName} shared model`
                  : `${subViewEntry.displayName} · Dedicated session`}
              </span>
            </div>
            {subView.kind === "change-shared-model" ? (
              <p
                className="mt-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-4 text-amber-800 dark:text-amber-200"
                data-shared-backend-pool-scope-warning="true"
              >
                Updates the shared backend model for all chats using {subViewEntry.displayName}.
                Active turns finish before rotating.
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Search input */}
        <div className="shrink-0 border-b border-border/60 p-2">
          <div className="flex h-8 min-w-0 items-center gap-2 rounded-lg bg-foreground/[0.05] px-2.5 text-sm transition-colors focus-within:bg-foreground/[0.08]">
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={handleInputKeyDown}
              onMouseDown={(event) => event.stopPropagation()}
              onTouchStart={(event) => event.stopPropagation()}
              placeholder={
                subView.kind === "pools"
                  ? "Filter providers or shared models"
                  : `Search ${subViewEntry?.displayName ?? ""} models`
              }
              aria-label={
                subView.kind === "pools"
                  ? "Filter shared backend providers"
                  : `Search ${subViewEntry?.displayName ?? ""} models`
              }
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={
                highlightedIndex < activeListLength ? optionId(highlightedIndex) : undefined
              }
              className="h-8 min-w-0 flex-1 bg-transparent font-sans text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>

        {/* Main list */}
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-1.5"
          role="listbox"
          id={listboxId}
          aria-label={
            subView.kind === "pools"
              ? "Shared Backend providers"
              : `${subViewEntry?.displayName ?? "Provider"} models`
          }
        >
          {subView.kind === "pools" ? (
            orderedPoolRows.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                No matching providers found.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {poolRows.supporting.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <div className="px-2 pt-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Shared Backend pools
                    </div>
                    {poolRows.supporting.map((row) => {
                      const index = orderedPoolRows.indexOf(row);
                      const isHighlighted = index === highlightedIndex;
                      const jumpLabel = jumpTargets.labels.get(row.key) ?? null;
                      const isDisabled = !row.selectable || Boolean(row.disabledReason);
                      const summary = selectInstanceSharedBackendSummary(
                        sharedBackend.snapshot,
                        sharedBackend.settings,
                        row.entry.snapshot,
                      );

                      return (
                        <div
                          key={row.key}
                          data-shared-backend-provider-row={row.entry.instanceId}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          className={cn(
                            "flex flex-col gap-1.5 rounded-lg border border-transparent px-2 py-2 transition-colors",
                            isHighlighted && !isDisabled && "bg-foreground/[0.06]",
                            row.isSelected && "border-border/70 bg-foreground/[0.04]",
                            isDisabled && "opacity-50",
                          )}
                        >
                          <div className="flex items-start gap-2">
                            <button
                              type="button"
                              id={optionId(index)}
                              role="option"
                              aria-selected={row.isSelected}
                              aria-disabled={isDisabled}
                              disabled={isDisabled}
                              onClick={() => handleSelectPoolRow(row)}
                              className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left outline-none disabled:cursor-not-allowed"
                            >
                              <ProviderInstanceIcon
                                driverKind={row.entry.driverKind}
                                displayName={row.entry.displayName}
                                accentColor={row.entry.accentColor}
                                className="mt-0.5 size-4 shrink-0"
                                iconClassName="size-4"
                              />
                              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate font-medium text-foreground text-xs">
                                    {row.entry.displayName}
                                  </span>
                                  <Badge
                                    variant="outline"
                                    className={cn(
                                      "h-4 shrink-0 px-1.5 py-0 text-[10px] font-medium leading-none",
                                      poolBadgeToneClass({
                                        supported: true,
                                        poolState: summary.poolState,
                                        activeCount: summary.activeThreadCount,
                                        queuedCount: summary.queuedThreadCount,
                                      }),
                                    )}
                                  >
                                    {row.badgeText}
                                  </Badge>
                                </div>
                                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-muted-foreground">
                                  <span className="truncate font-medium text-foreground/85">
                                    {row.effectiveModelLabel}
                                  </span>
                                  {row.effortLabel ? (
                                    <span className="shrink-0">· {row.effortLabel}</span>
                                  ) : null}
                                  {row.activeWorktreeCount > 1 ? (
                                    <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
                                      · <GitBranchIcon className="size-2.5" aria-hidden="true" />
                                      {row.activeWorktreeCount} worktrees
                                    </span>
                                  ) : null}
                                </div>
                                {row.disabledReason ? (
                                  <span className="text-[10px] text-amber-700 dark:text-amber-300">
                                    {row.disabledReason}
                                  </span>
                                ) : null}
                              </div>
                            </button>
                            <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                              {jumpLabel ? (
                                <kbd className="rounded bg-foreground/[0.06] px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                                  {jumpLabel}
                                </kbd>
                              ) : null}
                              {row.disabledReason ? (
                                <LockIcon
                                  className="size-3.5 text-muted-foreground"
                                  aria-hidden="true"
                                />
                              ) : row.isSelected ? (
                                <CheckIcon className="size-3.5 text-primary" aria-hidden="true" />
                              ) : null}
                            </div>
                          </div>
                          {!row.lockedOut && isProviderInstancePickerSelectable(row.entry) ? (
                            <div className="flex items-center justify-end pl-6">
                              <button
                                type="button"
                                data-shared-backend-change-model={row.entry.instanceId}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setSearchQuery("");
                                  setSubView({
                                    kind: "change-shared-model",
                                    instanceId: row.entry.instanceId,
                                  });
                                }}
                                className="relative inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
                              >
                                <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
                                Change shared model
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}

                {poolRows.dedicated.length > 0 ? (
                  <div className="flex flex-col gap-0.5">
                    <div className="px-2 pt-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                      Dedicated sessions
                    </div>
                    {poolRows.dedicated.map((row) => {
                      const index = orderedPoolRows.indexOf(row);
                      const isHighlighted = index === highlightedIndex;
                      const jumpLabel = jumpTargets.labels.get(row.key) ?? null;
                      const isDisabled = !row.selectable || Boolean(row.disabledReason);

                      return (
                        <button
                          key={row.key}
                          type="button"
                          id={optionId(index)}
                          role="option"
                          aria-selected={row.isSelected}
                          aria-disabled={isDisabled}
                          disabled={isDisabled}
                          data-shared-backend-dedicated-row={row.entry.instanceId}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() => handleSelectPoolRow(row)}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                            isHighlighted && !isDisabled && "bg-foreground/[0.06]",
                            row.isSelected && "bg-foreground/[0.04]",
                          )}
                        >
                          <ProviderInstanceIcon
                            driverKind={row.entry.driverKind}
                            displayName={row.entry.displayName}
                            accentColor={row.entry.accentColor}
                            className="size-4 shrink-0"
                            iconClassName="size-4"
                          />
                          <div className="flex min-w-0 flex-1 flex-col">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-medium text-foreground text-xs">
                                {row.entry.displayName}
                              </span>
                              <Badge
                                variant="outline"
                                className="h-4 shrink-0 border-border/70 bg-muted/50 px-1.5 py-0 text-[10px] font-medium leading-none text-muted-foreground"
                              >
                                Dedicated session
                              </Badge>
                            </div>
                            <span className="truncate text-[11px] text-muted-foreground">
                              {row.effectiveModelLabel}
                            </span>
                          </div>
                          {jumpLabel ? (
                            <kbd className="rounded bg-foreground/[0.06] px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {jumpLabel}
                            </kbd>
                          ) : null}
                          {row.isSelected ? (
                            <CheckIcon
                              className="size-3.5 shrink-0 text-primary"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronRightIcon
                              className="size-3.5 shrink-0 text-muted-foreground/70"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            )
          ) : subViewModels.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-muted-foreground">
              No models found.
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {subViewModels.map((option, index) => {
                const isHighlighted = index === highlightedIndex;
                const disabledReason = subViewEntry
                  ? (getModelDisabledReason?.(subViewEntry.instanceId, option.slug) ?? null)
                  : null;
                const isSelected =
                  subView.kind === "change-shared-model"
                    ? (pendingSharedChange?.resolvedSlug ??
                        subViewCurrentSharedSelection?.model) === option.slug
                    : subViewEntry?.instanceId === activeInstanceId && model === option.slug;
                const jumpLabel = jumpTargets.labels.get(option.slug) ?? null;

                return (
                  <button
                    key={option.slug}
                    type="button"
                    id={optionId(index)}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={Boolean(disabledReason)}
                    disabled={Boolean(disabledReason)}
                    data-shared-backend-model-option={option.slug}
                    onMouseEnter={() => setHighlightedIndex(index)}
                    onClick={() => handleSelectSubViewModel(option)}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45",
                      isHighlighted && !disabledReason && "bg-foreground/[0.06]",
                    )}
                  >
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        isSelected ? "font-medium text-foreground" : "text-foreground/90",
                      )}
                    >
                      {getDisplayModelName(option, { preferShortName: true })}
                    </span>
                    {jumpLabel ? (
                      <kbd className="rounded bg-foreground/[0.06] px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {jumpLabel}
                      </kbd>
                    ) : null}
                    {disabledReason ? (
                      <LockIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    ) : isSelected ? (
                      <CheckIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Staged shared model change: nothing is written until Apply. */}
        {subView.kind === "change-shared-model" &&
        subViewEntry &&
        pendingSharedChange?.instanceId === subViewEntry.instanceId ? (
          <div
            className={cn(
              "shrink-0 border-t border-border/60 bg-foreground/[0.03] px-3 py-2 text-xs",
              fullScreen && "px-4",
            )}
            data-shared-backend-pending-change={subViewEntry.instanceId}
          >
            <div role="status">
              {pendingSummary ? (
                <>
                  <p className="font-medium text-foreground">{pendingSummary.headline}</p>
                  {pendingSummary.detail ? (
                    <p className="mt-0.5 text-muted-foreground">{pendingSummary.detail}</p>
                  ) : null}
                </>
              ) : (
                <p className="font-medium text-foreground">
                  Switch every chat on the {subViewEntry.displayName} pool to{" "}
                  {pendingSharedChange.label}? Working chats finish their current turn first.
                </p>
              )}
            </div>
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setPendingSharedChange(null)}
                className="relative inline-flex h-6 items-center rounded-md px-2 font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={applyPendingSharedChange}
                data-shared-backend-apply-model="true"
                className="relative inline-flex h-6 items-center rounded-md bg-primary px-2 font-medium text-primary-foreground transition-colors hover:bg-primary/90 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
              >
                Apply
              </button>
            </div>
          </div>
        ) : null}

        {/* Model restrictions footer */}
        {onManageModelRestrictions ? (
          <div className={cn("shrink-0 border-t border-border/60 p-1", fullScreen && "px-2")}>
            <button
              type="button"
              className="relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-muted-foreground text-xs outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:bg-foreground/[0.05] focus-visible:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1.5 pointer-coarse:after:inset-x-0"
              onClick={() => {
                onRequestClose?.();
                onManageModelRestrictions();
              }}
            >
              <ShieldIcon aria-hidden="true" className="size-3.5 shrink-0 pointer-coarse:size-4" />
              <span className="flex-1">Model restrictions</span>
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
            </button>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  );
});
