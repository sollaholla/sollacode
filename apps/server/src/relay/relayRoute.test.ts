import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
} from "effect/unstable/http";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../auth/EnvironmentAuth.ts";
import { httpCompressionLayer } from "../http.ts";
import * as HttpResponseCompression from "../httpCompression/HttpResponseCompression.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RelayedEnvironments from "./RelayedEnvironments.ts";
import {
  allowRelayMediaDial,
  parseRelayPath,
  RELAY_HOP_HEADER,
  recordActiveRelayClient,
  readBoundedRelayBody,
  relayBuffersForCompression,
  relayPathIsPublic,
  relayRequestHeaders,
  relayedContentSecurityPolicy,
  relayResponseHeaders,
  relayRouteLayer,
  relayUpstreamUrl,
} from "./relayRoute.ts";

const windows = EnvironmentId.make("windows-env");
const ASSET_ROOT = "https://studio.example.com/api/relay/windows-env/api/assets/";

describe("relay paths", () => {
  it("splits the machine from the path it asks for", () => {
    expect(parseRelayPath("/api/relay/windows-env/api/orchestration/shell")).toEqual({
      environmentId: "windows-env",
      path: "/api/orchestration/shell",
    });
    expect(parseRelayPath("/api/relay/windows-env")).toEqual({
      environmentId: "windows-env",
      path: "/",
    });
    expect(parseRelayPath("/api/relay/")).toBeNull();
    expect(parseRelayPath("/api/assets/x")).toBeNull();
    expect(parseRelayPath("/api/relay/windows-env/../../etc/passwd")).toBeNull();
    expect(parseRelayPath("/api/relay/windows-env/%2e%2e/secret")).toBeNull();
    expect(parseRelayPath("/api/relay/windows-env/api%2fauth/session")).toBeNull();
    expect(parseRelayPath("/api/relay/windows-env/api/%5csecret")).toBeNull();
    expect(parseRelayPath("/api/relay/windows-env/api/%00null")).toBeNull();
  });

  it("lets only the descriptor and signed asset links through unsigned", () => {
    expect(relayPathIsPublic("/.well-known/t3/environment")).toBe(true);
    expect(relayPathIsPublic("/api/assets/token.sig/index.html", "GET")).toBe(true);
    expect(relayPathIsPublic("/api/assets/token.sig/index.html", "HEAD")).toBe(true);
    expect(relayPathIsPublic("/api/assets/token.sig/index.html", "POST")).toBe(false);
    expect(relayPathIsPublic("/.well-known/t3/environment", "DELETE")).toBe(false);
    expect(relayPathIsPublic("/api/auth/websocket-ticket")).toBe(false);
    expect(relayPathIsPublic("/api/orchestration/shell")).toBe(false);
  });

  it("signs with the host's credential and never forwards the caller's", () => {
    expect(
      relayRequestHeaders(
        { authorization: "Bearer caller", cookie: "session=caller", range: "bytes=0-9" },
        "host-token",
      ),
    ).toEqual({
      authorization: "Bearer host-token",
      range: "bytes=0-9",
      [RELAY_HOP_HEADER]: "1",
    });
    expect(relayRequestHeaders({ authorization: "Bearer caller" }, null)).toEqual({
      [RELAY_HOP_HEADER]: "1",
    });
  });

  it("drops cookies and encodings the relay cannot vouch for", () => {
    expect(
      relayResponseHeaders(
        {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": "20",
          "set-cookie": "a=b",
          "content-range": "bytes 0-9/100",
        },
        ASSET_ROOT,
      ),
    ).toEqual({ "content-type": "application/json", "content-range": "bytes 0-9/100" });
  });

  it("keeps the length of a video range, which Safari checks against the range", () => {
    expect(
      relayResponseHeaders(
        {
          "content-type": "video/mp4",
          "content-length": "10",
          "content-range": "bytes 0-9/100",
        },
        ASSET_ROOT,
      ),
    ).toEqual({
      "content-type": "video/mp4",
      "content-length": "10",
      "content-range": "bytes 0-9/100",
    });
  });

  it("reads whole only complete JSON answers, so ranges, media and streams keep streaming", () => {
    expect(relayBuffersForCompression(200, { "content-type": "application/json" })).toBe(true);
    expect(
      relayBuffersForCompression(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": "55000",
      }),
    ).toBe(true);
    expect(
      relayBuffersForCompression(200, {
        "content-type": "application/json",
        "content-length": String(64 * 1024 * 1024),
      }),
    ).toBe(false);
    expect(relayBuffersForCompression(206, { "content-type": "application/json" })).toBe(false);
    expect(
      relayBuffersForCompression(200, {
        "content-type": "application/json",
        "content-range": "bytes 0-9/100",
      }),
    ).toBe(false);
    expect(relayBuffersForCompression(200, { "content-type": "video/mp4" })).toBe(false);
    expect(relayBuffersForCompression(200, { "content-type": "application/x-ndjson" })).toBe(false);
    expect(relayBuffersForCompression(200, { "content-type": "text/event-stream" })).toBe(false);
  });

  it("points an artifact's policy at the address the page was really opened from", () => {
    const policy =
      "default-src 'none'; media-src http://10.0.0.5:3773/api/assets/token/ " +
      "https://win.ts.net/api/assets/token/; style-src 'unsafe-inline'";
    expect(relayedContentSecurityPolicy(policy, ASSET_ROOT)).toBe(
      `default-src 'none'; media-src ${ASSET_ROOT}token/ ${ASSET_ROOT}token/; style-src 'unsafe-inline'`,
    );
    expect(
      relayResponseHeaders({ "content-security-policy": policy }, ASSET_ROOT)[
        "content-security-policy"
      ],
    ).toContain(`media-src ${ASSET_ROOT}token/`);
  });

  it("addresses the same path on the other machine, as HTTP or websocket", () => {
    expect(relayUpstreamUrl("http://10.0.0.5:3773/", "/api/x", "?a=1", "http")).toBe(
      "http://10.0.0.5:3773/api/x?a=1",
    );
    expect(relayUpstreamUrl("https://win.ts.net/", "/ws", "?wsTicket=t", "ws")).toBe(
      "wss://win.ts.net/ws?wsTicket=t",
    );
  });
});

/** A host whose caller authenticates with `Bearer caller-<scopes>` and a fake other machine. */
function relayFixture(
  answer: (request: HttpClientRequest.HttpClientRequest) => Response,
  options?: { readonly sharing?: boolean },
) {
  const upstream: Array<HttpClientRequest.HttpClientRequest> = [];
  const relays = Layer.effect(
    RelayedEnvironments.RelayedEnvironments,
    Effect.gen(function* () {
      const service = yield* RelayedEnvironments.make;
      yield* service.publish([
        {
          environmentId: windows,
          label: "Windows",
          httpBaseUrl: "http://10.0.0.5:3773/",
          bearerToken: "host-token",
        },
      ]);
      return service;
    }),
  ).pipe(
    Layer.provide(ServerSettings.layerTest({ shareConnectedComputers: options?.sharing ?? true })),
  );
  const dependencies = Layer.mergeAll(
    relays,
    Layer.mock(EnvironmentAuth)({
      authenticateHttpRequest: (request) => {
        const authorization = request.headers.authorization ?? "";
        if (!authorization.startsWith("Bearer caller")) {
          return Effect.fail(new ServerAuthMissingCredentialError());
        }
        return Effect.succeed({
          sessionId: AuthSessionId.make("relay-caller"),
          subject: "phone",
          method: "bearer-access-token",
          scopes: authorization.endsWith("read-only")
            ? [AuthOrchestrationReadScope]
            : [...AuthStandardClientScopes],
        });
      },
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        upstream.push(request);
        return Effect.succeed(HttpClientResponse.fromWeb(request, answer(request)));
      }),
    ),
  );
  // Behind the host's gzip middleware, as in the server. The CompressionStream
  // implementation suits this web handler; it only acts on requests that ask.
  const app = HttpRouter.toWebHandler(
    relayRouteLayer.pipe(
      HttpRouter.provideRequest(dependencies),
      Layer.provide(httpCompressionLayer),
      Layer.provideMerge(HttpResponseCompression.layerBun),
    ),
    {
      disableLogger: true,
    },
  );
  const call = (path: string, init?: RequestInit) =>
    app.handler(new Request(`http://mac.test/api/relay/${path}`, init));
  return { app, call, upstream };
}

describe("relay route", () => {
  it("forwards a signed-in caller's request with the host's credential", async () => {
    const { app, call, upstream } = relayFixture(
      () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      const response = await call("windows-env/api/orchestration/shell?after=3", {
        headers: { authorization: "Bearer caller" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(upstream.map((request) => request.url)).toEqual([
        "http://10.0.0.5:3773/api/orchestration/shell?after=3",
      ]);
      expect(upstream[0]?.headers.authorization).toBe("Bearer host-token");
    } finally {
      await app.dispose();
    }
  });

  it("compresses a relayed JSON answer for the phone, which the other machine's gzip never reaches", async () => {
    const shell = JSON.stringify({ threads: Array.from({ length: 200 }, (_, i) => ({ id: i })) });
    const { app, call } = relayFixture(
      () =>
        new Response(shell, {
          headers: { "content-type": "application/json", "content-length": String(shell.length) },
        }),
    );
    try {
      const response = await call("windows-env/api/orchestration/shell", {
        headers: { authorization: "Bearer caller", "accept-encoding": "gzip" },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.get("content-length")).toBeNull();
      const body = new Uint8Array(await response.arrayBuffer());
      expect(body.length).toBeLessThan(shell.length);
      const { gunzipSync } = await import("node:zlib");
      expect(gunzipSync(body).toString("utf8")).toBe(shell);
    } finally {
      await app.dispose();
    }
  });

  it("streams a relayed video range untouched, with its length", async () => {
    const { app, call } = relayFixture(
      () =>
        new Response(new Uint8Array(10), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-length": "10",
            "content-range": "bytes 0-9/100",
          },
        }),
    );
    try {
      const response = await call("windows-env/api/assets/payload.sig/clip.mp4", {
        headers: { range: "bytes=0-9", "accept-encoding": "gzip" },
      });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("content-length")).toBe("10");
      expect((await response.arrayBuffer()).byteLength).toBe(10);
    } finally {
      await app.dispose();
    }
  });

  it("refuses callers without a session, or with less than standard access", async () => {
    const { app, call, upstream } = relayFixture(() => new Response("{}"));
    try {
      expect((await call("windows-env/api/orchestration/shell")).status).toBe(401);
      expect(
        (
          await call("windows-env/api/orchestration/shell", {
            headers: { authorization: "Bearer caller-read-only" },
          })
        ).status,
      ).toBe(403);
      expect(upstream).toHaveLength(0);
    } finally {
      await app.dispose();
    }
  });

  it("passes signed asset links through without a session or the host's credential", async () => {
    const { app, call, upstream } = relayFixture(
      () => new Response("<p>artifact</p>", { headers: { "content-type": "text/html" } }),
    );
    try {
      const response = await call("windows-env/api/assets/payload.sig/index.html");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("<p>artifact</p>");
      expect(upstream[0]?.headers.authorization).toBeUndefined();
    } finally {
      await app.dispose();
    }
  });

  it("renews a lapsed host credential once and retries", async () => {
    const { app, call, upstream } = relayFixture((request) => {
      if (request.url.endsWith("/api/auth/renew")) {
        return new Response(JSON.stringify({ credential: "renewed-token" }), {
          headers: { "content-type": "application/json" },
        });
      }
      return request.headers.authorization === "Bearer renewed-token"
        ? new Response("{}", { headers: { "content-type": "application/json" } })
        : new Response("expired", { status: 401 });
    });
    try {
      const response = await call("windows-env/api/auth/websocket-ticket", {
        method: "POST",
        headers: { authorization: "Bearer caller" },
      });
      expect(response.status).toBe(200);
      expect(upstream.map((request) => request.headers.authorization ?? "renew")).toEqual([
        "Bearer host-token",
        "renew",
        "Bearer renewed-token",
      ]);
    } finally {
      await app.dispose();
    }
  });

  it("shares nothing once the host turns sharing off", async () => {
    const { app, call, upstream } = relayFixture(() => new Response("{}"), { sharing: false });
    try {
      expect(
        (await call("windows-env/api/x", { headers: { authorization: "Bearer caller" } })).status,
      ).toBe(404);
      expect((await call("windows-env/api/assets/payload.sig/a.png")).status).toBe(404);
      expect(upstream).toHaveLength(0);
    } finally {
      await app.dispose();
    }
  });

  it("treats the media channel as a socket, not a page to forward, and rejects unauthenticated dials", async () => {
    const { app, call, upstream } = relayFixture(() => new Response("{}", { status: 400 }));
    const upgrade = { connection: "Upgrade", upgrade: "websocket" };
    try {
      // A browser tab's video rides /ws/media with its own one-time ticket.
      expect((await call("windows-env/ws/media", { headers: upgrade })).status).toBe(401);
      // Forged tickets from unauthenticated callers are rejected before dialing upstream.
      expect(
        (await call("windows-env/ws?wsTicket=forged-ticket", { headers: upgrade })).status,
      ).toBe(401);
      expect(
        (
          await call("someone-else/ws/media?ticket=t", {
            headers: { ...upgrade, authorization: "Bearer caller" },
          })
        ).status,
      ).toBe(404);
      expect(upstream).toEqual([]);
    } finally {
      await app.dispose();
    }
  });

  effectIt.effect(
    "streams chunked responses without unbounded buffering once they exceed maxBytes",
    () =>
      Effect.gen(function* () {
        const small = yield* readBoundedRelayBody(
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])),
          16,
        );
        expect(small.kind).toBe("buffered");
        if (small.kind === "buffered") {
          expect(Array.from(small.bytes)).toEqual([1, 2, 3, 4, 5]);
        }

        const large = yield* readBoundedRelayBody(
          Stream.make(
            new Uint8Array(6).fill(1),
            new Uint8Array(6).fill(2),
            new Uint8Array(4).fill(3),
          ),
          10,
        );
        expect(large.kind).toBe("stream");
        if (large.kind === "stream") {
          const chunks = yield* Stream.runCollect(large.stream);
          const totalBytes = Array.from(chunks).reduce((sum, c) => sum + c.byteLength, 0);
          expect(totalBytes).toBe(16);
        }
      }),
  );

  it("isolates relay media dial authorization per authenticated client IP and rejects replayed tickets", () => {
    const now = 1_700_000_000_000;
    const env = "env-media-isolation-test";
    const legitClient = "10.0.0.10";
    const attackerClient = "10.0.0.99";

    // Unauthenticated client cannot dial before authenticating.
    expect(allowRelayMediaDial(env, attackerClient, "a".repeat(32), now)).toBe(false);

    // Authenticating legitClient activates media dials ONLY for legitClient.
    recordActiveRelayClient(env, legitClient, now);
    expect(allowRelayMediaDial(env, attackerClient, "b".repeat(32), now + 100)).toBe(false);
    // Short/forged tickets are rejected.
    expect(allowRelayMediaDial(env, legitClient, "short", now + 100)).toBe(false);

    // Fresh media ticket from legitClient succeeds once and cannot be replayed.
    const ticket = "c".repeat(32);
    expect(allowRelayMediaDial(env, legitClient, ticket, now + 100)).toBe(true);
    expect(allowRelayMediaDial(env, legitClient, ticket, now + 200)).toBe(false);
  });

  it("answers 404 for a machine the host does not share", async () => {
    const { app, call } = relayFixture(() => new Response("{}"));
    try {
      expect(
        (await call("someone-else/api/x", { headers: { authorization: "Bearer caller" } })).status,
      ).toBe(404);
    } finally {
      await app.dispose();
    }
  });

  it("blocks nested relay paths, detects hop loops, and rewrites artifact CSP using trusted forwarded origin", async () => {
    expect(parseRelayPath("/api/relay/env-a/api/relay/env-b/ws")).toBeNull();
    expect(parseRelayPath("/api/relay/env-a/api/relay")).toBeNull();
    expect(relayRequestHeaders({}, null)[RELAY_HOP_HEADER]).toBe("1");

    const { app, call, upstream } = relayFixture(() => {
      return new Response("<html></html>", {
        headers: {
          "content-type": "text/html",
          "content-security-policy": "default-src 'none'; img-src http://10.0.0.5:3773/api/assets/",
        },
      });
    });
    try {
      // Requests carrying x-solla-relay-hop are rejected immediately with 508 Loop Detected.
      const loopResp = await call(`${windows}/api/assets/tok/index.html`, {
        headers: { [RELAY_HOP_HEADER]: "1" },
      });
      expect(loopResp.status).toBe(508);
      expect(upstream).toHaveLength(0);

      // Behind a loopback reverse proxy, CSP assetRoot uses the public forwarded origin.
      const okResp = await call(`${windows}/api/assets/tok/index.html`, {
        headers: {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "studio.example.ts.net",
        },
      });
      expect(okResp.status).toBe(200);
      expect(upstream[0]?.headers[RELAY_HOP_HEADER]).toBe("1");
      expect(okResp.headers.get("content-security-policy")).toContain(
        `https://studio.example.ts.net/api/relay/${windows}/api/assets/`,
      );
    } finally {
      await app.dispose();
    }
  });
});

describe("RelayedEnvironments", () => {
  effectIt.effect("lists names only and keeps a renewal from overwriting a newer publish", () =>
    Effect.gen(function* () {
      const service = yield* RelayedEnvironments.make;
      const source = {
        environmentId: windows,
        label: "Windows",
        httpBaseUrl: "http://10.0.0.5:3773/",
        bearerToken: "first",
      };
      yield* service.publish([source]);
      expect(yield* service.list.pipe(Stream.take(1), Stream.runCollect)).toEqual([
        { environments: [{ environmentId: windows, label: "Windows" }] },
      ]);
      yield* service.publish([{ ...source, bearerToken: "published" }]);
      yield* service.renewToken(windows, "first", "renewed");
      const current = yield* service.get(windows);
      expect(current._tag === "Some" ? current.value.bearerToken : null).toBe("published");
    }).pipe(Effect.provide(ServerSettings.layerTest())),
  );
});
