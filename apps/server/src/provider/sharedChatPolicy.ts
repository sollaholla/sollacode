// A project-only ask creates a chat. Shared sessions may contact existing threads only.
export const SHARED_CHAT_POLICY =
  "In shared mode never spawn subagents, delegate to them or open chats. Only with explicit authorization, use workspace_consult with an existing threadId (never projectId) for scoped messages, handoffs or independent reviews. Share only approved details and respect approvals.";
