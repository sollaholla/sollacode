/**
 * Session recovery, routing, startup, stop, listing, and shutdown lifecycle
 * operations for `ProviderService`.
 *
 * @module providerService/sessionLifecycle
 */
import * as NodeCrypto from "node:crypto";

import {
  ProviderSessionStartInput,
  ProviderStopSessionInput,
  type MessageId,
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
import { ProviderAdapterRequestError } from "../../Errors.ts";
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
  readSollaInstructionHashForProvider,
  readSollaKnownToolsForProvider,
  resumeChangedSessionId,
  toValidationError,
  withoutSollaKnownToolsForProvider,
  withSollaInstructionHashForProvider,
  withSollaKnownToolsForProvider,
  type ProviderServiceMethod,
} from "./bindingHelpers.ts";
import { isSharedBackendHostThreadId } from "../../sharedBackend/hostThreads.ts";
import type { ProviderServiceRuntime } from "./serviceRuntime.ts";

export interface RecoverSessionForThreadInput {
  readonly binding: ProviderSessionDirectory.ProviderRuntimeBinding;
  readonly operation: string;
  readonly sourceMessageId?: MessageId | null | undefined;
}

export function makeProviderSessionLifecycle(runtime: ProviderServiceRuntime) {
  const {
    analytics,
    registry,
    directory,
    sharedBackendPoolManager,
    resolveSharedBackendRoute,
    nowIso,
    withSessionLifecycleLock,
    removeSessionShellBridge,
    boundAgentRules,
    validateDeployAdmission,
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
      const persistedModelSelection = readPersistedModelSelection(input.binding.runtimePayload);
      if (!hasResumeCursor && persistedCwd === undefined) {
        return yield* toValidationError(
          input.operation,
          `Cannot recover thread '${input.binding.threadId}' because no provider resume state is persisted.`,
        );
      }

      const startRecoveredSession = Effect.fn("startRecoveredSession")(function* (
        resumeCursor: unknown | undefined,
      ) {
        // A failed resume revokes its credential. The fresh fallback is a new
        // process and must receive a new credential before it is spawned.
        yield* validateDeployAdmission(input.binding.threadId, persistedCwd);
        yield* prepareMcpSession(input.binding.threadId, bindingInstanceId);
        yield* prepareSessionAgentContext(input.binding.threadId);
        yield* boundAgentRules(persistedCwd);
        return yield* validateDeployAdmission(input.binding.threadId, persistedCwd).pipe(
          Effect.andThen(runtime.startProcesses(input.binding.threadId, persistedCwd, adapter)),
          Effect.andThen(() =>
            adapter.startSession({
              threadId: input.binding.threadId,
              provider: input.binding.provider,
              providerInstanceId: bindingInstanceId,
              ...(persistedCwd ? { cwd: persistedCwd } : {}),
              ...(persistedModelSelection ? { modelSelection: persistedModelSelection } : {}),
              ...(resumeCursor !== undefined && resumeCursor !== null ? { resumeCursor } : {}),
              runtimeMode: input.binding.runtimeMode ?? "full-access",
            }),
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
                  ...(persistedModelSelection !== undefined
                    ? { modelSelection: persistedModelSelection }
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
        sessionGeneration: NodeCrypto.randomUUID(),
        ...(effectiveStartedFreshSession
          ? {
              sollaIntroducedProviders: [],
              sollaInstructionHashesByProvider: {},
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

      // Shared Backend routing: when `chatMode === "shared-backend"`, the
      // provider supports Shared Backend, and the thread passes
      // `SharedBackendEligibilityPolicy`, bind it to a virtual shared session
      // (with `resumeCursor: null` and per-thread `cwd = workingDirectory`).
      // In Standard mode or for isolated/unsupported threads, this stays
      // transparently on the existing dedicated-session path.
      const sharedRoute = yield* resolveSharedBackendRoute({
        threadId,
        instanceId: resolvedInstanceId,
        driverKind: resolvedProvider,
        runtimeMode: input.runtimeMode,
        modelSelection: input.modelSelection,
        cwd: effectiveCwd,
      });
      if (sharedRoute?.decision.eligible && sharedBackendPoolManager !== undefined) {
        yield* stopStaleSessionsForThread({
          threadId,
          currentInstanceId: resolvedInstanceId,
        });
        const hadDedicatedOnCurrent = yield* adapter.hasSession(threadId);
        if (hadDedicatedOnCurrent) {
          yield* adapter.stopSession(threadId).pipe(Effect.ignore);
        }
        yield* clearMcpSession(threadId);
        const virtualSession = yield* sharedBackendPoolManager.registerVirtualSession(
          sharedRoute.routingInput,
        );
        yield* directory.upsert({
          threadId,
          provider: resolvedProvider,
          providerInstanceId: resolvedInstanceId,
          runtimeMode: input.runtimeMode,
          status: "running",
          // Never persist a shared pool's native session ID as resumeCursor.
          resumeCursor: null,
          runtimePayload: {
            cwd: virtualSession.cwd ?? null,
            model: virtualSession.model ?? null,
            modelSelection: sharedRoute.effectiveModelSelection,
            activeTurnId: null,
            lastError: null,
            sessionGeneration: NodeCrypto.randomUUID(),
            sharedBackend: true,
          },
        });
        return virtualSession;
      } else if (
        sharedBackendPoolManager !== undefined &&
        (yield* sharedBackendPoolManager.hasThread(threadId)) &&
        // A pooled turn still working keeps its registration; its sends wait
        // for it (see sendTurn), and Stop ends it through interruptTurn.
        !(yield* sharedBackendPoolManager.hasActiveOrQueuedTurn(threadId))
      ) {
        // Switching back to Standard mode or an isolated surface: detach this
        // thread's virtual shared-backend registration without disrupting sibling
        // threads, then proceed on the clean dedicated-session path.
        yield* sharedBackendPoolManager.stopThread(threadId);
      }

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
      yield* prepareMcpSession(threadId, resolvedInstanceId);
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
        modelSelection: input.modelSelection,
        sessionGeneration: NodeCrypto.randomUUID(),
        clearPendingContextRecovery: ownerChanged,
        ...(nextSollaIntroducedProviders !== undefined
          ? { sollaIntroducedProviders: nextSollaIntroducedProviders }
          : {}),
        ...(nextSollaInstructionHashesByProvider !== undefined
          ? { sollaInstructionHashesByProvider: nextSollaInstructionHashesByProvider }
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
          if (
            sharedBackendPoolManager !== undefined &&
            (yield* sharedBackendPoolManager.hasThread(input.threadId))
          ) {
            const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
            yield* sharedBackendPoolManager.stopThread(input.threadId);
            if (binding?.providerInstanceId !== undefined) {
              metricProvider = binding.provider;
              yield* directory.upsert({
                threadId: input.threadId,
                provider: binding.provider,
                providerInstanceId: binding.providerInstanceId,
                status: "stopped",
                runtimePayload: {
                  activeTurnId: null,
                },
              });
              yield* analytics.record("provider.session.stopped", {
                provider: binding.provider,
              });
            }
            return;
          }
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
      // A Shared Backend pool's hidden host thread is not a chat; its pooled
      // chats are listed through their virtual sessions below.
      const activeDedicatedSessions = sessionsByProvider
        .flatMap((sessions) => sessions)
        .filter((session) => !isSharedBackendHostThreadId(session.threadId));
      const sharedVirtualSessions =
        sharedBackendPoolManager !== undefined
          ? yield* sharedBackendPoolManager.listVirtualSessions()
          : [];
      // A chat that moved onto a pool can keep an idle dedicated session from
      // an earlier turn. The pool's running turn is the chat's real state, so
      // it wins over that idle session; listing the idle one hid the running
      // turn and let the next send stop it.
      const pooledRunningThreadIds = new Set(
        sharedVirtualSessions
          .filter((session) => session.status === "running")
          .map((session) => session.threadId),
      );
      const visibleDedicatedSessions = activeDedicatedSessions.filter(
        (session) => session.status === "running" || !pooledRunningThreadIds.has(session.threadId),
      );
      const dedicatedThreadIds = new Set(
        visibleDedicatedSessions.map((session) => session.threadId),
      );
      const activeSessions = [
        ...visibleDedicatedSessions,
        ...sharedVirtualSessions.filter((session) => !dedicatedThreadIds.has(session.threadId)),
      ];
      if (options?.includeStale) return activeSessions;
      const persistedBindings = yield* directory.listThreadIds().pipe(
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              directory
                .getBinding(threadId)
                .pipe(
                  Effect.orElseSucceed(() =>
                    Option.none<ProviderSessionDirectory.ProviderRuntimeBinding>(),
                  ),
                ),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.orElseSucceed(
          () => [] as Array<Option.Option<ProviderSessionDirectory.ProviderRuntimeBinding>>,
        ),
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
    ).pipe(
      Effect.map((sessionsByAdapter) =>
        sessionsByAdapter
          .flatMap((sessions) => sessions)
          .filter((session) => !isSharedBackendHostThreadId(session.threadId)),
      ),
    );
    // Stop provider runtimes before persistence and telemetry work. During an
    // intentional server shutdown their pipes can close while those slower
    // steps are running; without this ordering the adapters misclassify that
    // teardown as a provider stream failure and paint a false red error before
    // startup auto-resume takes over.
    // Pools first: their hosts run on adapter sessions, and a pool that saw
    // its host die under adapter.stopAll would try to restart it.
    if (sharedBackendPoolManager !== undefined) {
      yield* sharedBackendPoolManager.stopAll.pipe(Effect.ignore);
    }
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
