// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off globalTimers:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type VmAgentMessagesContact,
  ThreadId,
  VmAgentId,
  VmId,
  type OrchestrationCommand,
  type VmAgent,
} from "@t3tools/contracts";
import { isTextingNudgeMessageId } from "@t3tools/shared/automaticMessages";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { VmAgentStoreLive } from "../persistence/Layers/VmAgents.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { AgentMessages, makeAgentMessages } from "./AgentMessages.ts";
import {
  clearMessagesPermissionNotice,
  consumeMessagesPermissionNotice,
  peekMessagesPermissionNotice,
} from "./messagesPermissionNotices.ts";
import type { MessagesChat, MessagesHost } from "./MessagesHost.ts";
import type { RemoteMessagesTransport } from "./RemoteMessagesBridge.ts";
import { remoteMessagesHistoryLayer } from "./RemoteMessagesHistory.ts";
import { handleRemoteMessages } from "./remoteMessagesRoute.ts";
import type { RemoteMessagesRequest } from "./remoteMessagesProtocol.ts";
import { TEXT_BATCH_QUIET_MS, type MessagesRow } from "./messagesLogic.ts";

const SELF = "+15555550100";
const FRIEND = "+15555550142";
const SELF_CHAT = `any;-;${SELF}`;
const SELF_EMAIL = "me@example.com";
const SELF_EMAIL_CHAT = `any;-;${SELF_EMAIL}`;
const FRIEND_CHAT = `any;-;${FRIEND}`;
const iso = "2026-11-16T00:00:00.000Z";
/** The agent's own folder, where the files it texts live; and Messages' staging folder. */
const FILES_ROOT = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-messages-root-")),
);
const STAGING_DIR = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-messages-staging-"));

const makeAgent = (id: string, name: string): VmAgent => ({
  vmAgentId: VmAgentId.make(id),
  name,
  handle: name.toLowerCase(),
  purpose: "Help",
  vmId: VmId.make(`vm-${id}`),
  threadId: ThreadId.make(`thread-${id}`),
  status: "running",
  controlMode: "agent",
  icon: null,
  guestIp: "127.0.0.1",
  lastError: null,
  createdAt: iso,
  updatedAt: iso,
});
const assistant = makeAgent("assistant", "Assistant");
const helper = makeAgent("helper", "Helper");

/** A Mac with a Messages history held in memory. */
const makeFakeHost = (options?: {
  readonly sentFilesQueue?: Queue.Queue<{ chatGuid: string | null; path: string; name: string }>;
}) => {
  const rows: Array<MessagesRow> = [];
  const sent: Array<{ chatGuid: string | null; handle: string | null; text: string }> = [];
  const sentFiles: Array<{ chatGuid: string | null; path: string; name: string }> = [];
  let notify: (() => void) | null = null;
  const chats: Array<MessagesChat> = [
    { guid: SELF_CHAT, style: 45, identifier: SELF, service: "iMessage", lastDate: 2 },
    { guid: SELF_EMAIL_CHAT, style: 45, identifier: SELF_EMAIL, service: "iMessage", lastDate: 1 },
    { guid: FRIEND_CHAT, style: 45, identifier: FRIEND, service: "iMessage", lastDate: 1 },
  ];
  const groupChatsList: Array<MessagesChat> = [];
  const contacts: Array<{ handle: string; name: string; contactKey?: string }> = [
    { handle: FRIEND, name: "Alex Rivera" },
    { handle: "+15555550177", name: "Sam Lee" },
  ];
  const sentFilesQueue = options?.sentFilesQueue;
  const host: MessagesHost = {
    supported: true,
    latestRowId: () => rows.at(-1)?.rowId ?? 0,
    readSince: (rowId, limit) => rows.filter((row) => row.rowId > rowId).slice(0, limit),
    recentInChat: (chatGuid) => rows.filter((row) => row.chatGuid === chatGuid),
    ownAddresses: () => [SELF, SELF_EMAIL],
    oneToOneChats: () => chats,
    groupChats: () => groupChatsList,
    send: async (input) => {
      sent.push(input);
    },
    attachmentStagingDir: STAGING_DIR,
    sendFile: async ({ chatGuid, path, name }) => {
      const entry = { chatGuid, path, name };
      sentFiles.push(entry);
      if (sentFilesQueue !== undefined) {
        Queue.offerUnsafe(sentFilesQueue, entry);
      }
      return "sent";
    },
    probeSend: async () => "granted",
    rowsInChats: (chatGuids, range) =>
      rows
        .filter(
          (row) =>
            row.chatGuid !== null &&
            chatGuids.includes(row.chatGuid) &&
            row.sentAtMs >= range.sinceMs &&
            row.sentAtMs <= range.untilMs,
        )
        .toReversed()
        .slice(0, range.limit),
    sendAccess: () => "granted",
    contacts: () => contacts,
    openPrivacySettings: async () => undefined,
    watch: (onChange) => {
      notify = onChange;
      return () => {
        notify = null;
      };
    },
  };
  /** A text lands on the Mac, the way Messages writes it. */
  const receive = (input: {
    chatGuid: string;
    from: string;
    text: string;
    isFromMe?: boolean;
    sentAtMs?: number;
    attachments?: ReadonlyArray<string>;
    service?: string;
    chatStyle?: number;
    chatName?: string | null;
    chatParticipants?: ReadonlyArray<string>;
  }) => {
    const rowId = (rows.at(-1)?.rowId ?? 0) + 1;
    const isGroup = input.chatStyle === 43 || input.chatGuid.includes(";+;");
    rows.push({
      rowId,
      guid: `guid-${rowId}`,
      text: input.text,
      attributedBody: null,
      isFromMe: input.isFromMe ?? false,
      sentAtMs: input.sentAtMs ?? Date.now(),
      service: input.service ?? "iMessage",
      associatedMessageType: 0,
      itemType: 0,
      isAutoReply: false,
      sender: input.from,
      chatGuid: input.chatGuid,
      chatStyle: input.chatStyle ?? (isGroup ? 43 : 45),
      chatIdentifier: isGroup
        ? input.chatGuid.replace(/^[^;]+;\+;/, "")
        : input.chatGuid.slice("any;-;".length),
      chatName: input.chatName ?? null,
      ...(input.chatParticipants ? { chatParticipants: input.chatParticipants } : {}),
      ownAddress: SELF,
      attachments: input.attachments ?? [],
    });
    notify?.();
  };
  return {
    host,
    sent,
    sentFiles,
    chats,
    groupChatsList,
    contacts,
    receive,
    listening: () => notify !== null,
  };
};

type TurnStart = Extract<OrchestrationCommand, { type: "thread.turn.start" }>;
/** The notes an agent gets when its texting is turned on or off, apart from the texts it hears. */
const isTextingNudge = (command: OrchestrationCommand): command is TurnStart =>
  command.type === "thread.turn.start" && isTextingNudgeMessageId(command.message.messageId);

const makeLayer = (
  host: MessagesHost,
  dispatched: Array<OrchestrationCommand>,
  transport?: RemoteMessagesTransport,
  options: {
    readonly nudges?: Array<TurnStart>;
    readonly agents?: () => ReadonlyArray<VmAgent>;
    readonly nudgeFailure?: () => Effect.Effect<never, OrchestrationCommandInvariantError>;
  } = {},
) =>
  Layer.effect(
    AgentMessages,
    makeAgentMessages(host, { roots: () => [FILES_ROOT] }, transport),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        remoteMessagesHistoryLayer,
        Layer.mock(VmAgentStore)({
          list: () => Effect.succeed(options.agents?.() ?? [assistant, helper]),
          getById: (vmAgentId) =>
            Effect.succeed(
              Option.fromNullishOr(
                (options.agents?.() ?? [assistant, helper]).find((a) => a.vmAgentId === vmAgentId),
              ),
            ),
        }),
        Layer.mock(ProjectionSnapshotQuery)({
          getThreadShellById: () =>
            Effect.succeed(
              Option.some({ runtimeMode: "full-access", interactionMode: "agent" } as never),
            ),
        }),
        Layer.mock(OrchestrationEngineService)({
          dispatch: (command) =>
            Effect.suspend(() => {
              if (!isTextingNudge(command)) dispatched.push(command);
              else if (options.nudgeFailure !== undefined) return options.nudgeFailure();
              else options.nudges?.push(command);
              return Effect.succeed({ sequence: dispatched.length });
            }),
        }),
      ),
    ),
  );

const tick = Effect.repeat(Effect.yieldNow, { times: 8 });
/** Lets the watcher wake, wait out its debounce, and read. */
const read = tick.pipe(Effect.andThen(TestClock.adjust("100 millis")), Effect.andThen(tick));
/** Reads, then waits out the quiet that passes a chat's texts on as one message. */
const settle = read.pipe(
  Effect.andThen(TestClock.adjust(`${TEXT_BATCH_QUIET_MS} millis`)),
  Effect.andThen(tick),
);

it.layer(NodeSqliteClient.layerMemory())("agent messages", (it) => {
  it.effect(
    "bridges private texts, authorized callers, replies and notifications across environments",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.now());
        yield* runMigrations();
        const sentFilesQueue = yield* Queue.unbounded<{
          chatGuid: string | null;
          path: string;
          name: string;
        }>();
        const mac = makeFakeHost({ sentFilesQueue });
        const station = makeAgent("remote-agent", "Station");
        const source = {
          environmentId: EnvironmentId.make("remote-environment"),
          label: "Studio PC",
          bearerToken: "test-token",
          httpBaseUrl: "https://example.test",
        };
        const calls: Array<RemoteMessagesRequest> = [];
        const requestQueue = yield* Queue.unbounded<RemoteMessagesRequest>();
        const remoteSql = yield* Layer.build(Layer.fresh(NodeSqliteClient.layerMemory()));
        const remoteCommands: Array<OrchestrationCommand> = [];
        const remoteNudges: Array<TurnStart> = [];
        const remoteCommandQueue = yield* Queue.unbounded<OrchestrationCommand>();
        yield* runMigrations().pipe(Effect.provide(remoteSql));
        const windows = Layer.mergeAll(
          VmAgentStoreLive,
          remoteMessagesHistoryLayer,
          makeLayer({ ...makeFakeHost().host, supported: false }, remoteCommands),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: () =>
              Effect.succeed(
                Option.some({
                  runtimeMode: "full-access",
                  interactionMode: "agent",
                } as never),
              ),
          }),
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command) =>
              Effect.sync(() => {
                if (isTextingNudge(command)) {
                  remoteNudges.push(command);
                  return { sequence: 0 };
                }
                remoteCommands.push(command);
                Queue.offerUnsafe(remoteCommandQueue, command);
                return { sequence: remoteCommands.length };
              }),
          }),
        ).pipe(Layer.provideMerge(Layer.succeedContext(remoteSql)));
        const remoteServices = yield* Layer.build(windows);
        yield* Effect.gen(function* () {
          const agents = yield* VmAgentStore;
          yield* agents.insert(station);
        }).pipe(Effect.provide(remoteServices));
        const transport: RemoteMessagesTransport = {
          relays: {
            get: (environmentId) =>
              Effect.succeed(
                Option.fromUndefinedOr(environmentId === source.environmentId ? source : undefined),
              ),
            publish: () => Effect.void,
            renewToken: () => Effect.void,
            sources: Effect.succeed([source]),
            list: Stream.empty,
          },
          request: (_source, input) =>
            handleRemoteMessages(input).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  calls.push(input);
                  Queue.offerUnsafe(requestQueue, input);
                }),
              ),
              Effect.orDie,
              Effect.provide(remoteServices),
            ),
        };

        yield* Effect.gen(function* () {
          const messages = yield* AgentMessages;
          yield* messages.setRemoteAgent({
            environmentId: source.environmentId,
            vmAgentId: station.vmAgentId,
            enabled: true,
          });
          yield* messages.connect(true);
          assert.isTrue(mac.listening());
          const incoming = {
            chatGuid: SELF_CHAT,
            from: SELF,
            text: "@station, How did the test go?",
          };
          mac.receive({ chatGuid: FRIEND_CHAT, from: FRIEND, text: "@station private request" });
          mac.receive({ ...incoming, isFromMe: true });
          mac.receive(incoming);
          yield* read;
          yield* TestClock.adjust("10 seconds");
          assert.lengthOf(remoteCommands, 1);
          const first = remoteCommands[0];
          assert.strictEqual(first?.type, "thread.turn.start");
          if (first?.type !== "thread.turn.start") return;
          assert.include(first.message.text, "How did the test go?");
          assert.strictEqual(first.message.senderThreadTitle, "Messages");
          assert.strictEqual(first.threadId, station.threadId);
          assert.lengthOf(
            calls.filter((call) => call.action === "deliver"),
            1,
          );

          yield* Effect.gen(function* () {
            const windowsMessages = yield* AgentMessages;
            const queued = yield* windowsMessages.sendText({
              vmAgentId: station.vmAgentId,
              agentName: station.name,
              target: "self",
              text: "It passed.",
            });
            assert.isTrue(queued.queued);
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
            INSERT INTO vm_agent_notifications (
              notification_id, vm_agent_id, kind, title, body, deep_link, dedupe_key, created_at
            ) VALUES ('test-notice', ${station.vmAgentId}, 'agent-message', 'Test done', 'The report is ready.', '/', 'test-notice', ${DateTime.formatIso(yield* DateTime.now)})
          `;
          }).pipe(Effect.provide(remoteServices));

          yield* TestClock.adjust("20 seconds");
          assert.deepStrictEqual(mac.sent, [
            { chatGuid: SELF_EMAIL_CHAT, handle: SELF_EMAIL, text: "[Solla · Station] It passed." },
            {
              chatGuid: SELF_EMAIL_CHAT,
              handle: SELF_EMAIL,
              text: "[Solla · Station] Test done\nThe report is ready.",
            },
          ]);
          const contact = {
            handle: FRIEND,
            name: null,
            mode: "reply" as const,
            instructions: null,
          };
          const contactSettings = (contacts: ReadonlyArray<VmAgentMessagesContact>) =>
            messages.setRemoteAgent({
              environmentId: source.environmentId,
              vmAgentId: station.vmAgentId,
              enabled: true,
              contacts,
            });
          const withContact = yield* contactSettings([contact]);
          assert.strictEqual(
            withContact.remoteAgents?.[0]?.contacts?.[0]?.resolvedName,
            "Alex Rivera",
          );
          mac.receive({
            chatGuid: FRIEND_CHAT,
            from: FRIEND,
            text: "Can you confirm?",
            service: "SMS",
          });
          mac.receive({
            chatGuid: "any;-;+15555550177",
            from: "+15555550177",
            text: "I am not authorized",
          });
          mac.receive({ chatGuid: FRIEND_CHAT, from: SELF, text: "My sent reply", isFromMe: true });
          yield* read;
          yield* TestClock.adjust("11 seconds");
          assert.lengthOf(remoteCommands, 2);
          const inbound = remoteCommands[1];
          assert.strictEqual(inbound?.type, "thread.turn.start");
          if (inbound?.type !== "thread.turn.start") return;
          assert.strictEqual(inbound.message.senderThreadTitle, "Alex Rivera · Messages");
          assert.include(inbound.message.text, "This person is not the user");
          assert.include(inbound.message.text, "> Can you confirm?");
          assert.notInclude(inbound.message.text, FRIEND);

          const getWindowsChats = Effect.gen(function* () {
            const agentMessages = yield* AgentMessages;
            return yield* agentMessages.listChats(station.vmAgentId);
          }).pipe(Effect.provide(remoteServices));
          const windowsChat = (yield* getWindowsChats).find(
            (entry) => entry.label === "Alex Rivera",
          );
          assert.isDefined(windowsChat);
          const readFromWindows = (target: string) =>
            Effect.gen(function* () {
              const agentMessages = yield* AgentMessages;
              return yield* agentMessages.readTexts({
                vmAgentId: station.vmAgentId,
                agentName: station.name,
                target,
                limit: 5,
              });
            }).pipe(Effect.provide(remoteServices));
          const history = yield* readFromWindows(windowsChat!.chatId).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("11 seconds");
          assert.deepStrictEqual(
            (yield* Fiber.join(history)).map(({ from, text }) => ({ from, text })),
            [
              { from: "Alex Rivera", text: "@station private request" },
              { from: "Alex Rivera", text: "Can you confirm?" },
              { from: "the user", text: "My sent reply" },
            ],
          );
          assert.isTrue(Option.isNone(yield* readFromWindows("Sam Lee").pipe(Effect.option)));
          const selfReadError = yield* readFromWindows("self").pipe(Effect.flip);
          assert.include(selfReadError.detail, "send-only for remote agents");
          const search = yield* Effect.gen(function* () {
            const agentMessages = yield* AgentMessages;
            return yield* agentMessages.searchTexts({
              vmAgentId: station.vmAgentId,
              agentName: station.name,
              person: null,
              query: "",
              since: "1970-01-01",
              until: null,
              limit: 5,
              context: 3,
            });
          }).pipe(Effect.provide(remoteServices), Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("11 seconds");
          const searchResult = yield* Fiber.join(search);
          assert.deepStrictEqual(
            searchResult.excerpts.map(({ chat }) => chat),
            ["Alex Rivera"],
          );
          assert.strictEqual(searchResult.scanned, 3);
          // A shared contact with no 1:1 chat yet returns an empty search result instead of failing.
          yield* contactSettings([
            contact,
            { handle: "+15555550177", name: "Sam Lee", mode: "reply", instructions: null },
          ]);
          yield* TestClock.adjust("11 seconds");
          const samChat = (yield* getWindowsChats).find((entry) => entry.label === "Sam Lee");
          assert.isDefined(samChat);
          const emptySearch = yield* Effect.gen(function* () {
            const agentMessages = yield* AgentMessages;
            return yield* agentMessages.searchTexts({
              vmAgentId: station.vmAgentId,
              agentName: station.name,
              person: samChat!.chatId,
              query: "anything",
              since: "1970-01-01",
              until: null,
              limit: 5,
              context: 3,
            });
          }).pipe(Effect.provide(remoteServices), Effect.forkChild({ startImmediately: true }));
          yield* TestClock.adjust("11 seconds");
          const emptySearchResult = yield* Fiber.join(emptySearch);
          assert.deepStrictEqual(emptySearchResult.excerpts, []);
          assert.strictEqual(emptySearchResult.scanned, 0);
          assert.isFalse(emptySearchResult.truncated);
          // Reading a shared contact merges messages across multiple 1:1 services (e.g. iMessage + RCS).
          mac.chats.push({
            guid: `RCS;-;${FRIEND}`,
            style: 45,
            identifier: FRIEND,
            service: "RCS",
            lastDate: 2,
          });
          mac.receive({
            chatGuid: `RCS;-;${FRIEND}`,
            from: SELF,
            text: "Follow-up over RCS",
            service: "RCS",
            isFromMe: true,
          });
          yield* read;
          const multiServiceHistory = yield* readFromWindows(windowsChat!.chatId).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("11 seconds");
          assert.deepStrictEqual(
            (yield* Fiber.join(multiServiceHistory)).map(({ from, text }) => ({ from, text })),
            [
              { from: "Alex Rivera", text: "@station private request" },
              { from: "Alex Rivera", text: "Can you confirm?" },
              { from: "the user", text: "My sent reply" },
              { from: "the user", text: "Follow-up over RCS" },
            ],
          );
          mac.chats.pop();
          yield* contactSettings([contact]);
          yield* TestClock.adjust("11 seconds");
          const sendFromWindows = (
            target: string,
            text: string,
            attachments?: ReadonlyArray<string>,
          ) =>
            Effect.gen(function* () {
              const agentMessages = yield* AgentMessages;
              return yield* agentMessages.sendText({
                vmAgentId: station.vmAgentId,
                agentName: station.name,
                target,
                text,
                ...(attachments === undefined ? {} : { attachments }),
              });
            }).pipe(Effect.provide(remoteServices));
          assert.include(inbound.message.text, windowsChat!.chatId);
          assert.isTrue((yield* sendFromWindows(windowsChat!.chatId, "Confirmed.")).queued);
          assert.isTrue(
            Option.isNone(
              yield* sendFromWindows("+15555550177", "Unauthorized").pipe(Effect.option),
            ),
          );
          yield* TestClock.adjust("11 seconds");
          assert.deepStrictEqual(mac.sent.at(-1), {
            chatGuid: FRIEND_CHAT,
            handle: FRIEND,
            text: "Confirmed.",
          });

          // Inbound image-only text from a shared contact bridges the image as a real attachment.
          yield* Queue.clear(remoteCommandQueue);
          yield* Queue.clear(requestQueue);
          const inboundPhotoPath = NodePath.join(FILES_ROOT, "inbound-photo.png");
          const tinyPng = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
          );
          NodeFS.writeFileSync(inboundPhotoPath, tinyPng);
          mac.receive({
            chatGuid: FRIEND_CHAT,
            from: FRIEND,
            text: "",
            attachments: [inboundPhotoPath],
          });
          yield* read;
          yield* TestClock.adjust("11 seconds");
          const inboundImageCommand = yield* Queue.take(remoteCommandQueue);
          while ((yield* Queue.take(requestQueue)).action !== "deliver") {
            // Drain sync calls until the deliver response returns to remote.poll.
          }
          yield* tick;
          assert.strictEqual(inboundImageCommand.type, "thread.turn.start");
          if (inboundImageCommand.type === "thread.turn.start") {
            assert.notInclude(inboundImageCommand.message.text, "carries text only");
            assert.lengthOf(inboundImageCommand.message.attachments, 1);
            const firstAttachment = inboundImageCommand.message.attachments[0];
            assert.strictEqual(firstAttachment?.type, "image");
            if (firstAttachment?.type === "image") {
              assert.strictEqual(firstAttachment.mimeType, "image/png");
              assert.strictEqual(firstAttachment.name, "inbound-photo.png");
            }
          }

          // Outbound image from the remote agent is staged and sent through Mac Messages.
          yield* Queue.clear(sentFilesQueue);
          const outboundPhotoPath = NodePath.join(FILES_ROOT, "outbound-photo.png");
          NodeFS.writeFileSync(outboundPhotoPath, tinyPng);
          const queuedImage = yield* sendFromWindows(windowsChat!.chatId, "Here is the photo.", [
            outboundPhotoPath,
          ]);
          assert.isTrue(queuedImage.queued);
          assert.strictEqual(queuedImage.filesSending, 1);
          // Non-image files are cleanly refused on the remote bridge.
          const outboundVideoPath = NodePath.join(FILES_ROOT, "clip.mp4");
          NodeFS.writeFileSync(outboundVideoPath, Buffer.from("fake-mp4"));
          const videoRefused = yield* sendFromWindows(windowsChat!.chatId, "", [
            outboundVideoPath,
          ]).pipe(Effect.flip);
          assert.include(videoRefused.detail, "Mac bridge supports");
          const sentFilesBefore = mac.sentFiles.length;
          yield* TestClock.adjust("11 seconds");
          yield* Queue.take(sentFilesQueue);
          yield* tick;
          assert.deepStrictEqual(mac.sent.at(-1), {
            chatGuid: FRIEND_CHAT,
            handle: FRIEND,
            text: "Here is the photo.",
          });
          assert.strictEqual(mac.sentFiles.length, sentFilesBefore + 1);
          assert.strictEqual(mac.sentFiles.at(-1)?.chatGuid, FRIEND_CHAT);
          assert.isTrue(NodeFS.existsSync(mac.sentFiles.at(-1)!.path));

          const sentBeforeListen = mac.sent.length;
          assert.isTrue((yield* sendFromWindows(windowsChat!.chatId, "Must not send.")).queued);
          yield* contactSettings([{ ...contact, mode: "listen" }]);
          yield* TestClock.adjust("11 seconds");
          assert.lengthOf(mac.sent, sentBeforeListen);
          assert.isTrue(
            Option.isNone(
              yield* sendFromWindows(windowsChat!.chatId, "Listen only.").pipe(Effect.option),
            ),
          );
          mac.receive({ chatGuid: FRIEND_CHAT, from: FRIEND, text: "Another question" });
          yield* read;
          yield* TestClock.adjust("11 seconds");
          const listen = remoteCommands.at(-1);
          assert.strictEqual(listen?.type, "thread.turn.start");
          if (listen?.type === "thread.turn.start") {
            assert.include(listen.message.text, "This person is listen-only");
            assert.notInclude(listen.message.text, "To reply as the user");
          }
          const asListener = yield* readFromWindows(windowsChat!.chatId).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("11 seconds");
          assert.include((yield* Fiber.join(asListener)).at(-1)?.text, "Another question");
          yield* contactSettings([]);
          const revoked = yield* readFromWindows(windowsChat!.chatId).pipe(
            Effect.flip,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("11 seconds");
          assert.include((yield* Fiber.join(revoked)).detail, "no longer shared");
          assert.lengthOf(yield* getWindowsChats, 1);

          yield* messages.setRemoteAgent({
            environmentId: source.environmentId,
            vmAgentId: station.vmAgentId,
            enabled: false,
          });
          assert.isFalse(mac.listening());
          const refused = yield* Effect.gen(function* () {
            const windowsMessages = yield* AgentMessages;
            return yield* windowsMessages
              .sendText({
                vmAgentId: station.vmAgentId,
                agentName: station.name,
                target: "self",
                text: "Disabled",
              })
              .pipe(Effect.option);
          }).pipe(Effect.provide(remoteServices));
          assert.isTrue(Option.isNone(refused));
          // One nudge on, one off, whatever number of polls and edits came between.
          assert.deepStrictEqual(
            remoteNudges.map(({ message }) => message.messageId.split(":")[0]),
            ["texting-enabled", "texting-disabled"],
          );
        }).pipe(Effect.provide(makeLayer(mac.host, [], transport)));
      }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layerMemory()))),
  );

  it.effect("refreshes the Contacts name for existing number-only permissions", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        const initial = yield* messages.setAgent({
          vmAgentId: assistant.vmAgentId,
          enabled: true,
          noteToSelf: false,
          contacts: [{ handle: "(555) 555-0142", name: null, mode: "reply", instructions: null }],
        });
        assert.strictEqual(initial.agents[0]?.contacts[0]?.resolvedName, "Alex Rivera");
        fake.contacts[0] = { handle: FRIEND, name: "Alex Brown" };
        yield* TestClock.adjust("10 seconds");
        const refreshed = yield* messages.overview;
        assert.strictEqual(refreshed.agents[0]?.contacts[0]?.resolvedName, "Alex Brown");
        assert.strictEqual(refreshed.agents[0]?.contacts[0]?.name, null);
      }).pipe(Effect.provide(makeLayer(fake.host, [])));
    }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layerMemory()))),
  );

  it.effect(
    "unifies multi-number macOS Contacts across picker, routing, history, and sending",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.now());
        yield* runMigrations();
        const fake = makeFakeHost();
        const ALT_NUMBER = "+15555550191";
        fake.contacts[0] = {
          handle: FRIEND,
          name: "Casey Morgan",
          contactKey: "link:unified-casey",
        };
        fake.contacts.push({
          handle: ALT_NUMBER,
          name: "Casey Morgan",
          contactKey: "link:unified-casey",
        });
        const dispatched: Array<OrchestrationCommand> = [];
        yield* Effect.gen(function* () {
          const messages = yield* AgentMessages;
          // Searching by name collapses both numbers into one unified contact preferring the active chat.
          const picker = yield* messages.conversations("Casey", true);
          assert.lengthOf(picker.conversations, 1);
          assert.strictEqual(picker.conversations[0]?.handle, FRIEND);
          assert.deepStrictEqual(picker.conversations[0]?.handles, [FRIEND, ALT_NUMBER]);

          // Even if the inactive number was linked, inbound/read/search/send all match the active number.
          const saved = yield* messages.setAgent({
            vmAgentId: assistant.vmAgentId,
            enabled: true,
            noteToSelf: false,
            contacts: [{ handle: ALT_NUMBER, name: null, mode: "reply", instructions: null }],
          });
          assert.deepStrictEqual(saved.agents[0]?.contacts[0]?.resolvedHandles, [
            FRIEND,
            ALT_NUMBER,
          ]);
          yield* messages.connect(true);

          fake.receive({ chatGuid: FRIEND_CHAT, from: FRIEND, text: "Ping from my active line" });
          yield* settle;
          assert.lengthOf(dispatched, 1);
          const turn = dispatched[0];
          if (turn?.type !== "thread.turn.start") return assert.fail("expected turn start");
          assert.include(turn.message.text, "Ping from my active line");

          const readHistory = yield* messages.readTexts({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: ALT_NUMBER,
            limit: 10,
          });
          assert.deepStrictEqual(
            readHistory.map((line) => line.text),
            ["Ping from my active line"],
          );

          const searched = yield* messages.searchTexts({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            query: "active line",
            person: ALT_NUMBER,
            since: null,
            until: null,
            limit: 10,
            context: 0,
          });
          assert.strictEqual(searched.excerpts.length, 1);

          yield* messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: ALT_NUMBER,
            text: "Got it!",
          });
          assert.deepStrictEqual(fake.sent.at(-1), {
            chatGuid: FRIEND_CHAT,
            handle: FRIEND,
            text: "Got it!",
          });
        }).pipe(Effect.provide(makeLayer(fake.host, dispatched)));
      }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layerMemory()))),
  );

  it.effect("hears texts the moment they land and texts back only authorized people", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const dispatched: Array<OrchestrationCommand> = [];
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        assert.isFalse(fake.listening());
        yield* messages.setAgent({
          vmAgentId: assistant.vmAgentId,
          enabled: true,
          noteToSelf: true,
          contacts: [
            { handle: " (555) 555-0142 ", name: " Alex ", mode: "reply", instructions: " " },
            { handle: "+15555550177", name: "Sam", mode: "listen", instructions: null },
          ],
        });
        // Authorized agents wait for the user to connect Messages.
        assert.isFalse(fake.listening());
        yield* messages.setRules("  Never agree to payments.  ");
        const connected = yield* messages.connect(true);
        assert.isTrue(fake.listening());
        assert.isTrue(connected.bridge.connected);
        assert.strictEqual(connected.bridge.rules, "Never agree to payments.");
        assert.strictEqual(connected.host.send, "granted");
        assert.deepStrictEqual(connected.agents[0]?.contacts[0], {
          handle: "(555) 555-0142",
          name: "Alex",
          mode: "reply",
          instructions: null,
        });

        // A note-to-self text: its sent row and received copies (same second)
        // reach the agent once.
        const bookedAt = Date.now();
        const booking = {
          chatGuid: SELF_CHAT,
          from: SELF,
          text: "Book a table",
          sentAtMs: bookedAt,
        };
        fake.receive({ ...booking, isFromMe: true });
        fake.receive(booking);
        fake.receive(booking);
        yield* settle;
        assert.strictEqual(dispatched.length, 1);
        const turn = dispatched[0]!;
        assert.strictEqual(turn.type, "thread.turn.start");
        if (turn.type !== "thread.turn.start") return;
        assert.strictEqual(turn.threadId, assistant.threadId);
        assert.include(turn.message.text, "> Book a table");
        assert.include(turn.message.text, "note-to-self");
        assert.include(turn.message.text, "> Never agree to payments.");

        // The agent's reply is signed, and its echo never comes back as a new text.
        const reply = yield* messages.sendText({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: "self",
          text: "Booked for 7.",
        });
        assert.strictEqual(reply.to, "the user");
        // Replies go to the user's own email: on their phone that is one
        // incoming bubble that notifies, in the note-to-self chat, no echo.
        assert.deepStrictEqual(fake.sent.at(-1), {
          chatGuid: SELF_EMAIL_CHAT,
          handle: SELF_EMAIL,
          text: "[Assistant] Booked for 7.",
        });
        fake.receive({ chatGuid: SELF_CHAT, from: SELF, text: "[Assistant] Booked for 7." });
        // The reply's own sent row in the email chat is the agent's, not the user's.
        fake.receive({
          chatGuid: SELF_EMAIL_CHAT,
          from: SELF_EMAIL,
          text: "[Assistant] Booked for 7.",
          isFromMe: true,
        });
        // Signed with the agent's name but never recorded as sent (as after a
        // restart): still the agent's own words, never heard as new.
        fake.receive({ chatGuid: SELF_CHAT, from: SELF, text: "[Assistant] Done earlier." });
        // An authorized contact is heard; a stranger is not.
        fake.receive({ chatGuid: FRIEND_CHAT, from: FRIEND, text: "Are we still on?" });
        fake.receive({ chatGuid: "any;-;+15555550199", from: "+15555550199", text: "hi" });
        yield* settle;
        assert.strictEqual(dispatched.length, 2);
        const contactTurn = dispatched[1]!;
        if (contactTurn.type !== "thread.turn.start") return;
        assert.include(contactTurn.message.text, "Alex (+15555550142)");
        assert.include(contactTurn.message.text, "not by the user");
        // Someone else's words: marked as another sender, never as the user.
        assert.strictEqual(contactTurn.message.senderThreadTitle, "Alex · Messages");
        assert.strictEqual(turn.message.senderThreadId, undefined);
        assert.strictEqual(turn.message.inputOrigin, undefined);

        yield* messages.sendText({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: FRIEND_CHAT,
          text: "Yes, see you at 7.",
        });
        assert.deepStrictEqual(fake.sent.at(-1), {
          chatGuid: FRIEND_CHAT,
          // The address as Messages stores it, not as the user typed it.
          handle: FRIEND,
          text: "Yes, see you at 7.",
        });
        const refused = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: "+15555550199",
            text: "hello",
          }),
        );
        assert.include(refused.detail, "isn't someone the user authorized");
        const listenOnly = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: "+15555550177",
            text: "hello",
          }),
        );
        assert.include(listenOnly.detail, "listen only");

        const history = yield* messages.readTexts({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: "self",
          limit: 10,
        });
        assert.deepStrictEqual(
          history.map((line) => [line.from, line.text]),
          [
            ["the user", "Book a table"],
            ["you (this agent)", "Booked for 7."],
            ["you (this agent)", "Done earlier."],
          ],
        );

        // Recent conversations come named from Contacts, without the note-to-self chat.
        const recentChats = yield* messages.conversations();
        assert.deepStrictEqual(
          recentChats.conversations.map((c) => [c.handle, c.name]),
          [[FRIEND, "Alex Rivera"]],
        );
        const directory = yield* messages.conversations("Sam Lee");
        assert.deepStrictEqual(
          directory.conversations.map((c) => [c.handle, c.name, c.lastAt]),
          [["+15555550177", "Sam Lee", null]],
        );
        // The live view shows what was heard and sent, newest first.
        const live = yield* messages.overview;
        assert.deepStrictEqual(
          live.activity?.slice(0, 3).map((entry) => [entry.kind, entry.who]),
          [
            ["sent", "Alex"],
            ["heard", "Alex"],
            ["sent", "you"],
          ],
        );
        assert.isTrue(live.hasNoteToSelfChat);
        const tested = yield* messages.sendTest(assistant.vmAgentId);
        assert.strictEqual(
          fake.sent.at(-1)?.text,
          "[Assistant] Messages is connected. Text me here any time.",
        );
        assert.strictEqual(tested.activity?.[0]?.who, "you");

        // Searching reads only the agent's own chats, with context around each match.
        const found = yield* messages.searchTexts({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          query: "table",
          person: null,
          since: null,
          until: null,
          limit: 10,
          context: 2,
        });
        assert.deepStrictEqual(
          found.excerpts.map((excerpt) => [
            excerpt.chat,
            excerpt.lines.map((line) => [line.from, line.text, line.match]),
          ]),
          [
            [
              "note to self (the user)",
              [
                ["the user", "Book a table", true],
                ["you (this agent)", "Booked for 7.", false],
                ["you (this agent)", "Done earlier.", false],
              ],
            ],
          ],
        );
        const fromAlex = yield* messages.searchTexts({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          query: "",
          person: "alex",
          since: null,
          until: null,
          limit: 10,
          context: 0,
        });
        assert.deepStrictEqual(
          fromAlex.excerpts.flatMap((excerpt) => excerpt.lines.map((line) => line.text)),
          ["Are we still on?"],
        );
        const stranger = yield* Effect.flip(
          messages.searchTexts({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            query: "hi",
            person: "+15555550199",
            since: null,
            until: null,
            limit: 10,
            context: 0,
          }),
        );
        assert.include(stranger.detail, "isn't someone this agent may read");

        // One person and the note-to-self chat each belong to one agent.
        // Several agents can text with the user; a text that starts with one's
        // name goes to that one, without the name.
        yield* messages.setAgent({
          vmAgentId: helper.vmAgentId,
          enabled: true,
          noteToSelf: true,
          contacts: [],
        });
        fake.receive({ chatGuid: SELF_CHAT, from: SELF, text: "Helper, check my inbox" });
        fake.receive({ chatGuid: SELF_CHAT, from: SELF, text: "What's on today?" });
        yield* settle;
        const [toHelper, toDefault] = dispatched.slice(-2);
        if (toHelper?.type !== "thread.turn.start" || toDefault?.type !== "thread.turn.start") {
          throw new Error("expected two turn starts");
        }
        assert.strictEqual(toHelper.threadId, helper.threadId);
        assert.include(toHelper.message.text, "> check my inbox");
        assert.strictEqual(toDefault.threadId, assistant.threadId);

        // Texts the user sends to the agents' inbox address reach them too: the
        // Mac keeps the user's sent copy, so there is no echo to filter.
        const INBOX = "agents@example.com";
        const INBOX_CHAT = `any;-;${INBOX}`;
        yield* messages.setInbox(INBOX);
        fake.receive({
          chatGuid: INBOX_CHAT,
          from: INBOX,
          text: "Helper: draft a reply",
          isFromMe: true,
        });
        fake.receive({ chatGuid: INBOX_CHAT, from: INBOX, text: "not the user", isFromMe: false });
        yield* settle;
        const fromInbox = dispatched.at(-1);
        if (fromInbox?.type !== "thread.turn.start") throw new Error("expected a turn start");
        assert.strictEqual(fromInbox.threadId, helper.threadId);
        assert.include(fromInbox.message.text, "agents' address");
        assert.include(fromInbox.message.text, 'textChatId "self"');
        assert.strictEqual(dispatched.filter((c) => c.type === "thread.turn.start").length, 5);
        const ownInbox = yield* Effect.flip(messages.setInbox(SELF));
        assert.include(ownInbox.message, "one of your own addresses");

        const contactTaken = yield* Effect.flip(
          messages.setAgent({
            vmAgentId: helper.vmAgentId,
            enabled: true,
            noteToSelf: false,
            contacts: [{ handle: FRIEND, name: null, mode: "reply", instructions: null }],
          }),
        );
        assert.include(contactTaken.message, "already texts Assistant");

        // An unnamed email contact conflict must not echo the raw email address in errors.
        const emailHandle = "teammate@example.com";
        yield* messages.setAgent({
          vmAgentId: assistant.vmAgentId,
          enabled: true,
          noteToSelf: true,
          contacts: [
            { handle: FRIEND, name: "Friend", mode: "reply", instructions: null },
            { handle: emailHandle, name: null, mode: "reply", instructions: null },
          ],
        });
        const emailTaken = yield* Effect.flip(
          messages.setAgent({
            vmAgentId: helper.vmAgentId,
            enabled: true,
            noteToSelf: false,
            contacts: [{ handle: emailHandle, name: null, mode: "reply", instructions: null }],
          }),
        );
        assert.equal(emailTaken._tag, "VmAgentMessagesError");
        if (emailTaken._tag !== "VmAgentMessagesError") {
          assert.fail("Expected VmAgentMessagesError");
        }
        assert.include(emailTaken.message, "already texts Assistant");
        assert.notInclude(emailTaken.message, emailHandle);
        assert.notInclude(emailTaken.detail, emailHandle);

        // Disconnected: it stops listening and refuses to send.
        yield* messages.connect(false);
        assert.isFalse(fake.listening());
        const off = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: "self",
            text: "hi",
          }),
        );
        assert.include(off.detail, "Messages isn't connected");
      }).pipe(Effect.provide(makeLayer(fake.host, dispatched)));
    }),
  );
  it.effect("texts files from the agent's folder and never hears them back", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const dispatched: Array<OrchestrationCommand> = [];
      const screenshot = NodePath.join(FILES_ROOT, "Screenshot.png");
      NodeFS.writeFileSync(screenshot, "not really a png");
      const outside = NodePath.join(STAGING_DIR, "..", "elsewhere-secret.png");
      NodeFS.writeFileSync(outside, "private");
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        yield* messages.setAgent({
          vmAgentId: assistant.vmAgentId,
          enabled: true,
          noteToSelf: true,
          contacts: [{ handle: FRIEND, name: "Alex", mode: "reply", instructions: null }],
        });
        yield* messages.connect(true);

        // A caption and a screenshot to a contact: the words, then the file.
        const sent = yield* messages.sendText({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: FRIEND,
          text: "Look at this",
          attachments: [screenshot],
        });
        assert.deepStrictEqual(sent, { to: "Alex", filesSent: 1, filesSending: 0 });
        assert.strictEqual(fake.sent.at(-1)?.text, "Look at this");
        const file = fake.sentFiles.at(-1)!;
        assert.strictEqual(file.chatGuid, FRIEND_CHAT);
        // A copy under a name of its own, in Messages' staging folder.
        assert.match(file.name, /^Screenshot-[0-9a-f]{6}\.png$/);
        assert.isTrue(file.path.startsWith(STAGING_DIR));
        assert.strictEqual(NodeFS.readFileSync(file.path, "utf8"), "not really a png");

        // A file alone to the user: its sent row in the note-to-self chats is
        // the agent's, not a new text from the user.
        yield* messages.sendText({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: "self",
          text: "",
          attachments: [screenshot],
        });
        const selfFile = fake.sentFiles.at(-1)!;
        assert.strictEqual(selfFile.chatGuid, SELF_EMAIL_CHAT);
        fake.receive({
          chatGuid: SELF_EMAIL_CHAT,
          from: SELF_EMAIL,
          text: "\ufffc",
          isFromMe: true,
          attachments: [`/Users/someone/Library/Messages/Attachments/ab/12/X/${selfFile.name}`],
        });
        // The user's own screenshot, even one named the same, is heard.
        fake.receive({
          chatGuid: SELF_CHAT,
          from: SELF,
          text: "\ufffc",
          isFromMe: true,
          attachments: ["/Users/someone/Library/Messages/Attachments/cd/34/Y/Screenshot.png"],
        });
        yield* settle;
        assert.strictEqual(dispatched.length, 1);
        const turn = dispatched[0]!;
        if (turn.type !== "thread.turn.start") return;
        assert.include(turn.message.text, "Attachments/cd/34/Y/Screenshot.png");

        const history = yield* messages.readTexts({
          vmAgentId: assistant.vmAgentId,
          agentName: assistant.name,
          target: "self",
          limit: 10,
        });
        assert.deepStrictEqual(
          history.map((line) => line.from),
          ["you (this agent)", "the user"],
        );

        // Refused before anything goes out.
        const sentBefore = fake.sent.length;
        const outsideRefused = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: FRIEND,
            text: "and this",
            attachments: [screenshot, outside],
          }),
        );
        assert.include(outsideRefused.detail, "outside the folders");
        const missing = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: FRIEND,
            text: "",
            attachments: [NodePath.join(FILES_ROOT, "gone.png")],
          }),
        );
        assert.include(missing.detail, "There's no file at");
        const wrongType = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: FRIEND,
            text: "",
            attachments: [NodePath.join(FILES_ROOT, "notes.txt")],
          }),
        );
        assert.include(wrongType.detail, "isn't a file type");
        const relative = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: FRIEND,
            text: "",
            attachments: ["Screenshot.png"],
          }),
        );
        assert.include(relative.detail, "absolute path");
        assert.strictEqual(fake.sent.length, sentBefore);
        assert.strictEqual(fake.sentFiles.length, 2);

        // Every bubble counts toward the chat's limit, all or none.
        const tooMany = yield* Effect.flip(
          messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: FRIEND,
            text: "lots",
            attachments: Array.from({ length: 10 }, () => screenshot),
          }),
        );
        assert.include(tooMany.detail, "too many texts");
        assert.strictEqual(fake.sentFiles.length, 2);
      }).pipe(Effect.provide(makeLayer(fake.host, dispatched)));
    }),
  );

  it.effect("passes a burst of texts on as one turn and holds back a flood", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const dispatched: Array<OrchestrationCommand> = [];
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        yield* messages.setAgent({
          vmAgentId: assistant.vmAgentId,
          enabled: true,
          noteToSelf: true,
          contacts: [{ handle: FRIEND, name: "Alex", mode: "reply", instructions: null }],
        });
        yield* messages.connect(true);
        const burst = (from: number, count: number) => {
          for (let index = from; index < from + count; index += 1) {
            fake.receive({ chatGuid: FRIEND_CHAT, from: FRIEND, text: `Line ${index}` });
          }
        };

        // Texts close together are one message; nothing goes before the chat is quiet.
        burst(1, 12);
        yield* read;
        assert.strictEqual(dispatched.length, 0);
        yield* settle;
        assert.strictEqual(dispatched.length, 1);
        const turn = dispatched[0]!;
        if (turn.type !== "thread.turn.start") return;
        assert.include(turn.message.text, "10 texts to the user from Alex");
        assert.include(turn.message.text, "> Line 1\n");
        assert.include(turn.message.text, "> Line 10\n");
        assert.notInclude(turn.message.text, "Line 11");
        assert.include(turn.message.text, "2 more texts came in the same burst");
        assert.include(turn.message.text, "not by the user");
        assert.strictEqual(turn.message.senderThreadTitle, "Alex · Messages");

        // Past the chat's limit, the rest are held back, and the live view says so once.
        burst(13, 12);
        yield* settle;
        assert.strictEqual(dispatched.length, 2);
        const next = dispatched[1]!;
        if (next.type !== "thread.turn.start") return;
        assert.include(next.message.text, "8 texts to the user from Alex");
        assert.include(next.message.text, "> Line 20\n");
        assert.notInclude(next.message.text, "Line 21");
        const live = yield* messages.overview;
        const held = live.activity?.filter((entry) => entry.kind === "held") ?? [];
        assert.deepStrictEqual(
          held.map((entry) => entry.preview),
          [
            "Too many texts from this chat; the rest of the next 5 minutes are not passed on",
            "2 more texts in the same burst, not passed on",
          ],
        );
      }).pipe(Effect.provide(makeLayer(fake.host, dispatched)));
    }),
  );

  it.effect(
    "supports authorized group chats end-to-end (receive, correlate, list, read, send) and persists contacts approval mode",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.now());
        yield* runMigrations();
        const fake = makeFakeHost();
        const OTHER = "+15555550177";
        const UNKNOWN = "+15555550188";
        const GROUP_CHAT = "any;+;chat-trip";
        const UNAUTH_GROUP = "any;+;chat-private";
        fake.groupChatsList.push(
          {
            guid: GROUP_CHAT,
            style: 43,
            identifier: "chat-trip",
            service: "iMessage",
            lastDate: 5,
            displayName: "Weekend Trip",
            participants: [FRIEND, OTHER, UNKNOWN],
          },
          {
            guid: UNAUTH_GROUP,
            style: 43,
            identifier: "chat-private",
            service: "iMessage",
            lastDate: 4,
            displayName: "Secret Group",
            participants: [OTHER, UNKNOWN],
          },
        );
        const dispatched: Array<OrchestrationCommand> = [];
        yield* Effect.gen(function* () {
          const messages = yield* AgentMessages;
          yield* messages.setAgent({
            vmAgentId: assistant.vmAgentId,
            enabled: true,
            noteToSelf: true,
            contacts: [
              {
                handle: FRIEND,
                name: "Alex",
                mode: "reply",
                allowGroupChats: true,
                instructions: null,
              },
            ],
          });
          yield* messages.connect(true);

          // Contacts approval mode defaults to full-access-auto and persists updates.
          const modeBefore = yield* messages.contactsApprovalMode;
          assert.strictEqual(modeBefore, "full-access-auto");
          const updatedOverview = yield* messages.setContactsApprovalMode("always-ask");
          assert.strictEqual(updatedOverview.bridge.contactsApprovalMode, "always-ask");
          assert.strictEqual(yield* messages.contactsApprovalMode, "always-ask");

          // Other participants in the authorized group chat are correlated and delivered.
          fake.receive({
            chatGuid: GROUP_CHAT,
            chatStyle: 43,
            chatName: "Weekend Trip",
            chatParticipants: [FRIEND, OTHER, UNKNOWN],
            from: OTHER,
            text: "Can we leave Friday at 5?",
          });
          fake.receive({
            chatGuid: GROUP_CHAT,
            chatStyle: 43,
            chatName: "Weekend Trip",
            chatParticipants: [FRIEND, OTHER, UNKNOWN],
            from: UNKNOWN,
            text: "Works for me!",
          });
          // Unauthorized group chat is never delivered.
          fake.receive({
            chatGuid: UNAUTH_GROUP,
            chatStyle: 43,
            chatName: "Secret Group",
            chatParticipants: [OTHER, UNKNOWN],
            from: OTHER,
            text: "Private message",
          });
          yield* settle;

          assert.strictEqual(dispatched.length, 1);
          const turn = dispatched[0]!;
          if (turn.type !== "thread.turn.start") return;
          assert.include(turn.message.text, "Weekend Trip");
          assert.include(turn.message.text, "Sam Lee");
          assert.include(turn.message.text, UNKNOWN);
          assert.include(turn.message.text, "Can we leave Friday at 5?");
          assert.include(turn.message.text, "Works for me!");
          assert.notInclude(turn.message.text, "Private message");

          // listChats exposes the authorized group chat (and never the unauthorized one).
          const listed = yield* messages.listChats(assistant.vmAgentId);
          const groupEntries = listed.filter((entry) => entry.isGroup);
          assert.strictEqual(groupEntries.length, 1);
          assert.strictEqual(groupEntries[0]?.chatId, GROUP_CHAT);
          assert.strictEqual(groupEntries[0]?.label, "Weekend Trip");
          assert.strictEqual(groupEntries[0]?.mode, "reply");

          // readTexts reads the group chat by name and attributes speakers.
          const history = yield* messages.readTexts({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: "Weekend Trip",
            limit: 10,
          });
          assert.strictEqual(history.length, 2);
          assert.include(history[0]?.from ?? "", "Sam Lee");
          assert.include(history[1]?.from ?? "", UNKNOWN);

          // sendText sends to the authorized group chat, reports unknown numbers, and refuses unauthorized ones.
          const sentResult = yield* messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: GROUP_CHAT,
            text: "Friday at 5 works!",
          });
          assert.include(sentResult.to, "Weekend Trip");
          assert.deepStrictEqual(sentResult.unknownParticipants, [UNKNOWN]);
          assert.strictEqual(fake.sent.at(-1)?.chatGuid, GROUP_CHAT);

          // A group chat whose participants are all known Contacts has no unknownParticipants nudge.
          const KNOWN_GROUP = "any;+;chat-known";
          fake.groupChatsList.push({
            guid: KNOWN_GROUP,
            style: 43,
            identifier: "chat-known",
            service: "iMessage",
            lastDate: 6,
            displayName: "Known Crew",
            participants: [FRIEND, OTHER],
          });
          const knownSent = yield* messages.sendText({
            vmAgentId: assistant.vmAgentId,
            agentName: assistant.name,
            target: KNOWN_GROUP,
            text: "See you soon!",
          });
          assert.isUndefined(knownSent.unknownParticipants);

          const refused = yield* Effect.flip(
            messages.sendText({
              vmAgentId: assistant.vmAgentId,
              agentName: assistant.name,
              target: UNAUTH_GROUP,
              text: "Hello?",
            }),
          );
          assert.include(refused.detail.toLowerCase(), "authorized");
          assert.include(refused.detail, "list_chats");
        }).pipe(Effect.provide(makeLayer(fake.host, dispatched)));
      }),
  );

  it.effect("queues a one-shot permission-change notice for edits that leave texting on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const nudges: Array<TurnStart> = [];
      const notice = () => peekMessagesPermissionNotice(assistant.threadId!);
      clearMessagesPermissionNotice(assistant.threadId!);
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        const save = (contact: Partial<VmAgentMessagesContact>, enabled = true) =>
          messages.setAgent({
            vmAgentId: assistant.vmAgentId,
            enabled,
            noteToSelf: true,
            contacts: [
              { handle: FRIEND, name: "Alex", mode: "listen", instructions: null, ...contact },
            ],
          });
        // Nothing front-loaded at startup before any edit in this session.
        assert.isNull(notice());

        // Turning Messages on is told at once, so no notice repeats it on the next turn.
        yield* save({}, false);
        yield* save({});
        assert.strictEqual(nudges.at(-1)?.message.messageId.startsWith("texting-enabled:"), true);
        assert.isNull(notice());
        nudges.length = 0;

        // Flipping mode to reply + enabling group chats queues one crisp delta.
        yield* save({ mode: "reply", allowGroupChats: true });
        assert.include(notice()!, "Alex (mode is now reply, group chats enabled)");
        assert.include(notice()!, "list_chats");
        // Consumed once: next turn carries zero tokens.
        consumeMessagesPermissionNotice(assistant.threadId!);
        assert.isNull(notice());

        // Toggling back to baseline before the agent's next turn cancels the notice completely.
        yield* save({});
        assert.include(notice()!, "mode is now listen");
        yield* save({ mode: "reply", allowGroupChats: true });
        assert.isNull(notice());

        // A notice still waiting is dropped when Messages goes off: the nudge says it all.
        yield* save({});
        assert.isNotNull(notice());
        assert.lengthOf(nudges, 0);
        yield* save({}, false);
        assert.isNull(notice());
        assert.lengthOf(nudges, 1);
      }).pipe(Effect.provide(makeLayer(fake.host, [], undefined, { nudges })));
    }),
  );

  it.effect("nudges a running agent once each time its texting is turned on or off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const nudges: Array<TurnStart> = [];
      const flipper = makeAgent("flipper", "Flipper");
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        const save = (enabled: boolean, contacts: ReadonlyArray<VmAgentMessagesContact>) =>
          messages.setAgent({ vmAgentId: flipper.vmAgentId, enabled, noteToSelf: false, contacts });
        const friend = { handle: FRIEND, name: null, mode: "reply" as const, instructions: null };
        const listened = { ...friend, handle: "sam@example.com", mode: "listen" as const };

        // Saving "off" for an agent that never had it changes nothing.
        yield* save(false, []);
        assert.lengthOf(nudges, 0);

        yield* save(true, [friend, listened]);
        assert.lengthOf(nudges, 1);
        const on = nudges[0]!;
        assert.strictEqual(on.threadId, flipper.threadId);
        assert.strictEqual(on.runtimeMode, "full-access");
        assert.strictEqual(on.interactionMode, "agent");
        assert.match(on.message.messageId, /^texting-enabled:flipper:[0-9a-f-]{36}$/);
        // App housekeeping: never the person's words, and never another chat's.
        assert.strictEqual(on.message.inputOrigin, "agent-loop");
        assert.isUndefined(on.message.senderThreadId);
        for (const words of [
          "turned on texting",
          "note-to-self chat is off",
          "You may text 1 person.",
          "You may read texts from 1 person but not text them.",
          "list_chats",
          "send_text",
          "Don't text anyone because of it.",
          "AGENT_STOP",
        ]) {
          assert.include(on.message.text, words);
        }
        // The chat shows this text, so it counts people and never prints an address.
        assert.notInclude(on.message.text, FRIEND);
        assert.notInclude(on.message.text, "sam@example.com");

        // The same settings again, then an edit to the people: texting never flipped.
        yield* save(true, [friend, listened]);
        yield* save(true, [friend]);
        assert.lengthOf(nudges, 1);

        yield* save(false, [friend]);
        yield* save(false, [friend]);
        assert.lengthOf(nudges, 2);
        assert.match(nudges[1]!.message.messageId, /^texting-disabled:flipper:/);
        assert.include(nudges[1]!.message.text, "turned off texting");
        assert.include(nudges[1]!.message.text, "will be refused");
        assert.isNull(peekMessagesPermissionNotice(flipper.threadId!));

        // On again is news again, under an id of its own.
        yield* save(true, [friend]);
        assert.lengthOf(nudges, 3);
        assert.notStrictEqual(nudges[2]!.commandId, on.commandId);
      }).pipe(
        Effect.provide(
          makeLayer(fake.host, [], undefined, { nudges, agents: () => [assistant, flipper] }),
        ),
      );
    }),
  );

  it.effect("never wakes a stopped agent to say its texting changed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const nudges: Array<TurnStart> = [];
      const stopped: VmAgent = { ...makeAgent("stopped", "Stopped"), status: "stopped" };
      const chatless: VmAgent = { ...makeAgent("chatless", "Chatless"), threadId: null };
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        const save = (agent: VmAgent, enabled: boolean) =>
          messages.setAgent({
            vmAgentId: agent.vmAgentId,
            enabled,
            noteToSelf: false,
            contacts: [],
          });
        yield* save(stopped, true);
        yield* save(chatless, true);
        assert.lengthOf(nudges, 0);
        // It hears on its next turn instead, unless texting is off again by then.
        assert.include(peekMessagesPermissionNotice(stopped.threadId!)!, "Messages enabled");
        yield* save(stopped, false);
        assert.isNull(peekMessagesPermissionNotice(stopped.threadId!));
        assert.lengthOf(nudges, 0);
      }).pipe(
        Effect.provide(
          makeLayer(fake.host, [], undefined, { nudges, agents: () => [stopped, chatless] }),
        ),
      );
    }),
  );

  it.effect("saves the setting when the nudge can't be sent, and tells the agent next turn", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      yield* runMigrations();
      const fake = makeFakeHost();
      const agent = makeAgent("unreachable", "Unreachable");
      const failures = [
        Effect.fail(
          new OrchestrationCommandInvariantError({
            commandType: "thread.turn.start",
            detail: "The chat was deleted.",
          }),
        ),
        Effect.die(new Error("engine stopped")),
      ];
      yield* Effect.gen(function* () {
        const messages = yield* AgentMessages;
        for (const enabled of [true, false]) {
          clearMessagesPermissionNotice(agent.threadId!);
          const saved = yield* messages.setAgent({
            vmAgentId: agent.vmAgentId,
            enabled,
            noteToSelf: false,
            contacts: [],
          });
          assert.strictEqual(
            saved.agents.find((entry) => entry.vmAgentId === agent.vmAgentId)?.enabled,
            enabled,
          );
          assert.include(
            peekMessagesPermissionNotice(agent.threadId!)!,
            enabled ? "Messages enabled" : "Messages is now turned off",
          );
        }
        assert.lengthOf(failures, 0);
        clearMessagesPermissionNotice(agent.threadId!);
      }).pipe(
        Effect.provide(
          makeLayer(fake.host, [], undefined, {
            agents: () => [agent],
            nudgeFailure: () => failures.shift()!,
          }),
        ),
      );
    }),
  );
});
