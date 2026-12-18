import {
  contactChangeDisplayFields,
  formatContactName,
  formatPostalAddress,
  type ContactChangeRequest,
  type ContactProfileFields,
} from "@t3tools/shared/contactChangeRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { AgentContacts, contactRecordToProfileFields } from "../../../messages/ContactsHost.ts";
import { AgentMessages } from "../../../messages/AgentMessages.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ContactChangePrompt } from "./prompt.ts";
import { ContactsToolkit } from "./tools.ts";
import {
  ContactsToolError,
  type LookupContactInput,
  type RecommendContactChangeInput,
} from "./types.ts";

const cleanString = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
};

function buildProfileFields(input: RecommendContactChangeInput): ContactProfileFields {
  const phones = (input.phones ?? [])
    .map((entry) => ({
      value: entry.value.trim(),
      ...(cleanString(entry.label) ? { label: cleanString(entry.label) } : {}),
    }))
    .filter((entry) => entry.value.length > 0);
  const emails = (input.emails ?? [])
    .map((entry) => ({
      value: entry.value.trim(),
      ...(cleanString(entry.label) ? { label: cleanString(entry.label) } : {}),
    }))
    .filter((entry) => entry.value.length > 0);
  const address = input.address
    ? {
        ...(cleanString(input.address.label) ? { label: cleanString(input.address.label) } : {}),
        ...(cleanString(input.address.street) ? { street: cleanString(input.address.street) } : {}),
        ...(cleanString(input.address.city) ? { city: cleanString(input.address.city) } : {}),
        ...(cleanString(input.address.state) ? { state: cleanString(input.address.state) } : {}),
        ...(cleanString(input.address.postalCode)
          ? { postalCode: cleanString(input.address.postalCode) }
          : {}),
        ...(cleanString(input.address.country)
          ? { country: cleanString(input.address.country) }
          : {}),
      }
    : undefined;
  const hasAddress = address !== undefined && formatPostalAddress(address).length > 0;
  return {
    ...(cleanString(input.firstName) ? { firstName: cleanString(input.firstName) } : {}),
    ...(cleanString(input.lastName) ? { lastName: cleanString(input.lastName) } : {}),
    ...(cleanString(input.nickname) ? { nickname: cleanString(input.nickname) } : {}),
    ...(phones.length > 0 ? { phones } : {}),
    ...(emails.length > 0 ? { emails } : {}),
    ...(cleanString(input.birthday) ? { birthday: cleanString(input.birthday) } : {}),
    ...(input.age !== undefined ? { age: input.age } : {}),
    ...(hasAddress ? { address } : {}),
    ...(cleanString(input.organization) ? { organization: cleanString(input.organization) } : {}),
    ...(cleanString(input.jobTitle) ? { jobTitle: cleanString(input.jobTitle) } : {}),
    ...(cleanString(input.relationship) ? { relationship: cleanString(input.relationship) } : {}),
    ...(cleanString(input.note) ? { note: cleanString(input.note) } : {}),
  };
}

export const handleLookupContact = Effect.fn("Contacts.lookup")(function* (
  input: LookupContactInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("contacts")) {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail: "This chat does not have permission to access macOS Contacts.",
    });
  }
  const contacts = yield* AgentContacts;
  const messages = yield* AgentMessages;
  if (!contacts.supported) {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail: "macOS Contacts is only available on a Mac host.",
    });
  }
  const approvalMode = yield* messages.contactsApprovalMode;
  if (approvalMode === "disabled") {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail: "macOS Contacts access is disabled in Settings → Messages.",
    });
  }
  const found = yield* contacts.searchContacts(input.query, input.limit ?? 10);
  return {
    contacts: found.map((record) => ({
      displayName: record.displayName,
      firstName: record.firstName,
      lastName: record.lastName,
      nickname: record.nickname,
      organization: record.organization,
      jobTitle: record.jobTitle,
      birthday: record.birthday,
      note: record.note,
      phones: [...record.phones],
      emails: [...record.emails],
      addresses: [...record.addresses],
    })),
  };
});

export const handleRecommendContactChange = Effect.fn("Contacts.recommendChange")(function* (
  input: RecommendContactChangeInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("contacts")) {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail: "This chat does not have permission to access macOS Contacts.",
    });
  }
  const contacts = yield* AgentContacts;
  const messages = yield* AgentMessages;
  const projection = yield* ProjectionSnapshotQuery;
  const prompt = yield* ContactChangePrompt;

  if (!contacts.supported) {
    return {
      status: "unsupported" as const,
      action: input.action,
      displayName: formatContactName(buildProfileFields(input)),
      message: "macOS Contacts is only available when Solla runs on a Mac.",
    };
  }

  const approvalMode = yield* messages.contactsApprovalMode;
  const fields = buildProfileFields(input);
  const candidateHandle =
    cleanString(input.matchHandle) ??
    fields.phones?.[0]?.value ??
    fields.emails?.[0]?.value ??
    null;
  const candidateName =
    cleanString(input.matchName) ??
    (formatContactName(fields) !== "Unknown Contact" ? formatContactName(fields) : null);

  const existing = yield* contacts.findContact({
    handle: candidateHandle,
    name: input.action === "update" ? candidateName : null,
  });

  // Deduplicate: if "add" matches an existing contact by phone/email, turn it
  // into an "update" with a clean before/after diff instead of creating a duplicate.
  const effectiveAction: "add" | "update" = existing !== null ? "update" : input.action;
  const displayName =
    formatContactName(fields) !== "Unknown Contact"
      ? formatContactName(fields)
      : (existing?.displayName ?? candidateName ?? "Unknown Contact");

  const proposal: ContactChangeRequest = {
    action: effectiveAction,
    displayName,
    matchedContactName: existing?.displayName ?? null,
    matchHandle: candidateHandle,
    reason: input.reason.trim(),
    fields,
    ...(existing !== null ? { existingFields: contactRecordToProfileFields(existing) } : {}),
  };

  if (contactChangeDisplayFields(proposal).length === 0) {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail:
        "Provide at least one contact field (name, phone, email, birthday, age, address, company, job title, relationship, or note).",
    });
  }

  if (approvalMode === "disabled") {
    return {
      status: "disabled" as const,
      action: effectiveAction,
      displayName,
      message:
        "Contact recommendations are turned off in Settings › Messages › Contacts. Tell the user the details in chat instead.",
    };
  }

  const thread = yield* projection.getThreadShellById(invocation.threadId).pipe(
    Effect.mapError(
      () =>
        new ContactsToolError({
          threadId: invocation.threadId,
          detail: "Could not read thread permissions for contact change.",
        }),
    ),
  );
  if (Option.isNone(thread)) {
    return yield* new ContactsToolError({
      threadId: invocation.threadId,
      detail: "Thread not found.",
    });
  }

  if (approvalMode === "full-access-auto" && thread.value.runtimeMode === "full-access") {
    const applied = yield* contacts.applyContactChange(proposal).pipe(
      Effect.mapError(
        (error) =>
          new ContactsToolError({
            threadId: invocation.threadId,
            detail: error.message,
          }),
      ),
    );
    yield* messages.invalidateContactNamesCache;
    return {
      status: "applied" as const,
      action: applied.action,
      displayName: applied.displayName,
      fieldsUpdated: [...applied.fieldsUpdated],
      message:
        applied.action === "add"
          ? `Added "${applied.displayName}" to macOS Contacts automatically (Full Access auto-apply is enabled).`
          : `Updated "${applied.displayName}" in macOS Contacts automatically (Full Access auto-apply is enabled).`,
    };
  }

  const pending = yield* prompt.request(proposal, {
    threadId: invocation.threadId,
    turnId: thread.value.session?.activeTurnId ?? thread.value.latestTurn?.turnId ?? null,
  });
  return {
    status: "pending" as const,
    action: effectiveAction,
    displayName,
    requestId: pending.requestId,
    message:
      "Waiting for user approval in Solla Code / Spark (personal details are blurred until the user reveals them). End your turn now; in Agent mode emit AGENT_STOP.",
  };
});

export const ContactsToolkitHandlersLive = ContactsToolkit.toLayer({
  lookup_contact: handleLookupContact,
  recommend_contact_change: handleRecommendContactChange,
});
