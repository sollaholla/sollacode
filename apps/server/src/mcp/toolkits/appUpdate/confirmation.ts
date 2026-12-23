import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "../actionApproval/ActionApprovalBroker.ts";
import { askPersonForApproval } from "../actionApproval/askPerson.ts";
import * as ActionApprovalPrompt from "../actionApproval/prompt.ts";
import type { ActionApprovalInput } from "../actionApproval/types.ts";
import type { DesktopAppUpdateInspection } from "./DesktopAppUpdater.ts";

/**
 * Outcome of asking the person to approve an install. `pending` means the
 * approval card is in the chat and their answer starts a new turn, in which the
 * same call returns `confirmed`. `unavailable` means the card could not be
 * shown, so nobody was asked.
 */
export type DesktopAppUpdateConfirmationOutcome = "confirmed" | "pending" | "unavailable";

export class DesktopAppUpdateConfirmation extends Context.Service<
  DesktopAppUpdateConfirmation,
  {
    readonly confirm: (
      inspection: DesktopAppUpdateInspection,
      threadId: ThreadId,
    ) => Effect.Effect<DesktopAppUpdateConfirmationOutcome>;
  }
>()("t3/mcp/toolkits/appUpdate/confirmation/DesktopAppUpdateConfirmation") {}

/**
 * What the card shows. An approval covers only an identical proposal, so the
 * file's date and size keep it from covering a build that replaced the file.
 */
export const appUpdateProposal = (
  inspection: Pick<DesktopAppUpdateInspection, "version" | "artifactPath">,
  file: { readonly modifiedAt: string; readonly bytes: string },
): ActionApprovalInput => ({
  actionKind: "external_action",
  summary: `Install Solla Code ${inspection.version}`,
  preview: [
    `File: ${inspection.artifactPath}`,
    `Built: ${file.modifiedAt}`,
    `Size: ${file.bytes} bytes`,
    "",
    "Solla Code closes, installs this file and opens again. Working chats are interrupted and continue afterwards.",
  ].join("\n"),
});

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const projection = yield* ProjectionSnapshotQuery;
  const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
  const prompt = yield* ActionApprovalPrompt.ActionApprovalPrompt;

  const confirm: DesktopAppUpdateConfirmation["Service"]["confirm"] = Effect.fn(
    "DesktopAppUpdateConfirmation.confirm",
  )(
    function* (inspection, threadId) {
      const thread = yield* projection.getThreadShellById(threadId);
      const file = yield* fileSystem.stat(inspection.artifactPath);
      if (Option.isNone(thread) || Option.isNone(file.mtime)) return "unavailable" as const;
      const outcome = yield* askPersonForApproval(
        appUpdateProposal(inspection, {
          modifiedAt: DateTime.formatIso(DateTime.fromDateUnsafe(file.mtime.value)),
          bytes: String(file.size),
        }),
        threadId,
        thread.value,
        { requireRememberedAnswer: true },
      ).pipe(
        Effect.provideService(ProjectionSnapshotQuery, projection),
        Effect.provideService(ActionApprovalBroker.ActionApprovalBroker, broker),
        Effect.provideService(ActionApprovalPrompt.ActionApprovalPrompt, prompt),
      );
      switch (outcome.status) {
        case "approved":
          return "confirmed" as const;
        case "pending":
          return "pending" as const;
        case "unsupported":
          return "unavailable" as const;
      }
    },
    Effect.catch((error) =>
      Effect.logWarning("app-update.confirmation-unavailable", { error }).pipe(
        Effect.as("unavailable" as const),
      ),
    ),
  );

  return DesktopAppUpdateConfirmation.of({ confirm });
});

export const layer = Layer.effect(DesktopAppUpdateConfirmation, make);
