import { isToolAllowed } from "./toolRegistry";
import {
  handleDescribeThread,
  handleEndVoiceSession,
  handleSetOtherNews,
  handleGetOrchestratorSettings,
  handleGetRuntimeState,
  handleGetUsage,
  handleHostLookup,
  handleListThreads,
  handleReadThread,
  handleSearchThreads,
  handleSetOrchestratorVoice,
} from "./toolDefs/inspectTools";
import {
  handleApproveProposedPlan,
  handleCloseProposedPlan,
  handleCreateSideChat,
  handleCreateThread,
  handleInterruptThread,
  handleRenameThread,
  handleSendToThread,
  handleSettleThread,
  handleUpdateThreadSettings,
} from "./toolDefs/threadActionTools";
import {
  OrchestratorToolError,
  type OrchestratorToolCall,
  type OrchestratorToolContext,
  type ToolOutcome,
  type ToolResult,
} from "./toolDefs/types";
import {
  handleCreateProject,
  handleListTerminals,
  handleOpenWebsite,
  handleProjectInspect,
  handleReadTerminal,
  handleRunCommand,
  handleWriteToTerminal,
} from "./toolDefs/workspaceTools";

/**
 * Client-side execution of the orchestrator's voice tools.
 *
 * The voice session talks to OpenAI directly, so it cannot reach the server-side
 * `workspace_orchestration` MCP toolkit (that one serves the orchestrator's
 * *thread*). These are the same operations expressed against the client's own
 * live state and command dispatch, which the client already has for every
 * thread across every environment.
 *
 * Schemas and authority floors live in `toolRegistry.ts`; this module is the
 * execution half. Anything the orchestrator needs that this client cannot
 * compute itself arrives as a function on {@link OrchestratorToolContext}, so
 * the tool bodies stay synchronous, pure and testable.
 */

export { isToolAllowed } from "./toolRegistry";
export { INTERACTION_MODES, OrchestratorToolError, RUNTIME_MODES } from "./toolDefs/types";
export type {
  OrchestratorCommandResult,
  OrchestratorRuntimeReport,
  OrchestratorSelfReport,
  OrchestratorToolContext,
  OrchestratorUsagePeriod,
  OrchestratorUsageReport,
  SpokenThreadSummary,
  ThreadSettingsChange,
  ThreadSettingsPlan,
  ThreadSettingsRequest,
} from "./toolDefs/types";
export { describeAge, raisesPermissions } from "./toolDefs/helpers";

// ── Execution ────────────────────────────────────────────────────

export async function executeOrchestratorTool(
  context: OrchestratorToolContext,
  call: { readonly name: string; readonly args: Record<string, unknown> },
): Promise<unknown> {
  const startedAt = Date.now();
  const reason = typeof call.args.reason === "string" ? call.args.reason.trim() : "";

  const log = (outcome: ToolOutcome, detail: string): void => {
    context.onToolCall?.({
      name: call.name,
      reason: reason.length > 0 ? reason : null,
      outcome,
      detail,
      durationMs: Date.now() - startedAt,
      at: new Date().toISOString(),
    });
  };

  try {
    const result = await runTool(context, call);
    log(result.outcome, result.detail);
    return result.value;
  } catch (error) {
    log("error", error instanceof Error ? error.message : String(error));
    throw error;
  }
}

async function runTool(
  context: OrchestratorToolContext,
  call: OrchestratorToolCall,
): Promise<ToolResult> {
  // Belt-and-braces: the session only advertises tools for the current
  // authority, but a model can still emit a name it saw earlier in the session
  // if the setting changed mid-conversation.
  if (!isToolAllowed(call.name, context.authority)) {
    throw new OrchestratorToolError(
      `Not permitted at the current authority level (${context.authority}).`,
    );
  }

  switch (call.name) {
    case "list_threads":
      return handleListThreads(context);
    case "describe_thread":
      return handleDescribeThread(context, call.args);
    case "read_thread":
      return handleReadThread(context, call.args);
    case "search_threads":
      return handleSearchThreads(context, call.args);
    case "read_thread_history":
    case "list_all_threads":
    case "search_all_threads":
    case "web_search":
      return handleHostLookup(context, call);
    case "end_voice_session":
      return handleEndVoiceSession(context, call.args);
    case "set_other_news":
      return handleSetOtherNews(context, call.args);
    case "set_orchestrator_voice":
      return handleSetOrchestratorVoice(context, call.args);
    case "get_orchestrator_settings":
      return handleGetOrchestratorSettings(context);
    case "open_website":
      return handleOpenWebsite(context, call.args);
    case "create_project":
      return handleCreateProject(context, call.args);
    case "approve_proposed_plan":
      return handleApproveProposedPlan(context, call.args);
    case "close_proposed_plan":
      return handleCloseProposedPlan(context, call.args);
    case "run_command":
      return handleRunCommand(context, call.args);
    case "list_terminals":
      return handleListTerminals(context, call.args);
    case "read_terminal":
      return handleReadTerminal(context, call.args);
    case "write_to_terminal":
      return handleWriteToTerminal(context, call.args);
    case "get_usage":
      return handleGetUsage(context, call.args);
    case "get_runtime_state":
      return handleGetRuntimeState(context);
    case "send_to_thread":
      return handleSendToThread(context, call.args);
    case "list_project_files":
    case "read_project_file":
    case "find_project_files":
    case "search_project":
      return handleProjectInspect(context, call);
    case "create_thread":
      return handleCreateThread(context, call.args);
    case "settle_thread":
      return handleSettleThread(context, call.args);
    case "create_side_chat":
      return handleCreateSideChat(context, call.args);
    case "rename_thread":
      return handleRenameThread(context, call.args);
    case "update_thread_settings":
      return handleUpdateThreadSettings(context, call.args);
    case "interrupt_thread":
      return handleInterruptThread(context, call.args);
    default:
      throw new OrchestratorToolError(`Unknown tool ${call.name}.`);
  }
}
