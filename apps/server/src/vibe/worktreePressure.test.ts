// @effect-diagnostics nodeBuiltinImport:off - Temporary managed checkout fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderSession,
  type ProviderSendTurnInput,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { makeWorktreePressureCheck } from "./worktreePressure.ts";

it.effect("nudges only the growing checkout's live owner and never queues an idle turn", () =>
  Effect.gen(function* () {
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pressure-"));
    try {
      const cwd = NodePath.join(base, "studio", "vibe-big");
      const other = NodePath.join(base, "studio", "vibe-small");
      for (const dir of [cwd, other]) {
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(dir, ".git"), "fixture");
      }
      const now = "2026-12-01T01:00:00.000Z";
      const instance = ProviderInstanceId.make("codex");
      const owner: ProviderSession = {
        threadId: ThreadId.make("vibe-item:task:one"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: instance,
        status: "running",
        activeTurnId: TurnId.make("first"),
        runtimeMode: "full-access",
        createdAt: now,
        updatedAt: now,
        cwd,
      };
      const idle = Array.from(
        { length: 30 },
        (_, i): ProviderSession => ({
          ...owner,
          status: "ready",
          threadId: ThreadId.make("idle-" + i),
          activeTurnId: undefined,
        }),
      );
      let sessions: ProviderSession[] = [
        owner,
        { ...owner, cwd: other, threadId: ThreadId.make("second") },
        ...idle,
      ];
      const sends: ProviderSendTurnInput[] = [];
      const lookups = new Set<ThreadId>();
      let growth = 0;
      let unsupported = false;
      let replaceDuringWalk = false;
      const check = makeWorktreePressureCheck(
        base,
        {
          listSessions: () => Effect.succeed(sessions),
          getCapabilities: () =>
            Effect.succeed({
              sessionModelSwitch: "unsupported",
              liveSteering: unsupported ? "unsupported" : "native",
            }),
          sendTurn: (input) =>
            Effect.sync(() => {
              sends.push(input);
              return { threadId: input.threadId, turnId: input.liveSteerTarget!.activeTurnId };
            }),
        },
        {
          getThreadShellById: (id) => {
            lookups.add(id);
            const session = sessions.find((s) => s.threadId === id)!;
            const shell: OrchestrationThreadShell = {
              id,
              projectId: ProjectId.make("studio"),
              title: "Work",
              modelSelection: { instanceId: instance, model: "test" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: session.cwd!,
              latestTurn: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              latestUserMessageAt: now,
              hasPendingApprovals: false,
              hasPendingUserInput: false,
              hasActionableProposedPlan: false,
              isSideChat: false,
              sideChatParentThreadId: null,
              session: {
                threadId: id,
                providerName: "codex",
                runtimeMode: "full-access",
                status: "running",
                activeTurnId: session.activeTurnId!,
                lastError: null,
                updatedAt: now,
              },
            };
            return Effect.succeed(Option.some(shell));
          },
        },
        () => Effect.succeed(10 * 1024 ** 3),
        (_, rows) =>
          Effect.sync(() => {
            if (replaceDuringWalk)
              sessions = [{ ...owner, activeTurnId: TurnId.make("replacement") }];
            return {
              usageTruncated: false,
              freeBytes: null,
              usage: rows.map((row) => ({
                ...row,
                bytes: NonNegativeInt.make(row.worktreePath.endsWith("vibe-big") ? growth : 10),
              })),
            };
          }),
      );
      yield* check;
      growth = 1024 ** 3;
      yield* check;
      yield* check;
      expect(sends).toHaveLength(1);
      expect(sends[0]?.threadId).toBe(owner.threadId);
      expect(sends[0]?.liveSteerTarget).toEqual({
        providerInstanceId: instance,
        activeTurnId: owner.activeTurnId,
      });
      expect(sends[0]?.input).toContain("Skip uncertain candidates");
      expect(lookups.size).toBe(2);
      sessions = [owner, { ...owner, threadId: ThreadId.make("peer") }];
      growth *= 2;
      yield* check;
      sessions = [owner];
      yield* check;
      growth *= 2;
      replaceDuringWalk = true;
      yield* check;
      replaceDuringWalk = false;
      yield* check;
      unsupported = true;
      growth *= 2;
      yield* check;
      expect(sends).toHaveLength(1);
    } finally {
      NodeFS.rmSync(base, { recursive: true });
    }
  }),
);
