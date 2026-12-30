import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";
import { VmAgentId } from "./vm.ts";

/**
 * Messages (iMessage, SMS, RCS) for custom agents, on a Mac host.
 *
 * Once the user connects Messages in Settings › Messages (Mac), each agent
 * they authorize hears the texts that reach this Mac the moment they arrive —
 * from the people assigned to it and, optionally, from the user's own
 * note-to-self chat — and texts back the people it may reply to. Everyone else
 * is ignored: their texts never reach any agent.
 */

/**
 * `reply`: the agent hears this person and may text them back as the user.
 * `listen`: the agent hears them but never texts them; it tells the user instead.
 */
export const VmAgentMessagesContactMode = Schema.Literals(["reply", "listen"]);
export type VmAgentMessagesContactMode = typeof VmAgentMessagesContactMode.Type;

/** Someone whose texts reach an agent. */
export const VmAgentMessagesContact = Schema.Struct({
  /** A phone number or Apple Account email, as typed. */
  handle: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  /** An explicit alias. Null uses the current Contacts name or the handle. */
  name: Schema.NullOr(Schema.String.check(Schema.isMaxLength(120))),
  /** Current macOS Contacts name, separate from an explicit alias. */
  resolvedName: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  /** All phone numbers/emails on the same unified macOS Contact, when more than one exists. */
  resolvedHandles: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxLength(200)))),
  mode: VmAgentMessagesContactMode,
  /**
   * When true, the agent also hears (and, when `mode` is `reply`, may respond
   * in) group chats that include this person, receiving texts from other
   * participants correlated against macOS Contacts.
   */
  allowGroupChats: Schema.optional(Schema.Boolean),
  /** How to handle this person, in the user's words ("my landlord; keep it formal"). */
  instructions: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type VmAgentMessagesContact = typeof VmAgentMessagesContact.Type;

/**
 * How agent contact-change recommendations (adding or updating a macOS Contact)
 * are gated:
 * - `full-access-auto`: agents running in Full Access apply changes immediately;
 *   other agents ask for user approval with personal fields blurred by default.
 * - `always-ask`: every contact add/update waits for user approval.
 * - `disabled`: agents cannot add or update contacts.
 */
export const ContactsChangeApprovalMode = Schema.Literals([
  "full-access-auto",
  "always-ask",
  "disabled",
]);
export type ContactsChangeApprovalMode = typeof ContactsChangeApprovalMode.Type;

export const VM_AGENT_MESSAGES_MAX_CONTACTS = 50;
export const MESSAGES_RULES_MAX_LENGTH = 4_000;

/** One agent's part of Messages: whether it is authorized, and for whom. */
export const VmAgentMessagesSettings = Schema.Struct({
  vmAgentId: VmAgentId,
  enabled: Schema.Boolean,
  /**
   * The user texts this agent: in their note-to-self chat, or at the agents'
   * inbox address. Several agents may; a text starting with an agent's name
   * goes to that agent, any other to the first of them.
   */
  noteToSelf: Schema.Boolean,
  contacts: Schema.Array(VmAgentMessagesContact).check(
    Schema.isMaxLength(VM_AGENT_MESSAGES_MAX_CONTACTS),
  ),
  updatedAt: Schema.NullOr(Schema.String),
});
export type VmAgentMessagesSettings = typeof VmAgentMessagesSettings.Type;

/** The host-wide switch and the rules every agent follows when it texts. */
export const MessagesBridgeSettings = Schema.Struct({
  /** Messages is connected: nothing is read or sent while this is off. */
  connected: Schema.Boolean,
  rules: Schema.String.check(Schema.isMaxLength(MESSAGES_RULES_MAX_LENGTH)),
  /**
   * An address that isn't the user's own (another Apple Account's email or
   * number) that the user texts to reach their agents. The Mac keeps the
   * user's sent copy of each, which the agents hear: no echo, no third party.
   * Null when the user talks to agents in their note-to-self chat only.
   */
  inboxAddress: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  /** How agent contact recommendations are approved; defaults to `full-access-auto`. */
  contactsApprovalMode: Schema.optional(ContactsChangeApprovalMode),
  updatedAt: Schema.NullOr(Schema.String),
});
export type MessagesBridgeSettings = typeof MessagesBridgeSettings.Type;

/**
 * What this host lets Solla do with Messages. `read` needs Full Disk Access
 * (the Messages history lives in a protected folder); `send` needs the
 * Automation permission to control Messages. `unknown` is a check not yet run.
 */
export const VmAgentMessagesAccess = Schema.Literals(["granted", "denied", "unknown"]);
export type VmAgentMessagesAccess = typeof VmAgentMessagesAccess.Type;

export const VmAgentMessagesHostStatus = Schema.Struct({
  /** Messages exists only on a Mac. */
  supported: Schema.Boolean,
  read: VmAgentMessagesAccess,
  send: VmAgentMessagesAccess,
  /** Automation/Contacts permission for writing macOS Contacts, when checked. */
  contacts: Schema.optional(VmAgentMessagesAccess),
  /** Plain-language detail of the last failure, if any. */
  detail: Schema.NullOr(Schema.String),
  /** Whether the watcher is currently listening for new texts. */
  listening: Schema.Boolean,
});
export type VmAgentMessagesHostStatus = typeof VmAgentMessagesHostStatus.Type;

/** One thing the bridge did lately, for the settings' live view. */
export const MessagesActivity = Schema.Struct({
  /** Monotonic per-server identifier so simultaneous texts have unique React keys. */
  id: Schema.optional(Schema.String),
  at: Schema.String,
  /**
   * `heard`: a text reached an agent. `sent`: an agent texted someone.
   * `held`: texts from a chat were not passed on, past its rate limit or a burst's size.
   */
  kind: Schema.Literals(["heard", "sent", "held"]),
  vmAgentId: VmAgentId,
  /** Who the text was from or to, as the user knows them ("you" for note-to-self). */
  who: Schema.String,
  /** The text, shortened. */
  preview: Schema.String,
});
export type MessagesActivity = typeof MessagesActivity.Type;

/**
 * Why a connected agent doesn't know yet that its texting was turned on or off.
 * `waiting`: its computer hasn't answered; the Mac keeps trying.
 * `outdated`: the Solla Code on its computer is too old to tell it.
 */
export const MessagesTextingNote = Schema.Literals(["waiting", "outdated"]);
export type MessagesTextingNote = typeof MessagesTextingNote.Type;

export const MessagesRemoteAgent = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  vmAgentId: VmAgentId,
  name: Schema.String,
  handle: Schema.String,
  enabled: Schema.Boolean,
  online: Schema.Boolean,
  address: Schema.optional(Schema.String),
  /** Set while the agent hasn't been told about its current `enabled`. */
  textingNote: Schema.optional(MessagesTextingNote),
  contacts: Schema.optional(
    Schema.Array(VmAgentMessagesContact).check(Schema.isMaxLength(VM_AGENT_MESSAGES_MAX_CONTACTS)),
  ),
});
export type MessagesRemoteAgent = typeof MessagesRemoteAgent.Type;

export const MessagesRemoteAgentSetInput = Schema.Struct({
  environmentId: EnvironmentId,
  vmAgentId: VmAgentId,
  enabled: Schema.Boolean,
  contacts: Schema.optional(
    Schema.Array(VmAgentMessagesContact).check(Schema.isMaxLength(VM_AGENT_MESSAGES_MAX_CONTACTS)),
  ),
});
export type MessagesRemoteAgentSetInput = typeof MessagesRemoteAgentSetInput.Type;

/** Everything the Messages (Mac) settings show. */
export const MessagesOverview = Schema.Struct({
  host: VmAgentMessagesHostStatus,
  bridge: MessagesBridgeSettings,
  /** Every agent that has Messages settings, authorized or not. */
  agents: Schema.Array(VmAgentMessagesSettings),
  remoteAgents: Schema.optional(Schema.Array(MessagesRemoteAgent)),
  /** Newest first; absent from older servers. */
  activity: Schema.optional(Schema.Array(MessagesActivity)),
  /** Whether this Mac has a note-to-self chat to talk to an agent in. */
  hasNoteToSelfChat: Schema.optional(Schema.Boolean),
});
export type MessagesOverview = typeof MessagesOverview.Type;

/**
 * Connects (checking both permissions, which shows macOS's prompt to control
 * Messages the first time) or disconnects Messages on this host.
 */
export const MessagesConnectInput = Schema.Struct({ connected: Schema.Boolean });
export type MessagesConnectInput = Schema.Codec.Encoded<typeof MessagesConnectInput>;

/** Which Privacy & Security page to open on the Mac that runs Messages. */
export const MessagesPrivacyPane = Schema.Literals(["full-disk-access", "automation", "contacts"]);
export type MessagesPrivacyPane = typeof MessagesPrivacyPane.Type;
export const MessagesOpenPrivacySettingsInput = Schema.Struct({ pane: MessagesPrivacyPane });
export type MessagesOpenPrivacySettingsInput = Schema.Codec.Encoded<
  typeof MessagesOpenPrivacySettingsInput
>;

/** Sets how agent contact add/update recommendations are approved on this Mac. */
export const MessagesContactsApprovalModeSetInput = Schema.Struct({
  mode: ContactsChangeApprovalMode,
});
export type MessagesContactsApprovalModeSetInput = Schema.Codec.Encoded<
  typeof MessagesContactsApprovalModeSetInput
>;

/** Sets (or, with null, clears) the address the user texts to reach their agents. */
export const MessagesInboxSetInput = Schema.Struct({
  inboxAddress: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
});
export type MessagesInboxSetInput = Schema.Codec.Encoded<typeof MessagesInboxSetInput>;

export const MessagesRulesSetInput = Schema.Struct({
  rules: Schema.String.check(Schema.isMaxLength(MESSAGES_RULES_MAX_LENGTH)),
});
export type MessagesRulesSetInput = Schema.Codec.Encoded<typeof MessagesRulesSetInput>;

export const VmAgentMessagesSetInput = Schema.Struct({
  vmAgentId: VmAgentId,
  enabled: Schema.Boolean,
  noteToSelf: Schema.Boolean,
  contacts: Schema.Array(VmAgentMessagesContact).check(
    Schema.isMaxLength(VM_AGENT_MESSAGES_MAX_CONTACTS),
  ),
});
export type VmAgentMessagesSetInput = Schema.Codec.Encoded<typeof VmAgentMessagesSetInput>;

export class VmAgentMessagesError extends Schema.TaggedErrorClass<VmAgentMessagesError>()(
  "VmAgentMessagesError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/** Someone the user texts with, offered when adding people to an agent. */
export const MessagesConversation = Schema.Struct({
  handle: Schema.String,
  /** All phone numbers/emails on the same unified macOS Contact, when more than one exists. */
  handles: Schema.optional(Schema.Array(Schema.String)),
  /** From the user's Contacts, when they are in it. */
  name: Schema.NullOr(Schema.String),
  service: Schema.NullOr(Schema.String),
  lastAt: Schema.NullOr(Schema.String),
  /** Number of group chats on this Mac that include this person. */
  groupChatCount: Schema.optional(Schema.Number),
});
export type MessagesConversation = typeof MessagesConversation.Type;

export const MessagesConversationsInput = Schema.Struct({
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  refreshContacts: Schema.optional(Schema.Boolean),
});

export const MessagesConversationsResult = Schema.Struct({
  conversations: Schema.Array(MessagesConversation),
});
export type MessagesConversationsResult = typeof MessagesConversationsResult.Type;

/** Texts the user's note-to-self chat from an agent, to try the whole loop. */
export const MessagesSendTestInput = Schema.Struct({ vmAgentId: VmAgentId });
export type MessagesSendTestInput = Schema.Codec.Encoded<typeof MessagesSendTestInput>;
