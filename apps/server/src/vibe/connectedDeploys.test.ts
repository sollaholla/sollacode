import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  ProjectId,
  ThreadId,
  VIBE_MAX_RESTART_IMPACT_ENTRIES,
  VibeItemId,
  type VibeRestartImpactEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  HttpClient,
  type HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
} from "effect/unstable/http";

import { EnvironmentAuth, ServerAuthMissingCredentialError } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as RelayedEnvironments from "../relay/RelayedEnvironments.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  cleanConnectedRequest,
  CONNECTED_DEPLOY_MAX_REQUEST_BYTES,
  CONNECTED_DEPLOY_MAX_RESPONSE_BYTES,
  CONNECTED_DEPLOY_PATH,
  connectedEntries,
  ConnectedDeployRequest,
  connectedWaitId,
} from "./connectedDeploys.ts";
import { connectedDeployRouteLayer, makeVibeConnectedComputers } from "./connectedDeploysLive.ts";
import { VibeScheduler, type VibeSchedulerShape } from "./VibeScheduler.ts";

const studio = EnvironmentId.make("env-studio");
const request = {
  waitId: connectedWaitId(ProjectId.make("acme"), "2026-12-14T02:00:00.000Z"),
  projectTitle: "Acme",
  release: "v1.0.0",
  minutes: 30,
  until: "2026-12-14T02:30:00.000Z",
};
const entry: VibeRestartImpactEntry = {
  threadId: ThreadId.make("vibe-item:render:a"),
  role: "Builder",
  projectId: ProjectId.make("remote"),
  itemId: VibeItemId.make("render"),
  itemTitle: "Bake lighting",
  kind: "background-task",
  label: "Light bake",
  startedAt: "2026-12-14T01:00:00.000Z",
};
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectedDeployRequest));

/** This computer asking "Studio PC", which answers with `answer`. */
const asking = (
  answer: (upstream: HttpClientRequest.HttpClientRequest) => Effect.Effect<Response>,
  options?: { readonly sharing?: boolean },
) =>
  Effect.gen(function* () {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    const relays = yield* RelayedEnvironments.make.pipe(
      Effect.provide(
        ServerSettings.layerTest({ shareConnectedComputers: options?.sharing ?? true }),
      ),
    );
    yield* relays.publish([
      {
        environmentId: studio,
        label: "Studio PC",
        httpBaseUrl: "http://studio.test:3773/",
        bearerToken: "old-token",
      },
    ]);
    const service = yield* makeVibeConnectedComputers.pipe(
      Effect.provideService(RelayedEnvironments.RelayedEnvironments, relays),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((upstream) => {
          sent.push(upstream);
          return Effect.map(answer(upstream), (response) =>
            HttpClientResponse.fromWeb(upstream, response),
          );
        }),
      ),
      Effect.provide(
        Layer.mock(ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("env-mac"),
            label: "Studio Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
      ),
    );
    return { service, sent };
  });

const json = (body: unknown, status = 200) => Effect.succeed(Response.json(body, { status }));

describe("asking a connected computer about its Vibe work", () => {
  it.effect("sends the wait, names this computer and marks the answer with that computer", () =>
    Effect.gen(function* () {
      const { service, sent } = yield* asking(() => json({ entries: [entry] }));
      expect(yield* service.list).toEqual([{ environmentId: studio, label: "Studio PC" }]);
      expect(yield* service.check(studio, request)).toEqual({
        kind: "running",
        entries: [{ ...entry, environmentId: studio }],
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.method).toBe("POST");
      expect(sent[0]!.url).toBe(`http://studio.test:3773${CONNECTED_DEPLOY_PATH}`);
      expect(sent[0]!.headers.authorization).toBe("Bearer old-token");
      const body = sent[0]!.body;
      if (body._tag !== "Uint8Array") throw new Error("expected a JSON body");
      expect(decodeRequest(new TextDecoder().decode(body.body))).toEqual({
        ...request,
        computer: "Studio Mac",
      });
    }),
  );

  it.effect("renews an expired credential once", () =>
    Effect.gen(function* () {
      const { service, sent } = yield* asking((upstream) =>
        upstream.url.endsWith("/api/auth/renew")
          ? json({ credential: "new-token" })
          : upstream.headers.authorization === "Bearer new-token"
            ? json({ entries: [] })
            : json({}, 401),
      );
      expect(yield* service.check(studio, request)).toEqual({ kind: "running", entries: [] });
      expect(sent).toHaveLength(3);
      yield* service.check(studio, request);
      expect(sent, "the renewed credential is kept").toHaveLength(4);
    }),
  );

  for (const [name, answer, kind] of [
    ["a version without the route", () => json({}, 404), "unsupported"],
    ["a refused credential", () => json({}, 401), "unsupported"],
    ["a missing permission", () => json({}, 403), "unsupported"],
    ["a server error", () => json({}, 503), "offline"],
    [
      "a web page instead of an answer",
      () => Effect.succeed(new Response("<!doctype html>")),
      "unsupported",
    ],
    ["an unknown shape", () => json({ entries: [{ threadId: 1 }] }), "unsupported"],
    [
      "too many entries",
      () =>
        json({ entries: Array.from({ length: VIBE_MAX_RESTART_IMPACT_ENTRIES + 1 }, () => entry) }),
      "unsupported",
    ],
    [
      "an oversized answer",
      () => json({ entries: [], pad: "x".repeat(CONNECTED_DEPLOY_MAX_RESPONSE_BYTES) }),
      "unsupported",
    ],
    ["a dropped connection", () => Effect.die(new Error("socket closed")), "offline"],
  ] as const) {
    it.effect(`reads ${name} as ${kind}`, () =>
      Effect.gen(function* () {
        const { service } = yield* asking(answer);
        expect(yield* service.check(studio, request)).toEqual({ kind });
      }),
    );
  }

  it.effect("gives up on a computer that does not answer within seconds", () =>
    Effect.gen(function* () {
      const { service } = yield* asking(() => Effect.never);
      const fiber = yield* Effect.forkChild(service.check(studio, request));
      yield* TestClock.adjust("4 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({ kind: "offline" });
    }),
  );

  it.effect("asks nobody when the computer is not connected or sharing is off", () =>
    Effect.gen(function* () {
      const unknown = yield* asking(() => json({ entries: [] }));
      expect(yield* unknown.service.check(EnvironmentId.make("env-gone"), request)).toEqual({
        kind: "offline",
      });
      expect(unknown.sent).toHaveLength(0);
      const off = yield* asking(() => json({ entries: [] }), { sharing: false });
      expect(yield* off.service.list).toEqual([]);
      expect(yield* off.service.check(studio, request)).toEqual({ kind: "offline" });
      expect(off.sent).toHaveLength(0);
    }),
  );
});

describe("text and ids from another computer", () => {
  it("keeps entries to one line, real dates and bounded ids", () => {
    const [cleaned, ...rest] = connectedEntries({ environmentId: studio }, [
      {
        ...entry,
        itemTitle: `Bake\n\u202elighting ${"x".repeat(400)}`,
        label: "\n\t",
        startedAt: "yesterday",
        environmentId: EnvironmentId.make("env-someone-else"),
      },
      { ...entry, threadId: ThreadId.make("t".repeat(300)) },
    ]);
    expect(rest).toHaveLength(0);
    expect(cleaned!.itemTitle).toMatch(/^Bake lighting x+…$/u);
    expect(cleaned!.itemTitle).toHaveLength(160);
    expect(cleaned).toMatchObject({
      label: "Background task",
      startedAt: null,
      environmentId: studio,
    });
  });

  it("refuses a deadline that is not a date instead of reading it as now", () => {
    const sent = { ...request, computer: "Studio\nMac" };
    expect(cleanConnectedRequest(sent)).toMatchObject({
      computer: "Studio Mac",
      until: request.until,
    });
    expect(cleanConnectedRequest({ ...sent, until: null })?.until).toBeNull();
    expect(cleanConnectedRequest({ ...sent, until: "soon" })).toBeNull();
  });
});

describe("the route another computer asks", () => {
  type Post = (body: string, headers?: Record<string, string>) => Promise<Response>;
  const openRoute = (answer: VibeSchedulerShape["answerConnectedDeploy"]) => {
    const app = HttpRouter.toWebHandler(
      connectedDeployRouteLayer.pipe(
        HttpRouter.provideRequest(
          Layer.mergeAll(
            Layer.mock(VibeScheduler)({ answerConnectedDeploy: answer }),
            Layer.mock(EnvironmentAuth)({
              authenticateHttpRequest: ({ headers }) =>
                headers.authorization === undefined
                  ? Effect.fail(new ServerAuthMissingCredentialError())
                  : Effect.succeed({
                      sessionId: AuthSessionId.make("studio-mac"),
                      subject: "studio-mac",
                      method: "bearer-access-token",
                      scopes: headers.authorization.endsWith("read-only")
                        ? [AuthOrchestrationReadScope]
                        : [...AuthStandardClientScopes],
                    }),
            }),
          ),
        ),
      ),
      { disableLogger: true },
    );
    const post: Post = (body, headers = { authorization: "Bearer test" }) =>
      app.handler(
        new Request(`http://studio.test${CONNECTED_DEPLOY_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
      );
    return { post, dispose: () => app.dispose() };
  };
  const withRoute = async (
    answer: VibeSchedulerShape["answerConnectedDeploy"],
    use: (post: Post) => Promise<void>,
  ) => {
    const { post, dispose } = openRoute(answer);
    try {
      await use(post);
    } finally {
      await dispose();
    }
  };
  const body = JSON.stringify({ ...request, computer: "Studio Mac" });

  it("answers with this computer's work", async () => {
    const asked: Array<ConnectedDeployRequest> = [];
    await withRoute(
      (value) => Effect.sync(() => (asked.push(value), [entry])),
      async (post) => {
        const response = await post(body);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ entries: [entry] });
        expect(asked).toEqual([{ ...request, computer: "Studio Mac" }]);
      },
    );
  });

  it.effect("understands the question the other half of the link asks", () =>
    Effect.gen(function* () {
      const { post } = yield* Effect.acquireRelease(
        Effect.sync(() => openRoute(() => Effect.succeed([entry]))),
        ({ dispose }) => Effect.promise(dispose),
      );
      const { service } = yield* asking(({ body: sent, headers }) =>
        Effect.promise(() => {
          if (sent._tag !== "Uint8Array") throw new Error("expected a JSON body");
          // The client's own headers, so the route sees what it would really get.
          return post(new TextDecoder().decode(sent.body), {
            ...headers,
            "content-type": sent.contentType,
          });
        }),
      );
      expect(yield* service.check(studio, request)).toEqual({
        kind: "running",
        entries: [{ ...entry, environmentId: studio }],
      });
    }),
  );

  it("refuses strangers, read-only sessions and bad requests before reading any work", async () => {
    const answer = () => Effect.die(new Error("must not be asked"));
    await withRoute(answer, async (post) => {
      expect((await post(body, {})).status).toBe(401);
      expect((await post(body, { authorization: "Bearer read-only" })).status).toBe(403);
      for (const bad of [
        "{broken",
        "{}",
        JSON.stringify({ ...request, computer: "Studio Mac", until: "soon" }),
        JSON.stringify({ ...request, computer: "Studio Mac", waitId: "../../x" }),
        JSON.stringify({ ...request, computer: "Studio Mac", minutes: 100_000 }),
      ]) {
        expect((await post(bad)).status, bad).toBe(400);
      }
      expect(
        (await post(`{"pad":"${"x".repeat(CONNECTED_DEPLOY_MAX_REQUEST_BYTES)}"}`)).status,
      ).toBe(413);
    });
  });

  it("reports a failed read as a server error, so the other computer asks again", async () => {
    await withRoute(
      () => Effect.die(new Error("database is locked")),
      async (post) => {
        const response = await post(body);
        expect(response.status).toBe(500);
        expect(await response.text()).not.toContain("locked");
      },
    );
  });
});
