import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  MessagesOverview,
  VmAgent,
  VmAgentMessagesContact,
} from "@t3tools/contracts";
import { containsInlineSensitiveText } from "@t3tools/shared/sensitiveTextRedaction";
import type * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  useAgentMessagesOverview,
  webAgentMessagesController,
} from "../../state/agentMessagesStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { AgentsSection, ConnectedAgentsSection } from "./messages/MessagesAgentsSection";
import { ContactsSection, RulesSection } from "./messages/MessagesContactsAndRulesSections";
import { SetupSteps } from "./messages/MessagesSetupSteps";
import { ThreadPreview } from "./messages/MessagesThreadPreview";
import { failureText, type MessagesCommands } from "./messages/messagesSettingsTypes";
import { useMessagesMacs } from "./messagesHost";
import { RedactedInlineText } from "./RedactedSensitiveText";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Settings › Messages (Mac). Messages lives on a Mac running Solla, so this
 * configures that Mac's server, from its own window or from any device or
 * computer connected to it; with several Macs connected, pick one.
 */
export function MessagesSettingsPanel() {
  const macs = useMessagesMacs();
  const [chosen, setChosen] = useState<EnvironmentId | null>(null);
  const selected = macs.find((mac) => mac.environmentId === chosen) ?? macs[0] ?? null;
  const macPickerLabels = useMemo(() => {
    const remoteSensitiveIds = macs
      .filter((mac) => !mac.primary && containsInlineSensitiveText(mac.label))
      .map((mac) => mac.environmentId);
    const labels = new Map<EnvironmentId, string>();
    for (const mac of macs) {
      if (!containsInlineSensitiveText(mac.label)) {
        labels.set(mac.environmentId, mac.label);
      } else if (mac.primary) {
        labels.set(mac.environmentId, "This Mac");
      } else if (remoteSensitiveIds.length <= 1) {
        labels.set(mac.environmentId, "Remote Mac");
      } else {
        labels.set(
          mac.environmentId,
          `Remote Mac ${remoteSensitiveIds.indexOf(mac.environmentId) + 1}`,
        );
      }
    }
    return labels;
  }, [macs]);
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
              <SelectValue>{macPickerLabels.get(selected.environmentId) ?? "This Mac"}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {macs.map((mac) => (
                <SelectItem hideIndicator key={mac.environmentId} value={mac.environmentId}>
                  {macPickerLabels.get(mac.environmentId) ?? "This Mac"}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null
      }
    />
  );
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
  const overview = useAgentMessagesOverview(environmentId);
  const setOverview = useCallback(
    (next: MessagesOverview) => {
      webAgentMessagesController.commitOverview(environmentId, next);
    },
    [environmentId],
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const startEpoch = webAgentMessagesController.getEpoch();
    let failedCause: Cause.Cause<unknown> | null = null;
    await webAgentMessagesController.refreshMac(
      environmentId,
      async () => {
        const result = await load({ environmentId, input: {} });
        if (result._tag === "Success") {
          if (mountedRef.current && webAgentMessagesController.getEpoch() === startEpoch) {
            setLoadError(null);
          }
          return result.value;
        }
        failedCause = result.cause;
        return null;
      },
      { force: true },
    );
    if (
      failedCause !== null &&
      mountedRef.current &&
      webAgentMessagesController.getEpoch() === startEpoch
    ) {
      setLoadError(failureText(failedCause, "Couldn't load Messages."));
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
      const startEpoch = webAgentMessagesController.getEpoch();
      setConnecting(true);
      setError(null);
      const result = await connectCommand({ environmentId, input: { connected } });
      if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) return;
      setConnecting(false);
      if (result._tag === "Success") setOverview(result.value);
      else setError(failureText(result.cause, "Couldn't connect Messages."));
    },
    [connectCommand, environmentId, setOverview],
  );

  /** Saves one agent's part; turning the first agent on also connects Messages. */
  const persistAgent = useCallback(
    async (input: {
      vmAgentId: VmAgent["vmAgentId"];
      enabled: boolean;
      noteToSelf: boolean;
      contacts: ReadonlyArray<VmAgentMessagesContact>;
    }) => {
      const startEpoch = webAgentMessagesController.getEpoch();
      setError(null);
      const result = await saveAgent({ environmentId, input });
      if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) return false;
      if (result._tag !== "Success") {
        setError(failureText(result.cause, "Couldn't save."));
        return false;
      }
      setOverview(result.value);
      if (input.enabled && !result.value.bridge.connected) await connect(true);
      return true;
    },
    [connect, environmentId, saveAgent, setOverview],
  );

  if (overview === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground" role="status">
          {loadError ? <RedactedInlineText text={loadError} /> : "Loading Messages…"}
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
  const commands: MessagesCommands = { environmentId, setOverview };
  const agentName = (vmAgentId: string) =>
    agents?.find((agent) => agent.vmAgentId === vmAgentId)?.name ?? "Agent";

  return (
    <SettingsPageContainer className="gap-10">
      <header className="flex flex-col gap-3 px-3 sm:flex-row sm:items-end sm:justify-between sm:px-4">
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold tracking-[-0.03em] text-foreground">Messages</h2>
          <p className="mt-1 max-w-xl text-[13px] leading-relaxed text-muted-foreground">
            Text your agents from your phone, and let them answer the people you choose, from{" "}
            {props.remote ? (
              <>
                <RedactedInlineText
                  text={props.macLabel}
                  ariaLabel="Reveal Mac address"
                  revealTooltip="Reveal address"
                  hideTooltip="Hide address"
                />
                &apos;s
              </>
            ) : props.picker !== null && containsInlineSensitiveText(props.macLabel) ? (
              <>
                this Mac (
                <RedactedInlineText
                  text={props.macLabel}
                  ariaLabel="Reveal Mac address"
                  revealTooltip="Reveal address"
                  hideTooltip="Hide address"
                />
                )&apos;s
              </>
            ) : (
              "this Mac's"
            )}{" "}
            Messages.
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
          <RedactedInlineText text={error} />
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
            const startEpoch = webAgentMessagesController.getEpoch();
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
            if (!mountedRef.current || webAgentMessagesController.getEpoch() !== startEpoch) return;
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
          description={
            <>
              While this is on, agents you authorize hear new texts on{" "}
              <RedactedInlineText
                text={where}
                ariaLabel="Reveal Mac address"
                revealTooltip="Reveal address"
                hideTooltip="Hide address"
              />{" "}
              the moment they arrive. Direct chats from anyone you haven't added, group chats
              without group access enabled, and reactions never reach an agent.
            </>
          }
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
