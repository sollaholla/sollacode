import { type OrchestrationCommand, type OrchestrationReadModel } from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { decideLifecycleCommand } from "./decider/lifecycleCommands.ts";
import { decideRuntimeStateCommand } from "./decider/runtimeStateCommands.ts";
import { type DecideOrchestrationCommandResult } from "./decider/shared.ts";
import { decideTurnAndPlanCommand } from "./decider/turnAndPlanCommands.ts";

export { isStaleRequestFailureDetail } from "./decider/shared.ts";

const decodeUnknownCommandType = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.String }));

export const decideOrchestrationCommand = Effect.fn("decideOrchestrationCommand")(function* ({
  command,
  readModel,
  deletingProject,
}: {
  readonly command: OrchestrationCommand;
  readonly readModel: OrchestrationReadModel;
  readonly deletingProject?: boolean | undefined;
}): Effect.fn.Return<
  DecideOrchestrationCommandResult,
  OrchestrationCommandInvariantError | PlatformError.PlatformError,
  Crypto.Crypto
> {
  switch (command.type) {
    case "project.create":
    case "project.meta.update":
    case "project.delete":
    case "thread.create":
    case "thread.fork":
    case "thread.delete":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.meta.update":
    case "thread.runtime-mode.set":
    case "thread.interaction-mode.set":
      return yield* decideLifecycleCommand({
        command,
        readModel,
        deletingProject,
        decide: decideOrchestrationCommand,
      });

    case "thread.queued-message.remove":
    case "thread.message.erase":
    case "thread.queued-message.send-now":
    case "thread.turn.start":
    case "thread.turn.interrupt":
    case "thread.queued-turn.promote":
    case "thread.capacity-queue.promote":
    case "thread.task.stop":
    case "thread.approval.respond":
    case "thread.user-input.respond":
    case "thread.checkpoint.revert":
    case "thread.session.stop":
    case "thread.plan.refresh":
    case "thread.proposed-plan.close":
    case "thread.proposed-plan.reopen":
    case "thread.voice-transcript.record":
      return yield* decideTurnAndPlanCommand({
        command,
        readModel,
      });

    case "thread.session.set":
    case "thread.message.assistant.delta":
    case "thread.message.assistant.complete":
    case "thread.message.reply.post":
    case "thread.message.assistant.media.post":
    case "thread.proposed-plan.upsert":
    case "thread.turn.diff.complete":
    case "thread.revert.complete":
    case "thread.activity.append":
      return yield* decideRuntimeStateCommand({
        command,
        readModel,
        decide: decideOrchestrationCommand,
      });

    default: {
      command satisfies never;
      const commandType = Option.getOrElse(decodeUnknownCommandType(command), () => ({
        type: "unknown",
      })).type;
      return yield* new OrchestrationCommandInvariantError({
        commandType,
        detail: `Unknown command type: ${commandType}`,
      });
    }
  }
});
