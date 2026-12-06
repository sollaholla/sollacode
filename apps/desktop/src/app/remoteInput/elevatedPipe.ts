// @effect-diagnostics nodeBuiltinImport:off - Connecting to the Windows elevated remote-input named pipe needs raw node:net sockets.
// @effect-diagnostics globalTimers:off - The elevated pipe handshake uses a short transport timeout.
import * as NodeNet from "node:net";

import {
  getWindowsElevationPipeAuthToken,
  WINDOWS_ELEVATION_PIPE_PATH,
} from "../HostElevationManager.ts";
import type { RemoteInputPipeSession } from "./protocol.ts";

const ELEVATED_PIPE_HANDSHAKE_TIMEOUT_MS = 1_200;
export const ELEVATED_PIPE_RETRY_BACKOFF_MS = 5_000;
export const ELEVATED_PIPE_MISS_BACKOFF_MS = 10_000;

export async function connectDefaultWindowsElevatedPipe(): Promise<RemoteInputPipeSession | null> {
  const authToken = await getWindowsElevationPipeAuthToken();
  if (!authToken) return null;
  return new Promise((resolve) => {
    let settled = false;
    const socket = NodeNet.createConnection(WINDOWS_ELEVATION_PIPE_PATH);
    let handshakeBuffer = "";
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
      handshakeBuffer += String(chunk);
      const newline = handshakeBuffer.indexOf("\n");
      if (newline < 0) return;
      const firstLine = handshakeBuffer.slice(0, newline).trim();
      const remainder = handshakeBuffer.slice(newline + 1);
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

      const emitLines = () => {
        if (!lineHandler) return;
        let idx = pending.indexOf("\n");
        while (idx >= 0) {
          const line = pending.slice(0, idx).trim();
          pending = pending.slice(idx + 1);
          if (line.length > 0) lineHandler(line);
          idx = pending.indexOf("\n");
        }
      };

      const handleClose = () => {
        if (closed) return;
        closed = true;
        closeHandler?.();
      };

      socket.on("data", (chunk: Buffer | string) => {
        pending += String(chunk);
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
    };

    socket.once("error", onHandshakeError);
    socket.once("end", onHandshakeEnd);
    socket.on("data", onHandshakeData);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ kind: "remote-input-session", authToken })}\n`);
    });
  });
}
