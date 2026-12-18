import type { ModelSelection, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { percentLeftForModel } from "@t3tools/shared/providerUsageWindows";

import { selectModelWithHighEffort } from "./modelSelection.ts";
import { assignEffort, assignProvider, effortForSelection } from "./threadProviderAssignments.ts";

export { percentLeftForModel };

export interface ThreadPauseUsageWindow {
  readonly key: string;
  readonly label: string;
  readonly usedPercent: number | null;
  readonly resetAt: number | null;
}

export interface ThreadPauseUsageSummary {
  readonly provider: { readonly instanceId: ProviderInstanceId };
  readonly windows: ReadonlyArray<ThreadPauseUsageWindow>;
}

export interface ThreadPauseModelChoice {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly name: string;
  /** Percent of usage known to be left, or null when the provider doesn't say. */
  readonly percentLeft: number | null;
}

export interface ThreadPauseModelGroup {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly models: ReadonlyArray<ThreadPauseModelChoice>;
}

export interface ThreadPauseAccountChoice {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly model: string;
  readonly percentLeft: number | null;
}

function usableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated"
  );
}

function windowsFor(
  summaries: ReadonlyArray<ThreadPauseUsageSummary>,
  instanceId: ProviderInstanceId,
): ReadonlyArray<ThreadPauseUsageWindow> {
  return summaries.find((summary) => summary.provider.instanceId === instanceId)?.windows ?? [];
}

function byMostLeft(a: ThreadPauseModelChoice, b: ThreadPauseModelChoice): number {
  return (b.percentLeft ?? -1) - (a.percentLeft ?? -1);
}

/**
 * The models a paused thread can move to, each with what is known to be left.
 * A model known to be spent isn't offered, since it would pause again at once.
 */
export function pauseModelChoices(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly summaries: ReadonlyArray<ThreadPauseUsageSummary>;
  readonly currentInstanceId: ProviderInstanceId | null;
  readonly currentModel: string | null;
  readonly labelOf: (provider: ServerProvider) => string;
  readonly nowMs: number;
}): ReadonlyArray<ThreadPauseModelGroup> {
  return input.providers.filter(usableProvider).flatMap((provider) => {
    const windows = windowsFor(input.summaries, provider.instanceId);
    const models = provider.models
      .filter(
        (model) =>
          provider.instanceId !== input.currentInstanceId || model.slug !== input.currentModel,
      )
      .map((model) => ({
        instanceId: provider.instanceId,
        model: model.slug,
        name: model.name,
        percentLeft: percentLeftForModel(windows, model.slug, input.nowMs),
      }))
      .filter((choice) => choice.percentLeft !== 0)
      .toSorted(byMostLeft);
    return models.length === 0
      ? []
      : [{ instanceId: provider.instanceId, label: input.labelOf(provider), models }];
  });
}

/**
 * The other signed-in accounts of the provider that stopped. Each one is its
 * own provider instance, so moving to it keeps the same model where it can.
 */
export function pauseAccountChoices(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly summaries: ReadonlyArray<ThreadPauseUsageSummary>;
  readonly current: ServerProvider | undefined;
  readonly currentModel: string | null;
  readonly labelOf: (provider: ServerProvider) => string;
  readonly nowMs: number;
}): ReadonlyArray<ThreadPauseAccountChoice> {
  const { current } = input;
  if (current === undefined) return [];
  return input.providers
    .filter(
      (provider) =>
        usableProvider(provider) &&
        provider.driver === current.driver &&
        provider.instanceId !== current.instanceId,
    )
    .flatMap((provider) => {
      const model =
        provider.models.find((entry) => entry.slug === input.currentModel)?.slug ??
        provider.models.find((entry) => entry.isDefault === true)?.slug ??
        provider.models[0]?.slug;
      if (model === undefined) return [];
      const percentLeft = percentLeftForModel(
        windowsFor(input.summaries, provider.instanceId),
        model,
        input.nowMs,
      );
      return [
        {
          instanceId: provider.instanceId,
          label: input.labelOf(provider),
          model,
          percentLeft,
        },
      ];
    });
}

/** When the window that ran out reopens, if a reading says. */
export function pauseResetAt(
  windows: ReadonlyArray<ThreadPauseUsageWindow>,
  nowMs: number,
): number | null {
  const resets = windows.flatMap((window) =>
    window.resetAt !== null && window.resetAt > nowMs && (window.usedPercent ?? 0) >= 100
      ? [window.resetAt]
      : [],
  );
  return resets.length === 0 ? null : Math.max(...resets);
}

/** "at 4:10 PM" today, "Thu 4:10 PM" within the week, a date after that. */
export function formatThreadPauseReset(resetAt: number, nowMs: number): string {
  const time = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(resetAt);
  const days = (resetAt - nowMs) / 86_400_000;
  if (days < 1) return `at ${time}`;
  const dayLabel =
    days < 7
      ? new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(resetAt)
      : new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(resetAt);
  return `${dayLabel} at ${time}`;
}

// ── Staged resume choice ─────────────────────────────────────────────────────
// The paused card stages a provider, model and effort without sending anything;
// only Resume applies them. These helpers derive what each picker offers from
// the staged selection and move the staged selection when one picker changes.

export interface ThreadPauseProviderOption {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly driver: string;
  /** What is known to be left on the model this provider would run. */
  readonly percentLeft: number | null;
  /** The provider the chat stopped on. */
  readonly paused: boolean;
}

export interface ThreadPauseModelOption {
  readonly model: string;
  readonly name: string;
  readonly percentLeft: number | null;
  /** Known to be out of usage: picking it would pause again at once. */
  readonly spent: boolean;
}

export interface ThreadPauseEffortOption {
  readonly id: string;
  readonly label: string;
}

export interface ThreadPauseDraftView {
  readonly providers: ReadonlyArray<ThreadPauseProviderOption>;
  readonly provider: ThreadPauseProviderOption | null;
  readonly models: ReadonlyArray<ThreadPauseModelOption>;
  readonly model: ThreadPauseModelOption | null;
  readonly efforts: ReadonlyArray<ThreadPauseEffortOption>;
  readonly effort: ThreadPauseEffortOption | null;
  /** Which parts of the staged choice differ from what the chat stopped on. */
  readonly changed: {
    readonly provider: boolean;
    readonly model: boolean;
    readonly effort: boolean;
    readonly any: boolean;
  };
}

function effortValue(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
): string | null {
  const descriptor = effortForSelection(selection, provider);
  if (!descriptor) return null;
  const chosen = selection.options?.find((option) => option.id === descriptor.id)?.value;
  return typeof chosen === "string"
    ? chosen
    : (descriptor.currentValue ??
        descriptor.options.find((option) => option.isDefault === true)?.id ??
        descriptor.options[0]?.id ??
        null);
}

export function describeThreadPauseDraft(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly summaries: ReadonlyArray<ThreadPauseUsageSummary>;
  readonly labelOf: (provider: ServerProvider) => string;
  readonly nowMs: number;
  /** What the chat stopped on, with the instance it actually ran on. */
  readonly paused: ModelSelection;
  readonly draft: ModelSelection;
}): ThreadPauseDraftView {
  const providerFor = (instanceId: ProviderInstanceId) =>
    input.providers.find((entry) => entry.instanceId === instanceId);
  const providers = input.providers
    .filter(
      (provider) =>
        provider.instanceId === input.draft.instanceId ||
        provider.instanceId === input.paused.instanceId ||
        (usableProvider(provider) && provider.models.length > 0),
    )
    .map((provider) => {
      const wouldRun = assignProvider(input.draft, provider).model;
      return {
        instanceId: provider.instanceId,
        label: input.labelOf(provider),
        driver: provider.driver,
        percentLeft: percentLeftForModel(
          windowsFor(input.summaries, provider.instanceId),
          wouldRun,
          input.nowMs,
        ),
        paused: provider.instanceId === input.paused.instanceId,
      };
    });
  const stagedProvider = providerFor(input.draft.instanceId);
  const windows = windowsFor(input.summaries, input.draft.instanceId);
  const models = (stagedProvider?.models ?? []).map((model) => {
    const percentLeft = percentLeftForModel(windows, model.slug, input.nowMs);
    return { model: model.slug, name: model.name, percentLeft, spent: percentLeft === 0 };
  });
  const descriptor = effortForSelection(input.draft, stagedProvider);
  const efforts = (descriptor?.options ?? []).map((option) => ({
    id: option.id,
    label: option.label,
  }));
  const stagedEffort = effortValue(input.draft, stagedProvider);
  const pausedEffort = effortValue(input.paused, providerFor(input.paused.instanceId));
  const changedProvider = input.draft.instanceId !== input.paused.instanceId;
  const changedModel = input.draft.model !== input.paused.model;
  const changedEffort = !changedProvider && !changedModel && stagedEffort !== pausedEffort;
  return {
    providers,
    provider: providers.find((entry) => entry.instanceId === input.draft.instanceId) ?? null,
    models,
    model: models.find((entry) => entry.model === input.draft.model) ?? null,
    efforts,
    effort: efforts.find((entry) => entry.id === stagedEffort) ?? null,
    changed: {
      provider: changedProvider,
      model: changedModel,
      effort: changedEffort,
      any: changedProvider || changedModel || changedEffort,
    },
  };
}

/** Moves the staged choice to another provider, keeping the model and effort where it can. */
export function stageThreadPauseProvider(
  draft: ModelSelection,
  provider: ServerProvider,
): ModelSelection {
  return assignProvider(draft, provider);
}

/** Moves the staged choice to another model of the staged provider, keeping the effort it supports. */
export function stageThreadPauseModel(
  draft: ModelSelection,
  provider: ServerProvider,
  model: string,
): ModelSelection {
  if (draft.instanceId === provider.instanceId && draft.model === model) return draft;
  const capabilities = provider.models.find((entry) => entry.slug === model)?.capabilities;
  const next = selectModelWithHighEffort(
    draft,
    { instanceId: provider.instanceId, model },
    capabilities,
  );
  const keptEffort = effortValue(draft, provider);
  return keptEffort === null ? next : assignEffort(next, provider, keptEffort);
}

export function stageThreadPauseEffort(
  draft: ModelSelection,
  provider: ServerProvider | undefined,
  effort: string,
): ModelSelection {
  return assignEffort(draft, provider, effort);
}
