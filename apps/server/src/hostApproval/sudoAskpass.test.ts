// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";

import { assert, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  HOST_APPROVAL_ASKPASS_ROUTE_PATH,
  HostApprovalAskpass,
  POSIX_SUDO_ASKPASS_SCRIPT,
  SOLLA_ASKPASS_TOKEN_ENV,
  SOLLA_ASKPASS_URL_ENV,
  isLoopbackAskpassUrl,
  isLoopbackRemoteAddress,
  layer,
  timingSafeTokenEqual,
} from "./sudoAskpass.ts";

describe("sudoAskpass", () => {
  it("validates bearer tokens in constant time and restricts to loopback URLs", () => {
    assert.isTrue(timingSafeTokenEqual("secret-token-123", "secret-token-123"));
    assert.isFalse(timingSafeTokenEqual("secret-token-123", "secret-token-124"));
    assert.isFalse(timingSafeTokenEqual("short", "longer-token"));

    assert.isTrue(isLoopbackAskpassUrl(new URL("http://127.0.0.1:3773/api")));
    assert.isTrue(isLoopbackAskpassUrl(new URL("http://localhost:3773/api")));
    assert.isFalse(isLoopbackAskpassUrl(new URL("http://100.64.0.1:3773/api")));
    assert.isFalse(isLoopbackAskpassUrl(new URL("https://example.com/api")));

    assert.isTrue(isLoopbackRemoteAddress("127.0.0.1"));
    assert.isTrue(isLoopbackRemoteAddress("::1"));
    assert.isTrue(isLoopbackRemoteAddress("::ffff:127.0.0.1"));
    assert.isFalse(isLoopbackRemoteAddress("192.168.1.50"));
    assert.isFalse(isLoopbackRemoteAddress("100.64.0.10"));
    assert.isFalse(isLoopbackRemoteAddress(undefined));
  });

  it("passes the bearer token over stdin config rather than curl argv", () => {
    assert.include(POSIX_SUDO_ASKPASS_SCRIPT, "--config -");
    assert.notInclude(POSIX_SUDO_ASKPASS_SCRIPT, '-H "Authorization:');
  });

  it("produces valid JSON when escaping quotes, backslashes, and ASCII control characters", () => {
    const helperLines = POSIX_SUDO_ASKPASS_SCRIPT.split("\n");
    const fnStart = helperLines.findIndex((line) => line.startsWith("json_escape()"));
    const fnEnd = helperLines.indexOf("}", fnStart);
    const fnDef = helperLines.slice(fnStart, fnEnd + 1).join("\n");
    const dirtyInput = 'Pass "quoted" \\path\t\x01\x07\x08\x0c\x1b\nnext';
    const result = NodeChildProcess.spawnSync(
      "/bin/sh",
      ["-c", `${fnDef}\nprintf '{"prompt":"%s"}' "$(json_escape "$1")"\n`, "--", dirtyInput],
      { encoding: "utf8" },
    );
    assert.strictEqual(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout) as { prompt: string };
    assert.strictEqual(parsed.prompt, 'Pass "quoted" \\path\t\b\f\nnext');
  });

  it.effect("generates a scoped askpass environment on POSIX hosts", () =>
    Effect.gen(function* () {
      const askpass = yield* HostApprovalAskpass;
      const env = askpass.buildTerminalEnv(3773);
      assert.isString(env.SUDO_ASKPASS);
      assert.strictEqual(
        env[SOLLA_ASKPASS_URL_ENV],
        `http://127.0.0.1:3773${HOST_APPROVAL_ASKPASS_ROUTE_PATH}`,
      );
      assert.strictEqual(env[SOLLA_ASKPASS_TOKEN_ENV], askpass.token);
    }).pipe(
      Effect.provide(layer.pipe(Layer.provide(Layer.succeed(HostProcessPlatform, "darwin")))),
    ),
  );

  it.effect("returns an empty askpass environment on Windows hosts", () =>
    Effect.gen(function* () {
      const askpass = yield* HostApprovalAskpass;
      assert.deepStrictEqual(askpass.buildTerminalEnv(3773), {});
    }).pipe(Effect.provide(layer.pipe(Layer.provide(Layer.succeed(HostProcessPlatform, "win32"))))),
  );
});
