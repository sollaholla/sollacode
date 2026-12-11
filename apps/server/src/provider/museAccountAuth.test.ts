import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect, vi } from "vite-plus/test";

import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import { extractMuseAuthUrl, makeMuseAccountAuth, readMuseAuthStatus } from "./museAccountAuth.ts";
import { museAuthFilePath, museConfigDir } from "./museProtocol.ts";

const authUrl = "https://auth.meta.com/oauth/device/?code=FIXTURE";
const newCredential =
  '{"providers":{"meta":{"access_token":"tok-new","user_email":"new@example.com"}}}';
const oldCredential =
  '{"providers":{"meta":{"access_token":"tok-old","user_email":"old@example.com"}}}';

it.effect.each([
  "before sign-in",
  "during sign-in",
  "absent",
  "empty",
  "empty object",
  "signed-out file",
  "invalid",
  "confirmed repair",
] as const)(
  "protects the host Muse credential for a stale signed-out snapshot (%s)",
  (credentialTiming) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-test-" });
      const command = configDir + "/fixture-muse";
      const marker = configDir + "/login-started";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment)!;
      const alreadySignedOut = credentialTiming === "signed-out file";
      const cleanEmptyFile =
        credentialTiming === "empty" || credentialTiming === "empty object" || alreadySignedOut;
      const needsRepair = credentialTiming === "invalid" || credentialTiming === "confirmed repair";
      const existingCredential = alreadySignedOut
        ? '{"schema_version":1,"providers":{}}'
        : credentialTiming === "empty object"
          ? "{}"
          : credentialTiming === "empty"
            ? ""
            : needsRepair
              ? "{not-json"
              : oldCredential;
      yield* fs.makeDirectory(museConfigDir(hostEnvironment)!);
      if (credentialTiming === "before sign-in" || cleanEmptyFile || needsRepair) {
        yield* fs.writeFileString(hostCredential, existingCredential);
      }
      const prior = yield* readMuseAuthStatus({ environment: hostEnvironment, fs });
      if (cleanEmptyFile) expect(prior).toMatchObject({ credential: "empty", loggedIn: false });
      if (needsRepair) expect(prior).toMatchObject({ credential: "invalid", loggedIn: false });
      yield* fs.writeFileString(
        command,
        `#!/bin/sh
set -eu
test "$1" = login
printf started > "$MUSE_TEST_MARKER"
if [ "$MUSE_TEST_ISOLATE" = yes ]; then
  test "$TBH_CREDENTIAL_BACKEND" = file
  test "$MUSE_AUTH_PATH" = "$XDG_CONFIG_HOME/muse/auth.json"
  test "$HOME" = "$XDG_CONFIG_HOME"
fi
if [ "$MUSE_TEST_RACE" = yes ]; then
  printf '%s' '${existingCredential}' > "$MUSE_TEST_HOST_CREDENTIAL"
fi
destination="\${MUSE_AUTH_PATH:-$XDG_CONFIG_HOME/muse/auth.json}"
/bin/mkdir -p "$(/usr/bin/dirname "$destination")"
printf '%s' '${newCredential}' > "$destination"
printf '%s\n' '${authUrl}'
`,
      );
      yield* fs.chmod(command, 0o700);
      const onProgress = vi.fn();
      const result = yield* makeMuseAccountAuth({
        binaryPath: command,
        environment: {
          ...hostEnvironment,
          MUSE_TEST_MARKER: marker,
          MUSE_TEST_ISOLATE: "yes",
          MUSE_TEST_RACE: credentialTiming === "during sign-in" ? "yes" : "no",
          MUSE_TEST_HOST_CREDENTIAL: hostCredential,
        },
      })
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: credentialTiming === "confirmed repair",
          onProgress,
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      const expectedLaunch =
        credentialTiming !== "before sign-in" &&
        (!needsRepair || credentialTiming === "confirmed repair");
      const expectedSuccess =
        credentialTiming === "absent" || cleanEmptyFile || credentialTiming === "confirmed repair";
      expect(yield* fs.exists(marker)).toBe(expectedLaunch);
      expect(yield* fs.readFileString(hostCredential)).toBe(
        expectedSuccess ? newCredential : existingCredential,
      );
      if (expectedSuccess) {
        expect(result).toMatchObject({
          _tag: "Success",
          success: { loggedIn: true, accountLabel: "new@example.com" },
        });
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            message: expect.stringContaining(
              needsRepair
                ? "no usable login"
                : credentialTiming === "before sign-in"
                  ? "already signed in"
                  : "was kept",
            ),
          },
        });
      }
      if (expectedLaunch) {
        expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ authUrl }));
      }
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect.each([
  "login exits 1",
  "login writes no token",
  "concurrent change",
  "succeeds",
] as const)(
  "requires a new staged credential before reporting a confirmed Muse replacement (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-replace-" });
      const command = configDir + "/fixture-muse";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment)!;
      const concurrentCredential =
        '{"providers":{"meta":{"access_token":"tok-concurrent","user_email":"other@example.com"}}}';
      const emptyTokenCredential = '{"providers":{"meta":{"user_email":"new@example.com"}}}';

      yield* fs.makeDirectory(museConfigDir(hostEnvironment)!);
      yield* fs.writeFileString(hostCredential, oldCredential);
      yield* fs.writeFileString(
        command,
        `#!/bin/sh
set -eu
test "$1" = login
test "$TBH_CREDENTIAL_BACKEND" = file
test "$MUSE_AUTH_PATH" = "$XDG_CONFIG_HOME/muse/auth.json"
printf '%s\n' '${authUrl}'
if [ "$MUSE_TEST_SCENARIO" = "login exits 1" ]; then
  exit 1
fi
if [ "$MUSE_TEST_SCENARIO" = "concurrent change" ]; then
  printf '%s' '${concurrentCredential}' > "$MUSE_TEST_HOST_CREDENTIAL"
fi
destination="$MUSE_AUTH_PATH"
/bin/mkdir -p "$(/usr/bin/dirname "$destination")"
if [ "$MUSE_TEST_SCENARIO" = "login writes no token" ]; then
  printf '%s' '${emptyTokenCredential}' > "$destination"
else
  printf '%s' '${newCredential}' > "$destination"
fi
`,
      );
      yield* fs.chmod(command, 0o700);

      const onProgress = vi.fn();
      const result = yield* makeMuseAccountAuth({
        binaryPath: command,
        environment: {
          ...hostEnvironment,
          MUSE_TEST_SCENARIO: scenario,
          MUSE_TEST_HOST_CREDENTIAL: hostCredential,
        },
      })
        .switchAccount({
          wasAuthenticated: true,
          allowLogout: true,
          onProgress,
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);

      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ authUrl }));
      if (scenario === "succeeds") {
        expect(result).toMatchObject({
          _tag: "Success",
          success: { loggedIn: true, accountLabel: "new@example.com" },
        });
        expect(yield* fs.readFileString(hostCredential)).toBe(newCredential);
      } else if (scenario === "login exits 1") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { message: expect.stringContaining("did not complete") },
        });
        expect(yield* fs.readFileString(hostCredential)).toBe(oldCredential);
      } else if (scenario === "login writes no token") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { message: expect.stringContaining("no usable credential") },
        });
        expect(yield* fs.readFileString(hostCredential)).toBe(oldCredential);
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { message: expect.stringContaining("was kept") },
        });
        expect(yield* fs.readFileString(hostCredential)).toBe(concurrentCredential);
      }
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect("classifies tokenless and malformed Muse auth files as invalid (not logged in)", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-invalid-" });
    const hostEnvironment = { XDG_CONFIG_HOME: configDir };
    const hostCredential = museAuthFilePath(hostEnvironment)!;
    yield* fs.makeDirectory(museConfigDir(hostEnvironment)!);

    for (const raw of [
      '{"providers":{"meta":{}}}',
      "{not-json",
      '{"providers":{"meta":{"user_email":"a@example.com"}}}',
    ]) {
      yield* fs.writeFileString(hostCredential, raw);
      const status = yield* readMuseAuthStatus({ environment: hostEnvironment, fs });
      expect(status).toEqual({ credential: "invalid", loggedIn: false, accountLabel: null });
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "repairs an unreadable Muse credential on confirmed replacement and rejects legacy or unconfirmed attempts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-unreadable-" });
      const command = configDir + "/fixture-muse";
      const marker = configDir + "/login-started";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment)!;
      yield* fs.makeDirectory(museConfigDir(hostEnvironment)!, { mode: 0o755 });
      yield* fs.writeFileString(hostCredential, oldCredential);
      yield* fs.chmod(hostCredential, 0o000);
      yield* Effect.addFinalizer(() => fs.chmod(hostCredential, 0o600).pipe(Effect.ignore));

      const status = yield* readMuseAuthStatus({ environment: hostEnvironment, fs });
      expect(status).toEqual({ credential: "unreadable", loggedIn: false, accountLabel: null });

      yield* fs.writeFileString(
        command,
        `#!/bin/sh
set -eu
printf started > "$MUSE_TEST_MARKER"
destination="$MUSE_AUTH_PATH"
/bin/mkdir -p "$(/usr/bin/dirname "$destination")"
printf '%s' '${newCredential}' > "$destination"
printf '%s\n' '${authUrl}'
`,
      );
      yield* fs.chmod(command, 0o700);

      const auth = makeMuseAccountAuth({
        binaryPath: command,
        environment: { ...hostEnvironment, MUSE_TEST_MARKER: marker },
      });

      const unconfirmed = yield* auth
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: false,
          onProgress: vi.fn(),
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(unconfirmed).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("no usable login") },
      });
      expect(yield* fs.exists(marker)).toBe(false);

      const legacy = yield* auth
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: false,
          legacyClient: true,
          onProgress: vi.fn(),
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(legacy).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("Update your Solla Code client") },
      });
      expect(yield* fs.exists(marker)).toBe(false);

      const repaired = yield* auth
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: true,
          onProgress: vi.fn(),
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(repaired).toMatchObject({
        _tag: "Success",
        success: { loggedIn: true, accountLabel: "new@example.com" },
      });
      expect(yield* fs.readFileString(hostCredential)).toBe(newCredential);
      const credStat = yield* fs.stat(hostCredential);
      expect(credStat.mode & 0o777).toBe(0o600);
      // Pre-existing configDir permissions are not blindly overwritten.
      const dirStat = yield* fs.stat(museConfigDir(hostEnvironment)!);
      expect(dirStat.mode & 0o777).toBe(0o755);
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect(
  "refuses to repair a non-regular file at the Muse credential path before spawning login",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-dir-" });
      const command = configDir + "/fixture-muse";
      const marker = configDir + "/login-started";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment)!;
      yield* fs.makeDirectory(hostCredential, { recursive: true });
      yield* fs.writeFileString(command, `#!/bin/sh\nprintf started > "$MUSE_TEST_MARKER"\n`);
      yield* fs.chmod(command, 0o700);

      const result = yield* makeMuseAccountAuth({
        binaryPath: command,
        environment: { ...hostEnvironment, MUSE_TEST_MARKER: marker },
      })
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: true,
          onProgress: vi.fn(),
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("not a regular file") },
      });
      expect(yield* fs.exists(marker)).toBe(false);
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);

it.effect.each(["live symlink", "dangling symlink"] as const)(
  "refuses symlinked Muse credential paths before spawning login (%s)",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-symlink-" });
      const command = configDir + "/fixture-muse";
      const marker = configDir + "/login-started";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment)!;
      const targetPath = configDir + "/target-auth.json";
      yield* fs.makeDirectory(museConfigDir(hostEnvironment)!, { recursive: true });
      if (kind === "live symlink") {
        yield* fs.writeFileString(targetPath, oldCredential);
      }
      yield* fs.symlink(targetPath, hostCredential);
      expect(yield* readMuseAuthStatus({ environment: hostEnvironment, fs })).toEqual({
        credential: "non-regular",
        loggedIn: false,
        accountLabel: null,
      });
      yield* fs.writeFileString(command, `#!/bin/sh\nprintf started > "$MUSE_TEST_MARKER"\n`);
      yield* fs.chmod(command, 0o700);

      const result = yield* makeMuseAccountAuth({
        binaryPath: command,
        environment: { ...hostEnvironment, MUSE_TEST_MARKER: marker },
      })
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: true,
          onProgress: vi.fn(),
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { message: expect.stringContaining("not a regular file") },
      });
      expect(yield* fs.exists(marker)).toBe(false);
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);

it("extractMuseAuthUrl rejects spoofed hosts, waits for trailing delimiter, and handles ANSI/OSC-8", () => {
  expect(extractMuseAuthUrl("https://evil.com/?q=auth.meta.com/x\n")).toBeNull();
  expect(extractMuseAuthUrl("https://auth.meta.com.evil.com/oauth/device\n")).toBeNull();
  expect(extractMuseAuthUrl("https://auth.meta.com/oauth/device/?code=AB")).toBeNull();
  expect(extractMuseAuthUrl("https://auth.meta.com/oauth/device/?code=ABCD-1234\n")).toBe(
    "https://auth.meta.com/oauth/device/?code=ABCD-1234",
  );
  expect(
    extractMuseAuthUrl(
      "\u001b]8;;https://auth.meta.com/oauth/device/?code=OSC8-9999\u0007Sign in\u001b]8;;\u0007",
    ),
  ).toBe("https://auth.meta.com/oauth/device/?code=OSC8-9999");
});

it.effect("rejects oversized Muse credential files without loading them into memory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-big-" });
    const hostEnvironment = { XDG_CONFIG_HOME: configDir };
    const hostCredential = museAuthFilePath(hostEnvironment)!;
    yield* fs.makeDirectory(museConfigDir(hostEnvironment)!, { recursive: true });
    yield* fs.writeFileString(hostCredential, "x".repeat(300 * 1024));
    expect(yield* readMuseAuthStatus({ environment: hostEnvironment })).toEqual({
      credential: "invalid",
      loggedIn: false,
      accountLabel: null,
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);
