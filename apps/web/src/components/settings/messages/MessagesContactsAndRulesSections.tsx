import type {
  ContactsChangeApprovalMode,
  MessagesOverview,
  VmAgentMessagesAccess,
} from "@t3tools/contracts";
import { MESSAGES_RULES_MAX_LENGTH } from "@t3tools/contracts";
import { CheckIcon, PlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../../../lib/utils";
import { webAgentMessagesController } from "../../../state/agentMessagesStore";
import { useAtomCommand } from "../../../state/use-atom-command";
import { vmAgentEnvironment } from "../../../state/vmAgents";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { RedactedInlineText } from "../RedactedSensitiveText";
import { failureText, type MessagesCommands } from "./messagesSettingsTypes";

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

export function ContactsSection(props: {
  readonly commands: MessagesCommands;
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
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const selectMode = async (mode: ContactsChangeApprovalMode) => {
    if (mode === props.mode || saving) return;
    const startEpoch = webAgentMessagesController.getEpoch();
    setSaving(true);
    props.onError(null);
    const result = await saveMode({
      environmentId: props.commands.environmentId,
      input: { mode },
    });
    if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) return;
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
          description={
            <>
              Allow Solla Code to access Contacts in System Settings
              {props.remote ? (
                <>
                  {" "}
                  on{" "}
                  <RedactedInlineText
                    text={props.where}
                    ariaLabel="Reveal Mac address"
                    revealTooltip="Reveal address"
                    hideTooltip="Hide address"
                  />
                </>
              ) : null}{" "}
              so agents can save approved contact changes and match group chat participants.
            </>
          }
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

export function RulesSection(props: {
  readonly commands: MessagesCommands;
  readonly rules: string;
}) {
  const save = useAtomCommand(vmAgentEnvironment.messagesSetRules, { reportFailure: false });
  const lines = ruleLines(props.rules);
  const serverPresets = new Set(lines.filter((line) => RULE_PRESETS.includes(line)));
  const custom = lines.filter((line) => !RULE_PRESETS.includes(line)).join("\n");
  const [pendingPresets, setPendingPresets] = useState<ReadonlySet<string> | null>(null);
  const presetsOn = pendingPresets ?? serverPresets;
  const [draft, setDraft] = useState(custom);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const mountedRef = useRef(true);
  const savedTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const inFlightRulesRef = useRef<string | null>(null);
  const queuedRulesRef = useRef<string | null>(null);
  const lastCommittedRulesRef = useRef(lines.join("\n"));

  useEffect(() => {
    if (!inFlightRef.current && queuedRulesRef.current === null) {
      setPendingPresets(null);
      setDraft(custom);
      lastCommittedRulesRef.current = ruleLines(props.rules).join("\n");
    }
  }, [custom, props.rules]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queuedRulesRef.current = null;
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
    };
  }, []);

  const flushPersist = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    let lastSuccessOverview: MessagesOverview | null = null;
    try {
      while (queuedRulesRef.current !== null) {
        const nextRules = queuedRulesRef.current;
        queuedRulesRef.current = null;
        if (nextRules === lastCommittedRulesRef.current) {
          if (mountedRef.current) {
            if (lastSuccessOverview !== null) {
              props.commands.setOverview(lastSuccessOverview);
            }
            setPendingPresets(null);
          }
          continue;
        }
        inFlightRulesRef.current = nextRules;
        const startEpoch = webAgentMessagesController.getEpoch();
        if (mountedRef.current) setError(null);
        const result = await save({
          environmentId: props.commands.environmentId,
          input: { rules: nextRules },
        });
        if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) {
          queuedRulesRef.current = null;
          return;
        }
        if (result._tag === "Success") {
          lastCommittedRulesRef.current = nextRules;
          lastSuccessOverview = result.value;
          // Only commit the overview & settle optimistic pills once no newer edit is queued.
          if (queuedRulesRef.current === null) {
            props.commands.setOverview(result.value);
            setPendingPresets(null);
            setSaved(true);
            if (savedTimerRef.current !== null) {
              window.clearTimeout(savedTimerRef.current);
            }
            savedTimerRef.current = window.setTimeout(() => {
              savedTimerRef.current = null;
              if (mountedRef.current) {
                setSaved(false);
              }
            }, 1_500);
          }
        } else {
          queuedRulesRef.current = null;
          if (lastSuccessOverview !== null) {
            props.commands.setOverview(lastSuccessOverview);
          }
          setPendingPresets(null);
          setError(failureText(result.cause, "Couldn't save the rules."));
          return;
        }
      }
    } finally {
      inFlightRef.current = false;
      inFlightRulesRef.current = null;
    }
  };

  const persist = (presets: ReadonlySet<string>, customText: string) => {
    const rules = [
      ...RULE_PRESETS.filter((preset) => presets.has(preset)),
      ...ruleLines(customText),
    ].join("\n");
    if (
      !inFlightRef.current &&
      queuedRulesRef.current === null &&
      rules === lastCommittedRulesRef.current
    ) {
      setPendingPresets(null);
      return;
    }
    if (inFlightRef.current && rules === inFlightRulesRef.current) {
      queuedRulesRef.current = null;
      return;
    }
    queuedRulesRef.current = rules;
    void flushPersist();
  };

  return (
    <section aria-labelledby="messages-rules" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <h2
          id="messages-rules"
          className="text-[15px] font-semibold tracking-[-0.02em] text-foreground"
        >
          Rules
        </h2>
        <span role="status" className="text-xs text-muted-foreground">
          {saved ? "Saved" : ""}
        </span>
      </div>
      <p className="-mt-1 px-1 text-[13px] text-muted-foreground">
        Every agent follows these whenever it reads or sends a text.
      </p>
      <div className="flex flex-wrap gap-2 px-1" role="group" aria-label="Common rules">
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
                setPendingPresets(next);
                persist(next, draft);
              }}
              className={cn(
                "flex max-md:min-h-11 pointer-coarse:min-h-11 items-center gap-1.5 rounded-full border px-3 py-1.5 text-left text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                on
                  ? "border-[var(--gold-line)] bg-[var(--gold-tint-strong)] text-foreground"
                  : "border-[var(--line)] text-muted-foreground hover:text-foreground",
              )}
            >
              {on ? (
                <CheckIcon
                  className="size-3.5 shrink-0 text-amber-800 dark:text-[var(--gold-500)]"
                  aria-hidden
                />
              ) : (
                <PlusIcon className="size-3.5 shrink-0" aria-hidden />
              )}
              {preset}
            </button>
          );
        })}
      </div>
      <div className="px-1">
        <Textarea
          aria-label="Your own rules"
          value={draft}
          maxLength={MESSAGES_RULES_MAX_LENGTH}
          placeholder="Anything else, one rule per line."
          style={{ minHeight: "5rem" }}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => persist(presetsOn, draft)}
        />
        {error ? (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            <RedactedInlineText text={error} />
          </p>
        ) : null}
      </div>
    </section>
  );
}
