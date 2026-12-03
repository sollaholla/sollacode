/**
 * Resumes the chat that installed an update once the new version is running.
 *
 * The app's own startup resume only restarts chats whose last turn was saved
 * as unfinished. A provider can run work Solla never sees as a turn: Claude
 * Code answers a finished background task on its own, so an agent that
 * installs an update from that work leaves its chat looking idle, and after
 * the restart nothing resumed it. `app_update` therefore records the chat
 * that asked (`remember`), and the new server, once started, sends that chat
 * a resume message itself (`AppUpdateResumeLive`), unless its last turn was
 * left unfinished, which the startup resume already handles.
 */
import { CommandId, MessageId, ThreadId, type OrchestrationThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

const PendingResume = Schema.Struct({
  threadId: Schema.String,
  version: Schema.String,
  at: Schema.String,
});
const PendingResumes = Schema.fromJsonString(Schema.Array(PendingResume));
type PendingResume = typeof PendingResume.Type;
const decodePending = Schema.decodeUnknownOption(PendingResumes);
const encodePending = Schema.encodeSync(PendingResumes);

/** An install that has not restarted within this long failed; its record is dropped. */
export const PENDING_RESUME_MAX_AGE_MS = 60 * 60_000;
/** Lets boot recovery mark interrupted turns before deciding who resumes. */
const STARTUP_SETTLE = Duration.seconds(12);

const FILE_NAME = "app-update-resume.json";

const pendingPath = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, FILE_NAME);
});

const readPending = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* pendingPath;
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => "[]"));
  return Option.getOrElse(decodePending(text), () => []);
});

/** Records that `threadId` asked to install `version`; the new server resumes it. */
export const rememberAppUpdateResume = (input: { threadId: string; version: string }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const kept = (yield* readPending).filter(
      (entry) =>
        entry.threadId !== input.threadId &&
        DateTime.toEpochMillis(now) - Date.parse(entry.at) < PENDING_RESUME_MAX_AGE_MS,
    );
    yield* writeFileStringAtomically({
      filePath: yield* pendingPath,
      contents: encodePending([
        ...kept.slice(-9),
        { threadId: input.threadId, version: input.version, at: DateTime.formatIso(now) },
      ]),
    });
  }).pipe(Effect.ignoreCause({ log: true }));

/**
 * Whether the server should resume this chat itself: it exists, and its last
 * turn neither is still going nor was left unfinished (the startup resume
 * restarts those, and resuming twice would send two messages).
 */
export const shouldResumeAfterUpdate = (
  shell: Pick<OrchestrationThreadShell, "archivedAt" | "latestTurn" | "session">,
): boolean => {
  if (shell.archivedAt !== null) return false;
  const turnState = shell.latestTurn?.state;
  if (turnState === "incomplete" || turnState === "running") return false;
  const status = shell.session?.status;
  return status !== "starting" && status !== "running";
};

export const resumeMessageText = (installed: string, running: string) =>
  installed === running
    ? `Solla Code ${running} finished installing and restarted. Continue the task you were working on from where you left off.`
    : `The update to Solla Code ${installed} you started ended with ${running} running, so the install did not take. Check the update log, then continue the task you were working on.`;

export const AppUpdateResumeLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const projection = yield* ProjectionSnapshotQuery;
    const engine = yield* OrchestrationEngineService;
    const resume = Effect.gen(function* () {
      const pending = yield* readPending;
      if (pending.length === 0) return;
      // Taken before acting, so a crash here never resumes twice.
      yield* fs.remove(yield* pendingPath).pipe(Effect.ignore);
      const now = yield* DateTime.now;
      for (const entry of pending satisfies ReadonlyArray<PendingResume>) {
        if (DateTime.toEpochMillis(now) - Date.parse(entry.at) >= PENDING_RESUME_MAX_AGE_MS)
          continue;
        const threadId = ThreadId.make(entry.threadId);
        const shell = yield* projection
          .getThreadShellById(threadId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(shell) || !shouldResumeAfterUpdate(shell.value)) {
          yield* Effect.logInfo("app-update-resume.skipped", { threadId });
          continue;
        }
        const id = `app-update-resume:${entry.threadId}:${entry.at}`;
        yield* engine
          .dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(id),
            threadId,
            message: {
              messageId: MessageId.make(id),
              role: "user",
              text: resumeMessageText(entry.version, packageJson.version),
              attachments: [],
            },
            modelSelection: shell.value.modelSelection,
            runtimeMode: shell.value.runtimeMode,
            interactionMode: shell.value.interactionMode,
            createdAt: DateTime.formatIso(yield* DateTime.now),
          })
          .pipe(Effect.ignoreCause({ log: true }));
        yield* Effect.logInfo("app-update-resume.resumed", { threadId });
      }
    }).pipe(Effect.ignoreCause({ log: true }));
    yield* Effect.sleep(STARTUP_SETTLE).pipe(
      Effect.andThen(resume),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
);
