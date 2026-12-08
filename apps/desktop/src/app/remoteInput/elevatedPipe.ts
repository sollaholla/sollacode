// @effect-diagnostics nodeBuiltinImport:off - Connecting to the Windows elevated remote-input named pipe needs raw node:net sockets.
// @effect-diagnostics globalTimers:off - The elevated pipe handshake uses a short transport timeout.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import {
  computeWindowsElevationChallengeProof,
  getWindowsElevationPipeAuthToken,
  verifyWindowsElevationServerProof,
  WINDOWS_ELEVATION_PIPE_PATH,
} from "../hostElevationWindows.ts";
import type { RemoteInputPipeSession } from "./protocol.ts";

const ELEVATED_PIPE_HANDSHAKE_TIMEOUT_MS = 1_200;
const MAX_ELEVATED_PIPE_HANDSHAKE_BYTES = 16 * 1024;
const MAX_ELEVATED_PIPE_PENDING_BYTES = 256 * 1024;
export const ELEVATED_PIPE_RETRY_BACKOFF_MS = 5_000;
export const ELEVATED_PIPE_MISS_BACKOFF_MS = 10_000;

export async function connectDefaultWindowsElevatedPipe(options?: {
  readonly pipePath?: string;
  readonly userDataDir?: string;
}): Promise<RemoteInputPipeSession | null> {
  const authToken = await getWindowsElevationPipeAuthToken(options?.userDataDir);
  if (!authToken) return null;
  const clientNonce = NodeCrypto.randomBytes(16).toString("hex");
  const pipePath = options?.pipePath ?? WINDOWS_ELEVATION_PIPE_PATH;
  return new Promise((resolve) => {
    let settled = false;
    const socket = NodeNet.createConnection(pipePath);
    let handshakeStage: "challenge" | "ready" = "challenge";
    let handshakeBuffer = "";
    let handshakeBytes = 0;
    const finish = (session: RemoteInputPipeSession | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!session) {
        try {
          socket.destroy();
        } catch {
          // Ignore teardown errors on failed handshake.
        }
      }
      resolve(session);
    };
    const timer = setTimeout(() => finish(null), ELEVATED_PIPE_HANDSHAKE_TIMEOUT_MS);

    const onHandshakeError = () => finish(null);
    const onHandshakeEnd = () => finish(null);
    const onHandshakeData = (chunk: Buffer | string) => {
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
      handshakeBytes += chunkBytes;
      if (handshakeBytes > MAX_ELEVATED_PIPE_HANDSHAKE_BYTES) {
        finish(null);
        return;
      }
      handshakeBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");

      for (;;) {
        if (settled) return;
        const newline = handshakeBuffer.indexOf("\n");
        if (newline < 0) return;
        const firstLine = handshakeBuffer.slice(0, newline).trim();
        handshakeBuffer = handshakeBuffer.slice(newline + 1);
        handshakeBytes = Buffer.byteLength(handshakeBuffer, "utf8");

        if (handshakeStage === "challenge") {
          let parsed: {
            readonly ok?: unknown;
            readonly serverNonce?: unknown;
            readonly serverProof?: unknown;
          };
          try {
            parsed = JSON.parse(firstLine) as typeof parsed;
          } catch {
            finish(null);
            return;
          }
          if (
            parsed.ok !== true ||
            !verifyWindowsElevationServerProof(
              authToken,
              clientNonce,
              parsed.serverNonce,
              parsed.serverProof,
            )
          ) {
            finish(null);
            return;
          }
          const clientProof = computeWindowsElevationChallengeProof(
            authToken,
            "solla-elev-client",
            clientNonce,
            parsed.serverNonce,
          );
          handshakeStage = "ready";
          socket.write(`${JSON.stringify({ kind: "remote-input-session", clientProof })}\n`);
          continue;
        }

        const remainder = handshakeBuffer;
        socket.off("data", onHandshakeData);
        socket.off("error", onHandshakeError);
        socket.off("end", onHandshakeEnd);
        try {
          const parsed = JSON.parse(firstLine) as {
            readonly ok?: unknown;
            readonly ready?: unknown;
          };
          if (parsed.ok !== true || parsed.ready !== true) {
            finish(null);
            return;
          }
        } catch {
          finish(null);
          return;
        }

        let lineHandler: ((line: string) => void) | null = null;
        let closeHandler: (() => void) | null = null;
        let closed = false;
        let pending = remainder;
        let pendingBytes = Buffer.byteLength(pending, "utf8");

        const handleClose = () => {
          if (closed) return;
          closed = true;
          closeHandler?.();
        };

        const emitLines = () => {
          if (!lineHandler) return;
          let idx = pending.indexOf("\n");
          while (idx >= 0) {
            const line = pending.slice(0, idx).trim();
            pending = pending.slice(idx + 1);
            pendingBytes = Buffer.byteLength(pending, "utf8");
            if (line.length > 0) lineHandler(line);
            idx = pending.indexOf("\n");
          }
        };

        socket.on("data", (streamChunk: Buffer | string) => {
          const streamBytes =
            typeof streamChunk === "string"
              ? Buffer.byteLength(streamChunk, "utf8")
              : streamChunk.length;
          pendingBytes += streamBytes;
          if (pendingBytes > MAX_ELEVATED_PIPE_PENDING_BYTES) {
            try {
              socket.destroy();
            } catch {
              // Ignore teardown errors.
            }
            handleClose();
            return;
          }
          pending += typeof streamChunk === "string" ? streamChunk : streamChunk.toString("utf8");
          emitLines();
        });
        socket.once("error", handleClose);
        socket.once("close", handleClose);
        socket.once("end", handleClose);

        finish({
          writeLine: (line, onError) => {
            socket.write(`${line}\n`, (cause) => {
              if (cause) onError(cause);
            });
          },
          onLine: (handler) => {
            lineHandler = handler;
            emitLines();
          },
          onClose: (handler) => {
            closeHandler = handler;
            if (closed) handler();
          },
          close: () => {
            closed = true;
            try {
              socket.end();
              socket.destroy();
            } catch {
              // Ignore teardown errors.
            }
          },
        });
        return;
      }
    };

    socket.once("error", onHandshakeError);
    socket.once("end", onHandshakeEnd);
    socket.on("data", onHandshakeData);
    socket.once("connect", () => {
      // Authenticate the pipe server before revealing client proof or opening an input session.
      socket.write(`${JSON.stringify({ kind: "challenge", clientNonce })}\n`);
    });
  });
}
