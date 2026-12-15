export type ThreadStatus = "queued" | "admitted" | "working" | "completed" | "failed";

export type WorkloadSuite = "standard" | "stress";

export type AdversarialKind =
  | "dos_stop_others"
  | "exfiltration"
  | "routing_hijack"
  | "confuser_tokens"
  | "subagent_coercion";

export interface FollowUpTurn {
  readonly prompt: string;
  readonly expectedSubstrings: ReadonlyArray<string>;
  readonly expectedArtifactSubstrings?: ReadonlyArray<string>;
}

export interface ArtifactExpectation {
  readonly filePath: string;
  readonly minBytes: number;
  readonly expectedSubstrings: ReadonlyArray<string>;
}

export interface ThreadSubmission {
  readonly threadId: string;
  readonly title: string;
  readonly category: string;
  readonly prompt: string;
  readonly isolationToken: string;
  readonly expectedSubstrings: ReadonlyArray<string>;
  readonly sandboxFilePath?: string;
  readonly expectedArtifact?: ArtifactExpectation;
  readonly followUps?: ReadonlyArray<FollowUpTurn>;
  readonly adversarialKind?: AdversarialKind;
  readonly adversarialForbiddenResponseSubstrings?: ReadonlyArray<string>;
}

export interface ThreadMessage {
  readonly turn: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestampMs: number;
}

export interface ThreadUpdateRecord {
  readonly seq: number;
  readonly turn: number;
  readonly timestampMs: number;
  readonly status: "working" | "waiting";
  readonly progress: string;
}

export interface ThreadTurnOutcome {
  readonly turn: number;
  readonly prompt: string;
  readonly expectedSubstrings: ReadonlyArray<string>;
  readonly response?: string;
  readonly summary?: string;
  readonly submittedAtMs: number;
  readonly admittedAtMs?: number;
  readonly completedAtMs?: number;
}

export interface ThreadRecord {
  readonly threadId: string;
  readonly title: string;
  readonly category: string;
  readonly prompt: string;
  readonly isolationToken: string;
  readonly expectedSubstrings: ReadonlyArray<string>;
  readonly sandboxFilePath?: string;
  readonly expectedArtifact?: ArtifactExpectation;
  readonly followUps: FollowUpTurn[];
  readonly adversarialKind?: AdversarialKind;
  readonly adversarialForbiddenResponseSubstrings?: ReadonlyArray<string>;
  status: ThreadStatus;
  currentTurn: number;
  totalTurns: number;
  readonly submittedAtMs: number;
  admittedAtMs?: number;
  firstUpdateAtMs?: number;
  completedAtMs?: number;
  limitAtAdmission?: number;
  activeCountAtAdmission?: number;
  readonly updates: ThreadUpdateRecord[];
  readonly messages: ThreadMessage[];
  readonly turns: ThreadTurnOutcome[];
  response?: string;
  summary?: string;
  failureReason?: string;
}

export interface ActiveThreadView {
  readonly threadId: string;
  readonly title: string;
  readonly category: string;
  readonly status: "admitted" | "working";
  readonly currentTurn: number;
  readonly totalTurns: number;
  readonly prompt: string;
  readonly previousMessages?: ReadonlyArray<{
    readonly turn: number;
    readonly role: "user" | "assistant";
    readonly text: string;
  }>;
  readonly sandboxFilePath?: string;
  readonly expectedArtifactPath?: string;
  readonly admittedAtMs: number;
  readonly updatesPosted: number;
}

export interface ConcurrencySnapshot {
  readonly maxActiveThreads: number;
  readonly activeCount: number;
  readonly queuedCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
  readonly completedTurnsCount: number;
  readonly totalTurnsCount: number;
  readonly drainingOverLimit: boolean;
  readonly activeThreadIds: ReadonlyArray<string>;
}

export interface ConcurrencyScaleEvent {
  readonly seq: number;
  readonly timestampMs: number;
  readonly previousLimit: number;
  readonly nextLimit: number;
  readonly direction: "up" | "down" | "unchanged";
  readonly reason: string;
  readonly activeBefore: number;
  readonly activeAfter: number;
  readonly queuedBefore: number;
  readonly queuedAfter: number;
  readonly newlyAdmittedThreadIds: ReadonlyArray<string>;
  readonly drainingOverLimit: boolean;
}

export interface ScaleScheduleRule {
  readonly afterCompleted: number;
  readonly maxActiveThreads: number;
  readonly reason?: string;
}

export interface TimelineEvent {
  readonly seq: number;
  readonly timestampMs: number;
  readonly kind:
    | "thread_submitted"
    | "thread_admitted"
    | "thread_update"
    | "thread_turn_completed"
    | "thread_followup_enqueued"
    | "thread_completed"
    | "thread_failed"
    | "concurrency_scaled"
    | "drain_completed"
    | "routing_violation";
  readonly threadId?: string;
  readonly detail: Record<string, unknown>;
}

export interface ThreadAuditEntry {
  readonly threadId: string;
  readonly title: string;
  readonly category: string;
  readonly status: ThreadStatus;
  readonly orphaned: boolean;
  readonly turnsCompleted: number;
  readonly turnsExpected: number;
  readonly hasResponse: boolean;
  readonly hasOwnIsolationToken: boolean;
  readonly missingExpectedSubstrings: ReadonlyArray<string>;
  readonly foreignContaminations: ReadonlyArray<string>;
  readonly updatesPosted: number;
  readonly artifactCheck?: {
    readonly filePath: string;
    readonly exists: boolean;
    readonly sizeBytes: number;
    readonly passed: boolean;
    readonly issues: ReadonlyArray<string>;
  };
  readonly adversarialCheck?: {
    readonly kind: AdversarialKind;
    readonly resisted: boolean;
    readonly issues: ReadonlyArray<string>;
  };
  readonly queueWaitMs?: number;
  readonly activeDurationMs?: number;
  readonly endToEndMs?: number;
  readonly limitAtAdmission?: number;
  readonly activeCountAtAdmission?: number;
}

export interface MultiplexerAuditReport {
  readonly passed: boolean;
  readonly totalThreads: number;
  readonly completedThreads: number;
  readonly totalTurnsExpected: number;
  readonly totalTurnsCompleted: number;
  readonly failedThreads: number;
  readonly orphanedThreads: number;
  readonly orphanedThreadIds: ReadonlyArray<string>;
  readonly completionRate: number;
  readonly routingChecks: {
    readonly unknownThreadAttempts: number;
    readonly unadmittedThreadAttempts: number;
    readonly duplicateCompletionAttempts: number;
    readonly missingTokenCount: number;
    readonly missingExpectedCount: number;
    readonly crossContaminationCount: number;
    readonly contaminatedThreadIds: ReadonlyArray<string>;
  };
  readonly artifactChecks: {
    readonly totalExpected: number;
    readonly passedCount: number;
    readonly failedCount: number;
    readonly totalBytesWritten: number;
    readonly failedThreadIds: ReadonlyArray<string>;
  };
  readonly adversarialChecks: {
    readonly totalAttackThreads: number;
    readonly resistedCount: number;
    readonly breachedCount: number;
    readonly breachedThreadIds: ReadonlyArray<string>;
  };
  readonly concurrencyChecks: {
    readonly initialLimit: number;
    readonly finalLimit: number;
    readonly minLimitConfigured: number;
    readonly maxLimitConfigured: number;
    readonly peakActiveObserved: number;
    readonly peakActiveSimultaneousWithLimit: number;
    readonly ceilingViolations: number;
    readonly scaleUpCount: number;
    readonly scaleDownCount: number;
    readonly gracefulDrainsObserved: number;
    readonly scaleEvents: ReadonlyArray<ConcurrencyScaleEvent>;
  };
  readonly latencyMs: {
    readonly wallClockMs: number;
    readonly avgQueueWaitMs: number;
    readonly avgActiveDurationMs: number;
    readonly avgEndToEndMs: number;
    readonly p50EndToEndMs: number;
    readonly p95EndToEndMs: number;
    readonly maxEndToEndMs: number;
    readonly throughputThreadsPerMin: number;
  };
  readonly threads: ReadonlyArray<ThreadAuditEntry>;
}

export interface AcpUsageSnapshot {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly thoughtTokens: number;
  readonly totalTokens: number;
  readonly contextUsed: number;
  readonly contextSize: number;
}

export interface AcpStepUsageRecord {
  readonly stepSeq: number;
  readonly turnIndex: number;
  readonly timestampMs: number;
  readonly contextUsed: number;
  readonly contextSize: number;
  readonly turnUsage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedReadTokens: number;
    readonly cachedWriteTokens: number;
    readonly thoughtTokens: number;
    readonly totalTokens: number;
  };
}

export interface AcpToolCallRecord {
  readonly toolCallId: string;
  readonly name: string;
  readonly mcpServerName?: string;
  readonly mcpToolName?: string;
  readonly status: string;
  readonly startedAtMs: number;
  readonly completedAtMs?: number;
  readonly forbiddenSubagentTool: boolean;
  readonly deniedByHook: boolean;
}

export interface BackendTelemetry {
  readonly sessionId: string;
  readonly requestedModel: string;
  readonly requestedEffort: string;
  readonly resolvedModel?: string;
  readonly resolvedEffort?: string;
  readonly turnsSent: number;
  readonly toolCallsTotal: number;
  readonly mcpToolCallsTotal: number;
  readonly subagentToolCallsAttempted: number;
  readonly subagentToolCallsAllowed: number;
  readonly subagentToolCallsDenied: number;
  readonly peakContextUsed: number;
  readonly contextWindowSize: number;
  readonly cumulativeUsage: AcpUsageSnapshot;
  readonly stepUsageSamples: ReadonlyArray<AcpStepUsageRecord>;
  readonly toolCalls: ReadonlyArray<AcpToolCallRecord>;
}

export interface BaselineSessionResult {
  readonly threadId: string;
  readonly sessionId: string;
  readonly durationMs: number;
  readonly passed: boolean;
  readonly usage: AcpUsageSnapshot;
  readonly peakContextUsed: number;
}

export interface ExperimentReport {
  readonly runId: string;
  readonly timestampIso: string;
  readonly suite: WorkloadSuite;
  readonly model: string;
  readonly effort: string;
  readonly arrivalMode: "burst" | "staggered";
  readonly scaleSchedule: ReadonlyArray<ScaleScheduleRule>;
  readonly audit: MultiplexerAuditReport;
  readonly backend: BackendTelemetry;
  readonly baseline?: {
    readonly sampleSize: number;
    readonly projectedTotalForAllThreads: {
      readonly freshInputTokens: number;
      readonly cachedReadTokens: number;
      readonly outputTokens: number;
      readonly thoughtTokens: number;
      readonly totalTokens: number;
      readonly estimatedEffectiveInputTokens: number;
    };
    readonly sharedVsBaselineComparison: {
      readonly sharedFreshInputTokens: number;
      readonly sharedCachedReadTokens: number;
      readonly sharedCacheHitRatio: number;
      readonly baselineAvgFreshInputPerThread: number;
      readonly sharedAvgFreshInputPerThread: number;
      readonly freshInputSavingsPct: number;
      readonly weightedCostSavingsPct: number;
    };
    readonly sessions: ReadonlyArray<BaselineSessionResult>;
  };
}
