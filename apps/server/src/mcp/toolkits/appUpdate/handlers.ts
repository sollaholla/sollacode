import * as Effect from "effect/Effect";

import { rememberAppUpdateResume } from "../../../appUpdate/AppUpdateResume.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as DesktopAppUpdater from "./DesktopAppUpdater.ts";
import * as DesktopAppUpdateConfirmation from "./confirmation.ts";
import { AppUpdateToolkit } from "./tools.ts";
import { AppUpdateCredentialCapabilityError } from "./types.ts";

export const handleAppUpdate = Effect.fn("AppUpdate.handle")(function* (
  input: import("./types.ts").AppUpdateInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("app-update")) {
    return yield* new AppUpdateCredentialCapabilityError({});
  }

  const updater = yield* DesktopAppUpdater.DesktopAppUpdater;
  const confirmation = yield* DesktopAppUpdateConfirmation.DesktopAppUpdateConfirmation;
  const inspection = yield* updater.inspect(input.path);
  const outcome = yield* confirmation.confirm(inspection, invocation.threadId);
  if (outcome !== "confirmed") {
    const artifact = {
      platform: inspection.platform,
      artifactPath: inspection.artifactPath,
      targetPath: inspection.targetPath,
      artifactKind: inspection.artifactKind,
      version: inspection.version,
    };
    return outcome === "pending"
      ? {
          status: "pending" as const,
          ...artifact,
          message:
            "The user has an approval card for this install. Nothing was installed. Do not retry or install it another way. End the turn now; in Agent mode emit AGENT_STOP. Once they approve, call app_update again with the same path.",
        }
      : {
          status: "cancelled" as const,
          ...artifact,
          reason: "confirmation_unavailable" as const,
        };
  }

  // Recorded before scheduling: the restart can come at any moment after.
  yield* rememberAppUpdateResume({
    threadId: invocation.threadId,
    version: inspection.version,
  });
  yield* updater.schedule(inspection);
  return {
    status: "scheduled" as const,
    platform: inspection.platform,
    artifactPath: inspection.artifactPath,
    targetPath: inspection.targetPath,
    artifactKind: inspection.artifactKind,
    version: inspection.version,
    logPath: inspection.logPath,
    autoResume: true as const,
    confirmation: "confirmed" as const,
  };
});

export const AppUpdateToolkitHandlersLive = AppUpdateToolkit.toLayer({
  app_update: handleAppUpdate,
});
