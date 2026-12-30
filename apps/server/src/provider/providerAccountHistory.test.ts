import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  PROVIDER_PAST_ACCOUNT_LIMIT,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  EMPTY_PROVIDER_ACCOUNT_HISTORY,
  forgetPastAccount,
  importPastAccounts,
  noteLiveAccountUsage,
  observeCachedProviderAccount,
  observeProviderAccount,
  type ProviderAccountHistory,
  providerPastAccountId,
  readProviderAccountHistory,
  usageReportPredatesAccount,
  withProviderAccountHistory,
  writeProviderAccountHistory,
} from "./providerAccountHistory.ts";

const encodeServerProvider = Schema.encodeSync(ServerProvider);
const codexId = ProviderInstanceId.make("codex");
const codex = ProviderDriverKind.make("codex");
const HOME = "home@example.com";
const WORK = "work@example.com";

const at = (minutes: number) =>
  DateTime.formatIso(
    DateTime.makeUnsafe(Date.parse("2026-12-12T09:00:00.000Z") + minutes * 60_000),
  );

const weekly = (usedPercent: number) => ({
  rateLimits: {
    primary: {
      usedPercent,
      windowDurationMins: 10_080,
      resetsAt: Date.parse("2026-12-19T09:00:00.000Z") / 1_000,
    },
  },
});

/** A Codex check `minutes` into the test. */
const check = (
  minutes: number,
  auth: ServerProvider["auth"],
  usedPercent?: number,
  overrides?: Partial<ServerProvider>,
): ServerProvider => ({
  instanceId: codexId,
  driver: codex,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth,
  checkedAt: at(minutes),
  models: [],
  slashCommands: [],
  skills: [],
  ...(usedPercent === undefined
    ? {}
    : { accountUsage: weekly(usedPercent), accountUsageReportedAt: at(minutes) }),
  ...overrides,
});
const signedIn = (email: string, label = "ChatGPT Plus") =>
  ({ status: "authenticated", type: "chatgpt", label, email }) as const;
/** Codex names no account for an API key. */
const API_KEY = { status: "authenticated", type: "apiKey", label: "OpenAI API Key" } as const;
const SIGNED_OUT = { status: "unauthenticated" } as const;
const UNKNOWN = { status: "unknown" } as const;

const observe = (
  checks: ReadonlyArray<ServerProvider>,
  from: ProviderAccountHistory = EMPTY_PROVIDER_ACCOUNT_HISTORY,
) => checks.reduce((history, next) => observeProviderAccount(history, next, next), from);

/** What the account list would be told, given the last check. */
const listed = (history: ProviderAccountHistory, provider = check(999, UNKNOWN)) => {
  const shown = withProviderAccountHistory(history, provider);
  return {
    since: shown.accountSince,
    past: shown.pastAccounts?.map((account) => ({
      email: account.email,
      plan: account.plan,
      used: account.windows.map((window) => window.usedPercent),
      lastSignedInAt: account.lastSignedInAt,
    })),
  };
};

describe("observeProviderAccount", () => {
  it("lists nothing while the first account stays signed in", () => {
    const history = observe([check(0, signedIn(HOME), 10), check(5, signedIn(HOME), 20)]);
    assert.deepStrictEqual(listed(history), { since: undefined, past: [] });
  });

  it("moves an account to the past when another one signs in", () => {
    const history = observe([
      check(0, signedIn(HOME), 10),
      check(5, signedIn(HOME), 40),
      check(10, signedIn(WORK, "ChatGPT Pro"), 3),
    ]);
    assert.deepStrictEqual(listed(history), {
      since: at(10),
      past: [{ email: HOME, plan: "ChatGPT Plus", used: [40], lastSignedInAt: at(5) }],
    });
  });

  it("keeps one row for an account that signs out before another signs in", () => {
    const signedOut = observe([check(0, signedIn(HOME), 40), check(5, SIGNED_OUT)]);
    assert.deepStrictEqual(
      listed(signedOut).past?.map((account) => account.email),
      [HOME],
    );
    assert.isUndefined(listed(signedOut).since);
    const replaced = observe([check(6, SIGNED_OUT), check(10, signedIn(WORK), 3)], signedOut);
    assert.strictEqual(listed(replaced).since, at(10));
    assert.deepStrictEqual(
      listed(replaced).past?.map((account) => account.email),
      [HOME],
    );
  });

  it("changes nothing while a check can't say who is signed in", () => {
    const before = observe([check(0, signedIn(HOME), 40)]);
    assert.strictEqual(observe([check(5, UNKNOWN)], before), before);
    assert.strictEqual(
      observe([check(5, SIGNED_OUT, undefined, { enabled: false })], before),
      before,
    );
    assert.strictEqual(
      observe([check(5, SIGNED_OUT, undefined, { installed: false })], before),
      before,
    );
    // The next account it does name is still compared with the last one it named.
    assert.deepStrictEqual(
      listed(observe([check(5, UNKNOWN), check(10, signedIn(WORK))], before)).past?.map(
        (account) => [account.email, account.lastSignedInAt],
      ),
      [[HOME, at(0)]],
    );
  });

  it("ends an account's time when a login without an email replaces it, and lists only the account", () => {
    const home = check(0, signedIn(HOME), 40);
    const emails = (history: ProviderAccountHistory) =>
      listed(history).past?.map((account) => account.email);
    const onKey = observe([home, check(5, API_KEY)]);
    assert.strictEqual(listed(onKey).since, at(5));
    assert.deepStrictEqual(emails(onKey), [HOME]);
    // The same kind of login, still there, or a check that can't say.
    assert.strictEqual(observe([check(6, API_KEY), check(7, UNKNOWN)], onKey), onKey);

    const backHome = observe([check(10, signedIn(HOME), 41)], onKey);
    assert.deepStrictEqual(listed(backHome), { since: at(10), past: [] });

    const afterSignOut = observe([home, check(5, SIGNED_OUT), check(6, API_KEY)]);
    assert.strictEqual(listed(afterSignOut).since, at(6));
    assert.deepStrictEqual(emails(afterSignOut), [HOME]);
  });

  it("doesn't take one login without an email for the next", () => {
    const first = observe([check(0, API_KEY)]);
    assert.deepStrictEqual(listed(first), { since: undefined, past: [] });
    const signedOut = observe([check(5, SIGNED_OUT)], first);
    assert.strictEqual(observe([check(6, SIGNED_OUT)], signedOut), signedOut);
    assert.deepStrictEqual(listed(observe([check(10, API_KEY)], signedOut)), {
      since: at(5),
      past: [],
    });
    assert.strictEqual(
      listed(observe([check(5, { status: "authenticated", type: "amazonBedrock" })], first)).since,
      at(5),
    );
    assert.strictEqual(listed(observe([check(5, signedIn(HOME))], first)).since, at(5));
  });

  it("doesn't call an account past when its email may just be missing", () => {
    const { email: _email, ...nameless } = signedIn(HOME);
    const missing = observe([check(0, signedIn(HOME), 40), check(5, nameless)]);
    assert.deepStrictEqual(listed(missing), { since: at(5), past: [] });
    assert.deepStrictEqual(listed(observe([check(10, signedIn(HOME), 41)], missing)).past, []);
    assert.deepStrictEqual(
      listed(observe([check(10, API_KEY)], missing)).past?.map((account) => account.email),
      [HOME],
    );
  });

  it("goes by the check, not by an account carried through a failed one", () => {
    const before = observe([check(0, signedIn(HOME), 40)]);
    const carried = check(5, signedIn(HOME), 40);
    assert.strictEqual(observeProviderAccount(before, check(5, UNKNOWN), carried), before);
  });

  it("makes a past account current again without leaving a second row", () => {
    const history = observe([
      check(0, signedIn(HOME), 40),
      check(5, signedIn(WORK), 3),
      check(10, signedIn("  Home@Example.com ")),
    ]);
    assert.deepStrictEqual(listed(history), {
      since: at(10),
      past: [{ email: WORK, plan: "ChatGPT Plus", used: [3], lastSignedInAt: at(5) }],
    });
    // Its last reading is still its own if this check brought no newer one.
    const again = observe([check(15, signedIn(WORK))], history);
    assert.deepStrictEqual(listed(again).past?.[0]?.used, [40]);
  });

  it("doesn't start over when the same account signs back in", () => {
    const history = observe([
      check(0, signedIn(HOME), 40),
      check(5, SIGNED_OUT),
      check(10, signedIn(HOME), 41),
    ]);
    assert.deepStrictEqual(listed(history), { since: undefined, past: [] });
  });

  it("treats a plan change as the same account and remembers the newer plan", () => {
    const history = observe([
      check(0, signedIn(HOME, "ChatGPT Plus"), 40),
      check(5, signedIn(HOME, "ChatGPT Pro"), 8),
    ]);
    assert.deepStrictEqual(listed(history).past, []);
    assert.strictEqual(
      listed(observe([check(10, signedIn(WORK))], history)).past?.[0]?.plan,
      "ChatGPT Pro",
    );
  });

  it("keeps no history for a name that doesn't identify an account", () => {
    const history = observe([
      check(0, signedIn("Sam Doe")),
      check(5, { status: "authenticated", type: "chatgpt" }),
      check(10, signedIn("Alex Doe")),
    ]);
    assert.deepStrictEqual(listed(history), { since: undefined, past: [] });
  });

  it("never keeps what one session spent as an account's usage", () => {
    const muse = {
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
      accountUsage: { source: "muse-spend", sessionSpend: "4.20", currency: "USD" },
      accountUsageReportedAt: at(0),
    };
    const history = observe([
      check(0, signedIn(HOME), undefined, muse),
      check(5, signedIn(WORK), undefined, muse),
    ]);
    const [past] = withProviderAccountHistory(
      history,
      check(5, UNKNOWN, undefined, muse),
    ).pastAccounts!;
    assert.deepStrictEqual([past?.email, past?.windows, past?.usageReportedAt], [HOME, [], null]);
  });

  it("leaves providers with their own account list alone", () => {
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
    };
    const history = observe([
      check(0, signedIn(HOME), undefined, claude),
      check(5, signedIn(WORK), undefined, claude),
    ]);
    assert.strictEqual(history, EMPTY_PROVIDER_ACCOUNT_HISTORY);
    assert.notProperty(
      withProviderAccountHistory(history, check(5, signedIn(WORK), undefined, claude)),
      "pastAccounts",
    );
  });

  it("drops the least recently used account past the limit, and stays within the contract", () => {
    const history = observe(
      Array.from({ length: PROVIDER_PAST_ACCOUNT_LIMIT + 3 }, (_, index) =>
        check(index, signedIn(`person${index}@example.com`, "P".repeat(900)), 5),
      ),
    );
    const provider = withProviderAccountHistory(history, check(99, UNKNOWN));
    assert.lengthOf(provider.pastAccounts!, PROVIDER_PAST_ACCOUNT_LIMIT);
    assert.strictEqual(provider.pastAccounts?.[0]?.email, "person11@example.com");
    assert.doesNotThrow(() => encodeServerProvider(provider));
  });
});

describe("observeCachedProviderAccount", () => {
  it("starts from the account the status cache last confirmed", () => {
    const history = observeCachedProviderAccount(
      EMPTY_PROVIDER_ACCOUNT_HISTORY,
      check(0, signedIn(HOME), 40),
    );
    assert.deepStrictEqual(listed(observe([check(5, signedIn(WORK))], history)).past, [
      { email: HOME, plan: "ChatGPT Plus", used: [40], lastSignedInAt: at(0) },
    ]);
  });

  it("ignores a cache older than the history, and usage no check confirmed", () => {
    const history = observe([check(0, signedIn(HOME), 40), check(10, signedIn(WORK), 3)]);
    assert.strictEqual(
      observeCachedProviderAccount(history, check(5, signedIn(HOME), 41)),
      history,
    );
    const onKey = observe([check(20, API_KEY)], history);
    assert.strictEqual(observeCachedProviderAccount(onKey, check(15, signedIn(WORK), 4)), onKey);
    // A turn reported 97% after the last check, by which time anyone could be signed in.
    const unconfirmed = observeCachedProviderAccount(
      history,
      check(10, signedIn(WORK), 97, { accountUsageReportedAt: at(12) }),
    );
    assert.deepStrictEqual(
      listed(observe([check(20, signedIn(HOME))], unconfirmed)).past?.[0]?.used,
      [3],
    );
  });
});

describe("usage from running turns", () => {
  const history = observe([
    check(0, signedIn(HOME), 40),
    check(10, signedIn(WORK), 3),
    check(20, signedIn(WORK), 5),
  ]);
  const provider = withProviderAccountHistory(history, check(20, signedIn(WORK), 5));

  it("spots a turn that began under the account that was replaced", () => {
    assert.isTrue(usageReportPredatesAccount(provider.accountSince, at(9)));
    assert.isFalse(usageReportPredatesAccount(provider.accountSince, at(10)));
    assert.isFalse(usageReportPredatesAccount(provider.accountSince, undefined));
    assert.isFalse(usageReportPredatesAccount(undefined, at(9)));
  });

  it("keeps a reading only when the account was confirmed after the turn began", () => {
    const live = { ...provider, accountUsage: weekly(100), accountUsageReportedAt: at(25) };
    const usedOnceReplaced = (turnStartedAt: string | undefined) =>
      listed(
        observe([check(30, signedIn(HOME))], noteLiveAccountUsage(history, live, turnStartedAt)),
      ).past?.[0]?.used;
    assert.deepStrictEqual(usedOnceReplaced(at(15)), [100]);
    // Began after the last check, so the login may have changed in between.
    assert.deepStrictEqual(usedOnceReplaced(at(21)), [5]);
    assert.deepStrictEqual(usedOnceReplaced(at(9)), [5]);
    assert.deepStrictEqual(usedOnceReplaced(undefined), [5]);
  });
});

describe("removing and importing past accounts", () => {
  const history = observe([check(0, signedIn(HOME), 40), check(10, signedIn(WORK), 3)]);
  const homeId = providerPastAccountId(codexId, HOME);
  const now = DateTime.makeUnsafe(at(100));
  const providers = [check(10, signedIn(WORK))];
  const row = (email: string, minutes: number, usedPercent = 70) => ({
    driver: codex,
    email,
    windows: [{ key: "weekly", label: "Weekly", usedPercent, resetAt: null }],
    reportedAt: at(minutes),
  });

  it("forgets one past account, and never the one signed in", () => {
    const forgotten = forgetPastAccount(history, codexId, homeId);
    assert.deepStrictEqual(listed(forgotten).past, []);
    assert.notInclude(JSON.stringify(forgotten), HOME);
    assert.strictEqual(forgetPastAccount(forgotten, codexId, homeId), forgotten);
    assert.strictEqual(
      forgetPastAccount(history, codexId, providerPastAccountId(codexId, WORK)),
      history,
    );
  });

  it("doesn't let an import bring back a removed account, but signing in does", () => {
    const forgotten = forgetPastAccount(history, codexId, homeId);
    assert.strictEqual(importPastAccounts(forgotten, [row(HOME, 50)], providers, now), forgotten);
    const usedAgain = observe(
      [check(60, signedIn(HOME), 41), check(70, signedIn(WORK), 4)],
      forgotten,
    );
    assert.deepStrictEqual(
      listed(usedAgain).past?.map((account) => account.email),
      [HOME],
    );
  });

  it("adds imported accounts, skips the current one and keeps the newer reading", () => {
    const imported = importPastAccounts(
      history,
      [
        row("other@example.com", 5),
        row(WORK, 50),
        row(HOME, -10),
        row("not an email", 5),
        { ...row("ahead@example.com", 5), reportedAt: "2031-01-01T00:00:00.000Z" },
        { ...row("undated@example.com", 5), reportedAt: "soon" },
      ],
      providers,
      now,
    );
    assert.deepStrictEqual(
      listed(imported).past?.map(({ email, used, lastSignedInAt }) => [
        email,
        used,
        lastSignedInAt,
      ]),
      [
        ["ahead@example.com", [70], at(100)],
        ["other@example.com", [70], at(5)],
        [HOME, [40], at(0)],
      ],
    );
  });

  it("imports only where the account can have come from one instance", () => {
    const second = { ...providers[0]!, instanceId: ProviderInstanceId.make("codex_2") };
    assert.strictEqual(
      importPastAccounts(history, [row("other@example.com", 5)], [providers[0]!, second], now),
      history,
    );
    const claude = ProviderDriverKind.make("claudeAgent");
    assert.strictEqual(
      importPastAccounts(
        history,
        [{ ...row("other@example.com", 5), driver: claude }],
        [{ ...providers[0]!, driver: claude }],
        now,
      ),
      history,
    );
  });
});

it.layer(NodeServices.layer)("saved provider account history", (it) => {
  it.effect("reads back what it wrote, and starts over from a damaged file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "account-history-" });
      const filePath = path.join(directory, "history.json");
      const history = observe([check(0, signedIn(HOME), 40), check(10, signedIn(WORK), 3)]);

      assert.deepStrictEqual(yield* readProviderAccountHistory(filePath), {});
      yield* writeProviderAccountHistory(filePath, history);
      assert.deepStrictEqual(yield* readProviderAccountHistory(filePath), history);
      yield* fs.writeFileString(filePath, '{"version":1,"instances":{"codex":');
      assert.deepStrictEqual(yield* readProviderAccountHistory(filePath), {});
    }).pipe(Effect.scoped),
  );
});
