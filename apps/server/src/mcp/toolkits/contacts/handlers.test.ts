import {
  ApprovalRequestId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ContactsChangeApprovalMode,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect } from "vite-plus/test";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  AgentContacts,
  makeAgentContacts,
  type ContactsHost,
  type MacContactRecord,
} from "../../../messages/ContactsHost.ts";
import { AgentMessages, type AgentMessagesShape } from "../../../messages/AgentMessages.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ContactChangePrompt } from "./prompt.ts";
import { handleLookupContact, handleRecommendContactChange } from "./handlers.ts";

const THREAD_ID = ThreadId.make("thread-contacts-1");

function makeThreadShell(
  runtimeMode: "full-access" | "approval-required",
): OrchestrationThreadShell {
  return {
    id: THREAD_ID,
    projectId: ProjectId.make("project-1"),
    title: "Assistant",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  };
}

function makeTestEnv(options: {
  runtimeMode: "full-access" | "approval-required";
  approvalMode: ContactsChangeApprovalMode;
  existingContacts?: ReadonlyArray<MacContactRecord>;
  capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
}) {
  const applied: Array<unknown> = [];
  const prompted: Array<unknown> = [];
  let invalidated = 0;

  const existing = options.existingContacts ?? [];
  const contactsHost: ContactsHost = {
    supported: true,
    listContacts: () => existing,
    findContact: ({ handle, name }) => {
      if (handle) {
        const hit = existing.find((c) => c.phones.some((p) => p.value === handle));
        if (hit) return hit;
      }
      if (name) {
        return existing.find((c) => c.displayName.toLowerCase() === name.toLowerCase()) ?? null;
      }
      return null;
    },
    searchContacts: (query) =>
      existing.filter((c) => c.displayName.toLowerCase().includes(query.toLowerCase())),
    applyContactChange: async (request) => {
      applied.push(request);
      return {
        action: request.action,
        displayName: request.displayName,
        fieldsUpdated: ["name", "phones"],
      };
    },
    contactsAccess: () => "granted",
  };

  const layer = Layer.mergeAll(
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-1"),
      threadId: THREAD_ID,
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
      capabilities:
        options.capabilities ?? new Set<McpInvocationContext.McpCapability>(["contacts"]),
      issuedAt: 1_700_000_000_000,
    }),
    Layer.succeed(AgentContacts, makeAgentContacts(contactsHost)),
    Layer.succeed(AgentMessages, {
      contactsApprovalMode: Effect.succeed(options.approvalMode),
      invalidateContactNamesCache: Effect.sync(() => {
        invalidated += 1;
      }),
    } as unknown as AgentMessagesShape),
    Layer.succeed(ProjectionSnapshotQuery, {
      getThreadShellById: () => Effect.succeed(Option.some(makeThreadShell(options.runtimeMode))),
    } as unknown as ProjectionSnapshotQuery["Service"]),
    Layer.succeed(ContactChangePrompt, {
      request: (proposal) =>
        Effect.sync(() => {
          prompted.push(proposal);
          return {
            status: "pending" as const,
            requestId: ApprovalRequestId.make("contact-change:test-1"),
          };
        }),
    }),
  );

  return { layer, applied, prompted, getInvalidated: () => invalidated };
}

describe("Contacts MCP toolkit", () => {
  it.effect("auto-applies contact changes in Full Access when full-access-auto is configured", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({
        runtimeMode: "full-access",
        approvalMode: "full-access-auto",
      });
      const result = yield* handleRecommendContactChange({
        action: "add",
        firstName: "Jordan",
        lastName: "Lee",
        phones: [{ label: "mobile", value: "+15550109999" }],
        birthday: "1994-05-12",
        reason: "Introduced themselves in the family group chat.",
      }).pipe(Effect.provide(env.layer));

      expect(result.status).toBe("applied");
      expect(result.displayName).toBe("Jordan Lee");
      expect(env.applied).toHaveLength(1);
      expect(env.prompted).toHaveLength(0);
      expect(env.getInvalidated()).toBe(1);
    }),
  );

  it.effect("requests blurred approval when approval-required or always-ask is configured", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({
        runtimeMode: "full-access",
        approvalMode: "always-ask",
      });
      const result = yield* handleRecommendContactChange({
        action: "add",
        firstName: "Sam",
        lastName: "Patel",
        phones: [{ label: "mobile", value: "+15550108888" }],
        age: 34,
        reason: "Shared their number in a group chat.",
      }).pipe(Effect.provide(env.layer));

      expect(result.status).toBe("pending");
      expect(result.requestId).toBe("contact-change:test-1");
      expect(env.applied).toHaveLength(0);
      expect(env.prompted).toHaveLength(1);
    }),
  );

  it.effect("refuses contact changes when disabled in settings", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({
        runtimeMode: "full-access",
        approvalMode: "disabled",
      });
      const result = yield* handleRecommendContactChange({
        action: "add",
        firstName: "Taylor",
        phones: [{ value: "+15550107777" }],
        reason: "New number",
      }).pipe(Effect.provide(env.layer));

      expect(result.status).toBe("disabled");
      expect(env.applied).toHaveLength(0);
      expect(env.prompted).toHaveLength(0);
    }),
  );

  it.effect("looks up existing contacts cleanly", () =>
    Effect.gen(function* () {
      const env = makeTestEnv({
        runtimeMode: "approval-required",
        approvalMode: "full-access-auto",
        existingContacts: [
          {
            id: "c-1",
            displayName: "Alex Rivera",
            firstName: "Alex",
            lastName: "Rivera",
            nickname: null,
            organization: "Acme",
            jobTitle: null,
            birthday: "1992-08-15",
            note: null,
            phones: [{ label: "mobile", value: "+15550101111" }],
            emails: [],
            addresses: [],
          },
        ],
      });
      const found = yield* handleLookupContact({ query: "Alex" }).pipe(Effect.provide(env.layer));
      expect(found.contacts).toHaveLength(1);
      expect(found.contacts[0]?.displayName).toBe("Alex Rivera");
    }),
  );

  it.effect("blocks lookup_contact without contacts capability or when contacts are disabled", () =>
    Effect.gen(function* () {
      const noCapEnv = makeTestEnv({
        runtimeMode: "full-access",
        approvalMode: "full-access-auto",
        capabilities: new Set(),
      });
      const noCapError = yield* Effect.flip(
        handleLookupContact({ query: "Alex" }).pipe(Effect.provide(noCapEnv.layer)),
      );
      expect(noCapError._tag).toBe("ContactsToolError");

      const disabledEnv = makeTestEnv({
        runtimeMode: "full-access",
        approvalMode: "disabled",
      });
      const disabledError = yield* Effect.flip(
        handleLookupContact({ query: "Alex" }).pipe(Effect.provide(disabledEnv.layer)),
      );
      expect(disabledError._tag).toBe("ContactsToolError");
    }),
  );
});
