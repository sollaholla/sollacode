import { useAtomValue } from "@effect/atom-react";
import type {
  ContactsChangeApprovalMode,
  EnvironmentId,
  MessagesActivity,
  MessagesConversation,
  MessagesOverview,
  MessagesPrivacyPane,
  MessagesRemoteAgent,
  VmAgent,
  VmAgentMessagesAccess,
  VmAgentMessagesContact,
  VmAgentMessagesSettings,
} from "@t3tools/contracts";
import { MESSAGES_RULES_MAX_LENGTH, VM_AGENT_MESSAGES_MAX_CONTACTS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  CheckIcon,
  EarIcon,
  MessageSquareReplyIcon,
  PencilLineIcon,
  PlusIcon,
  SearchIcon,
  SendIcon,
  UserRoundIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { AgentGlyph } from "../agents/AgentGlyph";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { useMessagesMacs } from "./messagesHost";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

const failureText = (cause: Cause.Cause<unknown>, fallback: string) => {
  const failure = Cause.squash(cause);
  return failure instanceof Error && failure.message.trim().length > 0 ? failure.message : fallback;
};

/** Rules people reach for most, one tap each. Stored as lines of the rules text. */
const RULE_PRESETS: ReadonlyArray<string> = [
  "Keep texts short and friendly.",
  "Ask me before agreeing to plans, money or anything I'd have to do.",
  "Don't text anyone between 10 pm and 8 am.",
  "Never share my address, location, passwords or codes.",
  "If someone seems upset or it's urgent, tell me right away.",
];

const ruleLines = (rules: string) =>
  rules
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

/**
 * Settings › Messages (Mac). Messages lives on a Mac running Solla, so this
 * configures that Mac's server, from its own window or from any device or
 * computer connected to it; with several Macs connected, pick one.
 */
export function MessagesSettingsPanel() {
  const macs = useMessagesMacs();
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const selected = macs.find((mac) => mac.environmentId === chosen) ?? macs[0] ?? null;
  if (selected === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          Messages works on a Mac running Solla. Connect one to set it up from here.
        </p>
      </SettingsPageContainer>
    );
  }
  return (
    <MacMessages
      key={selected.environmentId}
      environmentId={selected.environmentId}
      macLabel={selected.label}
      remote={!selected.primary}
      picker={
        macs.length > 1 ? (
          <Select
            value={selected.environmentId}
            onValueChange={(value) => setChosen(value as EnvironmentId)}
          >
            <SelectTrigger className="w-full sm:w-52" aria-label="Mac">
              <SelectValue>{selected.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {macs.map((mac) => (
                <SelectItem hideIndicator key={mac.environmentId} value={mac.environmentId}>
                  {mac.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    />
  );
}

interface Commands {
  readonly environmentId: EnvironmentId;
  readonly setOverview: (overview: MessagesOverview) => void;
}

function useAgents(environmentId: EnvironmentId): ReadonlyArray<VmAgent> | null {
  const atom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId, input: {} }),
    [environmentId],
  );
  const latest = Option.getOrNull(AsyncResult.value(useAtomValue(atom)));
  return latest?.type === "snapshot" ? latest.agents : null;
}

function MacMessages(props: {
  readonly environmentId: EnvironmentId;
  readonly macLabel: string;
  readonly remote: boolean;
  readonly picker: ReactNode;
}) {
  const { environmentId } = props;
  const load = useAtomCommand(vmAgentEnvironment.messagesOverview, { reportFailure: false });
  const connectCommand = useAtomCommand(vmAgentEnvironment.messagesConnect, {
    reportFailure: false,
  });
  const openPrivacy = useAtomCommand(vmAgentEnvironment.messagesOpenPrivacySettings, {
    reportFailure: false,
  });
  const saveAgent = useAtomCommand(vmAgentEnvironment.messagesSetAgent, { reportFailure: false });
  const saveRemoteAgent = useAtomCommand(vmAgentEnvironment.messagesSetRemoteAgent, {
    reportFailure: false,
  });
  const agents = useAgents(environmentId);
  const [overview, setOverview] = useState<MessagesOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await load({ environmentId, input: {} });
    if (result._tag === "Success") {
      setOverview(result.value);
      setLoadError(null);
    } else {
      setLoadError(failureText(result.cause, "Couldn't load Messages."));
    }
  }, [environmentId, load]);

  useEffect(() => {
    void refresh();
    // Permissions are granted in System Settings and texts arrive on their
    // own: look again on return and every little while.
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 10_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [refresh]);

  const connect = useCallback(
    async (connected: boolean) => {
      setConnecting(true);
      setError(null);
      const result = await connectCommand({ environmentId, input: { connected } });
      setConnecting(false);
      if (result._tag === "Success") setOverview(result.value);
      else setError(failureText(result.cause, "Couldn't connect Messages."));
    },
    [connectCommand, environmentId],
  );

  /** Saves one agent's part; turning the first agent on also connects Messages. */
  const persistAgent = useCallback(
    async (input: {
      vmAgentId: VmAgent["vmAgentId"];
      enabled: boolean;
      noteToSelf: boolean;
      contacts: ReadonlyArray<VmAgentMessagesContact>;
    }) => {
      setError(null);
      const result = await saveAgent({ environmentId, input });
      if (result._tag !== "Success") {
        setError(failureText(result.cause, "Couldn't save."));
        return false;
      }
      setOverview(result.value);
      if (input.enabled && !result.value.bridge.connected) await connect(true);
      return true;
    },
    [connect, environmentId, saveAgent],
  );

  if (overview === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground" role="status">
          {loadError ?? "Loading Messages…"}
        </p>
      </SettingsPageContainer>
    );
  }

  const where = props.remote ? props.macLabel : "this Mac";
  const enabledAgents = overview.agents.filter((settings) => settings.enabled);
  const hasRemoteAgent = overview.remoteAgents?.some((agent) => agent.enabled) ?? false;
  const reachable =
    hasRemoteAgent ||
    enabledAgents.some((settings) => settings.noteToSelf || settings.contacts.length > 0);
  const ready = overview.host.read === "granted" && overview.host.send === "granted" && reachable;
  const commands: Commands = { environmentId, setOverview };
  const agentName = (vmAgentId: string) =>
    agents?.find((agent) => agent.vmAgentId === vmAgentId)?.name ?? "Agent";

  return (
    <SettingsPageContainer className="gap-10">
      <header className="flex flex-col gap-3 px-3 sm:flex-row sm:items-end sm:justify-between sm:px-4">
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold tracking-[-0.03em] text-foreground">Messages</h2>
          <p className="mt-1 max-w-xl text-[13px] leading-relaxed text-muted-foreground">
            Text your agents from your phone, and let them answer the people you choose, from{" "}
            {props.remote ? props.macLabel : "this Mac's"} Messages.
          </p>
        </div>
        {props.picker}
      </header>

      <ThreadPreview
        overview={overview}
        agentName={agentName}
        connecting={connecting}
        ready={ready}
        onConnect={(connected) => void connect(connected)}
      />

      {error ? (
        <p role="alert" className="-mt-6 px-3 text-xs text-destructive sm:px-4">
          {error}
        </p>
      ) : null}

      {ready && overview.bridge.connected ? null : (
        <SetupSteps
          overview={overview}
          agents={agents}
          where={where}
          remote={props.remote}
          connecting={connecting}
          reachable={reachable}
          onAllowSending={() => void connect(true)}
          onOpen={(pane) => void openPrivacy({ environmentId, input: { pane } })}
          onChooseAgent={(agent) =>
            void persistAgent({
              vmAgentId: agent.vmAgentId,
              enabled: true,
              noteToSelf: !overview.agents.some(
                (settings) => settings.enabled && settings.noteToSelf,
              ),
              contacts:
                overview.agents.find((settings) => settings.vmAgentId === agent.vmAgentId)
                  ?.contacts ?? [],
            })
          }
        />
      )}

      <AgentsSection
        commands={commands}
        agents={agents}
        overview={overview}
        persistAgent={persistAgent}
        onError={setError}
      />

      {overview.remoteAgents !== undefined ? (
        <ConnectedAgentsSection
          agents={overview.remoteAgents}
          commands={commands}
          onChange={async (agent, enabled, contacts) => {
            setError(null);
            const result = await saveRemoteAgent({
              environmentId,
              input: {
                environmentId: agent.environmentId,
                vmAgentId: agent.vmAgentId,
                enabled,
                ...(contacts === undefined ? {} : { contacts }),
              },
            });
            if (result._tag === "Success") {
              setOverview(result.value);
              if (enabled && !result.value.bridge.connected) await connect(true);
            } else {
              setError(failureText(result.cause, "Couldn't update Messages for this agent."));
              await refresh();
            }
          }}
        />
      ) : null}

      <ContactsSection
        commands={commands}
        mode={overview.bridge.contactsApprovalMode ?? "full-access-auto"}
        contactsAccess={overview.host.contacts ?? "unknown"}
        where={where}
        remote={props.remote}
        onOpenContactsSettings={() =>
          void openPrivacy({ environmentId, input: { pane: "contacts" } })
        }
        onError={setError}
      />

      <RulesSection commands={commands} rules={overview.bridge.rules} />

      <SettingsSection title="Privacy">
        <SettingsRow
          title="Messages connection"
          description={`While this is on, agents you authorize hear new texts on ${where} the moment they arrive. Direct chats from anyone you haven't added, group chats without group access enabled, and reactions never reach an agent.`}
          control={
            <Switch
              aria-label="Messages connection"
              checked={overview.bridge.connected}
              disabled={connecting}
              onCheckedChange={(checked) => void connect(checked)}
            />
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function ConnectedAgentsSection(props: {
  readonly agents: ReadonlyArray<MessagesRemoteAgent>;
  readonly commands: Commands;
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
  readonly commands: Commands;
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
  const save = (enabled: boolean, next?: ReadonlyArray<VmAgentMessagesContact>) => {
    setSaving(true);
    void props.onChange(agent, enabled, next).finally(() => setSaving(false));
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
            {agent.environmentLabel.includes("@") ||
            /(?:\d{1,3}\.){3}\d{1,3}|[:.]local\b|:.*:/i.test(agent.environmentLabel) ? (
              <RedactedSensitiveText
                value={agent.environmentLabel}
                ariaLabel="Reveal computer address"
                revealTooltip="Reveal address"
                hideTooltip="Hide address"
              />
            ) : (
              agent.environmentLabel
            )}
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

/**
 * The page's one bold element: what the bridge actually does, drawn as a
 * conversation. Real recent activity when there is some, otherwise a quiet
 * example of what it will look like.
 */
function ThreadPreview(props: {
  readonly overview: MessagesOverview;
  readonly agentName: (vmAgentId: string) => string;
  readonly connecting: boolean;
  readonly ready: boolean;
  readonly onConnect: (connected: boolean) => void;
}) {
  const { overview } = props;
  const activity = (overview.activity ?? []).slice(0, 4).toReversed();
  const live = overview.bridge.connected && overview.host.listening;
  const state = live
    ? { label: "Listening", tone: "live" as const }
    : overview.bridge.connected
      ? { label: "Connected, not listening yet", tone: "warn" as const }
      : props.ready
        ? { label: "Off", tone: "off" as const }
        : { label: "Not set up", tone: "off" as const };

  return (
    <section
      aria-label="Recent texts"
      className="relative overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--card)]"
    >
      <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3">
        <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
          <span
            aria-hidden
            className={cn(
              "size-2 rounded-full",
              state.tone === "live" && "bg-emerald-400",
              state.tone === "warn" && "bg-[var(--gold-500)]",
              state.tone === "off" && "bg-muted-foreground/40",
            )}
          />
          {state.label}
        </span>
        {props.ready && !overview.bridge.connected ? (
          <Button size="sm" disabled={props.connecting} onClick={() => props.onConnect(true)}>
            Turn on
          </Button>
        ) : null}
      </div>
      <ol className="flex flex-col gap-2.5 px-4 py-5" aria-live="polite">
        {activity.length === 0 ? (
          <>
            <Bubble side="in" meta="You" muted>
              Can you move my 3 pm to Friday?
            </Bubble>
            <Bubble side="out" meta="Your agent" muted>
              Done. It's Friday at 3 pm, and I let Alex know.
            </Bubble>
            <li className="pt-1 text-center text-xs text-muted-foreground">
              Once you're set up, the latest texts with your agents show here.
            </li>
          </>
        ) : (
          activity.map((entry) => (
            <ActivityBubble
              // A burst of texts is recorded in the same millisecond; the same
              // words from one chat within a second are passed on only once.
              key={`${entry.at}-${entry.kind}-${entry.who}-${entry.preview}`}
              entry={entry}
              agent={props.agentName(entry.vmAgentId)}
            />
          ))
        )}
      </ol>
    </section>
  );
}

function ActivityBubble(props: { readonly entry: MessagesActivity; readonly agent: string }) {
  const { entry } = props;
  const when = formatRelativeTimeLabel(entry.at);
  if (entry.kind === "held") {
    return (
      <Bubble
        side="in"
        muted
        meta={`${entry.who === "you" ? "You" : entry.who} to ${props.agent}, held back, ${when}`}
      >
        {entry.preview}
      </Bubble>
    );
  }
  return entry.kind === "heard" ? (
    <Bubble
      side="in"
      meta={`${entry.who === "you" ? "You" : entry.who} to ${props.agent}, ${when}`}
    >
      {entry.preview}
    </Bubble>
  ) : (
    <Bubble side="out" meta={`${props.agent} to ${entry.who}, ${when}`}>
      {entry.preview}
    </Bubble>
  );
}

function Bubble(props: {
  readonly side: "in" | "out";
  readonly meta: string;
  readonly muted?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex max-w-[85%] flex-col gap-1",
        props.side === "out" ? "items-end self-end" : "items-start self-start",
      )}
    >
      <span className="px-1 text-[11px] text-muted-foreground">{props.meta}</span>
      <span
        className={cn(
          "rounded-[18px] px-3.5 py-2 text-[14px] leading-snug break-words",
          props.side === "out"
            ? props.muted
              ? "rounded-br-md border border-dashed border-[var(--gold-line)] bg-[var(--gold-tint)] text-foreground"
              : "rounded-br-md bg-[var(--gold-500)] text-[var(--gold-500-foreground)]"
            : props.muted
              ? "rounded-bl-md border border-dashed border-border/80 bg-muted/50 text-foreground"
              : "rounded-bl-md bg-foreground/[0.08] text-foreground",
        )}
      >
        {props.children}
      </span>
    </li>
  );
}

const ACCESS_TEXT: Record<VmAgentMessagesAccess, string> = {
  granted: "Allowed",
  denied: "Not allowed yet",
  unknown: "Not checked yet",
};

/** The setup, in the order it has to happen. Hidden once everything is done. */
function SetupSteps(props: {
  readonly overview: MessagesOverview;
  readonly agents: ReadonlyArray<VmAgent> | null;
  readonly where: string;
  readonly remote: boolean;
  readonly connecting: boolean;
  readonly reachable: boolean;
  readonly onAllowSending: () => void;
  readonly onOpen: (pane: MessagesPrivacyPane) => void;
  readonly onChooseAgent: (agent: VmAgent) => void;
}) {
  const { host } = props.overview;
  const enabled = props.overview.agents.filter((settings) => settings.enabled);
  const onMac = props.remote ? ` on ${props.where}` : "";
  return (
    <section aria-labelledby="messages-setup" className="flex flex-col gap-3">
      <h3 id="messages-setup" className="px-3 text-lg font-semibold tracking-[-0.025em] sm:px-4">
        Set up
      </h3>
      <ol className="flex flex-col gap-2">
        <Step
          index={1}
          done={host.read === "granted"}
          title="Let Solla read your texts"
          detail={
            host.read === "granted"
              ? "Full Disk Access is on."
              : `Turn on Full Disk Access for Solla Code in System Settings${onMac}. Your Messages history is in a protected folder.`
          }
          action={
            host.read === "granted" ? null : (
              <Button size="sm" variant="outline" onClick={() => props.onOpen("full-disk-access")}>
                {props.remote ? "Open on the Mac" : "Open Full Disk Access"}
              </Button>
            )
          }
        />
        <Step
          index={2}
          done={host.send === "granted"}
          title="Let Solla send texts"
          detail={
            host.send === "granted"
              ? "Solla Code may control Messages."
              : host.send === "denied"
                ? `Turn on Messages under Solla Code in Automation${onMac}.`
                : props.connecting
                  ? `Checking… If macOS asks${onMac} whether Solla Code may control Messages, choose Allow.`
                  : `macOS asks once whether Solla Code may control Messages. ${ACCESS_TEXT[host.send]}.`
          }
          action={
            host.send === "granted" ? null : host.send === "denied" ? (
              <Button size="sm" variant="outline" onClick={() => props.onOpen("automation")}>
                {props.remote ? "Open on the Mac" : "Open Automation"}
              </Button>
            ) : (
              <Button size="sm" disabled={props.connecting} onClick={props.onAllowSending}>
                {props.connecting ? "Asking…" : "Ask macOS"}
              </Button>
            )
          }
        />
        <Step
          index={3}
          done={enabled.length > 0}
          title="Choose an agent"
          detail={
            enabled.length > 0
              ? `${enabled.length === 1 ? "One agent" : `${enabled.length} agents`} can use Messages.`
              : props.agents?.length === 0
                ? "Create an agent from the sidebar first."
                : "Pick the agent you want to text."
          }
          action={
            enabled.length > 0 || props.agents === null ? null : (
              <div className="flex flex-wrap gap-2">
                {props.agents.map((agent) => (
                  <Button
                    key={agent.vmAgentId}
                    size="sm"
                    variant="outline"
                    onClick={() => props.onChooseAgent(agent)}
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
            )
          }
        />
        <Step
          index={4}
          done={props.reachable}
          title="Choose who it talks to"
          detail={
            props.reachable
              ? "Done. Change who below at any time."
              : "Turn on Note to self to text the agent from your phone, or add people below."
          }
          action={null}
        />
      </ol>
    </section>
  );
}

function Step(props: {
  readonly index: number;
  readonly done: boolean;
  readonly title: string;
  readonly detail: string;
  readonly action: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex flex-col gap-3 rounded-xl px-3 py-3 sm:flex-row sm:items-center sm:px-4",
        props.done ? "bg-transparent" : "bg-foreground/[0.03]",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold",
          props.done
            ? "bg-[var(--gold-tint-strong)] text-amber-800 dark:text-[var(--gold-500)]"
            : "border border-[var(--gold-line)] text-foreground",
        )}
      >
        {props.done ? <CheckIcon className="size-3.5" /> : props.index}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-foreground">
          {props.title}
          <span className="sr-only">{props.done ? " (done)" : ""}</span>
        </p>
        <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{props.detail}</p>
      </div>
      {props.action ? <div className="flex shrink-0 sm:justify-end">{props.action}</div> : null}
    </li>
  );
}

function AgentsSection(props: {
  readonly commands: Commands;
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
      <h3 id="messages-agents" className="px-3 text-lg font-semibold tracking-[-0.025em] sm:px-4">
        Agents
      </h3>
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
  readonly commands: Commands;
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
    setTesting("sending");
    props.onError(null);
    const result = await sendTest({
      environmentId: props.commands.environmentId,
      input: { vmAgentId: agent.vmAgentId },
    });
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
          <h4 className="truncate text-[15px] font-semibold text-foreground">{agent.name}</h4>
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
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--gold-tint-strong)] text-[var(--gold-500)]">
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

const displayHandle = (handle: string) => (handle.includes("@") ? "Email address" : handle);

function ContactRow(props: {
  readonly contact: VmAgentMessagesContact;
  readonly onMode: (mode: VmAgentMessagesContact["mode"]) => void;
  readonly onToggleGroups?: (allowGroupChats: boolean) => void;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}) {
  const { contact } = props;
  const name = contact.name ?? contact.resolvedName;
  const label = name ?? displayHandle(contact.handle);
  const groupsEnabled = contact.allowGroupChats === true;
  return (
    <li className="flex items-center gap-2.5 border-t border-[var(--line)] py-2.5 first:border-t-0">
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-[13px] font-semibold text-foreground"
      >
        {initials(label)}
      </span>
      <button
        type="button"
        onClick={props.onEdit}
        className="min-w-0 flex-1 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Edit ${label}`}
      >
        <span className="flex items-center gap-1.5 text-sm text-foreground">
          <span className="truncate">{label}</span>
          {groupsEnabled ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold-tint-strong)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--gold-500)]">
              <UsersIcon className="size-2.5" aria-hidden />
              Groups
            </span>
          ) : null}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {contact.instructions ??
            (name
              ? contact.resolvedHandles && contact.resolvedHandles.length > 1
                ? `${displayHandle(contact.handle)} · +${contact.resolvedHandles.length - 1} more`
                : displayHandle(contact.handle)
              : "Add a note on how to handle them")}
        </span>
      </button>
      {props.onToggleGroups !== undefined ? (
        <button
          type="button"
          aria-pressed={groupsEnabled}
          aria-label={`Allow group chats with ${label}`}
          title={
            groupsEnabled
              ? `Group chats with ${label} are allowed (uses ${contact.mode === "reply" ? "Reply" : "Listen"} mode)`
              : `Allow group chats that include ${label}`
          }
          onClick={() => props.onToggleGroups?.(!groupsEnabled)}
          className={cn(
            "flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
            groupsEnabled
              ? "border-[var(--gold-line)] bg-[var(--gold-tint-strong)] text-foreground"
              : "border-transparent bg-foreground/[0.06] text-muted-foreground hover:text-foreground",
          )}
        >
          <UsersIcon className="size-3.5" aria-hidden />
          <span className="max-md:sr-only">Groups</span>
        </button>
      ) : null}
      <div
        role="radiogroup"
        aria-label={`What the agent may do with ${label}`}
        className="flex shrink-0 rounded-lg bg-foreground/[0.06] p-0.5"
      >
        <ModeButton
          active={contact.mode === "reply"}
          label="Reply"
          title="The agent hears them and texts back as you"
          icon={<MessageSquareReplyIcon className="size-3.5" />}
          onClick={() => props.onMode("reply")}
        />
        <ModeButton
          active={contact.mode === "listen"}
          label="Listen"
          title="The agent hears them but never texts them; it tells you instead"
          icon={<EarIcon className="size-3.5" />}
          onClick={() => props.onMode("listen")}
        />
      </div>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={`Remove ${label}`}
        onClick={props.onRemove}
      >
        <XIcon />
      </Button>
    </li>
  );
}

function ModeButton(props: {
  readonly active: boolean;
  readonly label: string;
  readonly title: string;
  readonly icon: ReactNode;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={props.active}
      title={props.title}
      onClick={props.onClick}
      className={cn(
        "flex items-center gap-1 rounded-md px-2 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
        props.active
          ? "bg-[var(--gold-500)] text-[var(--gold-500-foreground)]"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {props.icon}
      <span className="max-sm:sr-only">{props.label}</span>
    </button>
  );
}

const initials = (label: string) => {
  const words = label
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .trim()
    .split(/\s+/);
  if (words.length === 0 || words[0] === "") return "#";
  const first = words[0]![0] ?? "";
  const last = words.length > 1 ? (words.at(-1)![0] ?? "") : "";
  return /\d/.test(first) ? "#" : `${first}${last}`.toUpperCase();
};

/** Pick people from recent conversations and Contacts, or type an address. */
function PeoplePicker(props: {
  readonly commands: Commands;
  readonly agentName: string;
  readonly already: ReadonlyArray<VmAgentMessagesContact>;
  readonly onClose: () => void;
  readonly onAdd: (contacts: ReadonlyArray<VmAgentMessagesContact>) => void;
}) {
  const loadConversations = useAtomCommand(vmAgentEnvironment.messagesConversations, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<{
    query: string;
    conversations: ReadonlyArray<MessagesConversation>;
    error: string | null;
  } | null>(null);
  const [picked, setPicked] = useState<ReadonlyMap<string, VmAgentMessagesContact>>(new Map());
  const searchRef = useRef<HTMLInputElement>(null);
  const loadedContactsOnce = useRef(false);
  const needle = query.trim();

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(
      () => {
        void loadConversations({
          environmentId: props.commands.environmentId,
          input: { query: needle, refreshContacts: !loadedContactsOnce.current },
        }).then((result) => {
          if (!active) return;
          if (result._tag === "Success") loadedContactsOnce.current = true;
          setLoaded(
            result._tag === "Success"
              ? { query: needle, conversations: result.value.conversations, error: null }
              : {
                  query: needle,
                  conversations: [],
                  error: failureText(result.cause, "Couldn't read your contacts."),
                },
          );
        });
      },
      needle === "" ? 0 : 200,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [loadConversations, needle, props.commands.environmentId]);

  const handleKey = (handle: string) =>
    handle.includes("@") ? handle.toLowerCase() : handle.replace(/\D/g, "").slice(-10);
  const taken = new Set(
    props.already.flatMap((contact) =>
      [contact.handle, ...(contact.resolvedHandles ?? [])].map(handleKey),
    ),
  );
  const result = loaded?.query === needle ? loaded : null;
  const visible = (result?.conversations ?? []).filter(
    (conversation) =>
      ![conversation.handle, ...(conversation.handles ?? [])].some((h) => taken.has(handleKey(h))),
  );
  // Typing an address nobody has texted lately still adds it.
  const typed =
    needle.length >= 3 &&
    /^(\+?[\d\s().-]{7,}|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(query.trim()) &&
    (result !== null || picked.has(handleKey(needle))) &&
    !taken.has(handleKey(needle)) &&
    !visible.some((conversation) =>
      [conversation.handle, ...(conversation.handles ?? [])].some(
        (h) => handleKey(h) === handleKey(needle),
      ),
    )
      ? query.trim()
      : null;

  const toggle = (handle: string) =>
    setPicked((current) => {
      const next = new Map(current);
      const key = handleKey(handle);
      if (next.has(key)) next.delete(key);
      else if (next.size + props.already.length < VM_AGENT_MESSAGES_MAX_CONTACTS) {
        next.set(key, { handle, name: null, mode: "reply", instructions: null });
      }
      return next;
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="w-full max-w-md min-w-0">
        <DialogHeader>
          <DialogTitle>Who can text {props.agentName}?</DialogTitle>
          <DialogDescription>
            Pick a recent conversation, search Contacts, or type a phone number or email.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          <label className="flex h-9 items-center gap-2 rounded-lg border border-[var(--line)] px-2.5 focus-within:border-[var(--gold-line)]">
            <SearchIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={searchRef}
              autoFocus
              type="search"
              value={query}
              maxLength={200}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search names or numbers"
              aria-label="Search names or numbers"
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </label>
          <ul className="-mx-1 flex max-h-80 flex-col overflow-y-auto" aria-label="People">
            {typed ? (
              <PickRow
                label={displayHandle(typed)}
                detail="Add this number or email"
                checked={picked.has(handleKey(typed))}
                onToggle={() => toggle(typed)}
              />
            ) : null}
            {result === null || result.error !== null ? (
              <li className="px-2 py-3 text-sm text-muted-foreground">
                {result?.error ?? "Looking up contacts…"}
              </li>
            ) : visible.length === 0 && !typed ? (
              <li className="px-2 py-3 text-sm text-muted-foreground">
                {needle.length > 0
                  ? "No one matches. Type their full number or email to add them."
                  : "No recent conversations."}
              </li>
            ) : (
              visible.map((conversation) => (
                <PickRow
                  key={conversation.handle}
                  label={conversation.name ?? displayHandle(conversation.handle)}
                  detail={[
                    conversation.name
                      ? conversation.handles && conversation.handles.length > 1
                        ? `${displayHandle(conversation.handle)} (+${conversation.handles.length - 1} more)`
                        : displayHandle(conversation.handle)
                      : null,
                    conversation.groupChatCount && conversation.groupChatCount > 0
                      ? `${conversation.groupChatCount} group ${conversation.groupChatCount === 1 ? "chat" : "chats"}`
                      : null,
                    conversation.lastAt
                      ? `texted ${formatRelativeTimeLabel(conversation.lastAt)}`
                      : conversation.service === null
                        ? "no Messages chat yet"
                        : null,
                  ]
                    .filter((part) => part !== null)
                    .join(", ")}
                  checked={picked.has(handleKey(conversation.handle))}
                  onToggle={() => toggle(conversation.handle)}
                />
              ))
            )}
          </ul>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button disabled={picked.size === 0} onClick={() => props.onAdd([...picked.values()])}>
            {picked.size <= 1 ? "Add" : `Add ${picked.size} people`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function PickRow(props: {
  readonly label: string;
  readonly detail: string;
  readonly checked: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        role="checkbox"
        aria-checked={props.checked}
        onClick={props.onToggle}
        className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left outline-none hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-[13px] font-semibold"
        >
          {initials(props.label)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-foreground">{props.label}</span>
          {props.detail ? (
            <span className="block truncate text-xs text-muted-foreground">{props.detail}</span>
          ) : null}
        </span>
        <span
          aria-hidden
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full border",
            props.checked
              ? "border-[var(--gold-500)] bg-[var(--gold-500)] text-[var(--gold-500-foreground)]"
              : "border-[var(--line)]",
          )}
        >
          {props.checked ? <CheckIcon className="size-3" /> : null}
        </span>
      </button>
    </li>
  );
}

function ContactEditor(props: {
  readonly contact: VmAgentMessagesContact;
  readonly agentName: string;
  readonly canAllowGroups?: boolean;
  readonly onClose: () => void;
  readonly onSave: (contact: VmAgentMessagesContact) => void;
}) {
  const [name, setName] = useState(props.contact.name ?? "");
  const [instructions, setInstructions] = useState(props.contact.instructions ?? "");
  const [allowGroupChats, setAllowGroupChats] = useState(props.contact.allowGroupChats === true);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="w-full max-w-md min-w-0">
        <DialogHeader>
          <DialogTitle>
            {props.contact.name ??
              props.contact.resolvedName ??
              displayHandle(props.contact.handle)}
          </DialogTitle>
          <DialogDescription
            render={<div />}
            className="flex flex-wrap items-center gap-x-2 gap-y-1"
          >
            {(props.contact.resolvedHandles && props.contact.resolvedHandles.length > 1
              ? props.contact.resolvedHandles
              : [props.contact.handle]
            ).map((handle) =>
              handle.includes("@") ? (
                <RedactedSensitiveText
                  key={handle}
                  value={handle}
                  ariaLabel="Reveal contact email"
                  revealTooltip="Reveal email"
                  hideTooltip="Hide email"
                />
              ) : (
                <span key={handle}>{handle}</span>
              ),
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">Name</span>
            <Input
              value={name}
              placeholder={props.contact.resolvedName}
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {props.canAllowGroups !== false ? (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-[var(--line)] bg-foreground/[0.03] px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">Allow group chats</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  Let {props.agentName} read and participate in group chats that include{" "}
                  {name.trim() || props.contact.resolvedName || displayHandle(props.contact.handle)}{" "}
                  (following their {props.contact.mode === "reply" ? "Reply" : "Listen"} mode).
                  Other participants are matched with your Contacts automatically.
                </p>
              </div>
              <Switch
                aria-label="Allow group chats"
                checked={allowGroupChats}
                onCheckedChange={(checked) => setAllowGroupChats(Boolean(checked))}
              />
            </div>
          ) : null}
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              What should {props.agentName} know about them?
            </span>
            <Textarea
              value={instructions}
              maxLength={1_000}
              rows={3}
              placeholder="My landlord. Keep it polite and formal."
              onChange={(event) => setInstructions(event.target.value)}
            />
          </label>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            onClick={() =>
              props.onSave({
                ...props.contact,
                name: name.trim() || null,
                instructions: instructions.trim() || null,
                allowGroupChats,
              })
            }
          >
            <PencilLineIcon /> Save
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const CONTACTS_APPROVAL_OPTIONS: ReadonlyArray<{
  readonly value: ContactsChangeApprovalMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "full-access-auto",
    label: "Auto-save in Full Access",
    description:
      "Agents in Full Access can add or update Contacts automatically. Other agents ask first with personal info blurred.",
  },
  {
    value: "always-ask",
    label: "Always ask first",
    description:
      "Every contact suggestion opens an approval card on this device, remotes, and Spark with personal info blurred until revealed.",
  },
  {
    value: "disabled",
    label: "Off",
    description: "Agents cannot suggest or make changes to your Contacts.",
  },
];

function ContactsSection(props: {
  readonly commands: Commands;
  readonly mode: ContactsChangeApprovalMode;
  readonly contactsAccess: VmAgentMessagesAccess;
  readonly where: string;
  readonly remote: boolean;
  readonly onOpenContactsSettings: () => void;
  readonly onError: (error: string | null) => void;
}) {
  const saveMode = useAtomCommand(vmAgentEnvironment.messagesSetContactsApprovalMode, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);

  const selectMode = async (mode: ContactsChangeApprovalMode) => {
    if (mode === props.mode || saving) return;
    setSaving(true);
    props.onError(null);
    const result = await saveMode({
      environmentId: props.commands.environmentId,
      input: { mode },
    });
    setSaving(false);
    if (result._tag === "Success") {
      props.commands.setOverview(result.value);
    } else {
      props.onError(failureText(result.cause, "Couldn't update contact suggestions setting."));
    }
  };

  const activeOption =
    CONTACTS_APPROVAL_OPTIONS.find((option) => option.value === props.mode) ??
    CONTACTS_APPROVAL_OPTIONS[0]!;

  return (
    <SettingsSection id="messages-contacts" title="Contacts">
      <SettingsRow
        title="Agent contact updates"
        description={activeOption.description}
        control={
          <Select
            value={props.mode}
            disabled={saving}
            onValueChange={(value) => void selectMode(value as ContactsChangeApprovalMode)}
          >
            <SelectTrigger className="w-full sm:w-56" aria-label="Agent contact updates">
              <SelectValue>{activeOption.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {CONTACTS_APPROVAL_OPTIONS.map((option) => (
                <SelectItem hideIndicator key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {props.contactsAccess === "denied" ? (
        <SettingsRow
          title="Contacts permission"
          description={`Allow Solla Code to access Contacts in System Settings${props.remote ? ` on ${props.where}` : ""} so agents can save approved contact changes and match group chat participants.`}
          control={
            <Button size="sm" variant="outline" onClick={props.onOpenContactsSettings}>
              {props.remote ? "Open on the Mac" : "Open Contacts settings"}
            </Button>
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function RulesSection(props: { readonly commands: Commands; readonly rules: string }) {
  const save = useAtomCommand(vmAgentEnvironment.messagesSetRules, { reportFailure: false });
  const lines = ruleLines(props.rules);
  const presetsOn = new Set(lines.filter((line) => RULE_PRESETS.includes(line)));
  const custom = lines.filter((line) => !RULE_PRESETS.includes(line)).join("\n");
  const [draft, setDraft] = useState(custom);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setDraft(custom), [custom]);

  const persist = async (presets: ReadonlySet<string>, customText: string) => {
    const rules = [
      ...RULE_PRESETS.filter((preset) => presets.has(preset)),
      ...ruleLines(customText),
    ].join("\n");
    if (rules === lines.join("\n")) return;
    setError(null);
    const result = await save({ environmentId: props.commands.environmentId, input: { rules } });
    if (result._tag === "Success") {
      props.commands.setOverview(result.value);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1_500);
    } else {
      setError(failureText(result.cause, "Couldn't save the rules."));
    }
  };

  return (
    <section aria-labelledby="messages-rules" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3 px-3 sm:px-4">
        <h3 id="messages-rules" className="text-lg font-semibold tracking-[-0.025em]">
          Rules
        </h3>
        <span role="status" className="text-xs text-muted-foreground">
          {saved ? "Saved" : ""}
        </span>
      </div>
      <p className="-mt-1 px-3 text-[13px] text-muted-foreground sm:px-4">
        Every agent follows these whenever it reads or sends a text.
      </p>
      <div className="flex flex-wrap gap-2 px-3 sm:px-4" role="group" aria-label="Common rules">
        {RULE_PRESETS.map((preset) => {
          const on = presetsOn.has(preset);
          return (
            <button
              key={preset}
              type="button"
              aria-pressed={on}
              onClick={() => {
                const next = new Set(presetsOn);
                if (on) next.delete(preset);
                else next.add(preset);
                void persist(next, draft);
              }}
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-left text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                on
                  ? "border-[var(--gold-line)] bg-[var(--gold-tint-strong)] text-foreground"
                  : "border-[var(--line)] text-muted-foreground hover:text-foreground",
              )}
            >
              {on ? (
                <CheckIcon className="size-3.5 text-[var(--gold-500)]" />
              ) : (
                <PlusIcon className="size-3.5" />
              )}
              {preset}
            </button>
          );
        })}
      </div>
      <div className="px-3 sm:px-4">
        <Textarea
          aria-label="Your own rules"
          value={draft}
          maxLength={MESSAGES_RULES_MAX_LENGTH}
          placeholder="Anything else, one rule per line."
          style={{ minHeight: "5rem" }}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => void persist(presetsOn, draft)}
        />
        {error ? (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </section>
  );
}
