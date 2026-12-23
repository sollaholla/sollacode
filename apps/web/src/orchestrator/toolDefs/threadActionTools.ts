import {
  describeProjectReference,
  resolveProjectReference,
  type ProjectReference,
} from "@t3tools/shared/threadRouting";
import { buildPlanImplementationPrompt } from "../../proposedPlan";
import { findActionablePlan, summarizeProposedPlan } from "../proposedPlan";
import { readEnum, readOptionalString, readTitle, resolveTarget } from "./helpers";
import {
  INTERACTION_MODES,
  OrchestratorToolError,
  RUNTIME_MODES,
  type OrchestratorToolContext,
  type ThreadSettingsChange,
  type ThreadSettingsRequest,
  type ToolResult,
} from "./types";

// ── Thread settings request helpers ──────────────────────────────

function buildSettingsRequest(args: Record<string, unknown>): ThreadSettingsRequest {
  const model = readOptionalString(args.model, "model");
  const provider = readOptionalString(args.provider, "provider");
  const effort = readOptionalString(args.effort, "effort");
  const accessMode = readEnum(args.accessMode, RUNTIME_MODES, "accessMode");
  const interactionMode = readEnum(args.interactionMode, INTERACTION_MODES, "interactionMode");
  return {
    ...(model === undefined ? {} : { model }),
    ...(provider === undefined ? {} : { provider }),
    ...(effort === undefined ? {} : { effort }),
    ...(accessMode === undefined ? {} : { accessMode }),
    ...(interactionMode === undefined ? {} : { interactionMode }),
  };
}

function describeChanges(changes: ReadonlyArray<ThreadSettingsChange>): string {
  return changes.map((change) => `${change.field} ${change.from} → ${change.to}`).join(", ");
}

// ── Proposed plan actions ────────────────────────────────────────

export async function handleApproveProposedPlan(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "approve the plan for");
  if (!target.ok) return target.result;
  const thread = target.thread;

  // Read raw rather than through `readActionablePlan`: the summary is built
  // for speech and drops the markdown, which is the whole payload here.
  const plans = await context.readProposedPlans({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  });
  const actionable = findActionablePlan(plans);
  if (actionable === null) {
    return {
      value: {
        approved: false,
        say: `${thread.title} has no plan waiting for approval. Say that rather than approving anything.`,
      },
      outcome: "error",
      detail: `${thread.title} (no plan)`,
    };
  }
  const plan = summarizeProposedPlan(actionable);

  // The same prompt the approve button sends, under the same mode. Sending
  // it under the thread's own mode would land in plan mode — which is what
  // the thread is in, precisely because it just proposed a plan — and
  // produce a second plan instead of the work.
  await context.sendToThread({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    message: buildPlanImplementationPrompt(actionable.planMarkdown),
    // The wake announcement quotes the request back as what the user asked
    // for; the raw message here is an entire plan document.
    requestLabel: "implement the approved plan",
    interactionMode: "default",
    // Exactly what the Implement button sends: without it the plan stayed
    // open and could be "approved" - and built - a second time.
    sourceProposedPlanId: actionable.planId,
  });

  return {
    value: {
      approved: true,
      plan: plan.title,
      say: `Approved. Say that ${thread.title} is starting on it, in a few words.`,
    },
    outcome: "ok",
    detail: `${thread.title}: ${plan.title}`,
  };
}

export async function handleCloseProposedPlan(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "close the plan for");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const actionable = findActionablePlan(
    await context.readProposedPlans({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
    }),
  );
  if (actionable === null) {
    return {
      value: {
        closed: false,
        say: `${thread.title} has no plan waiting. Say that rather than closing anything.`,
      },
      outcome: "error",
      detail: `${thread.title} (no plan)`,
    };
  }
  await context.closeProposedPlan({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    planId: actionable.planId,
  });
  const plan = summarizeProposedPlan(actionable);
  return {
    value: {
      closed: true,
      plan: plan.title,
      say: `Closed. Say that ${thread.title} is no longer waiting on it, in a few words.`,
    },
    outcome: "ok",
    detail: `${thread.title}: ${plan.title}`,
  };
}

// ── Thread messaging, lifecycle & settings actions ───────────────

export async function handleSendToThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "send to");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const message = args.message;
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new OrchestratorToolError("A message is required.");
  }

  // Sending is not destructive, and confirming every message made the
  // orchestrator exhausting to talk to. The only thing worth stopping for
  // is a target we are not actually sure of — a weak, fuzzy-only match.
  // Genuine ambiguity was already handled by resolveTarget.
  if (!target.confident && args.confirm !== true) {
    return {
      value: {
        delivered: false,
        confirmationRequired: true,
        willSendTo: {
          title: thread.title,
          project: thread.projectName,
          status: thread.isWorking ? "working" : "idle",
        },
        say: `You are fairly but not entirely sure they meant "${thread.title}"${thread.projectName.length > 0 ? ` in ${thread.projectName}` : ""}. Say which thread you are about to send to and get a quick yes, then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `unsure: would send to ${thread.title}`,
    };
  }

  await context.sendToThread({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    message,
  });
  return {
    value: {
      delivered: true,
      title: thread.title,
      project: thread.projectName,
      say: `Confirm briefly that you sent it to "${thread.title}".`,
    },
    outcome: "ok",
    detail: `sent to ${thread.title}`,
  };
}

export async function handleCreateThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const projects = context.listProjects();
  const title = readTitle(args.title);
  const message = args.message;
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new OrchestratorToolError("A first message is required.");
  }

  const requested = typeof args.project === "string" ? args.project.trim() : "";
  const projectLabels = projects.map((entry) => describeProjectReference(entry, projects));
  let project: ProjectReference;
  if (requested.length === 0) {
    // With one project there is nothing to ask about; with several there
    // genuinely is not enough context to choose.
    const only = projects[0];
    if (projects.length !== 1 || only === undefined) {
      return {
        value: {
          created: false,
          needsProject: true,
          projects: projectLabels,
          say: `Ask which project this belongs to: ${projectLabels.join(", ")}.`,
        },
        outcome: "needs-confirmation",
        detail: "project not specified",
      };
    }
    project = only;
  } else {
    const resolution = resolveProjectReference(projects, requested);
    if (resolution.kind === "ambiguous") {
      return {
        value: {
          created: false,
          needsProject: true,
          projects: resolution.candidates.map((entry) => describeProjectReference(entry, projects)),
          say: `"${requested}" matches more than one project. Ask which: ${resolution.candidates.map((entry) => describeProjectReference(entry, projects)).join(", ")}.`,
        },
        outcome: "needs-confirmation",
        detail: `"${requested}" matched several projects`,
      };
    }
    if (resolution.kind === "not-found") {
      return {
        value: {
          created: false,
          notFound: true,
          suggestions: resolution.suggestions.map((entry) =>
            describeProjectReference(entry, projects),
          ),
          say: `There is no project called "${requested}". Tell the user what does exist and ask which they meant.`,
        },
        outcome: "error",
        detail: `no project matching "${requested}"`,
      };
    }
    project = resolution.project;
  }

  await context.createThread({
    environmentId: project.environmentId,
    projectId: project.projectId,
    title,
    message,
  });
  return {
    value: {
      created: true,
      title,
      project: project.name,
      say: `Say briefly that you started "${title}" in ${project.name} and passed the request on.`,
    },
    outcome: "ok",
    detail: `created "${title}" in ${project.name}`,
  };
}

export async function handleSettleThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "settle");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const settled = args.undo !== true;

  // Marking running work "finished" is a contradiction worth surfacing —
  // but settling something idle is exactly the cleanup being asked for and
  // must not require a round trip.
  if (settled && thread.isWorking && args.confirm !== true) {
    return {
      value: {
        settled: false,
        confirmationRequired: true,
        thread: thread.title,
        say: `"${thread.title}" is still running. Check they want it marked settled anyway — this only records the state, it does not stop the work or hide the thread — then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `${thread.title} is still working`,
    };
  }

  if (!target.confident && args.confirm !== true) {
    return {
      value: {
        settled: false,
        confirmationRequired: true,
        thread: thread.title,
        say: `You are not certain they meant "${thread.title}". Check, then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `unsure: would settle ${thread.title}`,
    };
  }

  const delivery = await context.setThreadSettled({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    settled,
  });
  if (delivery.deferred) {
    return {
      value: {
        settled,
        queued: true,
        thread: thread.title,
        stillVisible: true,
        say: settled
          ? `Confirm briefly that "${thread.title}" will be marked settled when its computer reconnects.`
          : `Confirm briefly that "${thread.title}" will be un-settled when its computer reconnects.`,
      },
      outcome: "ok",
      detail: `queued ${settled ? "settle" : "un-settle"} for ${thread.title}`,
    };
  }
  return {
    value: {
      settled,
      thread: thread.title,
      stillVisible: true,
      say: settled
        ? `Confirm briefly that "${thread.title}" is marked settled, and that it is still in the sidebar.`
        : `Confirm briefly that "${thread.title}" is no longer marked settled.`,
    },
    outcome: "ok",
    detail: `${settled ? "settled" : "un-settled"} ${thread.title}`,
  };
}

export async function handleCreateSideChat(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, { ...args, title: undefined }, "open a side chat on");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const title = readTitle(args.title);
  const message = args.message;
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new OrchestratorToolError("A first message is required.");
  }

  // Forking touches the parent's provider session, so an unsure target is
  // worth a check even though the side chat itself is harmless.
  if (!target.confident && args.confirm !== true) {
    return {
      value: {
        created: false,
        confirmationRequired: true,
        willForkFrom: { title: thread.title, project: thread.projectName },
        say: `You are not certain they meant "${thread.title}". Check that is the thread to branch from, then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `unsure: would fork ${thread.title}`,
    };
  }

  await context.createSideChat({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    title,
    message,
  });
  return {
    value: {
      created: true,
      title,
      parent: thread.title,
      say: `Say briefly that you opened "${title}" alongside "${thread.title}", and that the parent thread is still running.`,
    },
    outcome: "ok",
    detail: `side chat "${title}" off ${thread.title}`,
  };
}

export async function handleRenameThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, { ...args, title: undefined }, "rename");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const title = readTitle(args.title);

  if (title === thread.title) {
    return {
      value: { renamed: false, reason: "already-named", title },
      outcome: "ok",
      detail: `${thread.title} already had that name`,
    };
  }

  // Renaming is reversible and touches no work in progress, so it does not
  // need a confirmation of its own — only of the target, when unsure.
  if (!target.confident && args.confirm !== true) {
    return {
      value: {
        renamed: false,
        confirmationRequired: true,
        willRename: { from: thread.title, to: title, project: thread.projectName },
        say: `You are not certain they meant "${thread.title}". Check that is the thread to rename, then call again with confirm set to true.`,
      },
      outcome: "needs-confirmation",
      detail: `unsure: would rename ${thread.title}`,
    };
  }

  await context.renameThread({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    title,
  });
  return {
    value: {
      renamed: true,
      from: thread.title,
      to: title,
      say: `Confirm briefly that it is now called "${title}".`,
    },
    outcome: "ok",
    detail: `renamed "${thread.title}" to "${title}"`,
  };
}

export async function handleUpdateThreadSettings(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "change settings on");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const request = buildSettingsRequest(args);
  if (Object.keys(request).length === 0) {
    throw new OrchestratorToolError(
      "Nothing to change. Set at least one of model, provider, effort, accessMode or interactionMode.",
    );
  }
  const plan = context.planThreadSettings({ thread, request });

  if (plan.rejections.length > 0) {
    return {
      value: {
        applied: false,
        rejected: true,
        problems: plan.rejections,
        say: `Tell the user this change cannot be made and why, using the problems listed. Do not retry with a guess.`,
      },
      outcome: "error",
      detail: plan.rejections.join("; "),
    };
  }

  if (plan.changes.length === 0) {
    return {
      value: {
        applied: false,
        reason: "already-set",
        say: `${thread.title} is already set that way, so nothing changed.`,
      },
      outcome: "ok",
      detail: `${thread.title} already matched`,
    };
  }

  // Only genuinely destructive outcomes are confirmed. Widening an agent's
  // permissions and stopping a turn in progress qualify no matter what the
  // user's general preference is; swapping a model on an idle thread does
  // not, and asking about that every time was pure friction.
  //
  // Every reason is collected and read back together. Surfacing them one at
  // a time meant a call that both stopped a turn and widened access asked
  // twice, which reads as the first confirmation not having registered.
  // Dispatching the commands alone only *caches* a model or effort change;
  // the thread keeps talking to the old one until a turn starts. Asking for
  // a model switch and being told "it will apply next turn" is not what
  // anyone means by switching a model, so applying is the default and
  // `applyNow: false` is the way to opt out.
  //
  // Only deferred changes need a turn. Access mode reaches the live session
  // through its own command, so forcing a turn for it would stop work in
  // progress to deliver something that had already arrived.
  const needsTurnToApply = plan.changes.some((change) => change.effectiveOn === "next-turn");
  const applyNow = needsTurnToApply && args.applyNow !== false;
  // An access-mode-only change dispatches straight to the live session, so
  // it is active the moment applyThreadSettings returns even though no
  // turn was forced. Reporting it as "takes effect next turn" told the
  // user their lockdown had not landed when it already had.
  const activeNow =
    applyNow ||
    (plan.changes.length > 0 &&
      plan.changes.every((change) => change.effectiveOn === "immediately"));

  // The user asking for the change *is* the authorisation to make it. The
  // only thing left worth a question is a consequence they did not ask for:
  // losing work in progress, or widening what the agent may do.
  const confirmationReasons: Array<string> = [];
  if (plan.raisesPermissions) {
    confirmationReasons.push("it gives the agent broader access");
  }
  if (applyNow && thread.isWorking) {
    confirmationReasons.push("it stops the turn the thread is running right now");
  }
  if (!target.confident) {
    confirmationReasons.push(`you are not certain they meant "${thread.title}"`);
  }
  const mustConfirm = confirmationReasons.length > 0;

  if (mustConfirm && args.confirm !== true) {
    const immediate = plan.changes.filter((change) => change.effectiveOn === "immediately");
    const deferred = plan.changes.filter((change) => change.effectiveOn === "next-turn");
    return {
      value: {
        applied: false,
        confirmationRequired: true,
        thread: thread.title,
        changes: plan.changes,
        warnings: plan.warnings,
        raisesPermissions: plan.raisesPermissions,
        takesEffectImmediately: immediate.map((change) => change.field),
        takesEffectNextTurn: deferred.map((change) => change.field),
        willStopCurrentTurn: applyNow && thread.isWorking,
        confirmationReasons,
        say: [
          `Read this back to the user and ask them to confirm: on "${thread.title}", ${describeChanges(plan.changes)}.`,
          immediate.length > 0
            ? `${immediate.map((change) => change.field).join(" and ")} take effect right away.`
            : "",
          deferred.length > 0
            ? `${deferred.map((change) => change.field).join(" and ")} apply on its next turn.`
            : "",
          applyNow && thread.isWorking
            ? "Warn them this stops the turn it is running right now."
            : "",
          plan.raisesPermissions ? "Say clearly that this gives the agent broader access." : "",
          ...plan.warnings,
          // One round, not one per reason.
          "Cover all of that in a single question. One yes is enough for the whole change: call update_thread_settings again with the same arguments plus confirm set to true, and do not ask again.",
        ]
          .filter((line) => line.length > 0)
          .join(" "),
      },
      outcome: "needs-confirmation",
      detail: `${thread.title}: ${describeChanges(plan.changes)}`,
    };
  }

  await context.applyThreadSettings({ thread, request, plan, applyNow });
  return {
    value: {
      applied: true,
      thread: thread.title,
      changes: plan.changes,
      warnings: plan.warnings,
      // False would mean the change is merely queued against the thread.
      activeNow,
      say: activeNow
        ? `Say briefly what changed on "${thread.title}" and that it is applied.`
        : `Say briefly what changed on "${thread.title}", and that it takes effect when the thread next runs.`,
    },
    outcome: "ok",
    detail: `${thread.title}: ${describeChanges(plan.changes)}${activeNow ? " (applied now)" : ""}`,
  };
}

export async function handleInterruptThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "interrupt");
  if (!target.ok) return target.result;
  const thread = target.thread;

  // Interrupting an idle thread is a no-op that still reads as success and
  // leaves the user believing something was stopped.
  if (!thread.isWorking) {
    return {
      value: {
        interrupted: false,
        reason: "nothing-in-flight",
        title: thread.title,
        say: `${thread.title} is not running anything right now, so there is nothing to interrupt.`,
      },
      outcome: "ok",
      detail: `${thread.title} was idle`,
    };
  }

  if ((context.confirmDestructiveActions || !target.confident) && args.confirm !== true) {
    return {
      value: {
        interrupted: false,
        confirmationRequired: true,
        willInterrupt: {
          title: thread.title,
          model: thread.model,
          provider: thread.provider,
          waitingOn: thread.waitingOn,
        },
        say: `Tell the user you are about to interrupt "${thread.title}", which is running on ${thread.model}, and that this stops its work in progress. Ask them to confirm. Only call interrupt_thread again — with confirm set to true — after they clearly say yes.`,
      },
      outcome: "needs-confirmation",
      detail: `would interrupt ${thread.title}`,
    };
  }

  await context.interruptThread({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  });
  return {
    value: { interrupted: true, title: thread.title },
    outcome: "ok",
    detail: `interrupted ${thread.title}`,
  };
}
