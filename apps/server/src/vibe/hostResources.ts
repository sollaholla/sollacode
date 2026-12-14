import * as NodeCrypto from "node:crypto";
import {
  NonNegativeInt,
  VibeInvalidRequestError,
  VibeNotFoundError,
  VibeResourceLeaseId,
  type IsoDateTime,
  type ProjectId,
  type ThreadId,
  type VibeBoard,
  type VibeError,
  type VibeHostResourceConfig,
  type VibeHostResourceName,
  type VibeHostResourceState,
  type VibeItemId,
  type VibeItemResourceWait,
  type VibeResourceLeaseEntry,
} from "@t3tools/contracts";
import { vibeHostResourceKey } from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type {
  VibeItemRecord,
  VibeProcessSessionInfo,
  VibeResourceLeaseRow,
  VibeStoreShape,
} from "../persistence/Services/VibeStore.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";

export interface HostResourceCapacityInfo {
  readonly resourceKey: string;
  readonly name: VibeHostResourceName;
  readonly capacity: number;
  readonly projectIds: ReadonlySet<ProjectId>;
}

/**
 * Computes host-wide effective capacity per canonical resource key across all boards.
 * When multiple projects opt into the same host resource name, the strictest configured
 * capacity applies host-wide so an exclusive resource (`capacity: 1`) is never oversubscribed.
 */
export function computeHostResourceCapacities(
  boards: ReadonlyArray<Pick<VibeBoard, "projectId" | "hostResources">>,
): Map<string, HostResourceCapacityInfo> {
  const map = new Map<
    string,
    {
      name: VibeHostResourceName;
      capacity: number;
      projectIds: Set<ProjectId>;
    }
  >();
  for (const board of boards) {
    for (const resource of board.hostResources ?? []) {
      const key = vibeHostResourceKey(resource.name);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          name: resource.name,
          capacity: Math.max(1, resource.capacity),
          projectIds: new Set([board.projectId]),
        });
      } else {
        existing.capacity = Math.min(existing.capacity, Math.max(1, resource.capacity));
        existing.projectIds.add(board.projectId);
      }
    }
  }
  const result = new Map<string, HostResourceCapacityInfo>();
  for (const [resourceKey, info] of map) {
    result.set(resourceKey, {
      resourceKey,
      name: info.name,
      capacity: info.capacity,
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

/**
 * Derives live per-item `resourceWait` badges (with exact 1-based host-wide FIFO positions)
 * and the board's host-wide resource holder/queue summary from the authoritative lease rows.
 */
export function buildHostResourceView(input: {
  readonly projectId: ProjectId;
  readonly boards: ReadonlyArray<Pick<VibeBoard, "projectId" | "hostResources">>;
  readonly leases: ReadonlyArray<VibeResourceLeaseRow>;
  readonly itemTitles: ReadonlyMap<VibeItemId, string>;
}): {
  readonly itemWaits: Map<VibeItemId, VibeItemResourceWait>;
  readonly boardResources: ReadonlyArray<VibeHostResourceState>;
} {
  const capacities = computeHostResourceCapacities(input.boards);
  const currentBoard = input.boards.find((board) => board.projectId === input.projectId);
  const configuredKeys = new Set(
    (currentBoard?.hostResources ?? []).map((resource) => vibeHostResourceKey(resource.name)),
  );
  const configuredNameByKey = new Map(
    (currentBoard?.hostResources ?? []).map((resource) => [
      vibeHostResourceKey(resource.name),
      resource.name,
    ]),
  );

  // Include any resource configured on this board, or currently held/waited on by one of its items.
  const visibleKeys = new Set<string>(configuredKeys);
  for (const lease of input.leases) {
    if (lease.projectId === input.projectId) {
      visibleKeys.add(lease.resourceKey);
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
  for (const [, rows] of leasesByKey) {
    let waitPosition = 0;
    for (const row of rows) {
      if (row.state === "waiting") {
        waitPosition += 1;
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(waitPosition),
          state: "waiting",
          requestedAt: row.requestedAt,
          grantedAt: null,
        });
      } else if (row.state === "granted") {
        itemWaits.set(row.itemId, {
          resource: row.resourceName,
          position: NonNegativeInt.make(0),
          state: "granted",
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
  for (const resource of currentBoard?.hostResources ?? []) {
    orderedKeys.push(vibeHostResourceKey(resource.name));
  }
  for (const key of visibleKeys) {
    if (!configuredKeys.has(key)) orderedKeys.push(key);
  }

  const boardResources: Array<VibeHostResourceState> = [];
  for (const key of orderedKeys) {
    const rows = leasesByKey.get(key) ?? [];
    const capInfo = capacities.get(key);
    const displayName = configuredNameByKey.get(key) ?? capInfo?.name ?? rows[0]?.resourceName;
    if (!displayName) continue;
    const capacity = NonNegativeInt.make(capInfo?.capacity ?? 1);
    const holders: Array<VibeResourceLeaseEntry> = [];
    const queue: Array<VibeResourceLeaseEntry> = [];
    let waitPos = 0;
    for (const row of rows) {
      const title = input.itemTitles.get(row.itemId) ?? row.itemId;
      if (row.state === "waiting") {
        waitPos += 1;
        queue.push({
          leaseId: row.leaseId,
          resource: displayName,
          state: "waiting",
          projectId: row.projectId,
          itemId: row.itemId,
          itemTitle: title,
          threadId: row.threadId,
          position: NonNegativeInt.make(waitPos),
          requestedAt: row.requestedAt,
          grantedAt: null,
        });
      } else {
        holders.push({
          leaseId: row.leaseId,
          resource: displayName,
          state: row.state,
          projectId: row.projectId,
          itemId: row.itemId,
          itemTitle: title,
          threadId: row.threadId,
          position: null,
          requestedAt: row.requestedAt,
          grantedAt: row.grantedAt,
        });
      }
    }
    boardResources.push({
      name: displayName,
      capacity,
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
    // Previous server epoch: wait for processRegistry.sweep to inspect (`notice !== null`).
    // Once inspected, a live process keeps the lease; an empty snapshot releases it.
    if (session.notice === null) {
      return false;
    }
    return !hasLive;
  }
  // Same server epoch, unsettled.
  if (hasLive) {
    return false;
  }
  if (lease.processObserved && session.launcher === null && !isTokenPendingLaunch(session.token)) {
    return true;
  }
  return false;
}

/**
 * Matches boards where the Builder or Advisor model is paused on a provider usage limit,
 * keeping `VibeScheduler.claim()` and `reconcileHostResourceLeasesTx()` in lockstep so
 * usage-limited boards do not hold unclaimable granted leases and starve other projects.
 */
export function isVibeUsageLimitedAttention(attention: VibeItemRecord["attention"]): boolean {
  return (
    attention?.kind === "usage-limit" &&
    /^(?:Builder|Advisor) paused on a usage limit/u.test(attention.message)
  );
}

export interface HostResourceReconcileOutcome {
  readonly changedProjects: ReadonlySet<ProjectId>;
  readonly promotedAny: boolean;
}

/**
 * Reconciles host-wide resource leases against item states and the process registry,
 * releasing dead/orphaned/left-active-work holders and promoting waiting items in strict FIFO order.
 */
export const reconcileHostResourceLeasesTx = (input: {
  readonly store: VibeStoreShape;
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<HostResourceReconcileOutcome, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, now, addSystemNote } = input;
    const [boards, initialLeases] = yield* Effect.all([
      store.listBoards(),
      store.listResourceLeases(),
    ]);
    const capacities = computeHostResourceCapacities(boards);
    const boardByProject = new Map(boards.map((board) => [board.projectId, board]));
    const changedProjects = new Set<ProjectId>();
    const markResourceAffected = (resourceKey: string, extraProjectId?: ProjectId) => {
      if (extraProjectId) changedProjects.add(extraProjectId);
      const cap = capacities.get(resourceKey);
      if (cap) {
        for (const projectId of cap.projectIds) changedProjects.add(projectId);
      }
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
    const isWaiterClaimable = (
      projectId: ProjectId,
      itemId: VibeItemId,
      resourceName: VibeHostResourceName,
    ) =>
      Effect.gen(function* () {
        const board = boardByProject.get(projectId);
        if (!board || board.status !== "running") return false;
        if (!findConfiguredBoardResource(board, resourceName)) return false;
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

    const surviving: Array<VibeResourceLeaseRow> = [];
    for (const lease of initialLeases) {
      const item = yield* loadItem(lease.itemId);
      const itemStillValid =
        item !== null &&
        ((lease.state === "held" && item.status === "working") ||
          (lease.state === "waiting" && item.status === "waiting-resource") ||
          (lease.state === "granted" &&
            (item.status === "waiting-resource" || item.status === "working")));

      if (!itemStillValid) {
        if (
          lease.state === "held" &&
          lease.processToken !== null &&
          store.processes !== undefined
        ) {
          const retiringSession = Option.getOrNull(
            yield* store.getProcessSessionByToken(lease.processToken),
          );
          if (retiringSession !== null && !retiringSession.settled) {
            // Holder left active work (e.g. revoked or cancelled) while its tracked OS job is
            // still stopping. Keep capacity reserved until processRegistry confirms exit.
            surviving.push(lease);
            continue;
          }
        }
        yield* store.deleteResourceLease(lease.leaseId);
        markResourceAffected(lease.resourceKey, lease.projectId);
        continue;
      }

      if (lease.state === "waiting") {
        const board = boardByProject.get(lease.projectId);
        if (!board || !findConfiguredBoardResource(board, lease.resourceName)) {
          yield* store.deleteResourceLease(lease.leaseId);
          const paused: VibeItemRecord = {
            ...item,
            status: "needs-you",
            attention: {
              kind: "stopped",
              message: `Host resource "${lease.resourceName}" was removed from board settings.`,
              at: now,
            },
            updatedAt: now,
          };
          yield* store.saveItem(paused);
          itemCache.set(item.itemId, paused);
          yield* addSystemNote(
            paused,
            `Released wait for "${lease.resourceName}" because it was removed from board settings.`,
          );
          markResourceAffected(lease.resourceKey, lease.projectId);
          continue;
        }
        surviving.push(lease);
        continue;
      }

      if (lease.state === "granted") {
        if (item.status === "waiting-resource") {
          const board = boardByProject.get(lease.projectId);
          if (!board || !findConfiguredBoardResource(board, lease.resourceName)) {
            yield* store.deleteResourceLease(lease.leaseId);
            const paused: VibeItemRecord = {
              ...item,
              status: "needs-you",
              attention: {
                kind: "stopped",
                message: `Host resource "${lease.resourceName}" was removed from board settings.`,
                at: now,
              },
              updatedAt: now,
            };
            yield* store.saveItem(paused);
            itemCache.set(item.itemId, paused);
            yield* addSystemNote(
              paused,
              `Released wait for "${lease.resourceName}" because it was removed from board settings.`,
            );
            markResourceAffected(lease.resourceKey, lease.projectId);
            continue;
          }
          // If the waiter's board is paused, holding pending interrupts, or blocked by a
          // priority/deploy blocker, demote the granted reservation back to waiting (keeping its
          // original FIFO `seq`) so host-wide capacity stays available to eligible running boards.
          if (!(yield* isWaiterClaimable(lease.projectId, lease.itemId, lease.resourceName))) {
            yield* store.updateResourceLease({
              leaseId: lease.leaseId,
              state: "waiting",
              processToken: null,
              holderEpoch: null,
              processObserved: false,
              grantedAt: null,
            });
            markResourceAffected(lease.resourceKey, lease.projectId);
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
          } else {
            // Server restarted and no live process session exists for this holder.
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released host resource lease "${lease.resourceName}" after restart (no live job found).`,
            );
            markResourceAffected(lease.resourceKey, lease.projectId);
            continue;
          }
        } else if (item.promptDispatchedAt !== null) {
          // Only bind a current-epoch process session after the turn holding this lease has been
          // dispatched, and leave `processObserved: false` until `processRegistry.sweep()` observes
          // a real live process for this token.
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
          // When a worker rotates its provider session (`processRegistry.start(..., false)`),
          // the previous token is marked `stopping=1` and settled while a new current-epoch token
          // takes over. Rebind to the replacement session before treating the job as exited.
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
          } else if (dead) {
            yield* store.deleteResourceLease(lease.leaseId);
            yield* addSystemNote(
              item,
              `Released host resource lease "${lease.resourceName}" because the holder's job exited.`,
            );
            markResourceAffected(lease.resourceKey, lease.projectId);
            continue;
          }
        }
      }

      surviving.push({ ...lease, processToken, processObserved, holderEpoch });
    }

    // Promote FIFO waiters for every resource with spare capacity.
    const byKey = new Map<string, Array<VibeResourceLeaseRow>>();
    for (const lease of surviving) {
      const bucket = byKey.get(lease.resourceKey);
      if (bucket) {
        bucket.push(lease);
      } else {
        byKey.set(lease.resourceKey, [lease]);
      }
    }

    let promotedAny = false;
    for (const [resourceKey, rows] of byKey) {
      const capacity = capacities.get(resourceKey)?.capacity ?? 1;
      let activeCount = rows.filter(
        (row) => row.state === "held" || row.state === "granted",
      ).length;
      if (activeCount >= capacity) continue;
      const waiters = rows.filter((row) => row.state === "waiting");
      for (const waiter of waiters) {
        if (activeCount >= capacity) break;
        const item = yield* loadItem(waiter.itemId);
        if (!item || item.status !== "waiting-resource") {
          yield* store.deleteResourceLease(waiter.leaseId);
          markResourceAffected(resourceKey, waiter.projectId);
          continue;
        }
        // Skip waiters on paused/blocked boards without dropping their FIFO position so other
        // running projects sharing the resource are not starved.
        if (!(yield* isWaiterClaimable(waiter.projectId, waiter.itemId, waiter.resourceName))) {
          continue;
        }
        yield* store.updateResourceLease({
          leaseId: waiter.leaseId,
          state: "granted",
          processToken: null,
          holderEpoch: store.runtimeEpoch,
          processObserved: false,
          grantedAt: now,
        });
        activeCount += 1;
        promotedAny = true;
        yield* addSystemNote(
          item,
          `Host resource lease granted: ${waiter.resourceName}. Taking the next free slot.`,
        );
        markResourceAffected(resourceKey, waiter.projectId);
      }
    }

    return { changedProjects, promotedAny };
  });

export interface RequestResourceLeaseResult {
  readonly status: "granted" | "waiting";
  readonly resource: VibeHostResourceName;
  readonly leaseId: VibeResourceLeaseId;
  readonly position?: number;
  readonly detail: string;
}

export interface ReleaseResourceLeaseResult {
  readonly released: ReadonlyArray<VibeHostResourceName>;
  readonly detail: string;
}

export interface ResourceLeaseStatusEntry {
  readonly name: VibeHostResourceName;
  readonly capacity: typeof NonNegativeInt.Type;
  readonly heldCount: typeof NonNegativeInt.Type;
  readonly queueLength: typeof NonNegativeInt.Type;
  readonly myState: "held" | "granted" | "waiting" | null;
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
  readonly now: IsoDateTime;
  readonly addSystemNote: (
    item: VibeItemRecord,
    text: string,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}): Effect.Effect<
  {
    readonly result: RequestResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    if (item.status !== "working" && item.status !== "waiting-resource") {
      return yield* new VibeInvalidRequestError({
        detail: `Cannot request a host resource lease while item is ${item.status}.`,
      });
    }
    const boardOption = yield* store.getBoard(item.projectId);
    const boardResources = Option.isSome(boardOption)
      ? (boardOption.value.hostResources ?? [])
      : [];
    if (Option.isNone(boardOption) || boardResources.length === 0) {
      return yield* new VibeInvalidRequestError({
        detail:
          "No host resources are configured on this board. Ask the owner to configure host resources in board settings.",
      });
    }
    const configured = findConfiguredBoardResource(boardOption.value, input.resource);
    if (!configured) {
      const allowed = boardResources.map((r) => r.name).join(", ");
      return yield* new VibeInvalidRequestError({
        detail: `Host resource "${input.resource.trim()}" is not in this board's configured resources (${allowed}).`,
      });
    }

    const reconciled = yield* reconcileHostResourceLeasesTx({ store, now, addSystemNote });
    const changedProjects = new Set<ProjectId>(reconciled.changedProjects);
    let wake = reconciled.promotedAny;

    const resourceKey = vibeHostResourceKey(configured.name);
    const [boards, resourceLeases, itemLeases] = yield* Effect.all([
      store.listBoards(),
      store.listResourceLeases(resourceKey),
      store.listItemResourceLeases(item.itemId),
    ]);
    const capacities = computeHostResourceCapacities(boards);
    const capInfo = capacities.get(resourceKey);
    const effectiveCapacity = capInfo?.capacity ?? configured.capacity;
    const markAffected = () => {
      changedProjects.add(item.projectId);
      if (capInfo) {
        for (const projectId of capInfo.projectIds) changedProjects.add(projectId);
      }
    };

    // Idempotent if this item already holds or waits on this exact resource.
    const existing = itemLeases.find((entry) => entry.resourceKey === resourceKey);
    if (existing) {
      if (existing.state === "held") {
        return {
          result: {
            status: "granted",
            resource: configured.name,
            leaseId: existing.leaseId,
            detail: `You already hold the host resource lease for "${configured.name}".`,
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
            processToken: token,
            holderEpoch: store.runtimeEpoch,
            processObserved: false,
            grantedAt: existing.grantedAt ?? now,
          });
          markAffected();
        }
        return {
          result: {
            status: "granted",
            resource: configured.name,
            leaseId: existing.leaseId,
            detail: `Lease granted for "${configured.name}". Release it with vibe_resource_lease action='release' when finished.`,
          },
          changedProjects,
          wake,
        };
      }
      const waitPosition =
        resourceLeases
          .filter((entry) => entry.state === "waiting")
          .findIndex((entry) => entry.leaseId === existing.leaseId) + 1;
      return {
        result: {
          status: "waiting",
          resource: configured.name,
          leaseId: existing.leaseId,
          position: Math.max(1, waitPosition),
          detail: `Waiting on ${configured.name} (position ${Math.max(1, waitPosition)}). Your concurrency slot is freed while you wait; end your turn with AGENT_STOP and Solla will resume this chat once the lease is granted.`,
        },
        changedProjects,
        wake,
      };
    }

    const activeCount = resourceLeases.filter(
      (entry) => entry.state === "held" || entry.state === "granted",
    ).length;
    const waitersCount = resourceLeases.filter((entry) => entry.state === "waiting").length;

    const leaseId = VibeResourceLeaseId.make(NodeCrypto.randomUUID());

    // Grant immediately when capacity is available and this item holds an active working slot.
    // (`reconcileHostResourceLeasesTx` above already promoted any claimable FIFO waiters into
    // `granted`, so remaining `waiting` rows belong to paused/blocked boards.)
    if (item.status === "working" && activeCount < effectiveCapacity) {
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
        processToken: token,
        holderEpoch: store.runtimeEpoch,
        processObserved: false,
        requestedAt: now,
        grantedAt: now,
      });
      yield* addSystemNote(item, `Acquired host resource lease: ${configured.name}.`);
      markAffected();
      return {
        result: {
          status: "granted",
          resource: configured.name,
          leaseId,
          detail: `Lease granted for "${configured.name}". Release it with vibe_resource_lease action='release' as soon as you finish using the resource.`,
        },
        changedProjects,
        wake,
      };
    }

    // Prevent deadlock: refuse to park waiting on resource B while still holding resource A.
    const heldOther = itemLeases.find(
      (entry) => entry.state === "held" || entry.state === "granted",
    );
    if (heldOther) {
      return yield* new VibeInvalidRequestError({
        detail: `Release your current lease ("${heldOther.resourceName}") before waiting on "${configured.name}".`,
      });
    }

    // Busy: enqueue in strict FIFO order and free this item's board concurrency slot.
    yield* store.insertResourceLease({
      leaseId,
      resourceKey,
      resourceName: configured.name,
      projectId: item.projectId,
      itemId: item.itemId,
      threadId,
      state: "waiting",
      processToken: null,
      holderEpoch: null,
      processObserved: false,
      requestedAt: now,
      grantedAt: null,
    });
    const position = waitersCount + 1;
    const waitingItem: VibeItemRecord = {
      ...item,
      status: "waiting-resource",
      attention: null,
      updatedAt: now,
    };
    yield* store.saveItem(waitingItem);
    yield* addSystemNote(
      waitingItem,
      `Waiting on ${configured.name} (position ${position}). Freed concurrency slot until lease is granted.`,
    );
    markAffected();
    wake = true;
    return {
      result: {
        status: "waiting",
        resource: configured.name,
        leaseId,
        position,
        detail: `Waiting on ${configured.name} (position ${position}). Your concurrency slot has been freed so other items can start. End your turn now with AGENT_STOP; Solla will automatically resume this chat when the lease is granted.`,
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
}): Effect.Effect<
  {
    readonly result: ReleaseResourceLeaseResult;
    readonly changedProjects: ReadonlySet<ProjectId>;
    readonly wake: boolean;
  },
  VibeError | ProjectionRepositoryError
> =>
  Effect.gen(function* () {
    const { store, threadId, now, addSystemNote } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    const boardOption = yield* store.getBoard(item.projectId);
    let targetKey: string | undefined;
    if (input.resource !== undefined) {
      const boardResources = Option.isSome(boardOption)
        ? (boardOption.value.hostResources ?? [])
        : [];
      if (Option.isNone(boardOption) || boardResources.length === 0) {
        return yield* new VibeInvalidRequestError({
          detail: "No host resources are configured on this board.",
        });
      }
      const configured = findConfiguredBoardResource(boardOption.value, input.resource);
      if (!configured) {
        const allowed = boardResources.map((r) => r.name).join(", ");
        return yield* new VibeInvalidRequestError({
          detail: `Host resource "${input.resource.trim()}" is not in this board's configured resources (${allowed}).`,
        });
      }
      targetKey = vibeHostResourceKey(configured.name);
    }

    const removed = yield* store.deleteItemResourceLeases(item.itemId, targetKey);
    const changedProjects = new Set<ProjectId>();
    if (removed.length > 0) {
      changedProjects.add(item.projectId);
      const names = removed.map((entry) => entry.resourceName);
      yield* addSystemNote(item, `Released host resource lease: ${names.join(", ")}.`);

      // If this item was waiting on the resource it just cancelled, return it to the front of the queue.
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

    const reconciled = yield* reconcileHostResourceLeasesTx({ store, now, addSystemNote });
    for (const projectId of reconciled.changedProjects) changedProjects.add(projectId);

    if (removed.length > 0) {
      const boards = yield* store.listBoards();
      const capacities = computeHostResourceCapacities(boards);
      for (const entry of removed) {
        const cap = capacities.get(entry.resourceKey);
        if (cap) {
          for (const projectId of cap.projectIds) changedProjects.add(projectId);
        }
      }
    }

    const names = removed.map((entry) => entry.resourceName);
    return {
      result: {
        released: names,
        detail:
          names.length > 0
            ? `Released host resource lease(s): ${names.join(", ")}.`
            : "You do not hold or wait on any matching host resource lease.",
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
    const { store, projectId, leaseId, now, addSystemNote } = input;
    const leaseOption = yield* store.getResourceLease(leaseId);
    if (Option.isNone(leaseOption)) {
      return yield* new VibeNotFoundError({
        detail: "That host resource lease is no longer active.",
      });
    }
    const lease = leaseOption.value;

    // Validate that the caller's board either owns the lease or configures this shared resource.
    if (lease.projectId !== projectId) {
      const boardOption = yield* store.getBoard(projectId);
      if (
        Option.isNone(boardOption) ||
        !findConfiguredBoardResource(boardOption.value, lease.resourceName)
      ) {
        return yield* new VibeInvalidRequestError({
          detail: `Host resource lease "${lease.resourceName}" does not belong to this board or any resource configured on it.`,
        });
      }
    }

    const threadsToInterrupt: Array<ThreadId> = [];
    let waitForProcessStop = false;

    const itemOption = yield* store.getItem(lease.itemId);
    if (Option.isSome(itemOption)) {
      const item = itemOption.value;
      if (item.status === "working") {
        // Bind any active tracked process session before pausing the item so `vibe_process_pause`
        // marks it stopping=1 and `vibe_resource_lease_item_leave` retains the lease until
        // processRegistry confirms the exclusive job has stopped.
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
            message: `Host resource lease "${lease.resourceName}" was revoked by the owner.`,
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
          yield* store.deleteResourceLease(leaseId);
        }
        yield* addSystemNote(
          paused,
          `Owner revoked host resource lease "${lease.resourceName}" and paused the holder.`,
        );
      } else if (item.status === "waiting-resource") {
        yield* store.deleteResourceLease(leaseId);
        const paused: VibeItemRecord = {
          ...item,
          status: "needs-you",
          attention: {
            kind: "stopped",
            message: `Host resource lease for "${lease.resourceName}" was revoked by the owner.`,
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
          `Owner revoked host resource lease request for "${lease.resourceName}".`,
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
        yield* addSystemNote(item, `Owner revoked host resource lease "${lease.resourceName}".`);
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

    const changedProjects = new Set<ProjectId>([lease.projectId, projectId]);
    if (!waitForProcessStop) {
      const reconciled = yield* reconcileHostResourceLeasesTx({ store, now, addSystemNote });
      for (const affectedProject of reconciled.changedProjects) {
        changedProjects.add(affectedProject);
      }
    }
    const boards = yield* store.listBoards();
    const capacities = computeHostResourceCapacities(boards);
    const cap = capacities.get(lease.resourceKey);
    if (cap) {
      for (const affectedProject of cap.projectIds) changedProjects.add(affectedProject);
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
  readonly resource?: string;
}): Effect.Effect<ResourceLeaseStatusResult, VibeError | ProjectionRepositoryError> =>
  Effect.gen(function* () {
    const { store, threadId } = input;
    const itemOption = yield* store.getItemByWorkerThread(threadId);
    if (Option.isNone(itemOption)) {
      return yield* new VibeInvalidRequestError({
        detail: "This chat is not bound to an active Vibe worker item.",
      });
    }
    const item = itemOption.value;
    const boardOption = yield* store.getBoard(item.projectId);
    const configuredResources = Option.isSome(boardOption)
      ? (boardOption.value.hostResources ?? [])
      : [];
    if (Option.isNone(boardOption) || configuredResources.length === 0) {
      return {
        resources: [],
        detail: "No host resources are configured on this board.",
      };
    }

    let targets = configuredResources;
    if (input.resource !== undefined) {
      const matched = findConfiguredBoardResource(boardOption.value, input.resource);
      if (!matched) {
        const allowed = configuredResources.map((r) => r.name).join(", ");
        return yield* new VibeInvalidRequestError({
          detail: `Host resource "${input.resource.trim()}" is not in this board's configured resources (${allowed}).`,
        });
      }
      targets = [matched];
    }

    const [boards, allLeases] = yield* Effect.all([store.listBoards(), store.listResourceLeases()]);
    const capacities = computeHostResourceCapacities(boards);
    const entries: Array<ResourceLeaseStatusEntry> = targets.map((target) => {
      const key = vibeHostResourceKey(target.name);
      const rows = allLeases.filter((lease) => lease.resourceKey === key);
      const holders = rows.filter((row) => row.state === "held" || row.state === "granted");
      const waiters = rows.filter((row) => row.state === "waiting");
      const mine = rows.find((row) => row.itemId === item.itemId) ?? null;
      const myPosition =
        mine?.state === "waiting"
          ? NonNegativeInt.make(waiters.findIndex((row) => row.leaseId === mine.leaseId) + 1)
          : null;
      return {
        name: target.name,
        capacity: NonNegativeInt.make(capacities.get(key)?.capacity ?? target.capacity),
        heldCount: NonNegativeInt.make(holders.length),
        queueLength: NonNegativeInt.make(waiters.length),
        myState: mine?.state ?? null,
        myPosition,
      };
    });

    const summary = entries
      .map(
        (entry) =>
          `${entry.name}: ${entry.heldCount}/${entry.capacity} held, ${entry.queueLength} waiting${
            entry.myState === "waiting" && entry.myPosition !== null
              ? ` (you: waiting position ${entry.myPosition})`
              : entry.myState
                ? ` (you: ${entry.myState})`
                : ""
          }`,
      )
      .join("; ");

    return {
      resources: entries,
      detail: summary,
    };
  });
