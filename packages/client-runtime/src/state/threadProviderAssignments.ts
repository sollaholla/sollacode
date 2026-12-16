import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { isAgentBuilderThreadId, isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isProviderAvailable } from "@t3tools/shared/providerDriver";
import {
  isVibeThreadId,
  MessageId,
  type ModelSelection,
  type ModelAccessPolicy,
  type RuntimeMode,
  type ServerProvider,
  type TurnId,
} from "@t3tools/contracts";
import { backgroundHeldMessageId, backgroundSendInterruption } from "@t3tools/shared/heldMessages";
import {
  buildProviderOptionSelectionsFromDescriptors,
  findEffortOptionDescriptor,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  modelAccessPoliciesAllow,
  threadModelPolicyChain,
} from "@t3tools/shared/modelAccessPolicy";
import { buildSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { isChatPauseUiSuppressed, isPausedFailedSession } from "@t3tools/shared/threadPause";
import type { EnvironmentThreadShell } from "./models.ts";
import type { SwitchCandidateStatus } from "./threadActivity.ts";

import { areModelSelectionsEqual, selectModelWithHighEffort } from "./modelSelection.ts";
import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  isSharedBackendPoolThread,
  resolveSharedBackendModelSelection,
  type SharedBackendSettingsLike,
  type SharedBackendThreadKindLike,
} from "./sharedBackendSelectors.ts";

type AssignableThreadCandidate = {
  readonly id: string;
  readonly archivedAt?: string | null | undefined;
  readonly isSideChat?: boolean | undefined;
  readonly sideChatParentThreadId?: string | null | undefined;
  readonly projectId?: string | undefined;
};

/**
 * Only active chats the user can actually work in belong in Provider
 * Assignments: hides archived threads, legacy Agent Builder threads, orphaned
 * or archived-parent side chats, and deleted-agent threads still sitting under
 * the built-in Agents project.
 */
export function isAssignableThread(
  thread: AssignableThreadCandidate,
  options: {
    readonly getThread: (id: string) => AssignableThreadCandidate | undefined;
    /** Live VM agent thread ids for this environment, or null before the agent list loads. */
    readonly liveAgentThreadIds?: ReadonlySet<string> | null;
  },
): boolean {
  if (thread.archivedAt != null) return false;
  if (isAgentBuilderThreadId(thread.id)) return false;

  const visited = new Set<string>([String(thread.id)]);
  let current: AssignableThreadCandidate = thread;
  while (current.isSideChat === true) {
    const parentId = current.sideChatParentThreadId;
    if (parentId == null || visited.has(String(parentId))) return false;
    const parent = options.getThread(String(parentId));
    if (!parent || parent.archivedAt != null || isAgentBuilderThreadId(parent.id)) return false;
    visited.add(String(parentId));
    current = parent;
  }

  if (
    current.projectId !== undefined &&
    isAgentsProjectId(current.projectId) &&
    options.liveAgentThreadIds != null &&
    !options.liveAgentThreadIds.has(String(current.id))
  ) {
    return false;
  }
  return true;
}

/**
 * Chats a bulk switch may offer or move alongside the one in view: the
 * assignable chats, minus the built-in orchestrator. The orchestrator keeps its
 * own model, is reached from its pinned row rather than any chat list, and a
 * connected computer's orchestrator is not visible here at all, so offering it
 * showed the person a chat they could not find anywhere.
 */
export function isBulkSwitchableThread(
  thread: AssignableThreadCandidate,
  options: {
    readonly getThread: (id: string) => AssignableThreadCandidate | undefined;
    readonly liveAgentThreadIds?: ReadonlySet<string> | null;
  },
): boolean {
  if (isOrchestratorThreadId(String(thread.id))) return false;
  if (isVibeThreadId(String(thread.id))) return false;
  return isAssignableThread(thread, options);
}

export function assignableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "unauthenticated" &&
    provider.models.length > 0
  );
}

export interface SharedBackendAssignmentOptions {
  readonly settings?: SharedBackendSettingsLike | null | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  /** The chat being assigned: dedicated-only chats keep their own model. */
  readonly thread?: SharedBackendThreadKindLike | undefined;
}

/** Whether an assignment onto `provider` is pinned to that provider's pool model. */
function assignsSharedModel(
  provider: ServerProvider | undefined,
  options: SharedBackendAssignmentOptions | undefined,
): boolean {
  return (
    isSharedBackendChatMode(options?.settings) &&
    isProviderSharedBackendSupported(provider) &&
    (options?.thread === undefined || isSharedBackendPoolThread(options.thread, provider))
  );
}

export function assignProvider(
  selection: ModelSelection,
  provider: ServerProvider,
  options?: SharedBackendAssignmentOptions,
): ModelSelection {
  if (options?.settings && assignsSharedModel(provider, options)) {
    const shared = resolveSharedBackendModelSelection(
      options.settings,
      options.providers ?? [provider],
      provider.instanceId,
    );
    if (shared) {
      return areModelSelectionsEqual(selection, shared) ? selection : shared;
    }
  }
  if (selection.instanceId === provider.instanceId) return selection;
  const sameModel = provider.models.find((model) => model.slug === selection.model);
  const model = sameModel ?? provider.models.find((model) => model.isDefault) ?? provider.models[0];
  if (!model) return selection;
  if (sameModel?.capabilities && selection.options) {
    const options = buildProviderOptionSelectionsFromDescriptors(
      getProviderOptionDescriptors({ caps: sameModel.capabilities, selections: selection.options }),
    );
    return { instanceId: provider.instanceId, model: model.slug, ...(options ? { options } : {}) };
  }
  return selectModelWithHighEffort(
    selection,
    { instanceId: provider.instanceId, model: model.slug },
    model.capabilities,
  );
}

export function effortForSelection(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
) {
  return findEffortOptionDescriptor(
    provider?.models.find((model) => model.slug === selection.model)?.capabilities,
  );
}

export function assignEffort(
  selection: ModelSelection,
  provider: ServerProvider | undefined,
  value: string,
  options?: SharedBackendAssignmentOptions,
): ModelSelection {
  if (options?.settings && provider && assignsSharedModel(provider, options)) {
    const shared = resolveSharedBackendModelSelection(
      options.settings,
      options.providers ?? [provider],
      provider.instanceId,
    );
    if (shared) {
      return areModelSelectionsEqual(selection, shared) ? selection : shared;
    }
    return selection;
  }
  const descriptor = effortForSelection(selection, provider);
  if (!descriptor?.options.some((option) => option.id === value)) return selection;
  const current = selection.options?.find((option) => option.id === descriptor.id)?.value;
  const effective =
    current ??
    descriptor.currentValue ??
    descriptor.options.find((item) => item.isDefault)?.id ??
    descriptor.options[0]?.id;
  if (effective === value) return selection;
  return {
    ...selection,
    options: [
      ...(selection.options ?? []).filter((option) => option.id !== descriptor.id),
      { id: descriptor.id, value },
    ],
  };
}

export type BulkAssignmentField = "provider" | "account" | "model" | "effort";
export type BulkAssignmentDraft = Readonly<Partial<Record<BulkAssignmentField, string>>>;

export function changeBulkAssignment(
  draft: BulkAssignmentDraft,
  field: BulkAssignmentField,
  value: string,
): BulkAssignmentDraft {
  switch (field) {
    case "provider":
      return { provider: value };
    case "account":
      return { provider: draft.provider ?? "", account: value };
    case "model":
      return { ...draft, model: value, effort: "" };
    case "effort":
      return { ...draft, effort: value };
  }
}

function assignBulkModel(
  selection: ModelSelection,
  provider: ServerProvider,
  draft: BulkAssignmentDraft,
): ModelSelection | undefined {
  const currentModel = provider.models.find((entry) => entry.slug === selection.model);
  const model = draft.model
    ? provider.models.find((entry) => entry.slug === draft.model)
    : (currentModel ??
      (draft.provider || draft.account
        ? (provider.models.find((entry) => entry.isDefault) ?? provider.models[0])
        : undefined));
  if (!model) return undefined;
  if (model === currentModel) return assignProvider(selection, provider);
  return selectModelWithHighEffort(
    selection,
    { instanceId: provider.instanceId, model: model.slug },
    model.capabilities,
  );
}

type AssignmentSession = Pick<
  NonNullable<EnvironmentThreadShell["session"]>,
  "status" | "activeTurnId" | "providerInstanceId"
> & {
  readonly lastError?: NonNullable<EnvironmentThreadShell["session"]>["lastError"];
};

/** The turn a chat is working through right now, or null when it is not working. */
function runningTurnId(row: { readonly session?: AssignmentSession | null }): TurnId | null {
  const session = row.session;
  return session?.status === "running" ? (session.activeTurnId ?? null) : null;
}

/**
 * True while a chat's turn runs on a different provider instance than the one
 * it would be assigned. Saving the same assignment again is then not a no-op:
 * the running work still has to move.
 */
export function runsOnAnotherInstance(
  row: { readonly session?: AssignmentSession | null },
  selection: ModelSelection,
): boolean {
  const instanceId = row.session?.providerInstanceId;
  return (
    runningTurnId(row) !== null && instanceId !== undefined && instanceId !== selection.instanceId
  );
}

/**
 * True while a chat is paused on a usage limit or resumable provider failure
 * from a different provider instance than `selection`. Saving the same
 * assignment again is then not a no-op: the paused chat still has to resume.
 */
export function pausedOnAnotherInstance(
  row: {
    readonly id?: string | null | undefined;
    readonly settledOverride?: string | null | undefined;
    readonly session?:
      | (AssignmentSession & { readonly threadId?: string | null | undefined })
      | null;
    readonly pendingWork?: unknown;
  },
  selection: ModelSelection,
): boolean {
  if (isChatPauseUiSuppressed(row)) return false;
  const instanceId = row.session?.providerInstanceId;
  return (
    isPausedFailedSession(row) && instanceId !== undefined && instanceId !== selection.instanceId
  );
}

function effectiveEffortValue(
  selection: ModelSelection,
  provider: ServerProvider,
): string | undefined {
  const descriptor = effortForSelection(selection, provider);
  if (!descriptor) return undefined;
  const selected = selection.options?.find((option) => option.id === descriptor.id)?.value;
  return (
    (typeof selected === "string" ? selected : undefined) ??
    descriptor.currentValue ??
    descriptor.options.find((option) => option.isDefault)?.id ??
    descriptor.options[0]?.id
  );
}

/** Compute dependent choices and a complete update for each compatible chat. */
export function buildBulkThreadAssignments<
  Row extends {
    id?: string;
    projectId?: string | null;
    isSideChat?: boolean;
    runtimeMode?: RuntimeMode;
    modelSelection: ModelSelection;
    session?: AssignmentSession | null;
    pendingWork?: unknown;
  },
>(
  rows: ReadonlyArray<Row>,
  providers: ReadonlyArray<ServerProvider>,
  allowed: (row: Row, provider: ServerProvider) => ServerProvider,
  draft: BulkAssignmentDraft,
  options?: {
    readonly settings?: SharedBackendSettingsLike | null | undefined;
  },
) {
  const drivers = new Set<string>();
  const accounts = new Set<string>();
  const models = new Map<string, string>();
  const efforts = new Map<string, string>();
  const changes: Array<{ row: Row; selection: ModelSelection }> = [];
  const ready = providers.filter(assignableProvider);
  const hasDraft = Boolean(draft.provider || draft.account || draft.model || draft.effort);
  const sharedBackendMode = isSharedBackendChatMode(options?.settings);

  for (const row of rows) {
    const current = row.modelSelection;
    // Side chats, agents and chats outside a provider's pooled access modes
    // keep their own model.
    const rowKind =
      row.id === undefined
        ? undefined
        : {
            id: row.id,
            projectId: row.projectId,
            isSideChat: row.isSideChat,
            runtimeMode: row.runtimeMode,
          };
    const eligible = ready
      .map((provider) => allowed(row, provider))
      .filter((provider) => provider.models.length > 0);
    const targets: ServerProvider[] = [];
    for (const provider of eligible) {
      drivers.add(provider.driver);
      if (draft.provider && provider.driver !== draft.provider) continue;
      accounts.add(provider.instanceId);
      if (
        draft.account
          ? provider.instanceId !== draft.account
          : !draft.provider && provider.instanceId !== current.instanceId
      )
        continue;
      if (provider.instanceId === current.instanceId) targets.unshift(provider);
      else targets.push(provider);
    }

    let next: ModelSelection | undefined;
    for (const target of targets) {
      if (
        sharedBackendMode &&
        isProviderSharedBackendSupported(target) &&
        (rowKind === undefined || isSharedBackendPoolThread(rowKind, target))
      ) {
        const sharedSelection = resolveSharedBackendModelSelection(
          options?.settings,
          providers,
          target.instanceId,
        );
        if (!sharedSelection) continue;
        const sharedModel = target.models.find((entry) => entry.slug === sharedSelection.model);
        if (!sharedModel) continue;

        models.set(sharedModel.slug, sharedModel.name);
        const sharedEffort = effectiveEffortValue(sharedSelection, target);
        const effortOptions = effortForSelection(sharedSelection, target)?.options ?? [];
        if (sharedEffort) {
          const matchingOption = effortOptions.find((option) => option.id === sharedEffort);
          if (matchingOption) efforts.set(matchingOption.id, matchingOption.label);
        }
        if (draft.model && draft.model !== sharedSelection.model) continue;
        if (draft.effort && draft.effort !== sharedEffort) continue;
        if (hasDraft && next === undefined) {
          next = areModelSelectionsEqual(current, sharedSelection) ? current : sharedSelection;
        }
        continue;
      }

      for (const model of target.models) models.set(model.slug, model.name);
      const selection = assignBulkModel(current, target, draft);
      if (!selection) continue;
      const effortOptions = effortForSelection(selection, target)?.options ?? [];
      for (const option of effortOptions) efforts.set(option.id, option.label);
      if (
        hasDraft &&
        next === undefined &&
        (!draft.effort || effortOptions.some((option) => option.id === draft.effort))
      ) {
        next = draft.effort ? assignEffort(selection, target, draft.effort) : selection;
      }
    }
    if (
      next !== undefined &&
      (next !== current || runsOnAnotherInstance(row, next) || pausedOnAnotherInstance(row, next))
    )
      changes.push({ row, selection: next });
  }

  return {
    providers: [...drivers],
    accounts: providers.filter((provider) => accounts.has(provider.instanceId)),
    models: [...models].map(([id, label]) => ({ id, label })),
    efforts: [...efforts].map(([id, label]) => ({ id, label })),
    changes,
  };
}

export function providerAllowedForThread(
  thread: EnvironmentThreadShell,
  provider: ServerProvider,
  policyByThread: Readonly<Record<string, ModelAccessPolicy>> | undefined,
  getThread: (id: string) => EnvironmentThreadShell | undefined,
): ServerProvider {
  if (!policyByThread || Object.keys(policyByThread).length === 0) return provider;
  const chain = threadModelPolicyChain({
    threadId: thread.id,
    policies: policyByThread,
    getParent: (id) => {
      const ancestor = getThread(id);
      return ancestor ? (ancestor.sideChatParentThreadId ?? null) : undefined;
    },
  });
  if (chain.complete && chain.policies.length === 0) return provider;
  return {
    ...provider,
    models: chain.complete
      ? provider.models.filter((model) =>
          modelAccessPoliciesAllow(chain.policies, {
            instanceId: provider.instanceId,
            model: model.slug,
          }),
        )
      : [],
  };
}

/** What the model sees, and the chat shows, for a selection applied to running work. */
function describeAssignedSelection(selection: ModelSelection): string {
  const effort = selection.options?.find(
    (option) => option.id === "reasoningEffort" || option.id === "effort",
  )?.value;
  return `${selection.model}${typeof effort === "string" && effort ? ` with ${effort} effort` : ""}`;
}

type AssignmentRow = Pick<
  EnvironmentThreadShell,
  "modelSelection" | "backgroundTasks" | "runtimeMode" | "interactionMode"
> & {
  readonly id?: string | null | undefined;
  readonly settledOverride?: string | null | undefined;
  readonly session?: (AssignmentSession & { readonly threadId?: string | null | undefined }) | null;
  readonly pendingWork?: EnvironmentThreadShell["pendingWork"];
};

/** The turn start that hands a chat's running work to its new assignment. */
export interface RunningTurnSwitch {
  readonly messageId: MessageId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: EnvironmentThreadShell["runtimeMode"];
  readonly interactionMode: EnvironmentThreadShell["interactionMode"];
  /** The server starts nothing unless this is still the chat's running turn. */
  readonly expectedActiveTurnId: TurnId;
}

/**
 * The hand-off for a chat that is working, or null when saving the assignment
 * is all there is to do. A chat that is not mid-turn is never started: its next
 * turn uses the saved assignment on its own.
 *
 * Background work is not cut short. As when the composer applies settings, the
 * hand-off is held until that work finishes.
 */
export function runningTurnSwitch(
  row: AssignmentRow,
  selection: ModelSelection,
  newId: () => string,
): RunningTurnSwitch | null {
  const expectedActiveTurnId = runningTurnId(row);
  if (expectedActiveTurnId === null) return null;
  const interruption = backgroundSendInterruption({
    hasRunningBackgroundTask: (row.backgroundTasks?.count ?? 0) > 0,
    turnRunning: true,
    providerDriver: null,
    replacesSession: true,
  });
  const id = newId();
  return {
    messageId: MessageId.make(interruption ? backgroundHeldMessageId(id, interruption) : id),
    text: buildSettingsUpdatePrompt(describeAssignedSelection(selection)),
    modelSelection: selection,
    runtimeMode: row.runtimeMode,
    interactionMode: row.interactionMode,
    expectedActiveTurnId,
  };
}

export interface ThreadAssignmentOutcome {
  /** Chats whose saved assignment changed. */
  readonly saved: number;
  /** Chats whose assignment could not be saved. */
  readonly failed: number;
  /** Working chats whose running turn was handed to the new assignment. */
  readonly switching: number;
  /** Usage-paused or failed chats resumed with the updated assignment. */
  readonly resuming: number;
}

/**
 * Saves each assignment, moves chats that are working right now, and resumes
 * chats that are paused on a usage limit or resumable provider failure.
 *
 * A saved assignment only steers a chat's next turn, so a chat mid-turn kept
 * running on its old provider until that turn ended (six minutes on 2026-11-29,
 * until the person stepped in), and usage-paused or failed chats stayed stuck
 * until opened one by one. Cleanly stopped and idle chats are only saved and
 * never started.
 */
export async function applyThreadAssignments<Row extends AssignmentRow>(
  changes: ReadonlyArray<{ readonly row: Row; readonly selection: ModelSelection }>,
  commands: {
    /** True when the server accepted the new assignment. */
    readonly save: (row: Row, selection: ModelSelection) => Promise<boolean>;
    /** True when the server accepted the hand-off of the running turn. */
    readonly switchRunningTurn: (row: Row, request: RunningTurnSwitch) => Promise<boolean>;
    /**
     * Resumes chats that were paused on a usage limit or resumable provider
     * failure after their new assignment is saved. Returns how many chats are
     * resuming.
     */
    readonly resumePaused?: (
      rows: ReadonlyArray<{ readonly row: Row; readonly selection: ModelSelection }>,
    ) => Promise<number>;
    /** The chat as it is now, not as it was when the person pressed Apply. */
    readonly latest: (row: Row) => Row | undefined;
    readonly newId: () => string;
    /**
     * Whether the server refuses a hand-off whose turn has ended. Without that
     * guard a hand-off could restart a chat that stopped in the meantime, so
     * running chats are left to pick the assignment up on their next turn.
     */
    readonly serverGuardsRunningTurn: boolean;
  },
): Promise<ThreadAssignmentOutcome> {
  let saved = 0;
  let failed = 0;
  let switching = 0;
  const paused: Array<{ readonly row: Row; readonly selection: ModelSelection }> = [];
  for (const { row, selection } of changes) {
    const needsSave = selection !== row.modelSelection;
    // Agent-mode chats roll from turn to turn, so the turn seen when Apply was
    // pressed may be gone by the time this chat's place in the list comes up.
    const turnBeforeSave = runningTurnId(commands.latest(row) ?? row);
    if (needsSave) {
      const accepted = await commands.save(row, selection).catch(() => false);
      if (!accepted) {
        failed += 1;
        continue;
      }
      saved += 1;
    }
    const now = commands.latest(row) ?? row;
    if (!isChatPauseUiSuppressed(now) && isPausedFailedSession(now)) {
      paused.push({ row: now, selection });
      continue;
    }
    if (!commands.serverGuardsRunningTurn) continue;
    const request = runningTurnSwitch(now, selection, commands.newId);
    if (request === null) continue;
    // Already on the assigned instance: only a turn that was running before the
    // save can still be on the old model or effort. One that began during the
    // save started from the new assignment.
    if (
      now.session?.providerInstanceId === selection.instanceId &&
      (!needsSave || request.expectedActiveTurnId !== turnBeforeSave)
    )
      continue;
    if (await commands.switchRunningTurn(now, request).catch(() => false)) switching += 1;
  }
  const resuming =
    paused.length > 0 && commands.resumePaused
      ? await commands.resumePaused(paused).catch(() => 0)
      : 0;
  return { saved, failed, switching, resuming };
}

/** Maps a provider driver identifier to its user-facing display label across web and mobile. */
export function formatAssignmentProviderName(driver: string): string {
  switch (driver) {
    case "claudeAgent":
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "grok":
      return "Grok";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
    case "deepcode":
      return "Deep Code";
    case "muse":
      return "Muse Code";
    case "kimi":
      return "Kimi";
    default: {
      const trimmed = driver.replace(/Agent$/i, "").trim();
      if (trimmed.length === 0) return driver;
      return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    }
  }
}

/**
 * Formats a provider account label without exposing raw email addresses or hostnames
 * in plain text on screen; falls back to a 1-based account slot number.
 */
export function formatAssignmentAccountName(
  provider: ServerProvider,
  accounts: ReadonlyArray<ServerProvider>,
): string {
  const label = provider.displayName;
  if (label && !/[.@:]/.test(label) && label !== formatAssignmentProviderName(provider.driver)) {
    return label;
  }
  return `Account ${accounts.findIndex((account) => account.instanceId === provider.instanceId) + 1}`;
}

/** One line telling the person what Apply did, separating saved, moved, and resumed. */
export function describeThreadAssignmentOutcome(
  outcome: ThreadAssignmentOutcome,
  unchanged = 0,
): string {
  const chats = (count: number) => (count === 1 ? "chat" : "chats");
  const parts: string[] = [];
  if (
    outcome.saved > 0 ||
    (outcome.failed === 0 && outcome.switching === 0 && outcome.resuming === 0)
  )
    parts.push(`${outcome.saved} ${chats(outcome.saved)} updated.`);
  if (outcome.switching > 0)
    parts.push(
      outcome.switching === 1
        ? "1 working chat is switching now."
        : `${outcome.switching} working chats are switching now.`,
    );
  if (outcome.resuming > 0)
    parts.push(
      outcome.resuming === 1
        ? "1 paused chat is resuming."
        : `${outcome.resuming} paused chats are resuming.`,
    );
  if (outcome.failed > 0) parts.push(`${outcome.failed} could not be updated.`);
  if (unchanged > 0) parts.push(`${unchanged} unchanged.`);
  return parts.join(" ");
}

function countLabel(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** One line on what a bulk switch does to the ticked chats, by state. */
export function describeBulkSwitchEffect(
  chosen: ReadonlyArray<{ readonly status?: SwitchCandidateStatus | undefined }>,
): string {
  const count = (status: SwitchCandidateStatus) =>
    chosen.filter((thread) => (thread.status ?? "paused") === status).length;
  const parts: string[] = [];
  const paused = count("paused");
  const working = count("working");
  const idle = count("idle");
  if (paused > 0)
    parts.push(`${countLabel(paused, "paused chat resumes", "paused chats resume")} one at a time`);
  if (working > 0)
    parts.push(`${countLabel(working, "working chat switches", "working chats switch")} now`);
  if (idle > 0)
    parts.push(
      `${countLabel(idle, "idle chat switches", "idle chats switch")} on its next message`,
    );
  return parts.length === 0 ? "No other chats selected." : `${parts.join(", ")}.`;
}
