// @effect-diagnostics nodeBuiltinImport:off - Nearby discovery uses Node UDP and a private HTTP trust handshake.
// @effect-diagnostics globalTimers:off - Socket recovery and advertisements live for the desktop process lifetime.
// @effect-diagnostics globalTimersInEffect:off - Socket callbacks and pending HTTP responses require cancellable Node timers.
// @effect-diagnostics globalDate:off
// @effect-diagnostics globalDateInEffect:off
// @effect-diagnostics globalFetchInEffect:off - Pairing targets are dynamically discovered private-LAN origins.
// @effect-diagnostics globalFetch:off - Environment identity is fetched from the locally hosted descriptor.
// @effect-diagnostics preferSchemaOverJson:off - JSON is confined to the versioned private-LAN wire envelope.
import {
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type DesktopLanDiscoveryIssue,
  type DesktopLanDiscoveryState,
  type DesktopLanPairingApprovedEvent,
  type DesktopLanPairingCompletionInput,
  type DesktopLanPairingRequestInput,
  type DesktopLanPairingRequestResult,
  type DesktopLanPeer,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeCrypto from "node:crypto";
import * as NodeDgram from "node:dgram";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopNetworkInterfaces from "../backend/DesktopNetworkInterfaces.ts";

const LAN_DISCOVERY_PORT = 37_731;
const LAN_ADVERTISEMENT_INTERVAL_MS = 2_000;
const LAN_PEER_STALE_AFTER_MS = 8_000;
const LAN_DISCOVERY_RETRY_INTERVAL_MS = 5_000;
const LAN_PAIRING_TIMEOUT_MS = 120_000;
const LAN_PAIRING_BODY_MAX_BYTES = 64 * 1024;
const LAN_PAIRING_BODY_READ_TIMEOUT_MS = 5_000;
const LAN_PAIRING_SERVER_HEADERS_TIMEOUT_MS = 5_000;
const LAN_PAIRING_SERVER_REQUEST_TIMEOUT_MS = 10_000;
const LAN_ENVIRONMENT_DESCRIPTOR_TIMEOUT_MS = 3_000;
export const LAN_MAX_DISCOVERED_PEERS = 64;
const LAN_MAX_PENDING_INCOMING_PAIRINGS = 8;
const LAN_PAIRING_RATE_LIMIT_WINDOW_MS = 60_000;
const LAN_PAIRING_RATE_LIMIT_MAX_ATTEMPTS = 3;
const LAN_PAIRING_RATE_LIMIT_MAX_TRACKED_IPS = 256;
const LAN_LABEL_MAX_LENGTH = 80;

export const LanAdvertisement = Schema.Struct({
  type: Schema.Literal("solla-code-lan"),
  version: Schema.Literal(1),
  instanceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  environmentId: Schema.optionalKey(EnvironmentId),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  backendUrl: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  pairingPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
});
type LanAdvertisement = typeof LanAdvertisement.Type;
export const decodeLanAdvertisement = Schema.decodeUnknownOption(LanAdvertisement);
const decodeEnvironmentDescriptor = Schema.decodeUnknownOption(ExecutionEnvironmentDescriptor);

const IncomingLanPairingRequest = Schema.Struct({
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  instanceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  initiatorPairingUrl: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
});
type IncomingLanPairingRequest = typeof IncomingLanPairingRequest.Type;
const decodeIncomingLanPairingRequest = Schema.decodeUnknownOption(IncomingLanPairingRequest);

function ipv4ToInteger(address: string): number | null {
  const octets = address.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return null;
  }
  return octets.reduce((value, octet) => ((value << 8) | octet) >>> 0, 0);
}

function integerToIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
}

/**
 * Limited broadcast (`255.255.255.255`) can leave Windows through a virtual
 * hotspot adapter. Sending each subnet's directed broadcast lets the routing
 * table choose the matching physical adapter instead.
 */
export function lanBroadcastAddresses(
  networkInterfaces: ReturnType<typeof NodeOS.networkInterfaces>,
): ReadonlyArray<string> {
  const broadcasts = new Set<string>();
  for (const interfaceAddresses of Object.values(networkInterfaces)) {
    if (!interfaceAddresses) continue;
    for (const address of interfaceAddresses) {
      if (address.internal) continue;
      if (address.family !== "IPv4") continue;
      if (!DesktopNetworkInterfaces.isPrivateLanIpv4Address(address.address)) continue;
      const addressInteger = ipv4ToInteger(address.address);
      const netmaskInteger = ipv4ToInteger(address.netmask);
      if (addressInteger === null || netmaskInteger === null) continue;
      broadcasts.add(integerToIpv4((addressInteger | ~netmaskInteger) >>> 0));
    }
  }
  return [...broadcasts];
}

interface InternalLanPeer extends DesktopLanPeer {
  readonly pairingOrigin: string;
  readonly remoteAddress: string;
}

interface PendingIncomingPairing {
  readonly response: NodeHttp.ServerResponse;
  readonly timeout: NodeJS.Timeout;
}

interface NetworkResources {
  readonly httpServer: NodeHttp.Server;
}

export class DesktopLanPairingError extends Schema.TaggedErrorClass<DesktopLanPairingError>()(
  "DesktopLanPairingError",
  {
    operation: Schema.Literals([
      "start-discovery",
      "list-peers",
      "request-pairing",
      "complete-pairing",
      "read-request",
    ]),
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class DesktopLanDiscovery extends Context.Service<
  DesktopLanDiscovery,
  {
    readonly listPeers: Effect.Effect<ReadonlyArray<DesktopLanPeer>>;
    readonly getState: Effect.Effect<DesktopLanDiscoveryState>;
    readonly requestPairing: (
      input: DesktopLanPairingRequestInput,
    ) => Effect.Effect<DesktopLanPairingRequestResult, DesktopLanPairingError>;
    readonly completePairing: (
      input: DesktopLanPairingCompletionInput,
    ) => Effect.Effect<void, DesktopLanPairingError>;
  }
>()("@t3tools/desktop/network/DesktopLanDiscovery") {}

export function normalizeLanAddress(rawAddress: string): string {
  const trimmed = rawAddress.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const zoneIndex = unbracketed.indexOf("%");
  const withoutZone = zoneIndex >= 0 ? unbracketed.slice(0, zoneIndex) : unbracketed;
  return withoutZone.replace(/^::ffff:/u, "");
}

export function isPrivateLanAddress(rawAddress: string): boolean {
  const address = normalizeLanAddress(rawAddress);
  const ipVersion = NodeNet.isIP(address);
  if (ipVersion === 4) {
    const parts = address.split(".").map((part) => Number.parseInt(part, 10));
    if (
      parts.length !== 4 ||
      parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ) {
      return false;
    }
    const [first, second] = parts as [number, number, number, number];
    if (first === 127 || first === 10) return true;
    if (first === 192 && second === 168) return true;
    if (first === 169 && second === 254) return true;
    if (first === 172 && second >= 16 && second <= 31) return true;
    return first === 100 && second >= 64 && second <= 127;
  }
  if (ipVersion === 6) {
    if (address === "::1") return true;
    const firstHextetRaw = address.split(":", 1)[0];
    if (!firstHextetRaw) return false;
    const firstHextet = Number.parseInt(firstHextetRaw, 16);
    if (!Number.isInteger(firstHextet)) return false;
    // fc00::/7 (Unique Local) and fe80::/10 (Link-Local)
    return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
  }
  return false;
}

export function sanitizeLanDeviceLabel(rawLabel: string): string {
  const cleaned = [...rawLabel]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f ? " " : char;
    })
    .join("")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, LAN_LABEL_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : "A nearby device";
}

/**
 * Validates that a nearby pairing URL uses `http:`/`https:`, carries no
 * embedded credentials, uses a valid TCP port when explicit, targets the
 * `/pair` route, and binds directly to the verified private-LAN peer IP.
 */
export function validateLanPairingUrlForRemote(
  rawUrl: string,
  expectedRemoteAddress: string,
): string | null {
  const normalizedRemote = normalizeLanAddress(expectedRemoteAddress);
  if (!normalizedRemote || !isPrivateLanAddress(normalizedRemote)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  }
  const normalizedHost = normalizeLanAddress(parsed.hostname);
  if (normalizedHost !== normalizedRemote) return null;
  if (parsed.pathname !== "/pair" && !parsed.pathname.endsWith("/pair")) return null;
  return parsed.toString();
}

export function buildLanTrustPromptOptions(label: string) {
  const safeLabel = sanitizeLanDeviceLabel(label);
  return {
    type: "question" as const,
    title: "Trust nearby Solla Code?",
    message: `${safeLabel} wants to connect to this Solla Code instance.`,
    detail:
      "Trusting it adds each environment to the other device. Only approve devices you recognize on this private network.",
    buttons: ["Decline", "Trust and connect"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/**
 * Bounded per-IP sliding-window rate limiter preventing LAN peers from
 * flooding the desktop with repeated modal trust prompts.
 */
export class LanPairingRateLimiter {
  private readonly attemptsByIp = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxTrackedIps: number;

  constructor(options?: {
    readonly windowMs?: number;
    readonly maxAttempts?: number;
    readonly maxTrackedIps?: number;
  }) {
    this.windowMs = options?.windowMs ?? LAN_PAIRING_RATE_LIMIT_WINDOW_MS;
    this.maxAttempts = options?.maxAttempts ?? LAN_PAIRING_RATE_LIMIT_MAX_ATTEMPTS;
    this.maxTrackedIps = options?.maxTrackedIps ?? LAN_PAIRING_RATE_LIMIT_MAX_TRACKED_IPS;
  }

  allow(rawAddress: string, now = Date.now()): boolean {
    const key = normalizeLanAddress(rawAddress);
    if (!key) return false;
    const cutoff = now - this.windowMs;
    const existing = this.attemptsByIp.get(key);
    const recent = existing ? existing.filter((timestamp) => timestamp > cutoff) : [];
    if (recent.length >= this.maxAttempts) {
      this.attemptsByIp.set(key, recent);
      return false;
    }
    recent.push(now);
    this.attemptsByIp.delete(key);
    this.attemptsByIp.set(key, recent);
    this.prune(cutoff);
    return true;
  }

  private prune(cutoff: number): void {
    if (this.attemptsByIp.size <= this.maxTrackedIps) return;
    for (const [ip, timestamps] of this.attemptsByIp) {
      const remaining = timestamps.filter((timestamp) => timestamp > cutoff);
      if (remaining.length === 0) {
        this.attemptsByIp.delete(ip);
      } else {
        this.attemptsByIp.set(ip, remaining);
      }
    }
    while (this.attemptsByIp.size > this.maxTrackedIps) {
      const oldestKey = this.attemptsByIp.keys().next().value;
      if (oldestKey === undefined) break;
      this.attemptsByIp.delete(oldestKey);
    }
  }
}

export function pruneStaleLanPeers<T extends { readonly lastSeenAt: number }>(
  peers: Map<string, T>,
  now = Date.now(),
  staleAfterMs = LAN_PEER_STALE_AFTER_MS,
): void {
  const cutoff = now - staleAfterMs;
  for (const [peerId, peer] of peers) {
    if (peer.lastSeenAt < cutoff) {
      peers.delete(peerId);
    }
  }
}

/**
 * Inserts or refreshes a discovered peer while pruning stale entries and
 * capping total tracked peers to prevent unbounded memory growth under UDP floods.
 */
export function upsertBoundedLanPeer<
  T extends { readonly id: string; readonly lastSeenAt: number },
>(
  peers: Map<string, T>,
  peer: T,
  options?: {
    readonly now?: number;
    readonly maxPeers?: number;
    readonly staleAfterMs?: number;
  },
): void {
  const now = options?.now ?? peer.lastSeenAt;
  const maxPeers = options?.maxPeers ?? LAN_MAX_DISCOVERED_PEERS;
  const staleAfterMs = options?.staleAfterMs ?? LAN_PEER_STALE_AFTER_MS;
  pruneStaleLanPeers(peers, now, staleAfterMs);
  if (peers.has(peer.id)) {
    peers.delete(peer.id);
  }
  while (peers.size >= maxPeers) {
    const oldestKey = peers.keys().next().value;
    if (oldestKey === undefined) break;
    peers.delete(oldestKey);
  }
  peers.set(peer.id, peer);
}

export function createLanPairingRequestHandler<EDialog = never, ESend = never>(options: {
  readonly instanceId: string;
  readonly dialog: {
    readonly showMessageBox: (
      dialogOptions: ReturnType<typeof buildLanTrustPromptOptions>,
    ) => Effect.Effect<{ readonly response: number }, EDialog>;
  };
  readonly sendApprovedEvent: (event: DesktopLanPairingApprovedEvent) => Effect.Effect<void, ESend>;
  readonly pendingIncoming: Map<string, PendingIncomingPairing>;
  readonly removePending: (requestId: string) => void;
  readonly rateLimiter?: LanPairingRateLimiter;
  readonly now?: () => number;
}) {
  const rateLimiter = options.rateLimiter ?? new LanPairingRateLimiter();
  const now = options.now ?? (() => Date.now());
  let activePromptInFlight = false;

  return Effect.fn("desktop.lanDiscovery.handlePairingRequest")(function* (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
  ) {
    const remoteAddress = request.socket.remoteAddress ?? "";
    if (!isPrivateLanAddress(remoteAddress)) {
      respondJson(response, 403, { error: "Nearby pairing is limited to private networks." });
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/pair") {
      respondJson(response, 404, { error: "Not found." });
      return;
    }
    if (options.pendingIncoming.size >= LAN_MAX_PENDING_INCOMING_PAIRINGS) {
      respondJson(response, 429, { error: "Too many nearby pairing requests are in progress." });
      return;
    }
    if (activePromptInFlight) {
      respondJson(response, 429, {
        error: "Another nearby pairing request is already awaiting confirmation.",
      });
      return;
    }
    if (!rateLimiter.allow(remoteAddress, now())) {
      respondJson(response, 429, {
        error: "Too many nearby pairing requests from this device. Try again in a minute.",
      });
      return;
    }

    const rawBody = yield* Effect.tryPromise({
      try: () => readJsonBody(request),
      catch: (cause) =>
        new DesktopLanPairingError({
          operation: "read-request",
          detail: cause instanceof Error ? cause.message : "Invalid nearby pairing request.",
          cause,
        }),
    });
    const decoded = decodeIncomingLanPairingRequest(rawBody);
    if (Option.isNone(decoded) || decoded.value.instanceId === options.instanceId) {
      respondJson(response, 400, { error: "Invalid nearby pairing request." });
      return;
    }

    const pairingRequest = decoded.value;
    const validatedInitiatorUrl = validateLanPairingUrlForRemote(
      pairingRequest.initiatorPairingUrl,
      remoteAddress,
    );
    if (!validatedInitiatorUrl) {
      respondJson(response, 400, {
        error: "Nearby pairing URL must target the requesting device on this private network.",
      });
      return;
    }

    if (options.pendingIncoming.has(pairingRequest.requestId)) {
      respondJson(response, 409, { error: "That nearby pairing request is already pending." });
      return;
    }

    const safeLabel = sanitizeLanDeviceLabel(pairingRequest.label);
    activePromptInFlight = true;
    const decision = yield* options.dialog
      .showMessageBox(buildLanTrustPromptOptions(safeLabel))
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activePromptInFlight = false;
          }),
        ),
      );
    if (decision.response !== 1) {
      respondJson(response, 403, { error: "The other device declined the trust request." });
      return;
    }

    const timeout = setTimeout(() => {
      const pending = options.pendingIncoming.get(pairingRequest.requestId);
      if (!pending) return;
      respondJson(pending.response, 408, {
        error: "The trusted device did not finish pairing in time.",
      });
      options.removePending(pairingRequest.requestId);
    }, LAN_PAIRING_TIMEOUT_MS);
    options.pendingIncoming.set(pairingRequest.requestId, { response, timeout });
    response.once("close", () => {
      if (!response.writableEnded) options.removePending(pairingRequest.requestId);
    });

    const event: DesktopLanPairingApprovedEvent = {
      type: "approved-request",
      requestId: pairingRequest.requestId,
      initiatorLabel: safeLabel,
      initiatorPairingUrl: validatedInitiatorUrl,
    };
    yield* options.sendApprovedEvent(event);
  });
}

export function peerBackendUrl(
  advertisement: Pick<LanAdvertisement, "backendUrl">,
  remote: Pick<NodeDgram.RemoteInfo, "address">,
): string | null {
  const normalizedRemote = normalizeLanAddress(remote.address);
  if (!normalizedRemote || !isPrivateLanAddress(normalizedRemote)) return null;
  try {
    const url = new URL(advertisement.backendUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.port) {
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
    }
    const host = NodeNet.isIPv6(normalizedRemote) ? `[${normalizedRemote}]` : normalizedRemote;
    return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

function respondJson(response: NodeHttp.ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export async function readJsonBody(
  request: NodeHttp.IncomingMessage,
  timeoutMs = LAN_PAIRING_BODY_READ_TIMEOUT_MS,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    request.destroy(new Error("Nearby pairing request body timed out."));
  }, timeoutMs);
  timer.unref?.();
  try {
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > LAN_PAIRING_BODY_MAX_BYTES) {
        throw new Error("Nearby pairing request was too large.");
      }
      chunks.push(bytes);
    }
  } catch (cause) {
    if (timedOut) {
      throw new Error("Nearby pairing request body timed out.", { cause });
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function closeServer(server: NodeHttp.Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

function closeSocket(socket: NodeDgram.Socket | null): Promise<void> {
  return new Promise((resolve) => {
    if (!socket) {
      resolve();
      return;
    }
    try {
      socket.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function listenHttp(server: NodeHttp.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (cause: Error) => {
      server.off("listening", onListening);
      reject(cause);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Nearby pairing listener did not receive a TCP port."));
        return;
      }
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "0.0.0.0");
  });
}

function bindDiscoverySocket(socket: NodeDgram.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (cause: Error) => {
      socket.off("listening", onListening);
      reject(cause);
    };
    const onListening = () => {
      socket.off("error", onError);
      resolve();
    };
    socket.once("error", onError);
    socket.once("listening", onListening);
    socket.bind(LAN_DISCOVERY_PORT);
  });
}

function discoveryIssueOf(cause: unknown): DesktopLanDiscoveryIssue {
  const code =
    cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : null;
  if (code === "EACCES" || code === "EPERM") {
    return {
      kind: "permission-denied",
      title: "Local network permission is blocked",
      detail:
        "Allow Solla Code through the operating system firewall for the current network profile. Discovery retries automatically after permission is granted.",
    };
  }
  if (code === "EADDRINUSE") {
    return {
      kind: "port-unavailable",
      title: "Nearby discovery port is already in use",
      detail:
        "Another Solla Code process or application is using UDP port 37731. Close the older instance; this one will retry automatically.",
    };
  }
  if (
    code === "EADDRNOTAVAIL" ||
    code === "ENETDOWN" ||
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH"
  ) {
    return {
      kind: "network-unavailable",
      title: "No private network is available",
      detail:
        "Connect this device to Wi-Fi or Ethernet and keep Solla Code open. Nearby discovery retries automatically when the network returns.",
    };
  }
  return {
    kind: "unknown",
    title: "Nearby discovery needs attention",
    detail:
      cause instanceof Error
        ? `${cause.message} Solla Code will keep retrying automatically.`
        : "Solla Code will keep retrying nearby discovery automatically.",
  };
}

export function pairingRequestErrorDetail(cause: unknown): string {
  if (cause instanceof Error && cause.name === "AbortError") {
    return "The nearby trust request timed out. Keep Solla Code open on both devices, confirm the trust prompt, and try again.";
  }
  const message = cause instanceof Error ? cause.message : "";
  if (/declined|denied|cancelled/u.test(message.toLowerCase())) {
    return message;
  }
  const nestedCause =
    cause instanceof Error && "cause" in cause && cause.cause instanceof Error
      ? cause.cause
      : cause;
  const code =
    nestedCause instanceof Error && "code" in nestedCause && typeof nestedCause.code === "string"
      ? nestedCause.code
      : null;
  if (
    cause instanceof TypeError ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ETIMEDOUT"
  ) {
    return "The other device was discovered but could not be reached. Keep Solla Code open and allow it through the firewall for the current network profile, then try again.";
  }
  return message || "The nearby trust request failed.";
}

export const make = Effect.gen(function* () {
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const windows = yield* ElectronWindow.ElectronWindow;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const instanceId = NodeCrypto.randomUUID();
  const deviceLabel = NodeOS.hostname().trim() || "Solla Code Desktop";
  const peers = new Map<string, InternalLanPeer>();
  const pendingIncoming = new Map<string, PendingIncomingPairing>();
  let pairingPort = 0;
  let activeUdpSocket: NodeDgram.Socket | null = null;
  let advertisementInterval: NodeJS.Timeout | null = null;
  let retryInterval: NodeJS.Timeout | null = null;
  let discoveryStartPromise: Promise<void> | null = null;
  let discoveryIssue: DesktopLanDiscoveryIssue | null = null;
  let advertisedEnvironmentId: EnvironmentId | null = null;
  let advertisedEnvironmentEndpoint: string | null = null;
  let environmentDescriptorRequest: Promise<void> | null = null;
  let shuttingDown = false;

  const removePending = (requestId: string) => {
    const pending = pendingIncoming.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    pendingIncoming.delete(requestId);
  };

  const handlePairingRequest = createLanPairingRequestHandler({
    instanceId,
    dialog,
    sendApprovedEvent: (event) => windows.sendAll(IpcChannels.LAN_PAIRING_EVENT_CHANNEL, event),
    pendingIncoming,
    removePending,
  });

  const httpServer = NodeHttp.createServer((request, response) => {
    void runPromise(
      handlePairingRequest(request, response).pipe(
        Effect.catch((cause) =>
          Effect.sync(() => {
            respondJson(response, 500, {
              error: cause instanceof Error ? cause.message : "Nearby pairing failed.",
            });
          }),
        ),
      ),
    );
  });
  httpServer.headersTimeout = LAN_PAIRING_SERVER_HEADERS_TIMEOUT_MS;
  httpServer.requestTimeout = LAN_PAIRING_SERVER_REQUEST_TIMEOUT_MS;

  const handleAdvertisement = (message: Buffer, remote: NodeDgram.RemoteInfo) => {
    if (!isPrivateLanAddress(remote.address)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.toString("utf8")) as unknown;
    } catch {
      return;
    }
    const decoded = decodeLanAdvertisement(parsed);
    if (Option.isNone(decoded) || decoded.value.instanceId === instanceId) return;
    const backendUrl = peerBackendUrl(decoded.value, remote);
    if (!backendUrl) return;
    const normalizedRemote = normalizeLanAddress(remote.address);
    const formattedHost = normalizedRemote.includes(":")
      ? `[${normalizedRemote}]`
      : normalizedRemote;
    const now = Date.now();
    upsertBoundedLanPeer(
      peers,
      {
        id: decoded.value.instanceId,
        environmentId: decoded.value.environmentId ?? null,
        label: sanitizeLanDeviceLabel(decoded.value.label),
        backendUrl,
        lastSeenAt: now,
        pairingOrigin: `http://${formattedHost}:${decoded.value.pairingPort}`,
        remoteAddress: normalizedRemote,
      },
      { now },
    );
  };

  const advertise = (socket: NodeDgram.Socket) => {
    pruneStaleLanPeers(peers);
    void runPromise(serverExposure.getState)
      .then((state) => {
        if (!state.endpointUrl || socket !== activeUdpSocket) return;
        if (advertisedEnvironmentEndpoint !== state.endpointUrl) {
          advertisedEnvironmentEndpoint = state.endpointUrl;
          advertisedEnvironmentId = null;
          environmentDescriptorRequest = null;
        }
        if (advertisedEnvironmentId === null && environmentDescriptorRequest === null) {
          environmentDescriptorRequest = fetch(`${state.endpointUrl}/.well-known/t3/environment`, {
            signal: AbortSignal.timeout(LAN_ENVIRONMENT_DESCRIPTOR_TIMEOUT_MS),
          })
            .then(async (response) => {
              if (!response.ok) return;
              const descriptor = decodeEnvironmentDescriptor(await response.json());
              if (Option.isSome(descriptor)) {
                advertisedEnvironmentId = descriptor.value.environmentId;
              }
            })
            .catch(() => undefined)
            .finally(() => {
              environmentDescriptorRequest = null;
            });
        }
        const broadcastAddresses = lanBroadcastAddresses(NodeOS.networkInterfaces());
        if (broadcastAddresses.length === 0) {
          discoveryIssue = {
            kind: "network-unavailable",
            title: "No private network is available",
            detail:
              "Connect this device to private Wi-Fi or Ethernet. Solla Code will begin advertising automatically when the network returns.",
          };
          return;
        }
        discoveryIssue = null;
        const advertisement: LanAdvertisement = {
          type: "solla-code-lan",
          version: 1,
          instanceId,
          ...(advertisedEnvironmentId === null ? {} : { environmentId: advertisedEnvironmentId }),
          label: deviceLabel,
          backendUrl: state.endpointUrl,
          pairingPort,
        };
        const payload = Buffer.from(JSON.stringify(advertisement));
        for (const broadcastAddress of broadcastAddresses) {
          socket.send(payload, LAN_DISCOVERY_PORT, broadcastAddress, () => undefined);
        }
      })
      .catch((cause) => {
        discoveryIssue = discoveryIssueOf(cause);
      });
  };

  const stopActiveUdpSocket = (socket: NodeDgram.Socket, cause?: unknown) => {
    if (socket !== activeUdpSocket) return;
    activeUdpSocket = null;
    if (advertisementInterval) {
      clearInterval(advertisementInterval);
      advertisementInterval = null;
    }
    if (cause !== undefined) {
      discoveryIssue = discoveryIssueOf(cause);
    }
    void closeSocket(socket);
  };

  const ensureDiscoveryStarted = async (): Promise<void> => {
    if (shuttingDown || activeUdpSocket) return;
    if (discoveryStartPromise) return discoveryStartPromise;

    const start = async () => {
      const socket = NodeDgram.createSocket({ type: "udp4", reuseAddr: true });
      try {
        await bindDiscoverySocket(socket);
        socket.setBroadcast(true);
      } catch (cause) {
        discoveryIssue = discoveryIssueOf(cause);
        await closeSocket(socket);
        return;
      }
      if (shuttingDown) {
        await closeSocket(socket);
        return;
      }
      activeUdpSocket = socket;
      discoveryIssue = null;
      socket.on("message", handleAdvertisement);
      socket.on("error", (cause) => stopActiveUdpSocket(socket, cause));
      advertise(socket);
      advertisementInterval = setInterval(() => advertise(socket), LAN_ADVERTISEMENT_INTERVAL_MS);
    };

    discoveryStartPromise = start();
    try {
      await discoveryStartPromise;
    } finally {
      discoveryStartPromise = null;
    }
  };

  const resources = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (): Promise<NetworkResources> => {
        pairingPort = await listenHttp(httpServer);
        await ensureDiscoveryStarted();
        retryInterval = setInterval(() => {
          void ensureDiscoveryStarted();
        }, LAN_DISCOVERY_RETRY_INTERVAL_MS);
        return { httpServer };
      },
      catch: (cause) =>
        new DesktopLanPairingError({
          operation: "start-discovery",
          detail: "Could not start nearby Solla Code discovery.",
          cause,
        }),
    }),
    (active) =>
      Effect.promise(async () => {
        shuttingDown = true;
        if (retryInterval) clearInterval(retryInterval);
        if (advertisementInterval) clearInterval(advertisementInterval);
        for (const [requestId, pending] of pendingIncoming) {
          respondJson(pending.response, 503, { error: "Solla Code is shutting down." });
          removePending(requestId);
        }
        await Promise.all([closeSocket(activeUdpSocket), closeServer(active.httpServer)]);
      }),
  );
  void resources;

  const listPeers = Effect.sync(() => {
    const cutoff = Date.now() - LAN_PEER_STALE_AFTER_MS;
    const active: DesktopLanPeer[] = [];
    for (const [peerId, peer] of peers) {
      if (peer.lastSeenAt < cutoff) {
        peers.delete(peerId);
        continue;
      }
      active.push({
        id: peer.id,
        environmentId: peer.environmentId,
        label: peer.label,
        backendUrl: peer.backendUrl,
        lastSeenAt: peer.lastSeenAt,
      });
    }
    return active.toSorted((left, right) => left.label.localeCompare(right.label));
  });

  const getState = listPeers.pipe(
    Effect.map(
      (activePeers) =>
        ({
          status: activeUdpSocket && discoveryIssue === null ? "ready" : "retrying",
          peers: activePeers,
          issue: discoveryIssue,
        }) satisfies DesktopLanDiscoveryState,
    ),
  );

  const requestPairing = Effect.fn("desktop.lanDiscovery.requestPairing")(function* (
    input: DesktopLanPairingRequestInput,
  ) {
    const peer = peers.get(input.peerId);
    if (!peer || peer.lastSeenAt < Date.now() - LAN_PEER_STALE_AFTER_MS) {
      return yield* new DesktopLanPairingError({
        operation: "request-pairing",
        detail:
          "That nearby Solla Code instance is no longer available. Keep it open on the same private network and wait for it to reappear.",
      });
    }
    const requestId = NodeCrypto.randomUUID();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), LAN_PAIRING_TIMEOUT_MS);
    const result = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(`${peer.pairingOrigin}/v1/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId,
            instanceId,
            label: deviceLabel,
            initiatorPairingUrl: input.initiatorPairingUrl,
          } satisfies IncomingLanPairingRequest),
          signal: controller.signal,
        });
        const body = (await response.json()) as {
          readonly responderPairingUrl?: unknown;
          readonly error?: unknown;
        };
        if (!response.ok || typeof body.responderPairingUrl !== "string") {
          throw new Error(
            typeof body.error === "string" ? body.error : "The nearby trust request failed.",
          );
        }
        const validatedResponderUrl = validateLanPairingUrlForRemote(
          body.responderPairingUrl,
          peer.remoteAddress,
        );
        if (!validatedResponderUrl) {
          throw new Error(
            "The nearby device returned an invalid pairing URL for its private network address.",
          );
        }
        return {
          requestId,
          responderPairingUrl: validatedResponderUrl,
        } satisfies DesktopLanPairingRequestResult;
      },
      catch: (cause) =>
        new DesktopLanPairingError({
          operation: "request-pairing",
          detail: pairingRequestErrorDetail(cause),
          cause,
        }),
    }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timeout))));
    return result;
  });

  const completePairing = Effect.fn("desktop.lanDiscovery.completePairing")(function* (
    input: DesktopLanPairingCompletionInput,
  ) {
    const pending = pendingIncoming.get(input.requestId);
    if (!pending) {
      return yield* new DesktopLanPairingError({
        operation: "complete-pairing",
        detail: "The nearby pairing request is no longer active.",
      });
    }
    if (input.error) {
      respondJson(pending.response, 500, { error: input.error });
    } else if (input.responderPairingUrl) {
      respondJson(pending.response, 200, {
        responderPairingUrl: input.responderPairingUrl,
      });
    } else {
      respondJson(pending.response, 400, {
        error: "The trusted device did not provide a pairing credential.",
      });
    }
    removePending(input.requestId);
  });

  return DesktopLanDiscovery.of({
    listPeers,
    getState,
    requestPairing,
    completePairing,
  });
});

export const layer = Layer.effect(DesktopLanDiscovery, make);
