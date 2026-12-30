/**
 * The accounts each single-login provider was signed in to before the current
 * one, with the usage last read for them.
 *
 * Providers such as Codex and Grok hold one login at a time, so signing in to
 * another account used to make the previous one, and what was left on it,
 * disappear. This keeps a record for the account list to show. It is history
 * only: nothing here may feed usage limits, pausing or model choice.
 *
 * @module providerAccountHistory
 */
import * as NodeCrypto from "node:crypto";
import {
  PROVIDER_PAST_ACCOUNT_LIMIT,
  PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT,
  IsoDateTime,
  type ProviderAccountHistoryImportEntry,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerProviderPastAccount,
  type ServerProviderPastAccountWindow,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { accountUsageWindowsForDriver } from "@t3tools/shared/providerUsageWindows";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";

const FORGOTTEN_ACCOUNT_LIMIT = 50;
const TEXT_LIMIT = 200;
const EMAIL_LIMIT = 320;

/** Their figure is what one session spent, which says nothing about the account. */
const SESSION_USAGE_DRIVERS: ReadonlySet<string> = new Set(["muse", "opencode"]);

const InstanceAccountHistory = Schema.Struct({
  driver: ProviderDriverKind,
  /** The account the provider last named, until it signs out or is replaced. */
  current: Schema.NullOr(ServerProviderPastAccount),
  /**
   * The login last seen, to tell when another one takes over. A named one
   * outlives its sign-out: its email says whether it is the one coming back.
   */
  lastLogin: Schema.NullOr(
    Schema.Struct({
      /** Null for a login the provider gives no email for, such as an API key. */
      accountId: Schema.NullOr(Schema.String),
      /** The provider's word for the kind of login, such as `chatgpt` or `apiKey`. */
      type: Schema.NullOr(Schema.String),
    }),
  ),
  accountSince: Schema.NullOr(IsoDateTime),
  past: Schema.Array(ServerProviderPastAccount),
  /** Ids the person removed. An import from another browser must not restore them. */
  forgotten: Schema.Array(Schema.String),
});
type InstanceAccountHistory = typeof InstanceAccountHistory.Type;

const ProviderAccountHistoryFile = Schema.Struct({
  version: Schema.Literal(1),
  instances: Schema.Record(ProviderInstanceId, InstanceAccountHistory),
});

export type ProviderAccountHistory = (typeof ProviderAccountHistoryFile.Type)["instances"];

export const EMPTY_PROVIDER_ACCOUNT_HISTORY: ProviderAccountHistory = {};

/**
 * The email that identifies an account, or null when the provider didn't give
 * one. Muse can report a person's name here, which two accounts may share.
 */
const accountEmail = (value: string | undefined): string | null => {
  const email = value?.trim() ?? "";
  return email.length <= EMAIL_LIMIT && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
};

export const providerPastAccountId = (instanceId: ProviderInstanceId, email: string): string =>
  NodeCrypto.createHash("sha256")
    .update(`${instanceId}\0${email.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);

const boundedText = (value: string | undefined): string | undefined =>
  value?.trim().slice(0, TEXT_LIMIT).trim() || undefined;

const laterOf = (left: string, right: string): string =>
  Date.parse(right) > Date.parse(left) ? right : left;

const mostRecentFirst = (
  accounts: ReadonlyArray<ServerProviderPastAccount>,
): ReadonlyArray<ServerProviderPastAccount> =>
  accounts
    .toSorted((left, right) => Date.parse(right.lastSignedInAt) - Date.parse(left.lastSignedInAt))
    .slice(0, PROVIDER_PAST_ACCOUNT_LIMIT);

const entryFor = (
  history: ProviderAccountHistory,
  provider: Pick<ServerProvider, "instanceId" | "driver">,
): InstanceAccountHistory => {
  const entry = history[provider.instanceId];
  // An instance id can be reused for another provider; its accounts are not.
  return entry?.driver === provider.driver
    ? entry
    : {
        driver: provider.driver,
        current: null,
        lastLogin: null,
        accountSince: null,
        past: [],
        forgotten: [],
      };
};

const withCurrentInPast = (entry: InstanceAccountHistory): InstanceAccountHistory =>
  entry.current === null
    ? entry
    : { ...entry, current: null, past: mostRecentFirst([entry.current, ...entry.past]) };

interface UsageReading {
  readonly windows: ReadonlyArray<ServerProviderPastAccountWindow>;
  readonly reportedAt: string;
}

const usageReading = (provider: ServerProvider): UsageReading | null => {
  const reportedAt = provider.accountUsageReportedAt;
  if (
    provider.accountUsage === undefined ||
    reportedAt === undefined ||
    !Number.isFinite(Date.parse(reportedAt)) ||
    SESSION_USAGE_DRIVERS.has(provider.driver)
  ) {
    return null;
  }
  const windows = accountUsageWindowsForDriver(provider.driver, provider.accountUsage, reportedAt)
    .flatMap((window): ReadonlyArray<ServerProviderPastAccountWindow> => {
      const key = boundedText(window.key);
      const label = boundedText(window.label);
      const detail = boundedText(window.detail);
      if (key === undefined || label === undefined) return [];
      return [
        {
          key,
          label,
          usedPercent: window.usedPercent,
          resetAt: window.resetAt !== null && window.resetAt > 0 ? window.resetAt : null,
          ...(detail === undefined ? {} : { detail }),
        },
      ];
    })
    .slice(0, PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT);
  return windows.length === 0 ? null : { windows, reportedAt };
};

/** Takes a reading unless a newer one is already held. */
const withUsage = (
  account: ServerProviderPastAccount,
  reading: UsageReading | null,
): ServerProviderPastAccount =>
  reading === null ||
  (account.usageReportedAt !== null &&
    Date.parse(account.usageReportedAt) > Date.parse(reading.reportedAt))
    ? account
    : { ...account, windows: reading.windows, usageReportedAt: reading.reportedAt };

/**
 * Learns who is signed in from a provider's own check.
 *
 * `checked` is the check itself and `merged` the provider as shown after it.
 * Only the check says who is signed in: `merged` can carry an earlier account
 * through a failed check. A failed or unclear check changes nothing. A login
 * without an email is never listed, but still ends the one before it.
 */
export const observeProviderAccount = (
  history: ProviderAccountHistory,
  checked: ServerProvider,
  merged: ServerProvider,
): ProviderAccountHistory => {
  if (!isSingleLoginDriver(checked.driver) || !checked.enabled) return history;
  const entry = entryFor(history, checked);
  const { lastLogin } = entry;

  if (checked.auth.status === "unauthenticated") {
    const unnamed = lastLogin?.accountId === null;
    if (!checked.installed || (entry.current === null && !unnamed)) return history;
    return {
      ...history,
      [checked.instanceId]: {
        ...withCurrentInPast(entry),
        // Nothing would tell this login from the next one, so it ends here.
        ...(unnamed ? { lastLogin: null, accountSince: checked.checkedAt } : {}),
      },
    };
  }
  if (checked.auth.status !== "authenticated") return history;

  const type = boundedText(checked.auth.type) ?? null;
  const email = accountEmail(checked.auth.email);
  if (email === null) {
    const sameType = lastLogin?.type === type;
    if (sameType && lastLogin?.accountId === null) return history;
    return {
      ...history,
      [checked.instanceId]: {
        // Of the same type, it may be the named account with its email missing:
        // not one to list as past, but not one to credit with its usage either.
        ...(sameType ? entry : withCurrentInPast(entry)),
        lastLogin: { accountId: null, type },
        accountSince: lastLogin === null ? entry.accountSince : checked.checkedAt,
      },
    };
  }

  const id = providerPastAccountId(checked.instanceId, email);
  const known =
    entry.current?.id === id ? entry.current : entry.past.find((account) => account.id === id);
  const plan = boundedText(checked.auth.label) ?? known?.plan;
  const current = withUsage(
    {
      id,
      email,
      ...(plan === undefined ? {} : { plan }),
      windows: known?.windows ?? [],
      usageReportedAt: known?.usageReportedAt ?? null,
      lastSignedInAt:
        known === undefined ? checked.checkedAt : laterOf(known.lastSignedInAt, checked.checkedAt),
    },
    usageReading(merged),
  );
  const replaced = entry.current !== null && entry.current.id !== id ? [entry.current] : [];
  return {
    ...history,
    [checked.instanceId]: {
      ...entry,
      current,
      lastLogin: { accountId: id, type },
      accountSince:
        lastLogin === null || lastLogin.accountId === id ? entry.accountSince : checked.checkedAt,
      past: mostRecentFirst([...replaced, ...entry.past].filter((account) => account.id !== id)),
      forgotten: entry.forgotten.filter((forgotten) => forgotten !== id),
    },
  };
};

/**
 * Catches the history up with the status cache at startup: accounts signed in
 * before history was kept, or a check whose history was never written.
 */
export const observeCachedProviderAccount = (
  history: ProviderAccountHistory,
  cached: ServerProvider,
): ProviderAccountHistory => {
  const checkedMs = Date.parse(cached.checkedAt);
  const { accountSince, current } = entryFor(history, cached);
  const isOlderThan = (seen: string | null | undefined) => checkedMs < Date.parse(seen ?? "");
  if (isOlderThan(current?.lastSignedInAt) || isOlderThan(accountSince)) return history;
  // Usage newer than the check came from a turn, and the login may have been
  // changed outside the app in between.
  const { accountUsage: _accountUsage, ...withoutUsage } = cached;
  const confirmed = Date.parse(cached.accountUsageReportedAt ?? "") <= checkedMs;
  return observeProviderAccount(history, cached, confirmed ? cached : withoutUsage);
};

/**
 * Whether a usage report came from work that began before the current login
 * replaced another one. Such a report is about the previous login.
 */
export const usageReportPredatesAccount = (
  accountSince: string | null | undefined,
  turnStartedAt: string | undefined,
): boolean => Date.parse(turnStartedAt ?? "") < Date.parse(accountSince ?? "");

/**
 * Keeps a running turn's usage report for the signed-in account.
 *
 * A login can be changed outside the app, and until the next check the
 * provider still shows the old account. So a report counts only when the
 * account was confirmed after its turn began.
 */
export const noteLiveAccountUsage = (
  history: ProviderAccountHistory,
  provider: ServerProvider,
  turnStartedAt: string | undefined,
): ProviderAccountHistory => {
  const entry = entryFor(history, provider);
  if (
    entry.current === null ||
    turnStartedAt === undefined ||
    !(Date.parse(turnStartedAt) <= Date.parse(entry.current.lastSignedInAt)) ||
    usageReportPredatesAccount(entry.accountSince, turnStartedAt)
  ) {
    return history;
  }
  const current = withUsage(entry.current, usageReading(provider));
  return current === entry.current
    ? history
    : { ...history, [provider.instanceId]: { ...entry, current } };
};

/** Drops a past account. The one signed in now can't be forgotten. */
export const forgetPastAccount = (
  history: ProviderAccountHistory,
  instanceId: ProviderInstanceId,
  accountId: string,
): ProviderAccountHistory => {
  const entry = history[instanceId];
  if (entry === undefined || !entry.past.some((account) => account.id === accountId)) {
    return history;
  }
  return {
    ...history,
    [instanceId]: {
      ...entry,
      past: entry.past.filter((account) => account.id !== accountId),
      forgotten: [accountId, ...entry.forgotten].slice(0, FORGOTTEN_ACCOUNT_LIMIT),
    },
  };
};

/**
 * Adds accounts a browser remembered from before this history was kept. Its
 * entries name a driver, not an instance, so they are used only when that
 * driver has a single instance they could have come from.
 */
export const importPastAccounts = (
  history: ProviderAccountHistory,
  rows: ReadonlyArray<ProviderAccountHistoryImportEntry>,
  providers: ReadonlyArray<ServerProvider>,
  now: DateTime.Utc,
): ProviderAccountHistory => {
  const changed = new Map<ProviderInstanceId, InstanceAccountHistory>();
  for (const row of rows) {
    const instances = providers.filter((provider) => provider.driver === row.driver);
    const provider = instances[0];
    const email = accountEmail(row.email);
    const reportedMs = Date.parse(row.reportedAt);
    if (
      provider === undefined ||
      instances.length > 1 ||
      !isSingleLoginDriver(row.driver) ||
      email === null ||
      !Number.isFinite(reportedMs)
    ) {
      continue;
    }
    const entry = changed.get(provider.instanceId) ?? entryFor(history, provider);
    const id = providerPastAccountId(provider.instanceId, email);
    if (entry.current?.id === id || entry.forgotten.includes(id)) continue;
    // A browser's clock can run ahead; nobody signed in later than now.
    const reportedAt = DateTime.formatIso(
      DateTime.makeUnsafe(Math.min(reportedMs, DateTime.toEpochMillis(now))),
    );
    const known = entry.past.find((account) => account.id === id);
    const account = withUsage(
      {
        ...(known ?? { id, email, windows: [], usageReportedAt: null }),
        lastSignedInAt:
          known === undefined ? reportedAt : laterOf(known.lastSignedInAt, reportedAt),
      },
      row.windows.length === 0 || SESSION_USAGE_DRIVERS.has(row.driver)
        ? null
        : { windows: row.windows, reportedAt },
    );
    changed.set(provider.instanceId, {
      ...entry,
      past: mostRecentFirst([
        account,
        ...entry.past.filter((candidate) => candidate.id !== account.id),
      ]),
    });
  }
  return changed.size === 0 ? history : { ...history, ...Object.fromEntries(changed) };
};

/** The provider with its account history attached, replacing whatever it carried. */
export const withProviderAccountHistory = (
  history: ProviderAccountHistory,
  provider: ServerProvider,
): ServerProvider => {
  const { pastAccounts: _pastAccounts, accountSince: _accountSince, ...rest } = provider;
  if (!isSingleLoginDriver(provider.driver)) return rest;
  const entry = entryFor(history, provider);
  return {
    ...rest,
    pastAccounts: entry.past,
    ...(entry.accountSince === null ? {} : { accountSince: entry.accountSince }),
  };
};

const decodeHistoryFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderAccountHistoryFile),
);

/** Reads the saved history. An unreadable file is reported and starts it over. */
export const readProviderAccountHistory = Effect.fn("readProviderAccountHistory")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false)))) {
    return EMPTY_PROVIDER_ACCOUNT_HISTORY;
  }
  return yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeHistoryFile),
    Effect.map((file): ProviderAccountHistory => file.instances),
    Effect.catchCause((cause) =>
      Effect.logWarning("failed to read provider account history, starting over", {
        path: filePath,
        errorTag: causeErrorTag(cause),
      }).pipe(Effect.as(EMPTY_PROVIDER_ACCOUNT_HISTORY)),
    ),
  );
});

export const writeProviderAccountHistory = (filePath: string, history: ProviderAccountHistory) =>
  writeFileStringAtomically({
    filePath,
    contents: `${JSON.stringify({ version: 1, instances: history }, null, 2)}\n`,
  });
