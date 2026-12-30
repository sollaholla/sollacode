import * as NodeCrypto from "node:crypto";
import {
  IsoDateTime,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  NonNegativeInt,
  ThreadId,
  VIBE_MAX_HOST_RESOURCE_CAPACITY,
  VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
  VibeInvalidRequestError,
  VibeNotFoundError,
  VibeResourceLeaseId,
  VibeReviewId,
  type ProjectId,
  type VibeBoard,
  type VibeError,
  type VibeHostResourceConfig,
  type VibeHostResourceKind,
  type VibeHostResourceMode,
  type VibeHostResourceName,
  type VibeHostResourcePresetId,
  type VibeHostResourceState,
  type VibeItemId,
  type VibeItemResourceWait,
  type VibeRequiredResourceInput,
  type VibeResourceEstimate,
  type VibeResourceLeaseEntry,
  type VibeResourceLeaseOrigin,
  type VibeResourceUnit,
} from "@t3tools/contracts";
import {
  formatVibeResourceAmount,
  formatVibeResourceEstimate,
  inferVibeHostResourcePresetId,
  isVibeUsageLimitedAttention,
  resolveVibeRequiredResources,
  VIBE_DEVICE_RESOURCE_PRESETS,
  vibeHostResourceBudgetCap,
  vibeHostResourceEffectiveMode,
  vibeHostResourceKey,
  vibeHostResourceUnit,
  compareVibeAllocationRank,
  vibeAllocationOutranks,
  vibeAllocationRank,
  vibeGoesFirst,
  type VibeAllocationRank,
} from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  VibeDeployReservation,
  VibeItemRecord,
  VibeProcessSessionInfo,
  VibeResourceLeaseRow,
  VibeReviewRecord,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type { VibeUsageHold } from "./usagePauses.ts";

export interface HostResourceCapacityInfo {
  readonly resourceKey: string;
  readonly name: VibeHostResourceName;
  readonly kind: VibeHostResourceKind;
  readonly presetId?: VibeHostResourcePresetId | undefined;
  readonly mode: VibeHostResourceMode;
  readonly capacity: number;
  readonly budgetCap: number;
  readonly projectIds: ReadonlySet<ProjectId>;
}

/**
 * Computes effective capacities and scheduling modes from the single device-wide
 * resource pool shared by all projects on this execution device.
 */
export function computeDeviceResourceCapacities(
  deviceResources: ReadonlyArray<VibeHostResourceConfig>,
  allProjectIds: ReadonlyArray<ProjectId> = [],
): Map<string, HostResourceCapacityInfo> {
  const projectSet = new Set<ProjectId>(allProjectIds);
  const result = new Map<string, HostResourceCapacityInfo>();
  for (const resource of deviceResources) {
    const resourceKey = vibeHostResourceKey(resource.name);
    const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
    const kind: VibeHostResourceKind = presetId ? "preset" : (resource.kind ?? "custom");
    const mode = vibeHostResourceEffectiveMode(resource);
    const budgetCap = vibeHostResourceBudgetCap({ ...resource, mode, presetId: presetId ?? null });
    const existing = result.get(resourceKey);
    if (!existing) {
      result.set(resourceKey, {
        resourceKey,
        name: resource.name,
        kind,
        ...(presetId ? { presetId } : {}),
        mode,
        capacity: budgetCap,
        budgetCap,
        projectIds: projectSet,
      });
    } else {
      const nextCap = Math.min(existing.budgetCap, budgetCap);
      result.set(resourceKey, {
        ...existing,
        capacity: nextCap,
        budgetCap: nextCap,
      });
    }
  }
  return result;
}

/**
 * Backward-compatible helper computing capacities across board configs (used as a
 * fallback only when no device-level pool entries exist yet in legacy tests).
 */
export function computeHostResourceCapacities(
  boards: ReadonlyArray<Pick<VibeBoard, "projectId" | "hostResources">>,
): Map<string, HostResourceCapacityInfo> {
  const map = new Map<
    string,
    {
      name: VibeHostResourceName;
      kind: VibeHostResourceKind;
      presetId?: VibeHostResourcePresetId | undefined;
      mode: VibeHostResourceMode;
      budgetCap: number;
      projectIds: Set<ProjectId>;
    }
  >();
  for (const board of boards) {
    for (const resource of board.hostResources ?? []) {
      const key = vibeHostResourceKey(resource.name);
      const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
      const kind: VibeHostResourceKind = presetId ? "preset" : (resource.kind ?? "custom");
      const mode = vibeHostResourceEffectiveMode(resource);
      const budgetCap = vibeHostResourceBudgetCap({
        ...resource,
        mode,
        presetId: presetId ?? null,
      });
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          name: resource.name,
          kind,
          ...(presetId ? { presetId } : {}),
          mode,
          budgetCap,
          projectIds: new Set([board.projectId]),
        });
      } else {
        existing.budgetCap = Math.min(existing.budgetCap, budgetCap);
        existing.projectIds.add(board.projectId);
      }
    }
  }
  const result = new Map<string, HostResourceCapacityInfo>();
  for (const [resourceKey, info] of map) {
    result.set(resourceKey, {
      resourceKey,
      name: info.name,
      kind: info.kind,
      ...(info.presetId ? { presetId: info.presetId } : {}),
      mode: info.mode,
      capacity: info.budgetCap,
      budgetCap: info.budgetCap,
      projectIds: info.projectIds,
    });
  }
  return result;
}

export function findConfiguredBoardResource(
  board: Pick<VibeBoard, "hostResources">,
  resourceName: string,
): VibeHostResourceConfig | undefined {
  const key = vibeHostResourceKey(resourceName);
  return (board.hostResources ?? []).find((entry) => vibeHostResourceKey(entry.name) === key);
}

export function findConfiguredDeviceResource(
  resources: ReadonlyArray<VibeHostResourceConfig>,
  resourceName: string,
): VibeHostResourceConfig | undefined {
  const key = vibeHostResourceKey(resourceName);
  return resources.find((entry) => vibeHostResourceKey(entry.name) === key);
}

export const loadEffectiveDeviceResources = (
  store: VibeStoreShape,
  boards?: ReadonlyArray<Pick<VibeBoard, "projectId" | "hostResources">>,
): Effect.Effect<ReadonlyArray<VibeHostResourceConfig>, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const deviceResources = yield* store.listDeviceResources();
    if (deviceResources.length > 0) {
      return deviceResources;
    }
    const allBoards = boards ?? (yield* store.listBoards());
    const fallback = computeHostResourceCapacities(allBoards);
    if (fallback.size === 0) return [];
    return [...fallback.values()].map((entry) => ({
      name: entry.name,
      mode: entry.mode,
      kind: entry.kind,
      ...(entry.presetId ? { presetId: entry.presetId } : {}),
      capacity: NonNegativeInt.make(entry.budgetCap),
    }));
  });

/**
 * Stand-in settings for a resource the owner turned off. It has no scheduling
 * limit while off, so the capacity here only bounds what an estimate may say.
 */
const offResourceConfig = (
  name: VibeHostResourceName,
  unit: VibeResourceUnit,
): VibeHostResourceConfig =>
  unit === "percent"
    ? {
        name,
        mode: "percentage",
        capacity: NonNegativeInt.make(VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP),
      }
    : { name, mode: "count", capacity: NonNegativeInt.make(VIBE_MAX_HOST_RESOURCE_CAPACITY) };

/**
 * Settings for a resource name that is not in the device pool but is still real:
 * the item leases it, saved an estimate for it, or it is a built-in preset.
 * Returns null for unknown names, and for presets the pool lists under another name.
 */
const findOffResource = (input: {
  readonly name: string;
  readonly unit?: VibeResourceUnit | undefined;
  readonly item: VibeItemRecord;
  readonly itemLeases: ReadonlyArray<VibeResourceLeaseRow>;
  readonly deviceResources: ReadonlyArray<VibeHostResourceConfig>;
}): VibeHostResourceConfig | null => {
  const key = vibeHostResourceKey(input.name);
  const lease = input.itemLeases.find((entry) => entry.resourceKey === key);
  if (lease) return offResourceConfig(lease.resourceName, lease.unit);
  const saved = (input.item.requiredResources ?? []).find(
    (entry) => vibeHostResourceKey(entry.resource) === key,
  );
  if (saved) return offResourceConfig(saved.resource, saved.unit);
  const presetId = inferVibeHostResourcePresetId(input.name);
  const preset = VIBE_DEVICE_RESOURCE_PRESETS.find((entry) => entry.presetId === presetId);
  const listedUnderAnotherName = input.deviceResources.some(
    (entry) => (entry.presetId ?? inferVibeHostResourcePresetId(entry.name)) === presetId,
  );
  return preset && !listedUnderAnotherName
    ? offResourceConfig(preset.name, input.unit ?? "percent")
    : null;
};

const unknownResourceError = (
  name: string,
  deviceResources: ReadonlyArray<VibeHostResourceConfig>,
) =>
  new VibeInvalidRequestError({
    detail: `Device resource "${name.trim()}" is not in this device's configured resources (${deviceResources.map((entry) => entry.name).join(", ") || "none"}). If the owner turned it off, continue without a lease.`,
  });

const offResourceNotice = (name: string) =>
  `"${name}" is turned off in device settings, so it has no limit right now. Continue without waiting for it.`;

/**
 * Splits an item's saved estimates by whether the device pool currently schedules
 * them. Enabled estimates adapt to the pool's unit and cap, because the owner can
 * change either after the estimate was saved.
 */
function splitSavedEstimates(
  estimates: ReadonlyArray<VibeResourceEstimate>,
  deviceResources: ReadonlyArray<VibeHostResourceConfig>,
): {
  readonly enabled: ReadonlyArray<VibeResourceEstimate>;
  readonly disabled: ReadonlyArray<VibeResourceEstimate>;
} {
  const enabled = new Map<string, VibeResourceEstimate>();
  const disabled = new Map<string, VibeResourceEstimate>();
  for (const estimate of estimates) {
    const key = vibeHostResourceKey(estimate.resource);
    const configured = findConfiguredDeviceResource(deviceResources, estimate.resource);
    if (!configured) {
      disabled.set(key, estimate);
      continue;
    }
    const unit = vibeHostResourceUnit(vibeHostResourceEffectiveMode(configured));
    enabled.set(key, {
      ...estimate,
      resource: configured.name,
      unit,
      amount: NonNegativeInt.make(
        estimate.unit === unit
          ? Math.min(vibeHostResourceBudgetCap(configured), estimate.amount)
          : defaultResourceAmount(unit),
      ),
    });
  }
  return { enabled: [...enabled.values()], disabled: [...disabled.values()] };
}

/** Amount assumed when nothing says how much of a resource the work needs. */
const defaultResourceAmount = (unit: VibeResourceUnit) =>
  unit === "percent" ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP : 1;

/**
 * Validates replacement estimates for an existing item. Unlike new items, it may
 * keep estimates it already saved for resources that are turned off right now.
 */
export const resolveRevisedResourceEstimates = (
  requested: ReadonlyArray<VibeRequiredResourceInput>,
  item: VibeItemRecord,
  deviceResources: ReadonlyArray<VibeHostResourceConfig>,
) =>
  resolveVibeRequiredResources(requested, [
    ...deviceResources,
    ...splitSavedEstimates(item.requiredResources ?? [], deviceResources).disabled.map((entry) =>
      offResourceConfig(entry.resource, entry.unit),
    ),
  ]);

/** Says which leases were granted and which waits ended because their resource is off. */
export function describeGrantedLeases(
  leases: ReadonlyArray<Pick<VibeResourceLeaseRow, "resourceName" | "amount" | "unit">>,
  deviceResources: ReadonlyArray<VibeHostResourceConfig>,
): { readonly summary: string; readonly granted: string; readonly off: string } {
  const label = (on: boolean) =>
    leases
      .filter(
        (entry) =>
          (findConfiguredDeviceResource(deviceResources, entry.resourceName) !== undefined) === on,
      )
      .map(
        (entry) => `${entry.resourceName} (${formatVibeResourceAmount(entry.amount, entry.unit)})`,
      )
      .join(", ");
  const granted = label(true);
  const off = label(false);
  return {
    granted,
    off,
    summary: [
      ...(granted ? [`Device resource lease granted: ${granted}.`] : []),
      ...(off ? [`No longer waiting for ${off} because it is turned off in device settings.`] : []),
    ].join(" "),
  };
}

// A waiting deployment protects all of its keys, even when only one is
// saturated. This keeps a stream of small requests from starving it.
function deployPools(reservations: readonly VibeDeployReservation[]) {
  const pools = new Map<
    string,
    { used: number; holders: VibeResourceLeaseEntry[]; queue: VibeResourceLeaseEntry[] }
  >();
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const row of reservations.toSorted(
    (a, b) =>
      compare(a.projectName.trim().toLowerCase(), b.projectName.trim().toLowerCase()) ||
      compare(a.projectId, b.projectId) ||
      compare(a.requestedAt, b.requestedAt) ||
      compare(a.releaseId, b.releaseId),
  )) {
    for (const estimate of row.resources) {
      const key = vibeHostResourceKey(estimate.resource);
      let pool = pools.get(key);
      if (!pool) {
        pool = { used: 0, holders: [], queue: [] };
        pools.set(key, pool);
      }
      const waiting = row.state === "waiting";
      if (!waiting) pool.used += estimate.amount;
      (waiting ? pool.queue : pool.holders).push({
        ...estimate,
        leaseId: VibeResourceLeaseId.make(
          NodeCrypto.createHash("sha256")
            .update(row.releaseId)
            .update("\0")
            .update(key)
            .digest("hex"),
        ),
        projectId: row.projectId,
        projectName: row.projectName,
        releaseId: row.releaseId,
        itemId: null,
        itemTitle: "Deploy " + (row.releaseVersion ?? row.releaseId),
        threadId: row.threadId,
        state: row.state,
        origin: "reserved",
        requestedAt: row.requestedAt,
        grantedAt: waiting ? null : row.grantedAt,
        position: null,
      });
    }
  }
  return pools;
}

/**
 * Whether a waiting deploy may start with everything it needs. A board's blocker that waits for
 * one of its resources goes first, as long as it could use it; a running deploy is never stopped.
 */
export const checkDeployAdmission = (
  store: VibeStoreShape,
  releaseId: VibeDeployReservation["releaseId"],
  readers: LeaseReaders,
) =>
  Effect.gen(function* () {
    const reservations = yield* store.listDeployReservations();
    const mine = reservations.find((row) => row.releaseId === releaseId);
    if (!mine) return "waiting" as const;
    if (mine.state === "held") return "ready" as const;
    const resources = yield* loadEffectiveDeviceResources(store);
    // A resource the owner turned off has no limit, so it cannot hold up or fail a deploy.
    const resolved = resolveVibeRequiredResources(
      mine.resources.filter((entry) => findConfiguredDeviceResource(resources, entry.resource)),
      resources,
    );
    if (!resolved.ok) return "invalid" as const;
    const pools = deployPools(reservations);
    const caps = computeDeviceResourceCapacities(resources, []);
    const tickets = yield* store.listResourceLeases();
    const blockerNeeds = yield* resourcesBlockersWaitFor(store, tickets, readers);
    for (const estimate of resolved.resources) {
      const key = vibeHostResourceKey(estimate.resource);
      const pool = pools.get(key);
      if (!pool || pool.queue[0]?.releaseId !== releaseId || blockerNeeds.has(key))
        return "waiting" as const;
      let used = pool.used;
      for (const lease of tickets) {
        if (lease.resourceKey === key && lease.state !== "waiting") used += lease.amount;
      }
      if (used + estimate.amount > (caps.get(key)?.budgetCap ?? 0)) return "waiting" as const;
    }
    return "ready" as const;
  });

export const checkTicketResourceIncrease = (
  store: VibeStoreShape,
  item: VibeItemRecord,
  estimates: readonly VibeResourceEstimate[],
) =>
  Effect.gen(function* () {
    if (item.status !== "working" && item.status !== "reviewing") return false;
    const pools = deployPools(yield* store.listDeployReservations());
    if (!pools.size) return false;
    const tickets = yield* store.listResourceLeases();
    const caps = computeDeviceResourceCapacities(yield* loadEffectiveDeviceResources(store));
    const reserved = isReservedForDeploy(vibeAllocationRank(item));
    return estimates.some(({ resource, amount }) => {
      const key = vibeHostResourceKey(resource);
      const pool = pools.get(key);
      const cap = caps.get(key)?.budgetCap;
      if (!pool || cap === undefined) return false;
      let otherUsed = pool.used;
      let own = 0;
      for (const row of tickets) {
        if (row.resourceKey !== key || row.state === "waiting") continue;
        if (row.itemId === item.itemId) own += row.amount;
        else otherUsed += row.amount;
      }
      return amount > own && (reserved(pool) || otherUsed + amount > cap);
    });
  });

function itemRequiresResource(item: VibeItemRecord, resourceKey: string): boolean {
  return (item.requiredResources ?? []).some(
    (entry) => vibeHostResourceKey(entry.resource) === resourceKey,
  );
}

/** Every waiter's place in line, by item. A missing item counts as an ordinary one. */
export type LeaseRanks = ReadonlyMap<VibeItemId, VibeAllocationRank>;

const ORDINARY_RANK: VibeAllocationRank = { blocker: null, allocated: false, priority: null };
const rankOf = (ranks: LeaseRanks, itemId: VibeItemId) => ranks.get(itemId) ?? ORDINARY_RANK;

/** Whether waiting deploys keep a resource from a ticket of this rank: from all but a blocker. */
const isReservedForDeploy =
  (rank: VibeAllocationRank) =>
  (pool: { readonly queue: ReadonlyArray<unknown> } | undefined): boolean =>
    rank.blocker === null && pool !== undefined && pool.queue.length > 0;

/**
 * The one order of the tickets that wait for a resource, for grants and for every position
 * shown: boards' blockers first, then tickets with priority resource allocation, then ticket
 * priority, then whoever asked first.
 */
export function compareWaitingLeasePriority(
  left: VibeResourceLeaseRow,
  right: VibeResourceLeaseRow,
  ranks: LeaseRanks,
  minSeqByItem: ReadonlyMap<VibeItemId, number>,
): number {
  const rankDiff = compareVibeAllocationRank(
    rankOf(ranks, left.itemId),
    rankOf(ranks, right.itemId),
  );
  if (rankDiff !== 0) return rankDiff;
  const minSeqDiff =
    (minSeqByItem.get(left.itemId) ?? left.seq) - (minSeqByItem.get(right.itemId) ?? right.seq);
  if (minSeqDiff !== 0) return minSeqDiff;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.leaseId < right.leaseId ? -1 : left.leaseId > right.leaseId ? 1 : 0;
}

/** Each waiting ticket's earliest request, which stands for the ticket in every line. */
const earliestRequests = (
  leases: ReadonlyArray<VibeResourceLeaseRow>,
): ReadonlyMap<VibeItemId, number> => {
  const earliest = new Map<VibeItemId, number>();
  for (const { state, itemId, seq } of leases) {
    if (state === "waiting") earliest.set(itemId, Math.min(seq, earliest.get(itemId) ?? seq));
  }
  return earliest;
};

/** A place in a resource's line: a ticket's lease or a deploy, `position` counting from 1. */
type ResourceLinePlace = { readonly leaseId: VibeResourceLeaseId; readonly position: number } & (
  | { readonly ticket: VibeResourceLeaseRow; readonly deploy?: never }
  | { readonly deploy: VibeResourceLeaseEntry; readonly ticket?: never }
);

/**
 * Everything that waits for one resource, in order. Every position shown comes from here:
 * boards' blockers, then the deploys, which reserve the resource ahead of other tickets, then
 * the rest.
 */
const resourceLine = (
  rows: ReadonlyArray<VibeResourceLeaseRow>,
  deploys: ReadonlyArray<VibeResourceLeaseEntry>,
  ranks: LeaseRanks,
  earliest: ReadonlyMap<VibeItemId, number>,
): ReadonlyArray<ResourceLinePlace> => {
  const tickets = rows
    .filter((row) => row.state === "waiting")
    .toSorted((a, b) => compareWaitingLeasePriority(a, b, ranks, earliest))
    .map((ticket) => ({ leaseId: ticket.leaseId, ticket }));
  const blockers = tickets.filter(
    ({ ticket }) => rankOf(ranks, ticket.itemId).blocker !== null,
  ).length;
  return [
    ...tickets.slice(0, blockers),
    ...deploys.map((deploy) => ({ leaseId: deploy.leaseId, deploy })),
    ...tickets.slice(blockers),
  ].map((place, index) => ({ ...place, position: index + 1 }));
};

/** Reads every resource's line, from the leases as they are now. */
const readResourceLines = Effect.fn("readResourceLines")(function* (store: VibeStoreShape) {
  const leases = yield* store.listResourceLeases();
  const pools = deployPools(yield* store.listDeployReservations());
  const earliest = earliestRequests(leases);
  const ranks = new Map<VibeItemId, VibeAllocationRank>();
  for (const itemId of earliest.keys()) {
    const item = Option.getOrNull(yield* store.getItem(itemId));
    if (item) ranks.set(itemId, vibeAllocationRank(item));
  }
  return {
    leases,
    pools,
    lineOf: (key: string) =>
      resourceLine(
        leases.filter((lease) => lease.resourceKey === key),
        pools.get(key)?.queue ?? [],
        ranks,
        earliest,
      ),
  };
});

const readWaitingLeasePosition = (
  store: VibeStoreShape,
  lease: Pick<VibeResourceLeaseRow, "leaseId" | "resourceKey">,
) =>
  readResourceLines(store).pipe(
    Effect.map(
      ({ lineOf }) =>
        lineOf(lease.resourceKey).find(({ leaseId }) => leaseId === lease.leaseId)?.position ?? 1,
    ),
  );

/**
 * Derives live per-item `resourceWait` badges (with exact 1-based priority queue positions)
 * and the device-wide resource holder/budget/queue summary from the authoritative lease rows.
 */
export function buildHostResourceView(input: {
  readonly deployments?: readonly VibeDeployReservation[];
  readonly projectId: ProjectId;
  readonly boards: ReadonlyArray<Pick<VibeBoard, "projectId" | "hostResources">>;
  readonly deviceResources?: ReadonlyArray<VibeHostResourceConfig> | undefined;
  readonly leases: ReadonlyArray<VibeResourceLeaseRow>;
  readonly itemTitles: ReadonlyMap<VibeItemId, string>;
  readonly itemRanks?: LeaseRanks | undefined;
  readonly projectNames?: ReadonlyMap<ProjectId, string> | undefined;
}): {
  readonly itemWaits: Map<VibeItemId, VibeItemResourceWait>;
  readonly boardResources: ReadonlyArray<VibeHostResourceState>;
} {
  const effectiveResources =
    input.deviceResources !== undefined
      ? input.deviceResources
      : (input.boards.find((b) => b.projectId === input.projectId)?.hostResources ?? []);
  const capacities =
    input.deviceResources !== undefined
      ? computeDeviceResourceCapacities(
          input.deviceResources,
          input.boards.map((b) => b.projectId),
        )
      : computeHostResourceCapacities(input.boards);

  const configuredKeys = new Set(
    effectiveResources.map((resource) => vibeHostResourceKey(resource.name)),
  );
  const configuredByKey = new Map(
    effectiveResources.map((resource) => [vibeHostResourceKey(resource.name), resource]),
  );

  // Only surface currently enabled/configured device resources in the board pool strip when
  // device-level config is supplied; disabled resources must stay hidden even if stale leases
  // or deploy reservations exist.
  const deployments = deployPools(input.deployments ?? []);
  const visibleKeys =
    input.deviceResources !== undefined
      ? new Set<string>(configuredKeys)
      : new Set<string>([...configuredKeys, ...deployments.keys()]);
  if (input.deviceResources === undefined) {
    for (const lease of input.leases) {
      if (lease.projectId === input.projectId) {
        visibleKeys.add(lease.resourceKey);
      }
    }
  }

  const itemRanks: LeaseRanks = input.itemRanks ?? new Map();
  const placeInLine = (itemId: VibeItemId) => {
    const { blocker, allocated, priority } = rankOf(itemRanks, itemId);
    return {
      priority,
      ...(blocker ? { blocker } : {}),
      ...(allocated ? { priorityAllocated: true } : {}),
    };
  };

  const leasesByKey = new Map<string, Array<VibeResourceLeaseRow>>();
  for (const lease of input.leases) {
    const bucket = leasesByKey.get(lease.resourceKey);
    if (bucket) {
      bucket.push(lease);
    } else {
      leasesByKey.set(lease.resourceKey, [lease]);
    }
  }

  const earliest = earliestRequests(input.leases);
  const lineOf = (key: string) =>
    resourceLine(
      leasesByKey.get(key) ?? [],
      deployments.get(key)?.queue ?? [],
      itemRanks,
      earliest,
    );

  const itemWaits = new Map<VibeItemId, VibeItemResourceWait>();
  for (const [key, rows] of leasesByKey) {
    // A turned-off resource blocks nobody, so its waiters only need the next free slot.
    const off = input.deviceResources !== undefined && !configuredKeys.has(key);
    for (const { ticket: row, position: waitPosition } of off ? [] : lineOf(key)) {
      if (!row) continue;
      const prev = itemWaits.get(row.itemId);
      // Keep the highest queue position (the bottleneck resource) if an item waits on multiple resources.
      if (!prev || prev.state === "granted" || waitPosition > prev.position) {
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(waitPosition),
          state: "waiting",
          amount: NonNegativeInt.make(row.amount),
          unit: row.unit,
          ...placeInLine(row.itemId),
          role: isVibeReviewThreadId(row.threadId) ? "reviewer" : "builder",
          requestedAt: row.requestedAt,
          grantedAt: null,
        });
      }
    }
    for (const row of rows) {
      if (
        (row.state === "granted" || (off && row.state === "waiting")) &&
        !itemWaits.has(row.itemId)
      ) {
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(0),
          state: "granted",
          amount: NonNegativeInt.make(row.amount),
          unit: row.unit,
          ...placeInLine(row.itemId),
          role: isVibeReviewThreadId(row.threadId) ? "reviewer" : "builder",
          requestedAt: row.requestedAt,
          grantedAt: row.grantedAt,
        });
      }
    }
  }

  if (visibleKeys.size === 0) {
    return { itemWaits, boardResources: [] };
  }

  const orderedKeys: Array<string> = [];
  for (const resource of effectiveResources) {
    orderedKeys.push(vibeHostResourceKey(resource.name));
  }
  for (const key of visibleKeys) {
    if (!configuredKeys.has(key)) orderedKeys.push(key);
  }

  const boardResources: Array<VibeHostResourceState> = [];
  for (const key of orderedKeys) {
    const rows = leasesByKey.get(key) ?? [];
    const configured = configuredByKey.get(key);
    const capInfo = capacities.get(key);
    const pool = deployments.get(key);
    const displayName =
      configured?.name ??
      capInfo?.name ??
      rows[0]?.resourceName ??
      pool?.holders[0]?.resource ??
      pool?.queue[0]?.resource;
    if (!displayName) continue;
    const presetId =
      configured?.presetId ?? capInfo?.presetId ?? inferVibeHostResourcePresetId(displayName);
    const kind: VibeHostResourceKind = presetId
      ? "preset"
      : (configured?.kind ?? capInfo?.kind ?? "custom");
    const mode: VibeHostResourceMode =
      configured !== undefined
        ? vibeHostResourceEffectiveMode(configured)
        : (capInfo?.mode ?? (rows[0]?.unit === "percent" ? "percentage" : "count"));
    const budgetCap =
      capInfo?.budgetCap ??
      (configured !== undefined
        ? vibeHostResourceBudgetCap(configured)
        : mode === "percentage"
          ? 90
          : 1);
    const capacity = NonNegativeInt.make(budgetCap);
    const holders = pool?.holders ?? [];
    const activeRows = rows.filter((row) => row.state !== "waiting");

    let usedTotal = pool?.used ?? 0;
    for (const row of activeRows) {
      usedTotal += row.amount;
      const title = input.itemTitles.get(row.itemId) ?? row.itemId;
      const projectName = input.projectNames?.get(row.projectId);
      holders.push({
        leaseId: row.leaseId,
        resource: displayName,
        state: row.state,
        origin: row.origin,
        amount: NonNegativeInt.make(row.amount),
        unit: row.unit,
        ...placeInLine(row.itemId),
        projectId: row.projectId,
        ...(projectName ? { projectName } : {}),
        itemId: row.itemId,
        itemTitle: title,
        threadId: row.threadId,
        position: null,
        requestedAt: row.requestedAt,
        grantedAt: row.grantedAt,
      });
    }

    const queue: Array<VibeResourceLeaseEntry> = [];
    for (const { ticket: row, deploy, position: place } of lineOf(key)) {
      const position = NonNegativeInt.make(place);
      if (!row) {
        queue.push({ ...deploy, position });
        continue;
      }
      const title = input.itemTitles.get(row.itemId) ?? row.itemId;
      const projectName = input.projectNames?.get(row.projectId);
      queue.push({
        leaseId: row.leaseId,
        resource: displayName,
        state: "waiting",
        origin: row.origin,
        amount: NonNegativeInt.make(row.amount),
        unit: row.unit,
        ...placeInLine(row.itemId),
        projectId: row.projectId,
        ...(projectName ? { projectName } : {}),
        itemId: row.itemId,
        itemTitle: title,
        threadId: row.threadId,
        position,
        requestedAt: row.requestedAt,
        grantedAt: null,
      });
    }

    const excess = Math.max(0, usedTotal - budgetCap);
    boardResources.push({
      name: displayName,
      mode,
      kind,
      ...(presetId ? { presetId } : {}),
      capacity,
      budgetCap: NonNegativeInt.make(budgetCap),
      used: NonNegativeInt.make(usedTotal),
      excess: NonNegativeInt.make(excess),
      overBudget: usedTotal > budgetCap,
      holders,
      queue,
    });
  }

  return { itemWaits, boardResources };
}

function hasLiveSnapshotProcesses(snapshot: string): boolean {
  const trimmed = snapshot.trim();
  return trimmed.length > 2 && trimmed !== "[]";
}

function isProcessSessionDeadForLease(input: {
  readonly lease: VibeResourceLeaseRow;
  readonly session: VibeProcessSessionInfo | null;
  readonly runtimeEpoch: string;
  readonly isTokenPendingLaunch: (token: string) => boolean;
}): boolean {
  const { lease, session, runtimeEpoch, isTokenPendingLaunch } = input;
  if (session === null) {
    return true;
  }
  if (session.settled) {
    return true;
  }
  const hasLive = hasLiveSnapshotProcesses(session.snapshot);
  if (session.epoch !== runtimeEpoch) {
    if (session.notice === null) {
      return false;
    }
    return !hasLive;
  }
  if (hasLive) {
    return false;
  }
  if (lease.processObserved && session.launcher === null && !isTokenPendingLaunch(session.token)) {
    return true;
  }
  return false;
}

export type ReadLeaseTurn = (
  threadId: ThreadId,
  requestedAt: IsoDateTime,
) => Effect.Effect<"active" | "ended" | "unknown">;

/** What the lease rules have to ask about chats, which the lease rows do not say. */
export interface LeaseReaders {
  /**
   * Only a confirmed end releases an idle on-demand hold. A live Builder
   * can still own a reservation after an individual subprocess exits.
   */
  readonly readLeaseTurn?: ReadLeaseTurn | undefined;
  /**
   * Whether a board's own blocker can go on although chats there are still stopping. Without it
   * the blocker waits like the rest.
   */
  readonly blockerCanGoOn?:
    | ((blocker: VibeItemRecord) => Effect.Effect<boolean, ProjectionRepositoryError>)
    | undefined;
  /** The usage pauses on a board, or `null`. Without it every pause there holds every ticket. */
  readonly usageHold?:
    | ((projectId: ProjectId) => Effect.Effect<VibeUsageHold | null, ProjectionRepositoryError>)
    | undefined;
  /**
   * Whether an item only waits for this computer to check its work. Its chats have nothing left
   * to run on a device, so it holds none once they have stopped.
   */
  readonly waitsForComputer?: ((item: VibeItemRecord) => Effect.Effect<boolean>) | undefined;
}

export const leaseReaders = ({
  readLeaseTurn,
  blockerCanGoOn,
  usageHold,
  waitsForComputer,
}: LeaseReaders): LeaseReaders => ({
  readLeaseTurn,
  blockerCanGoOn,
  usageHold,
  waitsForComputer,
});

/**
 * Answers whether a waiting ticket could use a device now: its board runs, nothing else holds
 * it, its next chats would not run into the limit of a paused ticket there, and no chat there is
 * still stopping. The last does not keep a board's own blocker, unless it needs that chat
 * itself. Remembers what it read, so make one for each pass.
 */
export const makeWaiterClaimable = (
  store: VibeStoreShape,
  boards: ReadonlyArray<Pick<VibeBoard, "projectId" | "status">>,
  readers: LeaseReaders,
) => {
  const running = new Set(
    boards.filter(({ status }) => status === "running").map(({ projectId }) => projectId),
  );
  const read = new Map<
    ProjectId,
    {
      readonly blockerId: VibeItemId | null;
      readonly interrupted: boolean;
      readonly usageHold: VibeUsageHold | null;
    }
  >();
  const readUsageHold = (projectId: ProjectId) =>
    readers.usageHold?.(projectId) ??
    store.listProjectItemsByStatus(projectId, ["needs-you"]).pipe(
      Effect.map((items): VibeUsageHold | null => {
        const paused = items.find((item) => isVibeUsageLimitedAttention(item.attention));
        return paused ? { keeping: () => paused } : null;
      }),
    );
  return (item: VibeItemRecord): Effect.Effect<boolean, ProjectionRepositoryError> =>
    Effect.gen(function* () {
      const { projectId } = item;
      if (!running.has(projectId)) return false;
      let board = read.get(projectId);
      if (board === undefined) {
        board = {
          blockerId: (yield* store.activationBlocker(projectId))?.itemId ?? null,
          interrupted: yield* store.hasPendingInterrupts(projectId),
          usageHold: yield* readUsageHold(projectId),
        };
        read.set(projectId, board);
      }
      if (board.blockerId !== null && board.blockerId !== item.itemId) return false;
      if (board.usageHold !== null && board.usageHold.keeping(item) !== null) return false;
      if (!board.interrupted) return true;
      return (
        vibeAllocationRank(item).blocker !== null &&
        readers.blockerCanGoOn !== undefined &&
        (yield* readers.blockerCanGoOn(item))
      );
    });
};

/** The resources that boards' blockers wait for and could use, so waiting deploys leave them. */
const resourcesBlockersWaitFor = Effect.fn("resourcesBlockersWaitFor")(function* (
  store: VibeStoreShape,
  leases: ReadonlyArray<VibeResourceLeaseRow>,
  readers: LeaseReaders,
) {
  const claimable = makeWaiterClaimable(store, yield* store.listBoards(), readers);
  const wanted = Map.groupBy(
    leases.filter((lease) => lease.state === "waiting"),
    (lease) => lease.itemId,
  );
  const keys = new Set<string>();
  for (const [itemId, rows] of wanted) {
    const item = Option.getOrNull(yield* store.getItem(itemId));
    if (item?.status !== "waiting-resource" || vibeAllocationRank(item).blocker === null) continue;
    if (yield* claimable(item)) for (const row of rows) keys.add(row.resourceKey);
  }
  return keys;
});

export const VIBE_REVIEW_RESOURCE_RESUME_MARKER = "[vibe-review-resource-resume]";

/** Prepends a single-paragraph resume prompt for a Reviewer whose resource wait was cleared. */
export function buildReviewResourceWaitClearedNote(
  reason: string,
  existingResumeNote: string | null | undefined,
): string {
  const body = `${VIBE_REVIEW_RESOURCE_RESUME_MARKER} ${reason}`;
  const stripped = stripReviewResourceWaitResumeNote(existingResumeNote);
  return stripped ? `${body}\n\n${stripped}` : body;
}

/** Extracts a pending Reviewer resource-wait resume prompt from `item.resumeNote`, if present. */
export function extractReviewResourceWaitResumeNote(
  resumeNote: string | null | undefined,
): { readonly prompt: string; readonly remaining: string | null } | null {
  if (!resumeNote) return null;
  const trimmed = resumeNote.trimStart();
  if (!trimmed.startsWith(VIBE_REVIEW_RESOURCE_RESUME_MARKER)) return null;
  const split = trimmed.indexOf("\n\n");
  const prompt = (split >= 0 ? trimmed.slice(0, split) : trimmed)
    .slice(VIBE_REVIEW_RESOURCE_RESUME_MARKER.length)
    .trim();
  const rest = split >= 0 ? trimmed.slice(split + 2).trim() : "";
  return prompt.length > 0 ? { prompt, remaining: rest.length > 0 ? rest : null } : null;
}

/** Removes any pending Reviewer resource-wait resume paragraph while preserving other notes. */
export function stripReviewResourceWaitResumeNote(
  resumeNote: string | null | undefined,
): string | null {
  const extracted = extractReviewResourceWaitResumeNote(resumeNote);
  if (!extracted) return resumeNote?.trim() ? resumeNote.trim() : null;
  return extracted.remaining;
}

function latestIso(
  first: IsoDateTime,
  ...rest: ReadonlyArray<IsoDateTime | string | null | undefined>
): IsoDateTime {
  let best: string = first;
  for (const candidate of rest) {
    if (candidate && candidate > best) best = candidate;
  }
  return best as IsoDateTime;
}

type ResolvedLeaseOwner =
  | {
      readonly role: "reviewer";
      readonly threadId: ThreadId;
      readonly promptDispatchedAt: string | null;
      readonly review: VibeReviewRecord;
    }
  | {
      readonly role: "builder";
      readonly threadId: ThreadId;
      readonly promptDispatchedAt: string | null;
      readonly review: null;
    };

/** Resolves whether an item's live resource leases belong to an active open Reviewer or Builder. */
const resolveItemLeaseOwner = (
  store: VibeStoreShape,
  item: VibeItemRecord,
): Effect.Effect<ResolvedLeaseOwner, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    if (item.activeReviewId !== null) {
      const review = Option.getOrNull(
        yield* store.getReview(VibeReviewId.make(item.activeReviewId)),
      );
      if (review !== null && review.status === "running" && review.completedAt === null) {
        return {
          role: "reviewer" as const,
          threadId: review.reviewerThreadId,
          promptDispatchedAt: review.promptDispatchedAt,
          review,
        };
      }
    }
    return {
      role: "builder" as const,
      threadId: item.workerThreadId ?? pendingResourceWaitThreadId(item.itemId),
      promptDispatchedAt: item.promptDispatchedAt,
      review: null,
    };
  });

type ResolvedLeaseCaller =
  | {
      readonly role: "builder";
      readonly item: VibeItemRecord;
      readonly review: null;
      readonly threadId: ThreadId;
    }
  | {
      readonly role: "reviewer";
      readonly item: VibeItemRecord;
      readonly review: VibeReviewRecord;
      readonly threadId: ThreadId;
    };

/** Resolves and validates an active Builder or open assigned Reviewer calling `vibe_resource_lease`. */
const resolveActiveLeaseCaller = (
  store: VibeStoreShape,
  threadId: ThreadId,
  action: "request" | "release" | "status",
): Effect.Effect<ResolvedLeaseCaller, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    if (isVibeWorkerThreadId(threadId)) {
      const itemOption = yield* store.getItemByWorkerThread(threadId);
      if (Option.isNone(itemOption)) {
        return yield* new VibeInvalidRequestError({
          detail: "This chat is not bound to an active Vibe worker item.",
        });
      }
      const item = itemOption.value;
      const owner = yield* resolveItemLeaseOwner(store, item);
      if (action === "request") {
        if (
          item.status !== "working" &&
          !(item.status === "waiting-resource" && owner.role === "builder")
        ) {
          return yield* new VibeInvalidRequestError({
            detail: `Cannot request a device resource lease while item is ${item.status}.`,
          });
        }
      } else if (action === "release") {
        if (
          (item.status === "reviewing" || item.status === "waiting-resource") &&
          owner.role === "reviewer"
        ) {
          return yield* new VibeInvalidRequestError({
            detail: "Cannot release a device resource lease while an active review owns this item.",
          });
        }
      }
      return { role: "builder" as const, item, review: null, threadId };
    }
    if (isVibeReviewThreadId(threadId)) {
      const reviewOption = yield* store.getReviewByThread(threadId);
      if (Option.isNone(reviewOption)) {
        return yield* new VibeInvalidRequestError({
          detail: "This chat is not bound to an active Vibe review.",
        });
      }
      const review = reviewOption.value;
      const itemOption = yield* store.getItem(review.itemId);
      if (Option.isNone(itemOption)) {
        return yield* new VibeInvalidRequestError({
          detail: "This chat is not bound to an active Vibe review.",
        });
      }
      const item = itemOption.value;
      const isOpenActiveReview =
        review.status === "running" &&
        review.completedAt === null &&
        review.grades.length === 0 &&
        item.activeReviewId === review.reviewId &&
        (item.status === "reviewing" || item.status === "waiting-resource");
      if (!isOpenActiveReview) {
        return yield* new VibeInvalidRequestError({
          detail:
            "Only the active open Vibe Reviewer assigned to this item can manage its device resource leases.",
        });
      }
      return { role: "reviewer" as const, item, review, threadId };
    }
    return yield* new VibeInvalidRequestError({
      detail: "This chat is not bound to an active Vibe worker or reviewer item.",
    });
  });

/** Returns a waiting-resource Reviewer cleanly back to `reviewing` without discarding the review. */
const resumeClearedReviewerWaitTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly item: VibeItemRecord;
    readonly review: VibeReviewRecord;
    readonly now: IsoDateTime;
    readonly reason: string;
    readonly systemNote: string;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<VibeItemRecord, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    let needsResumePrompt = false;
    if (input.review.promptDispatchedAt !== null) {
      const turnState = input.readLeaseTurn
        ? yield* input.readLeaseTurn(
            input.review.reviewerThreadId,
            IsoDateTime.make(input.review.promptDispatchedAt),
          )
        : ("unknown" as const);
      needsResumePrompt = turnState !== "active";
    }
    const resumed: VibeItemRecord = {
      ...input.item,
      status: "reviewing",
      attention: null,
      ...(needsResumePrompt
        ? {
            resumeNote: buildReviewResourceWaitClearedNote(input.reason, input.item.resumeNote),
          }
        : {}),
      workerActivityState: "running",
      lastWorkerActivityAt: input.now,
      updatedAt: input.now,
    };
    yield* input.store.saveItem(resumed);
    yield* input.addSystemNote(resumed, input.systemNote);
    return resumed;
  });

/**
 * Leases Solla took for work it runs itself, such as the typecheck at hand-in.
 * Reconciling keeps them whatever the item's chat does, until Solla lets go.
 */
export const serverHeldLeases = new Set<VibeResourceLeaseId>();

export interface HostResourceReconcileOutcome {
  readonly changedProjects: ReadonlySet<ProjectId>;
  readonly promotedAny: boolean;
  /**
   * Resources a waiting ticket that goes first (`vibeGoesFirst`) is next in line for but does
   * not fit yet, with its rank. Only a ticket that outranks it may take more of them, or a
   * stream of small requests could keep it waiting for ever.
   */
  readonly keptResources: ReadonlyMap<string, VibeAllocationRank>;
}

/** Whether `resourceKey` is kept for a waiting ticket that `rank` does not outrank. */
const isKeptFromRank = (
  keptResources: ReadonlyMap<string, VibeAllocationRank>,
  resourceKey: string,
  rank: VibeAllocationRank,
): boolean => {
  const kept = keptResources.get(resourceKey);
  return kept !== undefined && !vibeAllocationOutranks(rank, kept);
};

/**
 * Reconciles device-wide resource leases across all projects against item states
 * and the process registry, releasing dead/orphaned/left-active-work holders and
 * atomically promoting multi-resource waiters in the order of
 * `compareWaitingLeasePriority`. Leases on a resource the owner turned off stay on record
 * without a limit, so running work is still counted if the resource comes back.
 */
export const reconcileHostResourceLeasesTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<HostResourceReconcileOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, addSystemNote, readLeaseTurn } = input;
    const [boards, initialLeases] = yield* Effect.all([
      store.listBoards(),
      store.listResourceLeases(),
    ]);
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const allProjectIds = boards.map((board) => board.projectId);
    const capacities = computeDeviceResourceCapacities(deviceResources, allProjectIds);
    const changedProjects = new Set<ProjectId>();
    const markDeviceAffected = (extraProjectId?: ProjectId) => {
      if (extraProjectId) changedProjects.add(extraProjectId);
      for (const projectId of allProjectIds) changedProjects.add(projectId);
    };

    const isTokenPendingLaunch = (token: string) =>
      store.processes?.isTokenPendingLaunch(token) ?? false;

    const itemCache = new Map<VibeItemId, VibeItemRecord | null>();
    const loadItem = (itemId: VibeItemId) =>
      Effect.gen(function* () {
        if (itemCache.has(itemId)) return itemCache.get(itemId) ?? null;
        const found = Option.getOrNull(yield* store.getItem(itemId));
        itemCache.set(itemId, found);
        return found;
      });
    const reviewCache = new Map<VibeReviewId, VibeReviewRecord | null>();
    const loadReview = (reviewId: VibeReviewId) =>
      Effect.gen(function* () {
        if (reviewCache.has(reviewId)) return reviewCache.get(reviewId) ?? null;
        const found = Option.getOrNull(yield* store.getReview(reviewId));
        reviewCache.set(reviewId, found);
        return found;
      });
    const loadActiveReview = (item: VibeItemRecord | null) =>
      item !== null && item.activeReviewId !== null
        ? loadReview(VibeReviewId.make(item.activeReviewId))
        : Effect.succeed<VibeReviewRecord | null>(null);

    const isWaiterClaimable = makeWaiterClaimable(store, boards, input);

    const surviving: Array<VibeResourceLeaseRow> = [];
    const itemsWithDroppedReservedWaits = new Set<VibeItemId>();
    for (const lease of initialLeases) {
      if (serverHeldLeases.has(lease.leaseId)) {
        surviving.push(lease);
        continue;
      }
      const item = yield* loadItem(lease.itemId);
      const activeReview = yield* loadActiveReview(item);
      const isOpenReview =
        activeReview !== null &&
        activeReview.status === "running" &&
        activeReview.completedAt === null;
      const isActiveReviewerLease =
        item !== null && isOpenReview && activeReview.reviewerThreadId === lease.threadId;
      const isActiveBuilderLease =
        item !== null &&
        (item.workerThreadId === lease.threadId ||
          lease.threadId === pendingResourceWaitThreadId(item.itemId));
      const ownerPromptDispatchedAt = isActiveReviewerLease
        ? activeReview.promptDispatchedAt
        : (item?.promptDispatchedAt ?? null);
      const leaseTurnSince = latestIso(lease.requestedAt, lease.grantedAt, ownerPromptDispatchedAt);
      const holderStillActive = () =>
        item &&
        lease.state === "held" &&
        (((item.status === "working" ||
          (item.status === "needs-you" && item.attention?.kind === "turn-failed")) &&
          item.workerThreadId === lease.threadId) ||
          ((item.status === "reviewing" ||
            (item.status === "needs-you" && item.attention?.kind === "turn-failed")) &&
            activeReview !== null &&
            activeReview.reviewerThreadId === lease.threadId)) &&
        readLeaseTurn
          ? readLeaseTurn(lease.threadId, leaseTurnSince).pipe(
              Effect.map((state) => state !== "ended"),
            )
          : Effect.succeed(false);
      const waitingMatchesOwner = isOpenReview ? isActiveReviewerLease : isActiveBuilderLease;
      const waitsForComputer =
        item !== null &&
        input.waitsForComputer !== undefined &&
        (yield* input.waitsForComputer(item));
      const itemStillValid =
        item !== null &&
        !waitsForComputer &&
        ((lease.state === "held" &&
          ((item.status === "working" && isActiveBuilderLease) ||
            (item.status === "reviewing" && isActiveReviewerLease))) ||
          (lease.state === "waiting" &&
            item.status === "waiting-resource" &&
            waitingMatchesOwner) ||
          (lease.state === "granted" &&
            ((item.status === "waiting-resource" && waitingMatchesOwner) ||
              (item.status === "working" && isActiveBuilderLease) ||
              (item.status === "reviewing" && isActiveReviewerLease))));

      if (!itemStillValid) {
        if (yield* holderStillActive()) {
          surviving.push(lease);
          continue;
        }
        if (
          lease.state === "held" &&
          lease.processToken !== null &&
          store.processes !== undefined
        ) {
          const retiringSession = Option.getOrNull(
            yield* store.getProcessSessionByToken(lease.processToken),
          );
          if (retiringSession !== null && !retiringSession.settled) {
            surviving.push(lease);
            continue;
          }
        }
        yield* store.deleteResourceLease(lease.leaseId);
        markDeviceAffected(lease.projectId);
        continue;
      }

      // Drop stale pre-reserved leases whose resource is no longer selected on the task
      // (unless a live tracked process is still winding down).
      if (lease.origin === "reserved" && !itemRequiresResource(item, lease.resourceKey)) {
        if (
          lease.state === "held" &&
          lease.processToken !== null &&
          store.processes !== undefined
        ) {
          const activeSession = Option.getOrNull(
            yield* store.getProcessSessionByToken(lease.processToken),
          );
          if (activeSession !== null && !activeSession.settled) {
            surviving.push(lease);
            continue;
          }
        }
        yield* store.deleteResourceLease(lease.leaseId);
        if (item.status === "waiting-resource") {
          itemsWithDroppedReservedWaits.add(item.itemId);
        } else {
          yield* addSystemNote(
            item,
            `Released device resource reservation "${lease.resourceName}" because it is no longer selected on this task.`,
          );
        }
        markDeviceAffected(lease.projectId);
        continue;
      }

      if (lease.state === "waiting") {
        surviving.push(lease);
        continue;
      }

      if (lease.state === "granted") {
        if (item.status === "waiting-resource") {
          if (!(yield* isWaiterClaimable(item))) {
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "waiting",
              processToken: null,
              holderEpoch: null,
              processObserved: false,
              grantedAt: null,
            });
            markDeviceAffected(lease.projectId);
            surviving.push({
              ...lease,
              state: "waiting",
              processToken: null,
              holderEpoch: null,
              processObserved: false,
              grantedAt: null,
            });
            continue;
          }
        }
        surviving.push(lease);
        continue;
      }

      // `lease.state === "held"`: verify process registry liveness & restart survival.
      let processToken = lease.processToken;
      let processObserved = lease.processObserved;
      let holderEpoch = lease.holderEpoch;
      let session: VibeProcessSessionInfo | null = null;

      if (processToken === null) {
        if (holderEpoch !== store.runtimeEpoch) {
          const discovered = Option.getOrNull(
            yield* store.findActiveProcessSession(lease.threadId, lease.itemId),
          );
          if (
            discovered !== null &&
            (discovered.epoch === store.runtimeEpoch ||
              hasLiveSnapshotProcesses(discovered.snapshot))
          ) {
            processToken = discovered.token;
            session = discovered;
            processObserved = false;
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "held",
              processToken,
              holderEpoch,
              processObserved: false,
              grantedAt: lease.grantedAt,
            });
          } else if (lease.origin === "reserved" && (yield* holderStillActive())) {
            surviving.push(lease);
            continue;
          } else {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released device resource lease "${lease.resourceName}" after restart (no live job found).`,
            );
            markDeviceAffected(lease.projectId);
            continue;
          }
        } else if (ownerPromptDispatchedAt !== null) {
          const discovered = Option.getOrNull(
            yield* store.findActiveProcessSession(lease.threadId, lease.itemId),
          );
          if (discovered !== null && discovered.epoch === store.runtimeEpoch) {
            processToken = discovered.token;
            session = discovered;
            processObserved = false;
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "held",
              processToken,
              holderEpoch,
              processObserved: false,
              grantedAt: lease.grantedAt,
            });
          } else if (
            lease.origin === "on-demand" &&
            readLeaseTurn !== undefined &&
            (yield* readLeaseTurn(lease.threadId, leaseTurnSince)) === "ended"
          ) {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released on-demand device resource lease "${lease.resourceName}" after the ${isActiveReviewerLease ? "reviewer" : "worker"} turn finished with no active job.`,
            );
            markDeviceAffected(lease.projectId);
            continue;
          }
        }
      } else {
        session = Option.getOrNull(yield* store.getProcessSessionByToken(processToken));
      }

      if (processToken !== null) {
        const dead = isProcessSessionDeadForLease({
          lease: { ...lease, processToken, processObserved, holderEpoch },
          session,
          runtimeEpoch: store.runtimeEpoch,
          isTokenPendingLaunch,
        });
        if (session === null || session.stopping || session.settled || dead) {
          const replacement = Option.getOrNull(
            yield* store.findActiveProcessSession(lease.threadId, lease.itemId),
          );
          if (
            replacement !== null &&
            replacement.token !== processToken &&
            replacement.epoch === store.runtimeEpoch
          ) {
            processToken = replacement.token;
            processObserved = false;
            holderEpoch = store.runtimeEpoch;
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "held",
              processToken,
              holderEpoch,
              processObserved: false,
              grantedAt: lease.grantedAt,
            });
          } else if (dead && lease.origin === "reserved" && (yield* holderStillActive())) {
            // Keep the old token until a replacement is known, so a later
            // confirmed end can still release it without an idle timer.
            surviving.push(lease);
            continue;
          } else if (dead) {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released device resource lease "${lease.resourceName}" because the holder's job exited.`,
            );
            markDeviceAffected(lease.projectId);
            continue;
          }
        }
      }

      surviving.push({ ...lease, processToken, processObserved, holderEpoch });
    }

    // If a waiting-resource item lost all of its reserved leases, return a Builder wait to the
    // front of the queue or return an active Reviewer wait cleanly to reviewing.
    let promotedAny = false;
    for (const itemId of itemsWithDroppedReservedWaits) {
      const item = yield* loadItem(itemId);
      if (!item || item.status !== "waiting-resource") continue;
      const remaining = surviving.some((row) => row.itemId === itemId);
      if (remaining) continue;
      const activeReview = yield* loadActiveReview(item);
      if (
        activeReview !== null &&
        activeReview.status === "running" &&
        activeReview.completedAt === null
      ) {
        const resumed = yield* resumeClearedReviewerWaitTx({
          store,
          item,
          review: activeReview,
          now,
          reason:
            "Saved device resource reservations were turned off while waiting. Continue your review and submit your grades with `vibe_submit_review` when ready.",
          systemNote:
            "Cleared device resource wait because saved reservations were turned off. Resuming review.",
          addSystemNote,
          ...leaseReaders(input),
        });
        itemCache.set(itemId, resumed);
      } else {
        const bounds = yield* store.queuePositionBounds(item.projectId);
        const frontPosition = bounds.min === null ? 1 : bounds.min - 1;
        const requeued: VibeItemRecord = {
          ...item,
          status: "queued",
          position: frontPosition,
          attention: null,
          updatedAt: now,
        };
        yield* store.saveItem(requeued);
        itemCache.set(itemId, requeued);
        yield* addSystemNote(
          requeued,
          "Cleared device resource wait because saved reservations were turned off. Returning to the queue.",
        );
      }
      markDeviceAffected(item.projectId);
      promotedAny = true;
    }

    // Track current active (`held` or `granted`) reserved amounts per resource key.
    const deployments = deployPools(yield* store.listDeployReservations());
    const activeUsedByKey = new Map<string, number>();
    const waitingByItem = new Map<VibeItemId, Array<VibeResourceLeaseRow>>();
    for (const row of surviving) {
      if (row.state === "held" || row.state === "granted") {
        activeUsedByKey.set(
          row.resourceKey,
          (activeUsedByKey.get(row.resourceKey) ?? 0) + row.amount,
        );
      } else if (row.state === "waiting") {
        const bucket = waitingByItem.get(row.itemId);
        if (bucket) {
          bucket.push(row);
        } else {
          waitingByItem.set(row.itemId, [row]);
        }
      }
    }

    // Load waiting items ahead of sorting, so their ranks and stable earliest-seq
    // tie-breaking govern admission atomically.
    const waitingItemsWithMeta: Array<{
      readonly itemId: VibeItemId;
      readonly item: VibeItemRecord | null;
      readonly rows: ReadonlyArray<VibeResourceLeaseRow>;
      /** Its earliest request, which stands for the item in the line. */
      readonly first: VibeResourceLeaseRow;
    }> = [];
    const waiterRanks = new Map<VibeItemId, VibeAllocationRank>();
    for (const [itemId, waiterRows] of waitingByItem) {
      const item = yield* loadItem(itemId);
      if (item) waiterRanks.set(itemId, vibeAllocationRank(item));
      const first = waiterRows.reduce((earliest, row) => (row.seq < earliest.seq ? row : earliest));
      waitingItemsWithMeta.push({ itemId, item, rows: waiterRows, first });
    }

    waitingItemsWithMeta.sort((a, b) =>
      compareWaitingLeasePriority(a.first, b.first, waiterRanks, new Map()),
    );

    const keptResources = new Map<string, VibeAllocationRank>();

    for (const { itemId, item, rows: waiterRows } of waitingItemsWithMeta) {
      const firstRow = waiterRows[0];
      if (!firstRow) continue;
      if (!item || item.status !== "waiting-resource") {
        for (const row of waiterRows) {
          yield* store.deleteResourceLease(row.leaseId);
        }
        markDeviceAffected(firstRow.projectId);
        continue;
      }
      if (!(yield* isWaiterClaimable(item))) {
        continue;
      }

      // Atomic all-or-nothing budget check across every resource this item needs.
      // A resource the owner turned off has no limit, so nothing waits for it.
      const rank = rankOf(waiterRanks, itemId);
      const reserved = isReservedForDeploy(rank);
      const allAvailable = waiterRows.every((row) => {
        const cap = capacities.get(row.resourceKey)?.budgetCap;
        if (cap === undefined) return true;
        if (isKeptFromRank(keptResources, row.resourceKey, rank)) return false;
        const currentUsed = activeUsedByKey.get(row.resourceKey) ?? 0;
        const pool = deployments.get(row.resourceKey);
        return !reserved(pool) && currentUsed + (pool?.used ?? 0) + row.amount <= cap;
      });
      if (!allAvailable) {
        // Waiters are in rank order, so the first one to keep a resource outranks the rest.
        for (const { resourceKey } of vibeGoesFirst(rank) ? waiterRows : []) {
          if (capacities.has(resourceKey) && !keptResources.has(resourceKey))
            keptResources.set(resourceKey, rank);
        }
        continue;
      }

      for (const row of waiterRows) {
        yield* store.updateResourceLease({
          leaseId: row.leaseId,
          state: "granted",
          processToken: null,
          holderEpoch: store.runtimeEpoch,
          processObserved: false,
          grantedAt: now,
        });
        activeUsedByKey.set(
          row.resourceKey,
          (activeUsedByKey.get(row.resourceKey) ?? 0) + row.amount,
        );
      }
      promotedAny = true;
      yield* addSystemNote(
        item,
        `${describeGrantedLeases(waiterRows, deviceResources).summary} Taking the next free slot.`,
      );
      markDeviceAffected(firstRow.projectId);
    }

    return { changedProjects, promotedAny, keptResources };
  });

/** What a ticket that goes first (`vibeGoesFirst`) still waits for on the device. */
export interface PriorityDeviceWaiter {
  readonly item: VibeItemRecord;
  readonly needs: ReadonlyArray<
    Pick<VibeResourceLeaseRow, "resourceKey" | "resourceName" | "amount">
  >;
}

/** What one item would free, by resource, if it stopped using the device. */
export interface DeviceUse {
  readonly itemId: VibeItemId;
  readonly amounts: ReadonlyMap<string, number>;
}

export interface PriorityDeviceLine {
  /** In the order they are granted. */
  readonly waiters: ReadonlyArray<PriorityDeviceWaiter>;
  /** What is left of each resource once the jobs that are already stopping have exited. */
  readonly left: ReadonlyMap<string, number>;
  /** Resources a deployment waits for: nothing can be freed there, except for a blocker. */
  readonly deployReserved: ReadonlySet<string>;
  /** Active items whose devices can be handed on by pausing them. */
  readonly holders: ReadonlyArray<DeviceUse>;
  /** Waiting items that were granted devices and have not started using them. */
  readonly granted: ReadonlyArray<DeviceUse>;
  /** Items off the board's slots whose stopped jobs have not exited yet. */
  readonly stopping: ReadonlyArray<DeviceUse>;
}

/**
 * The device line as the tickets that go first see it, or `null` when none of them waits for a
 * device. Reconcile first, so ended jobs no longer count.
 */
export const readPriorityDeviceLine = (
  store: VibeStoreShape,
): Effect.Effect<PriorityDeviceLine | null, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const leases = yield* store.listResourceLeases();
    const byItem = new Map<VibeItemId, Array<VibeResourceLeaseRow>>();
    for (const lease of leases) {
      const rows = byItem.get(lease.itemId);
      if (rows) rows.push(lease);
      else byItem.set(lease.itemId, [lease]);
    }
    const items = new Map<VibeItemId, VibeItemRecord>();
    const line: Array<{ readonly item: VibeItemRecord; readonly first: VibeResourceLeaseRow }> = [];
    for (const [itemId, rows] of byItem) {
      const waiting = rows.filter((row) => row.state === "waiting");
      if (waiting.length === 0) continue;
      const item = Option.getOrNull(yield* store.getItem(itemId));
      if (item === null) continue;
      items.set(itemId, item);
      if (item.status !== "waiting-resource" || !vibeGoesFirst(vibeAllocationRank(item))) continue;
      line.push({
        item,
        first: waiting.reduce((earliest, row) => (row.seq < earliest.seq ? row : earliest)),
      });
    }
    if (line.length === 0) return null;
    const ranks = new Map(line.map(({ item }) => [item.itemId, vibeAllocationRank(item)]));
    line.sort((a, b) => compareWaitingLeasePriority(a.first, b.first, ranks, new Map()));

    const boards = yield* store.listBoards();
    const capacities = computeDeviceResourceCapacities(
      yield* loadEffectiveDeviceResources(store, boards),
      boards.map((board) => board.projectId),
    );
    const deployments = deployPools(yield* store.listDeployReservations());
    const left = new Map<string, number>();
    const deployReserved = new Set<string>();
    for (const [key, { budgetCap }] of capacities) {
      const pool = deployments.get(key);
      left.set(key, budgetCap - (pool?.used ?? 0));
      if (pool?.queue.length) deployReserved.add(key);
    }

    const holders: Array<DeviceUse> = [];
    const granted: Array<DeviceUse> = [];
    const stopping: Array<DeviceUse> = [];
    for (const [itemId, rows] of byItem) {
      const active = rows.filter((row) => row.state !== "waiting");
      if (active.length === 0) continue;
      const item = items.get(itemId) ?? Option.getOrNull(yield* store.getItem(itemId));
      const amounts = new Map(active.map((row) => [row.resourceKey, row.amount]));
      const serverHeld = active.some((row) => serverHeldLeases.has(row.leaseId));
      if (!serverHeld && active.every((row) => row.state === "held")) {
        if (
          item === null ||
          !["working", "reviewing", "needs-you", "merging"].includes(item.status)
        ) {
          stopping.push({ itemId, amounts });
          continue;
        }
        if (item.status === "working" || item.status === "reviewing") {
          holders.push({ itemId, amounts });
        }
      } else if (
        !serverHeld &&
        item?.status === "waiting-resource" &&
        active.every((row) => row.state === "granted")
      ) {
        granted.push({ itemId, amounts });
      }
      for (const [key, amount] of amounts) {
        const remaining = left.get(key);
        if (remaining !== undefined) left.set(key, remaining - amount);
      }
    }
    return {
      waiters: line.map(({ item }) => ({
        item,
        needs: (byItem.get(item.itemId) ?? []).filter(
          (row) => row.state === "waiting" && capacities.has(row.resourceKey),
        ),
      })),
      left,
      deployReserved,
      holders,
      granted,
      stopping,
    };
  });

/**
 * What uses the most of `resourceKeys` and cannot be asked to stop: a running deploy, or a
 * ticket that is not one of `pausable`. `null` when there is no such thing.
 */
export const readDeviceObstacle = Effect.fn("readDeviceObstacle")(function* (
  store: VibeStoreShape,
  resourceKeys: ReadonlySet<string>,
  pausable: ReadonlySet<VibeItemId>,
) {
  const deploys = deployPools(yield* store.listDeployReservations());
  for (const key of resourceKeys) {
    const deploy = deploys.get(key)?.holders[0];
    if (deploy) return { title: deploy.itemTitle, item: null };
  }
  const users = (yield* store.listResourceLeases())
    .filter(
      (lease) =>
        lease.state !== "waiting" &&
        resourceKeys.has(lease.resourceKey) &&
        !pausable.has(lease.itemId),
    )
    .toSorted((a, b) => b.amount - a.amount || a.seq - b.seq);
  for (const { itemId } of users) {
    const item = Option.getOrNull(yield* store.getItem(itemId));
    if (item) return { title: item.title, item };
  }
  return null;
});

/**
 * The fewest of `candidates` (best choice first) that must give up their devices so that
 * everything in `needs` fits, or `null` when even all of them would not be enough. Then
 * nothing may be paused, because it would cost work without helping the ticket.
 */
export const planDeviceHandover = (
  needs: PriorityDeviceWaiter["needs"],
  left: ReadonlyMap<string, number>,
  candidates: ReadonlyArray<DeviceUse>,
): ReadonlyArray<VibeItemId> | null => {
  const missing = needs.map(({ resourceKey, amount }) => ({
    resourceKey,
    amount: amount - (left.get(resourceKey) ?? Number.NEGATIVE_INFINITY),
  }));
  const fits = (chosen: ReadonlyArray<DeviceUse>) =>
    missing.every(
      ({ resourceKey, amount }) =>
        amount <= chosen.reduce((sum, use) => sum + (use.amounts.get(resourceKey) ?? 0), 0),
    );
  if (!fits(candidates)) return null;
  // Giving back the least suitable candidates first leaves the best ones, and none too many.
  let chosen = candidates;
  for (const candidate of candidates.toReversed()) {
    const without = chosen.filter((use) => use !== candidate);
    if (fits(without)) chosen = without;
  }
  return chosen.map(({ itemId }) => itemId);
};

/**
 * Brings the books up to date after the owner turns device resources on or changes
 * their scheduling mode: running work is counted, and waiting work goes back to
 * being admitted within the budget in its original order. Turning a resource off, or
 * saving unchanged settings, needs nothing here. Run `reconcileHostResourceLeasesTx`
 * afterwards to admit the waiters that fit.
 */
export const applyDeviceResourceChangeTx = (input: {
  readonly store: VibeStoreShape;
  readonly previous: ReadonlyArray<VibeHostResourceConfig>;
  readonly next: ReadonlyArray<VibeHostResourceConfig>;
  readonly now: IsoDateTime;
}): Effect.Effect<void, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, previous, next, now } = input;
    const previousModes = new Map(
      previous.map((entry) => [
        vibeHostResourceKey(entry.name),
        vibeHostResourceEffectiveMode(entry),
      ]),
    );
    const recounted = next.filter(
      (entry) =>
        previousModes.get(vibeHostResourceKey(entry.name)) !== vibeHostResourceEffectiveMode(entry),
    );
    if (recounted.length === 0) return;

    const leasesByItem = new Map<VibeItemId, Array<VibeResourceLeaseRow>>();
    for (const lease of yield* store.listResourceLeases()) {
      let current = lease;
      const configured = findConfiguredDeviceResource(recounted, lease.resourceName);
      const unit = configured && vibeHostResourceUnit(vibeHostResourceEffectiveMode(configured));
      if (unit && unit !== lease.unit) {
        current = { ...lease, unit, amount: defaultResourceAmount(unit) };
        yield* store.updateResourceLease(current);
      }
      const rows = leasesByItem.get(lease.itemId);
      if (rows) rows.push(current);
      else leasesByItem.set(lease.itemId, [current]);
    }

    for (const board of yield* store.listBoards()) {
      const items = yield* store.listProjectItemsByStatus(board.projectId, [
        "working",
        "reviewing",
        "waiting-resource",
      ]);
      for (const item of items) {
        const owner = yield* resolveItemLeaseOwner(store, item);
        const waiting = item.status === "waiting-resource";
        const rows = leasesByItem.get(item.itemId) ?? [];
        const skipFastReviewAutoReserve =
          owner.role === "reviewer" && owner.review.fastMode === true;
        const missing = skipFastReviewAutoReserve
          ? []
          : splitSavedEstimates(item.requiredResources ?? [], recounted).enabled.filter(
              (entry) =>
                !rows.some((row) => row.resourceKey === vibeHostResourceKey(entry.resource)),
            );
        if (
          waiting &&
          (missing.length > 0 ||
            rows.some((row) => findConfiguredDeviceResource(recounted, row.resourceName)))
        ) {
          // Everything an item waits for is admitted together, so its other grants go back too.
          for (const row of rows) {
            if (row.state === "held") continue;
            const configured = findConfiguredDeviceResource(recounted, row.resourceName);
            yield* store.updateResourceLease({
              leaseId: row.leaseId,
              state: "waiting",
              // A wait above the new cap could never be granted.
              amount: configured
                ? Math.min(row.amount, vibeHostResourceBudgetCap(configured))
                : row.amount,
              processToken: null,
              holderEpoch: null,
              processObserved: false,
              grantedAt: null,
            });
          }
        }
        for (const estimate of missing) {
          yield* store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
            resourceKey: vibeHostResourceKey(estimate.resource),
            resourceName: estimate.resource,
            projectId: item.projectId,
            itemId: item.itemId,
            threadId: owner.threadId,
            state: waiting ? "waiting" : "held",
            origin: "reserved",
            amount: estimate.amount,
            unit: estimate.unit,
            processToken: null,
            holderEpoch: waiting ? null : store.runtimeEpoch,
            processObserved: false,
            requestedAt: now,
            grantedAt: waiting ? null : now,
          });
        }
      }
    }
  });

export type AcquireItemResourcesOutcome =
  | { readonly status: "not-needed"; readonly changedProjects: ReadonlySet<ProjectId> }
  | {
      readonly status: "acquired";
      readonly resources: ReadonlyArray<VibeResourceEstimate>;
      readonly changedProjects: ReadonlySet<ProjectId>;
    }
  | {
      readonly status: "waiting";
      readonly resources: ReadonlyArray<VibeResourceEstimate>;
      readonly changedProjects: ReadonlySet<ProjectId>;
    };

/**
 * Atomically reserves an item's declared `requiredResources` before starting work.
 * - Routine tasks (`requiredResources` empty) or items whose resources are not enabled
 *   on the device proceed immediately without holding any lease.
 * - If all required resources fit within their device-wide budgets (90% for percentage
 *   resources, configured slot capacity for count resources), acquires all of them as `held`.
 * - If any required resource does not fit, holds NONE (preventing deadlock), queues `waiting`
 *   leases in priority order, and parks the item in `waiting-resource` so its worker slot stays free.
 */
export const acquireItemRequiredResourcesTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly item: VibeItemRecord;
    readonly threadId: ThreadId;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<AcquireItemResourcesOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, threadId, now, addSystemNote } = input;
    const requested = item.requiredResources ?? [];
    if (requested.length === 0) {
      return { status: "not-needed", changedProjects: new Set() };
    }

    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const resolved = splitSavedEstimates(requested, deviceResources).enabled;
    if (resolved.length === 0) {
      return { status: "not-needed", changedProjects: new Set() };
    }

    const reconciled = yield* reconcileHostResourceLeasesTx({
      store,
      now,
      addSystemNote,
      ...leaseReaders(input),
    });
    const changedProjects = new Set<ProjectId>(reconciled.changedProjects);
    const markAll = () => {
      changedProjects.add(item.projectId);
      for (const b of boards) changedProjects.add(b.projectId);
    };

    const capacities = computeDeviceResourceCapacities(
      deviceResources,
      boards.map((b) => b.projectId),
    );
    const [allLeases, itemLeases] = yield* Effect.all([
      store.listResourceLeases(),
      store.listItemResourceLeases(item.itemId),
    ]);
    const itemLeasesByKey = new Map(itemLeases.map((lease) => [lease.resourceKey, lease]));

    const deployments = deployPools(yield* store.listDeployReservations());
    const activeUsedByKey = new Map<string, number>();
    for (const lease of allLeases) {
      if (lease.state === "held" || lease.state === "granted") {
        activeUsedByKey.set(
          lease.resourceKey,
          (activeUsedByKey.get(lease.resourceKey) ?? 0) + lease.amount,
        );
      }
    }

    const rank = vibeAllocationRank(item);
    const reserved = isReservedForDeploy(rank);
    const canAcquireAll = resolved.every((estimate) => {
      const key = vibeHostResourceKey(estimate.resource);
      const existing = itemLeasesByKey.get(key);
      const ownActive =
        existing && (existing.state === "held" || existing.state === "granted")
          ? existing.amount
          : 0;
      const cap = capacities.get(key)?.budgetCap ?? 1;
      const otherUsed = Math.max(0, (activeUsedByKey.get(key) ?? 0) - ownActive);
      const pool = deployments.get(key);
      if (estimate.amount > ownActive) {
        if (reserved(pool)) return false;
        if (isKeptFromRank(reconciled.keptResources, key, rank)) return false;
      }
      return otherUsed + (pool?.used ?? 0) + estimate.amount <= cap;
    });

    if (canAcquireAll) {
      for (const stale of itemLeases) {
        if (stale.origin === "reserved" && !itemRequiresResource(item, stale.resourceKey)) {
          yield* store.deleteResourceLease(stale.leaseId);
        }
      }
      for (const estimate of resolved) {
        const key = vibeHostResourceKey(estimate.resource);
        const existing = itemLeasesByKey.get(key);
        if (existing) {
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
            threadId,
            state: "held",
            origin: "reserved",
            amount: estimate.amount,
            unit: estimate.unit,
            processToken: null,
            holderEpoch: store.runtimeEpoch,
            processObserved: false,
            grantedAt: existing.grantedAt ?? now,
          });
        } else {
          yield* store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
            resourceKey: key,
            resourceName: estimate.resource,
            projectId: item.projectId,
            itemId: item.itemId,
            threadId,
            state: "held",
            origin: "reserved",
            amount: estimate.amount,
            unit: estimate.unit,
            processToken: null,
            holderEpoch: store.runtimeEpoch,
            processObserved: false,
            requestedAt: now,
            grantedAt: now,
          });
        }
      }
      const labels = resolved.map((entry) => formatVibeResourceEstimate(entry)).join(", ");
      yield* addSystemNote(item, `Reserved device resource(s): ${labels}.`);
      markAll();
      return { status: "acquired", resources: resolved, changedProjects };
    }

    // At least one required resource cannot fit: hold none, enqueue all in priority order, free worker slot.
    for (const lease of itemLeases) {
      if (findConfiguredDeviceResource(deviceResources, lease.resourceName)) {
        yield* store.deleteResourceLease(lease.leaseId);
      }
    }
    for (const estimate of resolved) {
      const key = vibeHostResourceKey(estimate.resource);
      yield* store.insertResourceLease({
        leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
        resourceKey: key,
        resourceName: estimate.resource,
        projectId: item.projectId,
        itemId: item.itemId,
        threadId,
        state: "waiting",
        origin: "reserved",
        amount: estimate.amount,
        unit: estimate.unit,
        processToken: null,
        holderEpoch: null,
        processObserved: false,
        requestedAt: now,
        grantedAt: null,
      });
    }
    const waitingItem: VibeItemRecord = {
      ...item,
      status: "waiting-resource",
      attention: null,
      updatedAt: now,
    };
    yield* store.saveItem(waitingItem);
    const labels = resolved.map((entry) => formatVibeResourceEstimate(entry)).join(", ");
    yield* addSystemNote(
      waitingItem,
      isVibeReviewThreadId(threadId)
        ? `Waiting for device resource(s) before review: ${labels}. Concurrency slot stays free for routine work.`
        : `Waiting for device resource(s): ${labels}. Worker slot stays free for routine work.`,
    );
    markAll();
    return { status: "waiting", resources: resolved, changedProjects };
  });

export interface ReconcileRequiredResourcesChangeOutcome {
  readonly item: VibeItemRecord;
  readonly changedProjects: ReadonlySet<ProjectId>;
  readonly wake: boolean;
}

/**
 * Reconciles live leases when an owner, assigned Builder, or assigned Reviewer edits
 * an item's saved `requiredResources` live:
 * - Drops `reserved` leases for resources turned off (unless bound to an unsettled live process),
 *   freeing capacity immediately so waiting tasks advance.
 * - Updates held lease amounts/units in place for running (`working` or `reviewing`) items;
 *   if an increase pushes total device usage over budget, keeps the running work alive while
 *   recording the higher amount so excess is displayed and conflicting starts are blocked until
 *   capacity returns. If a decrease frees capacity, recalculates admission immediately.
 * - For `waiting-resource` items, updates waiting/granted `reserved` leases atomically and
 *   returns the item to the front of the queue when no resource waits remain.
 */
export const reconcileItemRequiredResourcesChangeTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly item: VibeItemRecord;
    readonly nextRequiredResources: ReadonlyArray<VibeResourceEstimate>;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<ReconcileRequiredResourcesChangeOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, nextRequiredResources, now, addSystemNote } = input;
    const itemLeases = yield* store.listItemResourceLeases(item.itemId);
    const isActiveExecution = item.status === "working" || item.status === "reviewing";
    if (
      itemLeases.length === 0 &&
      item.status !== "waiting-resource" &&
      !(isActiveExecution && nextRequiredResources.length > 0)
    ) {
      return { item, changedProjects: new Set<ProjectId>(), wake: false };
    }

    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const { enabled, disabled } = splitSavedEstimates(nextRequiredResources, deviceResources);
    // Leases on turned-off resources follow their estimate too, but new ones are only
    // added for resources the device schedules right now.
    const nextByKey = new Map(
      [...enabled, ...disabled].map((entry) => [vibeHostResourceKey(entry.resource), entry]),
    );
    const changedProjects = new Set<ProjectId>();
    const markAll = () => {
      changedProjects.add(item.projectId);
      for (const board of boards) changedProjects.add(board.projectId);
    };

    let mutated = false;
    let wake = false;
    let nextItem = item;
    const owner = yield* resolveItemLeaseOwner(store, item);

    if (isActiveExecution) {
      const existingByKey = new Map(itemLeases.map((lease) => [lease.resourceKey, lease]));
      const releasedNames: Array<VibeHostResourceName> = [];
      const revisedLabels: Array<string> = [];
      for (const lease of itemLeases) {
        const nextEstimate = nextByKey.get(lease.resourceKey);
        if (lease.origin === "reserved" && !nextEstimate) {
          if (
            lease.state === "held" &&
            lease.processToken !== null &&
            store.processes !== undefined
          ) {
            const activeSession = Option.getOrNull(
              yield* store.getProcessSessionByToken(lease.processToken),
            );
            if (activeSession !== null && !activeSession.settled) {
              continue;
            }
          }
          yield* store.deleteResourceLease(lease.leaseId);
          existingByKey.delete(lease.resourceKey);
          releasedNames.push(lease.resourceName);
          mutated = true;
        } else if (nextEstimate) {
          const needsUpdate =
            lease.origin !== "reserved" ||
            lease.amount !== nextEstimate.amount ||
            lease.unit !== nextEstimate.unit ||
            lease.threadId !== owner.threadId;
          if (needsUpdate) {
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              threadId: owner.threadId,
              state: lease.state,
              origin: "reserved",
              amount: nextEstimate.amount,
              unit: nextEstimate.unit,
              processToken: lease.processToken,
              holderEpoch: lease.holderEpoch,
              processObserved: lease.processObserved,
              grantedAt: lease.grantedAt,
            });
            revisedLabels.push(formatVibeResourceEstimate(nextEstimate));
            mutated = true;
          }
        }
      }

      // Add newly estimated resources to already-running work so live increases show over-budget
      // excess immediately and block conflicting starts until capacity returns.
      for (const estimate of enabled) {
        const key = vibeHostResourceKey(estimate.resource);
        if (existingByKey.has(key)) continue;
        yield* store.insertResourceLease({
          leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
          resourceKey: key,
          resourceName: estimate.resource,
          projectId: item.projectId,
          itemId: item.itemId,
          threadId: owner.threadId,
          state: "held",
          origin: "reserved",
          amount: estimate.amount,
          unit: estimate.unit,
          processToken: null,
          holderEpoch: store.runtimeEpoch,
          processObserved: false,
          requestedAt: now,
          grantedAt: now,
        });
        revisedLabels.push(formatVibeResourceEstimate(estimate));
        mutated = true;
      }

      if (releasedNames.length > 0) {
        yield* addSystemNote(
          item,
          `Released removed device resource reservation(s): ${releasedNames.join(", ")}.`,
        );
        wake = true;
      }
      if (revisedLabels.length > 0) {
        yield* addSystemNote(
          item,
          `Updated live device resource estimate(s): ${revisedLabels.join(", ")}.`,
        );
        wake = true;
      }
    } else if (item.status === "waiting-resource") {
      const existingByKey = new Map(itemLeases.map((lease) => [lease.resourceKey, lease]));
      const droppedNames: Array<VibeHostResourceName> = [];
      let increasedOrAdded = false;
      for (const lease of itemLeases) {
        const nextEstimate = nextByKey.get(lease.resourceKey);
        if (lease.origin === "reserved" && !nextEstimate) {
          yield* store.deleteResourceLease(lease.leaseId);
          existingByKey.delete(lease.resourceKey);
          droppedNames.push(lease.resourceName);
          mutated = true;
        } else if (nextEstimate) {
          if (nextEstimate.amount > lease.amount || nextEstimate.unit !== lease.unit) {
            increasedOrAdded = true;
          }
          if (
            lease.origin !== "reserved" ||
            lease.amount !== nextEstimate.amount ||
            lease.unit !== nextEstimate.unit
          ) {
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: lease.state,
              origin: "reserved",
              amount: nextEstimate.amount,
              unit: nextEstimate.unit,
              processToken: lease.processToken,
              holderEpoch: lease.holderEpoch,
              processObserved: lease.processObserved,
              grantedAt: lease.grantedAt,
            });
            mutated = true;
          }
        }
      }

      const addedEstimates = enabled.filter(
        (entry) => !existingByKey.has(vibeHostResourceKey(entry.resource)),
      );
      if (addedEstimates.length > 0) {
        increasedOrAdded = true;
      }
      if (increasedOrAdded) {
        // Demote any granted leases back to waiting so multi-resource budget admission stays atomic.
        for (const lease of existingByKey.values()) {
          if (lease.state === "granted") {
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "waiting",
              processToken: null,
              holderEpoch: null,
              processObserved: false,
              grantedAt: null,
            });
            mutated = true;
          }
        }
      }
      if (addedEstimates.length > 0) {
        for (const estimate of addedEstimates) {
          yield* store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
            resourceKey: vibeHostResourceKey(estimate.resource),
            resourceName: estimate.resource,
            projectId: item.projectId,
            itemId: item.itemId,
            threadId: owner.threadId,
            state: "waiting",
            origin: "reserved",
            amount: estimate.amount,
            unit: estimate.unit,
            processToken: null,
            holderEpoch: null,
            processObserved: false,
            requestedAt: now,
            grantedAt: null,
          });
        }
        mutated = true;
      }

      const remaining = yield* store.listItemResourceLeases(item.itemId);
      if (remaining.length === 0) {
        if (owner.role === "reviewer") {
          nextItem = yield* resumeClearedReviewerWaitTx({
            store,
            item,
            review: owner.review,
            now,
            reason:
              "Saved device resource reservations were turned off while waiting. Continue your review and submit your grades with `vibe_submit_review` when ready.",
            systemNote:
              "Cleared device resource wait because saved reservations were turned off. Resuming review.",
            addSystemNote,
            ...leaseReaders(input),
          });
        } else {
          const bounds = yield* store.queuePositionBounds(item.projectId);
          const frontPosition = bounds.min === null ? 1 : bounds.min - 1;
          nextItem = {
            ...item,
            status: "queued",
            position: frontPosition,
            attention: null,
            updatedAt: now,
          };
          yield* store.saveItem(nextItem);
          yield* addSystemNote(
            nextItem,
            "Cleared device resource wait because saved reservations were turned off. Returning to the queue.",
          );
        }
        mutated = true;
        wake = true;
      } else if (droppedNames.length > 0) {
        yield* addSystemNote(item, `Removed device resource wait(s): ${droppedNames.join(", ")}.`);
        wake = true;
      }
    }

    if (mutated || itemLeases.length > 0) {
      if (mutated) markAll();
      const reconciled = yield* reconcileHostResourceLeasesTx({
        store,
        now,
        addSystemNote,
        ...leaseReaders(input),
      });
      for (const projectId of reconciled.changedProjects) changedProjects.add(projectId);
      if (reconciled.promotedAny) wake = true;
    }

    return { item: nextItem, changedProjects, wake };
  });

export interface RequestResourceLeaseResult {
  readonly status: "granted" | "waiting";
  readonly resource: VibeHostResourceName;
  readonly leaseId: VibeResourceLeaseId;
  readonly amount: number;
  readonly unit: VibeResourceUnit;
  readonly position?: number;
  readonly detail: string;
}

export interface ReleaseResourceLeaseResult {
  readonly released: ReadonlyArray<VibeHostResourceName>;
  readonly detail: string;
}

export interface ResourceLeaseStatusEntry {
  readonly name: VibeHostResourceName;
  readonly mode: VibeHostResourceMode;
  readonly capacity: typeof NonNegativeInt.Type;
  readonly budgetCap: typeof NonNegativeInt.Type;
  readonly used: typeof NonNegativeInt.Type;
  readonly excess: typeof NonNegativeInt.Type;
  readonly overBudget: boolean;
  readonly heldCount: typeof NonNegativeInt.Type;
  readonly queueLength: typeof NonNegativeInt.Type;
  readonly myState: "held" | "granted" | "waiting" | null;
  readonly myAmount: typeof NonNegativeInt.Type | null;
  readonly myUnit: VibeResourceUnit | null;
  readonly myPosition: typeof NonNegativeInt.Type | null;
}

export interface ResourceLeaseStatusResult {
  readonly resources: ReadonlyArray<ResourceLeaseStatusEntry>;
  readonly detail: string;
}

export const requestHostResourceLeaseTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly threadId: ThreadId;
    readonly resource: string;
    readonly amount?: number | undefined;
    readonly unit?: VibeResourceUnit | undefined;
    /** False refuses a busy resource instead of queueing the item for it. */
    readonly wait?: boolean;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<
  {
    readonly result: RequestResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote } = input;
    const caller = yield* resolveActiveLeaseCaller(store, threadId, "request");
    const item = caller.item;
    const isActiveExecution = item.status === "working" || item.status === "reviewing";
    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const enabledResource = findConfiguredDeviceResource(deviceResources, input.resource);
    const configured =
      enabledResource ??
      findOffResource({
        name: input.resource,
        unit: input.unit,
        item,
        itemLeases: yield* store.listItemResourceLeases(item.itemId),
        deviceResources,
      });
    if (!configured) return yield* unknownResourceError(input.resource, deviceResources);
    // The lease is still recorded while the resource is off, so this work is counted
    // if the owner turns it back on before the work ends.
    const off = enabledResource === undefined;
    const offSuffix = off ? ` ${offResourceNotice(configured.name)}` : "";

    const resourceKey = vibeHostResourceKey(configured.name);
    const capacities = computeDeviceResourceCapacities(
      deviceResources,
      boards.map((b) => b.projectId),
    );
    const capInfo = capacities.get(resourceKey);
    const mode = capInfo?.mode ?? vibeHostResourceEffectiveMode(configured);
    const effectiveCap = capInfo?.budgetCap ?? vibeHostResourceBudgetCap(configured);
    const expectedUnit = vibeHostResourceUnit(mode);

    const savedEstimate = (item.requiredResources ?? []).find(
      (entry) => vibeHostResourceKey(entry.resource) === resourceKey,
    );
    let requestedAmount: number;
    if (input.amount !== undefined) {
      if (input.unit !== undefined && input.unit !== expectedUnit) {
        return yield* new VibeInvalidRequestError({
          detail:
            mode === "percentage"
              ? `Device resource "${configured.name}" uses percentage mode; specify unit "percent" (1-${effectiveCap}%) instead of "${input.unit}".`
              : `Device resource "${configured.name}" uses count mode; specify unit "count" (1-${effectiveCap}) instead of "${input.unit}".`,
        });
      }
      if (
        !Number.isFinite(input.amount) ||
        !Number.isInteger(input.amount) ||
        input.amount < 1 ||
        input.amount > effectiveCap
      ) {
        return yield* new VibeInvalidRequestError({
          detail:
            mode === "percentage"
              ? `Estimate for "${configured.name}" must be a whole percentage between 1 and ${effectiveCap}% (received ${String(input.amount)}).`
              : `Estimate for "${configured.name}" must be a whole slot count between 1 and ${effectiveCap} (received ${String(input.amount)}).`,
        });
      }
      requestedAmount = input.amount;
    } else if (input.unit !== undefined && input.unit !== expectedUnit) {
      return yield* new VibeInvalidRequestError({
        detail:
          mode === "percentage"
            ? `Device resource "${configured.name}" uses percentage mode; specify unit "percent" (1-${effectiveCap}%) instead of "${input.unit}".`
            : `Device resource "${configured.name}" uses count mode; specify unit "count" (1-${effectiveCap}) instead of "${input.unit}".`,
      });
    } else if (savedEstimate && savedEstimate.unit === expectedUnit) {
      requestedAmount = Math.min(effectiveCap, Math.max(1, savedEstimate.amount));
    } else {
      requestedAmount = mode === "percentage" ? effectiveCap : 1;
    }

    const reconciled = yield* reconcileHostResourceLeasesTx({
      store,
      now,
      addSystemNote,
      ...leaseReaders(input),
    });
    const changedProjects = new Set<ProjectId>(reconciled.changedProjects);
    let wake = reconciled.promotedAny;

    const [resourceLeases, itemLeases] = yield* Effect.all([
      store.listResourceLeases(resourceKey),
      store.listItemResourceLeases(item.itemId),
    ]);
    const markAffected = () => {
      changedProjects.add(item.projectId);
      for (const b of boards) changedProjects.add(b.projectId);
    };

    const existing = itemLeases.find((entry) => entry.resourceKey === resourceKey);
    const pool = deployPools(yield* store.listDeployReservations()).get(resourceKey);
    const rank = vibeAllocationRank(item);
    const reserved = isReservedForDeploy(rank)(pool);
    if (
      existing &&
      pool &&
      !off &&
      input.amount !== undefined &&
      requestedAmount > existing.amount &&
      (reserved ||
        pool.used +
          requestedAmount +
          resourceLeases.reduce(
            (used, lease) =>
              lease.state === "waiting" || lease.itemId === item.itemId
                ? used
                : used + lease.amount,
            0,
          ) >
          effectiveCap)
    ) {
      return yield* new VibeInvalidRequestError({
        detail: "Cannot increase this reservation while a deployment needs the resource.",
      });
    }
    if (existing) {
      if (existing.state === "held") {
        // The chat asked for it by name, so it is the chat's to release now.
        serverHeldLeases.delete(existing.leaseId);
        if (
          (input.amount !== undefined && existing.amount !== requestedAmount) ||
          existing.threadId !== threadId
        ) {
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
            threadId,
            state: "held",
            amount: input.amount !== undefined ? requestedAmount : existing.amount,
            unit: expectedUnit,
            processToken: existing.processToken,
            holderEpoch: existing.holderEpoch,
            processObserved: existing.processObserved,
            grantedAt: existing.grantedAt,
          });
          markAffected();
          const after = yield* reconcileHostResourceLeasesTx({
            store,
            now,
            addSystemNote,
            ...leaseReaders(input),
          });
          for (const pid of after.changedProjects) changedProjects.add(pid);
          if (after.promotedAny) wake = true;
        }
        return {
          result: {
            status: "granted",
            resource: configured.name,
            leaseId: existing.leaseId,
            amount: input.amount !== undefined ? requestedAmount : existing.amount,
            unit: expectedUnit,
            detail: `You already hold the device resource lease for "${configured.name}" (${formatVibeResourceAmount(input.amount !== undefined ? requestedAmount : existing.amount, expectedUnit)}).${offSuffix}`,
          },
          changedProjects,
          wake,
        };
      }
      if (existing.state === "granted") {
        if (isActiveExecution) {
          const session = Option.getOrNull(
            yield* store.findActiveProcessSession(threadId, item.itemId),
          );
          const token =
            session !== null && session.epoch === store.runtimeEpoch ? session.token : null;
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
            threadId,
            state: "held",
            amount: input.amount !== undefined ? requestedAmount : existing.amount,
            unit: expectedUnit,
            processToken: token,
            holderEpoch: store.runtimeEpoch,
            processObserved: false,
            grantedAt: existing.grantedAt ?? now,
          });
          markAffected();
        }
        const effectiveAmt = input.amount !== undefined ? requestedAmount : existing.amount;
        return {
          result: {
            status: "granted",
            resource: configured.name,
            leaseId: existing.leaseId,
            amount: effectiveAmt,
            unit: expectedUnit,
            detail: `Lease granted for "${configured.name}" (${formatVibeResourceAmount(effectiveAmt, expectedUnit)}). Release it with vibe_resource_lease action='release' when finished.${offSuffix}`,
          },
          changedProjects,
          wake,
        };
      }
      const waitPosition = yield* readWaitingLeasePosition(store, existing);
      return {
        result: {
          status: "waiting",
          resource: configured.name,
          leaseId: existing.leaseId,
          amount: existing.amount,
          unit: existing.unit,
          position: waitPosition,
          detail: `Waiting on ${configured.name} (${formatVibeResourceAmount(existing.amount, existing.unit)}, position ${waitPosition}). Your concurrency slot is freed while you wait; end your turn with AGENT_STOP and Solla will resume this chat once the lease is granted.`,
        },
        changedProjects,
        wake,
      };
    }

    const activeUsed = resourceLeases
      .filter((entry) => entry.state === "held" || entry.state === "granted")
      .reduce((sum, entry) => sum + entry.amount, 0);

    const leaseId = VibeResourceLeaseId.make(NodeCrypto.randomUUID());
    const leaseOrigin: VibeResourceLeaseOrigin = itemRequiresResource(item, resourceKey)
      ? "reserved"
      : "on-demand";

    // A ticket that already holds a device may take more, or it might never finish and
    // hand that device over. So may Solla's own check at hand-in, which cannot wait.
    const kept =
      input.wait !== false &&
      isKeptFromRank(reconciled.keptResources, resourceKey, rank) &&
      !itemLeases.some(
        (entry) =>
          entry.state === "held" &&
          findConfiguredDeviceResource(deviceResources, entry.resourceName) !== undefined,
      );

    if (
      isActiveExecution &&
      (off ||
        (!kept && !reserved && activeUsed + (pool?.used ?? 0) + requestedAmount <= effectiveCap))
    ) {
      const session = Option.getOrNull(
        yield* store.findActiveProcessSession(threadId, item.itemId),
      );
      const token = session !== null && session.epoch === store.runtimeEpoch ? session.token : null;
      yield* store.insertResourceLease({
        leaseId,
        resourceKey,
        resourceName: configured.name,
        projectId: item.projectId,
        itemId: item.itemId,
        threadId,
        state: "held",
        origin: leaseOrigin,
        amount: requestedAmount,
        unit: expectedUnit,
        processToken: token,
        holderEpoch: store.runtimeEpoch,
        processObserved: false,
        requestedAt: now,
        grantedAt: now,
      });
      yield* addSystemNote(
        item,
        leaseOrigin === "on-demand"
          ? `Acquired on-demand device resource lease: ${configured.name} (${formatVibeResourceAmount(requestedAmount, expectedUnit)}).`
          : `Acquired device resource lease: ${configured.name} (${formatVibeResourceAmount(requestedAmount, expectedUnit)}).`,
      );
      markAffected();
      return {
        result: {
          status: "granted",
          resource: configured.name,
          leaseId,
          amount: requestedAmount,
          unit: expectedUnit,
          detail: `Lease granted for "${configured.name}" (${formatVibeResourceAmount(requestedAmount, expectedUnit)}). Release it with vibe_resource_lease action='release' as soon as you finish using the resource.${offSuffix}`,
        },
        changedProjects,
        wake,
      };
    }

    if (input.wait === false) {
      return yield* new VibeInvalidRequestError({
        detail: `"${configured.name}" has no room for this right now.`,
      });
    }

    const held = itemLeases.filter((entry) => entry.state === "held" || entry.state === "granted");
    const heldOther = held.find((entry) =>
      findConfiguredDeviceResource(deviceResources, entry.resourceName),
    );
    if (heldOther) {
      return yield* new VibeInvalidRequestError({
        detail: `Release your current lease ("${heldOther.resourceName}") before waiting on "${configured.name}".`,
      });
    }
    // Leases on turned-off resources block nobody. They wait alongside this one, so the
    // item gets them back together when it resumes.
    for (const entry of held) {
      yield* store.updateResourceLease({
        leaseId: entry.leaseId,
        state: "waiting",
        processToken: null,
        holderEpoch: null,
        processObserved: false,
        grantedAt: null,
      });
    }

    yield* store.insertResourceLease({
      leaseId,
      resourceKey,
      resourceName: configured.name,
      projectId: item.projectId,
      itemId: item.itemId,
      threadId,
      state: "waiting",
      origin: leaseOrigin,
      amount: requestedAmount,
      unit: expectedUnit,
      processToken: null,
      holderEpoch: null,
      processObserved: false,
      requestedAt: now,
      grantedAt: null,
    });
    const position = yield* readWaitingLeasePosition(store, { leaseId, resourceKey });
    const waitingItem: VibeItemRecord = {
      ...item,
      status: "waiting-resource",
      attention: null,
      updatedAt: now,
    };
    yield* store.saveItem(waitingItem);
    yield* addSystemNote(
      waitingItem,
      `Waiting on ${configured.name} (${formatVibeResourceAmount(requestedAmount, expectedUnit)}, position ${position}). Freed concurrency slot until lease is granted.`,
    );
    markAffected();
    wake = true;
    return {
      result: {
        status: "waiting",
        resource: configured.name,
        leaseId,
        amount: requestedAmount,
        unit: expectedUnit,
        position,
        detail: `Waiting on ${configured.name} (${formatVibeResourceAmount(requestedAmount, expectedUnit)}, position ${position}). Your concurrency slot has been freed so other items can start. End your turn now with AGENT_STOP; Solla will automatically resume this chat when the lease is granted.`,
      },
      changedProjects,
      wake,
    };
  });

export const releaseHostResourceLeaseTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly threadId: ThreadId;
    readonly resource?: string;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<
  {
    readonly result: ReleaseResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote } = input;
    const caller = yield* resolveActiveLeaseCaller(store, threadId, "release");
    const item = caller.item;
    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    let targetKey: string | undefined;
    if (input.resource !== undefined) {
      // Releasing never needs the resource to be on, and releasing nothing is harmless.
      const configured =
        findConfiguredDeviceResource(deviceResources, input.resource) ??
        findOffResource({
          name: input.resource,
          item,
          itemLeases: yield* store.listItemResourceLeases(item.itemId),
          deviceResources,
        });
      targetKey = vibeHostResourceKey(configured?.name ?? input.resource);
    }

    const removed = yield* store.deleteItemResourceLeases(item.itemId, targetKey);
    const changedProjects = new Set<ProjectId>();
    if (removed.length > 0) {
      changedProjects.add(item.projectId);
      const names = removed.map((entry) => entry.resourceName);
      yield* addSystemNote(item, `Released device resource lease: ${names.join(", ")}.`);

      if (item.status === "waiting-resource") {
        const remaining = yield* store.listItemResourceLeases(item.itemId);
        if (remaining.length === 0) {
          if (caller.role === "reviewer") {
            yield* resumeClearedReviewerWaitTx({
              store,
              item,
              review: caller.review,
              now,
              reason:
                "You released your pending device resource wait. Continue your review and submit your grades with `vibe_submit_review` when ready.",
              systemNote: "Released pending device resource wait. Resuming review.",
              addSystemNote,
              ...leaseReaders(input),
            });
          } else {
            const bounds = yield* store.queuePositionBounds(item.projectId);
            const frontPosition = bounds.min === null ? 1 : bounds.min - 1;
            yield* store.saveItem({
              ...item,
              status: "queued",
              position: frontPosition,
              attention: null,
              updatedAt: now,
            });
          }
        }
      }
    }

    const reconciled = yield* reconcileHostResourceLeasesTx({
      store,
      now,
      addSystemNote,
      ...leaseReaders(input),
    });
    for (const projectId of reconciled.changedProjects) changedProjects.add(projectId);
    if (removed.length > 0) {
      for (const b of boards) changedProjects.add(b.projectId);
    }

    const names = removed.map((entry) => entry.resourceName);
    return {
      result: {
        released: names,
        detail:
          names.length > 0
            ? `Released device resource lease(s): ${names.join(", ")}.`
            : "You do not hold or wait on any matching device resource lease.",
      },
      changedProjects,
      wake: removed.length > 0 || reconciled.promotedAny,
    };
  });

export const revokeHostResourceLeaseTx = (
  input: {
    readonly store: VibeStoreShape;
    readonly projectId: ProjectId;
    readonly leaseId: VibeResourceLeaseId;
    readonly now: IsoDateTime;
    readonly addSystemNote: (
      item: VibeItemRecord,
      text: string,
    ) => Effect.Effect<void, ProjectionRepositoryError>;
  } & LeaseReaders,
): Effect.Effect<
  {
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
    readonly threadsToInterrupt: ReadonlyArray<ThreadId>;
    readonly waitForProcessStop: boolean;
    readonly itemId: VibeItemId;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, projectId, leaseId, now, addSystemNote } = input;
    const leaseOption = yield* store.getResourceLease(leaseId);
    if (Option.isNone(leaseOption)) {
      return yield* new VibeNotFoundError({
        detail: "That device resource lease is no longer active.",
      });
    }
    const lease = leaseOption.value;

    if (lease.projectId !== projectId) {
      return yield* new VibeInvalidRequestError({
        detail: `Device resource lease "${lease.resourceName}" belongs to another project.`,
      });
    }

    const threadsToInterrupt: Array<ThreadId> = [];
    let waitForProcessStop = false;

    const itemOption = yield* store.getItem(lease.itemId);
    if (Option.isSome(itemOption)) {
      const item = itemOption.value;
      const owner = yield* resolveItemLeaseOwner(store, item);
      if (item.status === "working") {
        const existingSession =
          lease.processToken !== null
            ? Option.getOrNull(yield* store.getProcessSessionByToken(lease.processToken))
            : Option.getOrNull(yield* store.findActiveProcessSession(lease.threadId, item.itemId));
        const hasUnsettledProcess =
          store.processes !== undefined && existingSession !== null && !existingSession.settled;
        if (lease.processToken === null && hasUnsettledProcess) {
          yield* store.updateResourceLease({
            leaseId: lease.leaseId,
            state: "held",
            processToken: existingSession.token,
            holderEpoch: lease.holderEpoch ?? store.runtimeEpoch,
            processObserved: lease.processObserved,
            grantedAt: lease.grantedAt ?? now,
          });
        }
        const paused: VibeItemRecord = {
          ...item,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: `Device resource lease "${lease.resourceName}" was revoked by the owner.`,
            at: now,
          },
          promptText: null,
          promptMessageId: null,
          promptDispatchedAt: null,
          promptAttempts: 0,
          advisorThreadId: null,
          advisorPromptMessageId: null,
          advisorPromptDispatchedAt: null,
          advisorPromptAttempts: 0,
          advisorReason: null,
          resumeNote: null,
          updatedAt: now,
        };
        yield* store.saveItem(paused);
        if (item.advisorThreadId !== null) threadsToInterrupt.push(item.advisorThreadId);
        if (item.workerThreadId !== null) threadsToInterrupt.push(item.workerThreadId);
        if (hasUnsettledProcess) {
          waitForProcessStop = true;
        } else {
          yield* store.deleteItemResourceLeases(item.itemId);
        }
        yield* addSystemNote(
          paused,
          `Owner revoked device resource lease "${lease.resourceName}" and paused the holder.`,
        );
      } else if (item.status === "reviewing") {
        const existingSession =
          lease.processToken !== null
            ? Option.getOrNull(yield* store.getProcessSessionByToken(lease.processToken))
            : Option.getOrNull(yield* store.findActiveProcessSession(lease.threadId, item.itemId));
        const hasUnsettledProcess =
          store.processes !== undefined && existingSession !== null && !existingSession.settled;
        if (hasUnsettledProcess) {
          const heldLeases = (yield* store.listItemResourceLeases(item.itemId)).filter(
            (entry) => entry.state === "held" && entry.threadId === lease.threadId,
          );
          for (const heldLease of heldLeases) {
            if (heldLease.processToken !== null) continue;
            yield* store.updateResourceLease({
              leaseId: heldLease.leaseId,
              state: "held",
              processToken: existingSession.token,
              holderEpoch: heldLease.holderEpoch ?? store.runtimeEpoch,
              processObserved: heldLease.processObserved,
              grantedAt: heldLease.grantedAt ?? now,
            });
          }
        }
        const review = owner.review;
        const canResumeReview =
          review !== null &&
          review.grades.length === 0 &&
          item.submittedAt !== null &&
          item.briefChangedAt == null;
        if (review !== null) {
          yield* store.saveReview({
            ...review,
            status: "invalid",
            summary:
              review.summary ??
              (review.grades.length === 0
                ? `Device resource lease "${lease.resourceName}" was revoked by the owner.`
                : null),
            completedAt: now,
          });
          threadsToInterrupt.push(review.reviewerThreadId);
        }
        if (isVibeReviewThreadId(lease.threadId) && !threadsToInterrupt.includes(lease.threadId)) {
          threadsToInterrupt.push(lease.threadId);
        }
        const paused: VibeItemRecord = {
          ...item,
          status: "needs-you",
          activeReviewId: null,
          reviewAcknowledgment: null,
          ...(canResumeReview ? { resumeReviewId: review.reviewId } : {}),
          ...(review !== null && item.reviewRoundLimit > 0
            ? { reviewRoundLimit: item.reviewRoundLimit + 1 }
            : {}),
          attention: {
            kind: "stopped",
            message: `Device resource lease "${lease.resourceName}" was revoked by the owner.`,
            at: now,
          },
          resumeNote: stripReviewResourceWaitResumeNote(item.resumeNote),
          updatedAt: now,
        };
        yield* store.saveItem(paused);
        if (hasUnsettledProcess) {
          waitForProcessStop = true;
        } else {
          yield* store.deleteItemResourceLeases(item.itemId);
        }
        yield* addSystemNote(
          paused,
          `Owner revoked device resource lease "${lease.resourceName}" and paused the reviewer.`,
        );
      } else if (item.status === "waiting-resource") {
        yield* store.deleteItemResourceLeases(item.itemId);
        const review = owner.review;
        if (review !== null) {
          const canResumeReview =
            review.grades.length === 0 && item.submittedAt !== null && item.briefChangedAt == null;
          yield* store.saveReview({
            ...review,
            status: "invalid",
            summary:
              review.summary ??
              (review.grades.length === 0
                ? `Device resource lease for "${lease.resourceName}" was revoked by the owner.`
                : null),
            completedAt: now,
          });
          threadsToInterrupt.push(review.reviewerThreadId);
          const paused: VibeItemRecord = {
            ...item,
            status: "needs-you",
            activeReviewId: null,
            reviewAcknowledgment: null,
            ...(canResumeReview ? { resumeReviewId: review.reviewId } : {}),
            ...(item.reviewRoundLimit > 0 ? { reviewRoundLimit: item.reviewRoundLimit + 1 } : {}),
            attention: {
              kind: "stopped",
              message: `Device resource lease for "${lease.resourceName}" was revoked by the owner.`,
              at: now,
            },
            resumeNote: stripReviewResourceWaitResumeNote(item.resumeNote),
            updatedAt: now,
          };
          yield* store.saveItem(paused);
          yield* addSystemNote(
            paused,
            `Owner revoked device resource lease request for "${lease.resourceName}".`,
          );
        } else {
          const paused: VibeItemRecord = {
            ...item,
            status: "needs-you",
            attention: {
              kind: "stopped",
              message: `Device resource lease for "${lease.resourceName}" was revoked by the owner.`,
              at: now,
            },
            promptText: null,
            promptMessageId: null,
            promptDispatchedAt: null,
            promptAttempts: 0,
            advisorThreadId: null,
            advisorPromptMessageId: null,
            advisorPromptDispatchedAt: null,
            advisorPromptAttempts: 0,
            advisorReason: null,
            resumeNote: null,
            updatedAt: now,
          };
          yield* store.saveItem(paused);
          if (item.advisorThreadId !== null) threadsToInterrupt.push(item.advisorThreadId);
          if (item.workerThreadId !== null) threadsToInterrupt.push(item.workerThreadId);
          yield* addSystemNote(
            paused,
            `Owner revoked device resource lease request for "${lease.resourceName}".`,
          );
        }
      } else {
        const retiringSession =
          lease.state === "held" && lease.processToken !== null && store.processes !== undefined
            ? Option.getOrNull(yield* store.getProcessSessionByToken(lease.processToken))
            : null;
        if (retiringSession !== null && !retiringSession.settled) {
          waitForProcessStop = true;
        } else {
          yield* store.deleteResourceLease(leaseId);
        }
        yield* addSystemNote(item, `Owner revoked device resource lease "${lease.resourceName}".`);
      }
    } else {
      const retiringSession =
        lease.state === "held" && lease.processToken !== null && store.processes !== undefined
          ? Option.getOrNull(yield* store.getProcessSessionByToken(lease.processToken))
          : null;
      if (retiringSession !== null && !retiringSession.settled) {
        waitForProcessStop = true;
      } else {
        yield* store.deleteResourceLease(leaseId);
      }
    }

    const boards = yield* store.listBoards();
    const changedProjects = new Set<ProjectId>([lease.projectId, projectId]);
    for (const b of boards) changedProjects.add(b.projectId);
    if (!waitForProcessStop) {
      const reconciled = yield* reconcileHostResourceLeasesTx({
        store,
        now,
        addSystemNote,
        ...leaseReaders(input),
      });
      for (const affectedProject of reconciled.changedProjects) {
        changedProjects.add(affectedProject);
      }
    }

    return {
      changedProjects,
      wake: !waitForProcessStop,
      threadsToInterrupt,
      waitForProcessStop,
      itemId: lease.itemId,
    };
  });

export const readWorkerHostResourceStatus = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
  readonly itemId?: VibeItemId | undefined;
  readonly resource?: string;
}): Effect.Effect<ResourceLeaseStatusResult, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, threadId } = input;
    let item: VibeItemRecord;
    if (input.itemId !== undefined) {
      const itemOption = yield* store.getItem(input.itemId);
      if (Option.isNone(itemOption)) {
        return yield* new VibeInvalidRequestError({
          detail: "This chat is not bound to an active Vibe worker or reviewer item.",
        });
      }
      item = itemOption.value;
    } else {
      const caller = yield* resolveActiveLeaseCaller(store, threadId, "status");
      item = caller.item;
    }
    const boards = yield* store.listBoards();
    const configuredResources = yield* loadEffectiveDeviceResources(store, boards);
    if (configuredResources.length === 0) {
      return {
        resources: [],
        detail:
          "No device resources are turned on for this device, so nothing is limited. Continue without a lease.",
      };
    }

    let targets = configuredResources;
    if (input.resource !== undefined) {
      const matched = findConfiguredDeviceResource(configuredResources, input.resource);
      if (!matched) {
        const off = findOffResource({
          name: input.resource,
          item,
          itemLeases: yield* store.listItemResourceLeases(item.itemId),
          deviceResources: configuredResources,
        });
        if (!off) return yield* unknownResourceError(input.resource, configuredResources);
        return { resources: [], detail: offResourceNotice(off.name) };
      }
      targets = [matched];
    }

    const { leases: allLeases, pools, lineOf } = yield* readResourceLines(store);
    const capacities = computeDeviceResourceCapacities(
      configuredResources,
      boards.map((b) => b.projectId),
    );
    const entries: Array<ResourceLeaseStatusEntry> = targets.map((target) => {
      const key = vibeHostResourceKey(target.name);
      const rows = allLeases.filter((lease) => lease.resourceKey === key);
      const holders = rows.filter((row) => row.state === "held" || row.state === "granted");
      const line = lineOf(key);
      const mine = rows.find((row) => row.itemId === item.itemId) ?? null;
      const pool = pools.get(key);
      const myPlace = line.find((place) => place.leaseId === mine?.leaseId);
      const myPosition = myPlace ? NonNegativeInt.make(myPlace.position) : null;
      const capInfo = capacities.get(key);
      const mode = capInfo?.mode ?? vibeHostResourceEffectiveMode(target);
      const budgetCap = capInfo?.budgetCap ?? vibeHostResourceBudgetCap(target);
      const used = holders.reduce((sum, row) => sum + row.amount, pool?.used ?? 0);
      const excess = Math.max(0, used - budgetCap);
      return {
        name: target.name,
        mode,
        capacity: NonNegativeInt.make(budgetCap),
        budgetCap: NonNegativeInt.make(budgetCap),
        used: NonNegativeInt.make(used),
        excess: NonNegativeInt.make(excess),
        overBudget: used > budgetCap,
        heldCount: NonNegativeInt.make(holders.length + (pool?.holders.length ?? 0)),
        queueLength: NonNegativeInt.make(line.length),
        myState: mine?.state ?? null,
        myAmount: mine ? NonNegativeInt.make(mine.amount) : null,
        myUnit: mine?.unit ?? null,
        myPosition,
      };
    });

    const summary = entries
      .map((entry) => {
        const usageText =
          entry.mode === "percentage"
            ? `${entry.used}%/${entry.budgetCap}% used${entry.overBudget ? ` (over budget by +${entry.excess}%)` : ""}`
            : `${entry.used}/${entry.budgetCap} slots used${entry.overBudget ? ` (over budget by +${entry.excess})` : ""}`;
        const mineText =
          entry.myState === "waiting" && entry.myPosition !== null
            ? ` (you: waiting #${entry.myPosition}${entry.myAmount && entry.myUnit ? ` · ${formatVibeResourceAmount(entry.myAmount, entry.myUnit)}` : ""})`
            : entry.myState
              ? ` (you: ${entry.myState}${entry.myAmount && entry.myUnit ? ` · ${formatVibeResourceAmount(entry.myAmount, entry.myUnit)}` : ""})`
              : "";
        return `${entry.name}: ${usageText}, ${entry.queueLength} waiting${mineText}`;
      })
      .join("; ");

    return {
      resources: entries,
      detail: summary,
    };
  });

/** Deterministic pending thread ID placeholder for pre-start items waiting on device resources. */
export function pendingResourceWaitThreadId(itemId: VibeItemId): ThreadId {
  return ThreadId.make(`vibe-item-pending:${itemId}`);
}
