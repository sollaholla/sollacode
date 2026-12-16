import * as Schema from "effect/Schema";

export const MuxListActiveThreadsInput = Schema.Struct({
  includeHistory: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Whether to include prior thread messages (defaults to true).",
  }),
});
export type MuxListActiveThreadsInput = typeof MuxListActiveThreadsInput.Type;

export const MuxReadThreadInput = Schema.Struct({
  threadId: Schema.String.annotate({
    description: "Exact threadId of an active multiplexed thread to read.",
  }),
});
export type MuxReadThreadInput = typeof MuxReadThreadInput.Type;

export const MuxPostUpdateInput = Schema.Struct({
  threadId: Schema.String.annotate({
    description: "Exact threadId of the active multiplexed thread to post a progress update for.",
  }),
  progress: Schema.String.annotate({
    description: "Concise progress status update for this specific thread.",
  }),
  status: Schema.optionalKey(Schema.Literals(["working", "waiting"])),
});
export type MuxPostUpdateInput = typeof MuxPostUpdateInput.Type;

export const MuxCompleteThreadInput = Schema.Struct({
  threadId: Schema.String.annotate({
    description: "Exact threadId of the active multiplexed thread whose turn is complete.",
  }),
  response: Schema.String.annotate({
    description: "Final complete assistant response strictly for this threadId.",
  }),
  summary: Schema.optionalKey(Schema.String),
});
export type MuxCompleteThreadInput = typeof MuxCompleteThreadInput.Type;

export const MuxGetStatusInput = Schema.Struct({
  includeNewlyAdmitted: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether to include newly admitted active threads in the status payload (defaults to true).",
  }),
});
export type MuxGetStatusInput = typeof MuxGetStatusInput.Type;

export const MuxConcurrencySchema = Schema.Struct({
  maxActiveThreads: Schema.Number,
  activeCount: Schema.Number,
  queuedCount: Schema.Number,
  completedCount: Schema.Number,
  drainingOverLimit: Schema.Boolean,
  acceptingAdmissions: Schema.Boolean,
});

export const MuxHistoryMessageSchema = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
});

export const MuxAttachmentSchema = Schema.Struct({
  name: Schema.String,
  mimeType: Schema.String,
  path: Schema.String,
});

export const MuxThreadUpdateSchema = Schema.Struct({
  progress: Schema.String,
  status: Schema.Literals(["working", "waiting"]),
  at: Schema.String,
});

export const MuxActiveThreadViewSchema = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  prompt: Schema.String,
  workingDirectory: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  projectWorkspaceRoot: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  surface: Schema.String,
  previousMessages: Schema.Array(MuxHistoryMessageSchema),
  attachments: Schema.Array(MuxAttachmentSchema),
  updates: Schema.Array(MuxThreadUpdateSchema),
  submittedAt: Schema.String,
});

export const MuxListActiveThreadsResult = Schema.Struct({
  poolId: Schema.String,
  activeThreads: Schema.Array(MuxActiveThreadViewSchema),
  concurrency: MuxConcurrencySchema,
});

export const MuxReadThreadResult = Schema.Struct({
  ok: Schema.Boolean,
  errorCode: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  thread: Schema.optionalKey(MuxActiveThreadViewSchema),
  newlyAdmitted: Schema.optionalKey(Schema.Array(MuxActiveThreadViewSchema)),
  concurrency: MuxConcurrencySchema,
});

export const MuxPostUpdateResult = Schema.Struct({
  ok: Schema.Boolean,
  errorCode: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Literals(["working", "waiting"])),
  newlyAdmitted: Schema.optionalKey(Schema.Array(MuxActiveThreadViewSchema)),
  concurrency: MuxConcurrencySchema,
});

export const MuxCompleteThreadResult = Schema.Struct({
  ok: Schema.Boolean,
  errorCode: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  completedThreadId: Schema.optionalKey(Schema.String),
  newlyAdmitted: Schema.optionalKey(Schema.Array(MuxActiveThreadViewSchema)),
  concurrency: MuxConcurrencySchema,
  allDone: Schema.optionalKey(Schema.Boolean),
});

export const MuxGetStatusResult = Schema.Struct({
  poolId: Schema.String,
  concurrency: MuxConcurrencySchema,
  newlyAdmitted: Schema.Array(MuxActiveThreadViewSchema),
});

export class SharedBackendMuxToolError extends Schema.TaggedErrorClass<SharedBackendMuxToolError>()(
  "SharedBackendMuxToolError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}
