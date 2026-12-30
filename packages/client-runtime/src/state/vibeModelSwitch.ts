import type {
  ModelSelection,
  ServerProvider,
  VibeItem,
  VibeModelRole,
  VibeUsagePause,
} from "@t3tools/contracts";
import { VIBE_MODEL_ROLE_LABELS, vibeUsagePauseCovers } from "@t3tools/shared/vibe";

import {
  describeThreadPauseDraft,
  stageThreadPauseProvider,
  type ThreadPauseDraftView,
  type ThreadPauseUsageSummary,
} from "./threadPauseChoices.ts";
import { resolveVibeTicketRoleModels, type VibeTicketBoardRoleDefaults } from "./vibeItemModels.ts";

/** A ticket that needs the owner because one of its chats ran out of usage. */
export type VibeUsagePausedItem = VibeItem & {
  readonly usagePause: VibeUsagePause;
  readonly attention: NonNullable<VibeItem["attention"]>;
};

/** Only servers that can switch a paused role say which role paused. */
export function isVibeUsagePaused(item: VibeItem): item is VibeUsagePausedItem {
  return item.usagePause !== undefined && item.attention !== null;
}

/** Where the board keeps its own model for each role. */
export const VIBE_BOARD_ROLE_MODEL_FIELD = {
  builder: "modelSelection",
  advisor: "advisorModelSelection",
  reviewer: "reviewerModelSelection",
  release: "releaseModelSelection",
} as const satisfies Record<VibeModelRole, string>;

/**
 * Every ticket that stopped on the same account as `item`, that one included. Just `item` when
 * nobody can tell which account it was.
 */
export function vibePausedOnSameAccount(
  items: ReadonlyArray<VibeItem>,
  item: VibeUsagePausedItem,
): ReadonlyArray<VibeUsagePausedItem> {
  const { instanceId } = item.usagePause;
  if (instanceId === null) return [item];
  return items
    .filter(isVibeUsagePaused)
    .filter((other) => other.usagePause.instanceId === instanceId);
}

/** What the paused chat of `item` ran on, or `null` when nobody can tell. */
export function vibePausedSelection(input: {
  readonly item: VibeUsagePausedItem;
  readonly boardDefaults: VibeTicketBoardRoleDefaults;
  readonly projectDefault: ModelSelection | null;
}): ModelSelection | null {
  const { role, instanceId, model } = input.item.usagePause;
  const chosen =
    resolveVibeTicketRoleModels(input).roles.find((state) => state.role === role)?.effective ??
    null;
  const pausedOn = instanceId ?? chosen?.instanceId;
  const pausedModel = model ?? chosen?.model;
  if (pausedOn === undefined || pausedModel === undefined) return null;
  return {
    instanceId: pausedOn,
    model: pausedModel,
    ...(chosen?.options && chosen.model === pausedModel ? { options: chosen.options } : {}),
  };
}

const ROLE_ORDER: ReadonlyArray<VibeModelRole> = ["builder", "reviewer", "advisor", "release"];
const LIST = new Intl.ListFormat("en", { type: "conjunction" });

/** Which roles stopped and on how many tickets, such as "2 Builders and 1 Merge Agent". */
export function describeVibePausedRoles(
  items: ReadonlyArray<Pick<VibeUsagePausedItem, "usagePause">>,
): string {
  return LIST.format(
    ROLE_ORDER.flatMap((role) => {
      const count = items.filter((item) => item.usagePause.role === role).length;
      return count === 0
        ? []
        : [`${count} ${VIBE_MODEL_ROLE_LABELS[role]}${count === 1 ? "" : "s"}`];
    }),
  );
}

export interface VibeSwitchUsageSummary extends ThreadPauseUsageSummary {
  /** When the provider last said how much is left. */
  readonly reportedAt: string | null;
}

export interface VibeSwitchDraftView extends ThreadPauseDraftView {
  /** The staged choice is known to be out of usage, so a ticket on it would stop again. */
  readonly spent: boolean;
}

/**
 * What the pickers offer for a switch, with what is left on every account and model. What a ticket
 * stopped on counts as spent until its provider says otherwise after that stop, and accounts that
 * are spent come last.
 */
export function describeVibeSwitchDraft(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly summaries: ReadonlyArray<VibeSwitchUsageSummary>;
  readonly labelOf: (provider: ServerProvider) => string;
  readonly nowMs: number;
  /** The tickets to switch. */
  readonly items: ReadonlyArray<VibeUsagePausedItem>;
  readonly start: ModelSelection;
  readonly draft: ModelSelection;
}): VibeSwitchDraftView {
  const { draft, items } = input;
  const reportedAt = new Map(
    input.summaries.map((summary) => [summary.provider.instanceId, summary.reportedAt]),
  );
  const percentLeft = (
    selection: Pick<ModelSelection, "instanceId" | "model">,
    known: number | null,
  ): number | null => {
    const reported = Date.parse(reportedAt.get(selection.instanceId) ?? "");
    const stopped = items.some(
      ({ attention, usagePause }) =>
        usagePause.instanceId !== null &&
        vibeUsagePauseCovers(usagePause, selection) &&
        !(known !== null && reported > Date.parse(attention.at)),
    );
    return stopped ? 0 : known;
  };

  const view = describeThreadPauseDraft({ ...input, paused: input.start });
  const providers = view.providers.map((option) => {
    const provider = input.providers.find((entry) => entry.instanceId === option.instanceId);
    const wouldRun = provider ? stageThreadPauseProvider(draft, provider) : draft;
    return {
      ...option,
      paused: false,
      percentLeft: percentLeft(
        { instanceId: option.instanceId, model: wouldRun.model },
        option.percentLeft,
      ),
    };
  });
  const models = view.models.map((option) => {
    const left = percentLeft(
      { instanceId: draft.instanceId, model: option.model },
      option.percentLeft,
    );
    return { ...option, percentLeft: left, spent: left === 0 };
  });
  const model = models.find((option) => option.model === draft.model) ?? null;
  return {
    ...view,
    providers: providers.toSorted(
      (a, b) => Number(a.percentLeft === 0) - Number(b.percentLeft === 0),
    ),
    provider: providers.find((option) => option.instanceId === draft.instanceId) ?? null,
    models,
    model,
    spent: model?.spent === true,
  };
}
