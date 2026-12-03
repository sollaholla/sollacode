import type {
  EventId,
  OrchestrationThreadActivityContent,
  OrchestrationThreadActivityContentFormat,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../Errors.ts";

/** Upper safety bound per stored activity output (512 KiB of characters). */
export const ACTIVITY_FULL_OUTPUT_MAX_CHARS = 512_000;

/** Age after which uncompressed stored activity outputs become eligible for gzip compression. */
export const ACTIVITY_FULL_OUTPUT_COMPRESS_AFTER_MS = 24 * 60 * 60 * 1000;

export interface UpsertActivityFullOutputInput {
  readonly threadId: ThreadId;
  readonly activityId: EventId;
  readonly content: string;
  readonly format: OrchestrationThreadActivityContentFormat;
  readonly createdAt: string;
  readonly updatedAt?: string;
}

export interface GetActivityFullOutputInput {
  readonly threadId: ThreadId;
  readonly activityId: EventId;
}

export interface CompressActivityFullOutputsInput {
  readonly olderThanIso: string;
  readonly nowIso: string;
  readonly limit: number;
}

export interface CompressActivityFullOutputsResult {
  readonly scannedRows: number;
  readonly compressedRows: number;
  readonly skippedRows: number;
  readonly bytesSaved: number;
}

export interface ActivityFullOutputRepositoryShape {
  /** Persists (or replaces) the full output for an activity without caching in RAM. */
  readonly upsert: (
    input: UpsertActivityFullOutputInput,
  ) => Effect.Effect<
    { readonly truncated: boolean; readonly byteLength: number },
    ProjectionRepositoryError
  >;

  /** Loads and transparently decompresses an activity's full output on demand. */
  readonly get: (
    input: GetActivityFullOutputInput,
  ) => Effect.Effect<Option.Option<OrchestrationThreadActivityContent>, ProjectionRepositoryError>;

  /** Removes all stored outputs belonging to a deleted thread. */
  readonly deleteByThreadId: (input: {
    readonly threadId: ThreadId;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Removes stored outputs for activities discarded by a thread revert. */
  readonly retainActivityIds: (input: {
    readonly threadId: ThreadId;
    readonly activityIds: ReadonlyArray<EventId>;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Copies stored outputs when a thread is forked under its remapped activity ids. */
  readonly copyForFork: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly activityIdPairs: ReadonlyArray<{
      readonly sourceActivityId: EventId;
      readonly targetActivityId: EventId;
    }>;
  }) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Gzip-compresses a bounded batch of older uncompressed outputs in place. */
  readonly compressOlderThan: (
    input: CompressActivityFullOutputsInput,
  ) => Effect.Effect<CompressActivityFullOutputsResult, ProjectionRepositoryError>;
}

export class ActivityFullOutputRepository extends Context.Service<
  ActivityFullOutputRepository,
  ActivityFullOutputRepositoryShape
>()("t3/persistence/Services/ActivityFullOutputs/ActivityFullOutputRepository") {}
