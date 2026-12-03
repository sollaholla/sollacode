import * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import { Effect } from "effect";
import { describe } from "vite-plus/test";

import { connectionRefused, findDeadLocalTabs, loopbackTarget } from "./deadLocalTabs.ts";

const tab = (tabId: string, url: string | null): PreviewSessionSnapshot => ({
  threadId: "thread",
  tabId,
  navStatus: url === null ? { _tag: "Idle" } : { _tag: "Success", url, title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-11-19T00:00:00.000Z",
});

/** A port with a live listener, and one nothing listens on. */
const ports = Effect.promise(async () => {
  const listen = () =>
    new Promise<NodeNet.Server>((resolve) => {
      const server = NodeNet.createServer();
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  const live = await listen();
  const gone = await listen();
  const goneAddress = gone.address();
  await new Promise<void>((resolve) => gone.close(() => resolve()));
  const liveAddress = live.address();
  if (liveAddress === null || typeof liveAddress === "string") throw new Error("no port");
  if (goneAddress === null || typeof goneAddress === "string") throw new Error("no port");
  return { live, livePort: liveAddress.port, deadPort: goneAddress.port };
});

describe("dead local tabs", () => {
  it("knows which pages are on this machine's loopback", () => {
    assert.deepStrictEqual(loopbackTarget("http://localhost:5173/app"), {
      hosts: ["127.0.0.1", "::1"],
      port: 5173,
    });
    assert.deepStrictEqual(loopbackTarget("http://studio.localhost/"), {
      hosts: ["127.0.0.1", "::1"],
      port: 80,
    });
    assert.deepStrictEqual(loopbackTarget("https://127.0.0.2:8443"), {
      hosts: ["127.0.0.2"],
      port: 8443,
    });
    assert.deepStrictEqual(loopbackTarget("http://[::1]:3000/"), { hosts: ["::1"], port: 3000 });
    assert.deepStrictEqual(loopbackTarget("http://0.0.0.0:8080"), {
      hosts: ["127.0.0.1"],
      port: 8080,
    });
    for (const url of ["https://example.com/", "http://192.168.1.4:3000/", "file:///tmp/a.html"]) {
      assert.strictEqual(loopbackTarget(url), null);
    }
  });

  it.effect("drops only loopback tabs every address refuses, checking each once", () =>
    Effect.gen(function* () {
      const probes: string[] = [];
      const refusedAt = new Set(["127.0.0.1:4000", "::1:4000", "127.0.0.1:5000"]);
      const dead = yield* findDeadLocalTabs(
        [
          tab("gone", "http://localhost:4000/"),
          tab("gone-too", "http://localhost:4000/other"),
          tab("ipv6-only", "http://localhost:5000/"),
          tab("remote", "https://example.com/"),
          tab("blank", null),
        ],
        (host, port) =>
          Effect.sync(() => {
            probes.push(`${host}:${port}`);
            return refusedAt.has(`${host}:${port}`);
          }),
      );
      assert.deepStrictEqual(
        dead.map((snapshot) => snapshot.tabId),
        ["gone", "gone-too"],
      );
      assert.deepStrictEqual(probes.toSorted(), [
        "127.0.0.1:4000",
        "127.0.0.1:5000",
        "::1:4000",
        "::1:5000",
      ]);
    }),
  );

  it.effect("calls a closed port refused and a listening one not", () =>
    Effect.gen(function* () {
      const { live, livePort, deadPort } = yield* ports;
      try {
        assert.isTrue(yield* connectionRefused("127.0.0.1", deadPort));
        assert.isFalse(yield* connectionRefused("127.0.0.1", livePort));
      } finally {
        live.close();
      }
    }),
  );
});
