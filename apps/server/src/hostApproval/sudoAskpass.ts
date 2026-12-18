// @effect-diagnostics nodeBuiltinImport:off - Generates an ephemeral 0700 SUDO_ASKPASS script in a private temp directory and compares bearer tokens in constant time.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { readBoundedJson } from "../http/auth.ts";
import * as HostApprovalBroker from "./HostApprovalBroker.ts";

export const HOST_APPROVAL_ASKPASS_ROUTE_PATH = "/api/internal/host-approval/askpass";
export const SOLLA_ASKPASS_URL_ENV = "SOLLA_ASKPASS_URL";
export const SOLLA_ASKPASS_TOKEN_ENV = "SOLLA_ASKPASS_TOKEN";
export const SOLLA_ASKPASS_COMMAND_ENV = "SOLLA_ASKPASS_COMMAND";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ASKPASS_MAX_BODY_BYTES = 16 * 1024;

const AskpassRequestBody = Schema.Struct({
  prompt: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  cwd: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  command: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
});

/**
 * POSIX SUDO_ASKPASS helper invoked by `sudo -A` (or SSH_ASKPASS).
 *
 * Uses curl with `--config -` so the ephemeral bearer token travels over stdin
 * rather than argv and never appears in `ps` output.
 */
export const POSIX_SUDO_ASKPASS_SCRIPT = `#!/bin/sh
set -eu

if [ -z "\${SOLLA_ASKPASS_URL:-}" ] || [ -z "\${SOLLA_ASKPASS_TOKEN:-}" ]; then
  exit 1
fi

prompt_text=\${1:-"Administrator password required"}
cwd_text=$(pwd 2>/dev/null || printf '')
cmd_text=\${SOLLA_ASKPASS_COMMAND:-}

json_escape() {
  printf '%s' "$1" | /usr/bin/awk 'BEGIN{ORS="";} {gsub(/\\\\/,"\\\\\\\\"); gsub(/"/,"\\\\\\""); gsub(/\t/,"\\\\t"); gsub(/\r/,"\\\\r"); gsub(/\\010/,"\\\\b"); gsub(/\\014/,"\\\\f"); gsub(/[\\001-\\037]/,""); if (NR>1) printf "\\\\n"; printf "%s", $0}'
}

payload=$(printf '{"prompt":"%s","cwd":"%s","command":"%s"}' \
  "$(json_escape "$prompt_text")" \
  "$(json_escape "$cwd_text")" \
  "$(json_escape "$cmd_text")")

response=$(printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$SOLLA_ASKPASS_TOKEN" \
  | /usr/bin/curl -fsS --max-time 130 --config - --data-binary "$payload" "$SOLLA_ASKPASS_URL" 2>/dev/null) || exit 1

printf '%s\n' "$response"
`;

export function timingSafeTokenEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return NodeCrypto.timingSafeEqual(expectedBuf, actualBuf);
}

export function isLoopbackAskpassUrl(url: URL): boolean {
  return LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase());
}

/**
 * Checks the actual TCP peer address (`socket.remoteAddress`) when available so
 * a remote client cannot bypass loopback enforcement by forging `Host: 127.0.0.1`.
 */
export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return LOOPBACK_REMOTE_ADDRESSES.has(address.trim().toLowerCase());
}

function readRequestRemoteAddress(
  request: HttpServerRequest.HttpServerRequest,
): string | undefined {
  if (Option.isSome(request.remoteAddress) && request.remoteAddress.value.length > 0) {
    return request.remoteAddress.value;
  }
  const source = request.source as
    | { readonly socket?: { readonly remoteAddress?: unknown } }
    | undefined;
  return typeof source?.socket?.remoteAddress === "string"
    ? source.socket.remoteAddress
    : undefined;
}

export class HostApprovalAskpass extends Context.Service<
  HostApprovalAskpass,
  {
    readonly token: string;
    readonly scriptPath: string | null;
    readonly buildTerminalEnv: (port: number) => Record<string, string>;
  }
>()("t3/hostApproval/sudoAskpass/HostApprovalAskpass") {}

export const make = Effect.gen(function* HostApprovalAskpassMake() {
  const platform = yield* HostProcessPlatform;
  const token = NodeCrypto.randomBytes(32).toString("hex");
  let scriptPath: string | null = null;
  let tempDir: string | null = null;

  if (platform !== "win32") {
    tempDir = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-askpass-"));
        NodeFS.chmodSync(dir, 0o700);
        const path = NodePath.join(dir, "solla-askpass.sh");
        NodeFS.writeFileSync(path, POSIX_SUDO_ASKPASS_SCRIPT, { encoding: "utf8", mode: 0o700 });
        scriptPath = path;
        return dir;
      }),
      (dir) =>
        Effect.sync(() => {
          try {
            NodeFS.rmSync(dir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup on shutdown.
          }
        }),
    );
    void tempDir;
  }

  return HostApprovalAskpass.of({
    token,
    scriptPath,
    buildTerminalEnv: (port: number) => {
      if (!scriptPath || !Number.isInteger(port) || port <= 0) return {};
      return {
        SUDO_ASKPASS: scriptPath,
        [SOLLA_ASKPASS_URL_ENV]: `http://127.0.0.1:${port}${HOST_APPROVAL_ASKPASS_ROUTE_PATH}`,
        [SOLLA_ASKPASS_TOKEN_ENV]: token,
      };
    },
  });
});

export const layer = Layer.effect(HostApprovalAskpass, make);

export const hostApprovalAskpassRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const askpass = yield* HostApprovalAskpass;
    const broker = yield* HostApprovalBroker.HostApprovalBroker;
    return HttpRouter.add(
      "POST",
      HOST_APPROVAL_ASKPASS_ROUTE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const remoteAddress = readRequestRemoteAddress(request);
        if (
          Option.isNone(url) ||
          !isLoopbackAskpassUrl(url.value) ||
          !isLoopbackRemoteAddress(remoteAddress)
        ) {
          return HttpServerResponse.text("Forbidden", { status: 403 });
        }

        const authorization = request.headers.authorization?.trim() ?? "";
        const bearer = authorization.startsWith("Bearer ")
          ? authorization.slice("Bearer ".length)
          : "";
        if (!bearer || !timingSafeTokenEqual(askpass.token, bearer)) {
          return HttpServerResponse.text("Unauthorized", { status: 401 });
        }

        const bodyResult = yield* readBoundedJson(
          request,
          AskpassRequestBody,
          ASKPASS_MAX_BODY_BYTES,
        ).pipe(
          Effect.match({
            onSuccess: (value) => ({ ok: true as const, value }),
            onFailure: (reason) => ({ ok: false as const, reason }),
          }),
        );
        if (!bodyResult.ok) {
          return bodyResult.reason === "too_large"
            ? HttpServerResponse.text("Request body is too large.", { status: 413 })
            : HttpServerResponse.text("Invalid askpass request.", { status: 400 });
        }
        const parsed = bodyResult.value;
        const promptText = parsed.prompt?.trim() || "Administrator password required";
        const commandLine = parsed.command?.trim() || undefined;
        const cwd = parsed.cwd?.trim() || undefined;
        const contextNote = "Terminal-reported prompt — verify before approving";
        const message = cwd
          ? `${promptText} (${cwd}) · ${contextNote}`
          : `${promptText} · ${contextNote}`;

        const resolution = yield* broker
          .request({
            kind: "macos-sudo",
            inputMode: "password",
            title: "Administrator password required",
            message,
            appName: "sudo",
            ...(commandLine ? { commandLine } : {}),
          })
          .pipe(
            Effect.catchTags({
              HostApprovalDisabledError: () =>
                Effect.succeed({ requestId: "disabled", decision: "cancelled" as const }),
              HostApprovalNotFoundError: () =>
                Effect.succeed({ requestId: "missing", decision: "cancelled" as const }),
              HostApprovalInvalidResponseError: () =>
                Effect.succeed({ requestId: "invalid", decision: "cancelled" as const }),
            }),
          );

        if (resolution.decision !== "approve" || !resolution.secret) {
          return HttpServerResponse.text(
            resolution.decision === "expired" ? "Approval expired" : "Approval denied",
            {
              status: resolution.decision === "expired" ? 408 : 403,
              headers: { "cache-control": "no-store" },
            },
          );
        }

        return HttpServerResponse.text(resolution.secret, {
          status: 200,
          contentType: "text/plain; charset=utf-8",
          headers: { "cache-control": "no-store" },
        });
      }),
    );
  }),
);
