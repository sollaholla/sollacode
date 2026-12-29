const SOLLA_FEATURES = [
  {
    name: "sidechat",
    title: "Side chat",
    description:
      "A separate conversation that inherits context from this chat and runs alongside it.",
    tool: "thread_collaboration",
    guidance: "To create one for a task, use action=create_side_chat and pass the requested task.",
  },
  {
    name: "action",
    title: "Project action",
    description: "A reusable project command in the Actions menu, such as running tests.",
    tool: "project_actions",
    guidance:
      "Use list to inspect the saved actions, add to create one, or update to change one. Saving an action does not run it.",
  },
  {
    name: "browser",
    title: "Solla browser",
    description:
      "The browser shared by you and your agent for viewing and interacting with web pages in this chat.",
    tool: "preview_status",
    guidance: "Check this chat’s tabs, reuse the relevant tab, or use preview_open to open a page.",
  },
  {
    name: "vibe",
    title: "Vibe board",
    description:
      "The project's autonomous Kanban board where queued items are worked, independently reviewed, and merged.",
    tool: "vibe_board",
    guidance:
      "Solla automates the normal Builder -> Reviewer -> Advisor loop, so manage the board/merges only when asked. Use get_board/list_boards/provider_usage to inspect boards and account headroom, create_item/update_item/move_item/delete_item/retry_item/requeue_item/start_item/accept_item for items, decide_hold to escalate, cancel, veto or reinstate a deploy-recovery board hold, set_merge_after to hold a merge until other items land, until a time or until lift_merge_after, merge_anyway to merge a held item now when the owner asks for that, set_merge_group to land items in one step or not at all (clear_merge_group undoes it), set_contained_in to close an item by itself once the item that contains its work lands (clear_contained_in takes that off), update_board to change status, concurrency, targetGrade, autoDequeue, autoDequeueResumesAt (a time with its UTC offset when manual dequeue ends by itself; null clears it), reuseChats, fastMode/fastRelease/fastDeploy (owner opt-in, skip test runs), releaseApproval ('auto'|'manual'), deployMode ('manual'|'auto'), deployQueuePolicy ('every'|'newest'), autoDeploySettleMinutes (0-240, newest only), preInstallDrainMinutes (0-120, wait for running Vibe work before starting a deploy), deployAlsoInstallsOn (connected computers that wait also covers), deployWorkflowFiles, deployPrompt, or builderModel/advisorModel/reviewerModel/releaseModel/deployModel, and preview_release/ship_release/reject_release/deploy_release/release_history/mark_release_deployed/acknowledge_deploy_failure to manage merges and deploys.",
  },
] as const;

type SollaFeature = (typeof SOLLA_FEATURES)[number];

export interface SollaFeatureMentionItem {
  readonly type: "solla-feature";
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export function searchSollaFeatureMentions(query: string): SollaFeatureMentionItem[] {
  const normalized = query.toLowerCase();
  return SOLLA_FEATURES.filter(
    (feature) =>
      feature.name.startsWith(normalized) || feature.title.toLowerCase().includes(normalized),
  ).map((feature) => ({
    type: "solla-feature",
    id: `solla-feature:${feature.name}`,
    label: `@${feature.name}`,
    description: feature.description,
  }));
}

const FEATURE_MENTION =
  /(?:^|[\s([{>"'`])@([a-z][a-z-]*)(?![\p{ID_Continue}/\\@(-]|\.\p{ID_Continue})/giu;

export function* findSollaFeatureMentions(text: string) {
  if (!text.includes("@")) return;
  for (const match of text.matchAll(FEATURE_MENTION)) {
    const name = match[1]?.toLowerCase();
    const feature = SOLLA_FEATURES.find((candidate) => candidate.name === name);
    if (!feature) continue;
    const end = match.index + match[0].length;
    const start = end - feature.name.length - 1;
    yield { feature, source: text.slice(start, end), start, end };
  }
}

export function getSollaFeatureMention(source: string): SollaFeature | undefined {
  const mention = findSollaFeatureMentions(source).next().value;
  return mention?.source === source ? mention.feature : undefined;
}

/** The task in a leading /sidechat command, empty if no task was supplied. */
export function parseSideChatSlashCommand(text: string): string | null {
  const match = /^\/sidechat(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

export function sideChatRequestMessage(task: string): string {
  return `Create an @sidechat (Solla side chat) for this task:\n\n${task.trim()}`;
}
