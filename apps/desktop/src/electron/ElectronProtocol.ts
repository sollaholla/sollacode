// @effect-diagnostics globalTimers:off - The remote asset deadline is cleared as soon as the host answers, so a long video keeps streaming.
import { isTailscaleIpv4Address } from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// @effect-diagnostics-next-line nodeBuiltinImport:off - The Electron protocol handler needs a dedicated socket pool and a native streaming response.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Tailnet HTTPS assets use the same streaming transport as the local HTTP backend.
import * as NodeHttps from "node:https";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

export const DESKTOP_HOST = "app";
export const DESKTOP_PRODUCTION_SCHEME = "sollacode";
export const DESKTOP_DEVELOPMENT_SCHEME = "t3code-dev";
export const DESKTOP_REMOTE_ASSET_PROXY_PATH = "/__solla/remote-asset";
export const DESKTOP_REMOTE_ARTIFACT_PROXY_PATH = "/__solla/remote-artifact";
export const DESKTOP_REMOTE_ASSET_CACHE_CONTROL = "private, max-age=300, immutable";
/**
 * How long a remote host's asset may take to start answering. Neither Chromium
 * nor `net.fetch` time a custom-protocol request out, so a stalled connection
 * to another computer left every image behind it pending forever: blank tiles
 * that never errored and never retried. A host makes a thumbnail in a few
 * seconds and starts streaming an original at once, so this only cuts off
 * requests that are not coming back.
 */
export const DESKTOP_REMOTE_ASSET_RESPONSE_DEADLINE_MS = 30_000;

export function getDesktopScheme(isDevelopment: boolean): string {
  return isDevelopment ? DESKTOP_DEVELOPMENT_SCHEME : DESKTOP_PRODUCTION_SCHEME;
}

export function getDesktopOrigin(isDevelopment: boolean): string {
  return `${getDesktopScheme(isDevelopment)}://${DESKTOP_HOST}`;
}

export function getDesktopUrl(isDevelopment: boolean): string {
  return `${getDesktopOrigin(isDevelopment)}/`;
}

export class ElectronProtocolRegistrationError extends Schema.TaggedErrorClass<ElectronProtocolRegistrationError>()(
  "ElectronProtocolRegistrationError",
  {
    scheme: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to register Electron protocol scheme "${this.scheme}".`;
  }
}

export class ElectronProtocolUnregistrationError extends Schema.TaggedErrorClass<ElectronProtocolUnregistrationError>()(
  "ElectronProtocolUnregistrationError",
  {
    scheme: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to unregister Electron protocol scheme "${this.scheme}".`;
  }
}

export interface DesktopProtocolRegistrationInput {
  readonly scheme: string;
  readonly targetOrigin: URL;
  readonly backendOrigin: URL;
  /** Only enabled in local Vite HMR dev mode for `@react-refresh` preamble injection. */
  readonly allowDevInlineScripts?: boolean | undefined;
  /**
   * Authorizes which remote origins `/__solla/remote-asset` and
   * `/__solla/remote-artifact/*` may proxy. When supplied, unregistered origins
   * are rejected with 403 to prevent SSRF via the Electron protocol loader.
   */
  readonly isAllowedRemoteOrigin?: ((origin: string) => boolean | Promise<boolean>) | undefined;
}

export class ElectronProtocol extends Context.Service<
  ElectronProtocol,
  {
    readonly registerDesktopProtocol: (
      input: DesktopProtocolRegistrationInput,
    ) => Effect.Effect<void, ElectronProtocolRegistrationError, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronProtocol") {}

export function makeDesktopContentSecurityPolicy(input: DesktopProtocolRegistrationInput): string {
  // Chromium does not consistently treat Electron custom schemes as matching
  // `'self'` unless they are registered as privileged before app startup. Keep
  // executable resources constrained to our app-controlled scheme; the
  // protocol handler below additionally rejects every host except `app`.
  const appSchemeSource = `${input.scheme}:`;
  const scriptSources = [
    "'self'",
    appSchemeSource,
    ...(input.allowDevInlineScripts === true ? ["'unsafe-inline'"] : []),
    // Required for locally bundled ONNX Runtime WebAssembly compilation.
    // This does not permit JavaScript string evaluation like `'unsafe-eval'`.
    "'wasm-unsafe-eval'",
  ];

  // The renderer connects directly to user-configured environments in addition to
  // the local backend. Those environment origins are not known when this response
  // policy is created, so restrict connections by supported network schemes.
  const connectSources = ["'self'", "http:", "https:", "ws:", "wss:"];

  return [
    `default-src 'self' ${appSchemeSource}`,
    `script-src ${scriptSources.join(" ")}`,
    `connect-src ${connectSources.join(" ")}`,
    `img-src 'self' ${appSchemeSource} blob: data: http: https:`,
    `style-src 'self' ${appSchemeSource} 'unsafe-inline'`,
    `font-src 'self' ${appSchemeSource} data:`,
    `worker-src 'self' ${appSchemeSource} blob:`,
    `frame-src 'self' ${appSchemeSource}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

const REMOTE_ASSET_SANDBOX_CSP =
  "default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline'; sandbox";
const FALLBACK_SANDBOX_CSP = "default-src 'none'; sandbox";
export const DESKTOP_SANDBOXED_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), serial=(), bluetooth=(), clipboard-read=(), pointer-lock=()";

function hasSandboxDirective(csp: string): boolean {
  return /(?:^|;)\s*sandbox(?:\s|;|$)/iu.test(csp);
}

function withContentSecurityPolicy(response: Response, policy: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", policy);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Applies `fallbackPolicy` only when upstream did not already declare a
 * `Content-Security-Policy`, so stricter server-supplied `sandbox` policies on
 * `/api/assets/*` or `/api/view/*` are never weakened into the privileged
 * desktop renderer CSP.
 */
function withPreservedOrDefaultContentSecurityPolicy(
  response: Response,
  fallbackPolicy: string,
): Response {
  if (response.headers.has("Content-Security-Policy")) {
    return response;
  }
  return withContentSecurityPolicy(response, fallbackPolicy);
}

/**
 * Guarantees every `/__solla/remote-asset` response stays sandboxed and never
 * inherits the privileged Electron renderer CSP.
 */
function withRemoteAssetSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  const existingCsp = headers.get("Content-Security-Policy");
  if (!existingCsp || !hasSandboxDirective(existingCsp)) {
    headers.set("Content-Security-Policy", REMOTE_ASSET_SANDBOX_CSP);
  }
  headers.set("Permissions-Policy", DESKTOP_SANDBOXED_PERMISSIONS_POLICY);
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withRemoteAssetCachePolicy(response: Response, requestUrl: URL): Response {
  const revision = requestUrl.searchParams.get("solla_revision")?.trim();
  if (!revision || !response.ok) return response;

  const headers = new Headers(response.headers);
  // The host correctly marks workspace files as no-store because a path is
  // mutable. The renderer adds a content revision to remote previews, making
  // that proxy URL immutable for a short window while a new message/revision
  // naturally produces a different cache key.
  headers.set("Cache-Control", DESKTOP_REMOTE_ASSET_CACHE_CONTROL);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Untrusted user/workspace files directly or via relay that must never inherit app CSP. */
const UNTRUSTED_FILE_PROXY_PATH_PATTERN =
  /^(?:\/api\/relay\/[^/]+)?\/api\/(?:assets|view)(?:\/|$)/u;

function normalizeDesktopProxyPath(rawPathname: string): string | null {
  if (!rawPathname.startsWith("/")) return null;
  const segments: Array<string> = [];
  for (const segment of rawPathname.split("/")) {
    if (segment.length === 0) continue;
    try {
      const decoded = decodeURIComponent(segment);
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("\0")
      ) {
        return null;
      }
      segments.push(decoded.toLowerCase());
    } catch {
      return null;
    }
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

export function isUntrustedFileProxyPath(pathname: string): boolean {
  const normalized = normalizeDesktopProxyPath(pathname);
  // Fail closed on malformed/encoded-separator paths so they never inherit the app CSP.
  return normalized === null || UNTRUSTED_FILE_PROXY_PATH_PATTERN.test(normalized);
}

/**
 * Identifies any same-origin desktop path that serves untrusted workspace
 * files, remote assets, or sandboxed HTML artifacts. Such paths must never be
 * navigated to as a top-level renderer document, granted privileged IPC, or
 * treated as a trusted application page for Electron permissions.
 */
export function isUntrustedDesktopContentPath(pathname: string): boolean {
  // Custom-scheme origin strings passed to Electron's permission check handler
  // (e.g. `sollacode://app`) parse with an empty pathname rather than `"/"`.
  if (pathname === "") return false;
  if (/^\/[/\\]/u.test(pathname)) return true;
  const normalized = normalizeDesktopProxyPath(pathname);
  if (normalized === null) return true;
  return (
    UNTRUSTED_FILE_PROXY_PATH_PATTERN.test(normalized) ||
    normalized === DESKTOP_REMOTE_ASSET_PROXY_PATH ||
    normalized.startsWith(`${DESKTOP_REMOTE_ASSET_PROXY_PATH}/`) ||
    normalized === DESKTOP_REMOTE_ARTIFACT_PROXY_PATH ||
    normalized.startsWith(`${DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/`)
  );
}

function withUntrustedFileSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  const existingCsp = headers.get("Content-Security-Policy");
  const contentType = (headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const isPdf = contentType === "application/pdf";
  if (!existingCsp || (!isPdf && !hasSandboxDirective(existingCsp))) {
    headers.set("Content-Security-Policy", FALLBACK_SANDBOX_CSP);
  }
  headers.set("Permissions-Policy", DESKTOP_SANDBOXED_PERMISSIONS_POLICY);
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Signed asset links, at the root or under the relay of the host that reaches them. */
const REMOTE_ASSET_PATH_PATTERN = /^(?:\/api\/relay\/[^/]+)?\/api\/assets\//u;
const REMOTE_ARTIFACT_ROOT_PATTERN =
  /^(?:\/api\/relay\/[^/]+)?\/api\/assets\/[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+\/$/u;

function hasSafeProxyTargetPathname(rawPathname: string): boolean {
  if (!rawPathname.startsWith("/") || /^\/[/\\]/u.test(rawPathname)) return false;
  for (const segment of rawPathname.split("/")) {
    if (segment.length === 0) continue;
    let decoded = segment;
    for (let pass = 0; pass < 2; pass += 1) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        return false;
      }
      if (
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        decoded.includes("\0")
      ) {
        return false;
      }
    }
  }
  return true;
}

function extractRawHttpPathname(rawUrl: string): string | null {
  const match = /^https?:\/\/[^/?#]+(\/[^?#]*)/iu.exec(rawUrl);
  return match?.[1] ?? null;
}

export function resolveRemoteAssetProxyTarget(requestUrl: URL): URL | null {
  if (requestUrl.pathname !== DESKTOP_REMOTE_ASSET_PROXY_PATH) return null;

  const targetValue = requestUrl.searchParams.get("url");
  if (!targetValue) return null;

  const rawPathname = extractRawHttpPathname(targetValue);
  if (rawPathname === null || !hasSafeProxyTargetPathname(rawPathname)) {
    return null;
  }

  try {
    const target = new URL(targetValue);
    if (
      (target.protocol !== "http:" && target.protocol !== "https:") ||
      target.username.length > 0 ||
      target.password.length > 0 ||
      !hasSafeProxyTargetPathname(target.pathname) ||
      !REMOTE_ASSET_PATH_PATTERN.test(target.pathname)
    ) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
}

function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  try {
    const bytes = Buffer.from(value, "base64url");
    return bytes.toString("base64url") === value ? bytes.toString("utf8") : null;
  } catch {
    return null;
  }
}

function artifactProxyParts(
  requestUrl: URL,
): { readonly encodedRoot: string; readonly relativePath: string } | null {
  const prefix = `${DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/`;
  if (!requestUrl.pathname.startsWith(prefix)) return null;
  const suffix = requestUrl.pathname.slice(prefix.length);
  const separatorIndex = suffix.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === suffix.length - 1) return null;
  return {
    encodedRoot: suffix.slice(0, separatorIndex),
    relativePath: suffix.slice(separatorIndex + 1),
  };
}

/** Resolve one relative artifact bundle request without granting general proxy access. */
export function resolveRemoteArtifactProxyTarget(requestUrl: URL): URL | null {
  const parts = artifactProxyParts(requestUrl);
  if (parts === null) return null;
  if (!hasSafeProxyTargetPathname(`/${parts.relativePath}`)) return null;
  const rootValue = decodeBase64Url(parts.encodedRoot);
  if (rootValue === null) return null;
  const rawRootPathname = extractRawHttpPathname(rootValue);
  if (rawRootPathname === null || !hasSafeProxyTargetPathname(rawRootPathname)) {
    return null;
  }

  try {
    const root = new URL(rootValue);
    if (
      (root.protocol !== "http:" && root.protocol !== "https:") ||
      root.username.length > 0 ||
      root.password.length > 0 ||
      !hasSafeProxyTargetPathname(root.pathname) ||
      !REMOTE_ARTIFACT_ROOT_PATTERN.test(root.pathname) ||
      root.search.length > 0 ||
      root.hash.length > 0
    ) {
      return null;
    }

    const target = new URL(parts.relativePath, root);
    target.search = requestUrl.search;
    if (
      target.origin !== root.origin ||
      !hasSafeProxyTargetPathname(target.pathname) ||
      !target.pathname.startsWith(root.pathname)
    ) {
      return null;
    }
    return target;
  } catch {
    return null;
  }
}

function makeDesktopArtifactContentSecurityPolicy(requestUrl: URL): string {
  const parts = artifactProxyParts(requestUrl);
  const revisionSource =
    parts === null
      ? "'none'"
      : `${requestUrl.protocol}//${requestUrl.host}${DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/${parts.encodedRoot}/`;
  return [
    "default-src 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
    `font-src ${revisionSource} data:`,
    "form-action 'none'",
    "frame-src 'none'",
    `img-src ${revisionSource} data: blob:`,
    "manifest-src 'none'",
    `media-src ${revisionSource} data: blob:`,
    "object-src 'none'",
    `script-src ${revisionSource} 'unsafe-inline'`,
    `style-src ${revisionSource} 'unsafe-inline'`,
    "worker-src 'none'",
    "sandbox allow-scripts",
  ].join("; ");
}

function remoteAssetRequestHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of [
    "accept",
    "accept-language",
    "if-modified-since",
    "if-none-match",
    "if-range",
    "range",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

type ProxyFetch = (url: string, init: RequestInit) => Promise<Response>;

function isBundledDesktopResource(target: URL, backendOrigin: URL): boolean {
  return (
    target.origin === backendOrigin.origin &&
    target.protocol === "http:" &&
    target.pathname.startsWith("/assets/")
  );
}

function makeDesktopResourceFetch(backendOrigin: URL, electronFetch: ProxyFetch) {
  const agentOptions = { keepAlive: true, maxSockets: 8, maxFreeSockets: 2, maxTotalSockets: 32 };
  const httpAgent = new NodeHttp.Agent(agentOptions);
  const httpsAgent = new NodeHttps.Agent(agentOptions);
  const fetch: ProxyFetch = (url, init) => {
    const target = new URL(url);
    const https = target.protocol === "https:";
    const localAsset = target.origin === backendOrigin.origin && target.protocol === "http:";
    const tailnetAsset = https
      ? /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\.?$/iu.test(target.hostname)
      : isTailscaleIpv4Address(target.hostname);
    const useDirectTransport =
      isBundledDesktopResource(target, backendOrigin) ||
      ((localAsset || tailnetAsset) && REMOTE_ASSET_PATH_PATTERN.test(target.pathname));
    if (!useDirectTransport) {
      return electronFetch(url, init);
    }

    // Separate signed media and app code from Chromium's main-process loader.
    // Other remote origins keep Electron's proxy and certificate handling.
    const transport = https ? NodeHttps : NodeHttp;
    return new Promise<Response>((resolve, reject) => {
      const outgoing = transport.request(
        target,
        {
          agent: https ? httpsAgent : httpAgent,
          method: init.method,
          headers: Object.fromEntries(new Headers(init.headers)),
          signal: init.signal ?? undefined,
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502;
          if (status >= 300 && status < 400 && incoming.headers.location !== undefined) {
            incoming.destroy();
            reject(new Error("Unexpected redirect from asset server."));
            return;
          }
          const headers = new Headers();
          for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
            headers.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
          }
          const hasBody =
            init.method !== "HEAD" && status !== 204 && status !== 205 && status !== 304;
          // Node's adapter returns a WHATWG stream. Its declarations and the
          // DOM's differ in the BYOB overload, which Response doesn't use here.
          const body = hasBody
            ? (NodeStream.Readable.toWeb(incoming, {
                strategy: {
                  highWaterMark: incoming.readableHighWaterMark,
                  size: (chunk: Uint8Array) => chunk.byteLength,
                },
              }) as unknown as ReadableStream<Uint8Array>)
            : null;
          if (!hasBody) incoming.resume();
          resolve(new Response(body, { headers, status }));
        },
      );
      outgoing.on("error", reject);
      outgoing.end();
    });
  };
  return {
    fetch,
    close: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

const NETWORK_SERVICE_NAME = "network.mojom.NetworkService";

/**
 * Fetches for the protocol proxy, kept working across network service
 * restarts.
 *
 * Electron gives each session one main-process URL loader and never rebuilds
 * it, so once the network service restarts (a crash, or the OS killing it)
 * every `net.fetch` on the default session fails at once with net::ERR_FAILED
 * and sends nothing. Every image, artifact and lazily loaded chunk behind this
 * protocol stayed broken until the app was restarted. A session created after
 * the restart gets a working loader, so each restart moves the proxy onto a
 * fresh in-memory session.
 */
export function makeProxyFetch() {
  let restarts = 0;
  let restartedSession: Electron.Session | null = null;
  return {
    onChildProcessGone: (_event: Electron.Event, details: Electron.Details) => {
      if (details.type !== "Utility" || details.serviceName !== NETWORK_SERVICE_NAME) return;
      restarts += 1;
      restartedSession = null;
    },
    fetch: ((url, init) => {
      if (restarts === 0) return Electron.net.fetch(url, init);
      restartedSession ??= Electron.session.fromPartition(`solla-protocol-proxy-${restarts}`);
      return restartedSession.fetch(url, init);
    }) satisfies ProxyFetch,
  };
}

async function proxyRequest(
  request: Request,
  targetOrigin: URL,
  backendOrigin: URL,
  contentSecurityPolicy: string,
  proxyFetch: ProxyFetch,
  resourceFetch: ProxyFetch,
  isAllowedRemoteOrigin?: (origin: string) => boolean | Promise<boolean>,
): Promise<Response> {
  const requestUrl = new URL(request.url);
  if (requestUrl.host !== DESKTOP_HOST) {
    return new Response(null, { status: 404 });
  }
  // Reject protocol-relative paths (`//evil.example/...`, `/\evil.example/...`)
  // so `requestUrl.pathname` can never redirect proxy requests off `targetOrigin`
  // or evade `/api/view` / `/api/assets` sandbox CSP detection.
  if (/^\/[/\\]/u.test(requestUrl.pathname)) {
    return new Response("Invalid request path.", { status: 400 });
  }

  if (requestUrl.pathname === DESKTOP_REMOTE_ASSET_PROXY_PATH) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 });
    }
    const remoteAssetUrl = resolveRemoteAssetProxyTarget(requestUrl);
    if (remoteAssetUrl === null) {
      return new Response(null, { status: 400 });
    }
    if (
      isAllowedRemoteOrigin !== undefined &&
      !(await isAllowedRemoteOrigin(remoteAssetUrl.origin))
    ) {
      return new Response("Remote asset origin is not registered.", {
        status: 403,
        headers: { "cache-control": "no-store" },
      });
    }
    const response = await fetchRemoteWithDeadline(
      resourceFetch,
      remoteAssetUrl.toString(),
      request,
    );
    return withRemoteAssetSecurityHeaders(withRemoteAssetCachePolicy(response, requestUrl));
  }

  if (requestUrl.pathname.startsWith(`${DESKTOP_REMOTE_ARTIFACT_PROXY_PATH}/`)) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405 });
    }
    const remoteArtifactUrl = resolveRemoteArtifactProxyTarget(requestUrl);
    if (remoteArtifactUrl === null) {
      return new Response(null, { status: 400 });
    }
    if (
      isAllowedRemoteOrigin !== undefined &&
      !(await isAllowedRemoteOrigin(remoteArtifactUrl.origin))
    ) {
      return new Response("Remote artifact origin is not registered.", {
        status: 403,
        headers: { "cache-control": "no-store" },
      });
    }
    const response = await fetchRemoteWithDeadline(
      resourceFetch,
      remoteArtifactUrl.toString(),
      request,
    );
    const protectedResponse = withContentSecurityPolicy(
      response,
      makeDesktopArtifactContentSecurityPolicy(requestUrl),
    );
    const artifactHeaders = new Headers(protectedResponse.headers);
    artifactHeaders.set("Permissions-Policy", DESKTOP_SANDBOXED_PERMISSIONS_POLICY);
    artifactHeaders.set("Referrer-Policy", "no-referrer");
    artifactHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(protectedResponse.body, {
      status: protectedResponse.status,
      statusText: protectedResponse.statusText,
      headers: artifactHeaders,
    });
  }

  const targetUrl = new URL(targetOrigin.toString());
  targetUrl.pathname = requestUrl.pathname;
  targetUrl.search = requestUrl.search;
  if (targetUrl.origin !== targetOrigin.origin) {
    return new Response("Invalid request path.", { status: 400 });
  }
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    isBundledDesktopResource(targetUrl, backendOrigin)
  ) {
    const response = await fetchRemoteWithDeadline(resourceFetch, targetUrl.toString(), request);
    return withPreservedOrDefaultContentSecurityPolicy(response, contentSecurityPolicy);
  }
  const headers = new Headers(request.headers);
  const headersToRemove: string[] = [];
  for (const name of headers.keys()) {
    if (
      name === "host" ||
      name === "origin" ||
      name === "referer" ||
      name === "connection" ||
      name === "content-length" ||
      name === "accept-encoding" ||
      name === "upgrade-insecure-requests" ||
      name.startsWith("sec-fetch-")
    ) {
      headersToRemove.push(name);
    }
  }
  for (const name of headersToRemove) {
    headers.delete(name);
  }
  const init: RequestInit = {
    method: request.method,
    headers,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    (init as RequestInit & { duplex: "half" }).duplex = "half";
  }
  const response =
    request.method === "GET" || request.method === "HEAD"
      ? await fetchWithTransientRetry(proxyFetch, targetUrl.toString(), init)
      : await proxyFetch(targetUrl.toString(), init);
  // Untrusted user/workspace files served under `/api/assets/*`, `/api/view/*`,
  // or `/api/relay/<env>/api/(assets|view)/*` must preserve a sandboxed
  // upstream CSP (or fail closed into a strict sandbox) and never inherit the
  // privileged Electron renderer CSP.
  if (isUntrustedFileProxyPath(requestUrl.pathname)) {
    return withUntrustedFileSecurityHeaders(response);
  }
  return withPreservedOrDefaultContentSecurityPolicy(response, contentSecurityPolicy);
}

const TRANSIENT_FETCH_RETRY_DELAYS_MS = [0, 50, 150] as const;

async function fetchWithTransientRetry(
  proxyFetch: ProxyFetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let lastError: unknown;

  for (const delayMs of TRANSIENT_FETCH_RETRY_DELAYS_MS) {
    // An aborted request (deadline or the page letting go) is not transient.
    if (init.signal?.aborted) break;
    if (delayMs > 0) {
      await NodeTimersPromises.setTimeout(delayMs);
    }

    try {
      return await proxyFetch(url, init);
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ?? init.signal?.reason;
}

/**
 * Fetches a remote host's asset for the page, answering 504 when the host has
 * not started responding within the deadline, so the page's image fails (and
 * can retry) instead of waiting forever. The deadline covers only the wait for
 * the response headers; a long video keeps streaming. The page abandoning the
 * request aborts the upstream fetch too.
 */
export async function fetchRemoteWithDeadline(
  proxyFetch: ProxyFetch,
  url: string,
  request: Request,
  deadlineMs: number = DESKTOP_REMOTE_ASSET_RESPONSE_DEADLINE_MS,
): Promise<Response> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([request.signal, deadline.signal]);
  const timer = setTimeout(() => {
    deadline.abort(new Error(`Remote asset did not respond within ${deadlineMs} ms.`));
  }, deadlineMs);
  let onAbort: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    // Electron can leave a request pending even after abort. Settle the
    // protocol response by the deadline regardless of the upstream loader.
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([
      fetchWithTransientRetry(proxyFetch, url, {
        method: request.method,
        headers: remoteAssetRequestHeaders(request),
        redirect: "error",
        signal,
      }),
      aborted,
    ]);
  } catch (error) {
    if (request.signal.aborted) throw error;
    return new Response(
      deadline.signal.aborted
        ? "The preview host took too long to respond. Reopen the preview to try again."
        : "The preview host could not be reached. Reopen the preview to try again.",
      { status: deadline.signal.aborted ? 504 : 502, headers: { "cache-control": "no-store" } },
    );
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export const make = Effect.gen(function* () {
  const registered = yield* Ref.make(false);

  const registerDesktopProtocol = Effect.fn("desktop.electron.protocol.registerDesktopProtocol")(
    function* (input: DesktopProtocolRegistrationInput) {
      if (yield* Ref.get(registered)) return;

      const contentSecurityPolicy = makeDesktopContentSecurityPolicy(input);
      const proxyFetch = makeProxyFetch();
      const resourceFetch = yield* Effect.acquireRelease(
        Effect.sync(() => makeDesktopResourceFetch(input.backendOrigin, proxyFetch.fetch)),
        (localResources) => Effect.sync(localResources.close),
      );

      yield* Effect.acquireRelease(
        Effect.sync(() => Electron.app.on("child-process-gone", proxyFetch.onChildProcessGone)),
        () =>
          Effect.sync(() => Electron.app.off("child-process-gone", proxyFetch.onChildProcessGone)),
      );
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            Electron.protocol.handle(input.scheme, (request) =>
              proxyRequest(
                request,
                input.targetOrigin,
                input.backendOrigin,
                contentSecurityPolicy,
                proxyFetch.fetch,
                resourceFetch.fetch,
                input.isAllowedRemoteOrigin,
              ),
            );
          },
          catch: (cause) => new ElectronProtocolRegistrationError({ scheme: input.scheme, cause }),
        }).pipe(Effect.andThen(Ref.set(registered, true))),
        () =>
          Effect.try({
            try: () => Electron.protocol.unhandle(input.scheme),
            catch: (cause) =>
              new ElectronProtocolUnregistrationError({
                scheme: input.scheme,
                cause,
              }),
          }).pipe(Effect.andThen(Ref.set(registered, false)), Effect.orDie),
      );
    },
  );

  return ElectronProtocol.of({ registerDesktopProtocol });
});

export const layer = Layer.effect(ElectronProtocol, make);
