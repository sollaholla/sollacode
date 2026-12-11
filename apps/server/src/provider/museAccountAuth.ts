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
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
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
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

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
  const rawObject = yield* decodeUnknownJson(raw).pipe(Effect.orElseSucceed(() => null));
  if (typeof rawObject !== "object" || rawObject === null || Array.isArray(rawObject)) {
    return { credential: "invalid", loggedIn: false, accountLabel: null };
  }
  const topKeys = Object.keys(rawObject as Record<string, unknown>);
  if (topKeys.length === 0) {
    return { credential: "empty", loggedIn: false, accountLabel: null };
  }
  const parsed = yield* decodeMuseAuthFile(raw).pipe(Effect.orElseSucceed(() => null));
  if (parsed === null) {
    return { credential: "invalid", loggedIn: false, accountLabel: null };
  }
  const rawProviders = (rawObject as Record<string, unknown>)["providers"];
  const meta = parsed.providers?.meta;
  // Native logout leaves `{ schema_version?, providers: {} }`. Only treat the
  // file as cleanly empty when no unknown top-level keys or other providers
  // exist; otherwise require explicit repair confirmation.
  const onlyKnownEmptyTopKeys = topKeys.every(
    (key) => key === "providers" || key === "schema_version",
  );
  if (
    onlyKnownEmptyTopKeys &&
    typeof rawProviders === "object" &&
    rawProviders !== null &&
    !Array.isArray(rawProviders) &&
    Object.keys(rawProviders as Record<string, unknown>).length === 0
  ) {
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

const MAX_MUSE_AUTH_FILE_BYTES = 256 * 1024;

function readRegularFileNoFollow(filePath: string) {
  return Effect.tryPromise({
    try: async () => {
      const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
      const nonBlock = NodeFS.constants.O_NONBLOCK ?? 0;
      // On Windows O_NOFOLLOW is 0; reject symlinks via lstat before opening and
      // confirm the opened descriptor matches the lstat target.
      let linkInfo: NodeFS.Stats | null = null;
      if (noFollow === 0) {
        linkInfo = await NodeFSP.lstat(filePath);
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
        if (linkInfo !== null && !statsMatch(linkInfo, info)) {
          const err = new Error("File changed during open") as NodeJS.ErrnoException;
          err.code = "ELOOP";
          throw err;
        }
        if (info.size > MAX_MUSE_AUTH_FILE_BYTES) {
          const err = new Error("Muse credential file is too large") as NodeJS.ErrnoException;
          err.code = "EFBIG";
          throw err;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const chunkBuffer = Buffer.allocUnsafe(16 * 1024);
        while (true) {
          const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, null);
          if (bytesRead === 0) break;
          totalBytes += bytesRead;
          if (totalBytes > MAX_MUSE_AUTH_FILE_BYTES) {
            const err = new Error("Muse credential file is too large") as NodeJS.ErrnoException;
            err.code = "EFBIG";
            throw err;
          }
          chunks.push(Buffer.from(chunkBuffer.subarray(0, bytesRead)));
        }
        const content = Buffer.concat(chunks, totalBytes).toString("utf8");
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
  readonly fs?: FileSystem.FileSystem;
}): Effect.fn.Return<MuseAuthStatus> {
  const platform = yield* HostProcessPlatform;
  const credentialPath = museAuthFilePath(config.environment, platform);
  if (credentialPath === null) {
    return { credential: "missing", loggedIn: false, accountLabel: null };
  }
  const direct = yield* readRegularFileNoFollow(credentialPath).pipe(Effect.result);
  if (direct._tag === "Success") {
    return yield* parseMuseCredential(direct.success.content);
  }
  const code = direct.failure.code;
  if (code === "ENOENT") {
    return { credential: "missing", loggedIn: false, accountLabel: null };
  }
  if (code === "EFBIG") {
    return { credential: "invalid", loggedIn: false, accountLabel: null };
  }
  // ELOOP (symlink) or EISDIR / non-regular file: surface distinctly so UI does not
  // offer an automatic repair flow that switchAccount will refuse.
  if (code === "ELOOP" || code === "EISDIR") {
    return { credential: "non-regular", loggedIn: false, accountLabel: null };
  }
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
});

function validateMuseAuthUrl(raw: string): string | null {
  const cleaned = raw.trim().replace(/[),.;]+$/, "");
  try {
    const parsed = new URL(cleaned);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "auth.meta.com" ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.port.length > 0
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC8_PATTERN = new RegExp(
  `${ESC}\\]8;[^;${BEL}${ESC}]*;([^${BEL}${ESC}]+)(?:${BEL}|${ESC}\\\\)`,
  "g",
);
const COMPLETE_OSC_PATTERN = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const TRAILING_OSC_PATTERN = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${ESC})?$`);
const ANSI_CSI_PATTERN = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const TRAILING_ESC_PATTERN = new RegExp(`${ESC}(?:\\[[0-9;?]*)?$`);
const CONTROL_CHARS = `${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}`;
const PLAIN_URL_PATTERN = new RegExp(
  `https://[^\\s<>"'${CONTROL_CHARS}]+(?=[\\s<>"'${CONTROL_CHARS}])`,
  "gi",
);

/**
 * Extract a complete, host-validated Meta device-code sign-in URL from CLI output.
 *
 * Plain URLs require a trailing delimiter so a chunk split mid-URL never publishes
 * a truncated link; OSC-8 hyperlinks require their closing terminator.
 */
export function extractMuseAuthUrl(output: string): string | null {
  for (const match of output.matchAll(OSC8_PATTERN)) {
    const candidate = match[1];
    if (!candidate) continue;
    const validated = validateMuseAuthUrl(candidate);
    if (validated) return validated;
  }
  const stripped = output
    .replace(COMPLETE_OSC_PATTERN, " ")
    .replace(TRAILING_OSC_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, " ")
    .replace(TRAILING_ESC_PATTERN, "");
  for (const match of stripped.matchAll(PLAIN_URL_PATTERN)) {
    const validated = validateMuseAuthUrl(match[0]);
    if (validated) return validated;
  }
  return null;
}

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

      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const platform = yield* HostProcessPlatform;
      const rawCredentialPath = museAuthFilePath(config.environment, platform);
      if (rawCredentialPath === null) {
        return yield* authError(
          "Could not determine where Muse stores its credentials on this host.",
        );
      }
      const credentialPath = path.resolve(rawCredentialPath);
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
        const current = yield* parseMuseCredential(existing.content);
        if (current.credential !== "empty") {
          if (input.legacyClient) {
            return yield* authError(legacyUpgradeMessage);
          }
          return yield* authError(
            current.loggedIn
              ? "Muse is already signed in. Confirm an account replacement to use a different login."
              : credentialRepairMessage,
          );
        }
      }

      const configDir = path.dirname(credentialPath);
      const dirStat = yield* lstatFile(configDir).pipe(Effect.result);
      if (
        dirStat._tag === "Success" &&
        (dirStat.success.isSymbolicLink() || !dirStat.success.isDirectory())
      ) {
        return yield* authError(
          "Muse credential directory is not a regular directory; refusing to replace it.",
        );
      }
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

      const stagedPath = path.join(temporaryConfigHome, "muse", "auth.json");
      const loginEnvironment = {
        ...config.environment,
        XDG_CONFIG_HOME: temporaryConfigHome,
        HOME: temporaryConfigHome,
        USERPROFILE: temporaryConfigHome,
        APPDATA: temporaryConfigHome,
        LOCALAPPDATA: temporaryConfigHome,
        // Keep both the launcher and native CLI away from the host's credentials.
        MUSE_AUTH_PATH: stagedPath,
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
            forceKillAfter: "2 seconds",
          }),
        )
        .pipe(Effect.mapError(() => authError("Could not start muse login.")));
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

      const urlSeen = yield* Deferred.make<void>();
      let stdoutBuffered = "";
      let stderrBuffered = "";
      let announced = false;
      const scanStream = (stream: "stdout" | "stderr", chunk: string) => {
        if (announced) return;
        // Bounded per stream so stdout/stderr never interleave mid-URL.
        const next = ((stream === "stdout" ? stdoutBuffered : stderrBuffered) + chunk).slice(
          -8_000,
        );
        if (stream === "stdout") {
          stdoutBuffered = next;
        } else {
          stderrBuffered = next;
        }
        const authUrl = extractMuseAuthUrl(next);
        if (!authUrl) return;
        announced = true;
        input.onProgress({
          authUrl,
          message:
            "Open the sign-in link in your browser and approve the code to finish signing in.",
        });
        Deferred.doneUnsafe(urlSeen, Effect.void);
      };

      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Effect.sync(() => scanStream("stdout", chunk))),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) => Effect.sync(() => scanStream("stderr", chunk))),
        Effect.ignore,
        Effect.forkScoped,
      );

      // Surface the page as soon as it is printed, or return immediately if the
      // login process exits early without printing a URL. Fail promptly if the
      // login CLI hangs for 30s without printing a URL or exiting.
      const urlOrExit = yield* Effect.raceFirst(
        Deferred.await(urlSeen).pipe(Effect.as("url" as const)),
        child.exitCode.pipe(
          Effect.as("exited" as const),
          Effect.orElseSucceed(() => "exited" as const),
        ),
      ).pipe(
        Effect.timeout("30 seconds"),
        Effect.catchTag("TimeoutError", () => Effect.succeed("timeout" as const)),
      );
      if (urlOrExit === "timeout") {
        return yield* authError("Muse did not provide a sign-in link in time. Try again.");
      }

      // The wall clock for a human to open a page and approve a code. Shorter
      // than this and a phone unlock loses the sign-in.
      const exitCode = yield* child.exitCode.pipe(
        Effect.timeout("10 minutes"),
        Effect.catchTag("TimeoutError", () =>
          Effect.fail(authError("Muse sign-in timed out before the page was approved. Try again.")),
        ),
        Effect.mapError((cause) =>
          cause instanceof MuseAccountAuthError
            ? cause
            : authError(
                "Muse sign-in did not complete. Approve the page in your browser, then try again.",
              ),
        ),
      );

      if (exitCode !== 0) {
        return yield* authError(
          "Muse sign-in did not complete. Approve the page in your browser, then try again.",
        );
      }

      const stagedRead = yield* readRegularFileNoFollow(stagedPath).pipe(Effect.result);
      const stagedStatus =
        stagedRead._tag === "Success"
          ? yield* parseMuseCredential(stagedRead.success.content)
          : { credential: "missing" as const, loggedIn: false, accountLabel: null };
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
      if (existing.kind === "missing") {
        // Prefer hard-link installation (never overwrites); on filesystems without
        // hard links, fall back to atomic O_CREAT | O_EXCL creation with 0o600 mode.
        yield* fs.link(stagedPath, credentialPath).pipe(
          Effect.catch(() =>
            Effect.tryPromise({
              try: async () => {
                const noFollow = NodeFS.constants.O_NOFOLLOW ?? 0;
                const handle = await NodeFSP.open(
                  credentialPath,
                  NodeFS.constants.O_WRONLY |
                    NodeFS.constants.O_CREAT |
                    NodeFS.constants.O_EXCL |
                    noFollow,
                  0o600,
                );
                let closed = false;
                try {
                  await handle.writeFile(
                    stagedRead._tag === "Success" ? stagedRead.success.content : "",
                    "utf8",
                  );
                  await handle.close();
                  closed = true;
                } catch (writeError) {
                  if (!closed) await handle.close().catch(() => {});
                  await NodeFSP.unlink(credentialPath).catch(() => {});
                  throw writeError;
                }
              },
              catch: () => installFailure,
            }),
          ),
          Effect.mapError(() => installFailure),
        );
      } else if (existing.kind === "readable") {
        const expectedContent = existing.content;
        const expectedInfo = existing.info;
        yield* Effect.gen(function* () {
          const current = yield* readRegularFileNoFollow(credentialPath).pipe(
            Effect.mapError(() => installFailure),
          );
          if (!statsMatch(current.info, expectedInfo) || current.content !== expectedContent) {
            return yield* installFailure;
          }
          // Single atomic rename avoids any missing-file window and fails safely if
          // destination became a directory; pre-verification guards against symlinks.
          yield* fs.rename(stagedPath, credentialPath).pipe(Effect.mapError(() => installFailure));
        }).pipe(Effect.uninterruptible);
      } else {
        const expectedInfo = existing.info;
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
          yield* fs.rename(stagedPath, credentialPath).pipe(Effect.mapError(() => installFailure));
        }).pipe(Effect.uninterruptible);
      }
      return {
        loggedIn: true,
        accountLabel: stagedStatus.accountLabel,
      };
    }),
  };
}
