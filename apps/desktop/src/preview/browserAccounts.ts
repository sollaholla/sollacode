// @effect-diagnostics nodeBuiltinImport:off - The account log is appended from synchronous Electron cookie callbacks.
// @effect-diagnostics globalDate:off globalTimers:off - Those same callbacks stamp events and debounce with no Effect context.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { Cookie, CookiesSetDetails, Session } from "electron";

import type {
  PreviewAccountEvent,
  PreviewAccountOwner,
  PreviewAccountProvider,
  PreviewAccountSession,
} from "@t3tools/contracts";

import {
  ACCOUNT_EVENT_CAUSE_ACCOUNTS_PAGE,
  ACCOUNT_EVENT_CAUSE_LINKED,
} from "@t3tools/client-runtime/preview/account-summary";

import {
  GOOGLE_ACCOUNT_LIST_URL,
  cookieSiteGroup,
  parseGoogleAccountList,
  type BrowserAccountLink,
} from "./browserProfiles.ts";
import { BrowserAccountSyncThrottledError } from "./browserSessionErrors.ts";

/**
 * Who is signed in to which browser profile, and when that changes.
 *
 * Sessions are read from each profile's own cookies, plus Google's account list
 * because Google's cookies outlive the session they belong to. Nothing here ever
 * reads or stores a cookie's value except to carry it between two linked
 * profiles of the same person.
 */

interface ProviderDefinition {
  readonly label: string;
  /** Cookie site groups (see `cookieSiteGroup`) that make up this sign-in. */
  readonly groups: ReadonlySet<string>;
  /** A cookie that exists only while signed in. */
  readonly sessionCookie: { readonly domain: string; readonly name: string };
  /** A cookie whose value names the account, when the site has one. */
  readonly identityCookie?: { readonly domain: string; readonly name: string };
  readonly signOutUrl?: string;
}

export const ACCOUNT_PROVIDERS: Readonly<Record<PreviewAccountProvider, ProviderDefinition>> = {
  google: {
    label: "Google",
    groups: new Set(["google"]),
    sessionCookie: { domain: ".google.com", name: "SID" },
    signOutUrl: "https://accounts.google.com/Logout",
  },
  github: {
    label: "GitHub",
    groups: new Set(["github.com"]),
    sessionCookie: { domain: ".github.com", name: "logged_in" },
    identityCookie: { domain: ".github.com", name: "dotcom_user" },
  },
  microsoft: {
    label: "Microsoft",
    groups: new Set(["microsoftonline.com", "live.com", "microsoft.com"]),
    sessionCookie: { domain: ".login.microsoftonline.com", name: "ESTSAUTHPERSISTENT" },
  },
  apple: {
    label: "Apple",
    groups: new Set(["apple.com", "icloud.com"]),
    sessionCookie: { domain: ".apple.com", name: "myacinfo" },
  },
};

const PROVIDER_IDS = Object.keys(ACCOUNT_PROVIDERS) as ReadonlyArray<PreviewAccountProvider>;

const GOOGLE_ROOT_SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set([
  "SID",
  "__Secure-1PSID",
  "__Secure-3PSID",
  "HSID",
  "SSID",
  "SAPISID",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
]);
const GOOGLE_ACCOUNTS_SESSION_COOKIE_NAMES: ReadonlySet<string> = new Set([
  "LSID",
  "__Host-1PLSID",
  "__Host-3PLSID",
]);

/**
 * Whether a cookie list holds a non-empty, unexpired Google authentication
 * session cookie on `.google.com` or `accounts.google.com`. Returns a boolean
 * only so cookie names and values never leave the desktop process.
 */
export function hasGoogleSessionCookies(
  cookies: ReadonlyArray<Pick<Cookie, "name" | "value" | "domain" | "expirationDate">>,
  nowMs: number = Date.now(),
): boolean {
  for (const cookie of cookies) {
    if (typeof cookie.value !== "string" || cookie.value.trim().length === 0) continue;
    if (cookie.expirationDate !== undefined && cookie.expirationDate * 1_000 <= nowMs) continue;
    const domain = (cookie.domain ?? "").trim().toLowerCase().replace(/^\./, "");
    if (domain === "google.com" && GOOGLE_ROOT_SESSION_COOKIE_NAMES.has(cookie.name)) {
      return true;
    }
    if (domain === "accounts.google.com" && GOOGLE_ACCOUNTS_SESSION_COOKIE_NAMES.has(cookie.name)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether an Electron browser session currently holds an authenticated
 * Google session cookie without exposing any cookie values or account details.
 */
export async function sessionHasGoogleAuthCookie(
  session: Pick<Session, "cookies"> | null | undefined,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!session?.cookies || typeof session.cookies.get !== "function") return false;
  const cookies = await session.cookies.get({ url: "https://accounts.google.com/" });
  return hasGoogleSessionCookies(cookies, nowMs);
}

export function providerForCookieDomain(domain: string): PreviewAccountProvider | null {
  const group = cookieSiteGroup(domain);
  return PROVIDER_IDS.find((id) => ACCOUNT_PROVIDERS[id].groups.has(group)) ?? null;
}

function isProviderSessionCookie(provider: PreviewAccountProvider, cookie: Cookie): boolean {
  const { domain, name } = ACCOUNT_PROVIDERS[provider].sessionCookie;
  return cookie.name === name && (cookie.domain ?? "") === domain;
}

function canonicalCookiePath(path: string | undefined): string {
  return path && path.length > 0 ? path : "/";
}

function isHostOnlyCookie(cookie: Cookie): boolean {
  if (cookie.hostOnly !== undefined) return cookie.hostOnly;
  const domain = (cookie.domain ?? "").trim();
  return domain.length > 0 && !domain.startsWith(".");
}

function canonicalCookieDomain(cookie: Cookie): string {
  const raw = (cookie.domain ?? "").trim().toLowerCase();
  if (raw.length === 0) return "";
  if (isHostOnlyCookie(cookie)) return raw.replace(/^\./, "");
  return raw.startsWith(".") ? raw : `.${raw}`;
}

function cookieUrl(cookie: Cookie): string {
  const host = canonicalCookieDomain(cookie).replace(/^\./, "");
  return `${cookie.secure ? "https" : "http"}://${host}${canonicalCookiePath(cookie.path)}`;
}

/** The arguments that recreate a stored cookie through Chromium's own API. */
export function cookieSetDetails(cookie: Cookie): CookiesSetDetails {
  const path = canonicalCookiePath(cookie.path);
  const domain = canonicalCookieDomain(cookie);
  return {
    url: cookieUrl(cookie),
    name: cookie.name,
    value: cookie.value,
    path,
    secure: cookie.secure ?? false,
    httpOnly: cookie.httpOnly ?? false,
    ...(isHostOnlyCookie(cookie) || domain.length === 0 ? {} : { domain }),
    ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
    ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
  };
}

/**
 * Every other profile reachable from `directory` for `provider` across the
 * link graph. Fanning out directly across the connected component ensures a
 * cyclic link graph never amplifies or relays cookie changes hop-by-hop.
 */
export function linkedProfilesFor(
  links: ReadonlyArray<BrowserAccountLink>,
  provider: PreviewAccountProvider,
  directory: string,
): ReadonlyArray<string> {
  const visited = new Set<string>([directory]);
  const queue: Array<string> = [directory];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const link of links) {
      if (link.provider !== provider) continue;
      const [left, right] = link.profiles;
      if (left === current && !visited.has(right)) {
        visited.add(right);
        queue.push(right);
      } else if (right === current && !visited.has(left)) {
        visited.add(left);
        queue.push(left);
      }
    }
  }
  visited.delete(directory);
  return [...visited];
}

const MAX_MEMORY_EVENTS = 200;
const MAX_LOG_BYTES = 256 * 1024;
export const OWN_WRITE_TTL_MS = 10_000;
const OWN_REMOVAL_SETTLE_TTL_MS = 1_000;
const MAX_OWN_WRITES = 4_096;
const MAX_KNOWN_COOKIE_STATES = 8_192;
const MAX_PENDING_WRITES_PER_TARGET = 512;
export const COOKIE_SYNC_WINDOW_MS = 10_000;
export const COOKIE_SYNC_MAX_WRITES_PER_WINDOW = 16;
const MAX_SYNC_BUDGET_KEYS = 2_048;

export interface BrowserAccountTrackerOptions {
  readonly logPath: string;
  readonly ownerOf: (directory: string) => PreviewAccountOwner | null;
  readonly linksOf: () => ReadonlyArray<BrowserAccountLink>;
  readonly addLink: (link: BrowserAccountLink) => void;
  readonly removeLink: (provider: PreviewAccountProvider, directory: string) => void;
  readonly openSession: (directory: string) => Promise<Session | null>;
  readonly onEvent: (event: PreviewAccountEvent) => void;
  readonly onFailure: (operation: string, cause: unknown) => void;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
}

interface KnownAccount {
  readonly identity: string | null;
  readonly live: boolean;
}

/** A cookie change waiting to be written to one linked profile. */
interface PendingWrite {
  readonly provider: PreviewAccountProvider;
  /** Profile the change came from; the write is only good while the two are linked. */
  readonly source: string;
  readonly cookie: Cookie;
  readonly removed: boolean;
  readonly idKey: string;
  readonly stateValue: string;
}

export interface BrowserAccountTracker {
  readonly attach: (directory: string, session: Session) => void;
  readonly refresh: (directory: string) => Promise<void>;
  readonly refreshAll: () => Promise<void>;
  readonly sessions: () => ReadonlyArray<PreviewAccountSession>;
  readonly recentEvents: () => ReadonlyArray<PreviewAccountEvent>;
  readonly flushLog?: () => Promise<void>;
  readonly hasLiveAccount: (directory: string, provider: PreviewAccountProvider) => boolean;
  /**
   * Tracker-verified Google session state for a profile directory.
   * `"live"` means Google confirmed a signed-in account; `"signed-out"` means
   * Google confirmed only signed-out remembered accounts and no cookie refresh
   * is pending; `"unknown"` means callers should inspect the session cookie jar.
   */
  readonly googleSessionState?: (directory: string) => "live" | "signed-out" | "unknown";
  readonly findLiveElsewhere: (
    directory: string,
    provider: PreviewAccountProvider,
  ) => PreviewAccountSession | null;
  readonly signOut: (provider: PreviewAccountProvider, directory: string) => Promise<void>;
  readonly link: (
    provider: PreviewAccountProvider,
    fromDirectory: string,
    toDirectory: string,
  ) => Promise<void>;
}

export function makeBrowserAccountTracker(
  options: BrowserAccountTrackerOptions,
): BrowserAccountTracker {
  const now = options.now ?? (() => Date.now());
  const sessions = new Map<string, Session>();
  /** Directory -> provider -> accounts. */
  const accounts = new Map<string, Map<PreviewAccountProvider, ReadonlyArray<KnownAccount>>>();
  const events: Array<PreviewAccountEvent> = [];
  const logLoadPromise: Promise<void> = readRecentEventsAsync(options.logPath).then((loaded) => {
    if (loaded.length === 0) return;
    // Historical entries stay behind any newer events recorded during startup.
    events.push(...loaded);
    events.length = Math.min(events.length, MAX_MEMORY_EVENTS);
  });
  let logWriteChain: Promise<void> = logLoadPromise;
  /**
   * Reference-counted, expiring markers for writes this tracker initiated, so
   * overlapping writes to the same target never collapse into a single Set
   * entry and leak echoes back into a cyclic link graph.
   */
  const ownWrites = new Map<string, { count: number; expiresAt: number }>();
  /**
   * Short-lived suppression for `cookies.remove(url, name)`, which can delete
   * multiple matching cookies across domains/paths and emit several `changed`
   * callbacks from a single call.
   */
  const ownRemovalsByName = new Map<string, number>();
  /** Last observed or synced cookie state per `(directory, canonicalCookieId)`. */
  const knownCookieState = new Map<string, string>();
  /**
   * Newest change per cookie waiting for each profile, drained asynchronously so
   * `changed` never recurses into `set`. A throttled write waits in this same slot,
   * so a newer change always replaces it.
   */
  const pendingWritesByTarget = new Map<string, Map<string, PendingWrite>>();
  /** One timer per profile whose remaining writes are all throttled. */
  const throttleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const drainingTargets = new Set<string>();
  const scheduledTargets = new Set<string>();
  /** Per-cookie fixed window rate limiter that bounds any unforeseen oscillation. */
  const syncBudgetByCookie = new Map<
    string,
    { windowStart: number; count: number; warned: boolean }
  >();
  const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Profile + provider being signed out from the Accounts page right now. */
  const signingOut = new Set<string>();

  const record = (event: Omit<PreviewAccountEvent, "at" | "owner">) => {
    const complete: PreviewAccountEvent = {
      ...event,
      at: new Date().toISOString(),
      owner: options.ownerOf(event.directory),
    };
    events.unshift(complete);
    events.length = Math.min(events.length, MAX_MEMORY_EVENTS);
    logWriteChain = logWriteChain.then(() =>
      appendEventAsync(options.logPath, complete, options.onFailure),
    );
    options.onEvent(complete);
  };

  const accountsIn = (directory: string, provider: PreviewAccountProvider) =>
    accounts.get(directory)?.get(provider) ?? [];

  const setAccounts = (
    directory: string,
    provider: PreviewAccountProvider,
    next: ReadonlyArray<KnownAccount>,
  ) => {
    const byProvider =
      accounts.get(directory) ?? new Map<PreviewAccountProvider, ReadonlyArray<KnownAccount>>();
    const previous = byProvider.get(provider) ?? [];
    byProvider.set(provider, next);
    accounts.set(directory, byProvider);
    for (const account of previous) {
      if (!account.live) continue;
      const now = next.find((candidate) => candidate.identity === account.identity);
      if (now === undefined || !now.live) {
        record({ provider, reason: "session-ended", identity: account.identity, directory });
      }
    }
    for (const account of next) {
      if (!account.live) continue;
      const before = previous.find((candidate) => candidate.identity === account.identity);
      if (previous.length > 0 && (before === undefined || !before.live)) {
        record({ provider, reason: "signed-in", identity: account.identity, directory });
      }
    }
  };

  const readProvider = async (
    directory: string,
    session: Session,
    provider: PreviewAccountProvider,
  ): Promise<void> => {
    const definition = ACCOUNT_PROVIDERS[provider];
    const present = await session.cookies.get(definition.sessionCookie);
    if (present.length === 0) {
      setAccounts(directory, provider, []);
      return;
    }
    if (provider === "google") {
      const response = await session.fetch(GOOGLE_ACCOUNT_LIST_URL, {
        method: "POST",
        credentials: "include",
        headers: { Origin: "https://accounts.google.com" },
      });
      // A failed check says nothing about the session, so what is known stands.
      if (!response.ok) return;
      setAccounts(
        directory,
        provider,
        parseGoogleAccountList(await response.text()).map((account) => ({
          identity: account.email,
          live: account.live,
        })),
      );
      return;
    }
    const identityCookie = definition.identityCookie
      ? await session.cookies.get(definition.identityCookie)
      : [];
    setAccounts(directory, provider, [{ identity: identityCookie[0]?.value ?? null, live: true }]);
  };

  const refresh = async (directory: string): Promise<void> => {
    const session = sessions.get(directory) ?? (await options.openSession(directory));
    if (!session) return;
    for (const provider of PROVIDER_IDS) {
      try {
        await readProvider(directory, session, provider);
      } catch (cause) {
        options.onFailure(`refresh ${provider}`, cause);
      }
    }
  };

  const scheduleRefresh = (directory: string) => {
    const pending = refreshTimers.get(directory);
    if (pending) clearTimeout(pending);
    refreshTimers.set(
      directory,
      setTimeout(() => {
        refreshTimers.delete(directory);
        void refresh(directory);
      }, 2_000),
    );
  };

  const cookieIdKey = (cookie: Cookie) =>
    `${canonicalCookieDomain(cookie)}\u0000${canonicalCookiePath(cookie.path)}\u0000${cookie.name}`;

  const cookieStateValue = (cookie: Cookie, removed: boolean) =>
    removed ? "R" : `S:${cookie.value}`;

  const writeKey = (directory: string, cookie: Cookie, removed: boolean) =>
    `${directory}\u0000${cookieIdKey(cookie)}\u0000${cookieStateValue(cookie, removed)}`;

  const removalNameKey = (directory: string, provider: PreviewAccountProvider, name: string) =>
    `${directory}\u0000${provider}\u0000${name}`;

  const pruneOwnWrites = (timestamp: number) => {
    for (const [key, entry] of ownWrites) {
      if (entry.expiresAt <= timestamp || entry.count <= 0) {
        ownWrites.delete(key);
      }
    }
    while (ownWrites.size >= MAX_OWN_WRITES) {
      const oldest = ownWrites.keys().next().value;
      if (oldest === undefined) break;
      ownWrites.delete(oldest);
    }
    for (const [key, expiresAt] of ownRemovalsByName) {
      if (expiresAt <= timestamp) ownRemovalsByName.delete(key);
    }
  };

  const recordOwnWrite = (key: string, timestamp: number) => {
    if (ownWrites.size >= MAX_OWN_WRITES / 2) pruneOwnWrites(timestamp);
    const existing = ownWrites.get(key);
    const activeCount = existing && existing.expiresAt > timestamp ? existing.count : 0;
    ownWrites.delete(key);
    ownWrites.set(key, {
      count: activeCount + 1,
      expiresAt: timestamp + OWN_WRITE_TTL_MS,
    });
  };

  const releaseOwnWrite = (key: string) => {
    const existing = ownWrites.get(key);
    if (!existing) return;
    if (existing.count <= 1) {
      ownWrites.delete(key);
    } else {
      existing.count -= 1;
    }
  };

  const consumeOwnWrite = (
    directory: string,
    provider: PreviewAccountProvider,
    cookie: Cookie,
    removed: boolean,
    timestamp: number,
  ): boolean => {
    const key = writeKey(directory, cookie, removed);
    const existing = ownWrites.get(key);
    if (existing) {
      if (existing.expiresAt > timestamp) {
        if (existing.count <= 1) {
          ownWrites.delete(key);
        } else {
          existing.count -= 1;
        }
        return true;
      }
      ownWrites.delete(key);
    }
    if (removed) {
      const nameKey = removalNameKey(directory, provider, cookie.name);
      const expiresAt = ownRemovalsByName.get(nameKey);
      if (expiresAt !== undefined) {
        if (expiresAt > timestamp) return true;
        ownRemovalsByName.delete(nameKey);
      }
    }
    return false;
  };

  const knownStateKey = (directory: string, idKey: string) => `${directory}\u0000${idKey}`;

  const setKnownCookieState = (directory: string, idKey: string, stateValue: string) => {
    const key = knownStateKey(directory, idKey);
    knownCookieState.delete(key);
    if (knownCookieState.size >= MAX_KNOWN_COOKIE_STATES) {
      const oldest = knownCookieState.keys().next().value;
      if (oldest !== undefined) knownCookieState.delete(oldest);
    }
    knownCookieState.set(key, stateValue);
  };

  /** Milliseconds until this cookie may be written again, or 0 after spending one write. */
  const consumeSyncBudget = (
    target: string,
    provider: PreviewAccountProvider,
    idKey: string,
    timestamp: number,
  ): number => {
    const key = `${target}\u0000${provider}\u0000${idKey}`;
    if (syncBudgetByCookie.size >= MAX_SYNC_BUDGET_KEYS && !syncBudgetByCookie.has(key)) {
      for (const [entryKey, entry] of syncBudgetByCookie) {
        if (timestamp - entry.windowStart >= COOKIE_SYNC_WINDOW_MS) {
          syncBudgetByCookie.delete(entryKey);
        }
      }
      if (syncBudgetByCookie.size >= MAX_SYNC_BUDGET_KEYS) {
        const oldest = syncBudgetByCookie.keys().next().value;
        if (oldest !== undefined) syncBudgetByCookie.delete(oldest);
      }
    }
    const existing = syncBudgetByCookie.get(key);
    const elapsed = existing ? timestamp - existing.windowStart : 0;
    // A negative age means the computer's clock was set back; start over.
    if (!existing || elapsed < 0 || elapsed >= COOKIE_SYNC_WINDOW_MS) {
      syncBudgetByCookie.delete(key);
      syncBudgetByCookie.set(key, { windowStart: timestamp, count: 1, warned: false });
      return 0;
    }
    if (existing.count >= COOKIE_SYNC_MAX_WRITES_PER_WINDOW) {
      if (!existing.warned) {
        existing.warned = true;
        options.onFailure(
          "sync linked account",
          new BrowserAccountSyncThrottledError({ provider }),
        );
      }
      return COOKIE_SYNC_WINDOW_MS - elapsed;
    }
    existing.count += 1;
    return 0;
  };

  const clearThrottleTimer = (target: string) => {
    clearTimeout(throttleTimers.get(target));
    throttleTimers.delete(target);
  };

  const dropPendingWrites = (target: string, matches: (write: PendingWrite) => boolean) => {
    const pending = pendingWritesByTarget.get(target);
    if (!pending) return;
    for (const [idKey, write] of pending) {
      if (matches(write)) pending.delete(idKey);
    }
    if (pending.size === 0) {
      pendingWritesByTarget.delete(target);
      clearThrottleTimer(target);
    }
  };

  /**
   * Remove and return the next write that may go to `target` now, passing over
   * throttled ones. When only those are left, returns null and sets the timer that
   * resumes the drain. The caller must send the write without awaiting first, or a
   * sign-out could slip in between.
   */
  const takeReadyWrite = (target: string): PendingWrite | null => {
    dropPendingWrites(
      target,
      (write) =>
        signingOut.has(`${target}\u0000${write.provider}`) ||
        knownCookieState.get(knownStateKey(target, write.idKey)) === write.stateValue ||
        !linkedProfilesFor(options.linksOf(), write.provider, target).includes(write.source),
    );
    const pending = pendingWritesByTarget.get(target);
    if (!pending) return null;
    let shortestWaitMs = COOKIE_SYNC_WINDOW_MS;
    for (const [idKey, write] of pending) {
      const waitMs = consumeSyncBudget(target, write.provider, idKey, now());
      if (waitMs === 0) {
        pending.delete(idKey);
        return write;
      }
      shortestWaitMs = Math.min(shortestWaitMs, waitMs);
    }
    clearThrottleTimer(target);
    throttleTimers.set(
      target,
      setTimeout(() => {
        throttleTimers.delete(target);
        scheduleDrain(target);
      }, shortestWaitMs),
    );
    return null;
  };

  const sendWrite = async (
    session: Session,
    target: string,
    { provider, cookie, removed, idKey, stateValue }: PendingWrite,
  ): Promise<void> => {
    const timestamp = now();
    const key = writeKey(target, cookie, removed);
    const nameKey = removalNameKey(target, provider, cookie.name);
    recordOwnWrite(key, timestamp);
    if (removed) {
      ownRemovalsByName.set(nameKey, timestamp + OWN_WRITE_TTL_MS);
    } else {
      ownRemovalsByName.delete(nameKey);
    }
    setKnownCookieState(target, idKey, stateValue);
    try {
      if (removed) {
        await session.cookies.remove(cookieUrl(cookie), cookie.name);
        ownRemovalsByName.set(nameKey, now() + OWN_REMOVAL_SETTLE_TTL_MS);
      } else {
        await session.cookies.set(cookieSetDetails(cookie));
      }
    } catch (cause) {
      releaseOwnWrite(key);
      if (removed) ownRemovalsByName.delete(nameKey);
      knownCookieState.delete(knownStateKey(target, idKey));
      throw cause;
    }
  };

  const drainTarget = async (target: string): Promise<void> => {
    if (drainingTargets.has(target) || !pendingWritesByTarget.has(target)) return;
    drainingTargets.add(target);
    try {
      const session = sessions.get(target) ?? (await options.openSession(target));
      if (!session) {
        dropPendingWrites(target, () => true);
        return;
      }
      // `scheduleDrain` does nothing during a drain, so nothing may be awaited
      // between the last take and leaving, or a write queued then would be stranded.
      let write = takeReadyWrite(target);
      while (write !== null) {
        try {
          await sendWrite(session, target, write);
        } catch (cause) {
          options.onFailure("sync linked account", cause);
        }
        write = takeReadyWrite(target);
      }
    } catch (cause) {
      dropPendingWrites(target, () => true);
      options.onFailure("sync linked account", cause);
    } finally {
      drainingTargets.delete(target);
    }
  };

  const scheduleDrain = (target: string) => {
    if (drainingTargets.has(target) || scheduledTargets.has(target)) return;
    scheduledTargets.add(target);
    queueMicrotask(() => {
      scheduledTargets.delete(target);
      void drainTarget(target);
    });
  };

  const queueWrite = (target: string, write: PendingWrite) => {
    let pending = pendingWritesByTarget.get(target);
    if (!pending) {
      pending = new Map();
      pendingWritesByTarget.set(target, pending);
    }
    pending.delete(write.idKey);
    if (pending.size >= MAX_PENDING_WRITES_PER_TARGET) {
      const oldest = pending.keys().next().value;
      if (oldest !== undefined) pending.delete(oldest);
    }
    pending.set(write.idKey, write);
    scheduleDrain(target);
  };

  /**
   * Drop what a newer change to `cookie` makes stale for `target`: the write waiting
   * for that cookie and, when the change is a sign-out, every waiting value of the
   * session that just ended. Waiting removals stay, since they finish the sign-out.
   */
  const dropSupersededWrites = (
    target: string,
    provider: PreviewAccountProvider,
    cookie: Cookie,
    removed: boolean,
  ) => {
    const idKey = cookieIdKey(cookie);
    const signedOut = removed && isProviderSessionCookie(provider, cookie);
    dropPendingWrites(
      target,
      (write) =>
        write.idKey === idKey || (signedOut && write.provider === provider && !write.removed),
    );
  };

  const applyToLinkedProfiles = (
    directory: string,
    provider: PreviewAccountProvider,
    cookie: Cookie,
    removed: boolean,
  ) => {
    const idKey = cookieIdKey(cookie);
    const stateValue = cookieStateValue(cookie, removed);
    for (const target of linkedProfilesFor(options.linksOf(), provider, directory)) {
      // Before the check below: a cookie that flips back to what the target already
      // has must still clear the older value waiting for it.
      dropSupersededWrites(target, provider, cookie, removed);
      if (signingOut.has(`${target}\u0000${provider}`)) continue;
      if (knownCookieState.get(knownStateKey(target, idKey)) === stateValue) continue;
      queueWrite(target, { provider, source: directory, cookie, removed, idKey, stateValue });
    }
  };

  const attach = (directory: string, session: Session) => {
    if (sessions.has(directory)) return;
    sessions.set(directory, session);
    session.cookies.on("changed", (_event, cookie, cause, removed) => {
      const provider = providerForCookieDomain(cookie.domain ?? "");
      if (provider === null) return;
      // A rotation removes the old value and writes the new one. Only the write
      // is worth carrying over, and it is not a sign-out.
      if (removed && cause === "overwrite") return;
      const timestamp = now();
      const idKey = cookieIdKey(cookie);
      if (!removed) {
        ownRemovalsByName.delete(removalNameKey(directory, provider, cookie.name));
      }
      setKnownCookieState(directory, idKey, cookieStateValue(cookie, removed));
      const echoed = consumeOwnWrite(directory, provider, cookie, removed, timestamp);
      if (!echoed) {
        // This profile's own change is newer than anything waiting for it. A cookie
        // that only ran out is not: the waiting value may be its renewal.
        if (!removed || (cause !== "expired" && cause !== "evicted")) {
          dropSupersededWrites(directory, provider, cookie, removed);
        }
        // An expiry is each profile's own business: the other may have renewed.
        if (!removed || cause === "explicit") {
          applyToLinkedProfiles(directory, provider, cookie, removed);
        }
      }
      if (!isProviderSessionCookie(provider, cookie)) return;
      if (removed) {
        record({
          provider,
          reason: "signed-out",
          identity:
            accountsIn(directory, provider).find((account) => account.live)?.identity ?? null,
          directory,
          cookieCause: signingOut.has(`${directory}\u0000${provider}`)
            ? ACCOUNT_EVENT_CAUSE_ACCOUNTS_PAGE
            : echoed
              ? ACCOUNT_EVENT_CAUSE_LINKED
              : cause,
        });
      }
      scheduleRefresh(directory);
    });
  };

  return {
    attach,
    refresh,
    refreshAll: async () => {
      for (const directory of sessions.keys()) await refresh(directory);
    },
    sessions: () =>
      [...accounts.entries()].flatMap(([directory, byProvider]) => {
        const owner = options.ownerOf(directory);
        if (owner === null) return [];
        return [...byProvider.entries()].flatMap(([provider, known]) =>
          known.map(
            (account): PreviewAccountSession => ({
              provider,
              identity: account.identity,
              live: account.live,
              directory,
              owner,
              linked: options
                .linksOf()
                .some((link) => link.provider === provider && link.profiles.includes(directory)),
            }),
          ),
        );
      }),
    recentEvents: () => [...events],
    flushLog: async () => {
      await logLoadPromise;
      await logWriteChain;
    },
    hasLiveAccount: (directory, provider) =>
      accountsIn(directory, provider).some((account) => account.live),
    googleSessionState: (directory) => {
      const known = accountsIn(directory, "google");
      if (known.some((account) => account.live)) return "live";
      if (refreshTimers.has(directory)) return "unknown";
      return known.length > 0 ? "signed-out" : "unknown";
    },
    findLiveElsewhere: (directory, provider) => {
      // Linking carries a profile's whole sign-in for this provider, and Google
      // keeps several accounts in one. So the profile adding the most accounts
      // is offered, and the offer names what it would add. A project already
      // signed in to one account still hears about the others.
      const signedInHere = accountsIn(directory, provider).filter((account) => account.live);
      const hereNames = new Set(signedInHere.map((account) => account.identity));
      let best: PreviewAccountSession | null = null;
      let bestCount = 0;
      for (const [candidate, byProvider] of accounts) {
        if (candidate === directory) continue;
        const owner = options.ownerOf(candidate);
        // A project's sign-in is offered around; an agent's is its own.
        if (owner?.kind !== "project") continue;
        const adds = (byProvider.get(provider) ?? []).filter(
          (account) =>
            account.live &&
            // A site that does not say who is signed in cannot be told apart.
            (account.identity === null
              ? signedInHere.length === 0
              : !hereNames.has(account.identity)),
        );
        if (adds.length <= bestCount) continue;
        bestCount = adds.length;
        const names = adds.flatMap((account) => (account.identity ? [account.identity] : []));
        best = {
          provider,
          identity: names.length > 0 ? names.join(", ") : null,
          live: true,
          directory: candidate,
          owner,
          linked: false,
        };
      }
      return best;
    },
    signOut: async (provider, directory) => {
      const session = sessions.get(directory) ?? (await options.openSession(directory));
      if (!session) return;
      options.removeLink(provider, directory);
      for (const target of pendingWritesByTarget.keys()) {
        dropPendingWrites(
          target,
          (write) =>
            write.provider === provider && (target === directory || write.source === directory),
        );
      }
      const definition = ACCOUNT_PROVIDERS[provider];
      const key = `${directory}\u0000${provider}`;
      signingOut.add(key);
      try {
        if (definition.signOutUrl) {
          // Ends the session at the site too; clearing cookies alone only forgets it.
          await session
            .fetch(definition.signOutUrl, { credentials: "include" })
            .catch(() => undefined);
        }
        const cookies = await session.cookies.get({});
        for (const cookie of cookies) {
          if (definition.groups.has(cookieSiteGroup(cookie.domain ?? ""))) {
            knownCookieState.delete(knownStateKey(directory, cookieIdKey(cookie)));
            await session.cookies.remove(cookieUrl(cookie), cookie.name);
          }
        }
        await session.cookies.flushStore();
      } finally {
        signingOut.delete(key);
      }
      await refresh(directory);
    },
    link: async (provider, fromDirectory, toDirectory) => {
      if (fromDirectory === toDirectory) return;
      const from = sessions.get(fromDirectory) ?? (await options.openSession(fromDirectory));
      const to = sessions.get(toDirectory) ?? (await options.openSession(toDirectory));
      if (!from || !to) throw new Error("A browser profile for this account is not available.");
      const definition = ACCOUNT_PROVIDERS[provider];
      // Anything still waiting belongs to the sign-in this one replaces.
      dropPendingWrites(toDirectory, (write) => write.provider === provider);
      const cookies = (await from.cookies.get({})).filter((cookie) =>
        definition.groups.has(cookieSiteGroup(cookie.domain ?? "")),
      );
      for (const cookie of cookies) {
        const timestamp = now();
        const key = writeKey(toDirectory, cookie, false);
        const idKey = cookieIdKey(cookie);
        recordOwnWrite(key, timestamp);
        setKnownCookieState(toDirectory, idKey, cookieStateValue(cookie, false));
        try {
          await to.cookies.set(cookieSetDetails(cookie));
        } catch (cause) {
          releaseOwnWrite(key);
          knownCookieState.delete(knownStateKey(toDirectory, idKey));
          throw cause;
        }
      }
      await to.cookies.flushStore();
      options.addLink({ provider, profiles: [fromDirectory, toDirectory] });
      // The copy above has the source's older value for any cookie still throttled there.
      for (const write of pendingWritesByTarget.get(fromDirectory)?.values() ?? []) {
        if (write.provider === provider) queueWrite(toDirectory, write);
      }
      await refresh(toDirectory);
    },
  };
}

async function readRecentEventsAsync(logPath: string): Promise<Array<PreviewAccountEvent>> {
  try {
    const raw = await NodeFSP.readFile(logPath, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .slice(-MAX_MEMORY_EVENTS)
      .map((line) => JSON.parse(line) as PreviewAccountEvent)
      .toReversed();
  } catch {
    return [];
  }
}

async function appendEventAsync(
  logPath: string,
  event: PreviewAccountEvent,
  onFailure: (operation: string, cause: unknown) => void,
): Promise<void> {
  try {
    await NodeFSP.mkdir(NodePath.dirname(logPath), { recursive: true });
    const size = await NodeFSP.stat(logPath)
      .then((stat) => stat.size)
      .catch(() => 0);
    if (size > MAX_LOG_BYTES) {
      const kept = (await NodeFSP.readFile(logPath, "utf8")).split("\n").slice(-MAX_MEMORY_EVENTS);
      await NodeFSP.writeFile(logPath, kept.join("\n"), { mode: 0o600 });
    }
    await NodeFSP.appendFile(logPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  } catch (cause) {
    onFailure("write account log", cause);
  }
}

/**
 * Rewrite a jar's stored cookies through Chromium so they land encrypted.
 *
 * Existing plain-text rows stay readable after encryption is turned on, and only
 * move when a site happens to rewrite them. This must run before any page in the
 * profile loads: writing back a value a page has since rotated would end its
 * session.
 */
export async function rewriteStoredCookies(session: Session): Promise<{
  readonly rewritten: number;
  readonly failed: number;
}> {
  const cookies = await session.cookies.get({});
  let rewritten = 0;
  let failed = 0;
  for (const cookie of cookies) {
    try {
      await session.cookies.set(cookieSetDetails(cookie));
      rewritten += 1;
    } catch {
      // Chromium refuses some it stored itself, such as an already expired one.
      failed += 1;
    }
  }
  await session.cookies.flushStore();
  return { rewritten, failed };
}
