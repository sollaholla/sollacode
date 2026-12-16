import * as Effect from "effect/Effect";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import headless from "@xterm/headless";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { spawnAndCollect } from "./providerSnapshot.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import { reapStaleSollaAgyAuthProcesses } from "./antigravityOrphans.ts";
import { parseAntigravityAccountUsage, type AntigravityAccountUsage } from "./antigravityUsage.ts";
import type {
  ProviderAccountAuthStatus,
  ProviderPtyInteractiveAccountAuthCapability,
} from "./ProviderDriver.ts";

const decodeOnboarding = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      onboardingComplete: Schema.optional(Schema.Boolean),
      consumerOnboardingComplete: Schema.optional(Schema.Boolean),
      enterpriseOnboardingComplete: Schema.optional(Schema.Boolean),
    }),
  ),
);

export class AntigravityAccountAuthError extends Data.TaggedError("AntigravityAccountAuthError")<{
  readonly message: string;
}> {}
const authError = (message: string) => new AntigravityAccountAuthError({ message });

const DEFAULT_AUTH_STATUS_TIMEOUT: Duration.Input = "20 seconds";
const AUTH_PROMPT_TIMEOUT = "30 seconds";
/**
 * How long sign-out may go without AGY's signed-out login picker: after typing
 * `/logout`, and again in the fresh process that retries an idle terminal. A
 * fresh process that opens signed in fails at once, so a sign-out that does
 * not take ends with an error well inside 30 seconds.
 */
const SIGNED_OUT_SCREEN_TIMEOUT = "12 seconds";
/** `agy login --status` (AGY 1.5.28+) reads saved credentials locally: exit 0 signed in, 1 not. */
const LOGIN_STATUS_MIN_VERSION = "1.5.28";
const LOGIN_STATUS_TIMEOUT_MS = 8_000;
const INELIGIBLE_ACCOUNT =
  /your current account is not eligible for Antigravity|account ineligible/i;
const INELIGIBLE_ACCOUNT_MESSAGE =
  "Google signed in but reported that this account is not eligible for Antigravity. Verify the account with Google or try a different account.";
const OAUTH_STARTED = "Starting OAuth authentication flow";

/** Google includes the account-specific challenge in its structured eligibility error. */
export function readAntigravityVerificationUrl(diagnostics: string): string | null {
  const start = diagnostics.lastIndexOf(OAUTH_STARTED);
  if (start < 0) return null;
  const currentLogin = diagnostics.slice(start);
  const rejection = currentLogin.search(INELIGIBLE_ACCOUNT);
  if (rejection < 0) return null;
  const values = currentLogin
    .slice(rejection)
    .matchAll(/"validation_url"\s*:\s*("(?:[^"\\\r\n]|\\.){1,8192}")/g);
  for (const match of values) {
    try {
      const url = new URL(JSON.parse(match[1]!));
      if (
        url.origin === "https://accounts.google.com" &&
        !url.username &&
        !url.password &&
        url.pathname === "/v3/signin/continue"
      )
        return url.href;
    } catch {
      // Ignore malformed or incomplete provider output.
    }
  }
  return null;
}

function readNativeAccount(diagnostics: string) {
  const identity = Array.from(
    diagnostics.matchAll(
      /(?:OAuth: authenticated successfully as |applyAuthResult:\s+email=)([^\s,<>]+@[^\s,<>]+)/g,
    ),
  ).at(-1);
  return {
    email: identity?.[1] ?? null,
    ineligible: INELIGIBLE_ACCOUNT.test(diagnostics.slice(identity?.index ?? 0)),
  };
}

/** /usage is a native, non-generating command. A model listing alone is not auth proof. */
export function parseAntigravityAuthStatus(
  stdout: string,
  diagnostics: string,
): ProviderAccountAuthStatus {
  const account = readNativeAccount(diagnostics);
  const loggedIn =
    !account.ineligible &&
    !INELIGIBLE_ACCOUNT.test(stdout) &&
    parseAntigravityAccountUsage(stdout) !== null;
  return { loggedIn, accountLabel: loggedIn ? account.email : null };
}

/**
 * Removes a disposable auth temp directory on best-effort basis. On Windows, a
 * just-killed PTY child (`agy.exe` / `conhost.exe`) can hold its `cwd` handle
 * open for a few milliseconds after `kill()`, causing immediate `rmdir` to
 * fail with `EBUSY`. Retrying briefly and ignoring final cleanup errors keeps
 * teardown from failing an already-succeeded sign-in.
 */
const removeTempDirectoryBestEffort = (
  fs: FileSystem.FileSystem,
  directory: string,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const removed = yield* fs.remove(directory, { recursive: true, force: true }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (removed) return;
      yield* Effect.sleep("100 millis");
    }
  }).pipe(Effect.ignore);

const AUTH_PTY_TERMINATE_GRACE_MS = 2_000;
const AUTH_STATUS_COMMIT_RETRIES = 2;

/**
 * Resolves AGY's home directory matching Go's `os.UserHomeDir()`:
 * `USERPROFILE` on Windows (so Git Bash's POSIX `HOME=/c/...` never breaks
 * onboarding or transcript lookups), and `HOME` on POSIX.
 */
export function resolveAntigravityHome(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const home = environment.HOME?.trim();
  const userProfile = environment.USERPROFILE?.trim();
  return platform === "win32" ? userProfile || home || undefined : home || userProfile || undefined;
}

/**
 * Ends the sign-in terminal for certain. A plain `kill()` sends SIGHUP on POSIX
 * and a single ConPTY close on Windows; an AGY left mid-sign-in has survived
 * both and kept refreshing the old Google account's token back into the OS
 * credential store. On POSIX, escalate SIGTERM -> SIGKILL; on Windows, escalate
 * with `taskkill.exe /PID <pid> /T /F` because `NodePtyProcess.kill` suppresses
 * repeat calls after the first ConPTY close.
 */
export const terminateAuthPty = (
  child: { readonly pid?: number | undefined; readonly kill: (signal?: string) => void },
  hasExited: () => boolean,
  options?: {
    readonly forceKillWindowsTree?: (pid: number) => Effect.Effect<void>;
  },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (hasExited()) return;
    /** False when the process was already gone. */
    const signal = (name: string): boolean => {
      try {
        child.kill(name);
        return true;
      } catch {
        return false;
      }
    };
    if (!signal("SIGTERM")) return;
    for (let waited = 0; waited < AUTH_PTY_TERMINATE_GRACE_MS; waited += 100) {
      if (hasExited()) return;
      yield* Effect.sleep("100 millis");
    }
    if (hasExited()) return;
    const platform = yield* HostProcessPlatform;
    if (
      platform === "win32" &&
      typeof child.pid === "number" &&
      Number.isInteger(child.pid) &&
      child.pid > 0
    ) {
      if (options?.forceKillWindowsTree) {
        yield* options.forceKillWindowsTree(child.pid).pipe(Effect.ignore);
        return;
      }
      const spawner = Option.getOrUndefined(
        yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner),
      );
      if (spawner) {
        yield* spawnAndCollect(
          "taskkill.exe",
          ChildProcess.make("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
            forceKillAfter: "2 seconds",
          }),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.timeout("3 seconds"),
          Effect.ignore,
        );
        return;
      }
    }
    signal("SIGKILL");
  });

/**
 * Older builds have no `login` subcommand and could read its words as a prompt,
 * so only CLIs that ship `agy login --status` are asked.
 */
export function supportsAntigravityLoginStatus(version: string | null | undefined): boolean {
  return (
    typeof version === "string" &&
    parseSemver(version) !== null &&
    compareSemverVersions(version, LOGIN_STATUS_MIN_VERSION) >= 0
  );
}

/**
 * Keep native diagnostics in a disposable file and expose only verified account identity.
 * Pass `cliVersion` so a signed-out host is reported from `agy login --status` at once:
 * signed out, `--print /usage` waits on AGY's own 60-second OAuth prompt instead.
 */
export const readAntigravityAuthStatus = Effect.fn("readAntigravityAuthStatus")(function* (config: {
  binaryPath: string;
  environment: NodeJS.ProcessEnv;
  timeout?: Duration.Input;
  cliVersion?: string | null | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const timeout = config.timeout ?? DEFAULT_AUTH_STATUS_TIMEOUT;
  const timeoutSeconds = Math.floor(Duration.toMillis(Duration.fromInputUnsafe(timeout)) / 1_000);
  const printTimeoutSeconds = Math.max(1, Math.min(18, timeoutSeconds - 2));
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fs.makeTempDirectory({ prefix: "solla-agy-status-" });
      yield* Effect.addFinalizer(() => removeTempDirectoryBestEffort(fs, directory));
      if (supportsAntigravityLoginStatus(config.cliVersion)) {
        const loginStatus = yield* resolveSpawnCommand(config.binaryPath, ["login", "--status"], {
          env: config.environment,
        }).pipe(
          Effect.flatMap((command) =>
            spawnAndCollect(
              config.binaryPath,
              ChildProcess.make(command.command, command.args, {
                env: config.environment,
                extendEnv: false,
                shell: command.shell,
                cwd: directory,
                stdin: "ignore",
                forceKillAfter: "2 seconds",
              }),
            ),
          ),
          Effect.timeout(
            Duration.millis(
              Math.min(
                LOGIN_STATUS_TIMEOUT_MS,
                Duration.toMillis(Duration.fromInputUnsafe(timeout)),
              ),
            ),
          ),
          // Anything other than a clear answer falls through to the /usage probe.
          Effect.option,
        );
        if (
          Option.isSome(loginStatus) &&
          loginStatus.value.code === 1 &&
          /not signed in/i.test(loginStatus.value.stdout + loginStatus.value.stderr)
        ) {
          return { loggedIn: false, accountLabel: null, unauthenticated: true };
        }
      }
      const logPath = path.join(directory, "native.log");
      const command = yield* resolveSpawnCommand(
        config.binaryPath,
        ["--print", "/usage", "--print-timeout", `${printTimeoutSeconds}s`, "--log-file", logPath],
        { env: config.environment },
      );
      const result = yield* spawnAndCollect(
        config.binaryPath,
        ChildProcess.make(command.command, command.args, {
          env: config.environment,
          extendEnv: false,
          shell: command.shell,
          cwd: directory,
          forceKillAfter: "2 seconds",
        }),
      ).pipe(Effect.timeout(timeout));
      const diagnostics = yield* fs.readFileString(logPath).pipe(Effect.orElseSucceed(() => ""));
      const stdout = result.code === 0 ? result.stdout : "";
      const status = parseAntigravityAuthStatus(stdout, diagnostics);
      const accountUsage = parseAntigravityAccountUsage(stdout);
      return {
        loggedIn: status.loggedIn,
        accountLabel: status.accountLabel,
        ...(status.loggedIn && accountUsage !== null ? { accountUsage } : {}),
        unauthenticated:
          /authentication required|not signed in/i.test(result.stdout + result.stderr) ||
          INELIGIBLE_ACCOUNT.test(result.stdout + result.stderr) ||
          readNativeAccount(diagnostics).ineligible,
      };
    }),
  );
});

export function antigravityAuthScreen(output: string) {
  // OSC 8 carries the full href even when the terminal abbreviates its visible label.
  // A PTY chunk can end anywhere in that href; only its terminator proves it is complete.
  const hyperlinks = Array.from(
    // eslint-disable-next-line no-control-regex
    output.matchAll(/\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g),
    (match) => match[1] ?? "",
  );
  const text = output
    // Native terminal output contains ANSI escape/control sequences.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Discard an unfinished OSC frame so its partial href cannot become a plain-text URL.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x1b)?$/, "")
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // Only OAuth URLs qualify. Documentation and legal links never trigger login completion.
  const plainUrls = Array.from(
    // Plain links must also have a delivered delimiter, rather than merely ending this chunk.
    // eslint-disable-next-line no-control-regex
    text.matchAll(/https:\/\/[^\s<>"'\x00-\x1f]+(?=[\s<>"'\x00-\x1f])/g),
    (match) => match[0],
  );
  const url =
    [...hyperlinks, ...plainUrls].find((candidate) => {
      if (!candidate.startsWith("https://") || !/oauth|authorize|auth\//i.test(candidate)) {
        return false;
      }
      try {
        const parsed = new URL(candidate);
        const host = parsed.hostname.toLowerCase();
        return (
          parsed.protocol === "https:" &&
          !parsed.username &&
          !parsed.password &&
          (host === "accounts.google.com" || host.endsWith(".google.com"))
        );
      } catch {
        return false;
      }
    }) ?? null;
  return {
    url,
    waitingForCode:
      /Enter\s+the\s+authorization\s+code:|paste\s+the\s+authorization\s+code\s+below:|copy\s+the\s+code\s+displayed\s+in\s+the\s+browser\s+and\s+paste\s+it\s+below:/i.test(
        text,
      ),
    authenticated: /Authentication successful!/i.test(text),
    openingBrowser: /Opening browser to authenticate/i.test(text),
    ready: /\? for shortcuts/.test(text),
    // AGY 1.5.32 labels the first choice "Continue with Google"; earlier builds said "Google OAuth".
    oauthChoice:
      /Select login method\s*:/i.test(text) &&
      /Google OAuth|Continue with Google/.test(text) &&
      !url,
    apiKeyMode: /Gemini API Key Mode/.test(text),
    ineligible: INELIGIBLE_ACCOUNT.test(text),
    failed:
      /Authentication failed|Invalid authorization code|Got an error:\s*token exchange failed|oauth2:\s*"invalid_grant"/i.test(
        text,
      ),
    needsSetup: /Terms of Service & Data Use|Here's the change:[\s\S]*\[Next\]/.test(text),
  };
}

export interface AntigravityAccountAuthStatus extends ProviderAccountAuthStatus {
  readonly accountUsage?: AntigravityAccountUsage | undefined;
}

export interface AntigravityInteractiveAccountAuthCapability extends ProviderPtyInteractiveAccountAuthCapability {
  readonly switchAccount: (
    input: Parameters<ProviderPtyInteractiveAccountAuthCapability["switchAccount"]>[0],
  ) => Effect.Effect<
    AntigravityAccountAuthStatus,
    Error,
    | import("effect/Scope").Scope
    | FileSystem.FileSystem
    | Path.Path
    | PtyAdapter
    | ChildProcessSpawner.ChildProcessSpawner
  >;
}

/** A private, scoped PTY carries AGY's native OAuth flow; its output is never logged. */
export function makeAntigravityAccountAuth(config: {
  binaryPath: string;
  environment: NodeJS.ProcessEnv;
  cwd: string;
}): AntigravityInteractiveAccountAuthCapability {
  type SwitchInput = Parameters<ProviderPtyInteractiveAccountAuthCapability["switchAccount"]>[0];
  const attempt = Effect.fn("AntigravityAccountAuth.attempt")(function* (
    input: SwitchInput,
    allowLogout: boolean,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pty = yield* PtyAdapter;
    const platform = yield* HostProcessPlatform;
    const home = resolveAntigravityHome(config.environment, platform);
    if (home) {
      const onboarding = yield* fs
        .readFileString(path.join(home, ".gemini", "antigravity-cli", "cache", "onboarding.json"))
        .pipe(Effect.orElseSucceed(() => "{}"));
      const state = yield* decodeOnboarding(onboarding).pipe(
        Effect.mapError(() => authError("Could not read Antigravity CLI setup status.")),
      );
      const ready =
        state.onboardingComplete ||
        state.consumerOnboardingComplete ||
        state.enterpriseOnboardingComplete;
      if (!ready)
        return yield* Effect.fail(
          authError(
            "Antigravity CLI needs its one-time setup. Run agy in a host terminal, review its terms and data-sharing choices, then try signing in again. Your current account has not been signed out.",
          ),
        );
    }
    // SSH changes where AGY saves credentials. Match the environment used by agent sessions.
    const environment = { ...config.environment, TERM: "xterm-256color" };
    const cols = 2000;
    const rows = 50;
    const authDirectory = yield* fs
      .makeTempDirectory({ prefix: "solla-agy-auth-" })
      .pipe(Effect.mapError(() => authError("Could not start Antigravity sign-in.")));
    yield* Effect.addFinalizer(() => removeTempDirectoryBestEffort(fs, authDirectory));
    const logPath = path.join(authDirectory, "native.log");
    const command = yield* resolveSpawnCommand(config.binaryPath, ["--log-file", logPath], {
      env: environment,
    }).pipe(Effect.mapError(() => authError("Could not start Antigravity sign-in.")));
    const child = yield* pty
      .spawn({
        shell: command.command,
        args: [...command.args],
        cwd: authDirectory,
        env: environment,
        cols,
        rows,
      })
      .pipe(Effect.mapError(() => authError("Could not start Antigravity sign-in.")));
    let ptyExited = false;
    const disposeExitWatch = child.onExit(() => {
      ptyExited = true;
    });
    yield* Effect.addFinalizer(() =>
      terminateAuthPty(child, () => ptyExited).pipe(Effect.ensuring(Effect.sync(disposeExitWatch))),
    );
    const done = yield* Deferred.make<void, Error>();
    const authPrompt = yield* Deferred.make<void, Error>();
    const logoutTyped = yield* Deferred.make<void>();
    let output = "";
    let sawAuthUrl = false;
    let sawBrowserPrompt = false;
    let sawCodePrompt = false;
    let submitted = false;
    let logoutSent = false;
    let screenRejected = false;
    let finished = false;
    let trustedAuthDirectory = false;
    let selectedOAuth = false;
    let reportedSignedOut = false;
    // The raw PTY has no terminal attached. AGY waits for terminal device
    // attributes before drawing the sign-in screen.
    const terminal = new headless.Terminal({ cols, rows, scrollback: 0 });
    terminal.onData((data) => {
      if (!finished) child.write(data);
    });
    const complete = (error?: Error) => {
      if (finished) return;
      finished = true;
      Deferred.doneUnsafe(authPrompt, error ? Effect.fail(error) : Effect.void);
      Deferred.doneUnsafe(done, error ? Effect.fail(error) : Effect.void);
    };
    const disposeData = child.onData((data) => {
      terminal.write(data);
      output = (output + data).slice(-32_000);
      const screen = antigravityAuthScreen(output);
      if (finished) return;
      if (!trustedAuthDirectory && output.includes("Do you trust the contents of this project?")) {
        trustedAuthDirectory = true;
        // This process sees only the empty, disposable auth directory, never a user workspace.
        child.write("\r");
        output = "";
        return;
      }
      if (screen.apiKeyMode) {
        complete(
          authError(
            "AGY is configured for a Gemini API key, which has no account to switch. Remove modelProvider from the CLI settings to use Google account sign-in.",
          ),
        );
        return;
      }
      if (screen.needsSetup) {
        complete(
          authError(
            "Complete Antigravity CLI setup in a host terminal, then try signing in again.",
          ),
        );
        return;
      }
      if (
        input.allowLogout &&
        !reportedSignedOut &&
        (screen.oauthChoice ||
          screen.url !== null ||
          screen.openingBrowser ||
          screen.waitingForCode)
      ) {
        // AGY draws its sign-in screens only once no saved credentials remain.
        reportedSignedOut = true;
        input.onSignedOut?.();
      }
      if (screen.oauthChoice && !selectedOAuth) {
        selectedOAuth = true;
        output = "";
        // Google OAuth is the native first authentication choice after /logout.
        child.write("\r");
        return;
      }
      if (screen.ineligible) {
        screenRejected = true;
        complete();
        return;
      }
      if (screen.failed) {
        complete(authError("Antigravity rejected sign-in. Try again to request a fresh code."));
        return;
      }
      if (
        screen.ready &&
        !screen.authenticated &&
        !screen.url &&
        !screen.waitingForCode &&
        !sawAuthUrl &&
        !sawBrowserPrompt &&
        !selectedOAuth &&
        !logoutSent
      ) {
        if (!allowLogout) {
          complete(
            authError(
              input.allowLogout
                ? "Antigravity is still signed in after /logout. Close other Antigravity sessions on this computer, sign out of agy in a host terminal, then try again."
                : input.legacyClient
                  ? "Update your Solla Code client before replacing a signed-in account."
                  : "Antigravity did not offer first-time sign-in. Use Switch user to replace an existing login.",
            ),
          );
          return;
        }
        // Initial -i prompts bypass AGY's local slash-command dispatcher. Type the native
        // command only after the actual prompt is ready, with no agent/model turn involved.
        logoutSent = true;
        output = "";
        child.write("/logout\r");
        Deferred.doneUnsafe(logoutTyped, Effect.void);
        return;
      }
      if (screen.url && !sawAuthUrl) {
        sawAuthUrl = true;
        input.onProgress({ authUrl: screen.url, waitingForCode: screen.waitingForCode });
        Deferred.doneUnsafe(authPrompt, Effect.void);
      }
      if (screen.openingBrowser && !sawBrowserPrompt) {
        sawBrowserPrompt = true;
        if (!sawAuthUrl && !sawCodePrompt) input.onProgress({ waitingForCode: false });
        Deferred.doneUnsafe(authPrompt, Effect.void);
      }
      if (screen.waitingForCode && !sawCodePrompt) {
        sawCodePrompt = true;
        input.onProgress({
          waitingForCode: true,
          message:
            "Open the sign-in link, complete Google sign-in, and paste the authorization code below.",
        });
        Deferred.doneUnsafe(authPrompt, Effect.void);
      }
      if (screen.authenticated || (submitted && screen.ready)) complete();
    });
    const disposeExit = child.onExit(({ exitCode }) =>
      complete(
        authError(
          exitCode === 0
            ? "Antigravity login closed before authentication was confirmed."
            : "Antigravity login ended unexpectedly. Try signing in again.",
        ),
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        disposeData();
        disposeExit();
        terminal.dispose();
        output = "";
      }),
    );
    input.onSubmitCode((code) => {
      if (!sawCodePrompt || finished || submitted) {
        return Effect.fail(authError("Antigravity is not waiting for an authentication code."));
      }
      return Effect.try({
        try: () => {
          // Never retain or publish the code or the PTY's echoed output.
          output = "";
          child.write(`${code}\r`);
          submitted = true;
        },
        catch: () => authError("Could not send the authentication code to Antigravity."),
      });
    });
    // A fresh process that retries an idle terminal after `/logout` gets the short clock from start.
    const retryingSignOut = input.allowLogout && !allowLogout;
    const signedOutScreenDeadline = (
      retryingSignOut ? Effect.void : Deferred.await(logoutTyped)
    ).pipe(
      Effect.andThen(Effect.sleep(SIGNED_OUT_SCREEN_TIMEOUT)),
      // Once the picker was chosen the account is signed out: the link gets the full wait.
      Effect.andThen(Effect.suspend(() => (selectedOAuth ? Effect.never : Effect.void))),
    );
    const promptDeadline = Effect.raceFirst(
      Effect.sleep(AUTH_PROMPT_TIMEOUT),
      signedOutScreenDeadline,
    );
    const opened = yield* Effect.raceFirst(
      Deferred.await(authPrompt).pipe(Effect.as(true)),
      promptDeadline.pipe(Effect.as(false)),
    );
    if (!opened) {
      // Some AGY versions clear the keychain but leave the old terminal sitting
      // at its chat screen. A fresh process presents the signed-out login picker.
      if (logoutSent && !selectedOAuth && !sawAuthUrl && !sawBrowserPrompt && !sawCodePrompt)
        return null;
      return yield* authError(
        reportedSignedOut
          ? "Signed out of Antigravity, but it did not open its sign-in prompt. Sign in again to continue."
          : "Antigravity did not open its sign-in prompt. Try signing in again.",
      );
    }
    // Native auth emits a completion receipt. We never infer success from a timer or model listing.
    yield* Deferred.await(done).pipe(
      Effect.timeout("10 minutes"),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(
          authError(
            "Antigravity sign-in did not complete. Try again or finish signing in in a host terminal.",
          ),
        ),
      ),
    );
    const readDiagnostics = fs.readFileString(logPath).pipe(Effect.orElseSucceed(() => ""));
    const rejectIneligible = Effect.gen(function* () {
      // The quota response containing validation_url can follow the terminal rejection.
      for (let attempt = 0; attempt < 5; attempt++) {
        if (attempt > 0) yield* Effect.sleep("250 millis");
        const verificationUrl = readAntigravityVerificationUrl(yield* readDiagnostics);
        if (verificationUrl) {
          input.onProgress({ verificationUrl });
          break;
        }
      }
      return yield* authError(INELIGIBLE_ACCOUNT_MESSAGE);
    });
    if (screenRejected) return yield* rejectIneligible;
    const readStatus = readAntigravityAuthStatus(config).pipe(
      Effect.mapError(() =>
        authError("Antigravity could not read the account used by new sessions."),
      ),
    );
    let status = yield* readStatus.pipe(Effect.retry({ times: 1 }));
    const diagnostics = yield* fs.readFileString(logPath).pipe(Effect.orElseSucceed(() => ""));
    const loginStart = diagnostics.lastIndexOf(OAUTH_STARTED);
    // Startup can log the account already in the keyring before OAuth begins.
    const signedIn = readNativeAccount(loginStart < 0 ? "" : diagnostics.slice(loginStart));
    if (signedIn.ineligible) return yield* rejectIneligible;
    for (
      let commitAttempt = 0;
      commitAttempt < AUTH_STATUS_COMMIT_RETRIES &&
      signedIn.email &&
      (!status.loggedIn || status.accountLabel?.toLowerCase() !== signedIn.email.toLowerCase());
      commitAttempt += 1
    ) {
      // The host credential store (especially Windows Credential Manager) can
      // finish committing slightly after the CLI emits its receipt.
      yield* Effect.sleep("250 millis");
      status = yield* readStatus;
    }
    if (!status.loggedIn || !status.accountLabel || !signedIn.email)
      return yield* authError(
        "Antigravity could not verify which account its new sessions will use.",
      );
    if (signedIn.email.toLowerCase() !== status.accountLabel.toLowerCase())
      return yield* authError(
        "Antigravity still uses a different account on the host. Sign in with the intended account in the host browser.",
      );
    return status;
  });
  return {
    switchAccount: Effect.fn("AntigravityAccountAuth.switchAccount")(function* (input) {
      // Clear abandoned orphan Solla sign-in processes before starting OAuth.
      // Never kill live parent auth processes belonging to other instances.
      yield* reapStaleSollaAgyAuthProcesses({
        includeLiveParentAuthProcesses: false,
      }).pipe(Effect.ignore);
      const status = yield* Effect.scoped(attempt(input, input.allowLogout));
      if (status !== null) return status;
      const fresh = yield* Effect.scoped(attempt(input, false));
      if (fresh === null) return yield* authError("Antigravity did not open its sign-in prompt.");
      return fresh;
    }),
  };
}
