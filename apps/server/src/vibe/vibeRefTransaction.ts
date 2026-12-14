// @effect-diagnostics nodeBuiltinImport:off - A Git ref transaction keeps its locks until the checkout is updated.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const VIBE_REF_TRANSACTION_COMMAND_TIMEOUT_MS = 120_000;

export class VibeRefUpdateError extends Data.TaggedError("VibeRefUpdateError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export interface VibeRefTransaction {
  readonly prepare: Effect.Effect<void, VibeRefUpdateError>;
  readonly commit: Effect.Effect<void, VibeRefUpdateError>;
}

const OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function isValidLocalBranchRef(ref: string): boolean {
  if (!ref.startsWith("refs/heads/")) return false;
  const branch = ref.slice("refs/heads/".length);
  if (
    branch.length === 0 ||
    branch === "@" ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    branch.includes("\\") ||
    /[\s~^:?*[\]]/u.test(branch)
  ) {
    return false;
  }
  const segments = branch.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock")) {
      return false;
    }
  }
  for (let index = 0; index < branch.length; index += 1) {
    const code = branch.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export const openVibeRefTransaction = (
  cwd: string,
  ref: string,
  oldCommit: string,
  newCommit: string,
) =>
  Effect.gen(function* () {
    if (!isValidLocalBranchRef(ref)) {
      return yield* new VibeRefUpdateError({
        message: `Invalid local branch ref for transaction: ${ref}`,
        cause: ref,
      });
    }
    if (!OBJECT_ID_PATTERN.test(oldCommit) || !OBJECT_ID_PATTERN.test(newCommit)) {
      return yield* new VibeRefUpdateError({
        message: "Invalid commit object ID for ref transaction.",
        cause: { oldCommit, newCommit },
      });
    }
    return yield* Effect.acquireRelease(
      Effect.sync(() => {
        const git = NodeChildProcess.spawn("git", ["update-ref", "--stdin", "-z"], {
          cwd,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
          stdio: "pipe",
          windowsHide: true,
          timeout: 120_000,
        });
        const rl = NodeReadline.createInterface({ input: git.stdout });
        const lines = rl[Symbol.asyncIterator]();
        let stderr = "";
        let processError: Error | undefined;
        let committed = false;
        let closed = false;
        git.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4096);
        });
        const exited = new Promise<void>((resolve) => {
          const done = () => {
            if (closed) return;
            closed = true;
            resolve();
          };
          git.once("close", done);
          git.once("error", (error) => {
            processError ??= error;
            done();
          });
        });
        git.stdin.on("error", (error) => {
          processError ??= error;
        });
        const command = (text: string, expected: string) =>
          Effect.tryPromise({
            try: async (signal) => {
              if (processError) throw processError;
              if (closed || git.stdin.destroyed || !git.stdin.writable) {
                throw new Error(stderr.trim() || "Git stdin is closed.");
              }
              const onAbort = () => {
                rl.close();
                if (!closed) git.kill("SIGTERM");
              };
              if (signal.aborted) {
                onAbort();
                throw new Error("Git ref transaction was aborted.");
              }
              signal.addEventListener("abort", onAbort, { once: true });
              try {
                git.stdin.write(text);
                const response = await lines.next();
                if (response.value === expected) return;
                if (response.done) await exited;
                throw (
                  processError ?? new Error(stderr.trim() || "Git did not confirm the ref update.")
                );
              } finally {
                signal.removeEventListener("abort", onAbort);
              }
            },
            catch: (cause) =>
              new VibeRefUpdateError({
                message: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(VIBE_REF_TRANSACTION_COMMAND_TIMEOUT_MS),
              orElse: () =>
                Effect.fail(
                  new VibeRefUpdateError({
                    message: `Git ref transaction timed out after ${Math.round(VIBE_REF_TRANSACTION_COMMAND_TIMEOUT_MS / 1000)}s.`,
                    cause: expected,
                  }),
                ),
            }),
          );
        const transaction: VibeRefTransaction = {
          prepare: command("start\0", "start: ok").pipe(
            Effect.andThen(
              command(
                `option no-deref\0update ${ref}\0${newCommit}\0${oldCommit}\0prepare\0`,
                "prepare: ok",
              ),
            ),
          ),
          commit: command("commit\0", "commit: ok").pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                committed = true;
              }),
            ),
          ),
        };
        return {
          transaction,
          beginClose: () => {
            rl.close();
            if (!closed && !git.stdin.destroyed && git.stdin.writable) {
              git.stdin.end(committed ? undefined : "abort\0");
            }
          },
          exited,
          kill: () => {
            if (!closed) git.kill("SIGTERM");
          },
          killForce: () => {
            if (!closed) git.kill("SIGKILL");
          },
        };
      }),
      ({ beginClose, exited, kill, killForce }) =>
        Effect.sync(beginClose).pipe(
          Effect.andThen(
            Effect.promise(() => exited).pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.flatMap((completed) =>
                completed._tag === "None"
                  ? Effect.sync(kill).pipe(
                      Effect.andThen(
                        Effect.promise(() => exited).pipe(
                          Effect.timeoutOption("2 seconds"),
                          Effect.flatMap((terminated) =>
                            terminated._tag === "None"
                              ? Effect.sync(killForce).pipe(
                                  Effect.andThen(
                                    Effect.promise(() => exited).pipe(
                                      Effect.timeoutOption("2 seconds"),
                                    ),
                                  ),
                                )
                              : Effect.void,
                          ),
                        ),
                      ),
                    )
                  : Effect.void,
              ),
            ),
          ),
          Effect.ignoreCause({ log: true }),
        ),
    ).pipe(Effect.map(({ transaction }) => transaction));
  });
