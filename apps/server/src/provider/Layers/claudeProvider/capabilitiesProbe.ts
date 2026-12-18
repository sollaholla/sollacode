/**
 * Claude Agent SDK capability probe, CLI version probe, slash-command
 * normalization, and account authentication metadata helpers.
 *
 * @module claudeProvider/capabilitiesProbe
 */
import {
  query as claudeQuery,
  type Options as ClaudeQueryOptions,
  type SDKControlGetUsageResponse,
  type SDKUserMessage,
  type SettingSource,
  type SlashCommand as ClaudeSlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { ChildProcess } from "effect/unstable/process";

import { claudeRateLimitsHaveWindows } from "../../Drivers/ClaudeAccountUsage.ts";
import { resolveClaudeSdkExecutablePath } from "../../Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../../Drivers/ClaudeHome.ts";
import { type CommandResult, DEFAULT_TIMEOUT_MS, spawnAndCollect } from "../../providerSnapshot.ts";
import { mergeClaudeDiscoveredModels, toTitleCaseWords } from "./modelCatalog.ts";

function claudeSubscriptionLabel(subscriptionType: string | undefined): string | undefined {
  const normalized = subscriptionType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;

  switch (normalized) {
    case "claudemaxsubscription":
      return "Max";
    case "claudemax5xsubscription":
      return "Max 5x";
    case "claudemax20xsubscription":
      return "Max 20x";
    case "claudeenterprisesubscription":
      return "Enterprise";
    case "claudeteamsubscription":
      return "Team";
    case "claudeprosubscription":
      return "Pro";
    case "claudefreesubscription":
      return "Free";
    case "max":
    case "maxplan":
      return "Max";
    case "max5":
      return "Max 5x";
    case "max20":
      return "Max 20x";
    case "enterprise":
      return "Enterprise";
    case "team":
      return "Team";
    case "pro":
      return "Pro";
    case "free":
      return "Free";
    default:
      return toTitleCaseWords(subscriptionType!);
  }
}

function normalizeClaudeAuthMethod(authMethod: string | undefined): string | undefined {
  const normalized = authMethod?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  if (
    normalized === "apikey" ||
    normalized === "anthropicapikey" ||
    normalized === "anthropicauthtoken"
  ) {
    return "apiKey";
  }
  return undefined;
}

function formatClaudeSubscriptionAuthLabel(subscriptionType: string): string {
  const subscriptionLabel =
    claudeSubscriptionLabel(subscriptionType) ?? toTitleCaseWords(subscriptionType);
  const normalized = subscriptionLabel.toLowerCase().replace(/[\s_-]+/g, "");

  if (normalized.startsWith("claude") && normalized.endsWith("subscription")) {
    return subscriptionLabel;
  }
  if (normalized.startsWith("claude")) {
    return `${subscriptionLabel} Subscription`;
  }
  if (normalized.endsWith("subscription")) {
    return `Claude ${subscriptionLabel}`;
  }
  return `Claude ${subscriptionLabel} Subscription`;
}

export function claudeAuthMetadata(input: {
  readonly subscriptionType: string | undefined;
  readonly authMethod: string | undefined;
}): { readonly type: string; readonly label: string } | undefined {
  if (normalizeClaudeAuthMethod(input.authMethod) === "apiKey") {
    return {
      type: "apiKey",
      label: "Claude API Key",
    };
  }

  if (input.subscriptionType) {
    return {
      type: input.subscriptionType,
      label: formatClaudeSubscriptionAuthLabel(input.subscriptionType),
    };
  }

  return undefined;
}

export const CLAUDE_SIGNED_OUT_MESSAGE =
  "Claude isn't signed in on this computer. Sign in to Claude, then refresh.";

/**
 * The CLI starts and lists models without an account, so a finished probe is
 * not proof of sign-in. Signed out, it reports `tokenSource: "none"` on the
 * first-party API with no key, email or plan; an API key, an auth token, or a
 * Bedrock or Vertex backend each say otherwise.
 */
export function isSignedOutClaudeAccount(account: ClaudeCapabilitiesProbe): boolean {
  return (
    account.tokenSource === "none" &&
    account.apiKeySource === undefined &&
    account.email === undefined &&
    account.subscriptionType === undefined &&
    (account.apiProvider ?? "firstParty") === "firstParty"
  );
}

export function apiProviderAuthMetadata(
  apiProvider: string | undefined,
): { readonly type: string; readonly label: string } | undefined {
  return apiProvider === "bedrock" ? { type: "bedrock", label: "Amazon Bedrock" } : undefined;
}

// ── SDK capability probe ────────────────────────────────────────────

// Amazon Bedrock initializes far slower than first-party auth: the SDK boots the
// Bedrock backend and runs the `awsAuthRefresh` credential hook before returning
// account info. The previous 8s budget expired mid-init, so the probe returned
// `undefined` and left the provider unverified and unselectable in the picker.
const CAPABILITIES_PROBE_TIMEOUT_MS = 25_000;
/** The CLI's usage read alone took 15-31 s in a 2026-11 measurement. */
const CAPABILITIES_PROBE_WITH_USAGE_TIMEOUT_MS = 60_000;

/**
 * Keep workspace-scoped command discovery intact while isolating the periodic
 * health check from configured MCP servers.
 */
export const CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

/** Build the exact SDK options used by the periodic Claude capability probe. */
export function buildClaudeCapabilitiesProbeQueryOptions(input: {
  readonly executablePath: string;
  readonly abortController: AbortController;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | undefined;
}): ClaudeQueryOptions {
  return {
    persistSession: false,
    pathToClaudeCodeExecutable: input.executablePath,
    abortController: input.abortController,
    settingSources: [...CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES],
    allowedTools: [],
    // Ignore MCP definitions from every filesystem setting source above. The
    // SDK combines this empty explicit map with --strict-mcp-config.
    mcpServers: {},
    strictMcpConfig: true,
    env: {
      ...input.environment,
      // Connected claude.ai MCP servers are discovered outside filesystem
      // config; disable them independently for this health check.
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      // This is a noninteractive health check, so IDE discovery cannot add any
      // useful capability data. Skipping it also avoids Claude spawning a
      // Windows `tasklist | findstr` process tree on every periodic refresh.
      FORCE_CODE_TERMINAL: undefined,
      CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
      CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
    },
    ...(input.cwd ? { cwd: input.cwd } : {}),
    stderr: () => {},
  };
}

function nonEmptyProbeString(value: string): string | undefined {
  const candidate = value.trim();
  return candidate ? candidate : undefined;
}

export type ClaudeCapabilitiesProbe = {
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  /** Where an API key came from (`ANTHROPIC_API_KEY`, an apiKeyHelper, …), when one is set. */
  readonly apiKeySource?: string | undefined;
  /**
   * Active API backend reported by the SDK's `AccountInfo`. Anthropic OAuth
   * login only applies when `"firstParty"`; for Amazon Bedrock (`"bedrock"`)
   * the subscription/token fields are absent and auth is external AWS creds.
   */
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly accountUsage?: {
    readonly rate_limits_available: boolean;
    readonly rate_limits: ClaudeUsageRateLimits;
  };
};

type ClaudeUsageRateLimitWindow = NonNullable<
  NonNullable<SDKControlGetUsageResponse["rate_limits"]>["seven_day"]
>;

type ClaudeUsageRateLimits =
  | null
  | (NonNullable<SDKControlGetUsageResponse["rate_limits"]> & {
      readonly seven_day_fable?: ClaudeUsageRateLimitWindow | null;
      readonly model_scoped?: ReadonlyArray<
        ClaudeUsageRateLimitWindow & {
          readonly display_name?: string | null;
        }
      > | null;
      readonly fable?: ClaudeUsageRateLimitWindow | null;
      readonly fable_usage?: ClaudeUsageRateLimitWindow | null;
    });

function parseClaudeInitializationCommands(
  commands: ReadonlyArray<ClaudeSlashCommand> | undefined,
): ReadonlyArray<ServerProviderSlashCommand> {
  return dedupeSlashCommands(
    (commands ?? []).flatMap((command) => {
      const name = nonEmptyProbeString(command.name);
      if (!name) {
        return [];
      }

      const description = nonEmptyProbeString(command.description);
      const argumentHint = nonEmptyProbeString(command.argumentHint);

      return [
        {
          name,
          ...(description ? { description } : {}),
          ...(argumentHint ? { input: { hint: argumentHint } } : {}),
        } satisfies ServerProviderSlashCommand,
      ];
    }),
  );
}

export function dedupeSlashCommands(
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const commandsByName = new Map<string, ServerProviderSlashCommand>();

  for (const command of commands) {
    const name = nonEmptyProbeString(command.name);
    if (!name) {
      continue;
    }

    const key = name.toLowerCase();
    const existing = commandsByName.get(key);
    if (!existing) {
      commandsByName.set(key, {
        ...command,
        name,
      });
      continue;
    }

    commandsByName.set(key, {
      ...existing,
      ...(existing.description
        ? {}
        : command.description
          ? { description: command.description }
          : {}),
      ...(existing.input?.hint
        ? {}
        : command.input?.hint
          ? { input: { hint: command.input.hint } }
          : {}),
    });
  }

  return [...commandsByName.values()];
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

const runClaudeCapabilitiesProbe = Effect.fnUntraced(function* (
  abort: AbortController,
  claudeSettings: ClaudeSettings,
  environment: NodeJS.ProcessEnv | undefined,
  cwd: string | undefined,
  includeUsage: boolean,
) {
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const executablePath = yield* resolveClaudeSdkExecutablePath(
    claudeSettings.binaryPath,
    claudeEnvironment,
  );
  return yield* Effect.tryPromise(async () => {
    const q = claudeQuery({
      // Never yield — we only need initialization data, not a conversation.
      // This prevents any prompt from reaching the Anthropic API.
      // oxlint-disable-next-line require-yield
      prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
        await waitForAbortSignal(abort.signal);
      })(),
      options: buildClaudeCapabilitiesProbeQueryOptions({
        executablePath,
        abortController: abort,
        environment: claudeEnvironment,
        cwd,
      }),
    });
    const init = await q.initializationResult();
    const usage = includeUsage
      ? await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET().catch(() => undefined)
      : undefined;
    const account = init.account as
      | {
          readonly email?: string;
          readonly subscriptionType?: string;
          readonly tokenSource?: string;
          readonly apiKeySource?: string;
          readonly apiProvider?: string;
        }
      | undefined;
    return {
      email: account?.email,
      subscriptionType: account?.subscriptionType,
      tokenSource: account?.tokenSource,
      apiKeySource: account?.apiKeySource,
      apiProvider: account?.apiProvider,
      slashCommands: parseClaudeInitializationCommands(init.commands),
      models: mergeClaudeDiscoveredModels([], init.models),
      // A refused read (`rate_limits: { error }`) is no reading at all; it
      // must not replace the last real one.
      ...(usage && claudeRateLimitsHaveWindows(usage.rate_limits)
        ? {
            accountUsage: {
              rate_limits_available: usage.rate_limits_available,
              // The experimental usage endpoint may add quota windows before
              // the bundled SDK declaration is updated. Preserve those raw
              // fields so the web client can render the Fable quota.
              rate_limits: usage.rate_limits as ClaudeUsageRateLimits,
            },
          }
        : {}),
    } satisfies ClaudeCapabilitiesProbe;
  });
});

/**
 * Probe account information by spawning a lightweight Claude Agent SDK
 * session and reading the initialization result.
 *
 * We pass a never-yielding AsyncIterable as the prompt so that no user
 * message is ever written to the subprocess stdin. This means the Claude
 * Code subprocess completes its local initialization IPC (returning
 * account info and slash commands) but never starts an API request to
 * Anthropic. We read the init data and then abort the subprocess.
 *
 * This is used as a fallback when `claude auth status` does not include
 * subscription type information.
 */
export const probeClaudeCapabilities = Effect.fn("probeClaudeCapabilities")(function* (
  claudeSettings: ClaudeSettings,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
  options?: {
    /**
     * Also ask the CLI for account usage. Its usage read scans local session
     * history (15-30 s) and hits the per-account rate-limited usage endpoint,
     * so the driver reads usage directly and only asks the CLI when it cannot.
     */
    readonly includeUsage?: boolean;
  },
) {
  const includeUsage = options?.includeUsage === true;
  const abort = new AbortController();
  const result = yield* runClaudeCapabilitiesProbe(
    abort,
    claudeSettings,
    environment,
    cwd,
    includeUsage,
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (!abort.signal.aborted) abort.abort();
      }),
    ),
    Effect.timeoutOption(
      includeUsage ? CAPABILITIES_PROBE_WITH_USAGE_TIMEOUT_MS : CAPABILITIES_PROBE_TIMEOUT_MS,
    ),
    Effect.result,
  );
  if (Result.isFailure(result)) return undefined;
  return Option.isSome(result.success) ? result.success.value : undefined;
});

const CLAUDE_VERSION_PROBE_ATTEMPTS = 2;

const runClaudeCommand = Effect.fn("runClaudeCommand")(function* (
  claudeSettings: ClaudeSettings,
  args: ReadonlyArray<string>,
  environment?: NodeJS.ProcessEnv,
) {
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, environment);
  const probeEnvironment: NodeJS.ProcessEnv = {
    ...claudeEnvironment,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    FORCE_CODE_TERMINAL: undefined,
    CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1",
  };
  const spawnCommand = yield* resolveSpawnCommand(claudeSettings.binaryPath, args, {
    env: probeEnvironment,
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    env: probeEnvironment,
    extendEnv: false,
    shell: spawnCommand.shell,
  });
  return yield* spawnAndCollect(claudeSettings.binaryPath, command);
});

/**
 * Probes `claude --version` with one automatic retry on timeout so concurrent
 * multi-account startup load does not mark an installed binary unavailable.
 */
export const probeClaudeVersion = Effect.fn("probeClaudeVersion")(function* (
  claudeSettings: ClaudeSettings,
  resolvedEnvironment: NodeJS.ProcessEnv,
) {
  for (let attempt = 1; attempt <= CLAUDE_VERSION_PROBE_ATTEMPTS; attempt += 1) {
    const probe = yield* runClaudeCommand(claudeSettings, ["--version"], resolvedEnvironment).pipe(
      Effect.timeoutOption(DEFAULT_TIMEOUT_MS),
      Effect.result,
    );
    if (Result.isFailure(probe) || Option.isSome(probe.success)) {
      return probe;
    }
    if (attempt < CLAUDE_VERSION_PROBE_ATTEMPTS) {
      yield* Effect.logWarning("Claude Agent CLI version probe timed out; retrying once.", {
        attempt,
      });
    }
  }
  return Result.succeed(Option.none<CommandResult>());
});
