import type { MessagesConversation, VmAgentMessagesContact } from "@t3tools/contracts";
import { VM_AGENT_MESSAGES_MAX_CONTACTS } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import {
  CheckIcon,
  EarIcon,
  MessageSquareReplyIcon,
  PencilLineIcon,
  SearchIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../../../lib/utils";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { RedactedInlineText, RedactedSensitiveText } from "../RedactedSensitiveText";
import {
  displayHandle,
  failureText,
  initials,
  type MessagesCommands,
} from "./messagesSettingsTypes";

export function ContactRow(props: {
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
  const replyButtonRef = useRef<HTMLButtonElement>(null);
  const listenButtonRef = useRef<HTMLButtonElement>(null);

  const handleModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "ArrowUp" &&
      event.key !== "ArrowDown"
    ) {
      return;
    }
    event.preventDefault();
    const nextMode = contact.mode === "reply" ? "listen" : "reply";
    props.onMode(nextMode);
    (nextMode === "reply" ? replyButtonRef : listenButtonRef).current?.focus();
  };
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
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--gold-tint-strong)] px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-[var(--gold-500)]">
              <UsersIcon className="size-2.5" aria-hidden />
              Groups
            </span>
          ) : null}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {contact.instructions
            ? redactSensitiveTextInline(contact.instructions)
            : name
              ? contact.resolvedHandles && contact.resolvedHandles.length > 1
                ? `${displayHandle(contact.handle)} · +${contact.resolvedHandles.length - 1} more`
                : displayHandle(contact.handle)
              : "Add a note on how to handle them"}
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
          buttonRef={replyButtonRef}
          active={contact.mode === "reply"}
          label="Reply"
          title="The agent hears them and texts back as you"
          icon={<MessageSquareReplyIcon className="size-3.5" />}
          onClick={() => props.onMode("reply")}
          onKeyDown={handleModeKeyDown}
        />
        <ModeButton
          buttonRef={listenButtonRef}
          active={contact.mode === "listen"}
          label="Listen"
          title="The agent hears them but never texts them; it tells you instead"
          icon={<EarIcon className="size-3.5" />}
          onClick={() => props.onMode("listen")}
          onKeyDown={handleModeKeyDown}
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
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly active: boolean;
  readonly label: string;
  readonly title: string;
  readonly icon: ReactNode;
  readonly onClick: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      ref={props.buttonRef}
      type="button"
      role="radio"
      aria-checked={props.active}
      tabIndex={props.active ? 0 : -1}
      title={props.title}
      onClick={props.onClick}
      onKeyDown={props.onKeyDown}
      className={cn(
        "flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-md px-2 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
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

/** Pick people from recent conversations and Contacts, or type an address. */
export function PeoplePicker(props: {
  readonly commands: MessagesCommands;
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
          <label className="flex h-11 items-center gap-2 rounded-lg border border-[var(--line)] px-2.5 focus-within:border-[var(--gold-line)] sm:h-9">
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
              className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground sm:text-sm"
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
                {result?.error ? (
                  <RedactedInlineText text={result.error} />
                ) : (
                  "Looking up contacts…"
                )}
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

export function ContactEditor(props: {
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
