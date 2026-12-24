// @effect-diagnostics nodeBuiltinImport:off - Exercises plain Node code.
import type * as NodeHttp from "node:http";
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";

import { expect, it } from "vite-plus/test";

import { makeRemoteDeviceActivity, REMOTE_LOADING_MS } from "./remoteDeviceActivity.ts";

const request = (url: string, remoteAddress: string, forwardedFor?: string) =>
  ({
    url,
    headers: forwardedFor === undefined ? {} : { "x-forwarded-for": forwardedFor },
    socket: { remoteAddress },
  }) as unknown as NodeHttp.IncomingMessage;

it("counts a remote device's requests, not this computer's or background ones", () => {
  let now = 0;
  const activity = makeRemoteDeviceActivity(() => now);
  activity.noteRequest(request("/", "::ffff:127.0.0.1"));
  activity.noteRequest(request("/", "::1"));
  activity.noteRequest(request("/.well-known/t3/environment", "192.0.2.4"));
  expect(activity.isLoading()).toBe(false);

  activity.noteRequest(request("/assets/app.js", "127.0.0.1", "192.0.2.4, 127.0.0.1"));
  expect(activity.isLoading()).toBe(true);
  now += REMOTE_LOADING_MS;
  expect(activity.isLoading()).toBe(false);
  activity.noteRequest(request("/", "192.0.2.4"));
  expect(activity.isLoading()).toBe(true);
});

it("counts a chat being sent over a live connection, not small updates", () => {
  let now = 0;
  const activity = makeRemoteDeviceActivity(() => now);
  const socket = Object.assign(new NodeEvents.EventEmitter(), { bytesWritten: 0 });
  activity.noteSocket(request("/ws", "192.0.2.4"), socket as unknown as NodeNet.Socket);
  now += REMOTE_LOADING_MS;
  socket.bytesWritten += 2_000;
  expect(activity.isLoading()).toBe(false);
  socket.bytesWritten += 200_000;
  expect(activity.isLoading()).toBe(true);
  now += REMOTE_LOADING_MS;
  socket.emit("close");
  socket.bytesWritten += 200_000;
  expect(activity.isLoading()).toBe(false);
});
