/**
 * Claude banked usage-limit resets ("cedar_ember" in the Claude CLI).
 *
 * Claude.ai subscribers can be granted a small bank of resets that clear the
 * current usage limits on demand. The CLI reads the bank from the OAuth usage
 * endpoint and redeems one with `/reset-limits`; this module does the same two
 * requests with the CLI's own stored sign-in so the reset shows in the usage
 * card and can be redeemed from there.
 *
 * The stored OAuth token is only ever read. Refreshing it would rotate the
 * refresh token under the CLI and sign it out, so an expired token simply
 * means "unknown" until the CLI refreshes it on its next turn.
 *
 * The bank arrives with the account's usage in one read; see
 * `ClaudeAccountUsage.ts` for how often that endpoint is read.
 *
 * @module provider/Drivers/ClaudeBankedResets
 */
// @effect-diagnostics nodeBuiltinImport:off
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import type { ProviderUsageResetOutcome } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";
import { ChildProcess } from "effect/unstable/process";

import { spawnAndCollect } from "../providerSnapshot.ts";

const API_BASE_URL = "https://api.anthropic.com";
export const CLAUDE_USAGE_URL = `${API_BASE_URL}/api/oauth/usage`;
const OAUTH_BETA = "oauth-2025-04-20";
const PROGRAM = "cedar_ember";
const GRANT_ID_PATTERN = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const KEYCHAIN_USER_PATTERN = /^[a-zA-Z0-9._-]+$/;

/** Same shape Codex reports, so the usage card renders both the same way. */
export interface ClaudeResetCredits {
  readonly availableCount: number;
  readonly credits: ReadonlyArray<{
    readonly id: string;
    readonly status: "available";
    readonly title: string;
    readonly description: string | null;
    readonly expiresAt: string | null;
  }>;
}

export interface ClaudeOAuthCredentials {
  readonly accessToken: string;
  readonly organizationUuid: string | null;
}

type Environment = Readonly<Record<string, string | undefined>>;

// ── Credentials ──────────────────────────────────────────────────

function configDirOverride(environment: Environment): string | undefined {
  return environment.CLAUDE_CONFIG_DIR?.trim() || undefined;
}

/** Keychain service name the CLI stores its OAuth sign-in under. */
export function claudeCredentialsServiceName(environment: Environment): string {
  const configDir =
    environment.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim() || configDirOverride(environment);
  if (!configDir) return "Claude Code-credentials";
  const suffix = NodeCrypto.createHash("sha256")
    .update(configDir.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

export function claudeKeychainAccount(environment: Environment): string {
  const user = environment.USER ?? "";
  return KEYCHAIN_USER_PATTERN.test(user) ? user : "claude-code-user";
}

/** Returns a usable access token, or null when missing, expired, or under-scoped. */
export function parseClaudeStoredCredentials(raw: string, nowMs: number): string | null {
  const text = raw.trim();
  const json =
    /^[0-9a-f]+$/i.test(text) && text.length % 2 === 0
      ? Buffer.from(text, "hex").toString("utf8")
      : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const oauth = Predicate.isObject(parsed) ? parsed.claudeAiOauth : undefined;
  if (!Predicate.isObject(oauth)) return null;
  const { accessToken, expiresAt, scopes } = oauth;
  if (typeof accessToken !== "string" || accessToken.length === 0) return null;
  if (typeof expiresAt === "number" && expiresAt <= nowMs) return null;
  if (!Array.isArray(scopes) || !scopes.includes("user:profile")) return null;
  return accessToken;
}

export function parseClaudeOrganizationUuid(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const account = Predicate.isObject(parsed) ? parsed.oauthAccount : undefined;
    const uuid = Predicate.isObject(account) ? account.organizationUuid : undefined;
    return typeof uuid === "string" && /^[0-9a-f-]{36}$/i.test(uuid) ? uuid : null;
  } catch {
    return null;
  }
}

const readTextFile = (path: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readFileString(path)),
    Effect.orElseSucceed(() => null),
  );

const readKeychainCredentials = (environment: Environment) =>
  spawnAndCollect(
    "/usr/bin/security",
    ChildProcess.make("/usr/bin/security", [
      "find-generic-password",
      "-a",
      claudeKeychainAccount(environment),
      "-w",
      "-s",
      claudeCredentialsServiceName(environment),
    ]),
  ).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout : null)),
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => null),
  );

/**
 * Reads the Claude CLI's stored sign-in without ever refreshing it. macOS keeps
 * it in the login keychain (written by `/usr/bin/security`, so reading it with
 * the same tool never prompts); elsewhere it is `.credentials.json`.
 */
export const readClaudeOAuthCredentials = Effect.fn("readClaudeOAuthCredentials")(function* (
  environment: Environment,
) {
  const path = yield* Path.Path;
  const configDir = configDirOverride(environment);
  const home = NodeOS.homedir();
  const stored =
    ((yield* HostProcessPlatform) === "darwin"
      ? yield* readKeychainCredentials(environment)
      : null) ??
    (yield* readTextFile(path.join(configDir ?? path.join(home, ".claude"), ".credentials.json")));
  if (stored === null) return null;
  const accessToken = parseClaudeStoredCredentials(stored, yield* Clock.currentTimeMillis);
  if (accessToken === null) return null;
  const globalConfig = yield* readTextFile(path.join(configDir ?? home, ".claude.json"));
  return {
    accessToken,
    organizationUuid: globalConfig === null ? null : parseClaudeOrganizationUuid(globalConfig),
  } satisfies ClaudeOAuthCredentials;
});

// ── Status ───────────────────────────────────────────────────────

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

const claudeResetTitle = (count: number) =>
  count === 1 ? "Usage limit reset" : `${count} usage limit resets`;

/**
 * Normalizes the usage endpoint's `cedar_ember` block.
 *
 * - `undefined`: the answer was unreadable, so nothing is known.
 * - `null`: the account has no redeemable reset (not offered, ineligible,
 *   none left, or the next grant is paused).
 *
 * Only the grant the server names as next is listed: redeeming any other one
 * is refused with `not_next_grant`.
 */
export function normalizeClaudeBankedResets(body: unknown): ClaudeResetCredits | null | undefined {
  if (!Predicate.isObject(body) || Object.keys(body).length === 0) return undefined;
  const program = body[PROGRAM];
  if (program === undefined || program === null) return null;
  if (!Predicate.isObject(program)) return undefined;
  if (program.eligible !== true) return null;
  const nextGrantId = program.next_grant_id;
  if (typeof nextGrantId !== "string" || !GRANT_ID_PATTERN.test(nextGrantId)) return null;
  const grant = (Array.isArray(program.grants) ? program.grants : []).find(
    (candidate: unknown) => Predicate.isObject(candidate) && candidate.id === nextGrantId,
  );
  if (!Predicate.isObject(grant) || grant.paused === true) return null;
  const resetsLeft = positiveInteger(grant.resets_left);
  if (resetsLeft === null) return null;
  const label = typeof grant.label === "string" ? grant.label.trim() : "";
  const waitsForLimit = grant.use_requires_limit !== false && grant.usable_now !== true;
  return {
    availableCount: resetsLeft,
    credits: [
      {
        id: nextGrantId,
        status: "available",
        title: label || claudeResetTitle(resetsLeft),
        description: waitsForLimit ? "Usable once you reach a usage limit." : null,
        expiresAt: typeof grant.ends_at === "string" ? grant.ends_at : null,
      },
    ],
  };
}

/** Traces why a bank read shows what it shows, without grant ids. */
export function describeBankedResetBody(body: unknown): string {
  const program = Predicate.isObject(body) ? body[PROGRAM] : undefined;
  if (!Predicate.isObject(program)) return `program=${program === null ? "null" : typeof program}`;
  const grants = Array.isArray(program.grants) ? program.grants.filter(Predicate.isObject) : [];
  return [
    `eligible=${String(program.eligible)}`,
    `ineligible_reason=${String(program.ineligible_reason ?? "")}`,
    `grants=${grants.length}`,
    `next_grant=${typeof program.next_grant_id === "string"}`,
    `resets_left=${grants.map((grant) => String(grant.resets_left)).join("/")}`,
    `paused=${grants.map((grant) => String(grant.paused === true)).join("/")}`,
  ].join(" ");
}

/**
 * Headers the CLI itself sends. Anthropic decides eligibility by surface and
 * CLI version (`ineligible_reason: "surface" | "cli_version"`), which it reads
 * from the user agent.
 */
export const claudeCliUserAgent = (cliVersion: string) =>
  `claude-cli/${cliVersion} (external, cli)`;

export const authorizedClaudeRequest = (
  request: HttpClientRequest.HttpClientRequest,
  accessToken: string,
  cliVersion: string,
) =>
  request.pipe(
    HttpClientRequest.bearerToken(accessToken),
    HttpClientRequest.setHeader("anthropic-beta", OAUTH_BETA),
    HttpClientRequest.setHeader("user-agent", claudeCliUserAgent(cliVersion)),
  );

/** The bank after one reset of `grantId` is used; other grants are left alone. */
export function spendClaudeResetCredit(
  credits: ClaudeResetCredits | null | undefined,
  grantId: string,
): ClaudeResetCredits | null | undefined {
  const credit = credits?.credits[0];
  if (!credits || credit?.id !== grantId) return credits;
  const left = credits.availableCount - 1;
  if (left <= 0) return null;
  return {
    availableCount: left,
    credits: [
      {
        ...credit,
        title:
          credit.title === claudeResetTitle(credits.availableCount)
            ? claudeResetTitle(left)
            : credit.title,
      },
    ],
  };
}

// ── Redeem ───────────────────────────────────────────────────────

export class ClaudeBankedResetError extends Error {
  override readonly name = "ClaudeBankedResetError";
}

/** Maps the claim answer; `undefined` means the outcome is not confirmed. */
export function claudeBankedResetOutcome(body: unknown): ProviderUsageResetOutcome | undefined {
  if (!Predicate.isObject(body) || typeof body.result !== "string") return undefined;
  // The reset may or may not have landed; re-sending the same request id is
  // the safe way to find out, so these must not read as "no credit".
  if (body.reason === "stamp_indeterminate" || body.reason === "reset_unconfirmed") {
    return undefined;
  }
  switch (body.result) {
    case "reset":
      return "reset";
    case "not_limited":
      return "nothingToReset";
    case "already_used":
      return "alreadyRedeemed";
    default:
      return "noCredit";
  }
}

export const claimClaudeBankedReset = Effect.fn("claimClaudeBankedReset")(
  function* (input: {
    readonly credentials: ClaudeOAuthCredentials;
    readonly cliVersion: string;
    readonly grantId: string;
    readonly requestId: string;
  }) {
    if (!GRANT_ID_PATTERN.test(input.grantId)) {
      return yield* Effect.fail(new ClaudeBankedResetError("That Claude reset id is not valid."));
    }
    if (!REQUEST_ID_PATTERN.test(input.requestId)) {
      return yield* Effect.fail(new ClaudeBankedResetError("The reset request id is not valid."));
    }
    const organizationUuid = input.credentials.organizationUuid;
    if (organizationUuid === null) {
      return yield* Effect.fail(
        new ClaudeBankedResetError("Claude's organization could not be read from its sign-in."),
      );
    }
    const response = yield* HttpClient.execute(
      authorizedClaudeRequest(
        HttpClientRequest.post(
          `${API_BASE_URL}/api/organizations/${organizationUuid}/reset_rate_limits`,
        ),
        input.credentials.accessToken,
        input.cliVersion,
      ).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          program: PROGRAM,
          grant_id: input.grantId,
          request_id: input.requestId,
        }),
      ),
    );
    if (response.status === 429) {
      return yield* Effect.fail(
        new ClaudeBankedResetError("Claude is rate limiting reset requests. Try again shortly."),
      );
    }
    if (response.status === 401 || response.status === 403) {
      return yield* Effect.fail(
        new ClaudeBankedResetError(
          "Claude rejected its stored sign-in. Sign in again, then retry.",
        ),
      );
    }
    const outcome = claudeBankedResetOutcome(yield* response.json);
    if (outcome === undefined) {
      return yield* Effect.fail(new ClaudeBankedResetError("Claude did not confirm the reset."));
    }
    return outcome;
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("25 seconds"),
      Effect.mapError((cause) =>
        cause instanceof ClaudeBankedResetError
          ? cause
          : new ClaudeBankedResetError("Claude did not confirm the reset."),
      ),
    ),
);
