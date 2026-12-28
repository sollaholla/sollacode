// @effect-diagnostics nodeBuiltinImport:off - One stat on the failure path; the service has no FileSystem.
/**
 * Session recovery, routing, startup, stop, listing, and shutdown lifecycle
 * operations for `ProviderService`.
 *
 * @module providerService/sessionLifecycle
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import {
  ProviderSessionStartInput,
  ProviderStopSessionInput,
  type MessageId,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderSession,
  type ThreadId,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";

import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import {
  providerMetricAttributes,
  providerSessionsTotal,
  withMetrics,
} from "../../../observability/Metrics.ts";
import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "../../Errors.ts";
import { missingFolderMessage } from "../../providerFailureMessage.ts";
import type * as ProviderSessionDirectory from "../../Services/ProviderSessionDirectory.ts";
import {
  addSollaIntroducedProvider,
  causeContainsLocalProviderResumeTimeout,
  decodeInputOrValidationError,
  dieOnMissingBindingInstanceId,
  hasSollaIntroducedProvider,
  isLocalProviderResumeTimeout,
  readPendingContextRecovery,
  readPersistedCwd,
  readPersistedModelSelection,
  readPersistedScratchDir,
  readSollaGlobalRulesHashForProvider,
  readSollaInstructionHashForProvider,
  readSollaKnownToolsForProvider,
  resumeChangedSessionId,
  toValidationError,
  withoutSollaKnownToolsForProvider,
  withSollaGlobalRulesHashForProvider,
  withSollaInstructionHashForProvider,
  withSollaKnownToolsForProvider,
  type ProviderServiceMethod,
} from "./bindingHelpers.ts";
import type { ProviderServiceRuntime } from "./serviceRuntime.ts";

/** Only a definite "not there" counts: a folder that cannot be read may still exist. */
const isFolderMissing = (folder: string) =>
  Effect.promise(() =>
    NodeFSP.stat(folder).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === "ENOENT",
    ),
  );

/**
 * Names the missing folder when a provider could not start because its working
 * folder is gone. Spawning there fails with the same ENOENT as a missing command,
 * so adapters report that their CLI isn't installed.
 */
const explainMissingFolder =
  (input: {
    readonly provider: string;
    readonly threadId: ThreadId;
    readonly cwd: string | undefined;
  }) =>
  <A, E, R>(start: Effect.Effect<A, E, R>) =>
    Effect.catch(start, (error): Effect.Effect<never, E | ProviderAdapterProcessError> => {
      const { provider, threadId, cwd } = input;
      if (!cwd || isLocalProviderResumeTimeout(error)) return Effect.fail(error);
      return Effect.flatMap(isFolderMissing(cwd), (missing) =>
        Effect.fail(
          missing
            ? new ProviderAdapterProcessError({
                provider,
                threadId,
                detail: missingFolderMessage(threadId, cwd),
                cause: error,
              })
            : error,
        ),
      );
    });

export interface RecoverSessionForThreadInput {
  readonly binding: ProviderSessionDirectory.ProviderRuntimeBinding;
  readonly operation: string;
  readonly sourceMessageId?: MessageId | null | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly autoCompactionThresholdPercentage?: number | undefined;
  readonly tokenOptimizerEnabled?: boolean | undefined;
}

export function makeProviderSessionLifecycle(runtime: ProviderServiceRuntime) {
  const {
    analytics,
    registry,
    directory,
    nowIso,
    withSessionLifecycleLock,
    removeSessionShellBridge,
    boundAgentRules,
    validateDeployAdmission,
    resolveAndProvisionScratchDir,
    prepareMcpSession,
    prepareSessionAgentContext,
    clearMcpSession,
    requireBindingInstanceId,
    persistPendingContextRecovery,
    upsertSessionBinding,
    getAdapterEntries,
  } = runtime;

  const recoverSessionForThreadUnlocked = Effect.fn("recoverSessionForThreadUnlocked")(function* (
    input: RecoverSessionForThreadInput,
  ) {
    const bindingInstanceId = yield* requireBindingInstanceId(input.operation, input.binding);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "recover-session",
      "provider.kind": input.binding.provider,
      "provider.instance_id": bindingInstanceId,
      "provider.thread_id": input.binding.threadId,
    });
    return yield* Effect.gen(function* () {
      const adapter = yield* registry.getByInstance(bindingInstanceId);
      const pendingContextRecovery = readPendingContextRecovery(
        input.binding.runtimePayload,
        bindingInstanceId,
      );
      const hasResumeCursor =
        input.binding.resumeCursor !== null && input.binding.resumeCursor !== undefined;
      const hasActiveSession = yield* adapter.hasSession(input.binding.threadId);
      if (hasActiveSession) {
        const activeSessions = yield* adapter.listSessions();
        const existing = activeSessions.find(
          (session) => session.threadId === input.binding.threadId,
        );
        if (existing) {
          const existingWithBinding = {
            ...existing,
            providerInstanceId: bindingInstanceId,
            ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
          };
          yield* upsertSessionBinding(existingWithBinding, input.binding.threadId, {
            sessionGeneration: NodeCrypto.randomUUID(),
          });
          yield* analytics.record("provider.session.recovered", {
            provider: existing.provider,
            strategy: "adopt-existing",
            hasResumeCursor: existing.resumeCursor !== undefined,
          });
          return { adapter, session: existingWithBinding } as const;
        }
      }

      const persistedCwd = readPersistedCwd(input.binding.runtimePayload);
      const persistedScratchDir = readPersistedScratchDir(input.binding.runtimePayload);
      const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);
      const effectiveModelSelection = input.modelSelection ?? persistedModelSelection;
      if (!hasResumeCursor && persistedCwd === undefined) {
        return yield* toValidationError(
          input.operation,
          `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
        );
      }
      const effectiveScratchDir = yield* resolveAndProvisionScratchDir(
        input.binding.threadId,
        persistedCwd,
        persistedScratchDir,
      );

      const startRecoveredSession = Effect.fn("startRecoveredSession")(function* (
        resumeCursor: unknown | undefined,
      ) {
        // A failed resume revokes its credential. The fresh fallback is a new
        // process and must receive a new credential before it is spawned.
        yield* validateDeployAdmission(input.binding.threadId, persistedCwd);
        yield* prepareMcpSession(input.binding.threadId, bindingInstanceId, adapter.capabilities);
        yield* prepareSessionAgentContext(input.binding.threadId);
        yield* boundAgentRules(persistedCwd);
        return yield* validateDeployAdmission(input.binding.threadId, persistedCwd).pipe(
          Effect.andThen(runtime.startProcesses(input.binding.threadId, persistedCwd, adapter)),
          Effect.andThen(() =>
            adapter
              .startSession({
                threadId: input.binding.threadId,
                provider: input.binding.provider,
                providerInstanceId: bindingInstanceId,
                ...(persistedCwd ? { cwd: persistedCwd } : {}),
                ...(effectiveScratchDir ? { scratchDir: effectiveScratchDir } : {}),
                ...(effectiveModelSelection ? { modelSelection: effectiveModelSelection } : {}),
                ...(input.autoCompactionThresholdPercentage !== undefined
                  ? { autoCompactionThresholdPercentage: input.autoCompactionThresholdPercentage }
                  : {}),
                ...(input.tokenOptimizerEnabled !== undefined
                  ? { tokenOptimizerEnabled: input.tokenOptimizerEnabled }
                  : {}),
                ...(resumeCursor !== undefined && resumeCursor !== null ? { resumeCursor } : {}),
                runtimeMode: input.binding.runtimeMode ?? "full-access",
              })
              .pipe(
                explainMissingFolder({
                  provider: adapter.provider,
                  threadId: input.binding.threadId,
                  cwd: persistedCwd,
                }),
              ),
          ),
          Effect.ensuring(runtime.finishProcessLaunch(input.binding.threadId)),
          Effect.onError(() => clearMcpSession(input.binding.threadId)),
        );
      });
      let startedFreshSession = !hasResumeCursor;
      const resumed = hasResumeCursor
        ? yield* startRecoveredSession(input.binding.resumeCursor).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) {
                return Effect.failCause(cause);
              }
              if (causeContainsLocalProviderResumeTimeout(cause)) {
                return persistPendingContextRecovery({
                  threadId: input.binding.threadId,
                  provider: input.binding.provider,
                  providerInstanceId: bindingInstanceId,
                  runtimeMode: input.binding.runtimeMode ?? "full-access",
                  ...(persistedCwd !== undefined ? { cwd: persistedCwd } : {}),
                  ...(effectiveModelSelection !== undefined
                    ? { modelSelection: effectiveModelSelection }
                    : {}),
                  sourceMessageId: input.sourceMessageId ?? null,
                  ...(pendingContextRecovery !== undefined
                    ? { existing: pendingContextRecovery }
                    : {}),
                }).pipe(Effect.andThen(Effect.failCause(cause)));
              }
              if (persistedCwd === undefined) {
                return Effect.failCause(cause);
              }
              startedFreshSession = true;
              return Effect.logWarning(
                "provider.session.recover-resume-failed; starting a fresh session",
                {
                  threadId: input.binding.threadId,
                  provider: input.binding.provider,
                  errorTag: causeErrorTag(cause),
                },
              ).pipe(Effect.flatMap(() => startRecoveredSession(undefined)));
            }),
          )
        : yield* startRecoveredSession(undefined);
      if (resumed.provider !== adapter.provider) {
        yield* clearMcpSession(input.binding.threadId);
        return yield* toValidationError(
          input.operation,
          `Adapter/provider mismatch while recovering thread '${input.binding.threadId}'. Expected '${adapter.provider}', received '${resumed.provider}'.`,
        );
      }

      const resumedWithBinding = {
        ...resumed,
        providerInstanceId: bindingInstanceId,
        ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
      };
      const effectiveStartedFreshSession =
        startedFreshSession ||
        (hasResumeCursor &&
          resumeChangedSessionId(input.binding.resumeCursor, resumed.resumeCursor));
      yield* upsertSessionBinding(resumedWithBinding, input.binding.threadId, {
        ...(effectiveScratchDir !== undefined ? { scratchDir: effectiveScratchDir } : {}),
        sessionGeneration: NodeCrypto.randomUUID(),
        ...(effectiveStartedFreshSession
          ? {
              sollaIntroducedProviders: [],
              sollaInstructionHashesByProvider: {},
              sollaGlobalRulesHashesByProvider: {},
              sollaKnownToolsByProvider: withoutSollaKnownToolsForProvider(
                input.binding.runtimePayload,
                bindingInstanceId,
              ),
            }
          : {}),
      });
      yield* analytics.record("provider.session.recovered", {
        provider: resumed.provider,
        strategy: "resume-thread",
        hasResumeCursor: resumed.resumeCursor !== undefined,
      });
      return { adapter, session: resumedWithBinding } as const;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: providerMetricAttributes(input.binding.provider, {
          operation: "recover",
        }),
      }),
    );
  });

  const recoverSessionForThread = Effect.fn("recoverSessionForThread")(function* (
    input: RecoverSessionForThreadInput,
  ) {
    return yield* withSessionLifecycleLock(
      input.binding.threadId,
      Effect.gen(function* () {
        // Route resolution happens before this lifecycle lock is acquired. A
        // provider switch may win the lock in between, so never resurrect the
        // captured route after waiting: recover whichever binding is current
        // at the protected boundary.
        const currentBinding = Option.getOrUndefined(
          yield* directory.getBinding(input.binding.threadId),
        );
        if (currentBinding === undefined) {
          return yield* toValidationError(
            input.operation,
            `Cannot recover thread '${input.binding.threadId}' because its provider binding no longer exists.`,
          );
        }
        return yield* recoverSessionForThreadUnlocked({
          ...input,
          binding: currentBinding,
        });
      }),
    );
  });

  const resolveRoutableSession = Effect.fn("resolveRoutableSession")(function* (input: {
    readonly threadId: ThreadId;
    readonly operation: string;
    readonly allowRecovery: boolean;
    readonly sourceMessageId?: MessageId | null | undefined;
    readonly modelSelection?: ModelSelection | undefined;
    readonly autoCompactionThresholdPercentage?: number | undefined;
    readonly tokenOptimizerEnabled?: boolean | undefined;
  }) {
    const bindingOption = yield* directory.getBinding(input.threadId);
    const binding = Option.getOrUndefined(bindingOption);
    if (!binding) {
      return yield* toValidationError(
        input.operation,
        `Cannot route thread '${input.threadId}' because no persisted provider binding exists.`,
      );
    }
    const instanceId = yield* requireBindingInstanceId(input.operation, binding);
    const adapter = yield* registry.getByInstance(instanceId);

    const hasRequestedSession = yield* adapter.hasSession(input.threadId);
    if (hasRequestedSession) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: true,
      } as const;
    }

    if (!input.allowRecovery) {
      return {
        adapter,
        instanceId,
        threadId: input.threadId,
        isActive: false,
      } as const;
    }

    const recovered = yield* recoverSessionForThread({
      binding,
      operation: input.operation,
      ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      ...(input.autoCompactionThresholdPercentage !== undefined
        ? { autoCompactionThresholdPercentage: input.autoCompactionThresholdPercentage }
        : {}),
      ...(input.tokenOptimizerEnabled !== undefined
        ? { tokenOptimizerEnabled: input.tokenOptimizerEnabled }
        : {}),
    });
    const recoveredInstanceId = yield* requireBindingInstanceId(input.operation, recovered.session);
    return {
      adapter: recovered.adapter,
      instanceId: recoveredInstanceId,
      threadId: input.threadId,
      isActive: true,
    } as const;
  });

  const stopStaleSessionsForThread = Effect.fn("stopStaleSessionsForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly currentInstanceId: ProviderInstanceId;
  }) {
    const currentAdapters = yield* getAdapterEntries;
    yield* Effect.forEach(
      currentAdapters,
      ([instanceId, adapter]) =>
        instanceId === input.currentInstanceId
          ? Effect.void
          : Effect.gen(function* () {
              const hasSession = yield* adapter.hasSession(input.threadId);
              if (!hasSession) {
                return;
              }

              yield* adapter.stopSession(input.threadId).pipe(
                Effect.tap(() =>
                  analytics.record("provider.session.stopped", {
                    provider: adapter.provider,
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider.session.stop-stale-failed", {
                    threadId: input.threadId,
                    provider: adapter.provider,
                    cause,
                  }),
                ),
              );
            }),
      { discard: true },
    );
  });

  const startSessionUnlocked: ProviderServiceMethod<"startSession"> = Effect.fn(
    "startSessionUnlocked",
  )(function* (threadId, rawInput) {
    const parsed = yield* decodeInputOrValidationError({
      operation: "ProviderService.startSession",
      schema: ProviderSessionStartInput,
      payload: rawInput,
    });

    const resolvedInstanceId = yield* requireBindingInstanceId(
      "ProviderService.startSession",
      parsed,
    );
    let metricProvider = parsed.provider ?? String(resolvedInstanceId);
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "start-session",
      "provider.instance_id": resolvedInstanceId,
      "provider.thread_id": threadId,
      "provider.runtime_mode": parsed.runtimeMode,
    });
    return yield* Effect.gen(function* () {
      const instanceInfo = yield* registry.getInstanceInfo(resolvedInstanceId);
      const resolvedProvider = instanceInfo.driverKind;
      metricProvider = resolvedProvider;
      if (parsed.provider !== undefined && parsed.provider !== resolvedProvider) {
        return yield* toValidationError(
          "ProviderService.startSession",
          `Provider instance '${resolvedInstanceId}' belongs to driver '${resolvedProvider}', not '${parsed.provider}'.`,
        );
      }
      const input = {
        ...parsed,
        runtimeMode: parsed.runtimeMode,
        threadId,
        provider: resolvedProvider,
      };
      if (!instanceInfo.enabled) {
        return yield* toValidationError(
          "ProviderService.startSession",
          `Provider instance '${resolvedInstanceId}' is disabled in Solla Code settings.`,
        );
      }
      const persistedBinding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      // `undefined` means the caller did not choose, so the durable binding is
      // eligible for reuse. `null` is the explicit fresh-session sentinel: a
      // failed native resume must be able to replace an unusable cursor rather
      // than immediately inheriting it again from this directory.
      const effectiveResumeCursor =
        input.resumeCursor !== undefined
          ? input.resumeCursor
          : persistedBinding?.providerInstanceId === resolvedInstanceId
            ? persistedBinding.resumeCursor
            : undefined;
      const effectiveCwd =
        input.cwd ??
        (persistedBinding?.providerInstanceId === resolvedInstanceId
          ? readPersistedCwd(persistedBinding.runtimePayload)
          : undefined);
      const persistedPendingContextRecovery =
        persistedBinding?.providerInstanceId === resolvedInstanceId
          ? readPendingContextRecovery(persistedBinding.runtimePayload, resolvedInstanceId)
          : undefined;
      const pendingContextRecovery =
        input.resumeCursor === null
          ? yield* persistPendingContextRecovery({
              threadId,
              provider: resolvedProvider,
              providerInstanceId: resolvedInstanceId,
              runtimeMode: input.runtimeMode,
              ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
              ...(input.modelSelection !== undefined
                ? { modelSelection: input.modelSelection }
                : {}),
              sourceMessageId: null,
              ...(persistedPendingContextRecovery !== undefined
                ? { existing: persistedPendingContextRecovery }
                : {}),
            })
          : persistedPendingContextRecovery;
      yield* Effect.annotateCurrentSpan({
        "provider.kind": resolvedProvider,
        "provider.resume_cursor.source":
          input.resumeCursor !== undefined
            ? "request"
            : effectiveResumeCursor !== undefined &&
                persistedBinding?.providerInstanceId === resolvedInstanceId
              ? "persisted"
              : "none",
        "provider.resume_cursor.present":
          effectiveResumeCursor !== undefined && effectiveResumeCursor !== null,
        "provider.cwd.source":
          input.cwd !== undefined
            ? "request"
            : effectiveCwd !== undefined &&
                persistedBinding?.providerInstanceId === resolvedInstanceId
              ? "persisted"
              : "none",
        "provider.cwd.effective": effectiveCwd ?? "",
      });
      const adapter = yield* registry.getByInstance(resolvedInstanceId);
      yield* validateDeployAdmission(threadId, effectiveCwd);
      const ownerChanged =
        persistedBinding !== undefined &&
        (persistedBinding.providerInstanceId !== resolvedInstanceId ||
          persistedBinding.provider !== resolvedProvider);
      // Record the outgoing job while the lifecycle lock still protects
      // the old binding, even if preparing the replacement later fails.
      if (ownerChanged) {
        yield* runtime
          .stopProcesses(threadId)
          .pipe(
            Effect.mapError(() =>
              toValidationError(
                "ProviderService.startSession",
                "Cannot record the outgoing Vibe session stop.",
              ),
            ),
          );
      }
      // Stop the previous provider first. If both are live, listSessions used
      // to treat that as fatal and every thread's turn start died with it.
      yield* stopStaleSessionsForThread({
        threadId,
        currentInstanceId: resolvedInstanceId,
      });
      const effectiveScratchDir = yield* resolveAndProvisionScratchDir(
        threadId,
        effectiveCwd,
        input.scratchDir ?? readPersistedScratchDir(persistedBinding?.runtimePayload),
      );
      yield* prepareMcpSession(threadId, resolvedInstanceId, adapter.capabilities);
      yield* prepareSessionAgentContext(threadId);
      const { resumeCursor: _requestedResumeCursor, ...adapterInput } = input;
      yield* boundAgentRules(effectiveCwd);
      yield* validateDeployAdmission(threadId, effectiveCwd).pipe(
        Effect.onError(() => clearMcpSession(threadId)),
      );
      yield* runtime
        .startProcesses(threadId, effectiveCwd, ownerChanged ? undefined : adapter)
        .pipe(Effect.onError(() => clearMcpSession(threadId)));
      const session = yield* adapter
        .startSession({
          ...adapterInput,
          providerInstanceId: resolvedInstanceId,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(effectiveScratchDir !== undefined ? { scratchDir: effectiveScratchDir } : {}),
          ...(effectiveResumeCursor !== undefined && effectiveResumeCursor !== null
            ? { resumeCursor: effectiveResumeCursor }
            : {}),
        })
        .pipe(
          Effect.ensuring(runtime.finishProcessLaunch(threadId)),
          Effect.tapError((error) =>
            isLocalProviderResumeTimeout(error)
              ? persistPendingContextRecovery({
                  threadId,
                  provider: resolvedProvider,
                  providerInstanceId: resolvedInstanceId,
                  runtimeMode: input.runtimeMode,
                  ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
                  ...(input.modelSelection !== undefined
                    ? { modelSelection: input.modelSelection }
                    : {}),
                  sourceMessageId: null,
                  ...(pendingContextRecovery !== undefined
                    ? { existing: pendingContextRecovery }
                    : {}),
                })
              : Effect.void,
          ),
          explainMissingFolder({ provider: adapter.provider, threadId, cwd: effectiveCwd }),
          Effect.onError(() => clearMcpSession(threadId)),
        );

      if (session.provider !== adapter.provider) {
        yield* clearMcpSession(threadId);
        return yield* toValidationError(
          "ProviderService.startSession",
          `Adapter/provider mismatch: requested '${adapter.provider}', received '${session.provider}'.`,
        );
      }
      const sessionWithInstance = {
        ...session,
        providerInstanceId: resolvedInstanceId,
        ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
      };

      const resumingExistingSession =
        effectiveResumeCursor !== undefined &&
        effectiveResumeCursor !== null &&
        !resumeChangedSessionId(effectiveResumeCursor, session.resumeCursor);
      // `provider_session_runtime` holds one active resume cursor per thread.
      // A fresh unresumed session (including an adapter-internal fallback that
      // returns a different native session ID) starts with an empty model
      // context, so clear the introduced list rather than leaving stale entries
      // that could suppress initialization after a later cross-instance switch.
      const nextSollaIntroducedProviders: ReadonlyArray<string> | undefined =
        !resumingExistingSession
          ? []
          : ownerChanged
            ? persistedBinding.providerInstanceId !== undefined &&
              hasSollaIntroducedProvider(
                persistedBinding.runtimePayload,
                persistedBinding.providerInstanceId,
              )
              ? addSollaIntroducedProvider(persistedBinding.runtimePayload, resolvedInstanceId)
              : []
            : undefined;
      const nextSollaInstructionHashesByProvider: Record<string, string> | undefined =
        !resumingExistingSession
          ? {}
          : ownerChanged
            ? (() => {
                const previousOwnerHash =
                  persistedBinding.providerInstanceId !== undefined
                    ? readSollaInstructionHashForProvider(
                        persistedBinding.runtimePayload,
                        persistedBinding.providerInstanceId,
                      )
                    : undefined;
                return previousOwnerHash !== undefined
                  ? withSollaInstructionHashForProvider(
                      persistedBinding.runtimePayload,
                      resolvedInstanceId,
                      previousOwnerHash,
                    )
                  : {};
              })()
            : undefined;
      const nextSollaGlobalRulesHashesByProvider: Record<string, string> | undefined =
        !resumingExistingSession
          ? {}
          : ownerChanged
            ? persistedBinding.provider === resolvedProvider &&
              persistedBinding.providerInstanceId !== undefined
              ? (() => {
                  const previousGlobalRulesHash = readSollaGlobalRulesHashForProvider(
                    persistedBinding.runtimePayload,
                    persistedBinding.providerInstanceId,
                  );
                  return previousGlobalRulesHash !== undefined
                    ? withSollaGlobalRulesHashForProvider(
                        persistedBinding.runtimePayload,
                        resolvedInstanceId,
                        previousGlobalRulesHash,
                      )
                    : {};
                })()
              : {}
            : undefined;
      const continuingPreviousOwnerSession =
        resumingExistingSession &&
        ownerChanged &&
        persistedBinding.provider === resolvedProvider &&
        persistedBinding.providerInstanceId !== undefined &&
        Equal.equals(effectiveResumeCursor, persistedBinding.resumeCursor);
      const nextSollaKnownToolsByProvider = !resumingExistingSession
        ? withoutSollaKnownToolsForProvider(persistedBinding?.runtimePayload, resolvedInstanceId)
        : continuingPreviousOwnerSession
          ? (() => {
              const previousOwnerTools = readSollaKnownToolsForProvider(
                persistedBinding.runtimePayload,
                persistedBinding.providerInstanceId,
              );
              return previousOwnerTools !== undefined
                ? withSollaKnownToolsForProvider(
                    persistedBinding.runtimePayload,
                    resolvedInstanceId,
                    previousOwnerTools,
                  )
                : withoutSollaKnownToolsForProvider(
                    persistedBinding.runtimePayload,
                    resolvedInstanceId,
                  );
            })()
          : undefined;
      yield* upsertSessionBinding(sessionWithInstance, threadId, {
        ...(effectiveScratchDir !== undefined ? { scratchDir: effectiveScratchDir } : {}),
        modelSelection: input.modelSelection,
        sessionGeneration: NodeCrypto.randomUUID(),
        clearPendingContextRecovery: ownerChanged,
        ...(nextSollaIntroducedProviders !== undefined
          ? { sollaIntroducedProviders: nextSollaIntroducedProviders }
          : {}),
        ...(nextSollaInstructionHashesByProvider !== undefined
          ? { sollaInstructionHashesByProvider: nextSollaInstructionHashesByProvider }
          : {}),
        ...(nextSollaGlobalRulesHashesByProvider !== undefined
          ? { sollaGlobalRulesHashesByProvider: nextSollaGlobalRulesHashesByProvider }
          : {}),
        ...(nextSollaKnownToolsByProvider !== undefined
          ? { sollaKnownToolsByProvider: nextSollaKnownToolsByProvider }
          : {}),
      });
      yield* analytics.record("provider.session.started", {
        provider: sessionWithInstance.provider,
        runtimeMode: input.runtimeMode,
        hasResumeCursor: sessionWithInstance.resumeCursor !== undefined,
        hasCwd: typeof effectiveCwd === "string" && effectiveCwd.trim().length > 0,
        hasModel:
          typeof input.modelSelection?.model === "string" &&
          input.modelSelection.model.trim().length > 0,
      });

      return sessionWithInstance;
    }).pipe(
      withMetrics({
        counter: providerSessionsTotal,
        attributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "start",
          }),
      }),
    );
  });

  const matchingSessionAfterLifecycleRace = Effect.fn("matchingSessionAfterLifecycleRace")(
    function* (threadId: ThreadId, rawInput: ProviderSessionStartInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.startSession",
        schema: ProviderSessionStartInput,
        payload: rawInput,
      });
      const providerInstanceId = yield* requireBindingInstanceId(
        "ProviderService.startSession",
        input,
      );
      const binding = Option.getOrUndefined(yield* directory.getBinding(threadId));
      if (binding?.providerInstanceId !== providerInstanceId) return undefined;

      const adapter = yield* registry.getByInstance(providerInstanceId);
      if (
        binding.provider !== adapter.provider ||
        (input.provider !== undefined && input.provider !== adapter.provider)
      ) {
        return undefined;
      }
      const session = (yield* adapter.listSessions()).find(
        (candidate) => candidate.threadId === threadId,
      );
      if (
        session === undefined ||
        session.status === "closed" ||
        session.status === "error" ||
        session.runtimeMode !== input.runtimeMode
      ) {
        return undefined;
      }

      const effectiveCwd = input.cwd ?? readPersistedCwd(binding.runtimePayload);
      if (session.cwd !== effectiveCwd) return undefined;
      if (
        input.modelSelection !== undefined &&
        !Equal.equals(readPersistedModelSelection(binding.runtimePayload), input.modelSelection)
      ) {
        return undefined;
      }
      if (session.status === "running") {
        return yield* new ProviderAdapterRequestError({
          provider: adapter.provider,
          method: "session/start",
          detail: `A matching replacement session for thread '${threadId}' started a turn while lifecycle work was waiting; retry without restarting it.`,
        });
      }

      const pendingContextRecovery = readPendingContextRecovery(
        binding.runtimePayload,
        providerInstanceId,
      );
      const { pendingContextRecovery: _sessionPendingContextRecovery, ...sessionWithoutPending } =
        session;
      return {
        ...sessionWithoutPending,
        providerInstanceId,
        ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
      };
    },
  );

  const startSession: ProviderServiceMethod<"startSession"> = (threadId, input, options) =>
    withSessionLifecycleLock(
      threadId,
      options?.reuseMatchingSession === true && input.resumeCursor !== null
        ? matchingSessionAfterLifecycleRace(threadId, input).pipe(
            Effect.flatMap((matching) =>
              matching !== undefined
                ? Effect.succeed(matching)
                : startSessionUnlocked(threadId, input),
            ),
          )
        : startSessionUnlocked(threadId, input),
    );

  const stopSession: ProviderServiceMethod<"stopSession"> = Effect.fn("stopSession")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.stopSession",
        schema: ProviderStopSessionInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* withSessionLifecycleLock(
        input.threadId,
        Effect.gen(function* () {
          const routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.stopSession",
            allowRecovery: false,
          });
          if (input.expectedSession !== undefined) {
            const current = (yield* routed.adapter.listSessions()).find(
              (session) => session.threadId === input.threadId,
            );
            if (
              routed.instanceId !== input.expectedSession.providerInstanceId ||
              current?.createdAt !== input.expectedSession.createdAt
            ) {
              yield* Effect.logInfo("provider.session.stale-stop-skipped", {
                threadId: input.threadId,
                providerInstanceId: routed.instanceId,
              });
              return;
            }
          }
          metricProvider = routed.adapter.provider;
          yield* Effect.annotateCurrentSpan({
            "provider.operation": "stop-session",
            "provider.kind": routed.adapter.provider,
            "provider.thread_id": input.threadId,
          });
          yield* runtime
            .stopProcesses(input.threadId)
            .pipe(Effect.catchCause(() => Effect.logWarning("Could not record Vibe process stop")));
          if (routed.isActive) {
            yield* routed.adapter.stopSession(routed.threadId);
          }
          yield* stopStaleSessionsForThread({
            threadId: input.threadId,
            currentInstanceId: routed.instanceId,
          });
          yield* clearMcpSession(input.threadId);
          yield* directory.upsert({
            threadId: input.threadId,
            provider: routed.adapter.provider,
            providerInstanceId: routed.instanceId,
            status: "stopped",
            runtimePayload: {
              activeTurnId: null,
            },
          });
          yield* analytics.record("provider.session.stopped", {
            provider: routed.adapter.provider,
          });
        }).pipe(
          withMetrics({
            counter: providerSessionsTotal,
            outcomeAttributes: () =>
              providerMetricAttributes(metricProvider, {
                operation: "stop",
              }),
          }),
        ),
      );
    },
  );

  const listSessions: ProviderServiceMethod<"listSessions"> = Effect.fn("listSessions")(
    function* (options) {
      const currentAdapters = yield* getAdapterEntries;
      const sessionsByProvider = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
        adapter.listSessions().pipe(
          Effect.map((sessions) =>
            sessions.map((session) => ({
              ...session,
              providerInstanceId: instanceId,
            })),
          ),
        ),
      );
      const activeSessions = sessionsByProvider.flatMap((sessions) => sessions);
      if (options?.includeStale) return activeSessions;
      // Bindings are only merged into sessions that are actually live, so ask
      // the directory about exactly those threads. Listing every persisted
      // thread here used to issue one SELECT per saved thread (thousands of
      // concurrent queries on a long-lived install) on every turn start,
      // interrupt, and checkpoint. A thread whose binding read fails is passed
      // through unmerged, exactly as a thread with no binding is.
      const activeThreadIds = [...new Set(activeSessions.map((session) => session.threadId))];
      const persistedBindings = yield* Effect.forEach(
        activeThreadIds,
        (threadId) =>
          directory
            .getBinding(threadId)
            .pipe(
              Effect.orElseSucceed(() =>
                Option.none<ProviderSessionDirectory.ProviderRuntimeBinding>(),
              ),
            ),
        { concurrency: 8 },
      );
      const bindingsByThreadId = new Map<
        ThreadId,
        ProviderSessionDirectory.ProviderRuntimeBinding
      >();
      for (const bindingOption of persistedBindings) {
        const binding = Option.getOrUndefined(bindingOption);
        if (binding) {
          bindingsByThreadId.set(binding.threadId, binding);
        }
      }

      const sessions: ProviderSession[] = [];
      for (const session of activeSessions) {
        const binding = bindingsByThreadId.get(session.threadId);
        if (!binding) {
          sessions.push(session);
          continue;
        }

        const overrides: {
          resumeCursor?: ProviderSession["resumeCursor"];
          pendingContextRecovery?: ProviderSession["pendingContextRecovery"];
          runtimeMode?: ProviderSession["runtimeMode"];
          providerInstanceId?: ProviderSession["providerInstanceId"];
        } = {};
        overrides.providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.listSessions",
          binding,
        );
        // Leftovers from a provider switch are expected for a moment (and can
        // linger if stop fails). Turn start, checkpointing, and the session
        // reaper all list every session at once, so dying here makes the rest
        // of the app unable to start chats.
        if (
          binding.provider !== session.provider ||
          overrides.providerInstanceId !== session.providerInstanceId
        ) {
          yield* Effect.logWarning("provider.session.list.skipped-stale", {
            threadId: session.threadId,
            activeProvider: session.provider,
            activeInstanceId: session.providerInstanceId,
            boundProvider: binding.provider,
            boundInstanceId: overrides.providerInstanceId,
          });
          continue;
        }
        if (session.resumeCursor === undefined && binding.resumeCursor !== undefined) {
          overrides.resumeCursor = binding.resumeCursor;
        }
        const pendingContextRecovery = readPendingContextRecovery(
          binding.runtimePayload,
          overrides.providerInstanceId,
        );
        if (pendingContextRecovery !== undefined) {
          overrides.pendingContextRecovery = pendingContextRecovery;
        }
        if (binding.runtimeMode !== undefined) {
          overrides.runtimeMode = binding.runtimeMode;
        }
        sessions.push(Object.assign({}, session, overrides));
      }
      return sessions;
    },
  );

  const runStopAll = Effect.fn("runStopAll")(function* () {
    const threadIds = yield* directory.listThreadIds();
    const currentAdapters = yield* getAdapterEntries;
    const activeSessions = yield* Effect.forEach(currentAdapters, ([instanceId, adapter]) =>
      adapter.listSessions().pipe(
        Effect.map((sessions) =>
          sessions.map((session) => ({
            ...session,
            providerInstanceId: instanceId,
          })),
        ),
      ),
    ).pipe(Effect.map((sessionsByAdapter) => sessionsByAdapter.flatMap((sessions) => sessions)));
    // Persist recoverable stop intent for active running deploys BEFORE stopping
    // provider adapters so startup recovery can distinguish intentional host
    // shutdown/restart from explicit cancellation or unknown interruptions.
    yield* Effect.flatMap(nowIso, (stopRecordedAt) =>
      runtime.recordRecoverableStopAllDeploys(stopRecordedAt),
    );
    // Stop provider runtimes before persistence and telemetry work. During an
    // intentional server shutdown their pipes can close while those slower
    // steps are running; without this ordering the adapters misclassify that
    // teardown as a provider stream failure and paint a false red error before
    // startup auto-resume takes over.
    yield* Effect.forEach(currentAdapters, ([, adapter]) => adapter.stopAll(), {
      concurrency: "unbounded",
      discard: true,
    });
    yield* Effect.forEach(activeSessions, (session) =>
      Effect.flatMap(nowIso, (lastRuntimeEventAt) =>
        upsertSessionBinding(session, session.threadId, {
          lastRuntimeEvent: "provider.stopAll",
          lastRuntimeEventAt,
        }),
      ),
    ).pipe(Effect.asVoid);
    yield* McpSessionRegistry.revokeAllActiveMcpCredentials();
    yield* Effect.forEach(McpProviderSession.listMcpProviderSessions(), removeSessionShellBridge, {
      discard: true,
    });
    McpProviderSession.clearAllMcpProviderSessions();
    const bindings = yield* directory.listBindings().pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(bindings, (binding) =>
      Effect.gen(function* () {
        const providerInstanceId = dieOnMissingBindingInstanceId(
          "ProviderService.stopAll",
          binding,
        );
        return yield* directory.upsert({
          threadId: binding.threadId,
          provider: binding.provider,
          providerInstanceId,
          status: "stopped",
          runtimePayload: {
            activeTurnId: null,
            lastRuntimeEvent: "provider.stopAll",
            lastRuntimeEventAt: yield* nowIso,
          },
        });
      }),
    ).pipe(Effect.asVoid);
    yield* analytics.record("provider.sessions.stopped_all", {
      sessionCount: threadIds.length,
    });
    yield* analytics.flush;
  });

  return {
    recoverSessionForThread,
    resolveRoutableSession,
    stopStaleSessionsForThread,
    startSession,
    stopSession,
    listSessions,
    runStopAll,
  };
}

export type ProviderSessionLifecycle = ReturnType<typeof makeProviderSessionLifecycle>;
