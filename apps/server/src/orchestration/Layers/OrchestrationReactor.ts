import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  OrchestrationReactor,
  type OrchestrationReactorShape,
} from "../Services/OrchestrationReactor.ts";
import { IdleCompactionService } from "../IdleCompactionService.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { MessageEraseReactor } from "../Services/MessageEraseReactor.ts";
import { ProjectCheckReactor } from "../Services/ProjectCheckReactor.ts";
import { ResponseApprovalReactor } from "../Services/ResponseApprovalReactor.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";

export const makeOrchestrationReactor = Effect.gen(function* () {
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const providerCommandReactor = yield* ProviderCommandReactor;
  const checkpointReactor = yield* CheckpointReactor;
  const threadDeletionReactor = yield* ThreadDeletionReactor;
  const idleCompaction = yield* IdleCompactionService;
  // Optional so test runtimes without it still start.
  const messageEraseReactor = yield* Effect.serviceOption(MessageEraseReactor);
  const projectCheckReactor = yield* Effect.serviceOption(ProjectCheckReactor);
  const responseApprovalReactor = yield* Effect.serviceOption(ResponseApprovalReactor);

  const start: OrchestrationReactorShape["start"] = Effect.fn("start")(function* () {
    yield* providerRuntimeIngestion.start();
    yield* providerCommandReactor.start();
    yield* checkpointReactor.start();
    yield* threadDeletionReactor.start();
    if (Option.isSome(messageEraseReactor)) yield* messageEraseReactor.value.start();
    if (Option.isSome(projectCheckReactor)) yield* projectCheckReactor.value.start();
    if (Option.isSome(responseApprovalReactor)) yield* responseApprovalReactor.value.start();
    yield* idleCompaction.start();
  });

  return {
    start,
  } satisfies OrchestrationReactorShape;
});

export const OrchestrationReactorLive = Layer.effect(
  OrchestrationReactor,
  makeOrchestrationReactor,
);
