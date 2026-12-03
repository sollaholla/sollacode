import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PhoneIcon, PhoneOffIcon } from "lucide-react";

import { useAgentRecord } from "../../agentCall/agentCallData";
import { useAgentCallContext } from "../../agentCall/AgentCallProvider";
import { AgentGlyph } from "../agents/AgentGlyph";

export function ComposerAgentCall({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const api = useAgentCallContext();
  const call = api?.ringingInComposer(environmentId, threadId) ?? null;
  const agent = useAgentRecord(call === null ? null : environmentId, call?.vmAgentId ?? null);
  if (api === null || call === null) return null;

  return (
    <div className="mb-2 flex min-w-0 items-center gap-2.5 rounded-2xl border border-border bg-popover px-3 py-2 shadow-md">
      <AgentGlyph
        agentId={call.vmAgentId}
        avatarColor={agent?.avatarColor ?? null}
        online
        mood="waiting"
        className="size-8 shrink-0"
      />
      <div role="status" className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold">
          {agent?.name ?? "Your agent"} is calling
        </div>
        {call.topic ? (
          <div className="truncate text-xs text-muted-foreground">{call.topic}</div>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Decline call"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-destructive text-white hover:brightness-110"
        onClick={() => api.decline(environmentId, call.callId)}
      >
        <PhoneOffIcon className="size-4" />
      </button>
      <button
        type="button"
        aria-label="Answer call"
        className="grid size-9 shrink-0 place-items-center rounded-full bg-green-700 text-white hover:brightness-110"
        onClick={() => api.answer(environmentId, call, agent)}
      >
        <PhoneIcon className="size-4" />
      </button>
    </div>
  );
}
