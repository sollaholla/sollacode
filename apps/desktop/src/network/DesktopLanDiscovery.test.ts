// @effect-diagnostics nodeBuiltinImport:off - Tests HTTP request handling with in-memory streams.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";
import { vi } from "vite-plus/test";

import {
  buildLanTrustPromptOptions,
  createLanPairingRequestHandler,
  decodeLanAdvertisement,
  isPrivateLanAddress,
  LAN_MAX_DISCOVERED_PEERS,
  lanBroadcastAddresses,
  LanPairingRateLimiter,
  pairingRequestErrorDetail,
  peerBackendUrl,
  readJsonBody,
  upsertBoundedLanPeer,
  validateLanPairingUrlForRemote,
} from "./DesktopLanDiscovery.ts";

describe("DesktopLanDiscovery private-network boundary", () => {
  it.each([
    "10.0.0.12",
    "172.16.1.5",
    "172.31.255.254",
    "192.168.50.3",
    "100.64.0.1",
    "::ffff:192.168.1.20",
    "fd00::20",
    "fe80::1",
  ])("accepts private or tailnet address %s", (address) => {
    expect(isPrivateLanAddress(address)).toBe(true);
  });

  it.each([
    "8.8.8.8",
    "172.32.0.1",
    "100.128.0.1",
    "2606:4700:4700::1111",
    "fc.evil.com",
    "fd.attacker.org",
    "fe80:.evil.com",
    "10.evil.com",
    "192.168.evil.com",
    "172.16.evil.com",
    "100.64.evil.com",
  ])("rejects public or non-IP address %s", (address) => {
    expect(isPrivateLanAddress(address)).toBe(false);
  });

  it("sanitizes peerBackendUrl to protocol, verified private remote IP, and port only", () => {
    expect(
      peerBackendUrl(
        { backendUrl: "http://10.0.0.2:3773/injected?a=1#frag" },
        { address: "192.168.1.40" },
      ),
    ).toBe("http://192.168.1.40:3773");
    expect(
      peerBackendUrl({ backendUrl: "http://user:pass@10.0.0.2:3773" }, { address: "192.168.1.40" }),
    ).toBeNull();
    expect(
      peerBackendUrl({ backendUrl: "http://10.0.0.2:3773" }, { address: "fc.evil.com" }),
    ).toBeNull();
    expect(peerBackendUrl({ backendUrl: "http://10.0.0.2:3773" }, { address: "fd00::42" })).toBe(
      "http://[fd00::42]:3773",
    );
  });

  it("times out slow-body LAN pairing reads", async () => {
    const stalled = Object.assign(
      new NodeStream.Readable({
        read() {
          // Never push data to simulate a slow-loris peer.
        },
      }),
      { socket: { remoteAddress: "192.168.1.50" } },
    ) as unknown as NodeHttp.IncomingMessage;
    await expect(readJsonBody(stalled, 25)).rejects.toThrow(/timed out/i);
  });

  it("broadcasts on every private IPv4 subnet instead of one OS-selected adapter", () => {
    expect(
      lanBroadcastAddresses({
        "Local Area Connection* 10": [
          {
            address: "192.168.137.1",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "00:00:00:00:00:01",
            internal: false,
            cidr: "192.168.137.1/24",
          },
        ],
        "Wi-Fi": [
          {
            address: "10.0.0.50",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "00:00:00:00:00:02",
            internal: false,
            cidr: "10.0.0.50/24",
          },
        ],
        Tailscale: [
          {
            address: "100.90.80.70",
            netmask: "255.255.255.255",
            family: "IPv4",
            mac: "00:00:00:00:00:03",
            internal: false,
            cidr: "100.90.80.70/32",
          },
        ],
      }),
    ).toEqual(["192.168.137.255", "10.0.0.255"]);
  });

  it("turns transport failures into firewall guidance", () => {
    expect(pairingRequestErrorDetail(new TypeError("fetch failed"))).toContain(
      "allow it through the firewall for the current network profile",
    );
  });

  it("keeps an explicit trust rejection intact", () => {
    expect(
      pairingRequestErrorDetail(new Error("The other device declined the trust request.")),
    ).toBe("The other device declined the trust request.");
  });
});

function createFakePairingHttpPair(options: {
  readonly remoteAddress: string;
  readonly body: unknown;
  readonly method?: string;
  readonly url?: string;
}) {
  const rawBody = JSON.stringify(options.body);
  const request = Object.assign(NodeStream.Readable.from([Buffer.from(rawBody, "utf8")]), {
    method: options.method ?? "POST",
    url: options.url ?? "/v1/pair",
    socket: { remoteAddress: options.remoteAddress },
  }) as unknown as NodeHttp.IncomingMessage;

  const listeners = new Map<string, Array<() => void>>();
  let statusCode = 0;
  let bodyText = "";
  const responseObj = {
    writableEnded: false,
    writeHead(status: number) {
      statusCode = status;
      return responseObj;
    },
    end(chunk?: string) {
      if (chunk) bodyText += chunk;
      responseObj.writableEnded = true;
      for (const listener of listeners.get("close") ?? []) {
        listener();
      }
      return responseObj;
    },
    once(event: string, listener: () => void) {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
      return responseObj;
    },
  };
  const response = responseObj as unknown as NodeHttp.ServerResponse;

  return {
    request,
    response,
    result: () => ({
      statusCode,
      body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null,
    }),
  };
}

describe("DesktopLanDiscovery security hardening", () => {
  it("defaults the trust dialog to Decline so Enter cannot auto-approve", () => {
    const prompt = buildLanTrustPromptOptions("Studio Mac\nFake line");
    expect(prompt.buttons).toEqual(["Decline", "Trust and connect"]);
    expect(prompt.defaultId).toBe(0);
    expect(prompt.cancelId).toBe(0);
    expect(prompt.message).toBe(
      "Studio Mac Fake line wants to connect to this Solla Code instance.",
    );
  });

  it("rejects out-of-range pairingPort values in LAN advertisements", () => {
    const base = {
      type: "solla-code-lan",
      version: 1,
      instanceId: "peer-1",
      label: "Studio Mac",
      backendUrl: "http://192.168.1.20:3773",
    };

    expect(Option.isNone(decodeLanAdvertisement({ ...base, pairingPort: 0 }))).toBe(true);
    expect(Option.isNone(decodeLanAdvertisement({ ...base, pairingPort: -5 }))).toBe(true);
    expect(Option.isNone(decodeLanAdvertisement({ ...base, pairingPort: 65_536 }))).toBe(true);
    expect(Option.isSome(decodeLanAdvertisement({ ...base, pairingPort: 44_321 }))).toBe(true);
  });

  it("binds initiatorPairingUrl strictly to the verified private-LAN remote IP", () => {
    expect(
      validateLanPairingUrlForRemote(
        "http://192.168.1.50:3773/pair#token=abc",
        "::ffff:192.168.1.50",
      ),
    ).toBe("http://192.168.1.50:3773/pair#token=abc");
    expect(
      validateLanPairingUrlForRemote("https://[fd00::20]:3773/pair#token=abc", "fd00::20"),
    ).toBe("https://[fd00::20]:3773/pair#token=abc");

    expect(
      validateLanPairingUrlForRemote("http://127.0.0.1:3773/pair#token=abc", "192.168.1.50"),
    ).toBeNull();
    expect(
      validateLanPairingUrlForRemote("https://evil.example/pair#token=abc", "192.168.1.50"),
    ).toBeNull();
    expect(
      validateLanPairingUrlForRemote("http://192.168.1.1:80/pair#token=abc", "192.168.1.50"),
    ).toBeNull();
    expect(validateLanPairingUrlForRemote("file:///etc/passwd", "192.168.1.50")).toBeNull();
    expect(
      validateLanPairingUrlForRemote(
        "http://user:pass@192.168.1.50:3773/pair#token=abc",
        "192.168.1.50",
      ),
    ).toBeNull();
    expect(
      validateLanPairingUrlForRemote("http://192.168.1.50:3773/api/admin", "192.168.1.50"),
    ).toBeNull();
  });

  it("bounds discovered peers and evicts stale or oldest entries", () => {
    const peers = new Map<string, { readonly id: string; readonly lastSeenAt: number }>();
    const start = 100_000;
    for (let index = 0; index < LAN_MAX_DISCOVERED_PEERS + 12; index += 1) {
      upsertBoundedLanPeer(
        peers,
        { id: `peer-${index}`, lastSeenAt: start + index },
        { now: start + index, staleAfterMs: 8_000 },
      );
    }
    expect(peers.size).toBe(LAN_MAX_DISCOVERED_PEERS);
    expect(peers.has("peer-0")).toBe(false);
    expect(peers.has(`peer-${LAN_MAX_DISCOVERED_PEERS + 11}`)).toBe(true);

    upsertBoundedLanPeer(
      peers,
      { id: "fresh-peer", lastSeenAt: start + 20_000 },
      { now: start + 20_000, staleAfterMs: 8_000 },
    );
    expect(peers.size).toBe(1);
    expect(peers.has("fresh-peer")).toBe(true);
  });

  it.effect(
    "rejects mismatched initiatorPairingUrl before prompting, serializes prompts, and rate-limits bursts",
    () =>
      Effect.gen(function* () {
        let now = 1_000_000;
        const pendingIncoming = new Map<
          string,
          { readonly response: NodeHttp.ServerResponse; readonly timeout: NodeJS.Timeout }
        >();
        const approvedEvents: Array<{
          readonly requestId: string;
          readonly initiatorPairingUrl: string;
        }> = [];
        const firstDialogOpened = yield* Deferred.make<void>();
        const releaseFirstDialog = yield* Deferred.make<{ readonly response: number }>();
        let dialogCallCount = 0;
        const showMessageBox = vi.fn((_options: ReturnType<typeof buildLanTrustPromptOptions>) => {
          dialogCallCount += 1;
          if (dialogCallCount === 1) {
            return Deferred.succeed(firstDialogOpened, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirstDialog)),
            );
          }
          return Effect.succeed({ response: 0 });
        });

        const handler = createLanPairingRequestHandler({
          instanceId: "self-instance",
          dialog: { showMessageBox },
          sendApprovedEvent: (event) =>
            Effect.sync(() => {
              approvedEvents.push({
                requestId: event.requestId,
                initiatorPairingUrl: event.initiatorPairingUrl,
              });
            }),
          pendingIncoming,
          removePending: (requestId) => {
            const entry = pendingIncoming.get(requestId);
            if (entry) {
              clearTimeout(entry.timeout);
              pendingIncoming.delete(requestId);
            }
          },
          rateLimiter: new LanPairingRateLimiter({ windowMs: 60_000, maxAttempts: 2 }),
          now: () => now,
        });

        // 1. Spoofed initiatorPairingUrl is rejected with 400 before any OS dialog opens.
        const spoofed = createFakePairingHttpPair({
          remoteAddress: "192.168.1.99",
          body: {
            requestId: "req-spoof",
            instanceId: "peer-attacker",
            label: "Acme",
            initiatorPairingUrl: "http://127.0.0.1:3773/pair#token=evil",
          },
        });
        yield* handler(spoofed.request, spoofed.response);
        expect(spoofed.result().statusCode).toBe(400);
        expect(showMessageBox).not.toHaveBeenCalled();

        // 2. First legitimate request opens a single prompt with defaultId=0.
        const first = createFakePairingHttpPair({
          remoteAddress: "192.168.1.50",
          body: {
            requestId: "req-1",
            instanceId: "peer-1",
            label: "Studio Mac",
            initiatorPairingUrl: "http://192.168.1.50:3773/pair#token=ok1",
          },
        });
        const firstFiber = yield* Effect.forkChild(handler(first.request, first.response));
        yield* Deferred.await(firstDialogOpened);
        expect(showMessageBox).toHaveBeenCalledTimes(1);
        expect(showMessageBox.mock.calls[0]?.[0].defaultId).toBe(0);
        expect(showMessageBox.mock.calls[0]?.[0].cancelId).toBe(0);

        // 3. Concurrent request while the first dialog is open fails fast with 429.
        const concurrent = createFakePairingHttpPair({
          remoteAddress: "192.168.1.51",
          body: {
            requestId: "req-concurrent",
            instanceId: "peer-2",
            label: "Studio Mac 2",
            initiatorPairingUrl: "http://192.168.1.51:3773/pair#token=ok2",
          },
        });
        yield* handler(concurrent.request, concurrent.response);
        expect(concurrent.result().statusCode).toBe(429);
        expect(showMessageBox).toHaveBeenCalledTimes(1);

        // Approve first request cleanly.
        yield* Deferred.succeed(releaseFirstDialog, { response: 1 });
        yield* Fiber.await(firstFiber);
        expect(approvedEvents).toEqual([
          { requestId: "req-1", initiatorPairingUrl: "http://192.168.1.50:3773/pair#token=ok1" },
        ]);
        for (const [id, entry] of pendingIncoming) {
          clearTimeout(entry.timeout);
          pendingIncoming.delete(id);
        }

        // 4. Second request from same IP within window is allowed (declined by user -> 403).
        const second = createFakePairingHttpPair({
          remoteAddress: "192.168.1.50",
          body: {
            requestId: "req-2",
            instanceId: "peer-1",
            label: "Studio Mac",
            initiatorPairingUrl: "http://192.168.1.50:3773/pair#token=ok3",
          },
        });
        yield* handler(second.request, second.response);
        expect(second.result().statusCode).toBe(403);
        expect(showMessageBox).toHaveBeenCalledTimes(2);

        // 5. Third request from same IP within window hits the per-IP rate limit (429).
        const third = createFakePairingHttpPair({
          remoteAddress: "192.168.1.50",
          body: {
            requestId: "req-3",
            instanceId: "peer-1",
            label: "Studio Mac",
            initiatorPairingUrl: "http://192.168.1.50:3773/pair#token=ok4",
          },
        });
        yield* handler(third.request, third.response);
        expect(third.result().statusCode).toBe(429);
        expect(showMessageBox).toHaveBeenCalledTimes(2);

        // 6. After the sliding window passes, requests from that IP work again.
        now += 61_000;
        const fourth = createFakePairingHttpPair({
          remoteAddress: "192.168.1.50",
          body: {
            requestId: "req-4",
            instanceId: "peer-1",
            label: "Studio Mac",
            initiatorPairingUrl: "http://192.168.1.50:3773/pair#token=ok5",
          },
        });
        yield* handler(fourth.request, fourth.response);
        expect(fourth.result().statusCode).toBe(403);
        expect(showMessageBox).toHaveBeenCalledTimes(3);
      }),
  );
});
