import {
  MessageId,
  OrchestrationLatestTurn,
  OrchestrationSession,
  OrchestrationThreadActivity,
  TurnId,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";
import { deriveDeliveredMessageIds } from "../../messageDelivery";
import { derivePhase } from "../../session-logic";
import { MessagesTimeline } from "./MessagesTimeline";
import { buildProps, buildUserTimelineEntry } from "./MessagesTimeline.fixtures";
import "../../index.css";

const snapshot = Schema.Struct({
  activities: Schema.Array(OrchestrationThreadActivity),
  session: OrchestrationSession,
  latestTurn: Schema.NullOr(OrchestrationLatestTurn),
});
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      messageId: MessageId,
      createdAt: Schema.String,
      before: snapshot,
      after: snapshot,
      starts: Schema.Array(TurnId),
    }),
  ),
);

it("renders the persisted Resume message through Codex delivery", async () => {
  const trace = decode(await commands.readFile(import.meta.env.VIBE_CODEX_TRACE));
  expect(trace.starts).toEqual([trace.after.latestTurn?.turnId]);
  const dark = document.documentElement.classList.contains("dark");
  const host = document.createElement("div");
  host.style.cssText = "display:flex;flex-direction:column;height:100vh";
  document.body.append(host);
  const root = createRoot(host);
  try {
    const entry = buildUserTimelineEntry("Resume delivery");
    entry.createdAt = trace.createdAt;
    entry.message.updatedAt = trace.createdAt;
    const id = trace.messageId;
    entry.message.id = id;
    entry.message.createdAt = trace.createdAt;
    for (const width of [390, 1280]) {
      await page.viewport(width, 640);
      for (const resolvedTheme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
        for (const phase of ["before", "after"] as const) {
          const { session, latestTurn, activities } = trace[phase];
          const delivered = deriveDeliveredMessageIds(activities);
          const state = derivePhase(session);
          expect(state).toBe(phase === "before" ? "connecting" : "running");
          root.render(
            <MessagesTimeline
              {...buildProps()}
              resolvedTheme={resolvedTheme}
              latestTurn={latestTurn}
              runningTurnId={session.activeTurnId}
              isWorking={state === "running" || state === "connecting"}
              timelineEntries={[entry]}
              newestUserMessageId={id}
              deliveryReceiptsExpected
              deliveryProviderName="Codex"
              deliveredMessageIds={delivered}
            />,
          );
          const queued = "Queued for Codex";
          const working = "Working...";
          await expect
            .poll(() => host.textContent)
            .toContain(phase === "before" ? queued : working);
          expect(host.textContent).not.toContain(phase === "before" ? working : queued);
        }
      }
    }
  } finally {
    root.unmount();
    host.remove();
    document.documentElement.classList.toggle("dark", dark);
  }
});
