import type { ProviderInstanceId, ThreadId, TurnId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { ActiveSharedRequestRecord } from "../../provider/sharedContextState.ts";
import type { ProjectionRepositoryError } from "../Errors.ts";

export interface SharedConversationCheckpointStoreShape {
  readonly listByInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<ReadonlyArray<ActiveSharedRequestRecord>, ProjectionRepositoryError>;
  readonly upsert: (
    instanceId: ProviderInstanceId,
    record: ActiveSharedRequestRecord,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
  /** Without a request, forgets the chat on every account. */
  readonly deleteByChat: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly chatId: ThreadId;
    readonly expectedRequestId?: TurnId | undefined;
  }) => Effect.Effect<void, ProjectionRepositoryError>;
  /**
   * Checks persisted process tracking (e.g. unsettled Vibe job sessions) to
   * detect still-running commands after a full server restart before retrying.
   */
  readonly hasLiveTrackedCommand: (
    chatId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionRepositoryError>;
}

export class SharedConversationCheckpointStore extends Context.Service<
  SharedConversationCheckpointStore,
  SharedConversationCheckpointStoreShape
>()("t3/persistence/Services/SharedConversationCheckpoints/SharedConversationCheckpointStore") {}
