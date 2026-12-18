// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/**
 * Waits for `filePath` to satisfy `match` using an `fs.watch` observer rather
 * than a polling sleep loop. Attaches the watcher before checking existing
 * contents so concurrent writes cannot be missed.
 */
export const watchFileUntil = <A>(
  filePath: string,
  match: (content: string) => A | undefined,
  timeoutMs: number,
  timeoutMessage: string,
): Effect.Effect<A> =>
  Effect.callback<A>((resume) => {
    let settled = false;
    let watcher: NodeFS.FSWatcher | undefined;

    const finish = (effect: Effect.Effect<A>) => {
      if (settled) return;
      settled = true;
      watcher?.close();
      resume(effect);
    };

    const check = () => {
      if (settled) return;
      try {
        const content = NodeFS.readFileSync(filePath, "utf8");
        const matched = match(content);
        if (matched !== undefined) {
          finish(Effect.succeed(matched));
        }
      } catch {
        // File does not exist yet; subsequent fs.watch events will re-check.
      }
    };

    let watchDir = NodePath.dirname(filePath);
    while (!NodeFS.existsSync(watchDir)) {
      const parent = NodePath.dirname(watchDir);
      if (parent === watchDir) break;
      watchDir = parent;
    }

    watcher = NodeFS.watch(watchDir, { recursive: true, persistent: false }, check);
    check();

    return Effect.sync(() => {
      settled = true;
      watcher?.close();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(timeoutMs),
      orElse: () => Effect.die(new Error(timeoutMessage)),
    }),
    // Always time out on wall-clock time so this helper works in both live and TestClock suites.
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );
