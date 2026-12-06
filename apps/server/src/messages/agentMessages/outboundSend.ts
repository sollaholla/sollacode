import type { VmAgentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  AttachmentRefusedError,
  pruneStagedAttachments,
  stageAttachments,
  type StagedAttachment,
} from "../messagesAttachments.ts";
import { MessagesSendError } from "../MessagesHost.ts";
import { MAX_OUTBOUND_TEXT_LENGTH, normalizeHandle, noteToSelfReply } from "../messagesLogic.ts";
import { prepareOutboundBridgeImages } from "../remoteMessagesImages.ts";
import {
  REMOTE_MESSAGES_CONTACT_PREFIX,
  type RemoteMessagesImage,
} from "../remoteMessagesProtocol.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import type { TargetsAndChats } from "./targetsAndChats.ts";
import { fail, SELF_TARGETS, type AgentMessagesShape } from "./types.ts";

export function makeOutboundSend(
  rt: AgentMessagesRuntime,
  resolveTarget: TargetsAndChats["resolveTarget"],
) {
  const {
    host,
    files,
    agents,
    settingsById,
    remoteOutbox,
    recent,
    outbound,
    status,
    bridgeState,
    sparkHoldsNoteToSelf,
    recordActivity,
    enabledSettings,
  } = rt;

  const sendText: AgentMessagesShape["sendText"] = (input) =>
    Effect.gen(function* () {
      const words = input.text.trim();
      const paths = (input.attachments ?? []).filter((path) => path.trim().length > 0);
      if (words.length === 0 && paths.length === 0) {
        return yield* fail("The text is empty: give textBody, textAttachments, or both.");
      }
      if (words.length > MAX_OUTBOUND_TEXT_LENGTH) {
        return yield* fail(`Texts are limited to ${MAX_OUTBOUND_TEXT_LENGTH} characters.`);
      }
      const prepareRemoteImages = (vmAgentId: VmAgentId, attachmentPaths: ReadonlyArray<string>) =>
        attachmentPaths.length === 0
          ? Effect.succeed([] as ReadonlyArray<RemoteMessagesImage>)
          : Effect.gen(function* () {
              const agent = yield* agents
                .getById(vmAgentId)
                .pipe(Effect.orElseSucceed(() => Option.none()));
              const agentThreadId = Option.isSome(agent) ? agent.value.threadId : null;
              return yield* Effect.tryPromise({
                try: async () =>
                  prepareOutboundBridgeImages({
                    paths: attachmentPaths,
                    roots: await files.roots(agentThreadId),
                  }),
                catch: (error) =>
                  fail(
                    error instanceof AttachmentRefusedError
                      ? error.message
                      : `Couldn't prepare the images for the Mac bridge: ${error instanceof Error ? error.message : String(error)}`,
                  ),
              });
            });
      const targetId = input.target.trim();
      if (targetId.startsWith(REMOTE_MESSAGES_CONTACT_PREFIX)) {
        const contactId = targetId.slice(REMOTE_MESSAGES_CONTACT_PREFIX.length);
        const images = yield* prepareRemoteImages(input.vmAgentId, paths);
        if (!(yield* remoteOutbox.queueText(input.vmAgentId, words, contactId, images)))
          return yield* fail("The Mac's Messages connection is no longer active.");
        return {
          to: "the authorized contact",
          filesSent: 0,
          filesSending: images.length,
          queued: true,
        };
      }
      const local = settingsById.get(input.vmAgentId);
      if (
        SELF_TARGETS.has(input.target.trim().toLowerCase()) &&
        (!host.supported ||
          !bridgeState.current.connected ||
          !local?.enabled ||
          !local.noteToSelf ||
          (yield* sparkHoldsNoteToSelf))
      ) {
        const sender = yield* remoteOutbox
          .sender(input.vmAgentId, yield* Clock.currentTimeMillis)
          .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
        if (sender !== null) {
          const images = yield* prepareRemoteImages(input.vmAgentId, paths);
          if (yield* remoteOutbox.queueText(input.vmAgentId, words, null, images)) {
            return {
              to: "the user's note-to-self chat",
              filesSent: 0,
              filesSending: images.length,
              queued: true,
            };
          }
        }
      }
      const settings = yield* enabledSettings(input.vmAgentId);
      const target = yield* resolveTarget(settings, input.target);
      if ((target.kind === "contact" || target.kind === "group") && target.mode === "listen") {
        return yield* fail(
          `The user set ${target.label} to listen only, so this agent doesn't text ${target.kind === "group" ? "this group" : "them"}. Tell the user instead.`,
        );
      }
      // Every file is checked and copied before anything goes out.
      let staged: ReadonlyArray<StagedAttachment> = [];
      if (paths.length > 0) {
        const agent = yield* agents
          .getById(input.vmAgentId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        const agentThreadId = Option.isSome(agent) ? agent.value.threadId : null;
        const nowMs = yield* Clock.currentTimeMillis;
        staged = yield* Effect.tryPromise({
          try: async () => {
            await pruneStagedAttachments(host.attachmentStagingDir, nowMs);
            return await stageAttachments({
              paths,
              roots: await files.roots(agentThreadId),
              stagingDir: host.attachmentStagingDir,
              nowMs,
            });
          },
          catch: (error) =>
            fail(
              error instanceof AttachmentRefusedError
                ? error.message
                : `Couldn't prepare the files: ${error instanceof Error ? error.message : String(error)}`,
            ),
        });
      }
      const bubbles = (words.length > 0 ? 1 : 0) + staged.length;
      const now = yield* Clock.currentTimeMillis;
      const limitKey = target.chatGuid ?? normalizeHandle(target.handle ?? "");
      if (!outbound.take(limitKey, now, bubbles)) {
        return yield* fail(
          bubbles > 1
            ? `Sending ${bubbles} bubbles would be too many texts to this chat in the last few minutes. Wait, or send fewer files.`
            : "Too many texts to this chat in the last few minutes. Wait before texting again.",
        );
      }
      const toSendError = (error: unknown) => {
        if (error instanceof MessagesSendError) {
          status.send = error.access === "unknown" ? status.send : error.access;
          status.detail = error.message;
          return fail(error.message);
        }
        return fail(error instanceof Error ? error.message : String(error));
      };
      const sendGranted = Effect.sync(() => {
        status.send = "granted";
        if (status.read === "granted") status.detail = null;
      });
      if (words.length > 0) {
        const text = target.kind === "self" ? noteToSelfReply(input.agentName, words) : words;
        if (target.chatGuid !== null) recent.markSent(target.chatGuid, text, now);
        yield* Effect.tryPromise({
          try: () => host.send({ chatGuid: target.chatGuid, handle: target.handle, text }),
          catch: toSendError,
        }).pipe(Effect.tap(() => sendGranted));
      }
      let filesSent = 0;
      let filesSending = 0;
      for (const [index, file] of staged.entries()) {
        recent.markSentFile(file.name, yield* Clock.currentTimeMillis);
        const outcome = yield* Effect.tryPromise({
          try: () =>
            host.sendFile({
              chatGuid: target.chatGuid,
              handle: target.handle,
              path: file.path,
              name: file.name,
            }),
          catch: toSendError,
        }).pipe(
          Effect.tap(() => sendGranted),
          Effect.mapError((failed) => {
            const went = [
              words.length > 0 ? "the text" : null,
              index > 0 ? `${index} of ${staged.length} files` : null,
            ].filter((part) => part !== null);
            return went.length === 0
              ? failed
              : fail(
                  `Sent ${went.join(" and ")}, then file ${index + 1} (${paths[index]?.trim()}) failed: ${failed.detail} The rest weren't sent. Don't resend what already went.`,
                );
          }),
        );
        if (outcome === "sent") filesSent += 1;
        else filesSending += 1;
      }
      const fileCount = staged.length;
      const filesLabel =
        fileCount === 0 ? "" : fileCount === 1 ? "(1 file)" : `(${fileCount} files)`;
      yield* recordActivity({
        kind: "sent",
        vmAgentId: input.vmAgentId,
        who: target.kind === "self" ? "you" : target.label,
        text: [words, filesLabel].filter((part) => part.length > 0).join(" "),
      });
      yield* Effect.logInfo("agent-messages.sent", {
        vmAgentId: input.vmAgentId,
        to: target.kind,
        files: fileCount,
      });
      const unknownParticipants =
        target.kind === "group"
          ? target.participants
              .filter((participant) => !participant.known)
              .map((participant) => participant.handle)
          : [];
      return {
        to: target.label,
        filesSent,
        filesSending,
        ...(unknownParticipants.length > 0 ? { unknownParticipants } : {}),
      };
    });

  return { sendText };
}
