import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { expect, vi } from "vite-plus/test";

import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import { makeMuseAccountAuth } from "./museAccountAuth.ts";
import { museAuthFilePath, museConfigDir } from "./museProtocol.ts";

const authUrl = "https://auth.meta.com/oauth/device/?code=FIXTURE";
const newCredential = '{"providers":{"meta":{"user_email":"new@example.com"}}}';

it.effect.each(["before sign-in", "during sign-in", "absent"] as const)(
  "protects the host Muse credential for a stale signed-out snapshot (%s)",
  (credentialTiming) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "solla-muse-test-" });
      const command = configDir + "/fixture-muse";
      const marker = configDir + "/login-started";
      const hostEnvironment = { XDG_CONFIG_HOME: configDir };
      const hostCredential = museAuthFilePath(hostEnvironment);
      const existingCredential = "credential supplied outside Solla Code";
      yield* fs.makeDirectory(museConfigDir(hostEnvironment));
      if (credentialTiming === "before sign-in") {
        yield* fs.writeFileString(hostCredential, existingCredential);
      }
      yield* fs.writeFileString(
        command,
        `#!/bin/sh
set -eu
test "$1" = login
printf started > "$MUSE_TEST_MARKER"
if [ "$MUSE_TEST_RACE" = yes ]; then
  printf '%s' '${existingCredential}' > "$MUSE_TEST_HOST_CREDENTIAL"
fi
/bin/mkdir -p "$XDG_CONFIG_HOME/muse"
printf '%s' '${newCredential}' > "$XDG_CONFIG_HOME/muse/auth.json"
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
          MUSE_TEST_RACE: credentialTiming === "during sign-in" ? "yes" : "no",
          MUSE_TEST_HOST_CREDENTIAL: hostCredential,
        },
      })
        .switchAccount({
          wasAuthenticated: false,
          allowLogout: false,
          onProgress,
          onSubmitCode: () => {},
        })
        .pipe(Effect.result);
      expect(yield* fs.exists(marker)).toBe(credentialTiming !== "before sign-in");
      expect(yield* fs.readFileString(hostCredential)).toBe(
        credentialTiming === "absent" ? newCredential : existingCredential,
      );
      if (credentialTiming === "absent") {
        expect(result).toMatchObject({
          _tag: "Success",
          success: { loggedIn: true, accountLabel: "new@example.com" },
        });
      } else {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            message: expect.stringContaining(
              credentialTiming === "before sign-in" ? "already signed in" : "was kept",
            ),
          },
        });
      }
      if (credentialTiming !== "before sign-in") {
        expect(onProgress).toHaveBeenCalledWith({ authUrl });
      }
    }).pipe(
      Effect.provideService(PtyAdapter, { spawn: () => Effect.die("Muse does not need a PTY") }),
      Effect.provide(NodeServices.layer),
    ),
);
