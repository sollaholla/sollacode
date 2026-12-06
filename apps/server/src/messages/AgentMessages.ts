/**
 * Messages for custom agents: the moment a text reaches this Mac, the agent
 * it belongs to hears it (a new turn in its main chat, or steered into the
 * turn it is running), and agents text back the people the user authorized.
 *
 * Settings live in `vm_agent_messages`; the routing rules are in
 * `messagesLogic.ts` and the Mac side in `MessagesHost.ts`.
 */
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { startInboundPump } from "./agentMessages/inboundPump.ts";
import { makeOutboundSend } from "./agentMessages/outboundSend.ts";
import { makeReadAndSearch } from "./agentMessages/readAndSearch.ts";
import { startRemoteBridgePoller } from "./agentMessages/remoteBridgeHandlers.ts";
import { makeAgentMessagesRuntime } from "./agentMessages/runtime.ts";
import { makeSettingsAndOverview } from "./agentMessages/settingsAndOverview.ts";
import { makeTargetsAndChats } from "./agentMessages/targetsAndChats.ts";
import type {
  AgentChatSummary,
  AgentMessagesFiles,
  AgentMessagesShape,
  AgentTextExcerpt,
  AgentTextLine,
  AgentTextSearchResult,
  SentText,
} from "./agentMessages/types.ts";
import { agentAttachmentRoots } from "./messagesAttachments.ts";
import { makeMacMessagesHost, type MessagesHost } from "./MessagesHost.ts";
import type { RemoteMessagesTransport } from "./RemoteMessagesBridge.ts";
import { makeRemoteMessagesClient } from "./remoteMessagesClient.ts";

export type {
  AgentChatSummary,
  AgentMessagesFiles,
  AgentMessagesShape,
  AgentTextExcerpt,
  AgentTextLine,
  AgentTextSearchResult,
  SentText,
};

export class AgentMessages extends Context.Service<AgentMessages, AgentMessagesShape>()(
  "t3/messages/AgentMessages",
) {}

export const makeAgentMessages = (
  host: MessagesHost,
  files: AgentMessagesFiles,
  remoteTransport?: RemoteMessagesTransport,
) =>
  Effect.gen(function* () {
    const rt = yield* makeAgentMessagesRuntime(host, files, remoteTransport);
    const { refreshListening } = yield* startInboundPump(rt);
    const targetsAndChats = makeTargetsAndChats(rt);
    const { sendText } = makeOutboundSend(rt, targetsAndChats.resolveTarget);
    const readAndSearch = makeReadAndSearch(rt, targetsAndChats.resolveTarget);
    const settingsAndOverview = makeSettingsAndOverview(rt, refreshListening, sendText);
    yield* startRemoteBridgePoller(rt, readAndSearch);

    return {
      searchTexts: readAndSearch.searchTexts,
      conversations: targetsAndChats.conversations,
      sendTest: settingsAndOverview.sendTest,
      overview: settingsAndOverview.overview,
      connect: settingsAndOverview.connect,
      setRules: settingsAndOverview.setRules,
      setInbox: settingsAndOverview.setInbox,
      setContactsApprovalMode: settingsAndOverview.setContactsApprovalMode,
      contactsApprovalMode: settingsAndOverview.contactsApprovalMode,
      invalidateContactNamesCache: rt.invalidateContactNamesCache,
      setAgent: settingsAndOverview.setAgent,
      setRemoteAgent: settingsAndOverview.setRemoteAgent,
      openPrivacySettings: settingsAndOverview.openPrivacySettings,
      sendText,
      readTexts: readAndSearch.readTexts,
      listChats: targetsAndChats.listChats,
    } satisfies AgentMessagesShape;
  });

export const layer = Layer.effect(
  AgentMessages,
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const config = yield* ServerConfig.ServerConfig;
    const relays = yield* RelayedEnvironments;
    const http = yield* HttpClient.HttpClient;
    return yield* makeAgentMessages(
      makeMacMessagesHost(platform),
      {
        roots: (agentThreadId) =>
          agentAttachmentRoots({ agentsWorkspaceDir: config.agentsWorkspaceDir, agentThreadId }),
      },
      { relays, request: makeRemoteMessagesClient(relays, http) },
    );
  }),
);
