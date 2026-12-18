import type {
  MessagesOverview,
  MessagesRemoteAgent,
  VmAgent,
  VmAgentMessagesContact,
  VmAgentMessagesSettings,
} from "@t3tools/contracts";
import { VM_AGENT_MESSAGES_MAX_CONTACTS } from "@t3tools/contracts";
import { CheckIcon, PlusIcon, SendIcon, UserRoundIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { webAgentMessagesController } from "../../../state/agentMessagesStore";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import { AgentGlyph } from "../../agents/AgentGlyph";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { ContactEditor, ContactRow, PeoplePicker } from "./MessagesContactControls";
import { failureText, type MessagesCommands } from "./messagesSettingsTypes";

export function ConnectedAgentsSection(props: {
  readonly agents: ReadonlyArray<MessagesRemoteAgent>;
  readonly commands: MessagesCommands;
  readonly onChange: (
    agent: MessagesRemoteAgent,
    enabled: boolean,
    contacts?: ReadonlyArray<VmAgentMessagesContact>,
  ) => Promise<void>;
}) {
  return (
    <SettingsSection id="messages-connected-agents" title="Connected agents">
      {props.agents.length === 0 ? (
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          Add a computer in Connections and turn on Share connected computers to use its agents
          here.
        </p>
      ) : (
        props.agents.map((agent) => (
          <ConnectedAgent
            key={JSON.stringify([agent.environmentId, agent.vmAgentId])}
            agent={agent}
            commands={props.commands}
            onChange={props.onChange}
          />
        ))
      )}
    </SettingsSection>
  );
}

function ConnectedAgent(props: {
  readonly agent: MessagesRemoteAgent;
  readonly commands: MessagesCommands;
  readonly onChange: (
    agent: MessagesRemoteAgent,
    enabled: boolean,
    contacts?: ReadonlyArray<VmAgentMessagesContact>,
  ) => Promise<void>;
}) {
  const { agent } = props;
  const contacts = agent.contacts ?? [];
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<VmAgentMessagesContact | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const save = (enabled: boolean, next?: ReadonlyArray<VmAgentMessagesContact>) => {
    setSaving(true);
    void props.onChange(agent, enabled, next).finally(() => {
      if (mountedRef.current) setSaving(false);
    });
  };
  const replace = (handle: string, next: VmAgentMessagesContact | null) =>
    save(
      true,
      contacts.flatMap((contact) =>
        contact.handle === handle ? (next === null ? [] : [next]) : [contact],
      ),
    );
  return (
    <div>
      <SettingsRow
        title={agent.name}
        description={
          <>
            <RedactedInlineText
              text={agent.environmentLabel}
              ariaLabel="Reveal computer address"
              revealTooltip="Reveal address"
              hideTooltip="Hide address"
            />
            {agent.online ? null : " · Offline"}
            {agent.enabled && agent.address ? (
              <>
                {" "}
                · For note to self, start with <code>{agent.address}</code>
              </>
            ) : null}
          </>
        }
        control={
          <Switch
            aria-label={`${agent.name} can use Messages`}
            checked={agent.enabled}
            disabled={saving || (!agent.online && !agent.enabled)}
            onCheckedChange={(enabled) => save(enabled)}
          />
        }
      />
      {agent.enabled ? (
        <fieldset
          disabled={saving}
          className="mx-3 mb-3 rounded-xl border border-[var(--line)] px-3 py-2 sm:mx-4"
        >
          {contacts.length > 0 ? (
            <ul aria-label={`People ${agent.name} hears`}>
              {contacts.map((contact) => (
                <ContactRow
                  key={contact.handle}
                  contact={contact}
                  onMode={(mode) => replace(contact.handle, { ...contact, mode })}
                  onEdit={() => setEditing(contact)}
                  onRemove={() => replace(contact.handle, null)}
                />
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={contacts.length >= VM_AGENT_MESSAGES_MAX_CONTACTS}
              onClick={() => setPicking(true)}
            >
              <PlusIcon /> Add people
            </Button>
            {contacts.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                Choose who can text {agent.name} directly.
              </span>
            ) : null}
          </div>
        </fieldset>
      ) : null}
      {picking ? (
        <PeoplePicker
          commands={props.commands}
          agentName={agent.name}
          already={contacts}
          onClose={() => setPicking(false)}
          onAdd={(added) => {
            setPicking(false);
            save(true, [...contacts, ...added]);
          }}
        />
      ) : null}
      {editing !== null ? (
        <ContactEditor
          contact={editing}
          agentName={agent.name}
          canAllowGroups={false}
          onClose={() => setEditing(null)}
          onSave={(next) => {
            setEditing(null);
            replace(editing.handle, next);
          }}
        />
      ) : null}
    </div>
  );
}

export function AgentsSection(props: {
  readonly commands: MessagesCommands;
  readonly agents: ReadonlyArray<VmAgent> | null;
  readonly overview: MessagesOverview;
  readonly persistAgent: (input: {
    vmAgentId: VmAgent["vmAgentId"];
    enabled: boolean;
    noteToSelf: boolean;
    contacts: ReadonlyArray<VmAgentMessagesContact>;
  }) => Promise<boolean>;
  readonly onError: (error: string | null) => void;
}) {
  const { agents, overview } = props;
  if (agents === null || agents.length === 0) return null;
  if (!overview.agents.some((settings) => settings.enabled)) return null;
  const settingsFor = (agent: VmAgent) =>
    overview.agents.find((settings) => settings.vmAgentId === agent.vmAgentId) ?? null;
  const selfOwner = overview.agents.find((settings) => settings.enabled && settings.noteToSelf);
  const enabled = agents.filter((agent) => settingsFor(agent)?.enabled);
  const others = agents.filter((agent) => !settingsFor(agent)?.enabled);
  return (
    <section aria-labelledby="messages-agents" className="flex flex-col gap-3">
      <h2
        id="messages-agents"
        className="px-1 text-[15px] font-semibold tracking-[-0.02em] text-foreground"
      >
        Agents
      </h2>
      {enabled.map((agent) => (
        <AgentCard
          key={agent.vmAgentId}
          commands={props.commands}
          agent={agent}
          settings={settingsFor(agent)!}
          hasNoteToSelfChat={overview.hasNoteToSelfChat ?? true}
          noteToSelfHeldBySpark={overview.noteToSelfHeldBySpark === true}
          noteToSelfTakenBy={
            selfOwner !== undefined && selfOwner.vmAgentId !== agent.vmAgentId
              ? (agents.find((a) => a.vmAgentId === selfOwner.vmAgentId)?.name ?? "Another agent")
              : null
          }
          canSend={overview.bridge.connected && overview.host.send === "granted"}
          persistAgent={props.persistAgent}
          onError={props.onError}
        />
      ))}
      {/* With no agent yet, the setup's "Choose an agent" step offers them. */}
      {others.length > 0 && enabled.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4">
          <span className="text-[13px] text-muted-foreground">Add another agent:</span>
          {others.map((agent) => (
            <Button
              key={agent.vmAgentId}
              size="sm"
              variant="outline"
              onClick={() =>
                void props.persistAgent({
                  vmAgentId: agent.vmAgentId,
                  enabled: true,
                  noteToSelf: selfOwner === undefined,
                  contacts: settingsFor(agent)?.contacts ?? [],
                })
              }
            >
              <AgentGlyph
                agentId={agent.vmAgentId}
                avatarColor={agent.avatarColor}
                online={agent.status === "running"}
                className="size-4"
              />
              {agent.name}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function AgentCard(props: {
  readonly commands: MessagesCommands;
  readonly agent: VmAgent;
  readonly settings: VmAgentMessagesSettings;
  readonly hasNoteToSelfChat: boolean;
  /** Spark, the iPhone app, has the note-to-self chat while it gets notifications. */
  readonly noteToSelfHeldBySpark: boolean;
  readonly noteToSelfTakenBy: string | null;
  readonly canSend: boolean;
  readonly persistAgent: (input: {
    vmAgentId: VmAgent["vmAgentId"];
    enabled: boolean;
    noteToSelf: boolean;
    contacts: ReadonlyArray<VmAgentMessagesContact>;
  }) => Promise<boolean>;
  readonly onError: (error: string | null) => void;
}) {
  const { agent, settings } = props;
  const sendTest = useAtomCommand(vmAgentEnvironment.messagesSendTest, { reportFailure: false });
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<VmAgentMessagesContact | null>(null);
  const [testing, setTesting] = useState<"idle" | "sending" | "sent">("idle");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const save = (
    patch: Partial<Pick<VmAgentMessagesSettings, "enabled" | "noteToSelf" | "contacts">>,
  ) =>
    props.persistAgent({
      vmAgentId: agent.vmAgentId,
      enabled: patch.enabled ?? settings.enabled,
      noteToSelf: patch.noteToSelf ?? settings.noteToSelf,
      contacts: patch.contacts ?? settings.contacts,
    });

  const replaceContact = (handle: string, next: VmAgentMessagesContact | null) =>
    void save({
      contacts: settings.contacts.flatMap((contact) =>
        contact.handle === handle ? (next === null ? [] : [next]) : [contact],
      ),
    });

  const test = async () => {
    const startEpoch = webAgentMessagesController.getEpoch();
    setTesting("sending");
    props.onError(null);
    const result = await sendTest({
      environmentId: props.commands.environmentId,
      input: { vmAgentId: agent.vmAgentId },
    });
    if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) return;
    if (result._tag === "Success") {
      props.commands.setOverview(result.value);
      setTesting("sent");
    } else {
      setTesting("idle");
      props.onError(failureText(result.cause, "Couldn't send the test text."));
    }
  };

  return (
    <article
      aria-label={agent.name}
      className="rounded-2xl border border-[var(--line)] bg-[var(--card)]"
    >
      <header className="flex items-center gap-3 px-4 pt-4">
        <AgentGlyph
          agentId={agent.vmAgentId}
          avatarColor={agent.avatarColor}
          online={agent.status === "running"}
          className="size-9"
        />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15px] font-semibold text-foreground">{agent.name}</h3>
          <p className="truncate text-xs text-muted-foreground">
            {agent.status === "running"
              ? "Hears texts as they arrive"
              : "Stopped: texts wait until you start it"}
          </p>
        </div>
        <Switch
          aria-label={`${agent.name} can use Messages`}
          checked
          onCheckedChange={(checked) => {
            if (!checked) void save({ enabled: false });
          }}
        />
      </header>

      <div className="flex flex-col gap-2 px-4 pt-4 pb-4">
        <div className="flex items-center gap-3 rounded-xl bg-foreground/[0.04] px-3 py-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--gold-tint-strong)] text-amber-800 dark:text-[var(--gold-500)]">
            <UserRoundIcon className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">Note to self</p>
            <p className="text-xs text-muted-foreground">
              {props.noteToSelfHeldBySpark
                ? `Off while Spark is on your iPhone: ${agent.name} texts you there instead. Remove the phone in Settings › Spark to use this again.`
                : props.noteToSelfTakenBy !== null
                  ? `${props.noteToSelfTakenBy} answers your note-to-self chat.`
                  : props.hasNoteToSelfChat
                    ? `Text yourself in Messages to talk to ${agent.name}.`
                    : `Text yourself once in Messages to start the chat, then talk to ${agent.name} there.`}
            </p>
          </div>
          {settings.noteToSelf && props.canSend && !props.noteToSelfHeldBySpark ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={testing === "sending"}
              onClick={() => void test()}
            >
              {testing === "sent" ? <CheckIcon /> : <SendIcon />}
              <span className="max-sm:sr-only">
                {testing === "sending" ? "Sending…" : testing === "sent" ? "Sent" : "Send test"}
              </span>
            </Button>
          ) : null}
          <Switch
            aria-label="Note to self"
            checked={settings.noteToSelf && !props.noteToSelfHeldBySpark}
            disabled={
              props.noteToSelfHeldBySpark ||
              (props.noteToSelfTakenBy !== null && !settings.noteToSelf)
            }
            onCheckedChange={(checked) => void save({ noteToSelf: checked })}
          />
        </div>

        {settings.contacts.length > 0 ? (
          <ul className="flex flex-col" aria-label={`People ${agent.name} hears`}>
            {settings.contacts.map((contact) => (
              <ContactRow
                key={contact.handle}
                contact={contact}
                onMode={(mode) => replaceContact(contact.handle, { ...contact, mode })}
                onToggleGroups={(allowGroupChats) =>
                  replaceContact(contact.handle, { ...contact, allowGroupChats })
                }
                onEdit={() => setEditing(contact)}
                onRemove={() => replaceContact(contact.handle, null)}
              />
            ))}
          </ul>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            variant="outline"
            disabled={settings.contacts.length >= VM_AGENT_MESSAGES_MAX_CONTACTS}
            onClick={() => setPicking(true)}
          >
            <PlusIcon /> Add people
          </Button>
          {settings.contacts.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              Let {agent.name} hear and answer someone for you.
            </span>
          ) : null}
        </div>
      </div>

      {picking ? (
        <PeoplePicker
          commands={props.commands}
          agentName={agent.name}
          already={settings.contacts}
          onClose={() => setPicking(false)}
          onAdd={(added) => {
            setPicking(false);
            void save({ contacts: [...settings.contacts, ...added] });
          }}
        />
      ) : null}
      {editing ? (
        <ContactEditor
          contact={editing}
          agentName={agent.name}
          onClose={() => setEditing(null)}
          onSave={(next) => {
            setEditing(null);
            replaceContact(editing.handle, next);
          }}
        />
      ) : null}
    </article>
  );
}
