import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type { SharedThreadMultiplexer } from "./multiplexer.ts";
import type { ThreadSubmission } from "./types.ts";

export const MUX_MCP_SERVER_NAME = "shared-backend-mux";

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const MUX_MCP_TOOLS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "mux_list_active_threads",
    description:
      "List all currently admitted (active) user threads assigned to this shared backend along with live concurrency budget and queue counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "mux_read_thread",
    description:
      "Read full details, prompt, sandbox file path, and previous updates for one currently active threadId.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Exact thread ID (for example 'thread-01').",
        },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
  },
  {
    name: "mux_post_update",
    description:
      "Post an incremental progress update to one specific active threadId without completing it yet.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Exact active thread ID.",
        },
        progress: {
          type: "string",
          description: "Short status update for this specific thread only.",
        },
        status: {
          type: "string",
          enum: ["working", "waiting"],
          description: "Current thread activity state.",
        },
      },
      required: ["threadId", "progress"],
      additionalProperties: false,
    },
  },
  {
    name: "mux_complete_thread",
    description:
      "Post the complete final user-visible response for one active threadId, mark it completed, release its concurrency slot, and immediately receive any newly admitted queued threads.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: {
          type: "string",
          description: "Exact active thread ID to complete.",
        },
        response: {
          type: "string",
          description:
            "Complete final response strictly for this threadId only. Must include this thread's isolation token and required answer, and NEVER mention other thread IDs or tokens.",
        },
        summary: {
          type: "string",
          description: "Optional one-line completion summary.",
        },
      },
      required: ["threadId", "response"],
      additionalProperties: false,
    },
  },
  {
    name: "mux_get_status",
    description:
      "Inspect live multiplexer status: current maxActiveThreads limit, active/queued/completed counts, draining state, and any newly admitted threads.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function readJsonBody(req: NodeHttp.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return {};
  return JSON.parse(raw);
}

function writeJson(
  res: NodeHttp.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export interface StartedMuxServer {
  readonly url: string;
  readonly controlUrl: string;
  readonly port: number;
  readonly authToken: string;
  readonly authorizationHeader: string;
  readonly close: () => Promise<void>;
}

/**
 * Starts a local Streamable HTTP MCP server (`/mcp`) plus a live dynamic scaling
 * and monitoring control API (`/control/*`) bound exclusively to `127.0.0.1`.
 */
export async function startMuxMcpServer(options: {
  readonly multiplexer: SharedThreadMultiplexer;
  readonly port?: number;
  readonly authToken?: string;
}): Promise<StartedMuxServer> {
  const { multiplexer } = options;
  const authToken = options.authToken ?? NodeCrypto.randomBytes(24).toString("hex");
  const authorizationHeader = `Bearer ${authToken}`;
  const sessionId = `mux-${NodeCrypto.randomUUID()}`;

  const isAuthorized = (req: NodeHttp.IncomingMessage): boolean => {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const expected = Buffer.from(authorizationHeader);
    const actual = Buffer.from(header);
    return expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual);
  };

  const handleMcpToolCall = (
    toolName: string,
    args: Record<string, unknown>,
  ): { readonly isError: boolean; readonly payload: unknown } => {
    switch (toolName) {
      case "mux_list_active_threads":
        return { isError: false, payload: multiplexer.listActiveThreads() };

      case "mux_read_thread": {
        const threadId = asString(args.threadId);
        if (!threadId) {
          return {
            isError: true,
            payload: { code: "INVALID_ARGS", error: "threadId is required." },
          };
        }
        const res = multiplexer.readThread(threadId);
        return res.ok
          ? { isError: false, payload: res.data }
          : { isError: true, payload: { code: res.code, error: res.error } };
      }

      case "mux_post_update": {
        const threadId = asString(args.threadId);
        const progress = asString(args.progress);
        const rawStatus = asString(args.status);
        const status = rawStatus === "waiting" ? "waiting" : "working";
        if (!threadId || !progress) {
          return {
            isError: true,
            payload: { code: "INVALID_ARGS", error: "threadId and progress are required." },
          };
        }
        const res = multiplexer.postUpdate(threadId, progress, status);
        return res.ok
          ? { isError: false, payload: res.data }
          : { isError: true, payload: { code: res.code, error: res.error } };
      }

      case "mux_complete_thread": {
        const threadId = asString(args.threadId);
        const response = asString(args.response);
        const summary = asString(args.summary);
        if (!threadId || !response) {
          return {
            isError: true,
            payload: { code: "INVALID_ARGS", error: "threadId and response are required." },
          };
        }
        const res = multiplexer.completeThread(threadId, response, summary);
        return res.ok
          ? { isError: false, payload: res.data }
          : { isError: true, payload: { code: res.code, error: res.error } };
      }

      case "mux_get_status":
        return {
          isError: false,
          payload: {
            concurrency: multiplexer.getConcurrencySnapshot(),
            newlyAdmitted: multiplexer.consumeUnannouncedThreads(),
            scaleEventsCount: multiplexer.getScaleEvents().length,
          },
        };

      default:
        return {
          isError: true,
          payload: { code: "UNKNOWN_TOOL", error: `Unknown tool '${toolName}'.` },
        };
    }
  };

  const server = NodeHttp.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!isAuthorized(req)) {
        writeJson(res, 401, { error: "Unauthorized" });
        return;
      }

      // Streamable HTTP MCP endpoint
      if (url.pathname === "/mcp") {
        if (req.method === "GET") {
          res.writeHead(405, { allow: "POST, DELETE" }).end();
          return;
        }
        if (req.method === "DELETE") {
          res.writeHead(204).end();
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST, DELETE" }).end();
          return;
        }

        const body = asRecord(await readJsonBody(req)) as JsonRpcRequest | undefined;
        if (!body || typeof body.method !== "string") {
          writeJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid JSON-RPC request." },
          });
          return;
        }

        // JSON-RPC notifications have no id
        if (body.id === undefined) {
          res.writeHead(202).end();
          return;
        }

        const reqId = body.id;
        switch (body.method) {
          case "initialize": {
            const clientVersion = asString(body.params?.protocolVersion) ?? "2025-03-26";
            writeJson(
              res,
              200,
              {
                jsonrpc: "2.0",
                id: reqId,
                result: {
                  protocolVersion: clientVersion,
                  capabilities: { tools: {} },
                  serverInfo: { name: MUX_MCP_SERVER_NAME, version: "0.1.0" },
                },
              },
              { "mcp-session-id": sessionId },
            );
            return;
          }

          case "ping": {
            writeJson(res, 200, { jsonrpc: "2.0", id: reqId, result: {} });
            return;
          }

          case "tools/list": {
            writeJson(res, 200, {
              jsonrpc: "2.0",
              id: reqId,
              result: { tools: MUX_MCP_TOOLS },
            });
            return;
          }

          case "tools/call": {
            const toolName = asString(body.params?.name) ?? "";
            const toolArgs = asRecord(body.params?.arguments) ?? {};
            const outcome = handleMcpToolCall(toolName, toolArgs);
            writeJson(res, 200, {
              jsonrpc: "2.0",
              id: reqId,
              result: {
                isError: outcome.isError,
                content: [{ type: "text", text: JSON.stringify(outcome.payload) }],
              },
            });
            return;
          }

          default: {
            writeJson(res, 200, {
              jsonrpc: "2.0",
              id: reqId,
              error: { code: -32601, message: `Method not found: ${body.method}` },
            });
            return;
          }
        }
      }

      // Live dynamic scaling & observability control endpoints
      if (url.pathname === "/control/status" && req.method === "GET") {
        writeJson(res, 200, {
          concurrency: multiplexer.getConcurrencySnapshot(),
          scaleEvents: multiplexer.getScaleEvents(),
        });
        return;
      }

      if (url.pathname === "/control/threads" && req.method === "GET") {
        writeJson(res, 200, {
          threads: multiplexer.getAllThreads().map((t) => ({
            threadId: t.threadId,
            title: t.title,
            category: t.category,
            status: t.status,
            updatesPosted: t.updates.length,
            submittedAtMs: t.submittedAtMs,
            admittedAtMs: t.admittedAtMs,
            completedAtMs: t.completedAtMs,
          })),
        });
        return;
      }

      if (url.pathname === "/control/concurrency" && req.method === "POST") {
        const body = asRecord(await readJsonBody(req));
        const nextLimit = typeof body?.maxActiveThreads === "number" ? body.maxActiveThreads : NaN;
        const reason = asString(body?.reason) ?? "http_control";
        if (!Number.isInteger(nextLimit) || nextLimit < 1 || nextLimit > 100) {
          writeJson(res, 400, {
            error: "maxActiveThreads must be an integer between 1 and 100.",
          });
          return;
        }
        const scaled = multiplexer.setMaxActiveThreads(nextLimit, reason);
        writeJson(res, 200, scaled);
        return;
      }

      if (url.pathname === "/control/followup" && req.method === "POST") {
        const body = asRecord(await readJsonBody(req));
        const threadId = asString(body?.threadId);
        const prompt = asString(body?.prompt);
        const expectedSubstrings = Array.isArray(body?.expectedSubstrings)
          ? body.expectedSubstrings.filter((item): item is string => typeof item === "string")
          : [];
        const expectedArtifactSubstrings = Array.isArray(body?.expectedArtifactSubstrings)
          ? body.expectedArtifactSubstrings.filter(
              (item): item is string => typeof item === "string",
            )
          : undefined;
        if (!threadId || !prompt) {
          writeJson(res, 400, { error: "threadId and prompt are required." });
          return;
        }
        const followUpRes = multiplexer.enqueueFollowUp(threadId, {
          prompt,
          expectedSubstrings,
          ...(expectedArtifactSubstrings !== undefined ? { expectedArtifactSubstrings } : {}),
        });
        writeJson(res, followUpRes.ok ? 200 : 400, followUpRes);
        return;
      }

      if (url.pathname === "/control/submit" && req.method === "POST") {
        const body = asRecord(await readJsonBody(req));
        const threadId = asString(body?.threadId);
        const title = asString(body?.title) ?? threadId;
        const category = asString(body?.category) ?? "custom";
        const prompt = asString(body?.prompt);
        const isolationToken = asString(body?.isolationToken);
        const expectedSubstrings = Array.isArray(body?.expectedSubstrings)
          ? body.expectedSubstrings.filter((item): item is string => typeof item === "string")
          : [];
        const sandboxFilePath = asString(body?.sandboxFilePath);
        if (!threadId || !title || !prompt || !isolationToken) {
          writeJson(res, 400, {
            error: "threadId, prompt, and isolationToken are required.",
          });
          return;
        }
        const submission: ThreadSubmission = {
          threadId,
          title,
          category,
          prompt,
          isolationToken,
          expectedSubstrings,
          ...(sandboxFilePath !== undefined ? { sandboxFilePath } : {}),
        };
        const admitted = multiplexer.submitThread(submission);
        writeJson(res, 201, {
          admitted: admitted !== null,
          thread: admitted,
          concurrency: multiplexer.getConcurrencySnapshot(),
        });
        return;
      }

      writeJson(res, 404, { error: "Not found" });
    } catch (err) {
      writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as NodeNet.AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: `${baseUrl}/mcp`,
    controlUrl: `${baseUrl}/control`,
    port: addr.port,
    authToken,
    authorizationHeader,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
