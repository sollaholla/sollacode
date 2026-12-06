import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentContacts } from "../../../messages/ContactsHost.ts";
import { AgentMessages } from "../../../messages/AgentMessages.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ContactChangePrompt } from "./prompt.ts";
import {
  ContactsToolError,
  LookupContactInput,
  LookupContactResult,
  RecommendContactChangeInput,
  RecommendContactChangeResult,
} from "./types.ts";

export const LookupContactTool = Tool.make("lookup_contact", {
  description:
    "Search macOS Contacts by phone number, email address, name, nickname, or company. Use this to identify unknown numbers in group chats and check what details are already saved before calling recommend_contact_change.",
  parameters: LookupContactInput,
  success: LookupContactResult,
  failure: ContactsToolError,
  dependencies: [McpInvocationContext.McpInvocationContext, AgentContacts, AgentMessages],
})
  .annotate(Tool.Title, "Look up macOS Contacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

export const RecommendContactChangeTool = Tool.make("recommend_contact_change", {
  description:
    "Recommend adding a new contact or updating an existing contact's information (name, phone, email, date of birth, age, postal address, company, job title, relationship, or notes) in macOS Contacts based on details discovered in texts or conversations. Depending on the user's Settings › Messages › Contacts policy, Full Access chats may apply the update immediately; otherwise Solla shows a privacy-blurred approval dialog across desktop, web, remote devices, and Spark so the user can reveal personal details and approve or decline. Keep `reason` short and free of personal data (no phone numbers, birthdays, or addresses) because `reason` and contact name are shown unblurred.",
  parameters: RecommendContactChangeInput,
  success: RecommendContactChangeResult,
  failure: ContactsToolError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    AgentContacts,
    AgentMessages,
    ProjectionSnapshotQuery,
    ContactChangePrompt,
  ],
})
  .annotate(Tool.Title, "Recommend contact add or update")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const ContactsToolkit = Toolkit.make(LookupContactTool, RecommendContactChangeTool);
