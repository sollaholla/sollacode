/**
 * Read-only lookups a live voice can run itself, without waiting on a chat
 * turn. The host runs them (`apps/server/src/voice/VoiceLookups.ts`), so they
 * see every thread on this computer and on the computers connected to it. What
 * a voice may change is kept apart, in `apps/server/src/voice/voiceActions.ts`.
 */

/** The function tool the Grok engine and the host's fast path both understand. */
export interface VoiceLookupTool {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

const ENVIRONMENT_PARAMETER = {
  environmentId: {
    type: "string",
    description:
      "The computer a thread is on, copied from its list_threads row. Omit for this computer.",
  },
} as const;

const CURSOR_PARAMETER = {
  cursor: {
    type: "string",
    description: "nextCursor from the previous page. Omit for the first page.",
  },
} as const;

export const VOICE_LOOKUP_TOOLS: ReadonlyArray<VoiceLookupTool> = [
  {
    type: "function",
    name: "list_threads",
    description:
      "List the person's threads on this computer and on connected computers, newest first, with each thread's status. Use it to find a thread's id before reading it.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Only threads whose title, project or computer contains this text.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_thread",
    description:
      "Read one thread's messages, newest first, a page at a time. Name it with threadId, or with name when you only know what the person called it. Pass query to find text inside it. Follow nextCursor for older messages.",
    parameters: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "The thread's id from list_threads." },
        name: {
          type: "string",
          description: "What the person called the thread, its project or its agent.",
        },
        ...ENVIRONMENT_PARAMETER,
        query: { type: "string", description: "Only messages containing this text." },
        ...CURSOR_PARAMETER,
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "search_threads",
    description:
      "Search what every thread has said, on this computer and on connected computers, most recently active threads first. Use it when the person remembers something but not where it was. Follow nextCursor to search further back.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The text to look for." },
        ...ENVIRONMENT_PARAMETER,
        ...CURSOR_PARAMETER,
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_projects",
    description:
      "List the person's projects on this computer and on connected computers. Projects on this computer that have a Vibe board come with its state and how many tickets are at each stage.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Only projects whose name or computer contains this text.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_board",
    description:
      "Read a project's Vibe board on this computer: whether it runs, and each ticket's stage and what it waits for. Pass ticket to read one ticket in full with its latest notes.",
    parameters: {
      type: "object",
      properties: {
        project: { type: "string", description: "The project's name, as the person said it." },
        ticket: { type: "string", description: "The ticket's title, or words from it." },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
];

/** Answers from the web on engines with no search of their own. */
export const VOICE_WEB_SEARCH_TOOL: VoiceLookupTool = {
  type: "function",
  name: "web_search",
  description:
    "Search the internet for current facts: news, prices, weather, documentation, anything not in the person's workspace.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "What to find out." } },
    required: ["query"],
    additionalProperties: false,
  },
};

export const VOICE_LOOKUP_NAMES: ReadonlySet<string> = new Set([
  ...VOICE_LOOKUP_TOOLS.map((tool) => tool.name),
  VOICE_WEB_SEARCH_TOOL.name,
]);
