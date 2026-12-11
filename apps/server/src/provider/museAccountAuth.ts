import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

import { museAuthFilePath } from "./museProtocol.ts";
import type {
  ProviderAccountAuthStatus,
  ProviderInteractiveAccountAuthCapability,
} from "./ProviderDriver.ts";

export class MuseAccountAuthError extends Data.TaggedError("MuseAccountAuthError")<{
  readonly message: string;
}> {}
const authError = (message: string) => new MuseAccountAuthError({ message });

/**
 * The account identity `muse login` writes beside the credential.
 *
 * Only the two display fields are decoded. The same file holds the bearer
 * material, which has no business leaving this module, so nothing else is
 * read and nothing read here is logged.
 */
const decodeMuseAuthFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      providers: Schema.optional(
        Schema.Struct({
          meta: Schema.optional(
            Schema.Struct({
              user_email: Schema.optional(Schema.String),
              user_full_name: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

type MuseAuthStatus = ProviderAccountAuthStatus & {
  readonly credential: "missing" | "empty" | "unreadable" | "present";
};

const credentialRepairMessage =
  "The Muse credential file has no usable login or cannot be read. Confirm an account replacement to repair it.";

/** Muse has no status command. Read identity and credential state from its auth file. */
export const readMuseAuthStatus = Effect.fn("readMuseAuthStatus")(function* (config: {
  readonly environment: NodeJS.ProcessEnv;
  readonly fs: FileSystem.FileSystem;
}): Effect.fn.Return<MuseAuthStatus> {
  const result = yield* config.fs
    .readFileString(museAuthFilePath(config.environment))
    .pipe(Effect.result);
  if (result._tag === "Failure") {
    const credential = result.failure.reason._tag === "NotFound" ? "missing" : "unreadable";
    return { credential, loggedIn: false, accountLabel: null };
  }
  if (result.success.trim().length === 0) {
    return { credential: "empty", loggedIn: false, accountLabel: null };
  }
  const parsed = yield* decodeMuseAuthFile(result.success).pipe(Effect.orElseSucceed(() => null));
  const meta = parsed?.providers?.meta;
  // Native logout can leave the file behind with an empty providers map.
  if (parsed?.providers !== undefined && meta === undefined) {
    return { credential: "empty", loggedIn: false, accountLabel: null };
  }
  const label = meta?.user_email?.trim() || meta?.user_full_name?.trim() || null;
  // Unrecognized nonempty credentials still require confirmation before replacement.
  return { credential: "present", loggedIn: true, accountLabel: label };
});

/** Meta's device-code page, as `muse login` prints it. */
const MUSE_AUTH_URL_PATTERN = /https:\/\/[^\s]*auth\.meta\.com\/[^\s]*/i;

/**
 * Sign in to, or switch, the Meta account Muse Code uses.
 *
 * `muse login` is a device-code flow and - unusually for a CLI login - needs
 * no TTY at all: run on plain pipes it prints
 *
 *     Open this page to sign in:
 *       https://auth.meta.com/oauth/device/?code=XXXX-XXXX
 *     confirm this code matches:
 *       XXXX-XXXX
 *     Waiting for approval…
 *
 * and then blocks until the page is approved. So this needs none of the
 * pty-and-screen-scraping the Antigravity flow does: spawn it, lift the URL
 * out of the first lines, hand it to the UI, and wait for the process to
 * exit. The code is shown inside the URL the person opens, so there is
 * nothing for them to type back and `onSubmitCode` is never armed.
 */
export function makeMuseAccountAuth(config: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
}): ProviderInteractiveAccountAuthCapability {
  return {
    switchAccount: Effect.fn("MuseAccountAuth.switchAccount")(function* (input) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const fs = yield* FileSystem.FileSystem;
      const credentialPath = museAuthFilePath(config.environment);
      let loginEnvironment = config.environment;

      if (!input.allowLogout) {
        const current = yield* readMuseAuthStatus({ environment: config.environment, fs });
        if (current.credential !== "missing") {
          return yield* authError(
            current.loggedIn
              ? "Muse is already signed in. Confirm an account replacement to use a different login."
              : credentialRepairMessage,
          );
        }

        // Muse login may overwrite a credential after browser approval. Write
        // into an isolated config directory, then install only if the real
        // credential is still absent. Keeping both on the same volume allows
        // an atomic no-replace install.
        const path = yield* Path.Path;
        const configDir = path.dirname(credentialPath);
        const temporaryConfigHome = yield* Effect.gen(function* () {
          yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 });
          return yield* fs.makeTempDirectoryScoped({
            directory: configDir,
            prefix: ".solla-login-",
          });
        }).pipe(
          Effect.mapError(() => authError("Could not prepare a private Muse sign-in directory.")),
        );
        loginEnvironment = {
          ...config.environment,
          XDG_CONFIG_HOME: temporaryConfigHome,
          HOME: temporaryConfigHome,
          USERPROFILE: temporaryConfigHome,
          APPDATA: temporaryConfigHome,
          LOCALAPPDATA: temporaryConfigHome,
          // The launcher reads MUSE_AUTH_PATH. The native CLI uses XDG and
          // otherwise can write to the user's OS credential store.
          MUSE_AUTH_PATH: museAuthFilePath({ XDG_CONFIG_HOME: temporaryConfigHome }),
          TBH_CREDENTIAL_BACKEND: "file",
        };
      }

      if (input.allowLogout && input.wasAuthenticated) {
        // Best effort. A logout that fails must not strand the person on the
        // old account with no way forward - `muse login` overwrites the
        // credential anyway, so the switch can still succeed without it.
        const logoutCommand = yield* resolveSpawnCommand(config.binaryPath, ["logout"], {
          env: config.environment,
        }).pipe(Effect.orElseSucceed(() => null));
        if (logoutCommand !== null) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make(logoutCommand.command, logoutCommand.args, {
                  env: config.environment,
                  extendEnv: false,
                  shell: logoutCommand.shell,
                }),
              );
              yield* child.exitCode;
            }),
          ).pipe(Effect.timeout("20 seconds"), Effect.ignore);
        }
      }

      const command = yield* resolveSpawnCommand(config.binaryPath, ["login"], {
        env: loginEnvironment,
      }).pipe(Effect.mapError(() => authError("Could not start muse login.")));

      const child = yield* spawner
        .spawn(
          ChildProcess.make(command.command, command.args, {
            env: loginEnvironment,
            extendEnv: false,
            shell: command.shell,
          }),
        )
        .pipe(Effect.mapError(() => authError("Could not start muse login.")));
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

      const urlSeen = yield* Deferred.make<void>();
      let buffered = "";
      let announced = false;
      const scan = (chunk: string) => {
        if (announced) return;
        // Bounded: the URL is in the first lines, and an unbounded buffer on
        // a process that waits indefinitely is a slow leak.
        buffered = (buffered + chunk).slice(-8_000);
        const match = buffered.match(MUSE_AUTH_URL_PATTERN);
        if (!match) return;
        announced = true;
        input.onProgress({ authUrl: match[0] });
        Deferred.doneUnsafe(urlSeen, Effect.void);
      };

      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Effect.sync(() => scan(chunk))),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Effect.sync(() => scan(chunk))),
        Effect.ignore,
        Effect.forkScoped,
      );

      // Surface the page as soon as it is printed. Without this the UI shows
      // a bare spinner for the whole approval, which is the part that needs
      // the person to actually do something.
      yield* Deferred.await(urlSeen).pipe(Effect.timeout("30 seconds"), Effect.ignore);

      // The wall clock for a human to open a page and approve a code. Shorter
      // than this and a phone unlock loses the sign-in.
      const exitCode = yield* child.exitCode.pipe(
        Effect.timeout("10 minutes"),
        Effect.mapError(() =>
          authError("Muse sign-in timed out before the page was approved. Try again."),
        ),
      );

      const status = yield* readMuseAuthStatus({ environment: loginEnvironment, fs });
      if (!status.loggedIn) {
        return yield* Effect.fail(
          authError(
            exitCode === 0
              ? "Muse reported a completed sign-in but wrote no credential."
              : "Muse sign-in did not complete. Approve the page in your browser, then try again.",
          ),
        );
      }
      if (!input.allowLogout) {
        const newCredential = museAuthFilePath(loginEnvironment);
        yield* fs.chmod(newCredential, 0o600).pipe(
          Effect.andThen(fs.link(newCredential, credentialPath)),
          Effect.mapError(() =>
            authError(
              "Could not install the new Muse login. Any credential already on this host was kept.",
            ),
          ),
        );
      }
      return status;
    }),
  };
}
