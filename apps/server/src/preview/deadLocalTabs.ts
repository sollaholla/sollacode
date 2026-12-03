/**
 * Restored tabs whose local server is gone.
 *
 * Restarting Solla Code stops the dev servers chats started, so their tabs
 * came back as "connection refused" pages. As the server starts, before any
 * browser loads a tab, each restored tab on a loopback address is checked
 * with a TCP connect, and the ones nothing listens behind are dropped. Only a
 * definite refusal drops a tab: a timeout or any other error keeps it.
 */
import * as NodeNet from "node:net";

import type { PreviewSessionSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/** Loopback answers at once; this only bounds a firewall that drops the packet. */
const PROBE_TIMEOUT_MS = 400;
/** Errors that mean nothing can be listening on IPv6 loopback (no IPv6 here). */
const NO_IPV6_LOOPBACK = new Set(["EADDRNOTAVAIL", "ENETUNREACH", "EAFNOSUPPORT"]);

export interface LoopbackTarget {
  /** Every address the browser could reach the page on. */
  readonly hosts: ReadonlyArray<string>;
  readonly port: number;
}

/** Where a tab's page lives when it is on this machine's loopback, else null. */
export function loopbackTarget(url: string): LoopbackTarget | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  const host = parsed.hostname.toLowerCase();
  // A browser tries both families for localhost, so both must refuse.
  if (host === "localhost" || host.endsWith(".localhost")) {
    return { hosts: ["127.0.0.1", "::1"], port };
  }
  if (host === "[::1]") return { hosts: ["::1"], port };
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)) return { hosts: [host], port };
  if (host === "0.0.0.0") return { hosts: ["127.0.0.1"], port };
  return null;
}

const pageUrl = (snapshot: PreviewSessionSnapshot): string | null =>
  snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;

/** True only when the connection is refused: nothing listens there. */
export const connectionRefused = (host: string, port: number): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.createConnection({ host, port });
    let settled = false;
    const settle = (refused: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(refused));
    };
    socket.unref();
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => settle(false));
    socket.once("timeout", () => settle(false));
    socket.once("error", (cause: NodeJS.ErrnoException) =>
      settle(
        cause.code === "ECONNREFUSED" ||
          (host === "::1" && cause.code !== undefined && NO_IPV6_LOOPBACK.has(cause.code)),
      ),
    );
    return Effect.sync(() => {
      socket.destroy();
    });
  });

/**
 * The tabs to drop: on loopback, with every address refusing. Each address
 * and port is checked once, however many tabs share it.
 */
export const findDeadLocalTabs = Effect.fn("PreviewManager.findDeadLocalTabs")(function* (
  snapshots: ReadonlyArray<PreviewSessionSnapshot>,
  isRefused: (host: string, port: number) => Effect.Effect<boolean> = connectionRefused,
) {
  const targetOf = (snapshot: PreviewSessionSnapshot) => {
    const url = pageUrl(snapshot);
    return url === null ? null : loopbackTarget(url);
  };
  const keyOf = (target: LoopbackTarget) => `${target.hosts.join(",")}:${target.port}`;
  const targets = new Map<string, LoopbackTarget>();
  for (const snapshot of snapshots) {
    const target = targetOf(snapshot);
    if (target !== null) targets.set(keyOf(target), target);
  }
  const dead = new Set<string>();
  yield* Effect.forEach(
    targets,
    ([key, target]) =>
      Effect.forEach(target.hosts, (host) => isRefused(host, target.port), {
        concurrency: "unbounded",
      }).pipe(
        Effect.map((refusals) => {
          if (refusals.every(Boolean)) dead.add(key);
        }),
      ),
    { concurrency: 16, discard: true },
  );
  return snapshots.filter((snapshot) => {
    const target = targetOf(snapshot);
    return target !== null && dead.has(keyOf(target));
  });
});
