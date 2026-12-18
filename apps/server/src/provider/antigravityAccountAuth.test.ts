// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { describe, expect, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import {
  PtyAdapter,
  type PtyExitEvent,
  type PtyProcess,
  type PtySpawnInput,
} from "../terminal/PtyAdapter.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import {
  readAntigravityVerificationUrl,
  makeAntigravityAccountAuth,
  antigravityAuthScreen,
  parseAntigravityAuthStatus,
  readAntigravityAuthStatus,
  resolveAntigravityHome,
  supportsAntigravityLoginStatus,
  terminateAuthPty,
} from "./antigravityAccountAuth.ts";

const encodeString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const quota = "Gemini Models\tWeekly Limit Remaining\t0%\t2026-09-11T18:30:48Z\n";
const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?state=fixture&code_challenge=test";
const oldIdentity = "OAuth: authenticated successfully as former@example.com\n";
const newIdentity = "OAuth: authenticated successfully as selected@example.com\n";
const loginDiagnostics = oldIdentity + "Starting OAuth authentication flow\n" + newIdentity;
const ineligible = "Account ineligible: Your current account is not eligible for Antigravity.";
/** The signed-out screen AGY 1.5.32 draws on start and after `/logout`. */
const signedOutPicker =
  "Welcome to the Antigravity CLI. You are currently not signed in.\nSelect login method:\n> 1. Continue with Google\n  2. Use enterprise SSO\n  ↑/↓ Navigate · enter Select";

describe("Antigravity native account switching", () => {
  it("accepts only the Google challenge issued for the current login", () => {
    const link = "https://accounts.google.com/v3/signin/continue?plt=fixture";
    const diagnostics = loginDiagnostics + ineligible + JSON.stringify({ validation_url: link });
    expect(readAntigravityVerificationUrl(diagnostics)).toBe(link);
    expect(readAntigravityVerificationUrl(diagnostics + loginDiagnostics)).toBeNull();
    expect(
      readAntigravityVerificationUrl(diagnostics.replace("accounts.google.com", "example.com")),
    ).toBeNull();
  });
  it("recognizes native quota authentication even when no quota remains", () => {
    expect(parseAntigravityAuthStatus(quota, "").loggedIn).toBe(true);
    expect(
      parseAntigravityAuthStatus("gemini-3.8-flash-high\tGemini 3.8 Flash (High)", "").loggedIn,
    ).toBe(false);
    expect(parseAntigravityAuthStatus("Authentication required", "").loggedIn).toBe(false);
    const identity = "OAuth: authenticated successfully as fixture@example.com\n";
    expect(parseAntigravityAuthStatus(quota, identity)).toEqual({
      loggedIn: true,
      accountLabel: "fixture@example.com",
    });
    expect(
      parseAntigravityAuthStatus(
        quota,
        "I1124 14:30:04 server_oauth.go:221] applyAuthResult: email=alt@example.com, authMethod=consumer\n",
      ),
    ).toEqual({
      loggedIn: true,
      accountLabel: "alt@example.com",
    });
    expect(parseAntigravityAuthStatus("Authentication required", identity).accountLabel).toBeNull();
    expect(
      parseAntigravityAuthStatus(quota, oldIdentity + ineligible + "\n" + newIdentity),
    ).toEqual({
      loggedIn: true,
      accountLabel: "selected@example.com",
    });
    expect(parseAntigravityAuthStatus(quota, newIdentity + ineligible)).toEqual({
      loggedIn: false,
      accountLabel: null,
    });
  });
  it("recognizes ANSI auth screens without treating legal links as an OAuth flow", () => {
    expect(
      antigravityAuthScreen(
        `${authUrl}\nAfter authenticating, copy the code displayed in the browser\r\nand paste it below:\n authorization code...`,
      ),
    ).toMatchObject({ url: authUrl, waitingForCode: true });
    expect(
      antigravityAuthScreen(`\x1b[32m${authUrl}\x1b[0m\nEnter the authorization code:`),
    ).toMatchObject({ url: authUrl, waitingForCode: true });
    expect(
      antigravityAuthScreen("Terms of Service & Data Use https://policies.google.com/terms"),
    ).toMatchObject({ url: null, needsSetup: true });
    expect(antigravityAuthScreen("Gemini API Key Mode\n? for shortcuts").apiKeyMode).toBe(true);
    expect(
      antigravityAuthScreen(
        "Select login method:\n> 1. Google OAuth\n2. Use a Google Cloud project",
      ),
    ).toMatchObject({
      oauthChoice: true,
      apiKeyMode: false,
    });
    expect(antigravityAuthScreen(signedOutPicker)).toMatchObject({
      oauthChoice: true,
      ready: false,
      url: null,
    });
    expect(
      antigravityAuthScreen(
        `${authUrl}\nIf you aren't automatically redirected, paste the authorization code below:`,
      ),
    ).toMatchObject({
      url: authUrl,
      waitingForCode: true,
    });
    expect(
      antigravityAuthScreen(
        'Got an error: token exchange failed: oauth2: "invalid_grant" "Bad Request"\nPress any key to go back.',
      ).failed,
    ).toBe(true);
  });

  it.each(["\x07", "\x1b\\"])(
    "waits for the complete OSC hyperlink with terminator %j",
    (terminator) => {
      const href = `${authUrl}&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback&response_type=code`;
      const opening = `\x1b]8;id=native;${href}${terminator}`;
      for (let end = 0; end < opening.length; end++) {
        expect(antigravityAuthScreen(opening.slice(0, end)).url).toBeNull();
      }
      expect(
        antigravityAuthScreen(`${opening}Click here to authenticate\x1b]8;;${terminator}`).url,
      ).toBe(href);
    },
  );

  it("does not freeze a partially streamed plain OAuth URL", () => {
    for (let end = 1; end <= authUrl.length; end++) {
      expect(antigravityAuthScreen(authUrl.slice(0, end)).url).toBeNull();
    }
    expect(antigravityAuthScreen(`${authUrl}\r\n`).url).toBe(authUrl);
  });

  it.effect.each(["signed-out", "session-kept"] as const)(
    "retries an idle terminal 12 seconds after /logout in a fresh process (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const registered = yield* Deferred.make<void>();
        const reopened = yield* Deferred.make<void>();
        let count = 0;
        let signedOut = 0;
        let emit: (data: string) => void = () => {};
        // A killed CLI reports its exit to whoever still listens.
        const exitListeners = new Set<(event: PtyExitEvent) => void>();
        const kill = vi.fn(() => {
          for (const listener of Array.from(exitListeners)) listener({ exitCode: 0, signal: 15 });
        });
        const writes: string[] = [];
        const run = makeAntigravityAccountAuth({ binaryPath: "agy", environment: {}, cwd: "." })
          .switchAccount({
            allowLogout: true,
            wasAuthenticated: true,
            onProgress: () => {},
            onSubmitCode: () =>
              Deferred.doneUnsafe(count === 1 ? registered : reopened, Effect.void),
            onSignedOut: () => {
              signedOut++;
            },
          })
          .pipe(
            Effect.provideService(PtyAdapter, {
              spawn: () => {
                count++;
                return Effect.succeed({
                  pid: count,
                  kill,
                  resize: () => {},
                  write: (data) => {
                    writes.push(data);
                  },
                  onData: (callback) => {
                    emit = callback;
                    return () => {};
                  },
                  onExit: (callback) => {
                    exitListeners.add(callback);
                    return () => exitListeners.delete(callback);
                  },
                });
              },
            }),
            Effect.scoped,
            Effect.result,
            Effect.forkScoped,
          );
        const fiber = yield* run;
        yield* Deferred.await(registered);
        // The first terminal takes `/logout` but never redraws its login picker.
        emit("? for shortcuts");
        expect(writes).toEqual(["/logout\r"]);
        // The post-logout bound, not the 30-second start-up wait, opens the fresh terminal.
        // Two steps keep the assertion independent of when that 12-second clock registers.
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("12 seconds");
        yield* Deferred.await(reopened);
        expect(kill).toHaveBeenCalledTimes(1);
        expect(signedOut).toBe(0);
        if (outcome === "signed-out") {
          emit(signedOutPicker);
          expect(signedOut).toBe(1);
          expect(writes).toEqual(["/logout\r", "\r"]);
          yield* Fiber.interrupt(fiber);
        } else {
          // The fresh terminal still opens on the chat screen: fail at once, no second wait.
          emit("? for shortcuts");
          const result = yield* Fiber.join(fiber);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") {
            expect(result.failure.message).toContain("still signed in after /logout");
          }
          expect(signedOut).toBe(0);
          expect(writes).toEqual(["/logout\r"]);
        }
        expect(kill).toHaveBeenCalledTimes(2);
        expect(exitListeners.size).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "success",
    "host-browser",
    "different-account",
    "no-login-receipt",
    "ineligible-in-log",
    "cancel",
    "rejected",
    "ineligible",
    "unverified",
    "setup",
    "api-key",
    "stale-signed-out-status",
    "sign-in-only",
  ] as const)("handles %s with a scoped auth-only process", (scenario) =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-auth-test-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const cache = NodePath.join(dir, ".gemini", "antigravity-cli", "cache");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(cache, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(cache, "onboarding.json"),
          scenario === "setup" ? '{"onboardingComplete":false}' : '{"onboardingComplete":true}',
        );
      });
      const binaryPath = NodePath.join(dir, "agy");
      const persistedIdentity =
        scenario === "different-account" || scenario === "no-login-receipt"
          ? oldIdentity
          : newIdentity;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
require("node:fs").writeFileSync(process.argv.at(-1), ${encodeString(persistedIdentity)});
process.stdout.write(${encodeString(quota)});
process.exit(${scenario === "unverified" ? 1 : 0});
`,
          { mode: 0o755 },
        ),
      );
      const registered = yield* Deferred.make<void>();
      let emit: (data: string) => void = () => {};
      let submit: ((code: string) => Effect.Effect<void, Error>) | undefined;
      const progress: Array<{ authUrl?: string; waitingForCode?: boolean }> = [];
      let signedOut = 0;
      const disposeData = vi.fn();
      const disposeExit = vi.fn();
      const exitListeners = new Set<(event: PtyExitEvent) => void>();
      let logPath = "";
      const hostBrowser = scenario === "host-browser";
      const child: PtyProcess = {
        pid: 123,
        resize: vi.fn(),
        kill: vi.fn(() => {
          for (const listener of Array.from(exitListeners)) listener({ exitCode: 0, signal: 15 });
        }),
        onData: (cb) => {
          emit = cb;
          return disposeData;
        },
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => {
            exitListeners.delete(cb);
            disposeExit();
          };
        },
        write: vi.fn((data: string) => {
          if (data === "/logout\r") emit(signedOutPicker);
          if (data === "\r" && hostBrowser) {
            emit("Opening browser to authenticate with Google...");
            NodeFS.writeFileSync(logPath, loginDiagnostics);
            emit("Authentication successful!\n? for shortcuts");
          } else if (data === "\r") {
            emit(
              `${authUrl}\nAfter authenticating, copy the code displayed in the browser and paste it below:`,
            );
          }
          if (data === "private-fixture-code\r") {
            if (scenario === "ineligible") {
              NodeFS.writeFileSync(
                logPath,
                loginDiagnostics +
                  ineligible +
                  JSON.stringify({
                    validation_url: "https://accounts.google.com/v3/signin/continue?plt=fixture",
                  }),
              );
              emit(ineligible);
              return;
            }
            NodeFS.writeFileSync(
              logPath,
              scenario === "no-login-receipt"
                ? oldIdentity
                : loginDiagnostics + (scenario === "ineligible-in-log" ? ineligible : ""),
            );
            emit(
              scenario === "rejected"
                ? "Invalid authorization code"
                : "Authentication successful!\n? for shortcuts",
            );
          }
        }),
      };
      const spawn = vi.fn((input: PtySpawnInput) => {
        expect(input.args?.[0]).toBe("--log-file");
        logPath = input.args?.[1] ?? "";
        return Effect.succeed(child);
      });
      const capability = makeAntigravityAccountAuth({
        binaryPath,
        environment: {
          ...process.env,
          HOME: dir,
          SSH_CONNECTION: hostBrowser ? undefined : "fixture-ssh",
        },
        cwd: dir,
      });
      const run = capability
        .switchAccount({
          allowLogout: scenario !== "sign-in-only",
          wasAuthenticated: scenario !== "stale-signed-out-status" && scenario !== "sign-in-only",
          onProgress: (p) => progress.push(p),
          onSubmitCode: (callback) => {
            submit = callback;
            Deferred.doneUnsafe(registered, Effect.void);
          },
          onSignedOut: () => {
            signedOut++;
          },
        })
        .pipe(Effect.provideService(PtyAdapter, { spawn }), Effect.scoped);
      if (scenario === "setup") {
        const result = yield* Effect.result(run);
        expect(result._tag).toBe("Failure");
        expect(spawn).not.toHaveBeenCalled();
        return;
      }
      const fiber = yield* run.pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(registered);
      emit(scenario === "api-key" ? "Gemini API Key Mode\n? for shortcuts" : "? for shortcuts");
      if (scenario === "cancel") {
        yield* Fiber.interrupt(fiber);
      } else {
        if (hostBrowser) {
          expect(progress).toContainEqual({ waitingForCode: false });
        } else if (scenario !== "api-key" && scenario !== "sign-in-only") {
          expect(progress).toContainEqual({ authUrl, waitingForCode: true });
          yield* submit!("private-fixture-code");
        }
        const result = yield* Fiber.join(fiber);
        if (scenario === "success" || scenario === "stale-signed-out-status" || hostBrowser) {
          expect(result).toMatchObject({
            _tag: "Success",
            success: { accountLabel: "selected@example.com" },
          });
        } else {
          expect(result._tag).toBe("Failure");
          if (scenario === "ineligible")
            expect(progress).toContainEqual({
              verificationUrl: "https://accounts.google.com/v3/signin/continue?plt=fixture",
            });
          if (result._tag === "Failure" && scenario === "different-account") {
            expect(result.failure.message).toContain("still uses a different account");
          }
          if (result._tag === "Failure" && scenario === "ineligible-in-log") {
            expect(result.failure.message).toContain("not eligible for Antigravity");
          }
        }
      }
      // The login picker AGY draws after `/logout` is the sign-out receipt, reported once.
      expect(signedOut).toBe(scenario === "api-key" || scenario === "sign-in-only" ? 0 : 1);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(disposeData).toHaveBeenCalledTimes(1);
      // The flow's own listener and the teardown's exit watch are both released.
      expect(disposeExit).toHaveBeenCalledTimes(2);
      expect(exitListeners.size).toBe(0);
      expect(progress.map((entry) => entry.authUrl ?? "").join(" ")).not.toContain(
        "private-fixture-code",
      );
      const call = spawn.mock.calls[0];
      expect(call).toBeDefined();
      expect(call?.[0].env.SSH_CONNECTION).toBe(hostBrowser ? undefined : "fixture-ssh");
      expect(child.write).not.toHaveBeenCalledWith("-i /logout");
      if (scenario === "stale-signed-out-status")
        expect(
          vi.mocked(child.write).mock.calls.filter(([data]) => data === "/logout\r"),
        ).toHaveLength(1);
      if (scenario === "api-key" || scenario === "sign-in-only")
        expect(child.write).not.toHaveBeenCalled();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.live.skipIf(process.env.SOLLA_TEST_LIVE_AGY_AUTH !== "1")(
  "reaches the real native code prompt in an isolated home and cancels cleanly",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-native-auth-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const cache = NodePath.join(dir, ".gemini", "antigravity-cli", "cache");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(cache, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(cache, "onboarding.json"),
          '{"onboardingComplete":true}',
        );
      });
      const codePrompt = yield* Deferred.make<void>();
      let authUrl: string | undefined;
      const capturedUrls: string[] = [];
      let nativeOutput = "";
      const nativePty = yield* PtyAdapter;
      const fiber = yield* makeAntigravityAccountAuth({
        binaryPath: "/opt/homebrew/bin/agy",
        environment: { ...process.env, HOME: dir, SSH_CONNECTION: "solla-auth-native-test" },
        cwd: dir,
      })
        .switchAccount({
          allowLogout: true,
          wasAuthenticated: false,
          onProgress: (progress) => {
            authUrl = progress.authUrl ?? authUrl;
            if (progress.authUrl) capturedUrls.push(progress.authUrl);
            if (progress.waitingForCode) Deferred.doneUnsafe(codePrompt, Effect.void);
          },
          onSubmitCode: () => {},
        })
        .pipe(
          Effect.provideService(PtyAdapter, {
            spawn: (input) =>
              nativePty.spawn(input).pipe(
                Effect.map((child) => ({
                  pid: child.pid,
                  write: (data) => child.write(data),
                  resize: (cols, rows) => child.resize(cols, rows),
                  kill: (signal) => child.kill(signal),
                  onExit: (callback) => child.onExit(callback),
                  onData: (callback) =>
                    child.onData((data) => {
                      nativeOutput += data;
                      callback(data);
                    }),
                })),
              ),
          }),
          Effect.scoped,
          Effect.forkScoped,
        );
      yield* Deferred.await(codePrompt).pipe(Effect.timeout("25 seconds"));
      expect(authUrl).toMatch(/^https:\/\//);
      // Compare against the native hyperlink, not the same parser's later interpretation.
      const nativeHref = nativeOutput.match(
        // eslint-disable-next-line no-control-regex
        /\x1b\]8;[^;]*;(https:[^\x07\x1b]*)(?:\x07|\x1b\\)/,
      )?.[1];
      expect(nativeHref).toBeDefined();
      expect(capturedUrls).toEqual([nativeHref]);
      const parsed = new URL(authUrl!);
      for (const key of [
        "client_id",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
        "code_challenge",
      ]) {
        expect(parsed.searchParams.get(key), key).toBeTruthy();
      }
      const client = HttpClient.followRedirects(yield* HttpClient.HttpClient);
      const response = yield* client
        .get(authUrl!)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout("10 seconds"),
        );
      expect(response.status).toBe(200);
      const destination = new URL(response.request.url);
      expect(destination.hostname).toBe("accounts.google.com");
      expect(destination.pathname).toMatch(/signin/);
      expect(destination.pathname).not.toMatch(/error/);
      yield* response.text;
      yield* Fiber.interrupt(fiber);
    }).pipe(
      Effect.provide(
        Layer.merge(
          NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          FetchHttpClient.layer,
        ),
      ),
    ),
  45_000,
);

it.live.skipIf(process.env.SOLLA_TEST_LIVE_AGY_AUTH !== "1")(
  "reads the real signed-in identity without generating or changing accounts",
  () =>
    Effect.gen(function* () {
      const status = yield* readAntigravityAuthStatus({
        binaryPath: "/opt/homebrew/bin/agy",
        environment: process.env,
      });
      expect(status.loggedIn).toBe(true);
      expect(status.accountLabel).toMatch(/^[^\s@]+@[^\s@]+$/);
    }).pipe(Effect.provide(NodeServices.layer)),
  20_000,
);

describe("readAntigravityAuthStatus", () => {
  it("asks `agy login --status` only on CLIs that ship it", () => {
    expect(supportsAntigravityLoginStatus("1.5.28")).toBe(true);
    expect(supportsAntigravityLoginStatus("1.5.32")).toBe(true);
    expect(supportsAntigravityLoginStatus("1.10.0")).toBe(true);
    expect(supportsAntigravityLoginStatus("1.5.27")).toBe(false);
    expect(supportsAntigravityLoginStatus("not-a-version")).toBe(false);
    expect(supportsAntigravityLoginStatus(null)).toBe(false);
    expect(supportsAntigravityLoginStatus(undefined)).toBe(false);
  });

  it.live.each([
    { name: "signed out", version: "1.5.32", signedIn: false },
    { name: "signed in", version: "1.5.32", signedIn: true },
    { name: "an older CLI", version: "1.5.27", signedIn: false },
  ] as const)("reads $name without waiting on AGY's own sign-in prompt", (fixture) =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-status-test-")),
        ),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const binaryPath = NodePath.join(dir, "agy");
      const callsPath = NodePath.join(dir, "calls.txt");
      // Signed out, the real `--print /usage` sits in a 60-second OAuth wait; the fake
      // answers it at once so the assertions below see which commands ran.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          binaryPath,
          `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${encodeString(callsPath)}, args[0] + "\\n");
if (args[0] === "login") {
  if (${fixture.signedIn}) process.exit(0);
  process.stderr.write("Error: not signed in; run 'agy login' to sign in\\n");
  process.exit(1);
}
fs.writeFileSync(args.at(-1), ${encodeString(newIdentity)});
process.stdout.write(${fixture.signedIn} ? ${encodeString(quota)} : "Authentication required.\\n");
process.exit(0);
`,
          { mode: 0o755 },
        ),
      );
      const status = yield* readAntigravityAuthStatus({
        binaryPath,
        environment: process.env,
        cliVersion: fixture.version,
      });
      const calls = (yield* Effect.promise(() => NodeFSP.readFile(callsPath, "utf8")))
        .trim()
        .split("\n");
      if (fixture.signedIn) {
        expect(status).toMatchObject({ loggedIn: true, accountLabel: "selected@example.com" });
        expect(calls).toEqual(["login", "--print"]);
      } else {
        expect(status).toMatchObject({
          loggedIn: false,
          accountLabel: null,
          unauthenticated: true,
        });
        expect(calls).toEqual(fixture.version === "1.5.32" ? ["login"] : ["--print"]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("terminateAuthPty", () => {
  const fakeChild = (exitsOn: ReadonlySet<string>) => {
    const signals: string[] = [];
    let exited = false;
    return {
      signals,
      hasExited: () => exited,
      child: {
        kill: (signal?: string) => {
          signals.push(signal ?? "SIGHUP");
          if (signal !== undefined && exitsOn.has(signal)) exited = true;
        },
      },
    };
  };

  it.effect("stops at SIGTERM when the CLI exits", () =>
    Effect.gen(function* () {
      const pty = fakeChild(new Set(["SIGTERM"]));
      const fiber = yield* Effect.forkChild(terminateAuthPty(pty.child, pty.hasExited));
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(fiber);
      expect(pty.signals).toEqual(["SIGTERM"]);
    }),
  );

  it.effect("kills a CLI that ignores SIGTERM", () =>
    Effect.gen(function* () {
      const pty = fakeChild(new Set(["SIGKILL"]));
      const fiber = yield* Effect.forkChild(terminateAuthPty(pty.child, pty.hasExited));
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(fiber);
      expect(pty.signals).toEqual(["SIGTERM", "SIGKILL"]);
    }),
  );

  it.effect("leaves an already-exited CLI alone", () =>
    Effect.gen(function* () {
      const pty = fakeChild(new Set());
      yield* terminateAuthPty(pty.child, () => true);
      expect(pty.signals).toEqual([]);
    }),
  );

  it.effect("escalates to Windows process-tree force-kill when ConPTY close does not exit", () =>
    Effect.gen(function* () {
      const pty = fakeChild(new Set());
      const forceKilledPids: number[] = [];
      const fiber = yield* Effect.forkChild(
        terminateAuthPty({ pid: 4321, kill: pty.child.kill }, pty.hasExited, {
          forceKillWindowsTree: (pid) =>
            Effect.sync(() => {
              forceKilledPids.push(pid);
            }),
        }).pipe(Effect.provideService(HostProcessPlatform, "win32")),
      );
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(fiber);
      expect(pty.signals).toEqual(["SIGTERM"]);
      expect(forceKilledPids).toEqual([4321]);
    }),
  );

  it("prefers USERPROFILE on Windows and HOME on POSIX when resolving AGY home", () => {
    expect(
      resolveAntigravityHome({ HOME: "/c/Users/me", USERPROFILE: "C:\\Users\\me" }, "win32"),
    ).toBe("C:\\Users\\me");
    expect(
      resolveAntigravityHome({ HOME: "/Users/me", USERPROFILE: "C:\\Users\\me" }, "darwin"),
    ).toBe("/Users/me");
  });
});
