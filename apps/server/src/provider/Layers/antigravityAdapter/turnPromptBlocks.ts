import * as Effect from "effect/Effect";
import { resolveAttachmentPath } from "../../../attachmentStore.ts";
import type { ProviderAdapterRequestError } from "../../Errors.ts";
import type { ProviderAdapterShape } from "../../Services/ProviderAdapter.ts";
import { collaborationModePrompt } from "../../collaborationMode.ts";
import { encodeString, type AntigravityAdapterContext } from "./adapterContext.ts";

/**
 * Builds ACP prompt content blocks from user text, resolved attachments, and
 * Solla's interaction-mode instructions. The caller names the working folder
 * last, once it knows which process will take the prompt.
 */
export function makeBuildPromptBlocks(
  ctx: Pick<AntigravityAdapterContext, "config" | "fileSystem" | "error">,
) {
  const { config, fileSystem, error } = ctx;

  return Effect.fn("AntigravityAdapter.buildPromptBlocks")(function* (input: {
    readonly rawInput: string | undefined;
    readonly attachments: NonNullable<
      Parameters<ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"]>[0]["attachments"]
    >;
    readonly interactionMode: "default" | "plan" | "agent" | undefined;
  }) {
    const requestedAttachments = input.attachments;
    const resolvedImages: Array<{ readonly path: string; readonly mimeType: string }> = [];
    const resolvedOtherPaths: Array<string> = [];
    for (const attachment of requestedAttachments) {
      if (config.attachmentsDir === undefined) continue;
      const resolved = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      if (!resolved) continue;
      if (attachment.type === "image") {
        resolvedImages.push({ path: resolved, mimeType: attachment.mimeType });
      } else {
        resolvedOtherPaths.push(resolved);
      }
    }
    const resolvedCount = resolvedImages.length + resolvedOtherPaths.length;
    if (requestedAttachments.length > 0 && resolvedCount === 0) {
      return yield* error(
        "sendTurn",
        "Antigravity could not resolve the attached file paths on disk.",
      );
    }
    const trimmedInput = input.rawInput?.trim() ?? "";
    if (trimmedInput.length === 0 && resolvedCount === 0) {
      return yield* error("sendTurn", "A text prompt or attachment is required.");
    }

    const imageBlocks: Array<{
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    }> = [];
    for (const attachment of resolvedImages) {
      const bytes = yield* fileSystem
        .readFile(attachment.path)
        .pipe(
          Effect.mapError((cause) =>
            error(
              "sendTurn",
              `Antigravity could not read attachment '${attachment.path}': ${cause.message}`,
            ),
          ),
        );
      imageBlocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: attachment.mimeType,
      });
    }

    // ACP mode enforces Plan/Build permissions, while Solla's own Agent-mode
    // (`AGENT_STOP`) and Plan-mode (`<proposed_plan>`) contracts ride in the prompt.
    const modeInstructions =
      input.interactionMode === "agent" || input.interactionMode === "plan"
        ? `${collaborationModePrompt(input.interactionMode)}\n\n`
        : "";
    const otherAttachmentNote =
      resolvedOtherPaths.length === 0
        ? ""
        : [
            "The user attached files on disk:",
            ...resolvedOtherPaths.map((resolved) => `- ${resolved}`),
          ].join("\n");
    const baseText =
      trimmedInput.length > 0
        ? (input.rawInput ?? trimmedInput)
        : resolvedImages.length === 1
          ? "Please inspect the attached image."
          : resolvedImages.length > 1
            ? `Please inspect the ${resolvedImages.length} attached images.`
            : otherAttachmentNote;
    const textBody =
      otherAttachmentNote.length > 0 && baseText !== otherAttachmentNote
        ? `${baseText}\n\n${otherAttachmentNote}`
        : baseText;
    const progressHint =
      "For longer tasks, briefly acknowledge the work before the first lengthy step. After about a minute without a visible update, give one short sentence about a concrete finding, next step or ongoing wait when you can. Skip routine narration, repeated updates and extra messages for quick answers. Follow the requested output format. In a shared session, use an addressed update for that request only.";
    const promptText = (cwd: string) =>
      `${modeInstructions}${progressHint}\n\nThe Solla project working directory is ${encodeString(cwd)}. Use that directory explicitly for command tools; AGY's default scratch directory is not this project.\n\n${textBody}`;

    return (cwd: string) => [{ type: "text" as const, text: promptText(cwd) }, ...imageBlocks];
  });
}
