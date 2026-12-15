import type { ModelSelection, VibeAttentionKind, VibeItemStatus } from "@t3tools/contracts";

export const VIBE_TICKET_MODEL_ROLES = ["builder", "reviewer", "advisor"] as const;
export type VibeTicketModelRole = (typeof VIBE_TICKET_MODEL_ROLES)[number];

export interface VibeTicketRoleModelOverrides {
  readonly builderModelSelection: ModelSelection | null;
  readonly reviewerModelSelection: ModelSelection | null;
  readonly advisorModelSelection: ModelSelection | null;
}

export interface VibeTicketBoardRoleDefaults {
  readonly builderModelSelection: ModelSelection | null;
  readonly reviewerModelSelection: ModelSelection | null;
  readonly advisorModelSelection: ModelSelection | null;
}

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
  readonly overriddenRoles: ReadonlyArray<VibeTicketModelRole>;
  readonly overrideCount: number;
  readonly hasOverrides: boolean;
}

export const VIBE_TICKET_ROLE_LABELS: Readonly<Record<VibeTicketModelRole, string>> = {
  builder: "Builder",
  reviewer: "Reviewer",
  advisor: "Advisor",
};

const VIBE_TICKET_ROLE_SHORT_PREFIX: Readonly<Record<VibeTicketModelRole, string>> = {
  builder: "",
  reviewer: "Rev",
  advisor: "Adv",
};

/**
 * Resolves effective Builder, Reviewer, and Advisor model selections for a
 * single Vibe ticket using the same precedence as the server scheduler:
 *   ticket override -> board role default -> project default (or effective Builder for Reviewer).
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

  const overriddenRoles = VIBE_TICKET_MODEL_ROLES.filter((role) => {
    switch (role) {
      case "builder":
        return builder.isOverridden;
      case "reviewer":
        return reviewer.isOverridden;
      case "advisor":
        return advisor.isOverridden;
    }
  });

  return {
    builder,
    reviewer,
    advisor,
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
  const roleStates: ReadonlyArray<VibeTicketRoleModelState> = [
    resolved.builder,
    resolved.reviewer,
    resolved.advisor,
  ];

  const primaryRole: VibeTicketModelRole = resolved.overriddenRoles[0] ?? "builder";
  const primaryState = resolved[primaryRole];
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

  const tooltipLines = roleStates.map((state) => {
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
  if (status === "working" || status === "reviewing") {
    return "Active role syncs immediately or on the next turn; other roles apply on their next round.";
  }
  if (
    status === "needs-you" &&
    (attentionKind === "usage-limit" ||
      attentionKind === "turn-failed" ||
      attentionKind === "dispatch-failed")
  ) {
    return "Changing the paused role's model resumes this ticket automatically when the board is running.";
  }
  if (status === "done" || status === "ready-to-release" || status === "merging") {
    return "Saved on this ticket for any future retry or revision.";
  }
  return null;
}
