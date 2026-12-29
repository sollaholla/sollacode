import { Tool, Toolkit } from "effect/unstable/ai";
import { HttpClient } from "effect/unstable/http";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import { reviewRetry } from "../../../vibe/reviewSubmission.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  CiLookup,
  CiLookupResult,
  VibeBoardToolInput,
  VibeBoardToolResult,
  VibeMergeWaitInput,
  VibeMergeWaitResult,
  VibeReportDeployEtaInput,
  VibeReportProgressInput,
  VibeResourceLeaseInput,
  VibeResourceLeaseResult,
  VibeSubmitDeployResultInput,
  VibeSubmitReleaseDecisionInput,
  VibeSubmitReviewInput,
  VibeSubmitWorkInput,
  VibeToolError,
  VibeToolResult,
  VibeVerificationInput,
  VibeVerificationResult,
} from "./types.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, VibeBoards];
/** What naming a chat to wait for needs, since it may be on a connected computer. */
const chatLookupDependencies = [
  ProjectionSnapshotQuery,
  RelayedEnvironments,
  ServerEnvironment,
  HttpClient.HttpClient,
];
const boardDependencies = [...dependencies, ...chatLookupDependencies, ProviderRegistry];

export const VibeReportProgressTool = Tool.make("vibe_report_progress", {
  description:
    "Add a progress note to the Vibe board item this chat is working on or reviewing, so the person watching the board can follow along. Use inspection status to resume, record to save observations, review to save independent findings before comparing claims.",
  parameters: VibeReportProgressInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Report Vibe progress")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitWorkTool = Tool.make("vibe_submit_work", {
  description:
    "Hand this chat's Vibe board item in for review with the current inspectionRevision after all standard checks are clear. Solla first typechecks the packages you touched: fix new errors it returns, and call again when it says the check is still running. Once it is recorded, an independent reviewer grades it; end your turn with AGENT_STOP.",
  parameters: VibeSubmitWorkInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitReviewTool = Tool.make("vibe_submit_review", {
  description: `Only the reviewer of the open Vibe review can submit grades. ${reviewRetry}`,
  parameters: VibeSubmitReviewInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe review")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitReleaseDecisionTool = Tool.make("vibe_submit_release_decision", {
  description:
    "Submit the final Merge Agent decision for the Vibe item this chat is auditing. Call once with verdict='approve' (plus optional releaseVersion) when clean to merge, or verdict='request_changes' (with concrete issues and blocker=true if real merge blockers should pause other active board items). Then end your turn with AGENT_STOP.",
  parameters: VibeSubmitReleaseDecisionInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe merge decision")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitDeployResultTool = Tool.make("vibe_submit_deploy_result", {
  description:
    "Submit the final Deploy Agent outcome for the Vibe deployment this chat is running. Call once with status='succeeded' (plus summary) when deployment succeeds, or status='failed' (with summary and error) when it fails. Then end your turn with AGENT_STOP.",
  parameters: VibeSubmitDeployResultInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe deploy result")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeReportDeployEtaTool = Tool.make("vibe_report_deploy_eta", {
  description:
    "Optionally set or revise the estimated completion date and time for the Vibe deployment this chat is actively running. Pass an ISO-8601 timestamp with timezone offset or 'Z'. Only active Deploy Agent chats may call this; invalid or past timestamps and stale updates for completed/cancelled/retried attempts are rejected.",
  parameters: VibeReportDeployEtaInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Update Vibe deploy ETA")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const CiReceiptsTool = Tool.make("vibe_ci_receipts", {
  description:
    "List verified CI receipt digests and blockers for this open review. Supply criterion (e.g. C1) to inspect the signed envelope and key fingerprint. Use the digest as artifact for attested-ci only. Never claim CI as a reviewer run.",
  parameters: CiLookup,
  success: CiLookupResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Inspect attested CI")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const VibeVerificationTool = Tool.make("vibe_verification", {
  description:
    "Owner-approved verification commands and content-hashed ledger receipts run by Solla in a sandbox on an exact commit. Reviewers can list, get, and run (listed commands, ad-hoc argv with criteria, or binding the hand-in typecheck); Merge Agents have read-only list and get access; Deploy Agents can list, get, and run owner-configured commands by commandId (recording deploy-stage ledger entries and reusing intact passes when inputHash is unchanged). With waitSeconds, run and get return the finished result, so don't poll. Cite a passed receipt in review evidence as source runner with artifact receipt:<id> only against criteria its command is bound to. Reports unsupported when the owner has not enabled the runner.",
  parameters: VibeVerificationInput,
  success: VibeVerificationResult,
  failure: VibeToolError,
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Vibe verification runner")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeResourceLeaseTool = Tool.make("vibe_resource_lease", {
  description:
    "Request, release, revise estimates for, or check status of a device-wide resource lease for an owner-configured heavy host resource. Available to both active Vibe Builders and active open Reviewers; no shell access. A resource the owner turned off has no limit, so requests for it are granted right away. When action='request' returns status='waiting', end your turn immediately with AGENT_STOP so Solla frees your board concurrency slot and resumes your Builder or Reviewer chat automatically once granted.",
  parameters: VibeResourceLeaseInput,
  success: VibeResourceLeaseResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Host resource lease")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeMergeWaitTool = Tool.make("vibe_merge_wait", {
  description:
    "Wait for something no person has to do, instead of asking the user or holding a board slot idle: another Vibe item on this same board that must merge first (itemId), a message from a named chat (chatThreadId), or a time (until). Supports action='wait', action='status', and action='clear'. When wait returns status='waiting', end your turn with AGENT_STOP so Solla frees your board slot and resumes this chat by itself with the reason, and with the messages other chats sent meanwhile. When wait returns status='already_merged', merge the target branch into your worktree and continue immediately.",
  parameters: VibeMergeWaitInput,
  success: VibeMergeWaitResult,
  failure: VibeToolError,
  dependencies: [...dependencies, ...chatLookupDependencies],
})
  .annotate(Tool.Title, "Wait for an item, a chat or a time")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeToolkit = Toolkit.make(
  CiReceiptsTool,
  VibeMergeWaitTool,
  VibeReportProgressTool,
  VibeResourceLeaseTool,
  VibeSubmitWorkTool,
  VibeSubmitReviewTool,
  VibeSubmitReleaseDecisionTool,
  VibeSubmitDeployResultTool,
  VibeReportDeployEtaTool,
  VibeVerificationTool,
);

export const VibeBoardTool = Tool.make("vibe_board", {
  description:
    "Inspect and manage project Vibe Kanban boards (defaults to this chat's project when projectId is omitted). Solla already automates the normal Builder -> Reviewer -> Advisor -> Merge loop, so only manage board settings, models, item lifecycle, or merges when the user explicitly asks you to oversee the Vibe workflow or handle manual merges. Supports reading boards (list_boards; get_board for settings and one short row per item, with query to search titles and offset for more; get_item_detail for one item's brief, reviews and notes), checking provider headroom & models (provider_usage), managing items & storage cleanup (create_item and update_item with optional one-time/recurring schedule and fastMode override (null inherits the board) and priorityResourceAllocation (true puts the ticket ahead of ordinary work for agent slots, device resources and merges until it finishes; only when the owner asks) and skipReview (true bypasses the Reviewer stage on hand-in and moves straight to Staged without auto-merging; only when the owner asks), move_item, delete_item (abandonDeploy true releases a failed deploy's board hold without redeploying), cancel_merge (stop a merging item; Retry merge resumes it), set_wait (park an item until a named chat writes, a time comes or another item merges; it holds no slot and goes on by itself), clear_merge_wait (end that wait), set_merge_after (hold an item's merge until other items land, until a time, or until lifted; it then merges by itself), lift_merge_after (end that hold), merge_anyway (only when the owner asks: end the hold, approve the merge and merge now), set_merge_group (land items in one step or not at all, checked as one combined state), clear_merge_group (undo that group), set_contained_in (close an item by itself once another item lands with all its commits), clear_contained_in (take that mark off), retry_item, requeue_item, start_item, accept_item, decide_hold (escalate, cancel, veto or reinstate a deploy-recovery or merge-priority board hold), clear_done, cleanup_storage, rename_tag), configuring board settings & role models (update_board with status, maxConcurrentAgents, targetGrade, maxReviewRounds, autoDequeue, autoDequeueResumesAt (when manual dequeue ends by itself; null clears it), reuseChats, useBackupWorktrees (false keeps new worktrees off the backup folder), fastMode, fastRelease, fastDeploy, allowedTags (null resets to defaults), releaseApproval 'auto'|'manual', autoReleaseReview, targetBranch, gitRepoPath (null restores project detection), deployWorkspacePath (null follows the Merge repository or project folder), expectedGitRepoPath, expectedRepositoryRoot, expectedWorkspaceRoot, deployMode 'manual'|'auto', deployQueuePolicy 'every'|'newest', autoDeploySettleMinutes (0-240, newest only), preInstallDrainMinutes (0-120, wait for running Vibe work before starting a deploy), deployAlsoInstallsOn (connected computers that wait also covers), deployWorkflowFiles, deployPrompt, builderModel, advisorModel, reviewerModel, releaseModel, deployModel), managing merges & deploys (preview_release, ship_release with expectedRepositoryRoot and optional targetBranch or releaseVersion, reject_release, deploy_release with releaseId (and cancelPending to disarm a merging item) or expectedWorkspaceRoot for a workspace deployment, release_history, mark_release_deployed (only when the owner says a release whose deploy was marked failed is live), acknowledge_deploy_failure), and checking the owner's runner settings (check_verification_config: validates vibe-verification.json and its pinned tools, programs and include roots without running any command; not available to Vibe worker, reviewer, advisor, merge, or deploy chats). Items paused on reviewer-edited checkout changes must be inspected and resolved (Resume anyway or Cancel) in the Solla UI. Vibe worker threads may inspect (list_boards, get_board, get_item_detail, provider_usage, preview_release, release_history), file separate follow-up bugs via create_item, or use their own durable verification jobs (action durable_jobs: durableJobs.action list, pause, resume or cancel with durableJobs.jobId; or request with jobId and argv (absolute executable first) to ask a person to approve and launch a long check that must survive app restarts, then tell the person a request is waiting). Vibe reviewer, advisor, merge, and deploy threads have read-only inspection access (list_boards, get_board, get_item_detail, provider_usage, preview_release, release_history).",
  parameters: VibeBoardToolInput,
  success: VibeBoardToolResult,
  failure: VibeToolError,
  dependencies: boardDependencies,
})
  .annotate(Tool.Title, "Manage Vibe board")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeBoardToolkit = Toolkit.make(VibeBoardTool);
