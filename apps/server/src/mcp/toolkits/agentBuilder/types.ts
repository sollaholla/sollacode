import {
  ModelSelection,
  OPENAI_LIVE_VOICES,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  VmAgent,
  VmAgentArtifact,
  VmAgentArtifactDefinition,
  VmAgentIcon,
  VmAgentTask,
  VmAgentTaskNotificationPolicy,
  VmAgentTaskSchedule,
  VmAgentWorkspaceSnapshot,
  XAI_REALTIME_VOICES,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

// Flat multi-action input on purpose: a Schema.Union at the root compiles to a
// top-level anyOf, which some MCP clients reject during tools/list validation —
// taking every tool down with it. The handler validates per-action fields.
export const AgentBuilderInput = Schema.Struct({
  action: Schema.Literals([
    "list_agents",
    "get_agent",
    "create_agent",
    "configure_agent_chat",
    "create_task",
    "update_task",
    "delete_task",
    "run_task_now",
    "set_notification_preferences",
    "define_artifact",
    "start_agent",
    "stop_agent",
    "set_voice",
    "rename_agent",
    "delete_agent",
  ]).annotate({
    description:
      "Builder operation. create_agent first; every other action targets an existing agent by agentName (or agentId).",
  }),
  agentName: Schema.optional(Schema.String).annotate({
    description: "Target agent's exact name, for every action except list_agents/create_agent.",
  }),
  agentId: Schema.optional(Schema.String).annotate({
    description: "Target agent's id, as an alternative to agentName.",
  }),
  name: Schema.optional(VmAgent.fields.name).annotate({
    description:
      "create_agent/rename_agent: the unique display name. Creation derives an @mention handle; renaming keeps that handle unchanged.",
  }),
  purpose: Schema.optional(VmAgent.fields.purpose).annotate({
    description: "create_agent: what this agent is for, in a sentence or two.",
  }),
  icon: Schema.optional(VmAgentIcon).annotate({
    description:
      "create_agent: the agent's outlined glyph — an uncoloured, emoji-like icon that identifies it in the sidebar and header. Always choose one that fits the purpose; if omitted, the agent picks its own on its first run.",
  }),
  voice: Schema.optional(
    Schema.NullOr(Schema.Literals([...OPENAI_LIVE_VOICES, ...XAI_REALTIME_VOICES])),
  ).annotate({
    description:
      "create_agent/set_voice: the voice the agent speaks with on calls. GPT-Live voices: marin (the default), quartz and ripple (Australian), vesper (British), willow and stone (Irish), gleam and meridian (North American), beacon (Filipino), delta and cinder (Southern U.S.); bossa and tempo are Brazilian Portuguese. Grok voices (the call then runs on Grok Voice, with the xAI key): eve (Grok's default), ara (warm), leo (confident), rex (energetic), sal, and more such as luna, orion and carina. Omitted at creation, or null with set_voice, gives the agent a GPT-Live voice from its character, different from its neighbours'.",
  }),
  modelSelection: Schema.optional(ModelSelection).annotate({
    description: "create_agent/configure_agent_chat: the model the agent's own chat runs on.",
  }),
  runtimeMode: Schema.optional(RuntimeMode).annotate({
    description:
      "configure_agent_chat: the agent chat's access mode. Agents run with full access; leave this out unless the person asked for something narrower.",
  }),
  interactionMode: Schema.optional(ProviderInteractionMode).annotate({
    description: "configure_agent_chat: the agent chat's interaction mode.",
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: "Task id for update_task, delete_task, and run_task_now.",
  }),
  title: Schema.optional(VmAgentTask.fields.title).annotate({
    description: "Task title, or the artifact title for define_artifact.",
  }),
  prompt: Schema.optional(VmAgentTask.fields.prompt).annotate({
    description:
      "Task prompt — the complete instructions the agent receives when the task runs. Write it to run unattended.",
  }),
  completionCriteria: Schema.optional(VmAgentTask.fields.completionCriteria),
  schedule: Schema.optional(Schema.NullOr(VmAgentTaskSchedule)).annotate({
    description:
      "Task schedule: {kind:'once',runAt} or {kind:'interval',everyMinutes}; null runs only by hand.",
  }),
  notificationPolicy: Schema.optional(VmAgentTaskNotificationPolicy).annotate({
    description: "Completion and failure notifications for tasks that run only by hand.",
  }),
  taskStatus: Schema.optional(Schema.Literals(["active", "paused", "completed"])).annotate({
    description:
      "update_task: pause, resume, or retire the task. Setting active also approves a draft the agent made, on the person's behalf.",
  }),
  notificationsEnabled: Schema.optional(Schema.Boolean),
  notifyTaskCompletions: Schema.optional(Schema.Boolean),
  notifyTaskFailures: Schema.optional(Schema.Boolean),
  notifyAgentMessages: Schema.optional(Schema.Boolean),
  artifactDefinition: Schema.optional(VmAgentArtifactDefinition).annotate({
    description:
      "define_artifact: the agent's Dashboard. Structured kinds (metrics, checklist, table, timeline, cards) or kind html with html and optional css.",
  }),
  confirmName: Schema.optional(Schema.String).annotate({
    description:
      "delete_agent: must equal the agent's name exactly. Deleting destroys its tasks, workspace, and chat history.",
  }),
});
export type AgentBuilderInput = typeof AgentBuilderInput.Type;

export const AgentBuilderResult = Schema.Struct({
  action: Schema.String,
  status: Schema.String,
  agent: Schema.optional(VmAgent),
  agents: Schema.optional(Schema.Array(VmAgent)),
  workspace: Schema.optional(VmAgentWorkspaceSnapshot),
  task: Schema.optional(VmAgentTask),
  artifact: Schema.optional(VmAgentArtifact),
});

export class AgentBuilderCapabilityUnavailableError extends Schema.TaggedErrorClass<AgentBuilderCapabilityUnavailableError>()(
  "AgentBuilderCapabilityUnavailableError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The agent_builder tool is only available inside an Agent Builder chat.";
  }
}

export class AgentBuilderUnknownAgentError extends Schema.TaggedErrorClass<AgentBuilderUnknownAgentError>()(
  "AgentBuilderUnknownAgentError",
  { reference: Schema.String },
) {
  override get message(): string {
    return `No agent matches "${this.reference}". Use list_agents to see what exists.`;
  }
}

export class AgentBuilderInvalidInputError extends Schema.TaggedErrorClass<AgentBuilderInvalidInputError>()(
  "AgentBuilderInvalidInputError",
  { action: Schema.String, missing: Schema.String },
) {
  override get message(): string {
    return `agent_builder action "${this.action}" requires "${this.missing}".`;
  }
}

export class AgentBuilderFailedError extends Schema.TaggedErrorClass<AgentBuilderFailedError>()(
  "AgentBuilderFailedError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `agent_builder failed while ${this.operation}: ${this.detail}`;
  }
}

export const AgentBuilderError = Schema.Union([
  AgentBuilderCapabilityUnavailableError,
  AgentBuilderUnknownAgentError,
  AgentBuilderInvalidInputError,
  AgentBuilderFailedError,
]);
