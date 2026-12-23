import type {
  OrchestratorAuthority,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts";

import type { ThreadSnapshot } from "../events";
import type { ThreadHistoryActivityInput, ThreadHistoryMessageInput } from "../threadHistory";
import type { ProjectReference } from "@t3tools/shared/threadRouting";
import type { OrchestratorToolLogEntry } from "../toolRegistry";
import type { OrchestratorTerminalRecord } from "../terminals";
import type { ProposedPlanInput } from "../proposedPlan";

// ── Inspection reports ───────────────────────────────────────────

/** What the orchestrator can see about its own configuration. */
export interface OrchestratorSelfReport {
  /** Model the *running* voice session was started with. */
  readonly activeModel: string;
  /** Model currently saved in settings — may differ from {@link activeModel}. */
  readonly configuredModel: string;
  readonly activeVoice: string;
  readonly configuredVoice: string;
  readonly activeProvider?: string;
  readonly configuredProvider?: string;
  readonly language: string;
  readonly authority: OrchestratorAuthority;
  readonly confirmDestructiveActions: boolean;
  /**
   * True when settings have been edited since the voice session started. The
   * token is minted from settings when a session begins, so an edit lands on
   * the next session rather than the running one — no app restart involved.
   */
  readonly restartRequiredToApply: boolean;
}

export interface OrchestratorRuntimeReport {
  readonly appVersion: string;
  readonly environments: ReadonlyArray<{
    readonly name: string;
    readonly reachable: boolean;
    readonly threadCount: number;
  }>;
  readonly threadCounts: {
    readonly total: number;
    readonly working: number;
    readonly idle: number;
    readonly error: number;
    readonly unreachable: number;
  };
}

/**
 * What the user has spent, from the two places it is counted.
 *
 * Deliberately two independent halves, because they are not comparable and
 * running them together would be a lie: `providers` is quota the provider
 * itself reports against a plan, and `voice` is an estimate this app derives
 * from token counts on this machine alone. Someone asking "how much have I
 * used" usually means the first; someone asking what the orchestrator costs
 * means the second.
 */
export interface OrchestratorUsageReport {
  readonly providers: ReadonlyArray<{
    readonly name: string;
    /** "unsupported" means the provider does not report quota, not that it is idle. */
    readonly state: "available" | "stale" | "unavailable" | "unsupported";
    readonly reportedAt: string | null;
    readonly windows: ReadonlyArray<{
      readonly label: string;
      readonly usedPercent: number | null;
      readonly resetsAt: string | null;
      readonly detail: string | null;
    }>;
  }>;
  readonly voice: {
    readonly today: OrchestratorUsagePeriod;
    readonly month: OrchestratorUsagePeriod;
    readonly allTime: OrchestratorUsagePeriod;
  };
}

export interface OrchestratorUsagePeriod {
  /** Audio tokens are duration-encoded, so minutes are the honest unit. */
  readonly spokenMinutes: number;
  /** Null when any model in the period has no published rate. */
  readonly estimatedCostUsd: number | null;
  readonly models: ReadonlyArray<string>;
}

// ── Thread settings ──────────────────────────────────────────────

export const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export const INTERACTION_MODES: ReadonlyArray<ProviderInteractionMode> = [
  "default",
  "plan",
  "agent",
];

export interface ThreadSettingsRequest {
  readonly model?: string;
  readonly provider?: string;
  readonly effort?: string;
  readonly accessMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

export interface ThreadSettingsChange {
  readonly field: "model" | "provider" | "effort" | "accessMode" | "interactionMode";
  readonly from: string;
  readonly to: string;
  /**
   * When the change reaches the agent. Access mode restarts the live provider
   * session from its resume cursor, so it bites at once; model, effort and
   * interaction mode are cached and picked up when the next turn starts.
   */
  readonly effectiveOn: "immediately" | "next-turn";
}

export interface ThreadSettingsPlan {
  readonly changes: ReadonlyArray<ThreadSettingsChange>;
  /** Blocking problems. A non-empty list means nothing will be applied. */
  readonly rejections: ReadonlyArray<string>;
  /** Non-blocking caveats the user should hear before agreeing. */
  readonly warnings: ReadonlyArray<string>;
  readonly raisesPermissions: boolean;
}

// ── Tool context & execution contracts ───────────────────────────

export interface OrchestratorToolContext {
  /** Live world, keyed by `environmentId:threadId`. */
  readonly world: ReadonlyMap<string, ThreadSnapshot>;
  readonly authority: OrchestratorAuthority;
  /**
   * Enforced here, not merely asked for in the prompt. Interrupting and
   * changing settings are the actions that disturb in-flight work, and a
   * misheard thread name should not be able to reach them — so the first call
   * reports what would happen and the model has to come back with an explicit
   * confirmation.
   */
  readonly confirmDestructiveActions: boolean;
  readonly sendToThread: (input: {
    environmentId: string;
    threadId: string;
    message: string;
    /** Overrides the thread's own mode for this turn; see plan approval. */
    interactionMode?: string;
    /** False for bookkeeping turns that must not promise a spoken report. */
    awaited?: boolean;
    /** Spoken stand-in for the message when the message is machine text. */
    requestLabel?: string;
    /** The plan this turn implements; the server records it as implemented. */
    sourceProposedPlanId?: string;
  }) => Promise<void>;
  readonly interruptThread: (input: { environmentId: string; threadId: string }) => Promise<void>;
  readonly renameThread: (input: {
    environmentId: string;
    threadId: string;
    title: string;
  }) => Promise<void>;
  /** Projects available to start new work in. */
  readonly listProjects: () => ReadonlyArray<ProjectReference>;
  /**
   * Links an existing folder as a project.
   *
   * Never creates the directory — a path that is not there is an error the user
   * hears, not an empty folder they did not ask for. That distinction is the
   * whole reason this is safe enough to expose to voice.
   */
  readonly createProject: (input: {
    readonly path: string;
    readonly name?: string;
  }) => Promise<{ readonly projectId: string; readonly title: string }>;
  readonly createThread: (input: {
    environmentId: string;
    projectId: string;
    title: string;
    message: string;
  }) => Promise<void>;
  /**
   * Records the settled flag. Deliberately does not archive: settling marks a
   * thread as dealt with, it does not remove it from view.
   */
  readonly setThreadSettled: (input: {
    environmentId: string;
    threadId: string;
    settled: boolean;
  }) => Promise<{ readonly deferred: boolean }>;
  readonly createSideChat: (input: {
    environmentId: string;
    threadId: string;
    title: string;
    message: string;
  }) => Promise<void>;
  /**
   * Loads one thread's stored conversation. Read-only, and the same snapshot
   * endpoint the UI itself renders a thread from.
   */
  readonly readThread: (input: { environmentId: string; threadId: string }) => Promise<{
    readonly messages: ReadonlyArray<ThreadHistoryMessageInput>;
    readonly activities: ReadonlyArray<ThreadHistoryActivityInput>;
  }>;
  /**
   * A host lookup: reaches every computer connected to the host and the web,
   * which this client's own thread list cannot. Answers with JSON text.
   */
  readonly lookup: (name: string, args: Record<string, unknown>) => Promise<string>;
  /**
   * Read-only project inspection. Paths are confined to the project's own
   * workspace root by the server, so nothing here can reach outside a project
   * the user already has open.
   */
  readonly inspectProject: (input: {
    environmentId: string;
    projectId: string;
    action: "list" | "read" | "find" | "search";
    path?: string;
    query?: string;
  }) => Promise<unknown>;
  /**
   * Ends or silences the voice session because the user said so. Hands-free is
   * the whole point: telling someone on a walk to reach for a button is not an
   * answer.
   */
  readonly endVoiceSession: (mode: "stop" | "hush") => void;
  /** Turns spoken news of other chats off or on until the call ends. */
  readonly setOtherNews: (wanted: boolean) => void;
  /**
   * Persists a new voice. Takes effect on the next session, because the voice
   * is minted with the session token rather than being changeable in flight.
   */
  readonly setOrchestratorVoice: (voice: string) => Promise<void>;
  readonly describeSelf: () => OrchestratorSelfReport;
  readonly describeRuntime: () => OrchestratorRuntimeReport;
  /** Provider quota and the orchestrator's own spend. Read-only. */
  readonly describeUsage: () => OrchestratorUsageReport;
  /**
   * Reads one thread's outstanding proposed plans. Called only for a thread
   * that is actually stopped on one, so the common path stays synchronous.
   */
  readonly readProposedPlans: (input: {
    environmentId: string;
    threadId: string;
  }) => Promise<ReadonlyArray<ProposedPlanInput>>;
  /** Closes a thread's plan without implementing it. Sends the thread nothing. */
  readonly closeProposedPlan: (input: {
    environmentId: string;
    threadId: string;
    planId: string;
  }) => Promise<void>;
  /**
   * Opens a web address on the user's screen. The only capability that reaches
   * outside the app, and deliberately the narrowest one that answers "put that
   * on" — a URL from a fixed catalog, handed to the browser. It cannot run a
   * command, launch an application, or touch a file.
   */
  readonly openWebsite: (url: string) => Promise<void>;
  /**
   * Runs a shell command on the host and returns what it printed.
   *
   * Read-only is asked of the model in the tool description rather than
   * enforced here; the server refuses only irreversible actions. See
   * `readOnlyCommand.ts` on the server for why an allowlist was dropped.
   */
  readonly runCommand: (input: {
    readonly command: string;
    readonly cwd?: string;
  }) => Promise<OrchestratorCommandResult>;
  /**
   * Live terminals across connected environments. Read does not spawn a pane;
   * write types into an existing one.
   */
  readonly listTerminals: () => Promise<ReadonlyArray<OrchestratorTerminalRecord>>;
  readonly readTerminal: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly terminalId: string;
  }) => Promise<{ readonly history: string; readonly status: string; readonly label: string }>;
  readonly writeTerminal: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly terminalId: string;
    readonly data: string;
  }) => Promise<void>;
  /** Validates a settings request against the provider catalog. Never throws. */
  readonly planThreadSettings: (input: {
    thread: ThreadSnapshot;
    request: ThreadSettingsRequest;
  }) => ThreadSettingsPlan;
  readonly applyThreadSettings: (input: {
    thread: ThreadSnapshot;
    request: ThreadSettingsRequest;
    plan: ThreadSettingsPlan;
    applyNow: boolean;
  }) => Promise<void>;
  /** Records every call for the settings pane and the console. */
  readonly onToolCall?: (entry: OrchestratorToolLogEntry) => void;
}

export class OrchestratorToolError extends Error {}

/** Public shape returned to the model — deliberately small and id-light. */
export type OrchestratorCommandResult =
  | { readonly refused: true; readonly reason: string }
  | {
      readonly refused: false;
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
      readonly timedOut: boolean;
      readonly truncated: boolean;
    };

export interface SpokenThreadSummary {
  readonly threadId: string;
  readonly title: string;
  readonly status: string;
  readonly waitingOn: string;
  readonly isWorking: boolean;
  /**
   * Which model the thread runs on. Without this the orchestrator was asked
   * "what model is it using?" and, having no field for it, invented an
   * explanation about the model appearing later.
   */
  readonly model: string;
  readonly provider: string;
  readonly accessMode: string;
  readonly interactionMode: string;
  /**
   * Thinking effort, or "default" when the provider was left on its own.
   *
   * `update_thread_settings` could set this from the start, but nothing ever
   * reported it back — so the orchestrator could change a thread's effort and
   * then be unable to answer "what is it set to?", including about a change it
   * had just made itself.
   */
  readonly effort: string;
  /** Whether the user has marked this thread finished. */
  readonly settled: boolean;
  /**
   * Which project the thread belongs to. Titles alone cannot separate three
   * threads all called "Acme Medical"; the project is the second axis that can.
   */
  readonly project: string;
  /**
   * Whether this is a side chat, and what it hangs off.
   *
   * Reported on every thread rather than only when true: an absent field reads
   * to the model as "unknown", and it answered "is that a side chat?" by
   * guessing from the title. `sideChatOf` carries the parent's *title* because
   * that is the only handle the user has — they have never seen its id.
   */
  readonly isSideChat: boolean;
  readonly sideChatOf?: string;
  /**
   * Name of the named background agent whose chat this is — "Scout".
   * Present only on actual agents: interaction mode cannot
   * answer this (an agent's chat often runs in default mode), and without the
   * field the orchestrator described the user's agents as ordinary threads.
   */
  readonly backgroundAgent?: string;
  /**
   * Why the thread failed, in the provider's own words. Present only when
   * something actually failed — "it failed" without this was the entire
   * complaint about failure reporting.
   */
  readonly error?: string;
  /** Coarse classification of {@link error}, e.g. an auth or usage-limit failure. */
  readonly failureKind?: string;
  /** ISO timestamp of when the failure was recorded. Present only with {@link error}. */
  readonly errorAt?: string;
  /**
   * That timestamp as something speakable — "12 minutes ago". The model reading
   * an ISO string out loud is unusable, and asking it to subtract two datetimes
   * in its head is a reliable way to get a confidently wrong number.
   */
  readonly errorAge?: string;
  /** Terminals currently open on this thread. Empty when none. */
  readonly terminals: ReadonlyArray<{
    readonly terminalId: string;
    readonly label: string;
    readonly status: string;
    readonly hasRunningSubprocess: boolean;
  }>;
}

export type ToolOutcome = OrchestratorToolLogEntry["outcome"];

export interface ToolResult {
  readonly value: unknown;
  readonly outcome: ToolOutcome;
  readonly detail: string;
}

export interface OrchestratorToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}
