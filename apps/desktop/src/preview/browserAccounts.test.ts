// @effect-diagnostics nodeBuiltinImport:off - Exercises the real account log on disk.
// @effect-diagnostics globalDate:off - Reads the fake clock the tracker runs on.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Cookie, Session } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { PreviewAccountEvent, PreviewAccountOwner } from "@t3tools/contracts";

import {
  COOKIE_SYNC_MAX_WRITES_PER_WINDOW,
  COOKIE_SYNC_WINDOW_MS,
  OWN_WRITE_TTL_MS,
  cookieSetDetails,
  hasGoogleSessionCookies,
  linkedProfilesFor,
  makeBrowserAccountTracker,
  providerForCookieDomain,
  rewriteStoredCookies,
  sessionHasGoogleAuthCookie,
  type BrowserAccountTracker,
} from "./browserAccounts.ts";
import type { BrowserAccountLink } from "./browserProfiles.ts";
import { BrowserAccountSyncThrottledError } from "./browserSessionErrors.ts";

type ChangedListener = (event: unknown, cookie: Cookie, cause: string, removed: boolean) => void;

const cookie = (overrides: Partial<Cookie> & { name: string; domain: string }): Cookie =>
  ({
    value: "value",
    path: "/",
    secure: true,
    httpOnly: true,
    session: false,
    ...overrides,
  }) as Cookie;

function fakeSession(initial: ReadonlyArray<Cookie> = [], accountList = '["x",[]]') {
  let jar = [...initial];
  const listeners: Array<ChangedListener> = [];
  const session = {
    cookies: {
      on: (_event: string, listener: ChangedListener) => {
        listeners.push(listener);
      },
      get: vi.fn(async (filter: { name?: string; domain?: string }) =>
        jar.filter(
          (entry) =>
            (filter.name === undefined || entry.name === filter.name) &&
            (filter.domain === undefined || entry.domain === filter.domain),
        ),
      ),
      set: vi.fn(async (details: { name: string; value?: string; domain?: string }) => {
        jar = [
          ...jar.filter((entry) => entry.name !== details.name),
          cookie({
            name: details.name,
            value: details.value ?? "",
            domain: details.domain ?? "host-only.example",
          }),
        ];
      }),
      remove: vi.fn(async (_url: string, name: string) => {
        jar = jar.filter((entry) => entry.name !== name);
      }),
      flushStore: vi.fn(async () => undefined),
    },
    fetch: vi.fn(async () => new Response(accountList, { status: 200 })),
  };
  return {
    session: session as unknown as Session,
    raw: session,
    jar: () => jar,
    emit: (changed: Cookie, cause: string, removed: boolean) => {
      for (const listener of listeners) listener({}, changed, cause, removed);
    },
  };
}

const googleRow = (email: string, valid: number, signedOut: number | null) => {
  const row: Array<unknown> = Array.from({ length: 17 }, () => null);
  row[3] = email;
  row[9] = valid;
  row[14] = signedOut;
  return row;
};

const googleList = (...rows: ReadonlyArray<ReadonlyArray<unknown>>) =>
  JSON.stringify(["gaia.l.a.r", rows]);

const SID = cookie({ name: "SID", domain: ".google.com", value: "session-secret" });
const OWNER: PreviewAccountOwner = { environmentId: "env", kind: "project", ownerId: "project-a" };

let logDirectory: string;
let events: Array<PreviewAccountEvent>;
let links: Array<BrowserAccountLink>;

function makeTracker(openable: Readonly<Record<string, Session>> = {}): BrowserAccountTracker {
  return makeBrowserAccountTracker({
    logPath: NodePath.join(logDirectory, "accounts.ndjson"),
    ownerOf: () => OWNER,
    linksOf: () => links,
    addLink: (link) => links.push(link),
    removeLink: (provider, directory) => {
      links = links.filter(
        (link) => link.provider !== provider || !link.profiles.includes(directory),
      );
    },
    openSession: async (directory) => openable[directory] ?? null,
    onEvent: (event) => events.push(event),
    onFailure: (operation, cause) => {
      throw new Error(`${operation}: ${String(cause)}`);
    },
  });
}

beforeEach(() => {
  logDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "browser-accounts-"));
  events = [];
  links = [];
});

afterEach(() => {
  NodeFS.rmSync(logDirectory, { recursive: true, force: true });
});

describe("providerForCookieDomain", () => {
  it("recognizes a provider's domains and nothing else", () => {
    expect(providerForCookieDomain(".google.com")).toBe("google");
    expect(providerForCookieDomain("accounts.google.com")).toBe("google");
    expect(providerForCookieDomain(".github.com")).toBe("github");
    expect(providerForCookieDomain("login.microsoftonline.com")).toBe("microsoft");
    expect(providerForCookieDomain(".example.com")).toBeNull();
  });
});

describe("cookieSetDetails", () => {
  it("keeps a host-only cookie host-only, or Chromium refuses a __Host- name", () => {
    const details = cookieSetDetails(
      cookie({ name: "__Host-a", domain: "app.example.com", hostOnly: true }),
    );
    expect(details.url).toBe("https://app.example.com/");
    expect(details).not.toHaveProperty("domain");
  });

  it("keeps a domain cookie's domain and expiry", () => {
    const details = cookieSetDetails(
      cookie({ name: "a", domain: ".example.com", expirationDate: 123, sameSite: "lax" }),
    );
    expect(details).toMatchObject({
      url: "https://example.com/",
      domain: ".example.com",
      expirationDate: 123,
      sameSite: "lax",
    });
  });

  it("treats a domain without a leading dot as host-only when hostOnly is omitted and normalizes empty paths", () => {
    const details = cookieSetDetails(
      cookie({ name: "SID", domain: "accounts.google.com", path: "" }),
    );
    expect(details.url).toBe("https://accounts.google.com/");
    expect(details.path).toBe("/");
    expect(details).not.toHaveProperty("domain");
  });
});

describe("linkedProfilesFor", () => {
  it("resolves every peer in a cyclic link graph exactly once without self-loops", () => {
    const cyclicLinks: ReadonlyArray<BrowserAccountLink> = [
      { provider: "google", profiles: ["a", "b"] },
      { provider: "google", profiles: ["a", "c"] },
      { provider: "google", profiles: ["d", "c"] },
      { provider: "google", profiles: ["d", "e"] },
      { provider: "google", profiles: ["b", "e"] },
      { provider: "google", profiles: ["b", "d"] },
      { provider: "google", profiles: ["a", "a"] },
      { provider: "github", profiles: ["a", "z"] },
    ];
    expect(new Set(linkedProfilesFor(cyclicLinks, "google", "a"))).toEqual(
      new Set(["b", "c", "d", "e"]),
    );
    expect(linkedProfilesFor(cyclicLinks, "google", "a")).toHaveLength(4);
    expect(linkedProfilesFor(cyclicLinks, "github", "a")).toEqual(["z"]);
  });
});

describe("who is signed in", () => {
  it("reads Google's own answer, including an account it has signed out", async () => {
    const fake = fakeSession(
      [SID],
      googleList(googleRow("work@example.com", 1, null), googleRow("old@example.com", 0, 1)),
    );
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    await tracker.refresh("profile-a");

    expect(
      tracker.sessions().map((session) => [session.provider, session.identity, session.live]),
    ).toEqual([
      ["google", "work@example.com", true],
      ["google", "old@example.com", false],
    ]);
    expect(tracker.hasLiveAccount("profile-a", "google")).toBe(true);
  });

  it("names a GitHub account from its cookie", async () => {
    const fake = fakeSession([
      cookie({ name: "logged_in", domain: ".github.com", value: "yes" }),
      cookie({ name: "dotcom_user", domain: ".github.com", value: "octocat" }),
    ]);
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    await tracker.refresh("profile-a");
    expect(tracker.sessions()).toMatchObject([{ provider: "github", identity: "octocat" }]);
  });

  it("keeps what it knows when Google's check fails", async () => {
    const fake = fakeSession([SID], googleList(googleRow("work@example.com", 1, null)));
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    await tracker.refresh("profile-a");
    fake.raw.fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    await tracker.refresh("profile-a");
    expect(tracker.hasLiveAccount("profile-a", "google")).toBe(true);
  });

  it("records a session Google ended even though its cookies are still there", async () => {
    const fake = fakeSession([SID], googleList(googleRow("work@example.com", 1, null)));
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    await tracker.refresh("profile-a");
    fake.raw.fetch.mockResolvedValueOnce(
      new Response(googleList(googleRow("work@example.com", 0, null)), { status: 200 }),
    );
    await tracker.refresh("profile-a");
    expect(events).toMatchObject([
      { reason: "session-ended", provider: "google", identity: "work@example.com" },
    ]);
  });

  it("offers the project with the most accounts, naming all of them", async () => {
    const one = fakeSession([SID], googleList(googleRow("solo@example.com", 1, null)));
    const two = fakeSession(
      [SID],
      googleList(
        googleRow("work@example.com", 1, null),
        googleRow("home@example.com", 1, null),
        googleRow("old@example.com", 0, 1),
      ),
    );
    const tracker = makeTracker();
    tracker.attach("one", one.session);
    tracker.attach("two", two.session);
    await tracker.refresh("one");
    await tracker.refresh("two");
    expect(tracker.findLiveElsewhere("here", "google")).toMatchObject({
      directory: "two",
      identity: "work@example.com, home@example.com",
    });
  });

  it("offers only what another project would add to this one", async () => {
    const here = fakeSession([SID], googleList(googleRow("home@example.com", 1, null)));
    const other = fakeSession(
      [SID],
      googleList(googleRow("home@example.com", 1, null), googleRow("work@example.com", 1, null)),
    );
    const tracker = makeTracker();
    tracker.attach("here", here.session);
    tracker.attach("other", other.session);
    await tracker.refresh("here");
    await tracker.refresh("other");
    expect(tracker.findLiveElsewhere("here", "google")).toMatchObject({
      directory: "other",
      identity: "work@example.com",
    });
    expect(tracker.findLiveElsewhere("other", "google")).toBeNull();
  });

  it("offers a project's account to another profile, but never an agent's", async () => {
    const project = fakeSession([SID], googleList(googleRow("work@example.com", 1, null)));
    const tracker = makeBrowserAccountTracker({
      logPath: NodePath.join(logDirectory, "accounts.ndjson"),
      ownerOf: (directory) => ({
        environmentId: "env",
        kind: directory === "agent" ? "agent" : "project",
        ownerId: directory,
      }),
      linksOf: () => links,
      addLink: () => undefined,
      removeLink: () => undefined,
      openSession: async () => null,
      onEvent: () => undefined,
      onFailure: () => undefined,
    });
    tracker.attach("agent", project.session);
    await tracker.refresh("agent");
    expect(tracker.findLiveElsewhere("here", "google")).toBeNull();

    const second = fakeSession([SID], googleList(googleRow("work@example.com", 1, null)));
    tracker.attach("project-a", second.session);
    await tracker.refresh("project-a");
    expect(tracker.findLiveElsewhere("here", "google")).toMatchObject({
      directory: "project-a",
      identity: "work@example.com",
    });
  });
});

describe("sign-out log", () => {
  it("records a removed session cookie with its cause and no cookie value", async () => {
    const fake = fakeSession([SID], googleList(googleRow("work@example.com", 1, null)));
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    await tracker.refresh("profile-a");

    fake.emit(SID, "expired", true);
    await tracker.flushLog?.();

    expect(events).toMatchObject([
      {
        reason: "signed-out",
        provider: "google",
        identity: "work@example.com",
        directory: "profile-a",
        cookieCause: "expired",
      },
    ]);
    const log = NodeFS.readFileSync(NodePath.join(logDirectory, "accounts.ndjson"), "utf8");
    expect(log).toContain("signed-out");
    expect(log).not.toContain("session-secret");
  });

  it("does not read a rotation as a sign-out", () => {
    const fake = fakeSession([SID]);
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    fake.emit(SID, "overwrite", true);
    expect(events).toEqual([]);
  });

  it("ignores other sites' cookies entirely", () => {
    const fake = fakeSession();
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    fake.emit(cookie({ name: "SID", domain: ".example.com" }), "explicit", true);
    expect(events).toEqual([]);
  });

  it("reloads recent events after a restart", async () => {
    const fake = fakeSession([SID]);
    const tracker = makeTracker();
    tracker.attach("profile-a", fake.session);
    fake.emit(SID, "explicit", true);
    await tracker.flushLog?.();
    const restarted = makeTracker();
    await restarted.flushLog?.();
    expect(restarted.recentEvents()).toMatchObject([{ reason: "signed-out" }]);
  });
});

describe("linked accounts", () => {
  const other = cookie({ name: "other-site", domain: ".example.com", value: "private" });

  it("copies only that provider's cookies and remembers the link", async () => {
    const from = fakeSession([SID, other], googleList(googleRow("work@example.com", 1, null)));
    const to = fakeSession([], googleList(googleRow("work@example.com", 1, null)));
    const tracker = makeTracker();
    tracker.attach("from", from.session);
    tracker.attach("to", to.session);

    await tracker.link("google", "from", "to");

    expect(to.jar().map((entry) => entry.name)).toEqual(["SID"]);
    expect(links).toEqual([{ provider: "google", profiles: ["from", "to"] }]);
    expect(tracker.hasLiveAccount("to", "google")).toBe(true);
  });

  it("carries a rotated session cookie across, and does not echo it back", async () => {
    const from = fakeSession([SID]);
    const to = fakeSession();
    const tracker = makeTracker();
    tracker.attach("from", from.session);
    tracker.attach("to", to.session);
    links = [{ provider: "google", profiles: ["from", "to"] }];

    const rotated = { ...SID, value: "rotated" };
    from.emit(rotated, "explicit", false);
    await vi.waitFor(() => expect(to.raw.cookies.set).toHaveBeenCalledTimes(1));

    to.emit(rotated, "explicit", false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(from.raw.cookies.set).not.toHaveBeenCalled();
  });

  it("carries a deliberate sign-out across, but lets an expiry stay local", async () => {
    const from = fakeSession([SID]);
    const to = fakeSession([SID]);
    const tracker = makeTracker();
    tracker.attach("from", from.session);
    tracker.attach("to", to.session);
    links = [{ provider: "google", profiles: ["from", "to"] }];

    from.emit(SID, "expired", true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(to.raw.cookies.remove).not.toHaveBeenCalled();

    from.emit(SID, "explicit", true);
    await vi.waitFor(() => expect(to.raw.cookies.remove).toHaveBeenCalledTimes(1));
  });

  it("signing out clears only that provider, ends the link and tells the site", async () => {
    const fake = fakeSession([SID, other]);
    const tracker = makeTracker();
    tracker.attach("from", fake.session);
    links = [{ provider: "google", profiles: ["from", "to"] }];

    await tracker.signOut("google", "from");

    expect(fake.jar().map((entry) => entry.name)).toEqual(["other-site"]);
    expect(links).toEqual([]);
    expect(fake.raw.fetch).toHaveBeenCalledWith(
      "https://accounts.google.com/Logout",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("does not enter a cookie-sync storm across a 5-profile cyclic graph when Chromium echoes writes", async () => {
    // Emulate real Chromium: every `cookies.set` fires `changed` asynchronously on that session.
    function echoingSession() {
      const base = fakeSession();
      base.raw.cookies.set.mockImplementation(
        async (details: { name: string; value?: string; domain?: string; path?: string }) => {
          const stored = cookie({
            name: details.name,
            value: details.value ?? "",
            domain: details.domain ?? "accounts.google.com",
            hostOnly: details.domain === undefined,
            path: details.path ?? "/",
          });
          queueMicrotask(() => base.emit(stored, "explicit", false));
        },
      );
      return base;
    }

    const sessions = {
      a: echoingSession(),
      b: echoingSession(),
      c: echoingSession(),
      d: echoingSession(),
      e: echoingSession(),
    };
    const tracker = makeTracker();
    for (const [id, entry] of Object.entries(sessions)) {
      tracker.attach(id, entry.session);
    }
    // Exact cyclic 5-profile topology (triangles + 4-cycles).
    links = [
      { provider: "google", profiles: ["a", "b"] },
      { provider: "google", profiles: ["a", "c"] },
      { provider: "google", profiles: ["d", "c"] },
      { provider: "google", profiles: ["d", "e"] },
      { provider: "google", profiles: ["b", "e"] },
      { provider: "google", profiles: ["b", "d"] },
    ];

    const rotated = cookie({ name: "SIDCC", domain: ".google.com", value: "v1" });
    // Emit twice rapidly (what collapsed the old Set-based ownWrites into an exponential storm).
    sessions.a.emit(rotated, "explicit", false);
    sessions.a.emit(rotated, "explicit", false);

    await vi.waitFor(() => {
      expect(sessions.b.raw.cookies.set).toHaveBeenCalledTimes(1);
      expect(sessions.c.raw.cookies.set).toHaveBeenCalledTimes(1);
      expect(sessions.d.raw.cookies.set).toHaveBeenCalledTimes(1);
      expect(sessions.e.raw.cookies.set).toHaveBeenCalledTimes(1);
    });
    // Drain several event-loop turns to verify zero echo ping-pong.
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(sessions.a.raw.cookies.set).not.toHaveBeenCalled();
    expect(sessions.b.raw.cookies.set).toHaveBeenCalledTimes(1);
    expect(sessions.c.raw.cookies.set).toHaveBeenCalledTimes(1);
    expect(sessions.d.raw.cookies.set).toHaveBeenCalledTimes(1);
    expect(sessions.e.raw.cookies.set).toHaveBeenCalledTimes(1);
  });

  it("suppresses echoes even when Chromium normalizes domain casing, leading dot, or empty path", async () => {
    const a = fakeSession();
    const b = fakeSession();
    b.raw.cookies.set.mockImplementation(async (details: { name: string; value?: string }) => {
      queueMicrotask(() =>
        b.emit(
          cookie({
            name: details.name,
            value: details.value ?? "",
            domain: ".accounts.google.com",
            hostOnly: false,
            path: "/",
          }),
          "explicit",
          false,
        ),
      );
    });
    const tracker = makeTracker();
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    a.emit(
      cookie({
        name: "NID",
        domain: "ACCOUNTS.GOOGLE.COM",
        hostOnly: false,
        path: "",
        value: "tok-1",
      }),
      "explicit",
      false,
    );

    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(a.raw.cookies.set).not.toHaveBeenCalled();
    expect(b.raw.cookies.set).toHaveBeenCalledTimes(1);
  });

  it("suppresses secondary removal echoes when cookies.remove deletes multiple matching cookies", async () => {
    const a = fakeSession();
    const b = fakeSession();
    b.raw.cookies.remove.mockImplementation(async () => {
      // Chromium removes every cookie matching url + name, even on different paths/domains.
      queueMicrotask(() => {
        b.emit(cookie({ name: "OTZ", domain: ".google.com", path: "/" }), "explicit", true);
        b.emit(
          cookie({ name: "OTZ", domain: "accounts.google.com", hostOnly: true, path: "/sub" }),
          "explicit",
          true,
        );
      });
    });
    const tracker = makeTracker();
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    a.emit(cookie({ name: "OTZ", domain: ".google.com", path: "/" }), "explicit", true);

    await vi.waitFor(() => expect(b.raw.cookies.remove).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(a.raw.cookies.remove).not.toHaveBeenCalled();
    expect(b.raw.cookies.remove).toHaveBeenCalledTimes(1);
  });

  it("coalesces rapid bursts for the same cookie into one write of the latest value and skips no-op repeats", async () => {
    const a = fakeSession();
    const b = fakeSession();
    const tracker = makeTracker();
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    for (let i = 1; i <= 20; i += 1) {
      a.emit(cookie({ name: "SIDCC", domain: ".google.com", value: `v${i}` }), "explicit", false);
    }

    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(1));
    expect(b.raw.cookies.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "SIDCC", value: "v20" }),
    );

    // Repeating the same value does not re-write to `b`.
    a.emit(cookie({ name: "SIDCC", domain: ".google.com", value: "v20" }), "explicit", false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(b.raw.cookies.set).toHaveBeenCalledTimes(1);

    // A cookie with the same name/domain on a different path is tracked independently.
    a.emit(
      cookie({ name: "SIDCC", domain: ".google.com", path: "/mail", value: "mail-v1" }),
      "explicit",
      false,
    );
    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(2));
    expect(b.raw.cookies.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "SIDCC", path: "/mail", value: "mail-v1" }),
    );
  });

  it("releases own-write suppression on failed cookies.set so subsequent changes still sync", async () => {
    const a = fakeSession();
    const b = fakeSession();
    const failures: Array<string> = [];
    const tracker = makeBrowserAccountTracker({
      logPath: NodePath.join(logDirectory, "accounts.ndjson"),
      ownerOf: () => OWNER,
      linksOf: () => links,
      addLink: (link) => links.push(link),
      removeLink: () => undefined,
      openSession: async () => null,
      onEvent: (event) => events.push(event),
      onFailure: (operation) => failures.push(operation),
    });
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    b.raw.cookies.set.mockRejectedValueOnce(new Error("transient failure"));
    const updated = cookie({ name: "SID", domain: ".google.com", value: "fresh" });
    a.emit(updated, "explicit", false);
    await vi.waitFor(() => expect(failures).toEqual(["sync linked account"]));

    // A later external change with the same value still propagates cleanly.
    a.emit(updated, "explicit", false);
    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(2));
  });

  it("expires unconsumed own-write markers after OWN_WRITE_TTL_MS", async () => {
    let clock = 50_000;
    const a = fakeSession();
    const b = fakeSession();
    const tracker = makeBrowserAccountTracker({
      logPath: NodePath.join(logDirectory, "accounts.ndjson"),
      ownerOf: () => OWNER,
      linksOf: () => links,
      addLink: (link) => links.push(link),
      removeLink: () => undefined,
      openSession: async () => null,
      onEvent: () => undefined,
      onFailure: () => undefined,
      now: () => clock,
    });
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    const tok = cookie({ name: "SID", domain: ".google.com", value: "v1" });
    a.emit(tok, "explicit", false);
    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(1));

    // Suppose `b` never emitted an echo; after TTL expires, a genuine change on `b`
    // to a different value (or after `a` changed) is not swallowed as an echo.
    clock += OWN_WRITE_TTL_MS + 1;
    a.emit(cookie({ name: "SID", domain: ".google.com", value: "v2" }), "explicit", false);
    await vi.waitFor(() => expect(b.raw.cookies.set).toHaveBeenCalledTimes(2));

    b.emit(tok, "explicit", false);
    await vi.waitFor(() => expect(a.raw.cookies.set).toHaveBeenCalledTimes(1));
  });

  it("cancels queued linked writes for a profile when signing out", async () => {
    const a = fakeSession([SID]);
    const b = fakeSession([SID]);
    const tracker = makeTracker();
    tracker.attach("a", a.session);
    tracker.attach("b", b.session);
    links = [{ provider: "google", profiles: ["a", "b"] }];

    a.emit(
      cookie({ name: "SID", domain: ".google.com", value: "queued-before-signout" }),
      "explicit",
      false,
    );
    await tracker.signOut("google", "b");
    await new Promise((resolve) => setImmediate(resolve));

    expect(b.raw.cookies.set).not.toHaveBeenCalled();
  });
});

describe("linked cookies that change faster than the limit", () => {
  const LIMIT = COOKIE_SYNC_MAX_WRITES_PER_WINDOW;
  /** `SIDCC` rather than `SID`, whose changes also start the account refresh timer. */
  const sidcc = (value: string) => cookie({ name: "SIDCC", domain: ".google.com", value });

  let failures: Array<{ operation: string; cause: unknown }>;

  // One fake clock drives both `Date.now()` and the timers. `vi.waitFor` is avoided
  // here because it moves fake time forward by itself.
  beforeEach(() => {
    vi.useFakeTimers();
    failures = [];
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTimeAsync(0);
  const valuesOf = (fake: ReturnType<typeof fakeSession>, name = "SIDCC") =>
    fake.raw.cookies.set.mock.calls
      .map(([details]) => details)
      .filter((details) => details.name === name)
      .map((details) => details.value);

  /** Profiles linked in a chain, on a tracker that collects failures instead of throwing. */
  function linkedProfiles<const Name extends string>(...names: ReadonlyArray<Name>) {
    const fakes = Object.fromEntries(names.map((name) => [name, fakeSession()])) as Record<
      Name,
      ReturnType<typeof fakeSession>
    >;
    const tracker = makeBrowserAccountTracker({
      logPath: NodePath.join(logDirectory, "accounts.ndjson"),
      ownerOf: () => OWNER,
      linksOf: () => links,
      addLink: (link) => links.push(link),
      removeLink: (provider, directory) => {
        links = links.filter(
          (link) => link.provider !== provider || !link.profiles.includes(directory),
        );
      },
      openSession: async () => null,
      onEvent: (event) => events.push(event),
      onFailure: (operation, cause) => failures.push({ operation, cause }),
    });
    for (const name of names) tracker.attach(name, fakes[name].session);
    links = names.slice(1).map((name, index) => ({
      provider: "google" as const,
      profiles: [names[index] as string, name] as const,
    }));
    return { tracker, ...fakes };
  }

  /** Changes a cookie `count` times, letting each change reach the linked profiles. */
  async function burst(fake: ReturnType<typeof fakeSession>, count = 30) {
    for (let i = 0; i < count; i += 1) {
      fake.emit(sidcc(`v${i}`), "explicit", false);
      await settle();
    }
  }

  it("throttles a burst, then leaves every linked profile on the newest value", async () => {
    const { a, b, c } = linkedProfiles("a", "b", "c");
    await burst(a);

    for (const target of [b, c]) {
      expect(valuesOf(target)).toHaveLength(LIMIT);
      expect(valuesOf(target).at(-1)).toBe(`v${LIMIT - 1}`);
    }
    // One warning per profile, and one timer per profile rather than per change.
    expect(failures).toHaveLength(2);
    for (const failure of failures) {
      expect(failure.operation).toBe("sync linked account");
      expect(failure.cause).toBeInstanceOf(BrowserAccountSyncThrottledError);
    }
    expect(vi.getTimerCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS - 1);
    expect(valuesOf(b)).toHaveLength(LIMIT);
    expect(valuesOf(c)).toHaveLength(LIMIT);

    await vi.advanceTimersByTimeAsync(1);
    for (const target of [b, c]) {
      expect(valuesOf(target)).toHaveLength(LIMIT + 1);
      expect(valuesOf(target).at(-1)).toBe("v29");
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(a.raw.cookies.set).not.toHaveBeenCalled();
  });

  it("never exceeds the limit in any window while a cookie keeps changing", async () => {
    const { a, b } = linkedProfiles("a", "b");
    const started = Date.now();
    const writesByWindow = new Map<number, number>();
    b.raw.cookies.set.mockImplementation(async () => {
      const window = Math.floor((Date.now() - started) / COOKIE_SYNC_WINDOW_MS);
      writesByWindow.set(window, (writesByWindow.get(window) ?? 0) + 1);
    });

    for (let i = 0; i < 300; i += 1) {
      a.emit(sidcc(`v${i}`), "explicit", false);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect([...writesByWindow.values()]).toEqual([LIMIT, LIMIT, LIMIT, 1]);
    expect(valuesOf(b).at(-1)).toBe("v299");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("writes other cookies straight away while one waits", async () => {
    const { a, b } = linkedProfiles("a", "b");
    await burst(a);

    a.emit(cookie({ name: "NID", domain: ".google.com", value: "n1" }), "explicit", false);
    await settle();
    expect(valuesOf(b, "NID")).toEqual(["n1"]);
    expect(valuesOf(b)).toHaveLength(LIMIT);

    await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS);
    expect(valuesOf(b).at(-1)).toBe("v29");
  });

  it("delivers each waiting cookie when its own window ends", async () => {
    const { a, b } = linkedProfiles("a", "b");
    await burst(a);
    await vi.advanceTimersByTimeAsync(4_000);
    for (let i = 0; i < 30; i += 1) {
      a.emit(cookie({ name: "NID", domain: ".google.com", value: `n${i}` }), "explicit", false);
      await settle();
    }
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(6_000);
    expect(valuesOf(b).at(-1)).toBe("v29");
    expect(valuesOf(b, "NID")).toHaveLength(LIMIT);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(valuesOf(b, "NID").at(-1)).toBe("n29");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still delivers when the computer's clock is set back", async () => {
    const { a, b } = linkedProfiles("a", "b");
    await burst(a);
    vi.setSystemTime(Date.now() - 60 * 60 * 1_000);
    await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS);
    expect(valuesOf(b).at(-1)).toBe("v29");
  });

  describe("never writes a waiting value after", () => {
    it("the profile signs out from the Accounts page", async () => {
      const { a, b, tracker } = linkedProfiles("a", "b");
      await burst(a);
      await tracker.signOut("google", "b");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
    });

    it("the profile it came from signs out, even if the two are linked again", async () => {
      const { a, b, tracker } = linkedProfiles("a", "b");
      await burst(a);
      await tracker.signOut("google", "a");
      expect(vi.getTimerCount()).toBe(0);
      await tracker.link("google", "b", "a");
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
    });

    it("the link is removed", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a);
      links = [];
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("the profile signs out on the website", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a);
      b.emit(SID, "expired-overwrite", true);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a website sign-out elsewhere is carried to the profile", async () => {
      const { a, b } = linkedProfiles("a", "b");
      const signedOutBefore: Array<string> = [];
      b.raw.cookies.remove.mockImplementation(async (_url: string, name: string) => {
        signedOutBefore.push(name);
      });
      await burst(a);
      // A throttled removal is part of the sign-out, so it must survive it.
      for (let i = 0; i < 30; i += 1) {
        a.emit(cookie({ name: "NID", domain: ".google.com", value: `n${i}` }), "explicit", false);
        await settle();
      }
      a.emit(cookie({ name: "NID", domain: ".google.com" }), "explicit", true);
      a.emit(SID, "explicit", true);
      await settle();
      expect(signedOutBefore).toEqual(["SID"]);

      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(signedOutBefore).toEqual(["SID", "NID"]);
    });
  });

  describe("lets the newest change win when", () => {
    it("the cookie flips back to what the profile already has", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a, LIMIT + 1);
      a.emit(sidcc(`v${LIMIT - 1}`), "explicit", false);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(valuesOf(b).at(-1)).toBe(`v${LIMIT - 1}`);
    });

    it("the profile changes the cookie itself", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a);
      b.emit(sidcc("own"), "explicit", false);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(valuesOf(a)).toEqual(["own"]);
    });

    it("the cookie is removed while a value waits", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a);
      a.emit(sidcc("v29"), "explicit", true);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS);
      expect(valuesOf(b)).toHaveLength(LIMIT);
      expect(b.raw.cookies.remove).toHaveBeenCalledTimes(1);
    });

    it("the profile is linked to a different sign-in", async () => {
      const { a, b, tracker } = linkedProfiles("a", "b");
      const fresh = fakeSession([sidcc("fresh")]);
      tracker.attach("fresh", fresh.session);
      await burst(a);
      await tracker.link("google", "fresh", "b");
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS * 2);
      expect(valuesOf(b)).toHaveLength(LIMIT + 1);
      expect(valuesOf(b).at(-1)).toBe("fresh");
    });

    it("a profile is linked to one that is still waiting for it", async () => {
      const { a, b, tracker } = linkedProfiles("a", "b");
      const late = fakeSession();
      tracker.attach("late", late.session);
      await burst(a);
      await tracker.link("google", "b", "late");
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS);
      expect(valuesOf(b).at(-1)).toBe("v29");
      expect(valuesOf(late).at(-1)).toBe("v29");
    });

    it("the profile's older copy runs out", async () => {
      const { a, b } = linkedProfiles("a", "b");
      await burst(a);
      b.emit(sidcc(`v${LIMIT - 1}`), "expired", true);
      await vi.advanceTimersByTimeAsync(COOKIE_SYNC_WINDOW_MS);
      expect(valuesOf(b).at(-1)).toBe("v29");
    });
  });
});

describe("rewriteStoredCookies", () => {
  it("rewrites every cookie and flushes, counting what Chromium refuses", async () => {
    const fake = fakeSession([SID, cookie({ name: "bad", domain: ".example.com" })]);
    fake.raw.cookies.set.mockImplementationOnce(async () => undefined);
    fake.raw.cookies.set.mockImplementationOnce(async () => {
      throw new Error("refused");
    });
    await expect(rewriteStoredCookies(fake.session)).resolves.toEqual({ rewritten: 1, failed: 1 });
    expect(fake.raw.cookies.flushStore).toHaveBeenCalled();
  });
});

describe("Google session cookie presence detection", () => {
  const nowMs = 1_700_000_000_000;

  it("detects active Google auth cookies on .google.com and accounts.google.com", async () => {
    expect(
      hasGoogleSessionCookies(
        [cookie({ name: "SID", domain: ".google.com", value: "secret-sid" })],
        nowMs,
      ),
    ).toBe(true);
    expect(
      hasGoogleSessionCookies(
        [cookie({ name: "__Secure-1PSID", domain: ".google.com", value: "secret-1psid" })],
        nowMs,
      ),
    ).toBe(true);
    expect(
      hasGoogleSessionCookies(
        [
          cookie({
            name: "__Host-1PLSID",
            domain: "accounts.google.com",
            hostOnly: true,
            value: "secret-lsid",
          }),
        ],
        nowMs,
      ),
    ).toBe(true);
    const fake = fakeSession([
      cookie({ name: "LSID", domain: "accounts.google.com", value: "secret-lsid" }),
    ]);
    await expect(sessionHasGoogleAuthCookie(fake.session, nowMs)).resolves.toBe(true);
    expect(fake.raw.cookies.get).toHaveBeenCalledWith({ url: "https://accounts.google.com/" });
  });

  it("ignores non-auth, empty, expired, and spoofed-domain cookies", async () => {
    expect(
      hasGoogleSessionCookies(
        [
          cookie({ name: "NID", domain: ".google.com", value: "anon" }),
          cookie({ name: "ACCOUNT_CHOOSER", domain: "accounts.google.com", value: "remembered" }),
          cookie({ name: "CONSENT", domain: ".google.com", value: "YES+" }),
          cookie({ name: "SID", domain: ".google.com", value: "   " }),
          cookie({
            name: "SID",
            domain: ".google.com",
            value: "expired-token",
            expirationDate: Math.floor((nowMs - 1_000) / 1_000),
          }),
          cookie({ name: "SID", domain: ".evil-google.com", value: "spoof" }),
          cookie({ name: "LSID", domain: "accounts.google.com.example.com", value: "spoof" }),
        ],
        nowMs,
      ),
    ).toBe(false);
    await expect(sessionHasGoogleAuthCookie(null, nowMs)).resolves.toBe(false);
  });

  it("reports live, signed-out, and unknown tracker states for Google profiles", async () => {
    const live = fakeSession([SID], googleList(googleRow("ada@example.com", 1, null)));
    const signedOut = fakeSession([SID], googleList(googleRow("ada@example.com", 0, 1)));
    const tracker = makeTracker();
    tracker.attach("profile-live", live.session);
    tracker.attach("profile-out", signedOut.session);

    expect(tracker.googleSessionState?.("profile-live")).toBe("unknown");
    await tracker.refresh("profile-live");
    await tracker.refresh("profile-out");

    expect(tracker.googleSessionState?.("profile-live")).toBe("live");
    expect(tracker.googleSessionState?.("profile-out")).toBe("signed-out");

    // A fresh SID write schedules a debounced refresh, so callers fall back to live cookies until it completes.
    signedOut.emit(
      cookie({ name: "SID", domain: ".google.com", value: "fresh-sid" }),
      "explicit",
      false,
    );
    expect(tracker.googleSessionState?.("profile-out")).toBe("unknown");
  });
});
