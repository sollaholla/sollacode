import {
  WS_METHODS,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadArtifact,
  type ThreadArtifactEntryResource,
  type ThreadArtifactIconResource,
  type ThreadArtifactId,
  type ThreadArtifactSummary,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import * as Stream from "effect/Stream";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { resubscribeVmStreamOnApplicationActive } from "./vmAgents.ts";

const ARTIFACT_QUERY_STALE_TIME_MS = 2_000;
const ARTIFACT_QUERY_IDLE_TTL_MS = 60_000;

export function isPendingThreadArtifact(
  artifact: Pick<ThreadArtifact, "currentRevision" | "pendingRequest">,
): boolean {
  return artifact.currentRevision === 0;
}

export function isRevisingThreadArtifact(
  artifact: Pick<ThreadArtifact, "currentRevision" | "pendingRequest">,
): boolean {
  return artifact.currentRevision > 0 && artifact.pendingRequest?.kind === "revise";
}

export function threadArtifactRevisionResource(
  summary: ThreadArtifactSummary,
  path?: string,
): ThreadArtifactEntryResource | null {
  if (summary.entryResource === null) return null;
  return path ? { ...summary.entryResource, path } : summary.entryResource;
}

export function threadArtifactIconResource(
  summary: ThreadArtifactSummary,
): ThreadArtifactIconResource | null {
  return summary.iconResource;
}

export function threadArtifactDeepLink(ref: ScopedThreadRef, artifactId: ThreadArtifactId): string {
  return `/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}?artifact=${encodeURIComponent(artifactId)}`;
}

export function createThreadArtifactEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const mutationScheduler = createAtomCommandScheduler();
  return {
    list: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-artifacts:list",
      tag: WS_METHODS.threadArtifactsSubscribe,
      idleTtlMs: ARTIFACT_QUERY_IDLE_TTL_MS,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(Stream.map((item) => item.snapshot)),
    }),
    detail: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-artifacts:detail",
      tag: WS_METHODS.threadArtifactsGet,
      staleTimeMs: ARTIFACT_QUERY_STALE_TIME_MS,
      idleTtlMs: ARTIFACT_QUERY_IDLE_TTL_MS,
    }),
    request: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:request",
      tag: WS_METHODS.threadArtifactsRequest,
      scheduler: mutationScheduler,
    }),
    requestRevision: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:request-revision",
      tag: WS_METHODS.threadArtifactsRequestRevision,
      scheduler: mutationScheduler,
    }),
    cancelRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:cancel-request",
      tag: WS_METHODS.threadArtifactsCancelRequest,
      scheduler: mutationScheduler,
    }),
    archive: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:archive",
      tag: WS_METHODS.threadArtifactsArchive,
      scheduler: mutationScheduler,
    }),
    restore: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:restore",
      tag: WS_METHODS.threadArtifactsRestore,
      scheduler: mutationScheduler,
    }),
    delete: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-artifacts:delete",
      tag: WS_METHODS.threadArtifactsDelete,
      scheduler: mutationScheduler,
    }),
  };
}

export interface ThreadArtifactSelectionTarget {
  readonly environmentId: EnvironmentId;
  readonly artifactId: ThreadArtifactId;
}

/**
 * Deletes several artifacts one after another, carrying on past a failure so
 * one stuck artifact does not keep the rest. Returns the ones that remain.
 */
export async function deleteThreadArtifacts(
  artifactIds: ReadonlyArray<ThreadArtifactId>,
  deleteOne: (artifactId: ThreadArtifactId) => Promise<boolean>,
): Promise<ReadonlyArray<ThreadArtifactId>> {
  const failed: Array<ThreadArtifactId> = [];
  for (const artifactId of artifactIds) {
    const deleted = await deleteOne(artifactId).catch(() => false);
    if (!deleted) failed.push(artifactId);
  }
  return failed;
}
