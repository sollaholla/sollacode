// @effect-diagnostics nodeBuiltinImport:off - A Git ref transaction keeps its locks until the checkout is updated.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

class VibeRefUpdateError extends Data.TaggedError("VibeRefUpdateError")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

interface VibeRefTransaction {
  readonly prepare: Effect.Effect<void, VibeRefUpdateError>;
  readonly commit: Effect.Effect<void, VibeRefUpdateError>;
}

export const openVibeRefTransaction = (
  cwd: string,
  ref: string,
  oldCommit: string,
  newCommit: string,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const git = NodeChildProcess.spawn("git", ["update-ref", "--stdin"], {
        cwd,
        stdio: "pipe",
        windowsHide: true,
        timeout: 120_000,
      });
      const lines = NodeReadline.createInterface({ input: git.stdout })[Symbol.asyncIterator]();
      let stderr = "";
      let processError: Error | undefined;
      let committed = false;
      git.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      git.on("error", (error) => {
        processError = error;
      });
      git.stdin.on("error", (error) => {
        processError ??= error;
      });
      const exited = new Promise<void>((resolve) => {
        git.once("close", () => resolve());
      });
      const command = (text: string, expected: string) =>
        Effect.tryPromise({
          try: async () => {
            git.stdin.write(text);
            const response = await lines.next();
            if (response.value === expected) return;
            if (response.done) await exited;
            throw processError ?? new Error(stderr.trim() || "Git did not confirm the ref update.");
          },
          catch: (cause) =>
            new VibeRefUpdateError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });
      const transaction: VibeRefTransaction = {
        prepare: command("start\n", "start: ok").pipe(
          Effect.andThen(
            command(
              `option no-deref\nupdate ${ref} ${newCommit} ${oldCommit}\nprepare\n`,
              "prepare: ok",
            ),
          ),
        ),
        commit: command("commit\n", "commit: ok").pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              committed = true;
            }),
          ),
        ),
      };
      return {
        transaction,
        close: async () => {
          if (!git.stdin.destroyed) git.stdin.end(committed ? undefined : "abort\n");
          await exited;
        },
      };
    }),
    ({ close }) => Effect.promise(close),
  ).pipe(Effect.map(({ transaction }) => transaction));
