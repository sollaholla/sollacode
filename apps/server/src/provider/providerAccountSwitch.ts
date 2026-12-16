// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ProviderAccountSwitchError,
  type ProviderAccountAuthenticationIntent,
  ProviderDriverKind,
  type ProviderAccountSwitchState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { AntigravityAccountAuthError } from "./antigravityAccountAuth.ts";
import { MuseAccountAuthError } from "./museAccountAuth.ts";
import type {
  ProviderAccountAuthCapability,
  ProviderCommandAccountAuthCapability,
  ProviderAccountAuthStatus,
} from "./ProviderDriver.ts";
import { ProviderInstanceRegistry } from "./Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

const OUTPUT_LIMIT_BYTES = 32_000;
const STATUS_RETRY_COUNT = 20;
const STATUS_RETRY_DELAY_MS = 750;

const activeStatuses = new Set<ProviderAccountSwitchState["status"]>([
  "logging_out",
  "starting_login",
  "waiting_for_authentication",
  "waiting_for_code",
  "refreshing_account",
]);

class ProviderAccountSwitchFlowError extends Data.TaggedError("ProviderAccountSwitchFlowError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface AccountSwitchFlow {
  state: ProviderAccountSwitchState;
  readonly lockKey: string;
  interrupt: Effect.Effect<void> | null;
  submitAuthCode: ((code: string) => Effect.Effect<void, ProviderAccountSwitchFlowError>) | null;
}

function normalizeCredentialPath(
  raw: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const home =
    (platform === "win32"
      ? env?.USERPROFILE?.trim() || env?.HOME?.trim()
      : env?.HOME?.trim() || env?.USERPROFILE?.trim()) || NodeOS.homedir();
  const expanded =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? NodePath.join(home, trimmed.slice(2))
        : trimmed;
  let resolved = NodePath.resolve(expanded);
  try {
    resolved = NodeFS.realpathSync(resolved);
  } catch {
    // Path may not exist yet; keep resolved form.
  }
  return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
}

function credentialScopeKey(
  instance: {
    readonly instanceId: ProviderInstanceId;
    readonly driverKind: ProviderDriverKind;
    readonly accountAuth?: ProviderAccountAuthCapability | undefined;
  },
  platform: NodeJS.Platform,
): string {
  const env =
    instance.accountAuth && "environment" in instance.accountAuth
      ? instance.accountAuth.environment
      : undefined;
  const home =
    (platform === "win32"
      ? env?.USERPROFILE?.trim() || env?.HOME?.trim()
      : env?.HOME?.trim() || env?.USERPROFILE?.trim()) || NodeOS.homedir();
  if (instance.driverKind === ProviderDriverKind.make("claudeAgent")) {
    const configDir = normalizeCredentialPath(env?.CLAUDE_CONFIG_DIR, env, platform);
    const defaultDir = normalizeCredentialPath(NodePath.join(home, ".claude"), env, platform);
    return configDir && configDir !== defaultDir
      ? `claudeAgent:${configDir}`
      : "shared:claudeAgent";
  }
  if (instance.driverKind === ProviderDriverKind.make("codex")) {
    const codexHome = normalizeCredentialPath(env?.CODEX_HOME, env, platform);
    const defaultDir = normalizeCredentialPath(NodePath.join(home, ".codex"), env, platform);
    return codexHome && codexHome !== defaultDir ? `codex:${codexHome}` : "shared:codex";
  }
  if (instance.driverKind === ProviderDriverKind.make("muse")) {
    const explicitPath = normalizeCredentialPath(env?.MUSE_AUTH_PATH, env, platform);
    const xdgConfig = normalizeCredentialPath(env?.XDG_CONFIG_HOME, env, platform);
    const defaultMusePath = normalizeCredentialPath(
      NodePath.join(home, ".config", "muse", "auth.json"),
      env,
      platform,
    );
    const musePath =
      explicitPath ??
      (xdgConfig
        ? normalizeCredentialPath(NodePath.join(xdgConfig, "muse", "auth.json"), env, platform)
        : null);
    return musePath && musePath !== defaultMusePath ? `muse:${musePath}` : "shared:muse";
  }
  return `shared:${instance.driverKind}`;
}

function hasDisallowedAuthCodeCharacter(code: string): boolean {
  for (const ch of code) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029) {
      return true;
    }
  }
  return false;
}

const alreadySignedInMessage = (legacyClient: boolean | undefined) =>
  legacyClient
    ? "Update your Solla Code client to replace a signed-in provider account safely."
    : "This account is already signed in. To replace it, choose a different login from the account controls.";

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface ProviderAccountSwitchShape {
  readonly start: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly intent: ProviderAccountAuthenticationIntent;
    readonly legacyClient?: boolean;
  }) => Effect.Effect<ProviderAccountSwitchState, ProviderAccountSwitchError>;
  readonly get: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId?: string;
  }) => Effect.Effect<ProviderAccountSwitchState | null>;
  readonly submitCode: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId: string;
    readonly code: string;
  }) => Effect.Effect<ProviderAccountSwitchState, ProviderAccountSwitchError>;
  readonly cancel: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId: string;
  }) => Effect.Effect<ProviderAccountSwitchState, ProviderAccountSwitchError>;
}

export class ProviderAccountSwitch extends Context.Service<
  ProviderAccountSwitch,
  ProviderAccountSwitchShape
>()("t3/provider/providerAccountSwitch") {}

const nowIsoEffect = DateTime.now.pipe(Effect.map(DateTime.formatIso));

function accountLabel(snapshot: {
  readonly auth: {
    readonly email?: string | undefined;
    readonly label?: string | undefined;
    readonly type?: string | undefined;
  };
}): string | null {
  return (
    snapshot.auth.email?.trim() || snapshot.auth.label?.trim() || snapshot.auth.type?.trim() || null
  );
}

function publicFlowFailureMessage(cause: Cause.Cause<unknown>): string {
  const failure = cause.reasons.find(Cause.isFailReason)?.error;
  if (failure instanceof ProviderAccountSwitchFlowError) {
    return failure.message;
  }
  return "The provider login process ended unexpectedly. You can try switching users again.";
}

function extractAuthUrl(output: string): string | null {
  // Control characters or whitespace end a URL: require a trailing delimiter
  // (or end-of-output) and accept only credential-free https:// URLs or
  // loopback http:// URLs (used by local CLI OAuth callbacks such as Codex).
  const matches =
    // oxlint-disable-next-line no-control-regex
    output.match(/https?:\/\/[^\s<>"'\u0000-\u001f\u007f]+(?=[\s<>"'\u0000-\u001f\u007f]|$)/g) ??
    [];
  const cleaned = matches
    .map((value) => value.replace(/[),.;]+$/, ""))
    .filter((value) => {
      try {
        const parsed = new URL(value);
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol === "https:") return true;
        if (parsed.protocol === "http:") {
          const host = parsed.hostname.toLowerCase();
          return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
        }
        return false;
      } catch {
        return false;
      }
    });
  return (
    cleaned.find((value) => /(?:auth|login|oauth|openai|anthropic|claude)/i.test(value)) ??
    cleaned[0] ??
    null
  );
}

function hasManualAuthCodePrompt(output: string): boolean {
  const normalized = output
    .split(String.fromCharCode(27))
    .map((segment, index) => (index === 0 ? segment : segment.replace(/^\[[0-?]*[ -/]*[@-~]/, "")))
    .join(" ")
    .replace(/\s+/g, " ");
  return (
    /\b(?:paste|enter|input|provide)\b.{0,120}\b(?:authentication|authorization|verification|oauth)?\s*code\b/i.test(
      normalized,
    ) ||
    /\b(?:authentication|authorization|verification|oauth)\s*code\b.{0,120}\b(?:paste|enter|input|provide)\b/i.test(
      normalized,
    )
  );
}

function writeAuthCodeToStdin(
  code: string,
  stdin: ChildProcessSpawner.ChildProcessHandle["stdin"],
) {
  return Stream.run(Stream.encodeText(Stream.make(`${code}\n`)), stdin);
}

export const make = Effect.fn("ProviderAccountSwitch.make")(function* () {
  const instanceRegistry = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderInstanceRegistry),
  );
  const providerRegistry = yield* ProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const authFs = yield* FileSystem.FileSystem;
  const authPath = yield* Path.Path;
  const authPty = Option.getOrUndefined(yield* Effect.serviceOption(PtyAdapter));
  const platform = yield* HostProcessPlatform;
  const serviceScope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const flowMutex = yield* Semaphore.make(1);
  const flows = new Map<ProviderInstanceId, AccountSwitchFlow>();
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...flows.values()],
      (flow) => (flow.interrupt ? flow.interrupt.pipe(Effect.ignore) : Effect.void),
      { discard: true },
    ),
  );

  const updateState = (
    instanceId: ProviderInstanceId,
    switchId: string,
    patch: Partial<Omit<ProviderAccountSwitchState, "id" | "instanceId" | "driver" | "startedAt">>,
  ) =>
    Effect.gen(function* () {
      const updatedAt = yield* nowIsoEffect;
      const flow = flows.get(instanceId);
      if (!flow || flow.state.id !== switchId || !activeStatuses.has(flow.state.status)) {
        return null;
      }
      flow.state = {
        ...flow.state,
        ...patch,
        updatedAt,
      };
      return flow.state;
    });

  const spawnCommand = Effect.fn("ProviderAccountSwitch.spawnCommand")(function* (input: {
    readonly capability: ProviderCommandAccountAuthCapability;
    readonly args: ReadonlyArray<string>;
  }) {
    // Use the driver-constructed environment directly when populated so keys
    // intentionally removed by drivers (e.g. inherited CLAUDE_CONFIG_DIR) are
    // not resurrected from process.env.
    const env: NodeJS.ProcessEnv =
      Object.keys(input.capability.environment).length > 0
        ? { ...input.capability.environment }
        : { ...scrubServerProcessEnv(process.env) };
    const resolved = yield* resolveSpawnCommand(input.capability.binaryPath, input.args, {
      env,
      extendEnv: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAccountSwitchFlowError({
            message: `Could not launch ${input.capability.binaryPath}.`,
            cause,
          }),
      ),
    );
    return yield* spawner
      .spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          env,
          extendEnv: false,
          shell: resolved.shell,
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAccountSwitchFlowError({
              message: `Could not launch ${input.capability.binaryPath}.`,
              cause,
            }),
        ),
      );
  });

  const runCollectedCommand = Effect.fn("ProviderAccountSwitch.runCollectedCommand")(
    function* (input: {
      readonly capability: ProviderCommandAccountAuthCapability;
      readonly args: ReadonlyArray<string>;
    }) {
      return yield* Effect.gen(function* () {
        const child = yield* spawnCommand(input);
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: OUTPUT_LIMIT_BYTES }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: OUTPUT_LIMIT_BYTES }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError(
            (cause) =>
              new ProviderAccountSwitchFlowError({
                message: "The provider authentication command timed out or could not be read.",
                cause,
              }),
          ),
        );
        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
        } satisfies CommandResult;
      }).pipe(Effect.scoped);
    },
  );

  const readAuthenticatedStatus = Effect.fn("ProviderAccountSwitch.readAuthenticatedStatus")(
    function* (capability: ProviderCommandAccountAuthCapability) {
      let lastStatus: ProviderAccountAuthStatus = {
        loggedIn: false,
        accountLabel: null,
      };
      for (let attempt = 0; attempt < STATUS_RETRY_COUNT; attempt += 1) {
        const result = yield* runCollectedCommand({
          capability,
          args: capability.statusArgs,
        });
        if (result.exitCode === 0) {
          lastStatus = capability.parseStatus(result.stdout, result.stderr);
          if (lastStatus.loggedIn) return lastStatus;
        }
        if (attempt + 1 < STATUS_RETRY_COUNT) {
          yield* Effect.sleep(STATUS_RETRY_DELAY_MS);
        }
      }
      return lastStatus;
    },
  );

  const runLoginCommand = Effect.fn("ProviderAccountSwitch.runLoginCommand")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId: string;
    readonly capability: ProviderCommandAccountAuthCapability;
  }) {
    return yield* Effect.gen(function* () {
      const child = yield* spawnCommand({
        capability: input.capability,
        args: input.capability.loginArgs,
      });
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

      let combinedOutput = "";
      let publishedUrl: string | null = null;
      let publishedCodePrompt = false;

      yield* Effect.sync(() => {
        const flow = flows.get(input.instanceId);
        if (!flow || flow.state.id !== input.switchId) return;
        flow.submitAuthCode = (code) =>
          writeAuthCodeToStdin(code.trim(), child.stdin).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAccountSwitchFlowError({
                  message: "The authentication code could not be sent to the provider.",
                  cause,
                }),
            ),
          );
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          const flow = flows.get(input.instanceId);
          if (flow?.state.id === input.switchId) flow.submitAuthCode = null;
        }),
      );

      const captureOutput = (chunk: Uint8Array) =>
        Effect.gen(function* () {
          combinedOutput = `${combinedOutput}${new TextDecoder().decode(chunk)}`.slice(
            -OUTPUT_LIMIT_BYTES,
          );
          const authUrl = extractAuthUrl(combinedOutput);
          const requestsManualCode =
            input.capability.acceptsManualAuthCode === true &&
            hasManualAuthCodePrompt(combinedOutput);
          const discoveredUrl = authUrl !== null && authUrl !== publishedUrl;
          const discoveredCodePrompt = requestsManualCode && !publishedCodePrompt;
          if (!discoveredUrl && !discoveredCodePrompt) return;

          if (discoveredUrl) publishedUrl = authUrl;
          if (discoveredCodePrompt) publishedCodePrompt = true;
          yield* updateState(input.instanceId, input.switchId, {
            ...(discoveredUrl ? { authUrl } : {}),
            ...(discoveredCodePrompt
              ? {
                  status: "waiting_for_code" as const,
                  message: "Paste the authentication code shown in your browser.",
                }
              : {}),
          });
        });

      yield* updateState(input.instanceId, input.switchId, {
        status: "waiting_for_authentication",
        message: "Continue sign-in in your browser.",
      });

      const [exitCode] = yield* Effect.all(
        [
          child.exitCode,
          Stream.runForEach(child.stdout, captureOutput),
          Stream.runForEach(child.stderr, captureOutput),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.timeout("10 minutes"),
        Effect.mapError(
          (cause) =>
            new ProviderAccountSwitchFlowError({
              message: "The provider login process timed out or ended unexpectedly.",
              cause,
            }),
        ),
      );
      if (Number(exitCode) !== 0) {
        return yield* new ProviderAccountSwitchFlowError({
          message: "Login was not completed. Try again or cancel the account switch.",
        });
      }
    }).pipe(Effect.scoped);
  });

  const syncAfterAccountSwitch = Effect.fn("ProviderAccountSwitch.syncAfterAccountSwitch")(
    function* (instanceId: ProviderInstanceId) {
      const switchedInstance = instanceRegistry
        ? yield* instanceRegistry.getInstance(instanceId)
        : undefined;
      if (switchedInstance?.adapter?.recycleWarmSessions) {
        yield* switchedInstance.adapter.recycleWarmSessions().pipe(Effect.ignore);
      }
      const providers = yield* providerRegistry.refreshInstance(instanceId);
      // Recycle warm sessions and refresh every enabled sibling instance that
      // shares this instance's credential scope so stale subprocesses and
      // snapshots never keep the old account state.
      if (instanceRegistry && switchedInstance) {
        const scopeKey = credentialScopeKey(switchedInstance, platform);
        const instances = yield* instanceRegistry.listInstances;
        const siblings = instances.filter(
          (sibling) =>
            sibling.instanceId !== instanceId &&
            sibling.enabled &&
            credentialScopeKey(sibling, platform) === scopeKey,
        );
        yield* Effect.forEach(
          siblings,
          (sibling) =>
            (sibling.adapter?.recycleWarmSessions
              ? sibling.adapter.recycleWarmSessions().pipe(Effect.ignore)
              : Effect.void
            ).pipe(
              Effect.andThen(
                providerRegistry.refreshInstance(sibling.instanceId).pipe(Effect.ignore),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }
      return providers;
    },
  );

  const runFlow = Effect.fn("ProviderAccountSwitch.runFlow")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId: string;
    readonly capability: ProviderAccountAuthCapability;
    readonly legacyClient: boolean | undefined;
    readonly wasAuthenticated: boolean;
    readonly intent: ProviderAccountAuthenticationIntent;
  }) {
    if ("switchAccount" in input.capability) {
      const authInput = {
        allowLogout: input.intent === "reauthenticate",
        legacyClient: input.legacyClient,
        wasAuthenticated: input.wasAuthenticated,
        onProgress: (progress: {
          authUrl?: string;
          verificationUrl?: string;
          waitingForCode?: boolean;
          message?: string;
        }) => {
          const flow = flows.get(input.instanceId);
          if (!flow || flow.state.id !== input.switchId || !activeStatuses.has(flow.state.status))
            return;
          const nextStatus = progress.waitingForCode
            ? "waiting_for_code"
            : flow.state.status === "waiting_for_code"
              ? "waiting_for_code"
              : "waiting_for_authentication";
          flow.state = {
            ...flow.state,
            ...(progress.verificationUrl ? { verificationUrl: progress.verificationUrl } : {}),
            ...(progress.authUrl ? { authUrl: progress.authUrl } : {}),
            status: nextStatus,
            message:
              progress.message ??
              (nextStatus === "waiting_for_code"
                ? "Open the sign-in link, finish signing in, and paste the authorization code below."
                : "Complete sign-in in the browser, then return here."),
            updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          };
        },
        onSubmitCode: (submit: (code: string) => Effect.Effect<void, Error>) => {
          const flow = flows.get(input.instanceId);
          if (flow?.state.id === input.switchId)
            flow.submitAuthCode = (code) =>
              submit(code).pipe(
                Effect.mapError(
                  () =>
                    new ProviderAccountSwitchFlowError({
                      message: "The provider could not accept the authentication code.",
                    }),
                ),
              );
        },
        onSignedOut: () => {
          const flow = flows.get(input.instanceId);
          // Only the first proof moves the flow on, so later sign-in progress never regresses.
          if (!flow || flow.state.id !== input.switchId || flow.state.status !== "logging_out")
            return;
          flow.state = {
            ...flow.state,
            status: "starting_login",
            message: "Signed out. Opening sign-in…",
            updatedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          };
          // Show the account as signed out now, not only once the new sign-in finishes.
          runFork(
            syncAfterAccountSwitch(input.instanceId).pipe(
              Effect.ignore,
              Effect.forkIn(serviceScope),
            ),
          );
        },
      };
      let switchEffect: Effect.Effect<ProviderAccountAuthStatus, Error>;
      if (input.capability.requiresPty === false) {
        switchEffect = input.capability
          .switchAccount(authInput)
          .pipe(
            Effect.provideService(FileSystem.FileSystem, authFs),
            Effect.provideService(Path.Path, authPath),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.scoped,
          );
      } else {
        if (!authPty)
          return yield* new ProviderAccountSwitchFlowError({
            message: "Interactive provider sign-in is unavailable in this environment.",
          });
        switchEffect = input.capability
          .switchAccount(authInput)
          .pipe(
            Effect.provideService(FileSystem.FileSystem, authFs),
            Effect.provideService(Path.Path, authPath),
            Effect.provideService(PtyAdapter, authPty),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.scoped,
          );
      }
      const status = yield* switchEffect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const flow = flows.get(input.instanceId);
            if (flow?.state.id === input.switchId) flow.submitAuthCode = null;
          }),
        ),
        Effect.mapError((cause) =>
          cause instanceof AntigravityAccountAuthError || cause instanceof MuseAccountAuthError
            ? new ProviderAccountSwitchFlowError({ message: cause.message })
            : cause,
        ),
      );
      if (!status.loggedIn)
        return yield* new ProviderAccountSwitchFlowError({
          message: "The provider did not confirm authentication.",
        });
      yield* updateState(input.instanceId, input.switchId, {
        status: "refreshing_account",
        message: "Refreshing account status…",
      });
      const refreshedProviders = yield* syncAfterAccountSwitch(input.instanceId);
      const refreshedSnapshot = refreshedProviders.find(
        (provider) => provider.instanceId === input.instanceId,
      );
      yield* updateState(input.instanceId, input.switchId, {
        status: "succeeded",
        currentAccountLabel:
          status.accountLabel ?? (refreshedSnapshot ? accountLabel(refreshedSnapshot) : null),
        message: "Signed in successfully.",
      });
      return;
    }
    let wasAuthenticated = input.wasAuthenticated;
    if (!wasAuthenticated) {
      const current = yield* runCollectedCommand({
        capability: input.capability,
        args: input.capability.statusArgs,
      });
      wasAuthenticated =
        current.exitCode === 0 &&
        input.capability.parseStatus(current.stdout, current.stderr).loggedIn;
    }
    if (wasAuthenticated && input.intent === "sign-in") {
      return yield* new ProviderAccountSwitchFlowError({
        message: alreadySignedInMessage(input.legacyClient),
      });
    }
    if (wasAuthenticated && input.intent === "reauthenticate") {
      yield* updateState(input.instanceId, input.switchId, {
        status: "logging_out",
        message: "Signing out of the current account…",
      });
      const logout = yield* runCollectedCommand({
        capability: input.capability,
        args: input.capability.logoutArgs,
      });
      if (logout.exitCode !== 0) {
        return yield* new ProviderAccountSwitchFlowError({
          message: "Could not sign out of the current provider account.",
        });
      }
    }

    yield* updateState(input.instanceId, input.switchId, {
      status: "starting_login",
      message: "Starting provider login…",
    });
    yield* runLoginCommand({ ...input, capability: input.capability });
    yield* updateState(input.instanceId, input.switchId, {
      status: "refreshing_account",
      message: "Verifying the new account…",
    });

    const status = yield* readAuthenticatedStatus(input.capability);
    if (!status.loggedIn) {
      return yield* new ProviderAccountSwitchFlowError({
        message: "Login finished, but the provider did not report an authenticated account.",
      });
    }

    const providers = yield* syncAfterAccountSwitch(input.instanceId);
    const refreshed = providers.find((provider) => provider.instanceId === input.instanceId);
    const currentAccountLabel = refreshed ? accountLabel(refreshed) : status.accountLabel;
    yield* updateState(input.instanceId, input.switchId, {
      status: "succeeded",
      currentAccountLabel,
      message: "Signed in successfully.",
    });
  });

  const startUnlocked = Effect.fn("ProviderAccountSwitch.start")(function* ({
    instanceId,
    intent,
    legacyClient,
  }: {
    readonly instanceId: ProviderInstanceId;
    readonly intent: ProviderAccountAuthenticationIntent;
    readonly legacyClient?: boolean;
  }) {
    if (!instanceRegistry) {
      return yield* new ProviderAccountSwitchError({
        instanceId,
        reason: "Provider account switching is unavailable in this environment.",
      });
    }
    const instance = yield* instanceRegistry.getInstance(instanceId);
    if (!instance) {
      return yield* new ProviderAccountSwitchError({
        instanceId,
        reason: "This provider instance is no longer available.",
      });
    }
    if (!instance.accountAuth) {
      return yield* new ProviderAccountSwitchError({
        instanceId,
        reason: "This provider does not support in-app account switching.",
      });
    }
    const snapshot = yield* instance.snapshot.getSnapshot;
    const existing = flows.get(instanceId);
    if (existing && activeStatuses.has(existing.state.status)) {
      if (existing.state.intent === intent) return existing.state;
      return yield* new ProviderAccountSwitchError({
        instanceId,
        reason: "A different sign-in action is in progress for this account.",
      });
    }
    const lockKey = credentialScopeKey(instance, platform);
    for (const [otherInstanceId, otherFlow] of flows) {
      if (
        otherInstanceId !== instanceId &&
        otherFlow.lockKey === lockKey &&
        activeStatuses.has(otherFlow.state.status)
      ) {
        return yield* new ProviderAccountSwitchError({
          instanceId,
          reason:
            "Another sign-in for this provider's shared host credentials is already in progress.",
        });
      }
    }
    const wasAuthenticated = snapshot.auth.status === "authenticated";
    if (intent === "sign-in" && wasAuthenticated) {
      return yield* new ProviderAccountSwitchError({
        instanceId,
        reason: alreadySignedInMessage(legacyClient),
      });
    }
    const willSignOut = intent === "reauthenticate" && wasAuthenticated;
    const startedAt = yield* nowIsoEffect;
    const switchId = NodeCrypto.randomUUID();
    const state: ProviderAccountSwitchState = {
      id: switchId,
      instanceId,
      driver: instance.driverKind,
      intent,
      status: willSignOut ? "logging_out" : "starting_login",
      startedAt,
      updatedAt: startedAt,
      authUrl: null,
      previousAccountLabel: wasAuthenticated ? accountLabel(snapshot) : null,
      currentAccountLabel: null,
      message: willSignOut ? "Signing out of the current account…" : "Starting provider login…",
    };
    // Evict stale terminal flows for other instances so the map stays bounded.
    const cutoffMs = DateTime.toEpochMillis(yield* DateTime.now) - 5 * 60_000;
    for (const [key, entry] of flows) {
      if (key === instanceId || activeStatuses.has(entry.state.status)) continue;
      const updatedMs = Date.parse(entry.state.updatedAt);
      if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs || flows.size > 32) {
        flows.delete(key);
      }
    }
    const flow: AccountSwitchFlow = { state, lockKey, interrupt: null, submitAuthCode: null };
    flows.set(instanceId, flow);

    const fiber = yield* runFlow({
      instanceId,
      switchId,
      capability: instance.accountAuth,
      legacyClient,
      wasAuthenticated,
      intent,
    }).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const isCurrent = () => flows.get(instanceId)?.state.id === switchId;
        return updateState(instanceId, switchId, {
          status: "failed",
          message: publicFlowFailureMessage(cause),
        }).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              isCurrent() ? syncAfterAccountSwitch(instanceId) : Effect.void,
            ).pipe(Effect.ignore, Effect.forkIn(serviceScope)),
          ),
          Effect.asVoid,
        );
      }),
      Effect.ensuring(
        Effect.sync(() => {
          const current = flows.get(instanceId);
          if (current?.state.id === switchId) current.interrupt = null;
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    flow.interrupt = Fiber.interrupt(fiber).pipe(Effect.asVoid);
    return flow.state;
  });
  const start: ProviderAccountSwitchShape["start"] = (input) =>
    startUnlocked(input).pipe(flowMutex.withPermit);

  const get: ProviderAccountSwitchShape["get"] = (input) =>
    Effect.sync(() => {
      const flow = flows.get(input.instanceId);
      if (!flow) return null;
      if (input.switchId === undefined) {
        return activeStatuses.has(flow.state.status) ? flow.state : null;
      }
      return flow.state.id === input.switchId ? flow.state : null;
    });

  const submitCode: ProviderAccountSwitchShape["submitCode"] = Effect.fn(
    "ProviderAccountSwitch.submitCode",
  )(function* (input) {
    const flow = flows.get(input.instanceId);
    if (!flow || flow.state.id !== input.switchId) {
      return yield* new ProviderAccountSwitchError({
        instanceId: input.instanceId,
        reason: "The account switch is no longer active.",
      });
    }
    const code = input.code.trim();
    if (code.length === 0) {
      return yield* new ProviderAccountSwitchError({
        instanceId: input.instanceId,
        reason: "Paste the authentication code from the browser.",
      });
    }
    if (hasDisallowedAuthCodeCharacter(code)) {
      return yield* new ProviderAccountSwitchError({
        instanceId: input.instanceId,
        reason: "The authentication code must be a single line without control characters.",
      });
    }
    const submit = flow.submitAuthCode;
    if (flow.state.status !== "waiting_for_code" || !submit) {
      return yield* new ProviderAccountSwitchError({
        instanceId: input.instanceId,
        reason: "The provider is not waiting for an authentication code.",
      });
    }

    yield* updateState(input.instanceId, input.switchId, {
      status: "waiting_for_authentication",
      message: "Authentication code sent. Waiting for the provider…",
    });
    yield* submit(code).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          yield* updateState(input.instanceId, input.switchId, {
            status: "waiting_for_code",
            message: "Could not send the code. Paste it again to retry.",
          });
          return yield* new ProviderAccountSwitchError({
            instanceId: input.instanceId,
            reason: cause.message,
            cause,
          });
        }),
      ),
    );
    return flow.state;
  });

  const cancelUnlocked = Effect.fn("ProviderAccountSwitch.cancel")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly switchId: string;
  }) {
    const flow = flows.get(input.instanceId);
    if (!flow || flow.state.id !== input.switchId) {
      return yield* new ProviderAccountSwitchError({
        instanceId: input.instanceId,
        reason: "The account switch is no longer active.",
      });
    }
    if (!activeStatuses.has(flow.state.status)) return flow.state;
    const cancelledLockKey = flow.lockKey;
    const shouldRefreshAfterCancel = flow.state.intent === "reauthenticate";
    // Keep the scope lock held until the subprocess/PTY finishes terminating.
    if (flow.interrupt) yield* flow.interrupt;
    // Re-check status: the flow may have reached a terminal state (succeeded or
    // failed) concurrently before interruption took effect.
    if (!activeStatuses.has(flow.state.status)) return flow.state;
    const updatedAt = yield* nowIsoEffect;
    flow.state = {
      ...flow.state,
      status: "cancelled",
      updatedAt,
      message: "Account switching was cancelled.",
    };
    if (shouldRefreshAfterCancel) {
      // Refresh in the background so cancelling after a logout clears stale
      // authenticated snapshots without blocking the cancel response, skipping
      // if a newer switch has already started for this instance or scope.
      const hasNewerSwitchForScope = () => {
        const current = flows.get(input.instanceId);
        if (current && current.state.id !== input.switchId) return true;
        for (const [, other] of flows) {
          if (
            other.lockKey === cancelledLockKey &&
            other.state.id !== input.switchId &&
            activeStatuses.has(other.state.status)
          ) {
            return true;
          }
        }
        return false;
      };
      yield* Effect.suspend(() =>
        hasNewerSwitchForScope() ? Effect.void : syncAfterAccountSwitch(input.instanceId),
      ).pipe(Effect.ignore, Effect.forkIn(serviceScope));
    }
    return flow.state;
  });
  const cancel: ProviderAccountSwitchShape["cancel"] = (input) =>
    cancelUnlocked(input).pipe(flowMutex.withPermit);

  return ProviderAccountSwitch.of({ start, get, submitCode, cancel });
});

export const layer = Layer.effect(ProviderAccountSwitch, make());

export const providerAccountSwitchInternals = {
  extractAuthUrl,
  hasManualAuthCodePrompt,
  writeAuthCodeToStdin,
};
