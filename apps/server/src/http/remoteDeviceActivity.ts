// @effect-diagnostics nodeBuiltinImport:off - Reads Node request and socket counters on the raw server.
import type * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { isLoopbackHost } from "../startupAccess.ts";

/** How long after a remote device asked for something it still counts as loading. */
export const REMOTE_LOADING_MS = 10_000;
/** A socket that was sent this much between two looks was sent more than live updates. */
const BULK_SOCKET_BYTES = 64 * 1024;
/** Small, frequent requests a page makes while nobody waits for anything. */
const BACKGROUND_PATHS = ["/.well-known/", "/api/observability/"];

const isLoopbackAddress = (address: string | undefined) =>
  address !== undefined && isLoopbackHost(address.replace(/^::ffff:/u, ""));

/**
 * Whether a request came from another device. A local proxy such as Tailscale
 * Serve connects from this computer, and names the device in a header. The
 * header is only believed for scheduling, never for access.
 */
export function isRemoteDeviceRequest(request: NodeHttp.IncomingMessage): boolean {
  const forwarded = request.headers["x-forwarded-for"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",", 1)[0]?.trim();
  return !isLoopbackAddress(first || request.socket.remoteAddress);
}

/**
 * Tells background work that shares the internet connection, such as uploads
 * to a provider, when a phone or another computer is waiting for this one.
 */
export function makeRemoteDeviceActivity(now: () => number = () => performance.now()) {
  let loadingUntil = Number.NEGATIVE_INFINITY;
  const sockets = new Map<NodeNet.Socket, number>();
  const markLoading = () => {
    loadingUntil = now() + REMOTE_LOADING_MS;
  };
  return {
    noteRequest: (request: NodeHttp.IncomingMessage) => {
      if (BACKGROUND_PATHS.some((path) => request.url?.startsWith(path))) return;
      if (isRemoteDeviceRequest(request)) markLoading();
    },
    noteSocket: (request: NodeHttp.IncomingMessage, socket: NodeNet.Socket) => {
      if (!isRemoteDeviceRequest(request)) return;
      markLoading();
      sockets.set(socket, socket.bytesWritten);
      socket.once("close", () => sockets.delete(socket));
    },
    isLoading: (): boolean => {
      for (const [socket, seen] of sockets) {
        if (socket.bytesWritten - seen < BULK_SOCKET_BYTES) continue;
        sockets.set(socket, socket.bytesWritten);
        markLoading();
      }
      return now() < loadingUntil;
    },
  };
}

/** One per process, like the connection it is about. */
export const remoteDeviceActivity = makeRemoteDeviceActivity();
