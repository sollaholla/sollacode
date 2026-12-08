import {
  AuthAdministrativeScopes,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
} from "effect/unstable/http";
import { it as effectIt } from "@effect/vitest";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { withSessionLifetime } from "../auth/sessionLifetime.ts";
import { httpCompressionLayer } from "../http.ts";
import { isMediaChannelUpgradeUrl } from "../http/boundedNodeHttpServer.ts";
import * as HttpResponseCompression from "../httpCompression/HttpResponseCompression.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RelayedEnvironments from "./RelayedEnvironments.ts";
import { attenuateRelayedSessionScopes } from "./relayHeaders.ts";
import {
  authorizeRelayPath,
  createRelayGuardState,
  createRelayMediaTicketObserver,
  makeRelayRouteLayer,
  parseRelayPath,
  pipeSockets,
  RELAY_HOP_HEADER,
  RELAY_SCOPES_HEADER,
  readBoundedRelayBody,
  relayBuffersForCompression,
  relayPathIsPublic,
  withRelayShareLifetime,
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
        {
          authorization: "Bearer caller",
          cookie: "session=caller",
          range: "bytes=0-9",
          [RELAY_SCOPES_HEADER]: "access:write",
        },
        "host-token",
      ),
    ).toEqual({
      authorization: "Bearer host-token",
      range: "bytes=0-9",
      [RELAY_HOP_HEADER]: "1",
      [RELAY_SCOPES_HEADER]: AuthStandardClientScopes.join(","),
    });
    expect(relayRequestHeaders({ authorization: "Bearer caller" }, null)).toEqual({
      [RELAY_HOP_HEADER]: "1",
    });
  });

  it("attenuates relayed session scopes monotonically and fails closed when header is absent", () => {
    expect(attenuateRelayedSessionScopes({}, [...AuthAdministrativeScopes])).toEqual(
      AuthAdministrativeScopes,
    );
    expect(
      attenuateRelayedSessionScopes({ [RELAY_HOP_HEADER]: "1" }, [...AuthAdministrativeScopes]),
    ).toEqual(AuthStandardClientScopes);
    expect(
      attenuateRelayedSessionScopes(
        { [RELAY_HOP_HEADER]: "1", [RELAY_SCOPES_HEADER]: AuthStandardClientScopes.join(",") },
        [...AuthAdministrativeScopes],
      ),
    ).toEqual(AuthStandardClientScopes);
    // Cannot widen a standard session even if header asks for admin scopes.
    expect(
      attenuateRelayedSessionScopes(
        { [RELAY_HOP_HEADER]: "1", [RELAY_SCOPES_HEADER]: AuthAdministrativeScopes.join(",") },
        [...AuthStandardClientScopes],
      ),
    ).toEqual(AuthStandardClientScopes);
  });

  it("blocks Spark session minting, device mutation, and sign-out paths over relay even for admin callers", () => {
    for (const path of [
      "/api/spark/web-session",
      "/api/spark/web-session/",
      "/api/SPARK/web-session",
      "/api/%73park/web-session",
      "/api/spark/sign-out",
      "/api/spark/sign-out/",
      "/api/spark/SIGN-OUT",
      "/api/spark/device",
      "/api/spark/device/remove",
      "/api/AUTH/renew",
      "/api/%61uth/renew",
      "/OAUTH/token",
      "/%6fauth/token",
      "/api/RELAY/other-env/api/orchestration/shell",
      "/api/%72elay/other-env/api/orchestration/shell",
    ]) {
      expect(authorizeRelayPath(path, "POST", [...AuthAdministrativeScopes]), path).toEqual({
        ok: false,
        kind: "forbidden",
      });
      expect(authorizeRelayPath(path, "POST", [...AuthStandardClientScopes]), path).toEqual({
        ok: false,
        kind: "forbidden",
      });
    }
    expect(authorizeRelayPath("/api/spark/home", "GET", [...AuthStandardClientScopes])).toEqual({
      ok: true,
    });
    expect(parseRelayPath("/API/RELAY/windows-env/api/orchestration/shell")).toEqual({
      environmentId: "windows-env",
      path: "/api/orchestration/shell",
    });
    expect(relayPathIsPublic("/.WELL-KNOWN/t3/environment", "GET")).toBe(true);
    expect(isMediaChannelUpgradeUrl("/WS/MEDIA?token=1")).toBe(true);
    expect(isMediaChannelUpgradeUrl("/ws/%6dedia?token=1")).toBe(true);
    expect(isMediaChannelUpgradeUrl("/api/relay/windows-env/%77s/MEDIA")).toBe(true);
    expect(isMediaChannelUpgradeUrl("/api/relay/windows-env/ws")).toBe(false);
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
            : authorization.endsWith("admin")
              ? [...AuthAdministrativeScopes]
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

  it("renews a lapsed host credential once, drains the discarded 401 stream, and retries", async () => {
    let discarded401Drained = false;
    const { app, call, upstream } = relayFixture((request) => {
      if (request.url.endsWith("/api/auth/renew")) {
        return new Response(JSON.stringify({ credential: "renewed-token" }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (request.headers.authorization === "Bearer renewed-token") {
        return new Response("{}", { headers: { "content-type": "application/json" } });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("expired"));
          controller.close();
          discarded401Drained = true;
        },
        pull() {
          discarded401Drained = true;
        },
      });
      // Track actual read completion rather than enqueue alone.
      discarded401Drained = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!discarded401Drained) {
            discarded401Drained = true;
            controller.enqueue(new TextEncoder().encode("expired"));
            controller.close();
          }
        },
      });
      void stream;
      return new Response(body, { status: 401 });
    });
    try {
      const response = await call("windows-env/api/auth/websocket-ticket", {
        method: "POST",
        headers: { authorization: "Bearer caller" },
      });
      expect(response.status).toBe(200);
      expect(discarded401Drained).toBe(true);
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

  it("binds relayed WS and media tickets strictly 1-to-1 per owning session, isolates shared NAT peers, rejects replay/cross-session hijack, and evicts on revokeSession", () => {
    const guard = createRelayGuardState();
    const otherGuard = createRelayGuardState();
    const now = 1_700_000_000_000;
    const env = "env-media-isolation-test";
    const sessionA = AuthSessionId.make("relay-session-a");
    const sessionB = AuthSessionId.make("relay-session-b");

    // Arbitrary unrecorded tickets are always rejected with zero shared NAT quota side effects.
    for (let i = 0; i < 30; i += 1) {
      expect(guard.consumeIssuedMediaTicket(env, `unrecorded-ticket-${i}-padding`, now)).toBeNull();
    }

    // Observe RPC ticket issuance independently on Session A's and Session B's /ws pipes.
    const observerA = createRelayMediaTicketObserver({
      environmentId: env,
      sessionId: sessionA,
      guardState: guard,
      now: () => now,
    });
    const observerB = createRelayMediaTicketObserver({
      environmentId: env,
      sessionId: sessionB,
      guardState: guard,
      now: () => now,
    });

    const ticketA = "a".repeat(32);
    const ticketB = "b".repeat(32);
    const spoofedTicket = "s".repeat(32);

    // Spoofed ticket JSON inside an unrelated upstream message is ignored (no matching Request id).
    observerA.onUpstreamMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: "unrequested-99",
        exit: { _tag: "Success", value: { ticket: spoofedTicket, expiresInMs: 30_000 } },
      }),
    );
    expect(guard.consumeIssuedMediaTicket(env, spoofedTicket, now + 10)).toBeNull();

    // Session A requests preview.mediaTicket; Session B requests remoteControl.mediaTicket.
    observerA.onClientMessage(
      JSON.stringify({ _tag: "Request", id: "req-a", tag: "preview.mediaTicket", payload: {} }),
    );
    observerB.onClientMessage(
      JSON.stringify({
        _tag: "Request",
        id: "req-b",
        tag: "remoteControl.mediaTicket",
        payload: {},
      }),
    );
    observerA.onUpstreamMessage(
      new TextEncoder().encode(
        JSON.stringify([
          {
            _tag: "Exit",
            requestId: "req-a",
            exit: { _tag: "Success", value: { ticket: ticketA, expiresInMs: 30_000 } },
          },
        ]),
      ),
    );
    observerB.onUpstreamMessage(
      JSON.stringify({
        _tag: "Exit",
        requestId: "req-b",
        exit: { _tag: "Success", value: { ticket: ticketB, expiresInMs: 30_000 } },
      }),
    );

    // Distinct guard instances remain isolated.
    expect(otherGuard.consumeIssuedMediaTicket(env, ticketA, now + 100)).toBeNull();

    // Session B cannot redeem Session A's ticket even with a valid Session B cookie/Bearer,
    // and the failed hijack attempt must NOT consume Session A's ticket.
    expect(guard.verifyMediaTicketForSession(env, ticketA, sessionB, now + 100)).toBe(false);

    // Issued WS tickets are also bound strictly to their owning session: Session B
    // cannot redeem Session A's WS ticket even with Session B's valid cookie/Bearer,
    // and the failed attempt must NOT consume Session A's ticket.
    guard.recordIssuedWsTicket(env, "ws-ticket-a", now + 100, sessionA);
    guard.recordIssuedWsTicket(env, "ws-ticket-b", now + 100, sessionB);
    expect(guard.verifyWsTicketForSession(env, "ws-ticket-a", sessionB, now + 110)).toBe(false);
    expect(guard.verifyWsTicketForSession(env, "ws-ticket-a", sessionA, now + 115)).toBe(true);
    // Single-use: already consumed by Session A's authenticated upgrade.
    expect(guard.consumeIssuedWsTicket(env, "ws-ticket-a", now + 120)).toBeNull();
    // Fail-closed: unknown/unrecorded tickets are rejected even for authenticated sessions.
    expect(guard.verifyWsTicketForSession(env, "unknown-ws-ticket", sessionA, now + 120)).toBe(
      false,
    );
    expect(guard.verifyMediaTicketForSession(env, "u".repeat(32), sessionA, now + 120)).toBe(false);
    // Per-session cap isolation: Session B flooding tickets evicts only Session B's
    // oldest tickets and cannot evict Session A's issued ticket.
    guard.recordIssuedWsTicket(env, "ws-ticket-a", now + 125, sessionA);
    for (let i = 0; i < 80; i += 1) {
      guard.recordIssuedWsTicket(env, `flood-b-${i}`, now + 126, sessionB);
    }
    expect(guard.verifyWsTicketForSession(env, "ws-ticket-a", sessionA, now + 130)).toBe(true);
    // Session B's earliest ticket ("ws-ticket-b") was evicted by its own per-session cap,
    // while Session B's newest flood ticket remains valid.
    expect(guard.consumeIssuedWsTicket(env, "ws-ticket-b", now + 131)).toBeNull();
    expect(guard.verifyWsTicketForSession(env, "flood-b-79", sessionB, now + 132)).toBe(true);
    // Re-issue fresh tickets for revocation test below.
    guard.recordIssuedWsTicket(env, "ws-ticket-a", now + 135, sessionA);
    guard.recordIssuedWsTicket(env, "ws-ticket-b", now + 135, sessionB);

    // Revoking Session A evicts ONLY Session A's WS & media tickets; Session B stays intact.
    guard.revokeSession(sessionA);
    expect(guard.consumeIssuedWsTicket(env, "ws-ticket-a", now + 200)).toBeNull();
    expect(guard.consumeIssuedMediaTicket(env, ticketA, now + 200)).toBeNull();

    // Session B's tickets still resolve strictly to sessionB, single-use only.
    expect(guard.consumeIssuedWsTicket(env, "ws-ticket-b", now + 200)).toBe(sessionB);
    expect(guard.consumeIssuedWsTicket(env, "ws-ticket-b", now + 210)).toBeNull();
    expect(guard.consumeIssuedMediaTicket(env, ticketB, now + 200)).toBe(sessionB);
    expect(guard.consumeIssuedMediaTicket(env, ticketB, now + 210)).toBeNull();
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

  it("blocks nested relay paths, double-slash normalization bypasses, detects hop loops, and rewrites artifact CSP using trusted forwarded origin", async () => {
    expect(parseRelayPath("/api/relay/env-a/api/relay/env-b/ws")).toBeNull();
    expect(parseRelayPath("/api/relay/env-a/api/relay")).toBeNull();
    expect(parseRelayPath("/api/relay/env-a//api/auth/pairing-token")).toBeNull();
    expect(parseRelayPath("/api/relay/env-a//api/relay/env-b/api/x")).toBeNull();
    expect(parseRelayPath("/api/relay/env-a//oauth/token")).toBeNull();
    expect(
      authorizeRelayPath("//api/auth/pairing-token", "POST", AuthStandardClientScopes).ok,
    ).toBe(false);
    expect(authorizeRelayPath("//oauth/token", "POST", AuthStandardClientScopes).ok).toBe(false);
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

  it("blocks standard callers from relayed admin auth routes and forwards attenuated scopes on websocket-ticket", async () => {
    const { app, call, upstream } = relayFixture(
      () =>
        new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        }),
    );
    try {
      const blockedForStandard: ReadonlyArray<readonly [string, string]> = [
        ["GET", "windows-env/api/auth/clients"],
        ["GET", "windows-env/api/auth/pairing-links"],
        ["POST", "windows-env/api/auth/pairing-token"],
        ["POST", "windows-env/api/auth/pairing-links/revoke"],
        ["POST", "windows-env/api/auth/clients/revoke"],
        ["POST", "windows-env/api/auth/clients/revoke-others"],
        ["POST", "windows-env/api/auth/renew"],
        ["POST", "windows-env/api/auth/browser-session"],
        ["POST", "windows-env/oauth/token"],
      ];
      for (const [method, path] of blockedForStandard) {
        const res = await call(path, {
          method,
          headers: {
            authorization: "Bearer caller",
            [RELAY_SCOPES_HEADER]: AuthAdministrativeScopes.join(","),
          },
        });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
      expect(upstream).toHaveLength(0);

      // Standard caller's websocket-ticket request carries only standard scopes (spoofed header stripped).
      const ticketRes = await call("windows-env/api/auth/websocket-ticket", {
        method: "POST",
        headers: {
          authorization: "Bearer caller",
          [RELAY_SCOPES_HEADER]: AuthAdministrativeScopes.join(","),
        },
      });
      expect(ticketRes.status).toBe(200);
      expect(upstream[0]?.headers[RELAY_SCOPES_HEADER]).toBe(AuthStandardClientScopes.join(","));

      // Admin caller can reach admin access-management routes, but token-minting routes stay blocked.
      const adminClients = await call("windows-env/api/auth/clients", {
        method: "GET",
        headers: { authorization: "Bearer caller-admin" },
      });
      expect(adminClients.status).toBe(200);
      expect(upstream[1]?.headers[RELAY_SCOPES_HEADER]).toBe(AuthAdministrativeScopes.join(","));

      const adminRenew = await call("windows-env/api/auth/renew", {
        method: "POST",
        headers: { authorization: "Bearer caller-admin" },
      });
      expect(adminRenew.status).toBe(403);
    } finally {
      await app.dispose();
    }
  });

  it("forwards HTTP 205 Reset Content as an empty null-body response", async () => {
    const { app, call } = relayFixture(() => new Response(null, { status: 205 }));
    try {
      const response = await call(`${windows}/api/assets/tok/reset`, {
        headers: { authorization: "Bearer caller" },
      });
      expect(response.status).toBe(205);
      expect(await response.text()).toBe("");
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

describe("relayed media upgrade bounds and byte-bounded pipeSockets", () => {
  it("routes both direct and relayed /ws/media upgrades to the 4 MiB media WebSocket cap", () => {
    expect(isMediaChannelUpgradeUrl("/ws/media?ticket=abc")).toBe(true);
    expect(isMediaChannelUpgradeUrl(`/api/relay/${windows}/ws/media?ticket=abc`)).toBe(true);
    expect(isMediaChannelUpgradeUrl("/ws?wsTicket=abc")).toBe(false);
    expect(isMediaChannelUpgradeUrl(`/api/relay/${windows}/ws?wsTicket=abc`)).toBe(false);
  });

  effectIt.effect("closes pipeSockets when a stalled peer exceeds the byte queue budget", () =>
    Effect.gen(function* () {
      const writtenToRight: Array<string | Uint8Array> = [];
      let framesAccepted = 0;

      const left = {
        writer: Effect.succeed(() => Effect.void),
        runRaw: <E>(handler: (data: string | Uint8Array) => Effect.Effect<void, E>) =>
          Effect.gen(function* () {
            for (let i = 0; i < 4; i += 1) {
              yield* handler(new Uint8Array(64));
              framesAccepted += 1;
            }
          }),
      } as never;

      const right = {
        writer: Effect.succeed((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            writtenToRight.push(chunk);
          }).pipe(Effect.andThen(Effect.never)),
        ),
        runRaw: () => Effect.never,
      } as never;

      yield* pipeSockets(left, right, { queueCapacity: 16, maxQueuedBytes: 128 });
      // At most 2 frames (128 bytes) can be accepted before the 3rd trips the byte cap.
      expect(framesAccepted).toBeLessThanOrEqual(2);
    }),
  );

  effectIt.effect(
    "terminates pipeSockets immediately when a peer writer fails instead of wedging on a dead drain fiber",
    () =>
      Effect.gen(function* () {
        class SocketWriteFailedError extends Data.TaggedError("SocketWriteFailedError") {}
        let writeAttempts = 0;

        const left = {
          writer: Effect.succeed(() => Effect.void),
          runRaw: <E>(handler: (data: string | Uint8Array) => Effect.Effect<void, E>) =>
            handler("first-frame").pipe(Effect.andThen(Effect.never)),
        } as never;

        const right = {
          writer: Effect.succeed(() => {
            writeAttempts += 1;
            return Effect.fail(new SocketWriteFailedError());
          }),
          runRaw: () => Effect.never,
        } as never;

        yield* pipeSockets(left, right, { queueCapacity: 16, maxQueuedBytes: 1024 });
        expect(writeAttempts).toBe(1);
      }),
  );

  effectIt.effect(
    "rejects relayed WebSocket upgrades when an untrusted peer spoofs X-Forwarded-Proto: https to match an https Origin",
    () =>
      Effect.gen(function* () {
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
        ).pipe(Layer.provide(ServerSettings.layerTest({ shareConnectedComputers: true })));

        const dependencies = Layer.mergeAll(
          relays,
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: () => Effect.fail(new ServerAuthMissingCredentialError()),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unused")),
          ),
        );

        const webRequest = new Request(
          `http://192.0.2.10:3773/api/relay/${windows}/ws?wsTicket=test-ticket`,
          {
            method: "GET",
            headers: {
              host: "192.0.2.10:3773",
              upgrade: "websocket",
              origin: "https://192.0.2.10:3773",
              "x-forwarded-proto": "https",
            },
          },
        );
        const base = HttpServerRequest.fromWeb(webRequest);
        const headers = base.headers;
        const untrustedRequest = Object.create(base, {
          headers: { value: headers, enumerable: true },
          method: { value: "GET", enumerable: true },
          originalUrl: {
            value: `/api/relay/${windows}/ws?wsTicket=test-ticket`,
            enumerable: true,
          },
          remoteAddress: { value: Option.some("192.0.2.55"), enumerable: true },
          source: {
            value: { socket: { encrypted: false, remoteAddress: "192.0.2.55" } },
            enumerable: true,
          },
        }) as HttpServerRequest.HttpServerRequest;

        const httpEffect = yield* HttpRouter.toHttpEffect(relayRouteLayer);
        const response = yield* httpEffect.pipe(
          Effect.provide(dependencies),
          Effect.provideService(HttpServerRequest.HttpServerRequest, untrustedRequest),
        );
        expect(response.status).toBe(403);
      }),
  );

  effectIt.effect(
    "rejects relayed /ws and /ws/media upgrades when the owning session was revoked and interrupts active pipes on revocation",
    () =>
      Effect.gen(function* () {
        const changesPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const revokedSessionId = AuthSessionId.make("relay-revoked-session");
        const activeSessionIds = new Set<AuthSessionId>([revokedSessionId]);
        const guard = createRelayGuardState();
        const now = yield* Clock.currentTimeMillis;
        guard.recordIssuedWsTicket(windows, "ws-ticket-revoked", now, revokedSessionId);
        guard.recordIssuedMediaTicket(windows, "m".repeat(32), now, revokedSessionId);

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
        ).pipe(Layer.provide(ServerSettings.layerTest({ shareConnectedComputers: true })));

        const sessionStoreLayer = Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          streamChanges: Stream.fromPubSub(changesPubSub),
          subscribeChanges: PubSub.subscribe(changesPubSub),
          listActive: () =>
            Effect.sync(() =>
              [...activeSessionIds].map((sessionId) => ({
                sessionId,
                subject: "phone",
                method: "bearer-access-token" as const,
                scopes: [...AuthStandardClientScopes],
                client: { label: "Phone", deviceType: "mobile" as const },
                issuedAt: "2026-01-01T00:00:00.000Z" as never,
                expiresAt: "2027-01-01T00:00:00.000Z" as never,
                lastConnectedAt: null,
                connected: false,
                current: false,
              })),
            ),
        });

        const dependencies = Layer.mergeAll(
          relays,
          sessionStoreLayer,
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: () => Effect.fail(new ServerAuthMissingCredentialError()),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unused")),
          ),
        );

        const makeUpgradeReq = (pathWithQuery: string) => {
          const base = HttpServerRequest.fromWeb(
            new Request(`http://127.0.0.1:3773${pathWithQuery}`, {
              method: "GET",
              headers: { host: "127.0.0.1:3773", upgrade: "websocket" },
            }),
          );
          return Object.create(base, {
            headers: { value: base.headers, enumerable: true },
            method: { value: "GET", enumerable: true },
            originalUrl: { value: pathWithQuery, enumerable: true },
            remoteAddress: { value: Option.some("127.0.0.1"), enumerable: true },
            source: {
              value: { socket: { encrypted: false, remoteAddress: "127.0.0.1" } },
              enumerable: true,
            },
          }) as HttpServerRequest.HttpServerRequest;
        };

        // Revoking the session removes it from activeSessions and evicts relay guard state.
        activeSessionIds.delete(revokedSessionId);
        yield* PubSub.publish(changesPubSub, {
          type: "clientRemoved",
          sessionId: revokedSessionId,
        });

        const routeLayer = makeRelayRouteLayer(guard);
        const httpEffect = yield* HttpRouter.toHttpEffect(routeLayer).pipe(
          Effect.provide(sessionStoreLayer),
        );

        const wsRes = yield* httpEffect.pipe(
          Effect.provide(dependencies),
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeUpgradeReq(`/api/relay/${windows}/WS?wsTicket=ws-ticket-revoked`),
          ),
        );
        expect(wsRes.status).toBe(401);

        const mediaRes = yield* httpEffect.pipe(
          Effect.provide(dependencies),
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeUpgradeReq(`/api/relay/${windows}/ws/MEDIA?ticket=${"m".repeat(32)}`),
          ),
        );
        expect(mediaRes.status).toBe(401);

        // Active socket lifetime terminates immediately when clientRemoved fires.
        const liveChanges = yield* PubSub.subscribe(changesPubSub);
        const liveSessionId = AuthSessionId.make("relay-live-session");
        let pipeCleanedUp = false;
        const exit = yield* Effect.exit(
          withSessionLifetime(
            liveSessionId,
            liveChanges,
            Effect.ensuring(
              PubSub.publish(changesPubSub, {
                type: "clientRemoved",
                sessionId: liveSessionId,
              }).pipe(Effect.andThen(Effect.never)),
              Effect.sync(() => {
                pipeCleanedUp = true;
              }),
            ),
          ),
        );
        expect(exit._tag).toBe("Failure");
        expect(pipeCleanedUp).toBe(true);
      }),
  );

  effectIt.effect(
    "terminates pipeSockets immediately when a single frame exceeds maxMessageBytes",
    () =>
      Effect.gen(function* () {
        const forwarded: Array<string | Uint8Array> = [];
        const left = {
          writer: Effect.succeed(() => Effect.void),
          runRaw: <E>(handler: (data: string | Uint8Array) => Effect.Effect<void, E>) =>
            Effect.gen(function* () {
              yield* handler(new Uint8Array(64));
              yield* handler(new Uint8Array(256));
            }),
        } as never;
        const right = {
          writer: Effect.succeed((chunk: string | Uint8Array) =>
            Effect.sync(() => {
              forwarded.push(chunk);
            }),
          ),
          runRaw: () => Effect.never,
        } as never;

        yield* pipeSockets(left, right, {
          queueCapacity: 16,
          maxQueuedBytes: 1024,
          maxMessageBytes: 128,
        });
        expect(forwarded.length).toBeLessThanOrEqual(1);
      }),
  );

  effectIt.effect(
    "interrupts open relayed HTTP streaming responses immediately when the caller session is revoked while leaving other sessions intact",
    () =>
      Effect.gen(function* () {
        const changesPubSub = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
        const sessionA = AuthSessionId.make("relay-stream-session-a");
        const sessionB = AuthSessionId.make("relay-stream-session-b");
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
        ).pipe(Layer.provide(ServerSettings.layerTest({ shareConnectedComputers: true })));

        const dependencies = Layer.mergeAll(
          relays,
          Layer.mock(SessionStore.SessionStore)({
            cookieName: "t3_session",
            streamChanges: Stream.fromPubSub(changesPubSub),
            subscribeChanges: PubSub.subscribe(changesPubSub),
          }),
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: (request) => {
              const auth = request.headers.authorization;
              if (auth === "Bearer caller-a") {
                return Effect.succeed({
                  sessionId: sessionA,
                  subject: "phone-a",
                  method: "bearer-access-token" as const,
                  scopes: [...AuthStandardClientScopes],
                });
              }
              if (auth === "Bearer caller-b") {
                return Effect.succeed({
                  sessionId: sessionB,
                  subject: "phone-b",
                  method: "bearer-access-token" as const,
                  scopes: [...AuthStandardClientScopes],
                });
              }
              return Effect.fail(new ServerAuthMissingCredentialError());
            },
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const encoder = new TextEncoder();
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encoder.encode('{"event":"connected"}\n'));
                },
              });
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(stream, {
                    status: 200,
                    headers: { "content-type": "application/x-ndjson" },
                  }),
                ),
              );
            }),
          ),
        );

        const app = HttpRouter.toWebHandler(
          makeRelayRouteLayer(createRelayGuardState()).pipe(
            Layer.provide(dependencies),
            HttpRouter.provideRequest(dependencies),
          ),
          { disableLogger: true },
        );

        yield* Effect.ensuring(
          Effect.gen(function* () {
            const [resA, resB] = yield* Effect.promise(() =>
              Promise.all([
                app.handler(
                  new Request(`http://studio.test/api/relay/${windows}/api/spark/stream`, {
                    headers: { authorization: "Bearer caller-a" },
                  }),
                ),
                app.handler(
                  new Request(`http://studio.test/api/relay/${windows}/api/spark/stream`, {
                    headers: { authorization: "Bearer caller-b" },
                  }),
                ),
              ]),
            );
            expect(resA.status).toBe(200);
            expect(resB.status).toBe(200);

            const readerA = resA.body!.getReader();
            const readerB = resB.body!.getReader();
            const firstA = yield* Effect.promise(() => readerA.read());
            const firstB = yield* Effect.promise(() => readerB.read());
            expect(firstA.done).toBe(false);
            expect(firstB.done).toBe(false);

            // Revoke Session A -> Stream A must terminate immediately.
            yield* PubSub.publish(changesPubSub, { type: "clientRemoved", sessionId: sessionA });
            const endA = yield* Effect.promise(() => readerA.read());
            expect(endA.done).toBe(true);

            // Revoke Session B afterwards -> Stream B closes cleanly too.
            yield* PubSub.publish(changesPubSub, { type: "clientRemoved", sessionId: sessionB });
            const endB = yield* Effect.promise(() => readerB.read());
            expect(endB.done).toBe(true);
          }),
          Effect.promise(() => app.dispose()),
        );
      }),
  );

  effectIt.effect(
    "rejects cross-session relayed /ws upgrade when caller presents Session B bearer with Session A's wsTicket",
    () =>
      Effect.gen(function* () {
        const sessionA = AuthSessionId.make("relay-ws-owner-a");
        const sessionB = AuthSessionId.make("relay-ws-hijacker-b");
        const guard = createRelayGuardState();
        const now = yield* Clock.currentTimeMillis;
        guard.recordIssuedWsTicket(windows, "ws-ticket-owned-by-a", now, sessionA);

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
        ).pipe(Layer.provide(ServerSettings.layerTest({ shareConnectedComputers: true })));

        const dependencies = Layer.mergeAll(
          relays,
          Layer.mock(EnvironmentAuth)({
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: sessionB,
                subject: "phone-b",
                method: "bearer-access-token" as const,
                scopes: [...AuthStandardClientScopes],
              }),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unused")),
          ),
        );

        const httpEffect = yield* HttpRouter.toHttpEffect(makeRelayRouteLayer(guard));
        const upgradeReq = HttpServerRequest.fromWeb(
          new Request(
            `http://127.0.0.1:3773/api/relay/${windows}/ws?wsTicket=ws-ticket-owned-by-a`,
            {
              method: "GET",
              headers: {
                host: "127.0.0.1:3773",
                upgrade: "websocket",
                authorization: "Bearer caller-b",
              },
            },
          ),
        );
        const res = yield* httpEffect.pipe(
          Effect.provide(dependencies),
          Effect.provideService(HttpServerRequest.HttpServerRequest, upgradeReq),
        );
        expect(res.status).toBe(401);
        // Session A's ticket must remain intact for Session A.
        expect(guard.consumeIssuedWsTicket(windows, "ws-ticket-owned-by-a", now + 50)).toBe(
          sessionA,
        );
      }),
  );

  effectIt.effect(
    "tears down active relayed pipes and revokes tickets when shareConnectedComputers turns off or a machine is unshared",
    () =>
      Effect.gen(function* () {
        const windows = EnvironmentId.make("env-windows");
        const linux = EnvironmentId.make("env-linux");
        const sessionA = AuthSessionId.make("session-a");
        const guard = createRelayGuardState();
        const now = 10_000;

        guard.recordIssuedWsTicket(windows, "ws-win", now, sessionA);
        guard.recordIssuedMediaTicket(windows, "media-win", now, sessionA);
        guard.recordIssuedWsTicket(linux, "ws-lin", now, sessionA);

        guard.revokeEnvironment(windows);
        expect(guard.consumeIssuedWsTicket(windows, "ws-win", now + 10)).toBeNull();
        expect(guard.consumeIssuedMediaTicket(windows, "media-win", now + 10)).toBeNull();
        expect(guard.consumeIssuedWsTicket(linux, "ws-lin", now + 10)).toBe(sessionA);

        const settingsLayer = ServerSettings.layerTest({ shareConnectedComputers: true });
        yield* Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const relays = yield* RelayedEnvironments.make;
          yield* relays.publish([
            {
              environmentId: windows,
              label: "Windows",
              httpBaseUrl: "http://10.0.0.5:3773/",
              bearerToken: "tok",
            },
          ]);

          let cleanedUp = false;
          const activePipe = Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                cleanedUp = true;
              }),
            ),
          );

          const fiber = yield* withRelayShareLifetime(windows, relays.list, activePipe).pipe(
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          expect(cleanedUp).toBe(false);

          yield* settings.updateSettings({ shareConnectedComputers: false });
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit)).toBe(true);
          expect(cleanedUp).toBe(true);

          yield* settings.updateSettings({ shareConnectedComputers: true });
          let unsharedCleanedUp = false;
          const secondPipe = Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                unsharedCleanedUp = true;
              }),
            ),
          );
          const secondFiber = yield* withRelayShareLifetime(windows, relays.list, secondPipe).pipe(
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          expect(unsharedCleanedUp).toBe(false);

          yield* relays.publish([]);
          const secondExit = yield* Fiber.await(secondFiber);
          expect(Exit.isFailure(secondExit)).toBe(true);
          expect(unsharedCleanedUp).toBe(true);
        }).pipe(Effect.provide(settingsLayer));
      }),
  );
});
