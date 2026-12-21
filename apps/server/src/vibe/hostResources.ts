import * as NodeCrypto from "node:crypto";
import {
  NonNegativeInt,
  ThreadId,
  VibeInvalidRequestError,
  VibeNotFoundError,
  VibeResourceLeaseId,
  type IsoDateTime,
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
  type VibeItemPriority,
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
  vibeHostResourceBudgetCap,
  vibeHostResourceEffectiveMode,
  vibeHostResourceKey,
  vibeHostResourceUnit,
  vibeItemPriorityRank,
} from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  VibeDeployReservation,
  VibeItemRecord,
  VibeProcessSessionInfo,
  VibeResourceLeaseRow,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";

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
        position: waiting ? NonNegativeInt.make(pool.queue.length + 1) : null,
      });
    }
  }
  return pools;
}

export const checkDeployAdmission = (
  store: VibeStoreShape,
  releaseId: VibeDeployReservation["releaseId"],
) =>
  Effect.gen(function* () {
    const reservations = yield* store.listDeployReservations();
    const mine = reservations.find((row) => row.releaseId === releaseId);
    if (!mine) return "waiting" as const;
    if (mine.state === "held") return "ready" as const;
    const resources = yield* loadEffectiveDeviceResources(store);
    const resolved = resolveVibeRequiredResources(mine.resources, resources);
    if (!resolved.ok) return "invalid" as const;
    const pools = deployPools(reservations);
    const caps = computeDeviceResourceCapacities(resources, []);
    const tickets = yield* store.listResourceLeases();
    for (const estimate of resolved.resources) {
      const key = vibeHostResourceKey(estimate.resource);
      const pool = pools.get(key);
      if (!pool || pool.queue[0]?.releaseId !== releaseId) return "waiting" as const;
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
    return estimates.some(({ resource, amount }) => {
      const key = vibeHostResourceKey(resource);
      const pool = pools.get(key);
      if (!pool) return false;
      let otherUsed = pool.used;
      let own = 0;
      for (const row of tickets) {
        if (row.resourceKey !== key || row.state === "waiting") continue;
        if (row.itemId === item.itemId) own += row.amount;
        else otherUsed += row.amount;
      }
      return (
        amount > own &&
        (pool.queue.length > 0 || otherUsed + amount > (caps.get(key)?.budgetCap ?? 0))
      );
    });
  });

function itemRequiresResource(item: VibeItemRecord, resourceKey: string): boolean {
  return (item.requiredResources ?? []).some(
    (entry) => vibeHostResourceKey(entry.resource) === resourceKey,
  );
}

function compareWaitingLeasePriority(
  left: VibeResourceLeaseRow,
  right: VibeResourceLeaseRow,
  itemPriorities: ReadonlyMap<VibeItemId, VibeItemPriority | null | undefined>,
  minSeqByItem: ReadonlyMap<VibeItemId, number>,
): number {
  const rankDiff =
    vibeItemPriorityRank(itemPriorities.get(left.itemId)) -
    vibeItemPriorityRank(itemPriorities.get(right.itemId));
  if (rankDiff !== 0) return rankDiff;
  const minSeqDiff =
    (minSeqByItem.get(left.itemId) ?? left.seq) - (minSeqByItem.get(right.itemId) ?? right.seq);
  if (minSeqDiff !== 0) return minSeqDiff;
  if (left.seq !== right.seq) return left.seq - right.seq;
  return left.leaseId < right.leaseId ? -1 : left.leaseId > right.leaseId ? 1 : 0;
}

const computeWaitingLeasePosition = (input: {
  readonly store: VibeStoreShape;
  readonly resourceLeases: ReadonlyArray<VibeResourceLeaseRow>;
  readonly targetLeaseId: VibeResourceLeaseId;
  readonly knownItemPriorities?: ReadonlyMap<VibeItemId, VibeItemPriority | null | undefined>;
}): Effect.Effect<number, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const waiting = input.resourceLeases.filter((entry) => entry.state === "waiting");
    if (waiting.length === 0) return 1;
    const itemPriorities = new Map<VibeItemId, VibeItemPriority | null | undefined>(
      input.knownItemPriorities ?? [],
    );
    const minSeqByItem = new Map<VibeItemId, number>();
    for (const row of waiting) {
      const prevMin = minSeqByItem.get(row.itemId);
      if (prevMin === undefined || row.seq < prevMin) {
        minSeqByItem.set(row.itemId, row.seq);
      }
      if (!itemPriorities.has(row.itemId)) {
        const loaded = yield* input.store.getItem(row.itemId);
        itemPriorities.set(
          row.itemId,
          Option.isSome(loaded) ? (loaded.value.priority ?? null) : null,
        );
      }
    }
    const ordered = waiting.toSorted((left, right) =>
      compareWaitingLeasePriority(left, right, itemPriorities, minSeqByItem),
    );
    const index = ordered.findIndex((entry) => entry.leaseId === input.targetLeaseId);
    const key = waiting[0]?.resourceKey;
    const ahead = key
      ? (deployPools(yield* input.store.listDeployReservations()).get(key)?.queue.length ?? 0)
      : 0;
    return ahead + (index >= 0 ? index + 1 : ordered.length);
  });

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
  readonly itemPriorities?:
    | ReadonlyMap<VibeItemId, VibeItemPriority | null | undefined>
    | undefined;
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

  const itemPriorities = input.itemPriorities ?? new Map<VibeItemId, VibeItemPriority | null>();
  const minSeqByItem = new Map<VibeItemId, number>();
  for (const lease of input.leases) {
    if (lease.state !== "waiting") continue;
    const prev = minSeqByItem.get(lease.itemId);
    if (prev === undefined || lease.seq < prev) {
      minSeqByItem.set(lease.itemId, lease.seq);
    }
  }

  const leasesByKey = new Map<string, Array<VibeResourceLeaseRow>>();
  for (const lease of input.leases) {
    const bucket = leasesByKey.get(lease.resourceKey);
    if (bucket) {
      bucket.push(lease);
    } else {
      leasesByKey.set(lease.resourceKey, [lease]);
    }
  }

  const itemWaits = new Map<VibeItemId, VibeItemResourceWait>();
  for (const [key, rows] of leasesByKey) {
    const waitingRows = rows
      .filter((row) => row.state === "waiting")
      .toSorted((a, b) => compareWaitingLeasePriority(a, b, itemPriorities, minSeqByItem));
    let waitPosition = deployments.get(key)?.queue.length ?? 0;
    for (const row of waitingRows) {
      waitPosition += 1;
      const prev = itemWaits.get(row.itemId);
      // Keep the highest queue position (the bottleneck resource) if an item waits on multiple resources.
      if (!prev || prev.state === "granted" || waitPosition > prev.position) {
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(waitPosition),
          state: "waiting",
          amount: NonNegativeInt.make(row.amount),
          unit: row.unit,
          priority: itemPriorities.get(row.itemId) ?? null,
          requestedAt: row.requestedAt,
          grantedAt: null,
        });
      }
    }
    for (const row of rows) {
      if (row.state === "granted" && !itemWaits.has(row.itemId)) {
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(0),
          state: "granted",
          amount: NonNegativeInt.make(row.amount),
          unit: row.unit,
          priority: itemPriorities.get(row.itemId) ?? null,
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
    const waitingRows = rows
      .filter((row) => row.state === "waiting")
      .toSorted((a, b) => compareWaitingLeasePriority(a, b, itemPriorities, minSeqByItem));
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
        priority: itemPriorities.get(row.itemId) ?? null,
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

    const queue = pool?.queue ?? [];
    let waitPos = queue.length;
    for (const row of waitingRows) {
      waitPos += 1;
      const title = input.itemTitles.get(row.itemId) ?? row.itemId;
      const projectName = input.projectNames?.get(row.projectId);
      queue.push({
        leaseId: row.leaseId,
        resource: displayName,
        state: "waiting",
        origin: row.origin,
        amount: NonNegativeInt.make(row.amount),
        unit: row.unit,
        priority: itemPriorities.get(row.itemId) ?? null,
        projectId: row.projectId,
        ...(projectName ? { projectName } : {}),
        itemId: row.itemId,
        itemTitle: title,
        threadId: row.threadId,
        position: NonNegativeInt.make(waitPos),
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

export interface HostResourceReconcileOutcome {
  readonly changedProjects: ReadonlySet<ProjectId>;
  readonly promotedAny: boolean;
}

/**
 * Reconciles device-wide resource leases across all projects against item states
 * and the process registry, releasing dead/orphaned/left-active-work holders and
 * atomically promoting multi-resource waiters in strict FIFO order.
 */
export const reconcileHostResourceLeasesTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Only a confirmed end releases an idle on-demand hold. A live Builder
   * can still own a reservation after an individual subprocess exits.
   */
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<HostResourceReconcileOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, addSystemNote, readLeaseTurn } = input;
    const [boards, initialLeases] = yield* Effect.all([
      store.listBoards(),
      store.listResourceLeases(),
    ]);
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const allProjectIds = boards.map((board) => board.projectId);
    const capacities = computeDeviceResourceCapacities(deviceResources, allProjectIds);
    const boardByProject = new Map(boards.map((board) => [board.projectId, board]));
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

    const pendingInterruptsCache = new Map<ProjectId, boolean>();
    const blockerCache = new Map<ProjectId, VibeItemId | null>();
    const usageLimitedCache = new Map<ProjectId, boolean>();
    const isWaiterClaimable = (projectId: ProjectId, itemId: VibeItemId) =>
      Effect.gen(function* () {
        const board = boardByProject.get(projectId);
        if (!board || board.status !== "running") return false;
        let usageLimited = usageLimitedCache.get(projectId);
        if (usageLimited === undefined) {
          const paused = yield* store.listProjectItemsByStatus(projectId, ["needs-you"]);
          usageLimited = paused.some((entry) => isVibeUsageLimitedAttention(entry.attention));
          usageLimitedCache.set(projectId, usageLimited);
        }
        if (usageLimited) return false;
        let hasInterrupts = pendingInterruptsCache.get(projectId);
        if (hasInterrupts === undefined) {
          hasInterrupts = yield* store.hasPendingInterrupts(projectId);
          pendingInterruptsCache.set(projectId, hasInterrupts);
        }
        if (hasInterrupts) return false;
        let blockerId = blockerCache.get(projectId);
        if (blockerId === undefined) {
          const blocker = yield* store.activationBlocker(projectId);
          blockerId = blocker?.itemId ?? null;
          blockerCache.set(projectId, blockerId);
        }
        return blockerId === null || blockerId === itemId;
      });

    const pausedItemIds = new Set<VibeItemId>();
    const pauseItemForRemovedResource = (item: VibeItemRecord, resourceName: string) =>
      Effect.gen(function* () {
        yield* store.deleteItemResourceLeases(item.itemId);
        if (pausedItemIds.has(item.itemId)) return;
        pausedItemIds.add(item.itemId);
        const paused: VibeItemRecord = {
          ...item,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: `Device resource "${resourceName}" was removed from device settings.`,
            at: now,
          },
          updatedAt: now,
        };
        yield* store.saveItem(paused);
        itemCache.set(item.itemId, paused);
        yield* addSystemNote(
          paused,
          `Released wait for "${resourceName}" because it was removed from device settings.`,
        );
        markDeviceAffected(item.projectId);
      });

    const surviving: Array<VibeResourceLeaseRow> = [];
    const itemsWithDroppedReservedWaits = new Set<VibeItemId>();
    for (const lease of initialLeases) {
      if (pausedItemIds.has(lease.itemId)) continue;
      const item = yield* loadItem(lease.itemId);
      const builderStillActive = () =>
        item &&
        lease.state === "held" &&
        item.workerThreadId === lease.threadId &&
        (item.status === "working" ||
          (item.status === "needs-you" && item.attention?.kind === "turn-failed")) &&
        readLeaseTurn
          ? readLeaseTurn(lease.threadId, lease.requestedAt).pipe(
              Effect.map((state) => state !== "ended"),
            )
          : Effect.succeed(false);
      const itemStillValid =
        item !== null &&
        ((lease.state === "held" &&
          (item.status === "working" ||
            (item.status === "reviewing" && lease.origin === "reserved"))) ||
          (lease.state === "waiting" && item.status === "waiting-resource") ||
          (lease.state === "granted" &&
            (item.status === "waiting-resource" || item.status === "working")));

      if (!itemStillValid) {
        if (yield* builderStillActive()) {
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
        if (!findConfiguredDeviceResource(deviceResources, lease.resourceName)) {
          yield* pauseItemForRemovedResource(item, lease.resourceName);
          continue;
        }
        surviving.push(lease);
        continue;
      }

      if (lease.state === "granted") {
        if (!findConfiguredDeviceResource(deviceResources, lease.resourceName)) {
          if (item.status === "waiting-resource") {
            yield* pauseItemForRemovedResource(item, lease.resourceName);
          } else {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released device resource lease "${lease.resourceName}" because it was removed from device settings.`,
            );
            markDeviceAffected(lease.projectId);
          }
          continue;
        }
        if (item.status === "waiting-resource") {
          if (!(yield* isWaiterClaimable(lease.projectId, lease.itemId))) {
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

      // `lease.state === "held"`: if the owner disabled/removed this resource from device
      // settings, release the obsolete lease immediately without interrupting the running task.
      if (!findConfiguredDeviceResource(deviceResources, lease.resourceName)) {
        yield* store.deleteResourceLease(lease.leaseId);
        yield* addSystemNote(
          item,
          `Released device resource lease "${lease.resourceName}" because it was removed from device settings.`,
        );
        markDeviceAffected(lease.projectId);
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
          } else if (lease.origin === "reserved" && (yield* builderStillActive())) {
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
        } else if (item.promptDispatchedAt !== null) {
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
            (yield* readLeaseTurn(lease.threadId, lease.requestedAt)) === "ended"
          ) {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released on-demand device resource lease "${lease.resourceName}" after the worker turn finished with no active job.`,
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
          } else if (dead && lease.origin === "reserved" && (yield* builderStillActive())) {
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

    // Filter out any rows whose item was paused midway through the loop.
    const activeSurviving = surviving.filter((row) => !pausedItemIds.has(row.itemId));

    // If a waiting-resource item lost all of its reserved leases, return it to the front of the queue.
    let promotedAny = false;
    for (const itemId of itemsWithDroppedReservedWaits) {
      if (pausedItemIds.has(itemId)) continue;
      const item = yield* loadItem(itemId);
      if (!item || item.status !== "waiting-resource") continue;
      const remaining = activeSurviving.some((row) => row.itemId === itemId);
      if (remaining) continue;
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
      markDeviceAffected(item.projectId);
      promotedAny = true;
    }

    // Track current active (`held` or `granted`) reserved amounts per resource key.
    const deployments = deployPools(yield* store.listDeployReservations());
    const activeUsedByKey = new Map<string, number>();
    const waitingByItem = new Map<VibeItemId, Array<VibeResourceLeaseRow>>();
    for (const row of activeSurviving) {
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

    // Load waiting items ahead of sorting so priority order (blocker > high > medium > low)
    // and stable earliest-seq tie-breaking govern admission atomically.
    const waitingItemsWithMeta: Array<{
      readonly itemId: VibeItemId;
      readonly item: VibeItemRecord | null;
      readonly rows: ReadonlyArray<VibeResourceLeaseRow>;
      readonly minSeq: number;
      readonly firstLeaseId: string;
    }> = [];
    for (const [itemId, waiterRows] of waitingByItem) {
      const item = yield* loadItem(itemId);
      let minSeq = Number.MAX_SAFE_INTEGER;
      let firstLeaseId = "";
      for (const row of waiterRows) {
        if (row.seq < minSeq) {
          minSeq = row.seq;
          firstLeaseId = row.leaseId;
        }
      }
      waitingItemsWithMeta.push({ itemId, item, rows: waiterRows, minSeq, firstLeaseId });
    }

    waitingItemsWithMeta.sort((a, b) => {
      const rankDiff =
        vibeItemPriorityRank(a.item?.priority) - vibeItemPriorityRank(b.item?.priority);
      if (rankDiff !== 0) return rankDiff;
      if (a.minSeq !== b.minSeq) return a.minSeq - b.minSeq;
      return a.firstLeaseId < b.firstLeaseId ? -1 : a.firstLeaseId > b.firstLeaseId ? 1 : 0;
    });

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
      if (!(yield* isWaiterClaimable(firstRow.projectId, itemId))) {
        continue;
      }

      // Atomic all-or-nothing budget check across every resource this item needs.
      const allAvailable = waiterRows.every((row) => {
        const cap = capacities.get(row.resourceKey)?.budgetCap ?? 1;
        const currentUsed = activeUsedByKey.get(row.resourceKey) ?? 0;
        const pool = deployments.get(row.resourceKey);
        return !pool?.queue.length && currentUsed + (pool?.used ?? 0) + row.amount <= cap;
      });
      if (!allAvailable) continue;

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
      const names = waiterRows
        .map((row) => `${row.resourceName} (${formatVibeResourceAmount(row.amount, row.unit)})`)
        .join(", ");
      yield* addSystemNote(
        item,
        `Device resource lease granted: ${names}. Taking the next free slot.`,
      );
      markDeviceAffected(firstRow.projectId);
    }

    return { changedProjects, promotedAny };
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
export const acquireItemRequiredResourcesTx = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly threadId: ThreadId;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<AcquireItemResourcesOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, threadId, now, addSystemNote, readLeaseTurn } = input;
    const requested = item.requiredResources ?? [];
    if (requested.length === 0) {
      return { status: "not-needed", changedProjects: new Set() };
    }

    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    const checked = resolveVibeRequiredResources(requested, deviceResources);
    const resolved = checked.ok ? checked.resources : [];
    if (resolved.length === 0) {
      return { status: "not-needed", changedProjects: new Set() };
    }

    const reconciled = yield* reconcileHostResourceLeasesTx({
      store,
      now,
      addSystemNote,
      ...(readLeaseTurn ? { readLeaseTurn } : {}),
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
      if (pool?.queue.length && estimate.amount > ownActive) return false;
      return otherUsed + (pool?.used ?? 0) + estimate.amount <= cap;
    });

    if (canAcquireAll) {
      const resolvedKeys = new Set(resolved.map((entry) => vibeHostResourceKey(entry.resource)));
      for (const stale of itemLeases) {
        if (stale.origin === "reserved" && !resolvedKeys.has(stale.resourceKey)) {
          yield* store.deleteResourceLease(stale.leaseId);
        }
      }
      for (const estimate of resolved) {
        const key = vibeHostResourceKey(estimate.resource);
        const existing = itemLeasesByKey.get(key);
        if (existing) {
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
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
    if (itemLeases.length > 0) {
      yield* store.deleteItemResourceLeases(item.itemId);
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
      `Waiting for device resource(s): ${labels}. Worker slot stays free for routine work.`,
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
export const reconcileItemRequiredResourcesChangeTx = (input: {
  readonly store: VibeStoreShape;
  readonly item: VibeItemRecord;
  readonly nextRequiredResources: ReadonlyArray<VibeRequiredResourceInput>;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<ReconcileRequiredResourcesChangeOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, item, nextRequiredResources, now, addSystemNote, readLeaseTurn } = input;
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
    const checked = resolveVibeRequiredResources(nextRequiredResources, deviceResources);
    const resolved = checked.ok ? checked.resources : [];
    const nextByKey = new Map(
      resolved.map((entry) => [vibeHostResourceKey(entry.resource), entry]),
    );
    const changedProjects = new Set<ProjectId>();
    const markAll = () => {
      changedProjects.add(item.projectId);
      for (const board of boards) changedProjects.add(board.projectId);
    };

    let mutated = false;
    let wake = false;
    let nextItem = item;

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
            lease.unit !== nextEstimate.unit;
          if (needsUpdate) {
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
            revisedLabels.push(formatVibeResourceEstimate(nextEstimate));
            mutated = true;
          }
        }
      }

      // Add newly estimated resources to already-running work so live increases show over-budget
      // excess immediately and block conflicting starts until capacity returns.
      const activeThreadId = item.workerThreadId ?? pendingResourceWaitThreadId(item.itemId);
      for (const estimate of resolved) {
        const key = vibeHostResourceKey(estimate.resource);
        if (existingByKey.has(key)) continue;
        yield* store.insertResourceLease({
          leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
          resourceKey: key,
          resourceName: estimate.resource,
          projectId: item.projectId,
          itemId: item.itemId,
          threadId: activeThreadId,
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

      const addedEstimates = resolved.filter(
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
        const threadId = item.workerThreadId ?? pendingResourceWaitThreadId(item.itemId);
        for (const estimate of addedEstimates) {
          yield* store.insertResourceLease({
            leaseId: VibeResourceLeaseId.make(NodeCrypto.randomUUID()),
            resourceKey: vibeHostResourceKey(estimate.resource),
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
        mutated = true;
      }

      const remaining = yield* store.listItemResourceLeases(item.itemId);
      if (remaining.length === 0) {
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
        ...(readLeaseTurn ? { readLeaseTurn } : {}),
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

export const requestHostResourceLeaseTx = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
  readonly resource: string;
  readonly amount?: number | undefined;
  readonly unit?: VibeResourceUnit | undefined;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<
  {
    readonly result: RequestResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote, readLeaseTurn } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    if (item.status !== "working" && item.status !== "waiting-resource") {
      return yield* new VibeInvalidRequestError({
        detail: `Cannot request a device resource lease while item is ${item.status}.`,
      });
    }
    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    if (deviceResources.length === 0) {
      return yield* new VibeInvalidRequestError({
        detail:
          "No device resources are configured on this device. Ask the owner to enable device resources in board settings.",
      });
    }
    const configured = findConfiguredDeviceResource(deviceResources, input.resource);
    if (!configured) {
      const allowed = deviceResources.map((r) => r.name).join(", ");
      return yield* new VibeInvalidRequestError({
        detail: `Device resource "${input.resource.trim()}" is not in this device's configured resources (${allowed}).`,
      });
    }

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
      ...(readLeaseTurn ? { readLeaseTurn } : {}),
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
    if (
      existing &&
      pool &&
      input.amount !== undefined &&
      requestedAmount > existing.amount &&
      (pool.queue.length ||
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
        if (input.amount !== undefined && existing.amount !== requestedAmount) {
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
            state: "held",
            amount: requestedAmount,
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
            ...(readLeaseTurn ? { readLeaseTurn } : {}),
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
            detail: `You already hold the device resource lease for "${configured.name}" (${formatVibeResourceAmount(input.amount !== undefined ? requestedAmount : existing.amount, expectedUnit)}).`,
          },
          changedProjects,
          wake,
        };
      }
      if (existing.state === "granted") {
        if (item.status === "working") {
          const session = Option.getOrNull(
            yield* store.findActiveProcessSession(threadId, item.itemId),
          );
          const token =
            session !== null && session.epoch === store.runtimeEpoch ? session.token : null;
          yield* store.updateResourceLease({
            leaseId: existing.leaseId,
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
            detail: `Lease granted for "${configured.name}" (${formatVibeResourceAmount(effectiveAmt, expectedUnit)}). Release it with vibe_resource_lease action='release' when finished.`,
          },
          changedProjects,
          wake,
        };
      }
      const waitPosition = yield* computeWaitingLeasePosition({
        store,
        resourceLeases,
        targetLeaseId: existing.leaseId,
        knownItemPriorities: new Map([[item.itemId, item.priority ?? null]]),
      });
      return {
        result: {
          status: "waiting",
          resource: configured.name,
          leaseId: existing.leaseId,
          amount: existing.amount,
          unit: existing.unit,
          position: Math.max(1, waitPosition),
          detail: `Waiting on ${configured.name} (${formatVibeResourceAmount(existing.amount, existing.unit)}, position ${Math.max(1, waitPosition)}). Your concurrency slot is freed while you wait; end your turn with AGENT_STOP and Solla will resume this chat once the lease is granted.`,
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

    if (
      item.status === "working" &&
      !pool?.queue.length &&
      activeUsed + (pool?.used ?? 0) + requestedAmount <= effectiveCap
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
          detail: `Lease granted for "${configured.name}" (${formatVibeResourceAmount(requestedAmount, expectedUnit)}). Release it with vibe_resource_lease action='release' as soon as you finish using the resource.`,
        },
        changedProjects,
        wake,
      };
    }

    const heldOther = itemLeases.find(
      (entry) => entry.state === "held" || entry.state === "granted",
    );
    if (heldOther) {
      return yield* new VibeInvalidRequestError({
        detail: `Release your current lease ("${heldOther.resourceName}") before waiting on "${configured.name}".`,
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
    const updatedResourceLeases = yield* store.listResourceLeases(resourceKey);
    const position = yield* computeWaitingLeasePosition({
      store,
      resourceLeases: updatedResourceLeases,
      targetLeaseId: leaseId,
      knownItemPriorities: new Map([[item.itemId, item.priority ?? null]]),
    });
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

export const releaseHostResourceLeaseTx = (input: {
  readonly store: VibeStoreShape;
  readonly threadId: ThreadId;
  readonly resource?: string;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<
  {
    readonly result: ReleaseResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote, readLeaseTurn } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    const boards = yield* store.listBoards();
    const deviceResources = yield* loadEffectiveDeviceResources(store, boards);
    let targetKey: string | undefined;
    if (input.resource !== undefined) {
      if (deviceResources.length === 0) {
        return yield* new VibeInvalidRequestError({
          detail: "No device resources are configured on this device.",
        });
      }
      const configured = findConfiguredDeviceResource(deviceResources, input.resource);
      if (!configured) {
        const allowed = deviceResources.map((r) => r.name).join(", ");
        return yield* new VibeInvalidRequestError({
          detail: `Device resource "${input.resource.trim()}" is not in this device's configured resources (${allowed}).`,
        });
      }
      targetKey = vibeHostResourceKey(configured.name);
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

    const reconciled = yield* reconcileHostResourceLeasesTx({
      store,
      now,
      addSystemNote,
      ...(readLeaseTurn ? { readLeaseTurn } : {}),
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

export const revokeHostResourceLeaseTx = (input: {
  readonly store: VibeStoreShape;
  readonly projectId: ProjectId;
  readonly leaseId: VibeResourceLeaseId;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly readLeaseTurn?: ReadLeaseTurn;
}): Effect.Effect<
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
    const { store, projectId, leaseId, now, addSystemNote, readLeaseTurn } = input;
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
      } else if (item.status === "waiting-resource") {
        yield* store.deleteItemResourceLeases(item.itemId);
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
        ...(readLeaseTurn ? { readLeaseTurn } : {}),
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
    const itemOption =
      input.itemId !== undefined
        ? yield* store.getItem(input.itemId)
        : yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker or reviewer item.",
      });
    }
    const item = itemOption.value;
    const boards = yield* store.listBoards();
    const configuredResources = yield* loadEffectiveDeviceResources(store, boards);
    if (configuredResources.length === 0) {
      return {
        resources: [],
        detail: "No device resources are configured on this device.",
      };
    }

    let targets = configuredResources;
    if (input.resource !== undefined) {
      const matched = findConfiguredDeviceResource(configuredResources, input.resource);
      if (!matched) {
        const allowed = configuredResources.map((r) => r.name).join(", ");
        return yield* new VibeInvalidRequestError({
          detail: `Device resource "${input.resource.trim()}" is not in this device's configured resources (${allowed}).`,
        });
      }
      targets = [matched];
    }

    const allLeases = yield* store.listResourceLeases();
    const capacities = computeDeviceResourceCapacities(
      configuredResources,
      boards.map((b) => b.projectId),
    );
    const waiterItemIds = new Set(
      allLeases.filter((lease) => lease.state === "waiting").map((lease) => lease.itemId),
    );
    const itemPriorities = new Map<VibeItemId, VibeItemPriority | null>();
    for (const waiterItemId of waiterItemIds) {
      const waiterItem = Option.getOrNull(yield* store.getItem(waiterItemId));
      itemPriorities.set(waiterItemId, waiterItem?.priority ?? null);
    }
    const minSeqByItem = new Map<VibeItemId, number>();
    for (const lease of allLeases) {
      if (lease.state !== "waiting") continue;
      const prev = minSeqByItem.get(lease.itemId);
      if (prev === undefined || lease.seq < prev) minSeqByItem.set(lease.itemId, lease.seq);
    }

    const deployments = deployPools(yield* store.listDeployReservations());
    const entries: Array<ResourceLeaseStatusEntry> = targets.map((target) => {
      const key = vibeHostResourceKey(target.name);
      const rows = allLeases.filter((lease) => lease.resourceKey === key);
      const holders = rows.filter((row) => row.state === "held" || row.state === "granted");
      const waiters = rows
        .filter((row) => row.state === "waiting")
        .toSorted((a, b) => compareWaitingLeasePriority(a, b, itemPriorities, minSeqByItem));
      const mine = rows.find((row) => row.itemId === item.itemId) ?? null;
      const pool = deployments.get(key);
      const ahead = pool?.queue.length ?? 0;
      const myPosition =
        mine?.state === "waiting"
          ? NonNegativeInt.make(
              ahead + waiters.findIndex((row) => row.leaseId === mine.leaseId) + 1,
            )
          : null;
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
        queueLength: NonNegativeInt.make(waiters.length + ahead),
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
