import { assert, describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  EventId,
  ProviderDriverKind,
  RuntimeTaskId,
  ThreadId,
  type OrchestrationThreadActivity,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";

import { runMigrations } from "../persistence/Migrations.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ActivityFullOutputRepository } from "../persistence/Services/ActivityFullOutputs.ts";
import { ActivityFullOutputRepositoryLive } from "../persistence/Layers/ActivityFullOutputs.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import {
  extractRuntimeEventFullOutput,
  extractUnprojectedActivityContent,
  unprojectedPayloadHasDroppedText,
} from "./activityFullOutput.ts";
import { projectActivityPayload } from "./ActivityPayloadProjection.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./Layers/ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);

describe("activityFullOutput helpers", () => {
  it("extracts full markdown output from task.completed while keeping short summaries inline", () => {
    const fullMarkdown = [
      "## Review Verdict: Ready with minor tweaks",
      "",
      "1. **Layout:** Tighten header alignment on narrow viewports.",
      "2. **Accessibility:** Ensure copy button has a descriptive label.",
      "3. **Performance:** Avoid holding full logs in live thread state.",
    ].join("\n");

    const event: ProviderRuntimeEvent = {
      type: "task.completed",
      eventId: EventId.make("evt-task-1"),
      provider: ProviderDriverKind.make("antigravity"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        taskId: RuntimeTaskId.make("agy-subagent:sub-1"),
        status: "completed",
        title: "Design Reviewer (self)",
        summary: "Review Verdict: Ready with minor tweaks",
        output: fullMarkdown,
        outputFormat: "markdown",
      },
    };
    const activity: OrchestrationThreadActivity = {
      id: EventId.make("task:thread-1:agy-subagent:sub-1"),
      tone: "info",
      kind: "task.completed",
      summary: "Task completed",
      createdAt: "2026-06-01T12:00:00.000Z",
      turnId: null,
      payload: {
        taskId: "agy-subagent:sub-1",
        status: "completed",
        title: "Design Reviewer (self)",
        summary: "Review Verdict: Ready with minor tweaks",
        detail: "Review Verdict: Ready with minor tweaks",
      },
    };

    expect(extractRuntimeEventFullOutput(event, activity)).toEqual({
      content: fullMarkdown,
      format: "markdown",
    });

    const shortEvent: ProviderRuntimeEvent = {
      ...event,
      payload: {
        taskId: RuntimeTaskId.make("agy-subagent:sub-2"),
        status: "completed",
        summary: "SUB_OK",
      },
    };
    const shortActivity: OrchestrationThreadActivity = {
      ...activity,
      payload: {
        taskId: "agy-subagent:sub-2",
        status: "completed",
        summary: "SUB_OK",
        detail: "SUB_OK",
      },
    };
    expect(extractRuntimeEventFullOutput(shortEvent, shortActivity)).toBeNull();
  });

  it("marks projected tool rows with hasFullOutput when raw output is stripped", () => {
    const fullStdout = Array.from({ length: 12 }, (_, idx) => `test case ${idx + 1}: PASS`).join(
      "\n",
    );
    const activity: OrchestrationThreadActivity = {
      id: EventId.make("act-tool-1"),
      tone: "tool",
      kind: "tool.completed",
      summary: "Ran command",
      createdAt: "2026-06-01T12:00:00.000Z",
      turnId: null,
      payload: {
        itemType: "command_execution",
        title: "Ran command",
        detail: "test case 1: PASS",
        data: {
          command: "pnpm test",
          rawOutput: { stdout: fullStdout },
        },
      },
    };

    const projected = projectActivityPayload(activity);
    const projectedPayload = projected.payload as Record<string, unknown>;
    expect(projectedPayload.hasFullOutput).toBe(true);
    expect(
      unprojectedPayloadHasDroppedText(
        activity.payload as Record<string, unknown>,
        projectedPayload,
      ),
    ).toBe(true);
    expect(extractUnprojectedActivityContent(activity)).toEqual({
      content: fullStdout,
      format: "plain",
    });
  });

  it("skips off-band storage for small MCP results but captures oversized MCP results", () => {
    const smallMcpEvent: ProviderRuntimeEvent = {
      type: "item.completed",
      eventId: EventId.make("evt-mcp-small"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-mcp"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "mcp_tool_call",
        status: "completed",
        title: "MCP tool call",
        detail: "mcp__demo__ping: {}",
        data: {
          item: {
            server: "demo",
            tool: "ping",
            result: { content: [{ type: "text", text: "OK" }] },
          },
        },
      },
    };
    const smallMcpActivity: OrchestrationThreadActivity = {
      id: EventId.make("evt-mcp-small"),
      tone: "tool",
      kind: "tool.completed",
      summary: "MCP tool call",
      createdAt: "2026-06-01T12:00:00.000Z",
      turnId: null,
      payload: {
        itemType: "mcp_tool_call",
        detail: "mcp__demo__ping: {}",
        data: smallMcpEvent.payload.data,
      },
    };
    expect(extractRuntimeEventFullOutput(smallMcpEvent, smallMcpActivity)).toBeNull();

    const oversizedText = "M".repeat(9_500);
    const largeMcpEvent: ProviderRuntimeEvent = {
      ...smallMcpEvent,
      eventId: EventId.make("evt-mcp-large"),
      payload: {
        ...smallMcpEvent.payload,
        data: {
          item: {
            server: "demo",
            tool: "dump",
            result: { content: [{ type: "text", text: oversizedText }] },
          },
        },
      },
    };
    const largeMcpActivity: OrchestrationThreadActivity = {
      ...smallMcpActivity,
      id: EventId.make("evt-mcp-large"),
      payload: {
        itemType: "mcp_tool_call",
        detail: "mcp__demo__dump: {}",
        data: largeMcpEvent.payload.data,
      },
    };
    expect(extractRuntimeEventFullOutput(largeMcpEvent, largeMcpActivity)).toEqual({
      content: oversizedText,
      format: "plain",
    });
  });
});

const queryLayer = it.layer(
  Layer.mergeAll(OrchestrationProjectionSnapshotQueryLive, ActivityFullOutputRepositoryLive).pipe(
    Layer.provideMerge(RepositoryIdentityResolver.layer),
    Layer.provideMerge(NodeSqliteClient.layerMemory()),
    Layer.provideMerge(NodeServices.layer),
  ),
);

queryLayer("ProjectionSnapshotQuery.getThreadActivityContent", (it) => {
  it.effect(
    "returns stored full output (even after gzip compression) and falls back to historical tool payloads",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const query = yield* ProjectionSnapshotQuery;
        const fullOutputRepo = yield* ActivityFullOutputRepository;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread-on-demand");
        const storedActivityId = EventId.make("activity-stored-subagent");
        const historicalActivityId = EventId.make("activity-historical-tool");

        const subagentReport = [
          "## Architecture Audit",
          "",
          ...Array.from(
            { length: 20 },
            (_, i) =>
              `- **Point ${i + 1}:** Keep live thread snapshots compact and pull details on request.`,
          ),
        ].join("\n");

        yield* fullOutputRepo.upsert({
          threadId,
          activityId: storedActivityId,
          content: subagentReport,
          format: "markdown",
          createdAt: "2025-01-01T00:00:00.000Z",
        });
        yield* fullOutputRepo.compressOlderThan({
          olderThanIso: "2025-02-01T00:00:00.000Z",
          nowIso: "2025-02-02T00:00:00.000Z",
          limit: 10,
        });

        const storedContent = yield* query.getThreadActivityContent!(threadId, storedActivityId);
        assert.isTrue(Option.isSome(storedContent));
        if (Option.isSome(storedContent)) {
          assert.strictEqual(storedContent.value.content, subagentReport);
          assert.strictEqual(storedContent.value.format, "markdown");
          assert.strictEqual(storedContent.value.compressed, true);
        }

        // Historical tool row written before activity_full_outputs existed.
        const historicalStdout = "line 1\nline 2\nline 3\nfull historical build output";
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
          )
          VALUES (
            ${historicalActivityId},
            ${threadId},
            NULL,
            'tool',
            'tool.completed',
            'Ran command',
            ${encodeJson({
              itemType: "command_execution",
              title: "Ran command",
              detail: "line 1",
              data: { command: "echo test", rawOutput: { stdout: historicalStdout } },
            })},
            '2025-03-01T00:00:00.000Z'
          )
        `;

        const historicalContent = yield* query.getThreadActivityContent!(
          threadId,
          historicalActivityId,
        );
        assert.isTrue(Option.isSome(historicalContent));
        if (Option.isSome(historicalContent)) {
          assert.strictEqual(historicalContent.value.content, historicalStdout);
          assert.strictEqual(historicalContent.value.format, "plain");
          assert.strictEqual(historicalContent.value.compressed, false);
        }

        const missing = yield* query.getThreadActivityContent!(
          threadId,
          EventId.make("activity-does-not-exist"),
        );
        assert.isTrue(Option.isNone(missing));
      }),
  );
});
