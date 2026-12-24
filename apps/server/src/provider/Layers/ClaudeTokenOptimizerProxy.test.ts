// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalFetch:off - The abort test needs a caller-owned request signal.
// @effect-diagnostics globalTimers:off - A delayed socket reset reproduces a mid-stream transport failure.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";

import { ThreadId, TurnId } from "@t3tools/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS,
  claudeUpstreamRetryDelayMs,
  makeClaudeTransport,
  rememberReportedRequest,
  shouldReportTokenOptimizerSummary,
  startClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerApplied,
  type ClaudeTokenOptimizerProxy,
} from "./ClaudeTokenOptimizerProxy.ts";
import { makeClaudeUploadGovernor } from "./claudeUploadGovernor.ts";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).toReversed()) {
    await dispose();
  }
});

async function listen(server: NodeHttp.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test server did not bind to a TCP port.");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function postJson(
  url: string,
  body: unknown,
): Promise<{
  readonly status: number;
  readonly body: unknown;
}> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = NodeHttp.request(
      target,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "test-key",
        },
      },
      (res) => {
        void (async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of res) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
          });
        })().catch(reject);
      },
    );
    req.once("error", reject);
    req.end(JSON.stringify(body));
  });
}

describe("ClaudeTokenOptimizerProxy", () => {
  it("retries retryable upstream responses below the SDK until one succeeds", async () => {
    let requests = 0;
    const upstream = NodeHttp.createServer((_req, res) => {
      requests += 1;
      res.setHeader("content-type", "application/json");
      if (requests <= 2) {
        res.statusCode = 502;
        res.end(JSON.stringify({ error: "pxpipe upstream unreachable" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const retries: Array<{ attempt: number; delayMs: number; status: number | null }> = [];
    const upstreamFailures: Array<{ status: number; path: string }> = [];
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-invisible-retry"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-invisible-retry") },
      onApplied: () => undefined,
      onRetry: ({ attempt, delayMs, status }) => {
        retries.push({ attempt, delayMs, status });
      },
      onUpstreamFailure: ({ status, path }) => {
        upstreamFailures.push({ status, path });
      },
      initialRetryDelayMs: 1,
      maxRetryDelayMs: 1,
    });
    cleanup.push(() => proxy.close());

    const response = await postJson(`${proxy.baseUrl}/v1/messages`, { prompt: "one request" });
    expect(response).toEqual({ status: 200, body: { ok: true } });
    expect(requests).toBe(3);
    expect(retries).toEqual([
      { attempt: 1, delayMs: 1, status: 502 },
      { attempt: 2, delayMs: 1, status: 502 },
    ]);
    expect(upstreamFailures).toEqual([
      { status: 502, path: "/v1/messages" },
      { status: 502, path: "/v1/messages" },
    ]);
  });

  it("holds the request-level effort of an Auto session and leaves other requests alone", async () => {
    const received: Array<{ path: string; contentLength: number; bytes: number; body: unknown }> =
      [];
    const upstream = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        received.push({
          path: req.url ?? "",
          contentLength: Number(req.headers["content-length"]),
          bytes: raw.byteLength,
          body: JSON.parse(raw.toString("utf8")) as unknown,
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const state: Parameters<typeof startClaudeTokenOptimizerProxy>[0]["state"] = {
      enabled: false,
      activeTurnId: TurnId.make("turn-pinned-effort"),
      pinnedEffort: "high",
    };
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-pinned-effort"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state,
      onApplied: () => undefined,
    });
    cleanup.push(() => proxy.close());

    // A side request with no effort inside the conversation keeps its own value.
    const plain = {
      messages: [{ role: "user", content: "title?" }],
      output_config: { effort: "low" },
    };
    await postJson(`${proxy.baseUrl}/v1/messages`, plain);
    expect(received[0]?.body).toEqual(plain);
    expect(state.perMessageEffort).toBeUndefined();

    const conversation = {
      messages: [
        { role: "user", content: "Status?" },
        { role: "system", content: [], output_config: { effort: "low" } },
      ],
      output_config: { effort: "low" },
    };
    await postJson(`${proxy.baseUrl}/v1/messages?beta=true`, conversation);
    expect(received[1]?.body).toEqual({ ...conversation, output_config: { effort: "high" } });
    // The rewritten body is longer than the one the CLI sent.
    expect(received[1]?.contentLength).toBe(received[1]?.bytes);
    expect(state.perMessageEffort).toBe(true);

    await postJson(`${proxy.baseUrl}/v1/messages/count_tokens`, conversation);
    expect(received[2]?.body).toEqual(conversation);
  });

  it("retries an upstream reset after headers but before the first response byte", async () => {
    let requests = 0;
    const upstream = NodeHttp.createServer((_req, res) => {
      requests += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (requests === 1) {
        // Undici resolves fetch as soon as the headers arrive. If the proxy
        // commits those headers downstream before reading one body byte, this
        // reset becomes the CLI's terminal "Unable to connect ... ECONNRESET"
        // result instead of staying inside Solla's retry loop.
        res.flushHeaders();
        res.socket?.destroy();
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const retries: Array<{ attempt: number; status: number | null }> = [];
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-reset-before-first-byte"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-reset-before-first-byte") },
      onApplied: () => undefined,
      onRetry: ({ attempt, status }) => {
        retries.push({ attempt, status });
      },
      initialRetryDelayMs: 1,
      maxRetryDelayMs: 1,
    });
    cleanup.push(() => proxy.close());

    await expect(
      postJson(`${proxy.baseUrl}/v1/messages`, { prompt: "survive reset" }),
    ).resolves.toEqual({ status: 200, body: { ok: true } });
    expect(requests).toBe(2);
    expect(retries).toEqual([{ attempt: 1, status: null }]);
  });

  it("retries an upstream reset after a partial response without leaking it downstream", async () => {
    let requests = 0;
    const upstream = NodeHttp.createServer((_req, res) => {
      requests += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (requests === 1) {
        res.write('{"partial":');
        res.flushHeaders();
        NodeTimers.setTimeout(() => res.socket?.destroy(), 10);
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const retries: Array<{ attempt: number; status: number | null }> = [];
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-reset-mid-response"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-reset-mid-response") },
      onApplied: () => undefined,
      onRetry: ({ attempt, status }) => {
        retries.push({ attempt, status });
      },
      initialRetryDelayMs: 1,
      maxRetryDelayMs: 1,
    });
    cleanup.push(() => proxy.close());

    await expect(
      postJson(`${proxy.baseUrl}/v1/messages`, { prompt: "survive partial reset" }),
    ).resolves.toEqual({ status: 200, body: { ok: true } });
    expect(requests).toBe(2);
    expect(retries).toEqual([{ attempt: 1, status: null }]);
  });

  it("passes an event stream through as it arrives instead of holding it until the upstream closes", async () => {
    // Claude Code aborts a streaming request with "Request timed out" when no
    // response headers arrive within its first-byte window (5 minutes against a
    // local proxy). Holding the whole stream for replay meant every response
    // slower than that was discarded at minute five, so the CLI must receive the
    // head and the first event while the upstream is still producing.
    let releaseUpstream: (() => void) | undefined;
    const upstreamReleased = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    let upstreamEnded = false;
    const upstream = NodeHttp.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      void upstreamReleased.then(() => {
        upstreamEnded = true;
        res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      });
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-stream-through"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-stream-through") },
      onApplied: () => undefined,
    });
    cleanup.push(() => proxy.close());

    let sawFirstChunk: ((value: { status: number; chunk: string }) => void) | undefined;
    const firstChunk = new Promise<{ status: number; chunk: string }>((resolve) => {
      sawFirstChunk = resolve;
    });
    const fullBody = new Promise<string>((resolve, reject) => {
      const req = NodeHttp.request(
        new URL(`${proxy.baseUrl}/v1/messages`),
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "test-key" },
        },
        (res) => {
          const chunks: string[] = [];
          res.once("data", (chunk: Buffer | string) => {
            sawFirstChunk?.({ status: res.statusCode ?? 0, chunk: String(chunk) });
          });
          res.on("data", (chunk: Buffer | string) => chunks.push(String(chunk)));
          res.once("end", () => resolve(chunks.join("")));
          res.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end(JSON.stringify({ prompt: "stream me", stream: true }));
    });

    const first = await firstChunk;
    expect(upstreamEnded).toBe(false);
    expect(first.status).toBe(200);
    expect(first.chunk).toContain("message_start");

    releaseUpstream?.();
    await expect(fullBody).resolves.toContain("message_stop");
  });

  it("retries an upstream headers timeout and reports it before delivering the recovered response", async () => {
    let attempts = 0;
    const upstream = NodeHttp.createServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) return; // Leave headers pending until the transport deadline.
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ recovered: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );
    const retries: number[] = [];
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-headers-timeout"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-headers-timeout") },
      onApplied: () => undefined,
      onRetry: ({ status }) => {
        retries.push(status ?? 0);
      },
      upstreamHeadersTimeoutMs: 50,
      initialRetryDelayMs: 1,
    });
    cleanup.push(() => proxy.close());
    await expect(postJson(`${proxy.baseUrl}/v1/messages`, { prompt: "recover" })).resolves.toEqual({
      status: 200,
      body: { recovered: true },
    });
    expect(attempts).toBe(2);
    expect(retries).toEqual([504]);
  });

  it("ends an otherwise infinite retry loop when the caller aborts", async () => {
    const upstream = NodeHttp.createServer((_req, res) => {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "still unavailable" }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    let sawRetry: (() => void) | undefined;
    const retrying = new Promise<void>((resolve) => {
      sawRetry = resolve;
    });
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-abort-retry"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-abort-retry") },
      onApplied: () => undefined,
      onRetry: () => sawRetry?.(),
    });
    cleanup.push(() => proxy.close());

    const controller = new AbortController();
    const request = fetch(`${proxy.baseUrl}/v1/messages`, {
      method: "POST",
      body: JSON.stringify({ prompt: "wait" }),
      headers: { "content-type": "application/json" },
      signal: controller.signal,
    });
    await retrying;
    controller.abort();
    await expect(request).rejects.toThrow();
  });

  it("renders profitable Fable context, forwards the request, and persists preview pages", async () => {
    let forwardedBody: unknown;
    const upstream = NodeHttp.createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        forwardedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-fable-5",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      })();
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "solla-token-optimizer-"),
    );
    cleanup.push(() => NodeFS.rmSync(attachmentsDir, { recursive: true, force: true }));

    let resolveApplied: (event: ClaudeTokenOptimizerApplied) => void = () => undefined;
    const applied = new Promise<ClaudeTokenOptimizerApplied>((resolve) => {
      resolveApplied = resolve;
    });
    let proxy: ClaudeTokenOptimizerProxy | undefined;
    proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-token-optimizer"),
      attachmentsDir,
      upstream: upstreamUrl,
      state: {
        enabled: true,
        activeTurnId: TurnId.make("turn-token-optimizer"),
      },
      onApplied: resolveApplied,
    });
    cleanup.push(() => proxy?.close());

    const response = await postJson(`${proxy.baseUrl}/v1/messages`, {
      model: "claude-fable-5",
      max_tokens: 32,
      system: [
        {
          type: "text",
          text: "Repository instructions and API documentation. ".repeat(4_000),
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: "Say ok" }],
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ content: [{ text: "ok" }] });

    const result = await applied;
    expect(JSON.stringify(forwardedBody)).toContain('"type":"image"');
    expect(result.turnId).toBe("turn-token-optimizer");
    expect(result.pageCount).toBeGreaterThan(0);
    expect(result.compressedChars).toBeGreaterThan(100_000);
    expect(result.estimatedTokensSaved).toBeGreaterThan(0);
    expect(result.attachments).toHaveLength(result.pageCount);
    for (const attachment of result.attachments) {
      const pagePath = NodePath.join(attachmentsDir, `${attachment.id}.png`);
      expect(NodeFS.existsSync(pagePath)).toBe(true);
      // FABLE_RENDER_COLS + FABLE_RENDER_FONT legibility geometry: pages must
      // render at the reduced 240-col width in 6 px jetbrains-mono-10 cells
      // (2×4 px pad + 240 × 6 px = 1448 px), not pxpipe's 312-col / 1568 px
      // 5×8 Claude profile default. PNG dimensions live in the IHDR chunk at
      // byte offsets 16 (width) and 20 (height).
      const png = NodeFS.readFileSync(pagePath);
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      expect(width).toBeGreaterThan(0);
      expect(width).toBeLessThanOrEqual(1448);
      // 6×11 cells over a full 728 px page leave no 5×8 row grid: a full page
      // is 2×4 px pad + 65 × 11 px rows = 723 px, never the old 728 px shape.
      expect(height).toBeLessThanOrEqual(723);
    }
  });

  it("passes non-Fable Claude models through without rendering pages", async () => {
    let forwardedBody: unknown;
    const upstream = NodeHttp.createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        forwardedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "msg_test",
            type: "message",
            role: "assistant",
            model: "claude-opus-5",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
      })();
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "solla-token-optimizer-opus-"),
    );
    cleanup.push(() => NodeFS.rmSync(attachmentsDir, { recursive: true, force: true }));

    let appliedCount = 0;
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-token-optimizer-opus"),
      attachmentsDir,
      upstream: upstreamUrl,
      state: {
        enabled: true,
        activeTurnId: TurnId.make("turn-token-optimizer-opus"),
      },
      onApplied: () => {
        appliedCount += 1;
      },
    });
    cleanup.push(() => proxy.close());

    const originalSystemText = "Repository instructions and API documentation. ".repeat(4_000);
    const response = await postJson(`${proxy.baseUrl}/v1/messages`, {
      model: "claude-opus-5",
      max_tokens: 32,
      system: [{ type: "text", text: originalSystemText }],
      messages: [{ role: "user", content: "Say ok" }],
    });

    expect(response.status).toBe(200);
    expect(JSON.stringify(forwardedBody)).not.toContain('"type":"image"');
    expect(forwardedBody).toMatchObject({
      model: "claude-opus-5",
      system: [{ text: originalSystemText }],
    });
    expect(appliedCount).toBe(0);
    expect(NodeFS.readdirSync(attachmentsDir)).toEqual([]);
  });

  it("rejects oversized request bodies with 413 without forwarding upstream", async () => {
    let upstreamRequests = 0;
    const upstream = NodeHttp.createServer((_req, res) => {
      upstreamRequests += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) =>
          upstream.close((error) => (error ? reject(error) : resolve())),
        ),
    );

    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-oversized-body"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: false, activeTurnId: TurnId.make("turn-oversized-body") },
      onApplied: () => undefined,
      maxRequestBodyBytes: 256,
    });
    cleanup.push(() => proxy.close());

    const response = await postJson(`${proxy.baseUrl}/v1/messages`, {
      payload: "x".repeat(1024),
    });
    expect(response.status).toBe(413);
    expect(upstreamRequests).toBe(0);
  });

  it("bounds reportedRequests with FIFO eviction", () => {
    const reported = new Set<string>();
    expect(rememberReportedRequest(reported, "req-1", 3)).toBe(true);
    expect(rememberReportedRequest(reported, "req-1", 3)).toBe(false);
    expect(rememberReportedRequest(reported, "req-2", 3)).toBe(true);
    expect(rememberReportedRequest(reported, "req-3", 3)).toBe(true);
    expect(rememberReportedRequest(reported, "req-4", 3)).toBe(true);
    expect([...reported]).toEqual(["req-2", "req-3", "req-4"]);
  });
});

describe("shouldReportTokenOptimizerSummary", () => {
  it("reports the first result", () => {
    expect(shouldReportTokenOptimizerSummary(undefined, "Optimized 97 pages")).toBe(true);
  });

  it("suppresses an unchanged repeat", () => {
    // The optimizer runs per upstream request and its totals are cumulative, so
    // this identical line otherwise lands after every single tool call.
    const summary = "Optimized 97 pages · saved ~55,081.5 tokens";
    expect(shouldReportTokenOptimizerSummary(summary, summary)).toBe(false);
  });

  it("reports again once the totals move", () => {
    expect(
      shouldReportTokenOptimizerSummary(
        "Optimized 97 pages · saved ~55,081.5 tokens",
        "Optimized 98 pages · saved ~56,000 tokens",
      ),
    ).toBe(true);
  });
});

describe("claudeUpstreamRetryDelayMs", () => {
  it("backs off indefinitely without ever exceeding fifteen seconds", () => {
    expect([1, 2, 3, 4, 5, 6, 100].map((attempt) => claudeUpstreamRetryDelayMs(attempt))).toEqual([
      1_000,
      2_000,
      4_000,
      8_000,
      CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS,
      CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS,
      CLAUDE_UPSTREAM_RETRY_DELAY_CAP_MS,
    ]);
  });

  it("restores PXPIPE_GPT_PROFILES when the last active proxy closes", async () => {
    const previous = process.env["PXPIPE_GPT_PROFILES"];
    delete process.env["PXPIPE_GPT_PROFILES"];
    try {
      const proxy = await startClaudeTokenOptimizerProxy({
        threadId: ThreadId.make("thread-env-restore"),
        attachmentsDir: NodeOS.tmpdir(),
        upstream: "http://127.0.0.1:9",
        state: { enabled: false, activeTurnId: TurnId.make("turn-env-restore") },
        onApplied: () => undefined,
      });
      expect(process.env["PXPIPE_GPT_PROFILES"]).toContain("claude-fable-5");
      await proxy.close();
      expect(process.env["PXPIPE_GPT_PROFILES"]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env["PXPIPE_GPT_PROFILES"];
      else process.env["PXPIPE_GPT_PROFILES"] = previous;
    }
  });

  it("shares one Claude listener while routing each request and session close independently", async () => {
    const transport = makeClaudeTransport();
    const start = async (name: string) => {
      const upstream = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name }));
      });
      const url = await listen(upstream);
      cleanup.push(
        () =>
          new Promise<void>((resolve, reject) => {
            upstream.close((error) => (error ? reject(error) : resolve()));
            upstream.closeAllConnections();
          }),
      );
      const channel = await startClaudeTokenOptimizerProxy({
        threadId: ThreadId.make(name),
        attachmentsDir: NodeOS.tmpdir(),
        state: { enabled: false, activeTurnId: TurnId.make(name) },
        upstream: url,
        transport,
        onApplied: () => undefined,
      });
      cleanup.push(channel.close);
      return channel;
    };
    const [a, b] = await Promise.all([start("alpha"), start("beta")]);
    expect(new URL(a.baseUrl).origin).toBe(new URL(b.baseUrl).origin);
    expect(a.baseUrl).not.toBe(b.baseUrl);
    const request = (channel: ClaudeTokenOptimizerProxy) =>
      postJson(`${channel.baseUrl}/v1/messages`, { model: "test", messages: [] });
    const results = await Promise.all([request(a), request(b)]);
    expect(results.map((result) => result.body)).toEqual([{ name: "alpha" }, { name: "beta" }]);
    await a.close();
    expect((await request(a)).status).toBe(403);
    expect((await request(b)).body).toEqual({ name: "beta" });
    await b.close();
    const c = await start("gamma");
    expect((await request(c)).body).toEqual({ name: "gamma" });
  });

  it("never sends count_tokens baseline probes upstream for an Anthropic Messages request", async () => {
    const seenPaths: string[] = [];
    const upstream = NodeHttp.createServer((req, res) => {
      seenPaths.push(req.url ?? "?");
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) => {
          upstream.close((error) => (error ? reject(error) : resolve()));
          upstream.closeAllConnections();
        }),
    );
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-no-probes"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: upstreamUrl,
      state: { enabled: true, activeTurnId: TurnId.make("turn-no-probes") },
      onApplied: () => undefined,
    });
    cleanup.push(proxy.close);

    // A Claude-modeled Messages body is exactly what used to trigger the two
    // full-body /v1/messages/count_tokens baseline probes.
    const response = await postJson(`${proxy.baseUrl}/v1/messages`, {
      model: "claude-fable-5",
      max_tokens: 32,
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response.status).toBe(200);
    // Give any stray parallel probe a moment to land before asserting.
    await new Promise((resolve) => NodeTimers.setTimeout(resolve, 100));
    expect(seenPaths).toEqual(["/v1/messages"]);
  });

  it("shares the large-upload limit across sessions while small requests pass through", async () => {
    const arrivals: string[] = [];
    const upstream = NodeHttp.createServer((req, res) => {
      const label = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("s") ?? "?";
      arrivals.push(label);
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ label }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) => {
          upstream.close((error) => (error ? reject(error) : resolve()));
          upstream.closeAllConnections();
        }),
    );

    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      largeUploadThresholdBytes: 1024,
      maxQueueWaitMs: 10_000,
    });
    const admissions: Array<{ queuedMs: number; attempt: number; requestBytes: number }> = [];
    const transport = makeClaudeTransport();
    const start = async (name: string) => {
      const channel = await startClaudeTokenOptimizerProxy({
        threadId: ThreadId.make(name),
        attachmentsDir: NodeOS.tmpdir(),
        state: { enabled: false, activeTurnId: TurnId.make(name) },
        upstream: upstreamUrl,
        transport,
        uploadGovernor: governor,
        onUploadAdmitted: ({ queuedMs, attempt, requestBytes }) => {
          admissions.push({ queuedMs, attempt, requestBytes });
        },
        onApplied: () => undefined,
      });
      cleanup.push(channel.close);
      return channel;
    };
    const [a, b] = await Promise.all([start("upload-chat-a"), start("upload-chat-b")]);

    const largeBody = { prompt: "x".repeat(4096) };
    const first = await postJson(`${a.baseUrl}/v1/messages?s=first`, largeBody);
    expect(first.body).toEqual({ label: "first" });
    // Another upload is under way.
    const uploading = await governor.acquire(4096, new AbortController().signal);

    const queuedRequest = postJson(`${b.baseUrl}/v1/messages?s=queued`, largeBody);
    // A small request from the other session is never held behind the queue.
    const small = await postJson(`${b.baseUrl}/v1/messages?s=small`, { prompt: "hi" });
    expect(small.body).toEqual({ label: "small" });
    expect(arrivals).toEqual(["first", "small"]);
    expect(governor.queuedCount()).toBe(1);

    uploading.release();
    const queued = await queuedRequest;
    expect(queued.body).toEqual({ label: "queued" });
    expect(arrivals).toEqual(["first", "small", "queued"]);
    const expectedBytes = Buffer.byteLength(JSON.stringify(largeBody));
    expect(admissions.map(({ queuedMs, ...rest }) => ({ ...rest, waited: queuedMs > 0 }))).toEqual([
      { attempt: 1, requestBytes: expectedBytes, waited: false },
      { attempt: 1, requestBytes: expectedBytes, waited: true },
    ]);
  });

  it("frees the upload slot once the body is sent, before Claude answers", async () => {
    const largeBody = JSON.stringify({ prompt: "\u00e9".repeat(400_000) });
    let received: { length: string | undefined; chunked: string | undefined; body: string } | null =
      null;
    let answer = () => undefined as void;
    const upstream = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received = {
          length: req.headers["content-length"],
          chunked: req.headers["transfer-encoding"],
          body: Buffer.concat(chunks).toString("utf8"),
        };
        answer = () => {
          // The status must reach Claude Code: a sign-in error is not a lost connection.
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "sign in" }));
        };
      });
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      largeUploadThresholdBytes: 1024,
    });
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-upload-sent"),
      attachmentsDir: NodeOS.tmpdir(),
      state: { enabled: false, activeTurnId: TurnId.make("turn-upload-sent") },
      upstream: upstreamUrl,
      uploadGovernor: governor,
      onApplied: () => undefined,
    });
    cleanup.push(proxy.close);

    const request = postJson(`${proxy.baseUrl}/v1/messages`, JSON.parse(largeBody));
    await expect.poll(() => received).not.toBeNull();
    expect(received).toEqual({
      length: String(Buffer.byteLength(largeBody)),
      chunked: undefined,
      body: largeBody,
    });
    await expect.poll(() => governor.activeCount()).toBe(0);
    answer();
    expect((await request).status).toBe(401);
  });

  it("frees the upload slot when the client aborts an in-flight large upload", async () => {
    let sawRequest = () => undefined as void;
    const requestArrived = new Promise<void>((resolve) => {
      sawRequest = () => resolve();
    });
    // Never reads the body: the upload slot can only come back via the abort path.
    const upstream = NodeHttp.createServer(() => {
      sawRequest();
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.close(() => resolve());
          upstream.closeAllConnections();
        }),
    );
    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      largeUploadThresholdBytes: 1024,
    });
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-upload-abort"),
      attachmentsDir: NodeOS.tmpdir(),
      state: { enabled: false, activeTurnId: TurnId.make("turn-upload-abort") },
      upstream: upstreamUrl,
      uploadGovernor: governor,
      upstreamHeadersTimeoutMs: 2_000,
      onApplied: () => undefined,
    });
    cleanup.push(proxy.close);

    const target = new URL(`${proxy.baseUrl}/v1/messages`);
    const clientRequest = NodeHttp.request(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    clientRequest.on("error", () => undefined);
    clientRequest.end(JSON.stringify({ prompt: "z".repeat(16 * 1024 * 1024) }));
    await requestArrived;
    expect(governor.activeCount()).toBe(1);

    clientRequest.destroy();
    await expect.poll(() => governor.activeCount()).toBe(0);
    expect(governor.queuedCount()).toBe(0);
  });

  it("frees the upload slot when an attempt fails, instead of pinning it through the backoff", async () => {
    const arrivals: string[] = [];
    const upstream = NodeHttp.createServer((req, res) => {
      const label = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("s") ?? "?";
      arrivals.push(label);
      req.resume();
      res.writeHead(
        label === "flaky" && arrivals.filter((l) => l === "flaky").length === 1 ? 502 : 200,
        {
          "content-type": "application/json",
        },
      );
      res.end(JSON.stringify({ label }));
    });
    const upstreamUrl = await listen(upstream);
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) => {
          upstream.close((error) => (error ? reject(error) : resolve()));
          upstream.closeAllConnections();
        }),
    );

    const governor = makeClaudeUploadGovernor({
      maxConcurrentLargeUploads: 1,
      largeUploadThresholdBytes: 1024,
    });
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-upload-backoff"),
      attachmentsDir: NodeOS.tmpdir(),
      state: { enabled: false, activeTurnId: TurnId.make("turn-upload-backoff") },
      upstream: upstreamUrl,
      uploadGovernor: governor,
      initialRetryDelayMs: 200,
      maxRetryDelayMs: 200,
      onApplied: () => undefined,
    });
    cleanup.push(proxy.close);

    const largeBody = { prompt: "y".repeat(4096) };
    const flaky = postJson(`${proxy.baseUrl}/v1/messages?s=flaky`, largeBody);
    await expect.poll(() => arrivals).toContain("flaky");
    // While the failed attempt waits out its 200 ms backoff, the slot is free
    // for another large upload rather than pinned by the retry loop.
    const other = await postJson(`${proxy.baseUrl}/v1/messages?s=other`, largeBody);
    expect(other.body).toEqual({ label: "other" });
    expect((await flaky).body).toEqual({ label: "flaky" });
    expect(arrivals).toEqual(["flaky", "other", "flaky"]);
  });

  it("requires the per-session secret path prefix and rejects unauthenticated loopback requests", async () => {
    const proxy = await startClaudeTokenOptimizerProxy({
      threadId: ThreadId.make("thread-secret-prefix"),
      attachmentsDir: NodeOS.tmpdir(),
      upstream: "http://127.0.0.1:9",
      state: { enabled: false, activeTurnId: TurnId.make("turn-secret-prefix") },
      onApplied: () => undefined,
    });
    try {
      const origin = new URL(proxy.baseUrl).origin;
      expect(proxy.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{32}$/u);

      const missingPrefix = await postJson(`${origin}/v1/messages`, { prompt: "hi" });
      expect(missingPrefix.status).toBe(403);

      const wrongSecret = await postJson(`${origin}/s/${"0".repeat(32)}/v1/messages`, {
        prompt: "hi",
      });
      expect(wrongSecret.status).toBe(403);
    } finally {
      await proxy.close();
    }
  });
});
