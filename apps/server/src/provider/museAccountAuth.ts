// @effect-diagnostics nodeBuiltinImport:off - Credential path inspection requires lstat and O_NOFOLLOW so symlinks are never followed.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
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
 * Validate credential presence and read its display identity. Bearer material
 * stays in this module and never appears in errors or logs.
 */
const decodeMuseAuthFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      providers: Schema.optional(
        Schema.Struct({
          meta: Schema.optional(
            Schema.Struct({
              access_token: Schema.optional(Schema.String),
              api_key: Schema.optional(Schema.String),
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
  readonly credential: "missing" | "empty" | "invalid" | "unreadable" | "non-regular" | "present";
};

const credentialRepairMessage =
  "The Muse credential file has no usable login or cannot be read. Confirm an account replacement to repair it.";

const legacyUpgradeMessage = "Update your Solla Code client before replacing a signed-in account.";

const parseMuseCredential = Effect.fn("parseMuseCredential")(function* (
  raw: string,
): Effect.fn.Return<MuseAuthStatus> {
  if (raw.trim().length === 0) {
    return { credential: "empty", loggedIn: false, accountLabel: null };
  }
  const parsed = yield* decodeMuseAuthFile(raw).pipe(Effect.orElseSucceed(() => null));
  if (parsed === null) {
    return { credential: "invalid", loggedIn: false, accountLabel: null };
  }
  const meta = parsed.providers?.meta;
  // Native logout can leave the file behind with an empty providers map.
  if (parsed.providers !== undefined && meta === undefined) {
    return { credential: "empty", loggedIn: false, accountLabel: null };
  }
  if (!meta?.access_token?.trim() && !meta?.api_key?.trim()) {
    return { credential: "invalid", loggedIn: false, accountLabel: null };
  }
  const label = meta.user_email?.trim() || meta.user_full_name?.trim() || null;
  return { credential: "present", loggedIn: true, accountLabel: label };
});

class LstatError extends Data.TaggedError("LstatError")<{
  readonly code: string | undefined;
}> {}

function lstatFile(filePath: string) {
  return Effect.tryPromise({
    try: () => NodeFSP.lstat(filePath),
    catch: (cause) =>
      new LstatError({
        code:
          typeof cause === "object" && cause !== null && "code" in cause
            ? String((cause as { code?: unknown }).code)
            : undefined,
      }),
  });
}

function statsMatch(a: NodeFS.Stats, b: NodeFS.Stats): boolean {
  return (
    a.isFile() === b.isFile() &&
    a.isSymbolicLink() === b.isSymbolicLink() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.mtimeMs === b.mtimeMs
  );
}

function readRegularFileNoFollow(filePath: string) {
  return Effect.tryPromise({
    try: async () => {
      const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
      const nonBlock = NodeFS.constants.O_NONBLOCK ?? 0;
      // On Windows O_NOFOLLOW is 0; reject symlinks via lstat before opening.
      if (noFollow === 0) {
        const linkInfo = await NodeFSP.lstat(filePath);
        if (linkInfo.isSymbolicLink()) {
          const err = new Error("Symbolic link not allowed") as NodeJS.ErrnoException;
          err.code = "ELOOP";
          throw err;
        }
        if (!linkInfo.isFile()) {
          const err = new Error("Not a regular file") as NodeJS.ErrnoException;
          err.code = "EISDIR";
          throw err;
        }
      }
      const handle = await NodeFSP.open(filePath, NodeFS.constants.O_RDONLY | noFollow | nonBlock);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          const err = new Error("Not a regular file") as NodeJS.ErrnoException;
          err.code = "EISDIR";
          throw err;
        }
        const content = await handle.readFile("utf8");
        return { content, info };
      } finally {
        await handle.close();
      }
    },
    catch: (cause) =>
      new LstatError({
        code:
          typeof cause === "object" && cause !== null && "code" in cause
            ? String((cause as { code?: unknown }).code)
            : undefined,
      }),
  });
}

/** Muse has no status command. Read identity and credential state from its auth file. */
export const readMuseAuthStatus = Effect.fn("readMuseAuthStatus")(function* (config: {
  readonly environment: NodeJS.ProcessEnv;
  readonly fs: FileSystem.FileSystem;
}): Effect.fn.Return<MuseAuthStatus> {
  const credentialPath = museAuthFilePath(config.environment);
  const direct = yield* readRegularFileNoFollow(credentialPath).pipe(Effect.result);
  if (direct._tag === "Success") {
    return yield* parseMuseCredential(direct.success.content);
  }
  const code = direct.failure.code;
  // ELOOP (symlink) or EISDIR / non-regular file: surface distinctly so UI does not
  // offer an automatic repair flow that switchAccount will refuse.
  if (code === "ELOOP" || code === "EISDIR") {
    return { credential: "non-regular", loggedIn: false, accountLabel: null };
  }
  if (code !== "ENOENT") {
    // Distinguish unreadable regular files from symlinks/directories on platforms
    // that return EACCES before checking type.
    const lstatResult = yield* lstatFile(credentialPath).pipe(Effect.result);
    if (
      lstatResult._tag === "Success" &&
      (lstatResult.success.isSymbolicLink() || !lstatResult.success.isFile())
    ) {
      return { credential: "non-regular", loggedIn: false, accountLabel: null };
    }
    return { credential: "unreadable", loggedIn: false, accountLabel: null };
  }
  // Fallback to injected FileSystem for virtual/mock callers when the OS path is absent.
  const virtualStat = yield* config.fs.stat(credentialPath).pipe(Effect.result);
  if (virtualStat._tag === "Failure") {
    const credential = virtualStat.failure.reason._tag === "NotFound" ? "missing" : "unreadable";
    return { credential, loggedIn: false, accountLabel: null };
  }
  if (virtualStat.success.type !== "File") {
    return { credential: "non-regular", loggedIn: false, accountLabel: null };
  }
  const result = yield* config.fs.readFileString(credentialPath).pipe(Effect.result);
  if (result._tag === "Failure") {
    const credential = result.failure.reason._tag === "NotFound" ? "missing" : "unreadable";
    return { credential, loggedIn: false, accountLabel: null };
  }
  return yield* parseMuseCredential(result.success);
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
    requiresPty: false,
    switchAccount: Effect.fn("MuseAccountAuth.switchAccount")(function* (input) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const fs = yield* FileSystem.FileSystem;
      const credentialPath = museAuthFilePath(config.environment);
      const initialRead = yield* readRegularFileNoFollow(credentialPath).pipe(Effect.result);
      let existing:
        | { readonly kind: "missing" }
        | { readonly kind: "readable"; readonly content: string; readonly info: NodeFS.Stats }
        | { readonly kind: "unreadable"; readonly info: NodeFS.Stats };

      if (initialRead._tag === "Success") {
        existing = {
          kind: "readable",
          content: initialRead.success.content,
          info: initialRead.success.info,
        };
      } else if (initialRead.failure.code === "ENOENT") {
        existing = { kind: "missing" };
      } else if (initialRead.failure.code === "ELOOP" || initialRead.failure.code === "EISDIR") {
        return yield* authError(
          "The Muse credential path is not a regular file and cannot be repaired automatically.",
        );
      } else {
        const lstatResult = yield* lstatFile(credentialPath).pipe(Effect.result);
        if (lstatResult._tag === "Failure") {
          if (lstatResult.failure.code === "ENOENT") {
            existing = { kind: "missing" };
          } else {
            return yield* authError("Could not inspect the existing Muse credential.");
          }
        } else {
          const info = lstatResult.success;
          if (info.isSymbolicLink() || !info.isFile()) {
            return yield* authError(
              "The Muse credential path is not a regular file and cannot be repaired automatically.",
            );
          }
          if (!input.allowLogout) {
            return yield* authError(
              input.legacyClient ? legacyUpgradeMessage : credentialRepairMessage,
            );
          }
          existing = { kind: "unreadable", info };
        }
      }

      if (existing.kind === "readable" && !input.allowLogout) {
        if (input.legacyClient) {
          return yield* authError(legacyUpgradeMessage);
        }
        const current = yield* parseMuseCredential(existing.content);
        return yield* authError(
          current.loggedIn
            ? "Muse is already signed in. Confirm an account replacement to use a different login."
            : credentialRepairMessage,
        );
      }

      const path = yield* Path.Path;
      const configDir = path.dirname(credentialPath);
      const temporaryConfigHome = yield* Effect.gen(function* () {
        yield* fs.makeDirectory(configDir, { recursive: true, mode: 0o700 });
        const tempDir = yield* fs.makeTempDirectoryScoped({
          directory: configDir,
          prefix: ".solla-login-",
        });
        yield* fs.chmod(tempDir, 0o700);
        return tempDir;
      }).pipe(
        Effect.mapError(() => authError("Could not prepare a private Muse sign-in directory.")),
      );

      // Verify hard-link support on this filesystem before spending up to 10 minutes
      // waiting for browser device-code approval.
      yield* Effect.gen(function* () {
        const probeSrc = path.join(temporaryConfigHome, "link-probe-src");
        const probeDst = path.join(temporaryConfigHome, "link-probe-dst");
        yield* fs.writeFileString(probeSrc, "");
        yield* fs.link(probeSrc, probeDst);
        yield* fs.remove(probeDst, { force: true });
        yield* fs.remove(probeSrc, { force: true });
      }).pipe(
        Effect.mapError(() =>
          authError("Could not prepare atomic Muse credential installation on this filesystem."),
        ),
      );
      const loginEnvironment = {
        ...config.environment,
        XDG_CONFIG_HOME: temporaryConfigHome,
        HOME: temporaryConfigHome,
        USERPROFILE: temporaryConfigHome,
        APPDATA: temporaryConfigHome,
        LOCALAPPDATA: temporaryConfigHome,
        // Keep both the launcher and native CLI away from the host's credentials.
        MUSE_AUTH_PATH: museAuthFilePath({ XDG_CONFIG_HOME: temporaryConfigHome }),
        TBH_CREDENTIAL_BACKEND: "file",
      };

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

      if (exitCode !== 0) {
        return yield* authError(
          "Muse sign-in did not complete. Approve the page in your browser, then try again.",
        );
      }

      const stagedPath = museAuthFilePath(loginEnvironment);
      const stagedRaw = yield* fs.readFileString(stagedPath).pipe(Effect.orElseSucceed(() => ""));
      const stagedStatus = yield* parseMuseCredential(stagedRaw);
      if (stagedStatus.credential !== "present") {
        return yield* authError(
          "Muse reported a completed sign-in but wrote no usable credential.",
        );
      }

      const installFailure = authError(
        "Could not install the new Muse login. Any credential added during sign-in was kept. Try again.",
      );
      // Tighten permissions before touching the live credential file.
      yield* fs.chmod(stagedPath, 0o600).pipe(Effect.mapError(() => installFailure));
      // A hard link never overwrites a destination. For a confirmed replacement,
      // set aside the file briefly and verify the file moved was the one approved.
      const install = fs
        .link(stagedPath, credentialPath)
        .pipe(Effect.mapError(() => installFailure));
      if (existing.kind === "missing") {
        yield* install;
      } else if (existing.kind === "readable") {
        const expectedContent = existing.content;
        const expectedInfo = existing.info;
        const previousPath = path.join(temporaryConfigHome, "previous-credential");
        yield* Effect.gen(function* () {
          const current = yield* readRegularFileNoFollow(credentialPath).pipe(
            Effect.mapError(() => installFailure),
          );
          if (!statsMatch(current.info, expectedInfo) || current.content !== expectedContent) {
            return yield* installFailure;
          }
          yield* fs
            .rename(credentialPath, previousPath)
            .pipe(Effect.mapError(() => installFailure));
          yield* Effect.gen(function* () {
            const moved = yield* readRegularFileNoFollow(previousPath).pipe(
              Effect.mapError(() => installFailure),
            );
            if (!statsMatch(moved.info, expectedInfo) || moved.content !== expectedContent) {
              return yield* installFailure;
            }
            yield* install;
          }).pipe(
            // Never rename back over a destination: fs.link fails with EEXIST if another
            // process wrote a fresh credential concurrently, preserving that new login.
            Effect.tapError(() => fs.link(previousPath, credentialPath).pipe(Effect.ignore)),
          );
        }).pipe(Effect.uninterruptible);
      } else {
        const expectedInfo = existing.info;
        const previousPath = path.join(temporaryConfigHome, "previous-credential");
        yield* Effect.gen(function* () {
          // If another process made the file readable (or swapped it to a symlink) during sign-in, preserve it.
          const reread = yield* readRegularFileNoFollow(credentialPath).pipe(Effect.result);
          if (reread._tag === "Success") return yield* installFailure;
          const currentInfo = yield* lstatFile(credentialPath).pipe(
            Effect.mapError(() => installFailure),
          );
          if (
            currentInfo.isSymbolicLink() ||
            !currentInfo.isFile() ||
            !statsMatch(currentInfo, expectedInfo)
          ) {
            return yield* installFailure;
          }
          yield* fs
            .rename(credentialPath, previousPath)
            .pipe(Effect.mapError(() => installFailure));
          yield* Effect.gen(function* () {
            const movedInfo = yield* lstatFile(previousPath).pipe(
              Effect.mapError(() => installFailure),
            );
            if (!statsMatch(movedInfo, expectedInfo)) return yield* installFailure;
            yield* install;
          }).pipe(
            // Never rename back over a destination: fs.link fails with EEXIST if another
            // process wrote a fresh credential concurrently, preserving that new login.
            Effect.tapError(() => fs.link(previousPath, credentialPath).pipe(Effect.ignore)),
          );
        }).pipe(Effect.uninterruptible);
      }
      return {
        loggedIn: true,
        accountLabel: stagedStatus.accountLabel,
      };
    }),
  };
}
