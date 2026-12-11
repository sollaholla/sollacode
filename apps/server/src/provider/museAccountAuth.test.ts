import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect, vi } from "vite-plus/test";

import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import { makeMuseAccountAuth, readMuseAuthStatus } from "./museAccountAuth.ts";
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
  "signed-out file",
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
      const hostCredential = museAuthFilePath(hostEnvironment);
      const alreadySignedOut = credentialTiming === "signed-out file";
      const needsRepair =
        credentialTiming === "empty" || alreadySignedOut || credentialTiming === "confirmed repair";
      const existingCredential = alreadySignedOut
        ? '{"schema_version":1,"providers":{}}'
        : needsRepair
          ? ""
          : "credential supplied outside Solla Code";
      yield* fs.makeDirectory(museConfigDir(hostEnvironment));
      if (credentialTiming === "before sign-in" || needsRepair) {
        yield* fs.writeFileString(hostCredential, existingCredential);
      }
      const prior = yield* readMuseAuthStatus({ environment: hostEnvironment, fs });
      if (needsRepair) expect(prior).toMatchObject({ credential: "empty", loggedIn: false });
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
        credentialTiming === "absent" || credentialTiming === "confirmed repair";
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
        expect(onProgress).toHaveBeenCalledWith({ authUrl });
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
      const hostCredential = museAuthFilePath(hostEnvironment);
      const concurrentCredential =
        '{"providers":{"meta":{"access_token":"tok-concurrent","user_email":"other@example.com"}}}';
      const emptyTokenCredential = '{"providers":{"meta":{"user_email":"new@example.com"}}}';

      yield* fs.makeDirectory(museConfigDir(hostEnvironment));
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

      expect(onProgress).toHaveBeenCalledWith({ authUrl });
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
