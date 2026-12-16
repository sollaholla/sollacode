import { isSharedBackendChatMode } from "@t3tools/client-runtime/state/shared-backend-selectors";
import { useEnvironment } from "../../state/environments";
import type { RequestProviderAccountAction } from "./providerAccountActions";
import {
  SharedBackendModelPickerView,
  type SharedBackendModelPickerConfig,
} from "./SharedBackendModelPickerView";
import {
  type EnvironmentId,
  type ProviderInstanceId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { memo, useMemo, useState, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  ChevronRightIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldIcon,
} from "lucide-react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ModelListRow } from "./ModelListRow";
import { ModelPickerProviderTabs } from "./ModelPickerProviderTabs";
import { isModelPickerNewModel } from "./modelPickerModelHighlights";
import { buildModelPickerSearchText, scoreModelPickerSearch } from "./modelPickerSearch";
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxListVirtualized } from "../ui/combobox";
import { ModelEsque } from "./providerIconUtils";
import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import { useClientSettings, useUpdateClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { TooltipProvider } from "../ui/tooltip";
import {
  isProviderInstancePickerSelectable,
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { providerModelKey, sortProviderModelItems } from "../../modelOrdering";
import { providerNeedsAccountRepair } from "./providerAccountActions";
import { describeProviderModelAccess } from "./providerModelAccess";
import {
  accountMeterWindows,
  deriveProviderUsageSummaries,
  ProviderUsageAccountMeters,
} from "./ProviderUsageBar";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { useProviderUsageStore } from "../../providerUsageStore";

function CodexCatalogRefresh({
  environmentId,
  entry,
}: {
  environmentId: EnvironmentId;
  entry: ProviderInstanceEntry;
}) {
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failedAt, setFailedAt] = useState<string | null>(null);
  const { instanceId, snapshot } = entry;
  const failed =
    failedAt === snapshot.checkedAt ||
    snapshot.status === "error" ||
    (snapshot.installed && snapshot.status === "warning");
  const label = pending
    ? "Refreshing Codex models"
    : failed
      ? "Retry refreshing Codex models"
      : "Refresh Codex models";

  async function refreshModels() {
    setPending(true);
    try {
      const result = await refresh({ environmentId, input: { instanceId } });
      // The config subscription owns the list. Never copy an RPC response
      // into picker state, especially after switching environments.
      const updated =
        result._tag === "Success"
          ? result.value.providers.find(
              (provider) =>
                provider.instanceId === instanceId && provider.driver === entry.driverKind,
            )
          : undefined;
      // Registry recovery can return a cached snapshot even on RPC success.
      setFailedAt(
        updated?.status === "ready" && updated.checkedAt !== snapshot.checkedAt
          ? null
          : snapshot.checkedAt,
      );
    } catch {
      setFailedAt(snapshot.checkedAt);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size={failed || pending ? "xs" : "icon-sm"}
        aria-label={label}
        title={label}
        aria-busy={pending}
        aria-disabled={pending}
        onClick={() => {
          if (!pending) void refreshModels();
        }}
      >
        <RefreshCwIcon aria-hidden className="size-3.5" />
        {pending ? "Refreshing…" : failed ? "Refresh failed. Retry" : null}
      </Button>
      <span role="status" className="sr-only">
        {pending
          ? "Refreshing Codex models"
          : failed
            ? "Codex model refresh failed. Try again."
            : ""}
      </span>
    </>
  );
}

type ModelPickerItem = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  instanceAccentColor?: string | undefined;
  continuationGroupKey?: string | undefined;
};

const EMPTY_MODEL_JUMP_LABELS = new Map<string, string>();

// Split a `${instanceId}:${slug}` combobox key back into its pieces. Slugs
// can contain colons (e.g. some vendor model ids), so we only split on the
// first colon — anything after that is the slug.
function splitInstanceModelKey(key: string): { instanceId: ProviderInstanceId; slug: string } {
  const colonIndex = key.indexOf(":");
  if (colonIndex === -1) {
    return { instanceId: key as ProviderInstanceId, slug: "" };
  }
  return {
    instanceId: key.slice(0, colonIndex) as ProviderInstanceId,
    slug: key.slice(colonIndex + 1),
  };
}

/**
 * Pick the tab that should be active when the model picker opens.
 *
 * When the thread's current provider instance is unknown, disabled, or
 * unavailable on this environment, opening on that missing id leaves no tab
 * selected and an empty model list. Fall back to Favorites (when at least one
 * favorite is selectable) or to the first compatible selectable/visible
 * provider so the user can immediately switch away from the unavailable one.
 */
export function resolveInitialModelPickerInstanceId(input: {
  readonly activeInstanceId: ProviderInstanceId;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey?: string | null;
  readonly hasFavorites: boolean;
  readonly hasSelectableFavorites?: boolean;
}): ProviderInstanceId | "favorites" {
  const matchesLock = (entry: ProviderInstanceEntry): boolean => {
    if (input.lockedProvider === null) return true;
    if (entry.driverKind !== input.lockedProvider) return false;
    if (!input.lockedContinuationGroupKey) return true;
    return entry.continuationGroupKey === input.lockedContinuationGroupKey;
  };
  const activeEntry = input.instanceEntries.find(
    (entry) => entry.instanceId === input.activeInstanceId,
  );
  const activeIsSelectable =
    activeEntry !== undefined &&
    isProviderInstancePickerSelectable(activeEntry) &&
    matchesLock(activeEntry);
  const activeIsVisible =
    activeEntry !== undefined &&
    isProviderInstancePickerVisible(activeEntry) &&
    matchesLock(activeEntry);
  const fallbackInstanceId =
    input.instanceEntries.find(
      (entry) => isProviderInstancePickerSelectable(entry) && matchesLock(entry),
    )?.instanceId ??
    input.instanceEntries.find(
      (entry) => isProviderInstancePickerVisible(entry) && matchesLock(entry),
    )?.instanceId ??
    input.activeInstanceId;

  if (input.lockedProvider !== null) {
    return activeIsSelectable || activeIsVisible ? input.activeInstanceId : fallbackInstanceId;
  }
  if (input.hasFavorites && (activeIsSelectable || input.hasSelectableFavorites !== false)) {
    return "favorites";
  }
  return activeIsSelectable ? input.activeInstanceId : fallbackInstanceId;
}

export interface ModelPickerContentProps {
  /** The instance currently selected in the composer (combobox "value"). */
  activeInstanceId: ProviderInstanceId;
  model: string;
  /**
   * When set, the picker is locked to the given driver kind — typically
   * because the user is editing a previously-sent message and can't change
   * which driver served the turn. Multiple instances of the same kind
   * remain selectable (e.g. locked to `codex` still lets the user switch
   * between the default Codex and a custom Codex Personal).
   */
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  /**
   * All configured provider instances in display order. Used to render
   * the sidebar (one button per instance) and to resolve display names
   * for the locked-mode header.
   */
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings?: ResolvedKeybindingsConfig;
  /**
   * Model options per instance. Keyed by `ProviderInstanceId` so the
   * default Codex instance and any custom Codex instances each have their
   * own list (custom instances typically start with the same built-in
   * model set but are free to diverge via customModels).
   */
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  terminalOpen: boolean;
  fullScreen?: boolean;
  onRequestClose?: () => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (instanceId: ProviderInstanceId, model: string) => void;
  /** Where the usage readings shown above each account's models were recorded. */
  environmentId?: EnvironmentId;
  /** Opens the provider's account screen. Absent where there is nowhere to send them. */
  onSwitchProviderAccount?: RequestProviderAccountAction;
  /** Opens the thread's model restrictions. Renders the footer link when set. */
  onManageModelRestrictions?: () => void;
  /** Opt-in Shared Backend configuration for chat composers; omitted for non-chat pickers. */
  sharedBackend?: SharedBackendModelPickerConfig | undefined;
}

export const ModelPickerContent = memo(function ModelPickerContent(props: ModelPickerContentProps) {
  if (props.sharedBackend && isSharedBackendChatMode(props.sharedBackend.settings)) {
    return (
      <SharedBackendModelPickerView
        activeInstanceId={props.activeInstanceId}
        model={props.model}
        lockedProvider={props.lockedProvider}
        lockedContinuationGroupKey={props.lockedContinuationGroupKey ?? null}
        instanceEntries={props.instanceEntries}
        keybindings={props.keybindings ?? []}
        modelOptionsByInstance={props.modelOptionsByInstance}
        terminalOpen={props.terminalOpen}
        {...(props.fullScreen !== undefined ? { fullScreen: props.fullScreen } : {})}
        {...(props.onRequestClose ? { onRequestClose: props.onRequestClose } : {})}
        {...(props.getModelDisabledReason
          ? { getModelDisabledReason: props.getModelDisabledReason }
          : {})}
        onInstanceModelChange={props.onInstanceModelChange}
        {...(props.onManageModelRestrictions
          ? { onManageModelRestrictions: props.onManageModelRestrictions }
          : {})}
        sharedBackend={props.sharedBackend}
      />
    );
  }
  return <StandardModelPickerContent {...props} />;
});

const StandardModelPickerContent = memo(function StandardModelPickerContent(
  props: ModelPickerContentProps,
) {
  const {
    keybindings: providedKeybindings,
    modelOptionsByInstance,
    instanceEntries,
    getModelDisabledReason,
    onInstanceModelChange,
  } = props;
  const [searchQuery, setSearchQuery] = useState("");
  const [showTopScrollFade, setShowTopScrollFade] = useState(false);
  const [showBottomScrollFade, setShowBottomScrollFade] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<LegendListRef | null>(null);
  const highlightedModelKeyRef = useRef<string | null>(null);
  const favorites = useClientSettings((s) => s.favorites ?? []);
  const persistedUsageByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const [selectedInstanceId, setSelectedInstanceId] = useState<ProviderInstanceId | "favorites">(
    () => {
      const selectableIds = new Set(
        instanceEntries.filter(isProviderInstancePickerSelectable).map((entry) => entry.instanceId),
      );
      const hasSelectableFavorites = favorites.some((fav) => selectableIds.has(fav.provider));
      return resolveInitialModelPickerInstanceId({
        activeInstanceId: props.activeInstanceId,
        instanceEntries,
        lockedProvider: props.lockedProvider,
        lockedContinuationGroupKey: props.lockedContinuationGroupKey ?? null,
        hasFavorites: favorites.length > 0,
        hasSelectableFavorites,
      });
    },
  );
  const keybindings = useMemo<ResolvedKeybindingsConfig>(
    () => providedKeybindings ?? [],
    [providedKeybindings],
  );
  const updateSettings = useUpdateClientSettings();

  const focusSearchInput = useCallback(() => {
    searchInputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleSelectInstance = useCallback(
    (instanceId: ProviderInstanceId | "favorites") => {
      setSelectedInstanceId(instanceId);
      // Keep typing-to-search on desktop. On a phone, focusing the field would
      // raise the keyboard over the list the person just asked to see.
      if (props.fullScreen) {
        return;
      }
      window.requestAnimationFrame(() => {
        focusSearchInput();
      });
    },
    [focusSearchInput, props.fullScreen],
  );

  useLayoutEffect(() => {
    if (props.fullScreen) {
      return;
    }
    focusSearchInput();
    const frame = window.requestAnimationFrame(() => {
      focusSearchInput();
    });
    const timeout = window.setTimeout(() => {
      focusSearchInput();
    }, 0);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };
  }, [focusSearchInput, props.fullScreen]);

  // Create a Set for efficient lookup. Favorites are keyed by
  // `${instanceId}:${slug}`; the storage schema widened from ProviderDriverKind
  // to ProviderInstanceId so pre-migration favorites keyed by driver slugs
  // (e.g. `"codex:gpt-5"`) still resolve — the default instance id equals
  // the driver slug.
  const favoritesSet = useMemo(() => {
    return new Set(favorites.map((fav) => providerModelKey(fav.provider, fav.model)));
  }, [favorites]);

  /**
   * Lookup table keyed by `instanceId`. Used for display name + driver
   * kind enrichment and for `ready`/enabled filtering before flattening
   * models into the search list.
   */
  const entryByInstanceId = useMemo(
    () => new Map(instanceEntries.map((entry) => [entry.instanceId, entry])),
    [instanceEntries],
  );
  const matchesLockedProvider = useCallback(
    (entry: Pick<ProviderInstanceEntry, "driverKind" | "continuationGroupKey">): boolean => {
      if (props.lockedProvider === null) return true;
      if (entry.driverKind !== props.lockedProvider) return false;
      if (!props.lockedContinuationGroupKey) return true;
      return entry.continuationGroupKey === props.lockedContinuationGroupKey;
    },
    [props.lockedContinuationGroupKey, props.lockedProvider],
  );

  const selectableInstanceSet = useMemo(() => {
    const selectable = new Set<ProviderInstanceId>();
    for (const entry of instanceEntries) {
      if (isProviderInstancePickerSelectable(entry)) {
        selectable.add(entry.instanceId);
      }
    }
    return selectable;
  }, [instanceEntries]);

  // Flatten models into a searchable array. One pass over the
  // instance-keyed map; each model carries its instance id + driver kind
  // so the list row can render the right icon and display name without
  // another lookup.
  const flatModels = useMemo(() => {
    const out: ModelPickerItem[] = [];
    for (const [instanceId, models] of modelOptionsByInstance) {
      const entry = entryByInstanceId.get(instanceId);
      if (!entry) {
        // Instance disappeared between renders (configuration change). Skip
        // its models — stale options shouldn't appear in the picker.
        continue;
      }
      if (!selectableInstanceSet.has(instanceId)) {
        continue;
      }
      for (const model of models) {
        out.push({
          slug: model.slug,
          name: model.name,
          ...(model.shortName ? { shortName: model.shortName } : {}),
          ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          instanceId,
          driverKind: entry.driverKind,
          instanceDisplayName: entry.displayName,
          ...(entry.accentColor ? { instanceAccentColor: entry.accentColor } : {}),
          ...(entry.continuationGroupKey
            ? { continuationGroupKey: entry.continuationGroupKey }
            : {}),
        });
      }
    }
    return out;
  }, [modelOptionsByInstance, entryByInstanceId, selectableInstanceSet]);

  const isLocked = props.lockedProvider !== null;
  const isSearching = searchQuery.trim().length > 0;
  const lockedDisabledInstanceIds = useMemo(() => {
    if (!isLocked) {
      return undefined;
    }
    const disabled = new Set<ProviderInstanceId>();
    for (const entry of instanceEntries) {
      if (!matchesLockedProvider(entry)) {
        disabled.add(entry.instanceId);
      }
    }
    return disabled;
  }, [instanceEntries, isLocked, matchesLockedProvider]);
  const sidebarInstanceEntries = useMemo(() => {
    const enabledEntries = instanceEntries.filter(isProviderInstancePickerVisible);
    if (!isLocked) {
      return enabledEntries;
    }
    const available: ProviderInstanceEntry[] = [];
    const disabled: ProviderInstanceEntry[] = [];
    for (const entry of enabledEntries) {
      if (matchesLockedProvider(entry)) {
        available.push(entry);
      } else {
        disabled.push(entry);
      }
    }
    return [...available, ...disabled];
  }, [instanceEntries, isLocked, matchesLockedProvider]);
  const showProviderTabs = !isSearching && sidebarInstanceEntries.length > 0;
  // Lists that mix providers lead each row with its provider icon. Two
  // instances of one driver share an icon, so their rows also name the instance.
  const isMixedList = isSearching || selectedInstanceId === "favorites";
  const ambiguousDriverKinds = useMemo(() => {
    const seen = new Set<ProviderDriverKind>();
    const ambiguous = new Set<ProviderDriverKind>();
    for (const entry of instanceEntries) {
      if (!selectableInstanceSet.has(entry.instanceId)) continue;
      if (seen.has(entry.driverKind)) ambiguous.add(entry.driverKind);
      seen.add(entry.driverKind);
    }
    return ambiguous;
  }, [instanceEntries, selectableInstanceSet]);

  const instanceOrder = useMemo(
    () => instanceEntries.map((entry) => entry.instanceId),
    [instanceEntries],
  );

  // Filter models based on search query and selected instance
  const filteredModels = useMemo(() => {
    let result = flatModels;

    // Apply tokenized fuzzy search across the combined provider/model search fields.
    if (searchQuery.trim()) {
      const rankedMatches = result
        .map((model) => ({
          model,
          score: scoreModelPickerSearch(
            {
              name: model.name,
              ...(model.shortName ? { shortName: model.shortName } : {}),
              ...(model.subProvider ? { subProvider: model.subProvider } : {}),
              driverKind: model.driverKind,
              providerDisplayName: model.instanceDisplayName,
              isFavorite: favoritesSet.has(providerModelKey(model.instanceId, model.slug)),
            },
            searchQuery,
          ),
          isFavorite: favoritesSet.has(providerModelKey(model.instanceId, model.slug)),
          tieBreaker: buildModelPickerSearchText({
            name: model.name,
            ...(model.shortName ? { shortName: model.shortName } : {}),
            ...(model.subProvider ? { subProvider: model.subProvider } : {}),
            driverKind: model.driverKind,
            providerDisplayName: model.instanceDisplayName,
          }),
        }))
        .filter(
          (
            rankedModel,
          ): rankedModel is {
            model: ModelPickerItem;
            score: number;
            isFavorite: boolean;
            tieBreaker: string;
          } => rankedModel.score !== null,
        );

      // When searching, we only respect locked provider (by driver kind),
      // ignoring sidebar selection so account-scoped searches can find a
      // model before the user chooses a specific instance rail item.
      if (props.lockedProvider !== null) {
        const lockedProviderMatches: Array<(typeof rankedMatches)[number]> = [];
        for (const rankedModel of rankedMatches) {
          if (matchesLockedProvider(rankedModel.model)) {
            lockedProviderMatches.push(rankedModel);
          }
        }
        return lockedProviderMatches
          .toSorted((a, b) => {
            const scoreDelta = a.score - b.score;
            if (scoreDelta !== 0) {
              return scoreDelta;
            }
            if (a.isFavorite !== b.isFavorite) {
              return a.isFavorite ? -1 : 1;
            }
            return a.tieBreaker.localeCompare(b.tieBreaker);
          })
          .map((rankedModel) => rankedModel.model);
      }

      return rankedMatches
        .toSorted((a, b) => {
          const scoreDelta = a.score - b.score;
          if (scoreDelta !== 0) {
            return scoreDelta;
          }
          if (a.isFavorite !== b.isFavorite) {
            return a.isFavorite ? -1 : 1;
          }
          return a.tieBreaker.localeCompare(b.tieBreaker);
        })
        .map((rankedModel) => rankedModel.model);
    }

    if (props.lockedProvider !== null) {
      result = result.filter((m) => matchesLockedProvider(m));
      if (selectedInstanceId === "favorites") {
        result = result.filter((m) => favoritesSet.has(providerModelKey(m.instanceId, m.slug)));
      } else {
        result = result.filter((m) => m.instanceId === selectedInstanceId);
      }
    } else if (selectedInstanceId === "favorites") {
      result = result.filter((m) => favoritesSet.has(providerModelKey(m.instanceId, m.slug)));
    } else {
      result = result.filter((m) => m.instanceId === selectedInstanceId);
    }

    return sortProviderModelItems(result, {
      favoriteModelKeys: favoritesSet,
      groupFavorites: selectedInstanceId !== "favorites",
      instanceOrder: selectedInstanceId === "favorites" ? instanceOrder : [],
    });
  }, [
    favoritesSet,
    flatModels,
    instanceOrder,
    matchesLockedProvider,
    props.lockedProvider,
    searchQuery,
    selectedInstanceId,
  ]);

  const handleModelSelect = useCallback(
    (modelSlug: string, instanceId: ProviderInstanceId) => {
      if (getModelDisabledReason?.(instanceId, modelSlug)) {
        return;
      }
      const options = modelOptionsByInstance.get(instanceId);
      if (!options) {
        return;
      }
      const entry = entryByInstanceId.get(instanceId);
      if (!entry) {
        return;
      }
      // `resolveSelectableModel` uses the driver kind for normalization
      // (slug casing etc.). Custom instances share their driver's
      // normalization rules, so pass the driver kind here.
      const resolvedModel = resolveSelectableModel(entry.driverKind, modelSlug, options);
      if (resolvedModel) {
        onInstanceModelChange(instanceId, resolvedModel);
      }
    },
    [entryByInstanceId, getModelDisabledReason, modelOptionsByInstance, onInstanceModelChange],
  );

  const toggleFavorite = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      const newFavorites = [...favorites];
      const index = newFavorites.findIndex((f) => f.provider === instanceId && f.model === model);
      if (index >= 0) {
        newFavorites.splice(index, 1);
      } else {
        newFavorites.push({ provider: instanceId, model });
      }
      updateSettings({ favorites: newFavorites });
    },
    [favorites, updateSettings],
  );

  const modelJumpCommandByKey = useMemo(() => {
    const mapping = new Map<
      string,
      NonNullable<ReturnType<typeof modelPickerJumpCommandForIndex>>
    >();
    let selectableModelIndex = 0;
    for (const model of filteredModels) {
      if (getModelDisabledReason?.(model.instanceId, model.slug)) {
        continue;
      }
      const jumpCommand = modelPickerJumpCommandForIndex(selectableModelIndex);
      if (!jumpCommand) {
        return mapping;
      }
      mapping.set(`${model.instanceId}:${model.slug}`, jumpCommand);
      selectableModelIndex += 1;
    }
    return mapping;
  }, [filteredModels, getModelDisabledReason]);
  const modelJumpModelKeys = useMemo(
    () => [...modelJumpCommandByKey.keys()],
    [modelJumpCommandByKey],
  );
  const allModelKeys = useMemo(
    (): string[] => flatModels.map((model) => `${model.instanceId}:${model.slug}`),
    [flatModels],
  );
  const filteredModelKeys = useMemo(
    (): string[] => filteredModels.map((model) => `${model.instanceId}:${model.slug}`),
    [filteredModels],
  );
  const filteredModelByKey = useMemo(
    (): ReadonlyMap<string, ModelPickerItem> =>
      new Map(filteredModels.map((model) => [`${model.instanceId}:${model.slug}`, model] as const)),
    [filteredModels],
  );
  const updateModelListScrollFades = useCallback(() => {
    const scrollElement = modelListRef.current?.getScrollableNode();
    if (!(scrollElement instanceof HTMLElement)) {
      return;
    }
    const maxScrollOffset = Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
    setShowTopScrollFade(scrollElement.scrollTop > 1);
    setShowBottomScrollFade(maxScrollOffset - scrollElement.scrollTop > 1);
  }, []);
  // Why this provider's pane is empty, when the reason is something the person
  // can act on. Only for a single provider's pane: across "Favorites" or a
  // search there is no one provider to explain.
  const accountEnvironment = useEnvironment(props.environmentId ?? null);
  const emptyPaneNotice = useMemo(() => {
    if (isSearching || selectedInstanceId === "favorites") {
      return null;
    }
    const entry = instanceEntries.find((item) => item.instanceId === selectedInstanceId);
    if (filteredModelKeys.length > 0 && !providerNeedsAccountRepair(entry?.snapshot)) return null;
    return describeProviderModelAccess(entry?.snapshot, {
      ...(accountEnvironment ? { environmentLabel: accountEnvironment.label } : {}),
      canSwitchAccount: props.onSwitchProviderAccount !== undefined,
    });
  }, [
    accountEnvironment,
    filteredModelKeys.length,
    isSearching,
    selectedInstanceId,
    instanceEntries,
    props.onSwitchProviderAccount,
  ]);
  const modelJumpShortcutContext = useMemo(
    () =>
      ({
        terminalFocus: false,
        terminalOpen: props.terminalOpen,
        modelPickerOpen: true,
      }) as const,
    [props.terminalOpen],
  );
  const modelJumpLabelByKey = useMemo((): ReadonlyMap<string, string> => {
    if (modelJumpCommandByKey.size === 0) {
      return EMPTY_MODEL_JUMP_LABELS;
    }
    const shortcutLabelOptions = {
      platform: navigator.platform,
      context: modelJumpShortcutContext,
    };
    const mapping = new Map<string, string>();
    for (const [modelKey, command] of modelJumpCommandByKey) {
      const label = shortcutLabelForCommand(keybindings, command, shortcutLabelOptions);
      if (label) {
        mapping.set(modelKey, label);
      }
    }
    return mapping.size > 0 ? mapping : EMPTY_MODEL_JUMP_LABELS;
  }, [keybindings, modelJumpCommandByKey, modelJumpShortcutContext]);

  // Everything a row reads besides its own model. The list skips re-rendering
  // a row whose model and index are unchanged unless this changes, so a model
  // that stays first when switching to Favorites would keep its old look.
  const listRenderInputs = useMemo(
    () => ({ favoritesSet, isMixedList, ambiguousDriverKinds, modelJumpLabelByKey }),
    [ambiguousDriverKinds, favoritesSet, isMixedList, modelJumpLabelByKey],
  );

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) {
        return;
      }

      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: modelJumpShortcutContext,
      });
      const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) {
        return;
      }

      const targetModelKey = modelJumpModelKeys[jumpIndex];
      if (!targetModelKey) {
        return;
      }
      const { instanceId, slug } = splitInstanceModelKey(targetModelKey);
      event.preventDefault();
      event.stopPropagation();
      handleModelSelect(slug, instanceId);
    };

    window.addEventListener("keydown", onWindowKeyDown, true);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [handleModelSelect, keybindings, modelJumpModelKeys, modelJumpShortcutContext]);

  useLayoutEffect(() => {
    setShowTopScrollFade(false);
    setShowBottomScrollFade(filteredModelKeys.length > 5);
    let nestedFrame = 0;
    const frame = window.requestAnimationFrame(() => {
      updateModelListScrollFades();
      nestedFrame = window.requestAnimationFrame(updateModelListScrollFades);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(nestedFrame);
    };
  }, [filteredModelKeys, updateModelListScrollFades]);

  const currentModelKey = `${props.activeInstanceId}:${props.model}`;
  const comboboxValue = allModelKeys.includes(currentModelKey) ? currentModelKey : null;
  // The selected account's limits sit above its models, so choosing between
  // two logins of one provider shows which has room without leaving the picker.
  const selectedEntry =
    selectedInstanceId === "favorites" ? undefined : entryByInstanceId.get(selectedInstanceId);
  const selectedUsageEntry = isSearching ? undefined : selectedEntry;
  const selectedUsage = useMemo(
    () =>
      selectedUsageEntry === undefined
        ? undefined
        : deriveProviderUsageSummaries(
            [selectedUsageEntry.snapshot],
            [],
            persistedUsageByAccountKey,
            Date.now(),
            props.environmentId,
          ).find((summary) => accountMeterWindows(summary).length > 0),
    [persistedUsageByAccountKey, props.environmentId, selectedUsageEntry],
  );

  return (
    <TooltipProvider delay={0}>
      <div
        className={cn(
          "relative flex flex-col overflow-hidden text-popover-foreground",
          props.fullScreen
            ? "size-full overscroll-contain bg-popover pb-[env(safe-area-inset-bottom)]"
            : "dropdown-glass model-picker-surface h-screen max-h-[26rem] w-screen max-w-90 rounded-xl [clip-path:inset(0_round_var(--radius-xl))]",
        )}
        data-model-picker-content="true"
        data-model-picker-full-screen={props.fullScreen ? "true" : "false"}
      >
        <Combobox
          inline
          items={allModelKeys}
          filteredItems={filteredModelKeys}
          filter={null}
          autoHighlight
          open
          virtualized
          value={comboboxValue}
          onItemHighlighted={(modelKey, eventDetails) => {
            highlightedModelKeyRef.current = typeof modelKey === "string" ? modelKey : null;
            if (eventDetails.reason === "keyboard" && eventDetails.index >= 0) {
              void modelListRef.current?.scrollIndexIntoView?.({
                index: eventDetails.index,
                animated: false,
              });
            }
          }}
          onValueChange={(modelKey) => {
            if (typeof modelKey !== "string") {
              return;
            }
            const { instanceId, slug } = splitInstanceModelKey(modelKey);
            handleModelSelect(slug, instanceId);
          }}
        >
          <div className="shrink-0 border-b border-border/60">
            <div
              className={cn("flex items-center gap-1 p-2", props.fullScreen && "px-4 pt-1 pb-3")}
            >
              <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-foreground/[0.05] px-2.5 text-sm transition-colors focus-within:bg-foreground/[0.08] pointer-coarse:h-10 pointer-coarse:px-3 pointer-coarse:text-base">
                <SearchIcon
                  aria-hidden
                  className="size-3.5 shrink-0 text-muted-foreground pointer-coarse:size-4"
                />
                <ComboboxInput
                  ref={searchInputRef}
                  className="[&_input]:h-8 [&_input]:px-0 [&_input]:font-sans [&_input]:leading-8 pointer-coarse:[&_input]:h-10 pointer-coarse:[&_input]:leading-10"
                  inputClassName="rounded-none bg-transparent"
                  placeholder="Search models"
                  showTrigger={false}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      props.onRequestClose?.();
                      return;
                    }
                    if (e.key === "Enter" && !emptyPaneNotice && highlightedModelKeyRef.current) {
                      (
                        e as typeof e & { preventBaseUIHandler?: () => void }
                      ).preventBaseUIHandler?.();
                      e.preventDefault();
                      e.stopPropagation();
                      const { instanceId, slug } = splitInstanceModelKey(
                        highlightedModelKeyRef.current,
                      );
                      handleModelSelect(slug, instanceId);
                      return;
                    }
                    e.stopPropagation();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                  size="sm"
                  unstyled
                />
              </div>
              {props.environmentId &&
                selectedEntry?.enabled &&
                selectedEntry.driverKind === "codex" && (
                  <CodexCatalogRefresh
                    key={JSON.stringify([props.environmentId, selectedEntry.instanceId])}
                    environmentId={props.environmentId}
                    entry={selectedEntry}
                  />
                )}
            </div>

            {showProviderTabs && (
              <ModelPickerProviderTabs
                className={props.fullScreen ? "px-4 pb-3" : undefined}
                selectedInstanceId={selectedInstanceId}
                onSelectInstance={handleSelectInstance}
                instanceEntries={sidebarInstanceEntries}
                showFavorites
                {...(lockedDisabledInstanceIds
                  ? {
                      disabledInstanceIds: lockedDisabledInstanceIds,
                      getDisabledInstanceTooltip: (entry: ProviderInstanceEntry) =>
                        `${entry.displayName} is unavailable while this provider turn is active.`,
                    }
                  : {})}
              />
            )}
            {selectedUsage ? (
              <div
                className={cn("px-3 pb-2.5", props.fullScreen && "px-4 pb-3")}
                data-model-picker-usage={selectedUsage.provider.instanceId}
              >
                <ProviderUsageAccountMeters summary={selectedUsage} />
              </div>
            ) : null}
          </div>

          {/* Model list. When a provider's pane is empty for a reason worth
              explaining, the notice takes the list's place. */}
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {emptyPaneNotice ? (
              <div
                className="h-full overflow-y-auto px-6 pt-8 text-center"
                data-model-picker-empty-notice={selectedInstanceId}
                role="status"
              >
                <p className="font-medium text-foreground text-sm">{emptyPaneNotice.title}</p>
                <p className="mx-auto mt-1 max-w-64 text-balance text-muted-foreground text-xs leading-relaxed">
                  <RedactedInlineText text={emptyPaneNotice.detail} />
                </p>
                {emptyPaneNotice.action?.kind === "link" ? (
                  <a
                    href={emptyPaneNotice.action.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-3 inline-flex items-center gap-1 rounded-sm font-medium text-primary text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {emptyPaneNotice.action.label}
                    <span className="sr-only"> (opens in a new tab)</span>
                    <ExternalLinkIcon className="size-3" aria-hidden="true" />
                  </a>
                ) : null}
                {emptyPaneNotice.action?.kind === "switch-account" &&
                props.onSwitchProviderAccount !== undefined &&
                selectedInstanceId !== "favorites" ? (
                  <button
                    type="button"
                    className="mt-3 inline-flex items-center rounded-sm font-medium text-primary text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => {
                      props.onRequestClose?.();
                      const action = emptyPaneNotice.action;
                      if (action?.kind === "switch-account")
                        props.onSwitchProviderAccount?.(selectedInstanceId, action.intent);
                    }}
                  >
                    {emptyPaneNotice.action.label}
                  </button>
                ) : null}
              </div>
            ) : null}
            <ComboboxListVirtualized
              className={cn("size-full min-w-0 p-0 not-empty:p-0", emptyPaneNotice && "hidden")}
            >
              <LegendList<string>
                ref={modelListRef}
                data={emptyPaneNotice ? [] : filteredModelKeys}
                extraData={listRenderInputs}
                keyExtractor={(modelKey) => modelKey}
                renderItem={({ item: modelKey, index }) => {
                  const model = filteredModelByKey.get(modelKey);
                  if (!model) {
                    return null;
                  }
                  const disabledReason =
                    getModelDisabledReason?.(model.instanceId, model.slug) ?? null;
                  return (
                    <ModelListRow
                      key={modelKey}
                      index={index}
                      model={model}
                      instanceId={model.instanceId}
                      driverKind={model.driverKind}
                      providerDisplayName={model.instanceDisplayName}
                      isFavorite={favoritesSet.has(modelKey)}
                      isSelected={modelKey === `${props.activeInstanceId}:${props.model}`}
                      showProviderIcon={isMixedList}
                      showProviderName={isMixedList && ambiguousDriverKinds.has(model.driverKind)}
                      preferShortName={!isLocked}
                      useTriggerLabel={false}
                      showNewBadge={isModelPickerNewModel(model.driverKind, model.slug)}
                      jumpLabel={modelJumpLabelByKey.get(modelKey) ?? null}
                      disabledReason={disabledReason}
                      onToggleFavorite={() => toggleFavorite(model.instanceId, model.slug)}
                    />
                  );
                }}
                estimatedItemSize={props.fullScreen ? 48 : 36}
                drawDistance={480}
                recycleItems
                contentContainerClassName={props.fullScreen ? "px-2" : "pl-1.5"}
                onLayout={updateModelListScrollFades}
                onScroll={updateModelListScrollFades}
                className={cn(
                  "model-picker-list scrollbar-gutter-stable h-full overflow-x-hidden overscroll-y-contain py-1.5 [--fade-size:1.5rem]",
                  showTopScrollFade && "model-picker-list-scroll-fade-top",
                  showBottomScrollFade && "model-picker-list-scroll-fade-bottom",
                )}
              />
            </ComboboxListVirtualized>
            {!emptyPaneNotice ? (
              <ComboboxEmpty className="pointer-events-none absolute inset-x-0 top-0 not-empty:px-6 not-empty:pt-8 empty:h-0 text-muted-foreground leading-snug">
                {selectedInstanceId === "favorites" && !isSearching
                  ? "No favorites yet. Star a model to keep it here."
                  : "No models found"}
              </ComboboxEmpty>
            ) : null}
          </div>

          {props.onManageModelRestrictions ? (
            <div
              className={cn("shrink-0 border-t border-border/60 p-1", props.fullScreen && "px-2")}
            >
              <button
                type="button"
                className="relative flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-muted-foreground text-xs outline-none transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:bg-foreground/[0.05] focus-visible:text-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-y-1.5 pointer-coarse:after:inset-x-0"
                onClick={() => {
                  props.onRequestClose?.();
                  props.onManageModelRestrictions?.();
                }}
              >
                <ShieldIcon aria-hidden className="size-3.5 shrink-0 pointer-coarse:size-4" />
                <span className="flex-1">Model restrictions</span>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 opacity-60" />
              </button>
            </div>
          ) : null}
        </Combobox>
      </div>
    </TooltipProvider>
  );
});
