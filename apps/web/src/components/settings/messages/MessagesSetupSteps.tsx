import type {
  MessagesOverview,
  MessagesPrivacyPane,
  VmAgent,
  VmAgentMessagesAccess,
} from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../../lib/utils";
import { AgentGlyph } from "../../agents/AgentGlyph";
import { Button } from "../../ui/button";
import { RedactedInlineText } from "../RedactedSensitiveText";

const ACCESS_TEXT: Record<VmAgentMessagesAccess, string> = {
  granted: "Allowed",
  denied: "Not allowed yet",
  unknown: "Not checked yet",
};

/** The setup, in the order it has to happen. Hidden once everything is done. */
export function SetupSteps(props: {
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
  const onMac = props.remote ? (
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
  ) : null;
  return (
    <section aria-labelledby="messages-setup" className="flex flex-col gap-3">
      <h2
        id="messages-setup"
        className="px-1 text-[15px] font-semibold tracking-[-0.02em] text-foreground"
      >
        Set up
      </h2>
      <ol className="flex flex-col gap-2">
        <Step
          index={1}
          done={host.read === "granted"}
          title="Let Solla read your texts"
          detail={
            host.read === "granted" ? (
              "Full Disk Access is on."
            ) : (
              <>
                Turn on Full Disk Access for Solla Code in System Settings{onMac}. Your Messages
                history is in a protected folder.
              </>
            )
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
            host.send === "granted" ? (
              "Solla Code may control Messages."
            ) : host.send === "denied" ? (
              <>Turn on Messages under Solla Code in Automation{onMac}.</>
            ) : props.connecting ? (
              <>
                Checking… If macOS asks{onMac} whether Solla Code may control Messages, choose
                Allow.
              </>
            ) : (
              `macOS asks once whether Solla Code may control Messages. ${ACCESS_TEXT[host.send]}.`
            )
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
  readonly detail: ReactNode;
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
