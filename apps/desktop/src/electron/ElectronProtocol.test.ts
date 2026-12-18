import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Exercise the real local socket path on an ephemeral port.
import * as NodeHttp from "node:http";
import { beforeEach, vi } from "vite-plus/test";

const { appOnMock, appOffMock, fromPartitionMock, handleMock, netFetchMock, unhandleMock } =
  vi.hoisted(() => ({
    appOnMock: vi.fn(),
    appOffMock: vi.fn(),
    fromPartitionMock: vi.fn(),
    handleMock: vi.fn(),
    netFetchMock: vi.fn(),
    unhandleMock: vi.fn(),
  }));
const httpsRequestMock = vi.hoisted(() =>
  vi.fn<
    (
      url: URL,
      options: NodeHttp.RequestOptions,
      onResponse: (response: NodeHttp.IncomingMessage) => void,
    ) => NodeHttp.ClientRequest
  >(),
);

vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  request: httpsRequestMock,
}));
vi.mock("electron", () => ({
  app: { on: appOnMock, off: appOffMock },
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
  session: { fromPartition: fromPartitionMock },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

describe("ElectronProtocol", () => {
  beforeEach(() => {
    appOnMock.mockReset();
    appOffMock.mockReset();
    fromPartitionMock.mockReset();
    handleMock.mockReset();
    httpsRequestMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect("proxies the stable renderer origin to the current app server", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(new Response("ok"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code-dev",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3774/"),
          });
          assert.isDefined(handler);

          const response = yield* Effect.promise(() =>
            handler!(
              new Request("t3code-dev://app/api/health?verbose=1", {
                headers: {
                  accept: "application/json",
                  origin: "t3code-dev://app",
                  referer: "t3code-dev://app/",
                  "sec-fetch-site": "same-origin",
                },
              }),
            ),
          );
          assert.equal(yield* Effect.promise(() => response.text()), "ok");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' t3code-dev: 'wasm-unsafe-eval'",
          );
          assert.notInclude(
            response.headers.get("content-security-policy") ?? "",
            "script-src 'self' t3code-dev: 'unsafe-inline'",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "object-src 'none'",
          );
          assert.include(response.headers.get("content-security-policy") ?? "", "base-uri 'none'");
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "connect-src 'self' http: https: ws: wss:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "img-src 'self' t3code-dev: blob: data: http: https:",
          );
          assert.include(
            response.headers.get("content-security-policy") ?? "",
            "font-src 'self' t3code-dev: data:",
          );
        }),
      );

      assert.deepEqual(
        handleMock.mock.calls.map((call) => call[0]),
        ["t3code-dev"],
      );
      assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/api/health?verbose=1");
      const forwardedHeaders = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
      assert.equal(forwardedHeaders.get("accept"), "application/json");
      assert.isNull(forwardedHeaders.get("origin"));
      assert.isNull(forwardedHeaders.get("referer"));
      assert.isNull(forwardedHeaders.get("sec-fetch-site"));
      assert.deepEqual(unhandleMock.mock.calls, [["t3code-dev"]]);
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("rejects custom protocol requests for another host", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });

      const response = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          return yield* Effect.promise(() => handler!(new Request("t3code://other/")));
        }),
      );

      assert.equal(response.status, 404);
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("loads signed remote assets through Electron without renderer network policy", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValue(
        new Response("image-bytes", {
          headers: { "content-type": "image/png" },
        }),
      );

      const response = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          const target = encodeURIComponent(
            "http://192.0.2.10:3773/api/assets/signed-token/check_knuckle.png",
          );
          return yield* Effect.promise(() =>
            handler!(
              new Request(
                `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${target}&solla_revision=assistant-message-42`,
                {
                  headers: {
                    accept: "image/avif,image/webp,image/*",
                    authorization: "Bearer must-not-leak",
                    cookie: "session=must-not-leak",
                  },
                },
              ),
            ),
          );
        }),
      );

      assert.equal(yield* Effect.promise(() => response.text()), "image-bytes");
      assert.equal(
        netFetchMock.mock.calls[0]?.[0],
        "http://192.0.2.10:3773/api/assets/signed-token/check_knuckle.png",
      );
      const init = netFetchMock.mock.calls[0]?.[1];
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("accept"), "image/avif,image/webp,image/*");
      assert.isNull(headers.get("authorization"));
      assert.isNull(headers.get("cookie"));
      assert.equal(init?.redirect, "error");
      assert.equal(
        response.headers.get("cache-control"),
        ElectronProtocol.DESKTOP_REMOTE_ASSET_CACHE_CONTROL,
      );
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("keeps artifact bundle CSS on the signed remote revision", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            url.endsWith(".css") ? "body{color:gold}" : "<link rel=stylesheet href=styles.css>",
            {
              headers: {
                "access-control-allow-origin": "*",
                "content-type": url.endsWith(".css") ? "text/css" : "text/html",
              },
            },
          ),
        ),
      );

      const signedRoot = "http://192.0.2.10:3773/api/assets/payload.signature/";
      const encodedRoot = Buffer.from(signedRoot).toString("base64url");
      const entryUrl = new URL(
        `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/site/index.html`,
      );
      const styleUrl = new URL("styles.css", entryUrl);

      const [entryResponse, styleResponse] = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          return yield* Effect.promise(() =>
            Promise.all([handler!(new Request(entryUrl)), handler!(new Request(styleUrl))]),
          );
        }),
      );

      assert.equal(
        yield* Effect.promise(() => entryResponse.text()),
        "<link rel=stylesheet href=styles.css>",
      );
      assert.equal(yield* Effect.promise(() => styleResponse.text()), "body{color:gold}");
      assert.deepEqual(
        netFetchMock.mock.calls.map((call) => call[0]),
        [
          "http://192.0.2.10:3773/api/assets/payload.signature/site/index.html",
          "http://192.0.2.10:3773/api/assets/payload.signature/site/styles.css",
        ],
      );
      const policy = entryResponse.headers.get("content-security-policy") ?? "";
      assert.include(policy, "connect-src 'none'");
      assert.equal(entryResponse.headers.get("referrer-policy"), "no-referrer");
      const permissionsPolicy = entryResponse.headers.get("permissions-policy") ?? "";
      assert.include(permissionsPolicy, "microphone=()");
      assert.include(permissionsPolicy, "clipboard-read=()");
      assert.include(permissionsPolicy, "pointer-lock=()");
      assert.include(
        policy,
        `style-src sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/ 'unsafe-inline'`,
      );
      assert.notInclude(policy, "style-src sollacode: 'unsafe-inline'");
      assert.include(
        policy,
        `media-src sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/ data: blob:`,
      );
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("streams local and tailnet assets when Electron's network loader is stalled", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = NodeHttp.createServer((request, response) => {
          assert.isUndefined(request.headers.authorization);
          assert.isUndefined(request.headers.cookie);
          if (request.url === "/assets/SimulatorSurface-sample.js") {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end("export default function SimulatorSurface() {}");
            return;
          }
          if (request.url?.endsWith("image.png")) {
            response.writeHead(206, {
              "content-type": "image/png",
              "content-range": "bytes 0-4/10",
            });
            response.end(request.headers.range === "bytes=0-4" ? "image" : "missing range");
            return;
          }
          response.writeHead(200, { "content-type": "text/html" });
          response.end('<img src="image.png">');
        });
        yield* Effect.acquireRelease(
          Effect.promise(
            () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
          ),
          () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
        const address = server.address();
        if (address === null || typeof address === "string")
          throw new Error("No test server port.");
        const origin = new URL(`http://127.0.0.1:${address.port}`);
        const signedRoot = new URL("/api/assets/payload.signature/", origin);
        const tailnetRoot = new URL(signedRoot.pathname, "https://studio.example.ts.net");
        const encoded = Buffer.from(signedRoot.href).toString("base64url");
        const tailnetEncoded = Buffer.from(tailnetRoot.href).toString("base64url");
        const image = new URL("image.png", signedRoot);
        const tailnetImage = new URL("image.png", tailnetRoot);
        httpsRequestMock.mockImplementation((url, options, onResponse) =>
          NodeHttp.request(new URL(url.pathname, origin), { ...options, agent: false }, onResponse),
        );
        netFetchMock.mockImplementation(() => new Promise<Response>(() => {}));
        const observed = yield* Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: origin,
            backendOrigin: origin,
          });
          const handler: (request: Request) => Promise<Response> = handleMock.mock.calls[0]![1];
          return yield* Effect.promise(async () => {
            const responses = await Promise.all([
              handler(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${encodeURIComponent(image.href)}`,
                  {
                    headers: {
                      range: "bytes=0-4",
                      authorization: "Bearer not-forwarded",
                      cookie: "session=not-forwarded",
                    },
                  },
                ),
              ),
              handler(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encoded}/index.html`,
                ),
              ),
              handler(new Request("sollacode://app/assets/SimulatorSurface-sample.js")),
              handler(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${encodeURIComponent(tailnetImage.href)}`,
                  { headers: { range: "bytes=0-4", authorization: "Bearer not-forwarded" } },
                ),
              ),
              handler(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${tailnetEncoded}/index.html`,
                ),
              ),
            ]);
            const [thumbnail, artifact, chunk, remoteThumbnail, remoteArtifact] = responses;
            return {
              range: thumbnail.headers.get("content-range"),
              rangeStatus: thumbnail.status,
              image: await thumbnail.text(),
              artifact: await artifact.text(),
              chunk: await chunk.text(),
              chunkPolicy: chunk.headers.get("content-security-policy")?.includes("script-src"),
              remoteRange: remoteThumbnail.headers.get("content-range"),
              remoteRangeStatus: remoteThumbnail.status,
              remoteImage: await remoteThumbnail.text(),
              remoteArtifact: await remoteArtifact.text(),
              remoteArtifactPolicy: remoteArtifact.headers
                .get("content-security-policy")
                ?.includes("connect-src 'none'"),
            };
          });
        });
        assert.deepEqual(observed, {
          range: "bytes 0-4/10",
          rangeStatus: 206,
          image: "image",
          artifact: '<img src="image.png">',
          chunk: "export default function SimulatorSurface() {}",
          chunkPolicy: true,
          remoteRange: "bytes 0-4/10",
          remoteRangeStatus: 206,
          remoteImage: "image",
          remoteArtifact: '<img src="image.png">',
          remoteArtifactPolicy: true,
        });
        assert.sameMembers(
          httpsRequestMock.mock.calls.map(([url]) => url.href),
          [tailnetImage.href, new URL("index.html", tailnetRoot).href],
        );
        assert.equal(netFetchMock.mock.calls.length, 0);
      }),
    ).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it("rejects artifact bundle targets outside one signed asset capability", () => {
    const signedRoot = "https://environment.example/api/assets/payload.signature/";
    const encodedRoot = Buffer.from(signedRoot).toString("base64url");
    const entry = new URL(
      `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/nested/index.html`,
    );
    assert.equal(
      ElectronProtocol.resolveRemoteArtifactProxyTarget(entry)?.toString(),
      "https://environment.example/api/assets/payload.signature/nested/index.html",
    );
    assert.isNull(
      ElectronProtocol.resolveRemoteArtifactProxyTarget(
        new URL(
          `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${Buffer.from("https://environment.example/api/auth/").toString("base64url")}/session`,
        ),
      ),
    );
  });

  it("proxies a relayed environment's asset links, which sit under the relay's prefix", () => {
    const relayed = "https://mac.ts.net/api/relay/windows-env/api/assets/payload.signature/a.png";
    assert.equal(
      ElectronProtocol.resolveRemoteAssetProxyTarget(
        new URL(`sollacode://app/__solla/remote-asset?url=${encodeURIComponent(relayed)}`),
      )?.toString(),
      relayed,
    );
    const root = "https://mac.ts.net/api/relay/windows-env/api/assets/payload.signature/";
    const encodedRoot = Buffer.from(root).toString("base64url");
    assert.equal(
      ElectronProtocol.resolveRemoteArtifactProxyTarget(
        new URL(
          `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/index.html`,
        ),
      )?.toString(),
      `${root}index.html`,
    );
    // The relay's other routes carry the host's credential, so they stay out.
    assert.isNull(
      ElectronProtocol.resolveRemoteAssetProxyTarget(
        new URL(
          `sollacode://app/__solla/remote-asset?url=${encodeURIComponent(
            "https://mac.ts.net/api/relay/windows-env/api/view/etc/passwd",
          )}`,
        ),
      ),
    );
  });

  it("rejects malformed and non-asset remote proxy targets", () => {
    assert.isNull(
      ElectronProtocol.resolveRemoteAssetProxyTarget(
        new URL("sollacode://app/__solla/remote-asset?url=not-a-url"),
      ),
    );
    assert.isNull(
      ElectronProtocol.resolveRemoteAssetProxyTarget(
        new URL(
          "sollacode://app/__solla/remote-asset?url=https%3A%2F%2Fexample.com%2Fapi%2Fauth%2Fsession",
        ),
      ),
    );
    assert.isNull(
      ElectronProtocol.resolveRemoteAssetProxyTarget(
        new URL(
          "sollacode://app/__solla/remote-asset?url=https%3A%2F%2Fuser%3Asecret%40example.com%2Fapi%2Fassets%2Ftoken%2Fimage.png",
        ),
      ),
    );
  });

  it.effect("retries transient renderer target failures", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock
        .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:5733"))
        .mockResolvedValueOnce(new Response("ready"));

      const response = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "t3code-dev",
            targetOrigin: new URL("http://127.0.0.1:5733/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          return yield* Effect.promise(() => handler!(new Request("t3code-dev://app/")));
        }),
      );

      assert.equal(yield* Effect.promise(() => response.text()), "ready");
      assert.equal(netFetchMock.mock.calls.length, 2);
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("moves proxied fetches to a fresh session once the network service restarts", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      let onChildProcessGone: ((event: unknown, details: unknown) => void) | undefined;
      appOnMock.mockImplementation((_event, listener) => {
        onChildProcessGone = listener;
      });
      netFetchMock.mockImplementation(async () => new Response("default session"));
      const freshFetchMock = vi.fn(async () => new Response("fresh session"));
      fromPartitionMock.mockReturnValue({ fetch: freshFetchMock });
      const asset = encodeURIComponent("https://host.example/api/assets/signed-token/image.png");
      const assetRequest = () =>
        new Request(
          `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${asset}`,
        );

      const bodies = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          const read = () => Effect.promise(() => handler!(assetRequest()).then((r) => r.text()));
          const before = yield* read();
          // A GPU process exiting says nothing about the network loader.
          onChildProcessGone!({}, { type: "GPU", reason: "crashed", exitCode: 1 });
          const afterGpu = yield* read();
          onChildProcessGone!(
            {},
            {
              type: "Utility",
              reason: "killed",
              exitCode: 9,
              serviceName: "network.mojom.NetworkService",
              name: "Network Service",
            },
          );
          const afterRestart = yield* read();
          const again = yield* read();
          return { before, afterGpu, afterRestart, again };
        }),
      );

      assert.deepEqual(bodies, {
        before: "default session",
        afterGpu: "default session",
        afterRestart: "fresh session",
        again: "fresh session",
      });
      assert.equal(netFetchMock.mock.calls.length, 2);
      assert.deepEqual(fromPartitionMock.mock.calls, [["solla-protocol-proxy-1"]]);
      assert.equal(freshFetchMock.mock.calls.length, 2);
      assert.equal(appOffMock.mock.calls[0]?.[1], onChildProcessGone);
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("preserves protocol registration failures", () =>
    Effect.gen(function* () {
      const cause = new Error("protocol registration failed");
      handleMock.mockImplementationOnce(() => {
        throw cause;
      });

      const protocol = yield* ElectronProtocol.ElectronProtocol;
      const error = yield* Effect.scoped(
        protocol.registerDesktopProtocol({
          scheme: "t3code-dev",
          targetOrigin: new URL("http://127.0.0.1:3773/"),
          backendOrigin: new URL("http://127.0.0.1:3774/"),
        }),
      ).pipe(Effect.flip);

      assert.instanceOf(error, ElectronProtocol.ElectronProtocolRegistrationError);
      assert.equal(error.scheme, "t3code-dev");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message, 'Failed to register Electron protocol scheme "t3code-dev".');
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("preserves protocol unregistration failures", () =>
    Effect.gen(function* () {
      const cause = new Error("protocol unregistration failed");
      unhandleMock.mockImplementationOnce(() => {
        throw cause;
      });

      const protocol = yield* ElectronProtocol.ElectronProtocol;
      const exit = yield* Effect.exit(
        Effect.scoped(
          protocol.registerDesktopProtocol({
            scheme: "t3code",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          }),
        ),
      );

      assert.equal(exit._tag, "Failure");
      if (exit._tag === "Failure") {
        const error = Cause.squash(exit.cause);
        assert.instanceOf(error, ElectronProtocol.ElectronProtocolUnregistrationError);
        assert.equal(error.scheme, "t3code");
        assert.strictEqual(error.cause, cause);
        assert.equal(error.message, 'Failed to unregister Electron protocol scheme "t3code".');
      }
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it("allows app-controlled custom-scheme assets while allowing runtime network resources", () => {
    const policy = ElectronProtocol.makeDesktopContentSecurityPolicy({
      scheme: "sollacode",
      targetOrigin: new URL("http://127.0.0.1:3773/"),
      backendOrigin: new URL("http://127.0.0.1:3773/"),
    });
    const directives = Object.fromEntries(
      policy.split("; ").map((directive) => {
        const [name, ...sources] = directive.split(" ");
        return [name, sources];
      }),
    );

    assert.deepEqual(directives["script-src"], ["'self'", "sollacode:", "'wasm-unsafe-eval'"]);
    assert.deepEqual(directives["object-src"], ["'none'"]);
    assert.deepEqual(directives["base-uri"], ["'none'"]);
    assert.deepEqual(directives["connect-src"], ["'self'", "http:", "https:", "ws:", "wss:"]);
    assert.deepEqual(directives["img-src"], [
      "'self'",
      "sollacode:",
      "blob:",
      "data:",
      "http:",
      "https:",
    ]);
    assert.deepEqual(directives["style-src"], ["'self'", "sollacode:", "'unsafe-inline'"]);
    assert.deepEqual(directives["font-src"], ["'self'", "sollacode:", "data:"]);
  });
  describe("fetchRemoteWithDeadline", () => {
    const assetRequest = () =>
      new Request("sollacode://app/__solla/remote-asset?url=x", {
        headers: { accept: "image/*", range: "bytes=0-" },
      });

    it("answers 504 when a stalled loader ignores abort, without retrying", async () => {
      const stalled = vi.fn(() => new Promise<Response>(() => {}));
      const response = await ElectronProtocol.fetchRemoteWithDeadline(
        stalled,
        "https://host.example/api/assets/t.s/a.png",
        assetRequest(),
        20,
      );
      assert.equal(response.status, 504);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.include(await response.text(), "took too long to respond");
      assert.equal(stalled.mock.calls.length, 1);
    });

    it("passes a response through and forwards only the safe request headers", async () => {
      let seen: RequestInit | undefined;
      const response = await ElectronProtocol.fetchRemoteWithDeadline(
        async (_url, init) => {
          seen = init;
          return new Response("image", { status: 206 });
        },
        "https://host.example/api/assets/t.s/a.png",
        assetRequest(),
        1_000,
      );
      assert.equal(response.status, 206);
      assert.equal(await response.text(), "image");
      assert.equal(seen?.redirect, "error");
      assert.equal(new Headers(seen?.headers).get("range"), "bytes=0-");
      assert.isFalse(seen?.signal?.aborted);
    });

    it("aborts the upstream fetch when the page lets the request go", async () => {
      const page = new AbortController();
      const request = new Request("sollacode://app/__solla/remote-asset?url=x", {
        signal: page.signal,
      });
      let upstream: AbortSignal | undefined;
      const pending = ElectronProtocol.fetchRemoteWithDeadline(
        (_url, init) => {
          upstream = init.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
        },
        "https://host.example/api/assets/t.s/a.png",
        request,
        10_000,
      );
      page.abort();
      const failure = await pending.then(
        () => null,
        (error: unknown) => error,
      );
      assert.instanceOf(failure, Error);
      assert.isTrue(upstream?.aborted);
    });
  });

  it.effect(
    "preserves upstream sandbox CSP on /api/assets and /api/view, sandboxes /__solla/remote-asset, and rejects unregistered remote origins",
    () =>
      Effect.gen(function* () {
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, nextHandler) => {
          handler = nextHandler;
        });
        netFetchMock.mockImplementation((url: string) => {
          if (url.includes("/api/view/")) {
            return Promise.resolve(
              new Response("hello", {
                headers: {
                  "content-type": "text/plain",
                  "content-security-policy": "default-src 'none'; sandbox",
                },
              }),
            );
          }
          if (url.includes("/api/assets/")) {
            return Promise.resolve(
              new Response("<svg></svg>", {
                headers: {
                  "content-type": "image/svg+xml",
                  "content-security-policy":
                    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                },
              }),
            );
          }
          return Promise.resolve(new Response("<html></html>", { status: 200 }));
        });

        const [viewRes, assetRes, remoteAllowedRes, remoteBlockedRes] = yield* Effect.scoped(
          Effect.gen(function* () {
            const protocol = yield* ElectronProtocol.ElectronProtocol;
            yield* protocol.registerDesktopProtocol({
              scheme: "sollacode",
              targetOrigin: new URL("http://127.0.0.1:3773/"),
              backendOrigin: new URL("http://127.0.0.1:3773/"),
              isAllowedRemoteOrigin: (origin) => origin === "https://studio.example.ts.net",
            });
            const view = yield* Effect.promise(() =>
              handler!(new Request("sollacode://app/api/view/notes.txt")),
            );
            const asset = yield* Effect.promise(() =>
              handler!(new Request("sollacode://app/api/assets/t.s/icon.svg")),
            );
            const remoteOk = yield* Effect.promise(() =>
              handler!(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${encodeURIComponent("https://studio.example.ts.net/api/assets/t.s/pic.png")}`,
                ),
              ),
            );
            const remoteDenied = yield* Effect.promise(() =>
              handler!(
                new Request(
                  `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${encodeURIComponent("http://169.254.169.254/api/assets/t.s/meta.png")}`,
                ),
              ),
            );
            return [view, asset, remoteOk, remoteDenied] as const;
          }),
        );

        assert.equal(viewRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
        assert.equal(
          assetRes.headers.get("content-security-policy"),
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        assert.include(remoteAllowedRes.headers.get("content-security-policy") ?? "", "sandbox");
        assert.notInclude(
          remoteAllowedRes.headers.get("content-security-policy") ?? "",
          "wasm-unsafe-eval",
        );
        assert.equal(remoteBlockedRes.status, 403);
      }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect(
    "enforces fallback sandbox CSP on relayed /api/relay/*/api/assets and /api/relay/*/api/view responses",
    () =>
      Effect.gen(function* () {
        let handler: ((request: Request) => Promise<Response>) | undefined;
        handleMock.mockImplementation((_scheme, nextHandler) => {
          handler = nextHandler;
        });
        netFetchMock.mockImplementation((url: string) => {
          if (url.includes("/api/relay/remote-env/api/assets/")) {
            // Simulate an older or stripped upstream omitting CSP entirely.
            return Promise.resolve(
              new Response("<html><script>alert(1)</script></html>", {
                headers: { "content-type": "text/html" },
              }),
            );
          }
          if (url.includes("/api/relay/remote-env/api/view/")) {
            // Simulate a non-sandboxed CSP returned for non-PDF text content.
            return Promise.resolve(
              new Response("plain text", {
                headers: {
                  "content-type": "text/plain",
                  "content-security-policy": "default-src 'self'",
                },
              }),
            );
          }
          return Promise.resolve(new Response("ok", { status: 200 }));
        });

        const [relayedAssetRes, relayedViewRes] = yield* Effect.scoped(
          Effect.gen(function* () {
            const protocol = yield* ElectronProtocol.ElectronProtocol;
            yield* protocol.registerDesktopProtocol({
              scheme: "sollacode",
              targetOrigin: new URL("http://127.0.0.1:3773/"),
              backendOrigin: new URL("http://127.0.0.1:3773/"),
            });
            const relayedAsset = yield* Effect.promise(() =>
              handler!(new Request("sollacode://app/api/relay/remote-env/api/assets/t.s/a.html")),
            );
            const relayedView = yield* Effect.promise(() =>
              handler!(new Request("sollacode://app/api/relay/remote-env/api/view/notes.txt")),
            );
            return [relayedAsset, relayedView] as const;
          }),
        );

        assert.equal(
          relayedAssetRes.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.equal(relayedAssetRes.headers.get("x-content-type-options"), "nosniff");
        assert.equal(
          relayedViewRes.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.equal(relayedViewRes.headers.get("x-content-type-options"), "nosniff");

        // Mixed-case, percent-encoded, and malformed file-proxy paths must all fail closed.
        assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/API/VIEW"));
        assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/api/%76iew"));
        assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/API/ASSETS/tok/index.html"));
        assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/api/RELAY/env-1/%61pi/view"));
        assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/api/%ZZ/anything"));
        assert.isFalse(ElectronProtocol.isUntrustedFileProxyPath("/api/orchestration/shell"));
      }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("sets X-Content-Type-Options: nosniff on /__solla/remote-artifact/* responses", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });
      netFetchMock.mockResolvedValueOnce(
        new Response("<html><body>artifact</body></html>", {
          headers: { "content-type": "text/html" },
        }),
      );
      const root = "https://environment.example/api/assets/payload.sig/";
      const encodedRoot = Buffer.from(root).toString("base64url");

      const artifactRes = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          return yield* Effect.promise(() =>
            handler!(
              new Request(
                `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/index.html`,
              ),
            ),
          );
        }),
      );

      assert.equal(artifactRes.headers.get("x-content-type-options"), "nosniff");
      assert.include(artifactRes.headers.get("content-security-policy") ?? "", "sandbox");
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );

  it.effect("rejects protocol-relative paths with 400 and never proxies off targetOrigin", () =>
    Effect.gen(function* () {
      let handler: ((request: Request) => Promise<Response>) | undefined;
      handleMock.mockImplementation((_scheme, nextHandler) => {
        handler = nextHandler;
      });

      const responses = yield* Effect.scoped(
        Effect.gen(function* () {
          const protocol = yield* ElectronProtocol.ElectronProtocol;
          yield* protocol.registerDesktopProtocol({
            scheme: "sollacode",
            targetOrigin: new URL("http://127.0.0.1:3773/"),
            backendOrigin: new URL("http://127.0.0.1:3773/"),
          });
          return yield* Effect.promise(() =>
            Promise.all([
              handler!(new Request("sollacode://app//evil.example/pwn")),
              handler!(new Request("sollacode://app/\\evil.example/pwn")),
              handler!(new Request("sollacode://app//127.0.0.1:3773/api/view/secret")),
            ]),
          );
        }),
      );

      for (const res of responses) {
        assert.equal(res.status, 400);
      }

      // Reject percent-encoded traversal/separator segments in remote asset & artifact targets.
      const encodedRoot = Buffer.from(
        "http://192.0.2.10:3773/api/assets/payload.signature/",
      ).toString("base64url");
      for (const badAssetTarget of [
        "http://192.0.2.10:3773/api/assets/tok/%2e%2e/secret",
        "http://192.0.2.10:3773/api/assets/tok/%2e%2e%2fsecret",
        "http://192.0.2.10:3773/api/assets/tok/%5csecret",
      ]) {
        assert.isNull(
          ElectronProtocol.resolveRemoteAssetProxyTarget(
            new URL(
              `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ASSET_PROXY_PATH}?url=${encodeURIComponent(badAssetTarget)}`,
            ),
          ),
          badAssetTarget,
        );
      }
      for (const badArtifactRel of ["%2e%2e/secret.txt", "sub/%252e%252e/x.txt", "sub%2f..%2fx"]) {
        assert.isNull(
          ElectronProtocol.resolveRemoteArtifactProxyTarget(
            new URL(
              `sollacode://app${ElectronProtocol.DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${encodedRoot}/${badArtifactRel}`,
            ),
          ),
          badArtifactRel,
        );
      }

      assert.isTrue(ElectronProtocol.isUntrustedFileProxyPath("/%2e%2e/etc/passwd"));
      assert.isTrue(ElectronProtocol.isUntrustedDesktopContentPath("/api/%2e%2e/api/assets/tok"));
      assert.equal(netFetchMock.mock.calls.length, 0);
      assert.equal(httpsRequestMock.mock.calls.length, 0);
    }).pipe(Effect.provide(ElectronProtocol.layer)),
  );
});
