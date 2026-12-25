import { describe, expect, it } from "vite-plus/test";

import {
  ACCOUNT_FAILURE_REPORT_INTERVAL_MS,
  makeAccountFailureLog,
  summarizeAccountFailure,
} from "./browserAccountFailures.ts";
import { parseGoogleAccountList } from "./browserProfiles.ts";
import { BrowserAccountSyncThrottledError } from "./browserSessionErrors.ts";

const EMAIL = "ada@example.com";
const TOKEN = "ya29.made-up-token";
const COOKIE_VALUE = "cookie-value-abc123";
const ADDRESS = "https://mail.example.com/inbox";
const PROFILE = "t3code-preview-0123456789abcdef0123";
const SECRETS = [EMAIL, "ada@", TOKEN, COOKIE_VALUE, "mail.example.com", PROFILE];

const named = (name: string, message = "boom") => Object.assign(new Error(message), { name });
const coded = (fields: object, message = "boom") => Object.assign(new Error(message), fields);

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected a failure.");
}

describe("summarizeAccountFailure", () => {
  it.each([
    [
      "our own limit on linked cookies",
      new BrowserAccountSyncThrottledError({ provider: "google" }),
      "BrowserAccountSyncThrottledError",
      "Throttled rapid linked cookie updates for google.",
    ],
    [
      "a network failure",
      new Error("net::ERR_NAME_NOT_RESOLVED"),
      "Error",
      "net::ERR_NAME_NOT_RESOLVED",
    ],
    [
      "a cookie Chromium refused",
      new Error(
        "Failed to set cookie - The cookie contains ASCII control charactersEXCLUDE_DISALLOWED_CHARACTER, DO_NOT_WARN, NO_EXEMPTION",
      ),
      "Error",
      "Failed to set cookie: EXCLUDE_DISALLOWED_CHARACTER",
    ],
    [
      "a cookie that would replace a secure one",
      new Error(
        "Failed to set cookie - The cookie would have overwritten a Secure cookie, and was not allowed to do so.EXCLUDE_OVERWRITE_SECURE, DO_NOT_WARN, NO_EXEMPTION",
      ),
      "Error",
      "Failed to set cookie: EXCLUDE_OVERWRITE_SECURE",
    ],
    ["a refusal with no code", new Error("Failed to set cookie"), "Error", "Failed to set cookie"],
    ["a file error", coded({ code: "ENOENT", syscall: "open" }), "Error", "ENOENT open"],
    ["a code on its own", coded({ code: "ERR_INVALID_URL" }), "Error", "ERR_INVALID_URL"],
    ["a known kind of error", new TypeError("boom"), "TypeError", "Details withheld"],
    ["an exception name", named("DataCloneException"), "DataCloneException", "Details withheld"],
    ["a thrown string", "boom", "NonErrorThrown", "Details withheld"],
    ["nothing at all", undefined, "NonErrorThrown", "Details withheld"],
  ])("names %s", (_case, cause, errorName, errorMessage) => {
    expect(summarizeAccountFailure(cause)).toEqual({ errorName, errorMessage });
  });

  it.each([
    ["an email in a JSON parse error", thrownBy(() => parseGoogleAccountList(`${EMAIL} [`))],
    ["an address with a token", new TypeError(`Failed to parse URL from ${ADDRESS}?t=${TOKEN}`)],
    ["a network failure's address", new Error(`net::ERR_FAILED loading '${ADDRESS}?t=${TOKEN}'`)],
    [
      "a refused cookie",
      new Error(`Failed to set cookie ${COOKIE_VALUE} for ${ADDRESS}EXCLUDE_DOMAIN_MISMATCH`),
    ],
    [
      "a profile path",
      coded(
        { code: "ENOENT", syscall: "open", path: `/Users/me/Partitions/${PROFILE}/Cookies` },
        `ENOENT: no such file, open '/Users/me/Partitions/${PROFILE}/Cookies'`,
      ),
    ],
    ["an error name", named(`${EMAIL}Error`)],
    ["an error code", coded({ code: TOKEN, syscall: "open" })],
    ["a system call", coded({ code: "ENOENT", syscall: ADDRESS })],
    ["a nested cause", new Error("boom", { cause: new Error(TOKEN) })],
    ["a thrown string", `${COOKIE_VALUE} ${EMAIL}`],
    ["a thrown object", { name: EMAIL, message: TOKEN, code: PROFILE }],
  ])("keeps private details out of %s", (_case, cause) => {
    const text = JSON.stringify(summarizeAccountFailure(cause));
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it("limits the length of the name and the message", () => {
    const codes = Array.from({ length: 20 }, () => "EXCLUDE_DISALLOWED_CHARACTER").join(", ");
    const summary = summarizeAccountFailure(
      named(`${"A".repeat(500)}Error`, `Failed to set cookie - ${"x".repeat(5_000)}${codes}`),
    );
    expect(summary.errorName).toBe("Error");
    expect(summary.errorMessage).toHaveLength(160);
    expect(summary.errorMessage).toContain("EXCLUDE_DISALLOWED_CHARACTER");
  });
});

describe("makeAccountFailureLog", () => {
  const START = 1_800_000_000_000;
  const offline = new Error("net::ERR_INTERNET_DISCONNECTED");

  it("reports a repeating failure hourly with how many were held back", () => {
    const report = makeAccountFailureLog();
    expect(report("refresh google", offline, START)).toEqual({
      operation: "refresh google",
      errorName: "Error",
      errorMessage: "net::ERR_INTERNET_DISCONNECTED",
      repeatsSinceLastReport: 0,
    });
    for (let i = 1; i <= 494; i += 1) {
      expect(report("refresh google", offline, START + i)).toBeNull();
    }
    const nextHour = START + ACCOUNT_FAILURE_REPORT_INTERVAL_MS;
    expect(report("refresh google", offline, nextHour - 1)).toBeNull();
    expect(report("refresh google", offline, nextHour)?.repeatsSinceLastReport).toBe(495);
    expect(report("refresh google", offline, nextHour + 1)).toBeNull();
  });

  it("reports a different failure or operation at once", () => {
    const report = makeAccountFailureLog();
    expect(report("refresh google", offline, START)).not.toBeNull();
    expect(report("refresh github", offline, START)).not.toBeNull();
    expect(report("refresh google", new Error("net::ERR_TIMED_OUT"), START)).not.toBeNull();
    expect(report("refresh google", offline, START)).toBeNull();
  });

  it("does not go quiet when the computer's clock is set back", () => {
    const report = makeAccountFailureLog();
    report("refresh google", offline, START);
    expect(report("refresh google", offline, START - 1)).not.toBeNull();
    expect(report("refresh google", offline, START)).toBeNull();
  });

  it("forgets the failure reported longest ago once it remembers 64", () => {
    const report = makeAccountFailureLog();
    for (let i = 0; i < 65; i += 1) report(`operation ${i}`, offline, START);
    expect(report("operation 64", offline, START)).toBeNull();
    expect(report("operation 1", offline, START)).toBeNull();
    expect(report("operation 0", offline, START)).not.toBeNull();
  });
});
