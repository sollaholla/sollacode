import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { stripSyntheticCodexRateLimits } from "../codexRateLimitPlaceholders.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Types from "effect/Types";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import type {
  CodexSettings,
  ServerProvider,
  ServerProviderState,
  ModelCapabilities,
  ProviderOptionDescriptor,
  ServerProviderModel,
  ServerProviderSkill,
} from "@t3tools/contracts";
import { PREFERRED_DEFAULT_CODEX_MODELS, ServerSettingsError } from "@t3tools/contracts";

import { createModelCapabilities } from "@t3tools/shared/model";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "./codexLaunchArgs.ts";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildServerProvider,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import packageJson from "../../../package.json" with { type: "json" };
const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);

const CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER = "2 seconds" as const;
const CODEX_PROVIDER_STATUS_RETRY_DELAY = "1 second" as const;
/**
 * How long to wait for the account's usage before giving up on this refresh.
 *
 * This call is NETWORK-backed - the app-server asks OpenAI for the account's
 * rate limits - so it is racing the owner's uplink, not local IPC. Three
 * seconds lost that race routinely on mobile and over a tailnet, and because
 * the result is optional the loss was silent: `Effect.option` turned it into
 * `None`, the card read "Unavailable", and the previously reported usage aged
 * into "Stale" with nothing explaining why.
 *
 * It must stay comfortably UNDER `AUTH_PROBE_TIMEOUT_MS`, which bounds the whole
 * probe: this call runs inside that budget, so a value at or above it would not
 * just be clipped - it would let a slow usage fetch eat the readiness check and
 * turn "usage is late" into "the provider failed to refresh", which is the
 * louder bug. Seven seconds buys a real network round trip while leaving the
 * probe three seconds to finish.
 *
 * The proper fix is to move usage off the readiness path entirely so it can
 * take as long as it needs; see docs/project/provider-usage-freshness.md.
 */
export const CODEX_OPTIONAL_RATE_LIMITS_TIMEOUT = "7 seconds" as const;

const CODEX_PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
} as const;

export interface CodexAppServerProviderSnapshot {
  readonly account: CodexSchema.V2GetAccountResponse;
  readonly rateLimits?: CodexSchema.V2GetAccountRateLimitsResponse;
  /**
   * Why this probe did or did not produce a usage reading. Absent on the
   * early-return path, where the account is not authenticated and usage was
   * never asked for.
   */
  readonly rateLimitsOutcome?: CodexRateLimitsOutcome;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

const DEFAULT_SERVICE_TIER_ID = "default";
const SOL_DEFAULT_REASONING_EFFORT = "high";
const SOL_MODEL_SLUG = "gpt-5.6-sol";

function reasoningEffortLabel(reasoningEffort: string): string {
  return REASONING_EFFORT_LABELS[reasoningEffort] ?? reasoningEffort;
}

function codexAccountAuthLabel(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type !== "chatgpt") return undefined;

  switch (account.planType) {
    case "free":
      return "ChatGPT Free Subscription";
    case "go":
      return "ChatGPT Go Subscription";
    case "plus":
      return "ChatGPT Plus Subscription";
    case "pro":
      return "ChatGPT Pro 20x Subscription";
    case "prolite":
      return "ChatGPT Pro 5x Subscription";
    case "team":
      return "ChatGPT Team Subscription";
    case "self_serve_business_prolite":
    case "self_serve_business_usage_based":
    case "business":
      return "ChatGPT Business Subscription";
    case "ent26":
    case "enterprise_cbp_automation":
    case "enterprise_cbp_usage_based":
    case "enterprise":
      return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro":
      return "ChatGPT Edu Subscription";
    case "unknown":
      return "ChatGPT Subscription";
    default:
      account.planType satisfies never;
      return undefined;
  }
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

export function mapCodexModelCapabilities(
  model: CodexSchema.V2ModelListResponse__Model,
): ModelCapabilities {
  const defaultReasoningEffort =
    model.model === SOL_MODEL_SLUG &&
    model.supportedReasoningEfforts.some(
      ({ reasoningEffort }) => reasoningEffort === SOL_DEFAULT_REASONING_EFFORT,
    )
      ? SOL_DEFAULT_REASONING_EFFORT
      : model.defaultReasoningEffort;
  const reasoningOptions = model.supportedReasoningEfforts.map(({ reasoningEffort }) =>
    reasoningEffort === defaultReasoningEffort
      ? {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
          isDefault: true,
        }
      : {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
        },
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const serviceTiers =
    model.serviceTiers && model.serviceTiers.length > 0
      ? model.serviceTiers
      : (model.additionalSpeedTiers ?? []).map((id) => ({
          id,
          name: id === "fast" ? "Fast" : id,
          description: "",
        }));
  const catalogDefaultServiceTier = serviceTiers.some(
    (tier) => tier.id === model.defaultServiceTier,
  )
    ? model.defaultServiceTier
    : null;
  const defaultServiceTier =
    model.model === SOL_MODEL_SLUG
      ? DEFAULT_SERVICE_TIER_ID
      : (catalogDefaultServiceTier ?? DEFAULT_SERVICE_TIER_ID);
  const optionDescriptors: ProviderOptionDescriptor[] = [];

  if (reasoningOptions.length > 0) {
    optionDescriptors.push({
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: reasoningOptions,
      ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
    });
  }
  if (serviceTiers.length > 0) {
    optionDescriptors.push({
      id: "serviceTier",
      label: "Service Tier",
      type: "select",
      options: [
        {
          id: DEFAULT_SERVICE_TIER_ID,
          label: "Standard",
          ...(defaultServiceTier === DEFAULT_SERVICE_TIER_ID ? { isDefault: true } : {}),
        },
        ...serviceTiers.map((tier) => ({
          id: tier.id,
          label: tier.name,
          ...(tier.description ? { description: tier.description } : {}),
          ...(defaultServiceTier === tier.id ? { isDefault: true } : {}),
        })),
      ],
      currentValue: defaultServiceTier,
    });
  }

  return createModelCapabilities({
    optionDescriptors,
  });
}

const toDisplayName = (model: CodexSchema.V2ModelListResponse__Model): string => {
  // Capitalize 'gpt' to 'GPT-' and capitalize any letter following a dash
  return model.displayName
    .replace(/^gpt/i, "GPT") // Handle start with 'gpt' or 'GPT'
    .replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
};

function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data.map((model) => ({
    slug: model.model,
    name: toDisplayName(model),
    isCustom: false,
    ...(model.isDefault ? { isDefault: true } : {}),
    capabilities: mapCodexModelCapabilities(model),
  }));
}

/**
 * Prefer our own default-model ranking when one of the preferred slugs is in
 * the live catalog; otherwise keep whatever Codex itself flagged as default.
 */
export function applyPreferredCodexDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const preferredSlug = PREFERRED_DEFAULT_CODEX_MODELS.find((slug) =>
    models.some((model) => model.slug === slug && !model.isCustom),
  );
  if (!preferredSlug) {
    return models;
  }
  return models.map((model) => {
    if (model.slug === preferredSlug) {
      return model.isDefault ? model : { ...model, isDefault: true };
    }
    if (!model.isDefault) {
      return model;
    }
    const { isDefault: _isDefault, ...rest } = model;
    return rest;
  });
}

function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> {
  if (customModels.length === 0) {
    return models;
  }

  const seen = new Set(models.map((model) => model.slug));
  const fallbackCapabilities = models.find((model) => model.capabilities)?.capabilities ?? null;
  const customEntries: ServerProviderModel[] = [];
  for (const rawModel of customModels) {
    const slug = rawModel.trim();
    if (!slug || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    customEntries.push({
      slug,
      name: slug,
      isCustom: true,
      capabilities: fallbackCapabilities,
    });
  }
  return customEntries.length === 0 ? models : [...models, ...customEntries];
}

function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

const requestAllCodexModels = Effect.fn("requestAllCodexModels")(function* (
  client: CodexClient.CodexAppServerClient["Service"],
) {
  const models: ServerProviderModel[] = [];
  let cursor: string | null | undefined = undefined;

  do {
    const response: CodexSchema.V2ModelListResponse = yield* client.request(
      "model/list",
      cursor ? { cursor } : {},
    );
    models.push(...parseCodexModelListResponse(response));
    cursor = response.nextCursor;
  } while (cursor);

  return models;
});

/**
 * The outcome of one account-usage refresh, including why it failed.
 *
 * This used to be an `Option`, and the `None` is what made the reported bug
 * invisible for so long: a timed-out network call and a rejected request
 * collapsed to the same empty value as "this provider has no usage", the
 * previous reading was carried forward with its original timestamp, and the
 * card aged quietly into "Stale" with nothing anywhere saying what had
 * actually happened. Carrying the reason costs one field and makes the
 * failure sayable.
 */
export type CodexRateLimitsOutcome =
  | { readonly kind: "ok"; readonly value: CodexSchema.V2GetAccountRateLimitsResponse }
  | { readonly kind: "timeout" }
  | { readonly kind: "failed" }
  /** The app-server answered, but only with its unfilled stand-in windows. */
  | { readonly kind: "placeholder" };

/**
 * Usage is useful provider metadata, but it is not part of Codex readiness.
 * Keep a slow network-backed refresh from turning a healthy local app-server
 * probe into a provider error.
 */
export function settleOptionalCodexRateLimits<E, R>(
  request: Effect.Effect<CodexSchema.V2GetAccountRateLimitsResponse, E, R>,
): Effect.Effect<CodexRateLimitsOutcome, never, R> {
  return request.pipe(
    Effect.map((value) => ({ kind: "ok" as const, value })),
    Effect.catchCause(() => Effect.succeed({ kind: "failed" as const })),
    Effect.timeoutOption(CODEX_OPTIONAL_RATE_LIMITS_TIMEOUT),
    Effect.map(
      (settled): CodexRateLimitsOutcome =>
        Option.isSome(settled) ? settled.value : { kind: "timeout" as const },
    ),
    Effect.withSpan("CodexProvider.probe.rateLimits"),
  );
}

/** The card's reason line for a usage refresh that did not produce a reading. */
export function codexUsageStatusFor(
  outcome: CodexRateLimitsOutcome,
): NonNullable<ServerProvider["accountUsageStatus"]> {
  switch (outcome.kind) {
    case "ok":
      return { state: "available" };
    case "timeout":
      return {
        state: "error",
        message: `Codex did not return account usage within ${CODEX_OPTIONAL_RATE_LIMITS_TIMEOUT}. Showing the last reading while Solla Code retries.`,
      };
    case "failed":
      return {
        state: "error",
        message:
          "Codex rejected the account usage request. Showing the last reading while Solla Code retries.",
      };
    case "placeholder":
      return {
        state: "error",
        message:
          "Codex answered with an empty stand-in (0% used, reset exactly one window from now) instead of a reading. Showing the last real reading while Solla Code retries.",
      };
  }
}

export function buildCodexInitializeParams(): CodexSchema.V1InitializeParams {
  return {
    clientInfo: {
      name: "t3code_desktop",
      title: "Solla Code Desktop",
      version: packageJson.version,
    },
    capabilities: {
      experimentalApi: true,
    },
  };
}

interface CodexAppServerConnectionInput {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly isolatedEnvironment?: boolean;
  readonly maxIncomingMessageLength?: number;
}

export const connectCodexAppServer = Effect.fn("CodexProvider.connectAppServer")(function* (
  input: CodexAppServerConnectionInput,
) {
  // `~` is not shell-expanded when env vars are set via `child_process.spawn`,
  // so resolve isolated account homes before launching the provider.
  const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment: NodeJS.ProcessEnv = {
    ...(input.isolatedEnvironment ? {} : scrubServerProcessEnv(process.env)),
    ...input.environment,
    ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
  };
  const spawnCommand = yield* resolveSpawnCommand(
    input.binaryPath,
    codexAppServerArgs(input.launchArgs),
    {
      env: environment,
      extendEnv: false,
    },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new CodexErrors.CodexAppServerSpawnError({
          command: `${input.binaryPath} app-server`,
          cause,
        }),
    ),
  );
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: environment,
        extendEnv: false,
        forceKillAfter: CODEX_APP_SERVER_PROBE_FORCE_KILL_AFTER,
        shell: spawnCommand.shell,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new CodexErrors.CodexAppServerSpawnError({
            command: `${input.binaryPath} app-server`,
            cause,
          }),
      ),
    );
  const clientContext = yield* Layer.build(
    CodexClient.layerChildProcess(
      child,
      input.maxIncomingMessageLength
        ? { maxIncomingMessageLength: input.maxIncomingMessageLength }
        : {},
    ),
  );
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );
  const initialize = yield* client
    .request("initialize", buildCodexInitializeParams())
    .pipe(Effect.withSpan("CodexProvider.appServer.initialize"));
  yield* client.notify("initialized", undefined);
  return { client, initialize };
});

export const consumeCodexRateLimitResetCredit = Effect.fn(
  "CodexProvider.consumeRateLimitResetCredit",
)(function* (
  input: CodexAppServerConnectionInput & {
    readonly creditId?: string | undefined;
    readonly idempotencyKey: string;
  },
) {
  const { client } = yield* connectCodexAppServer(input);
  return yield* client
    .request("account/rateLimitResetCredit/consume", {
      idempotencyKey: input.idempotencyKey,
      ...(input.creditId ? { creditId: input.creditId } : {}),
    })
    .pipe(Effect.withSpan("CodexProvider.rateLimitResetCredit.consume"));
});

const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(function* (input: {
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly cwd: string;
  readonly customModels?: ReadonlyArray<string>;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  const { client, initialize } = yield* connectCodexAppServer(input);

  // Extract the version string after the first '/' in userAgent, up to the next space or the end
  const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
  const version = versionMatch ? versionMatch[1] : undefined;

  const accountResponse = yield* client
    .request("account/read", {})
    .pipe(Effect.withSpan("CodexProvider.probe.accountRead"));
  if (!accountResponse.account && accountResponse.requiresOpenaiAuth) {
    return {
      account: accountResponse,
      version,
      models: appendCustomCodexModels([], input.customModels ?? []),
      skills: [],
    } satisfies CodexAppServerProviderSnapshot;
  }

  const [skillsResponse, models, rawRateLimits] = yield* Effect.all(
    [
      client
        .request("skills/list", {
          cwds: [input.cwd],
        })
        .pipe(Effect.withSpan("CodexProvider.probe.skillsList")),
      requestAllCodexModels(client).pipe(Effect.withSpan("CodexProvider.probe.modelList")),
      settleOptionalCodexRateLimits(client.request("account/rateLimits/read", undefined)),
    ],
    { concurrency: "unbounded" },
  );
  // A cold app-server answers with unfilled stand-in windows (0% used, reset
  // one window from now). Publishing those would tell the card the quota just
  // reset; keeping the last real reading is the truthful choice.
  const nowMs = yield* Clock.currentTimeMillis;
  const rateLimits: CodexRateLimitsOutcome =
    rawRateLimits.kind === "ok"
      ? (() => {
          const stripped = stripSyntheticCodexRateLimits(rawRateLimits.value, nowMs);
          return stripped === null
            ? { kind: "placeholder" as const }
            : { kind: "ok" as const, value: stripped };
        })()
      : rawRateLimits;

  return {
    account: accountResponse,
    version,
    models: applyPreferredCodexDefaultModel(
      appendCustomCodexModels(models, input.customModels ?? []),
    ),
    skills: parseCodexSkillsListResponse(skillsResponse, input.cwd),
    rateLimitsOutcome: rateLimits,
    ...(rateLimits.kind === "ok" ? { rateLimits: rateLimits.value } : {}),
  } satisfies CodexAppServerProviderSnapshot;
});

const emptyCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] => {
  const models = new Set<string>();
  for (const model of codexSettings.customModels) {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      models.add(trimmed);
    }
  }
  return Array.from(models, (model) => ({
    slug: model,
    name: model,
    isCustom: true,
    capabilities: null,
  }));
};

const makePendingCodexProvider = (
  codexSettings: CodexSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = emptyCodexModelsFromSettings(codexSettings);

    if (!codexSettings.enabled) {
      return buildServerProvider({
        presentation: CODEX_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        skills: [],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex is disabled in Solla Code settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex provider status has not been checked in this session yet.",
      },
    });
  });

function accountProbeStatus(account: CodexAppServerProviderSnapshot["account"]): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const authLabel = codexAccountAuthLabel(account.account);
  const authEmail = codexAccountEmail(account.account);
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  return { status: "ready", auth };
}

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly launchArgs?: string;
    readonly cwd: string;
    readonly customModels: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > = probeCodexAppServerProvider,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const resolvedEnvironment = environment ?? process.env;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const emptyModels = emptyCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in Solla Code settings.",
      },
    });
  }

  const probeEffect = probe({
    binaryPath: codexSettings.binaryPath,
    homePath: codexSettings.homePath,
    launchArgs: resolveCodexLaunchArgs(codexSettings.launchArgs, resolvedEnvironment),
    cwd: process.cwd(),
    customModels: codexSettings.customModels,
    environment: resolvedEnvironment,
  });
  const probeResult = yield* Effect.gen(function* () {
    // A hung app-server must release the instance refresh lock for the next request.
    for (let attemptNumber = 1; ; attemptNumber++) {
      const attempt = yield* probeEffect.pipe(
        Effect.scoped,
        Effect.timeoutOption(Duration.millis(AUTH_PROBE_TIMEOUT_MS)),
        Effect.result,
      );
      if (Result.isFailure(attempt) || Option.isSome(attempt.success)) {
        return attempt;
      }
      if (attemptNumber === 2) {
        return Result.fail(new Error("Timed out waiting for Codex after two attempts"));
      }
      yield* Effect.logDebug("Codex provider status probe timed out; retrying");
      yield* Effect.sleep(CODEX_PROVIDER_STATUS_RETRY_DELAY);
    }
  });

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? `Codex app-server provider probe failed: ${error.message}.`
          : `Could not start Codex CLI (\`${codexSettings.binaryPath}\`). Check Settings → Providers → Codex → Binary path on the server.` +
            (codexSettings.binaryPath === "codex"
              ? " Installing ChatGPT or Codex desktop may not add codex to PATH."
              : " Make sure the configured executable exists and can be run."),
      },
    });
  }

  const snapshot = Option.getOrThrow(probeResult.success);
  const accountStatus = accountProbeStatus(snapshot.account);

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: snapshot.models,
    skills: snapshot.skills,
    ...(snapshot.rateLimits !== undefined
      ? {
          accountUsage: snapshot.rateLimits,
          accountUsageReportedAt: checkedAt,
        }
      : {}),
    // Says why when there is no fresh reading, instead of leaving the card to
    // age silently into "Stale" with "Couldn't refresh right now".
    ...(snapshot.rateLimitsOutcome !== undefined
      ? { accountUsageStatus: codexUsageStatusFor(snapshot.rateLimitsOutcome) }
      : {}),
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status: accountStatus.status,
      auth: accountStatus.auth,
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

// NOTE: the singleton `CodexProviderLive` Layer has been removed as part of
// the per-instance-driver refactor. `CodexDriver.create()` builds a managed
// snapshot per instance (each with its own `CodexSettings`) and hands the
// resulting `ServerProviderShape` back as `ProviderInstance.snapshot`.
//
// The `makePendingCodexProvider` and `checkCodexProviderStatus` helpers are
// re-exported for use by `CodexDriver`.
export { makePendingCodexProvider };
