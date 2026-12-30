import type {
  ModelSelection,
  VibeAttentionKind,
  VibeItemStatus,
  VibeModelRole,
} from "@t3tools/contracts";
import { VIBE_MODEL_ROLE_LABELS } from "@t3tools/shared/vibe";

export type VibeTicketModelRole = VibeModelRole;

/** Every role in the order a ticket shows them. `release` is the Merge Agent. */
const VIBE_TICKET_MODEL_ROLES: ReadonlyArray<VibeTicketModelRole> = [
  "builder",
  "reviewer",
  "advisor",
  "release",
];

export interface VibeTicketRoleModelOverrides {
  readonly builderModelSelection: ModelSelection | null;
  readonly reviewerModelSelection: ModelSelection | null;
  readonly advisorModelSelection: ModelSelection | null;
  /** Left out by servers that keep the Merge Agent's model on the board only. */
  readonly releaseModelSelection?: ModelSelection | null;
}

/** The board's own choice for each role; `null` follows the role's fallback. */
export type VibeTicketBoardRoleDefaults = VibeTicketRoleModelOverrides;

export type VibeTicketRoleModelSource = "ticket" | "board" | "builder" | "project" | "off";

export interface VibeTicketRoleModelState {
  readonly role: VibeTicketModelRole;
  /** Explicit per-ticket override, or `null` when inheriting the board default. */
  readonly override: ModelSelection | null;
  /** Fallback selection inherited when `override === null` (`null` for Advisor when Off). */
  readonly inherited: ModelSelection | null;
  /** Effective model executed for this role (`override ?? inherited`). */
  readonly effective: ModelSelection | null;
  readonly isOverridden: boolean;
  readonly source: VibeTicketRoleModelSource;
}

export interface ResolvedVibeTicketRoleModels {
  readonly builder: VibeTicketRoleModelState;
  readonly reviewer: VibeTicketRoleModelState;
  readonly advisor: VibeTicketRoleModelState;
  /** Every role this ticket can have a model of its own for, in the order it shows them. */
  readonly roles: ReadonlyArray<VibeTicketRoleModelState>;
  readonly overriddenRoles: ReadonlyArray<VibeTicketModelRole>;
  readonly overrideCount: number;
  readonly hasOverrides: boolean;
}

export const VIBE_TICKET_ROLE_LABELS = VIBE_MODEL_ROLE_LABELS;

const VIBE_TICKET_ROLE_SHORT_PREFIX: Readonly<Record<VibeTicketModelRole, string>> = {
  builder: "",
  reviewer: "Rev",
  advisor: "Adv",
  release: "Merge",
};

/**
 * Resolves the effective model of each role of a single Vibe ticket using the same precedence as
 * the server scheduler:
 *   ticket override -> board role default -> project default (or effective Builder for Reviewer).
 * The Merge Agent follows the board's Reviewer, then the board's Builder, never the ticket's.
 */
export function resolveVibeTicketRoleModels(input: {
  readonly item: Partial<VibeTicketRoleModelOverrides>;
  readonly boardDefaults: VibeTicketBoardRoleDefaults;
  readonly projectDefault: ModelSelection | null;
}): ResolvedVibeTicketRoleModels {
  const builderOverride = input.item.builderModelSelection ?? null;
  const builderInherited = input.boardDefaults.builderModelSelection ?? input.projectDefault;
  const builderEffective = builderOverride ?? builderInherited;
  const builderSource: VibeTicketRoleModelSource =
    builderOverride !== null
      ? "ticket"
      : input.boardDefaults.builderModelSelection !== null
        ? "board"
        : input.projectDefault !== null
          ? "project"
          : "off";

  const reviewerOverride = input.item.reviewerModelSelection ?? null;
  const reviewerInherited = input.boardDefaults.reviewerModelSelection ?? builderEffective;
  const reviewerEffective = reviewerOverride ?? reviewerInherited;
  const reviewerSource: VibeTicketRoleModelSource =
    reviewerOverride !== null
      ? "ticket"
      : input.boardDefaults.reviewerModelSelection !== null
        ? "board"
        : builderEffective !== null
          ? "builder"
          : "off";

  const advisorOverride = input.item.advisorModelSelection ?? null;
  const advisorInherited = input.boardDefaults.advisorModelSelection ?? null;
  const advisorEffective = advisorOverride ?? advisorInherited;
  const advisorSource: VibeTicketRoleModelSource =
    advisorOverride !== null ? "ticket" : advisorInherited !== null ? "board" : "off";

  const builder: VibeTicketRoleModelState = {
    role: "builder",
    override: builderOverride,
    inherited: builderInherited,
    effective: builderEffective,
    isOverridden: builderOverride !== null,
    source: builderSource,
  };
  const reviewer: VibeTicketRoleModelState = {
    role: "reviewer",
    override: reviewerOverride,
    inherited: reviewerInherited,
    effective: reviewerEffective,
    isOverridden: reviewerOverride !== null,
    source: reviewerSource,
  };
  const advisor: VibeTicketRoleModelState = {
    role: "advisor",
    override: advisorOverride,
    inherited: advisorInherited,
    effective: advisorEffective,
    isOverridden: advisorOverride !== null,
    source: advisorSource,
  };

  const releaseOverride = input.item.releaseModelSelection;
  const boardRelease =
    input.boardDefaults.releaseModelSelection ??
    input.boardDefaults.reviewerModelSelection ??
    input.boardDefaults.builderModelSelection;
  const releaseInherited = boardRelease ?? input.projectDefault;
  const roles: ReadonlyArray<VibeTicketRoleModelState> =
    releaseOverride === undefined
      ? [builder, reviewer, advisor]
      : [
          builder,
          reviewer,
          advisor,
          {
            role: "release",
            override: releaseOverride,
            inherited: releaseInherited,
            effective: releaseOverride ?? releaseInherited,
            isOverridden: releaseOverride !== null,
            source:
              releaseOverride !== null
                ? "ticket"
                : boardRelease !== null
                  ? "board"
                  : releaseInherited !== null
                    ? "project"
                    : "off",
          },
        ];
  const overriddenRoles = roles.filter((state) => state.isOverridden).map((state) => state.role);

  return {
    builder,
    reviewer,
    advisor,
    roles,
    overriddenRoles,
    overrideCount: overriddenRoles.length,
    hasOverrides: overriddenRoles.length > 0,
  };
}

export function vibeTicketRoleFieldName(
  role: VibeTicketModelRole,
): keyof VibeTicketRoleModelOverrides {
  switch (role) {
    case "builder":
      return "builderModelSelection";
    case "reviewer":
      return "reviewerModelSelection";
    case "advisor":
      return "advisorModelSelection";
    case "release":
      return "releaseModelSelection";
  }
}

export function buildVibeTicketRoleModelPatch(
  role: VibeTicketModelRole,
  selection: ModelSelection | null,
): Partial<VibeTicketRoleModelOverrides> {
  return { [vibeTicketRoleFieldName(role)]: selection };
}

export function buildVibeTicketRoleResetAllPatch(): VibeTicketRoleModelOverrides {
  return {
    builderModelSelection: null,
    reviewerModelSelection: null,
    advisorModelSelection: null,
    releaseModelSelection: null,
  };
}

function normalizeModelOptionsKey(options: ModelSelection["options"]): string {
  if (!options || options.length === 0) return "";
  return [...options]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map((entry) => `${entry.id}=${JSON.stringify(entry.value)}`)
    .join("&");
}

/** Structural equality for nullable ModelSelection values (including effort/options). */
export function sameVibeTicketModelSelection(
  left: ModelSelection | null | undefined,
  right: ModelSelection | null | undefined,
): boolean {
  const normalizedLeft = left ?? null;
  const normalizedRight = right ?? null;
  if (normalizedLeft === normalizedRight) return true;
  if (normalizedLeft === null || normalizedRight === null) return false;
  if (
    normalizedLeft.instanceId !== normalizedRight.instanceId ||
    normalizedLeft.model !== normalizedRight.model
  ) {
    return false;
  }
  return (
    normalizeModelOptionsKey(normalizedLeft.options) ===
    normalizeModelOptionsKey(normalizedRight.options)
  );
}

/** Overlays staged local draft overrides onto the ticket's persisted overrides. */
export function mergeVibeTicketRoleModelDraft(
  saved: Partial<VibeTicketRoleModelOverrides>,
  draft: Partial<VibeTicketRoleModelOverrides>,
): VibeTicketRoleModelOverrides {
  const merged = (field: keyof VibeTicketRoleModelOverrides) =>
    (field in draft ? draft[field] : saved[field]) ?? null;
  return {
    builderModelSelection: merged("builderModelSelection"),
    reviewerModelSelection: merged("reviewerModelSelection"),
    advisorModelSelection: merged("advisorModelSelection"),
    ...(saved.releaseModelSelection === undefined
      ? {}
      : { releaseModelSelection: merged("releaseModelSelection") }),
  };
}

export interface VibeTicketRoleModelDraftDiff {
  readonly patch: Partial<VibeTicketRoleModelOverrides>;
  readonly dirtyRoles: ReadonlyArray<VibeTicketModelRole>;
  readonly dirtyCount: number;
  readonly isDirty: boolean;
}

/**
 * Computes the minimal atomic update patch and dirty-role list for staged
 * per-ticket role model edits relative to the ticket's persisted overrides.
 */
export function diffVibeTicketRoleModelDraft(
  saved: Partial<VibeTicketRoleModelOverrides>,
  draft: Partial<VibeTicketRoleModelOverrides>,
): VibeTicketRoleModelDraftDiff {
  const patch: {
    builderModelSelection?: ModelSelection | null;
    reviewerModelSelection?: ModelSelection | null;
    advisorModelSelection?: ModelSelection | null;
    releaseModelSelection?: ModelSelection | null;
  } = {};
  const dirtyRoles: Array<VibeTicketModelRole> = [];

  for (const role of VIBE_TICKET_MODEL_ROLES) {
    const field = vibeTicketRoleFieldName(role);
    if (!(field in draft)) continue;
    const savedValue = saved[field] ?? null;
    const draftValue = draft[field] ?? null;
    if (!sameVibeTicketModelSelection(savedValue, draftValue)) {
      patch[field] = draftValue;
      dirtyRoles.push(role);
    }
  }

  return {
    patch,
    dirtyRoles,
    dirtyCount: dirtyRoles.length,
    isDirty: dirtyRoles.length > 0,
  };
}

export function formatVibeTicketRoleSourceTag(state: VibeTicketRoleModelState): string {
  switch (state.source) {
    case "ticket":
      return "Override";
    case "board":
      return "Board default";
    case "builder":
      return "Matches Builder";
    case "project":
      return "Project default";
    case "off":
      return state.role === "advisor" ? "Off (board)" : "Unset";
  }
}

export interface VibeTicketModelChipSummary {
  /** Compact text displayed inside the single card/detail chip. */
  readonly label: string;
  /** Full role breakdown suitable for hover tooltips and screen readers. */
  readonly tooltip: string;
  readonly ariaLabel: string;
  readonly overrideCount: number;
  readonly hasOverrides: boolean;
  readonly overriddenRoles: ReadonlyArray<VibeTicketModelRole>;
  readonly primaryRole: VibeTicketModelRole;
  readonly primarySelection: ModelSelection | null;
}

/**
 * Computes the compact single-chip label and tooltip for a Vibe ticket across
 * board cards and ticket detail views.
 */
export function summarizeVibeTicketModelChip(input: {
  readonly resolved: ResolvedVibeTicketRoleModels;
  readonly formatModel: (
    selection: ModelSelection,
    options?: { readonly includeInstance?: boolean },
  ) => string;
  readonly shouldShowInstanceForRole?: (state: VibeTicketRoleModelState) => boolean;
}): VibeTicketModelChipSummary {
  const { resolved, formatModel, shouldShowInstanceForRole } = input;
  const primaryState = resolved.roles.find((state) => state.isOverridden) ?? resolved.builder;
  const primaryRole = primaryState.role;
  const primarySelection = primaryState.effective;

  const formatForChip = (state: VibeTicketRoleModelState): string => {
    if (state.effective === null) {
      return state.role === "advisor" ? "Off" : "Default";
    }
    const includeInstance = shouldShowInstanceForRole ? shouldShowInstanceForRole(state) : false;
    return formatModel(state.effective, { includeInstance });
  };

  let label: string;
  if (!resolved.hasOverrides) {
    label = primarySelection ? formatForChip(primaryState) : "Default";
  } else {
    const prefix = VIBE_TICKET_ROLE_SHORT_PREFIX[primaryRole];
    const baseText = formatForChip(primaryState);
    const prefixed = prefix ? `${prefix}: ${baseText}` : baseText;
    label = resolved.overrideCount > 1 ? `${prefixed} +${resolved.overrideCount - 1}` : prefixed;
  }

  const tooltipLines = resolved.roles.map((state) => {
    const roleName = VIBE_TICKET_ROLE_LABELS[state.role];
    if (state.effective === null) {
      return `${roleName}: Off (board default)`;
    }
    const rendered = formatModel(state.effective, { includeInstance: true });
    return state.isOverridden
      ? `${roleName}: ${rendered} (override)`
      : `${roleName}: ${rendered} (${formatVibeTicketRoleSourceTag(state).toLowerCase()})`;
  });
  const tooltipHeader = resolved.hasOverrides
    ? `Ticket model ${resolved.overrideCount === 1 ? "override" : "overrides"}`
    : "Using board default models";
  const tooltip = `${tooltipHeader} — ${tooltipLines.join(" · ")}`;

  const ariaLabel = resolved.hasOverrides
    ? `Ticket role models (${resolved.overrideCount} ${resolved.overrideCount === 1 ? "override" : "overrides"}): ${label}`
    : `Ticket role models (board default): ${label}`;

  return {
    label,
    tooltip,
    ariaLabel,
    overrideCount: resolved.overrideCount,
    hasOverrides: resolved.hasOverrides,
    overriddenRoles: resolved.overriddenRoles,
    primaryRole,
    primarySelection,
  };
}

/**
 * Explains predictably when role model changes take effect based on the
 * ticket's current lifecycle status.
 */
export function formatVibeTicketRoleUpdateTiming(
  status: VibeItemStatus,
  attentionKind: VibeAttentionKind | null | undefined,
): string | null {
  if (status === "working") {
    return "Applying switches the active builder immediately; other roles apply on their next round.";
  }
  if (status === "reviewing") {
    return "Applying switches the active reviewer immediately; other roles apply on their next round.";
  }
  if (
    status === "needs-you" &&
    (attentionKind === "usage-limit" ||
      attentionKind === "turn-failed" ||
      attentionKind === "dispatch-failed")
  ) {
    return "Applying a new model for the paused role resumes this ticket automatically when the board is running.";
  }
  if (status === "done" || status === "ready-to-release" || status === "merging") {
    return "Saved on this ticket for any future retry or revision.";
  }
  return null;
}
