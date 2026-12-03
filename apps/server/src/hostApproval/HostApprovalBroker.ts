import {
  HOST_APPROVAL_DEFAULT_TTL_MS,
  HostApprovalDisabledError,
  HostApprovalInvalidResponseError,
  HostApprovalNotFoundError,
  type HostApprovalCancelInput,
  type HostApprovalError,
  type HostApprovalKind,
  type HostApprovalPrompt,
  type HostApprovalRequestId,
  type HostApprovalRequestInput,
  type HostApprovalResolution,
  type HostApprovalRespondInput,
  type HostApprovalSnapshot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerSettings from "../serverSettings.ts";

interface PendingHostApproval {
  readonly prompt: HostApprovalPrompt;
  readonly deferred: Deferred.Deferred<HostApprovalResolution>;
  readonly inInbox?: true;
  /** The host cancels this request itself when its native dialog closes. */
  readonly deferWhileOpen?: true;
}

type PendingMap = ReadonlyMap<string, PendingHostApproval>;

type RegisterModifyOutcome =
  | { readonly _tag: "Duplicate" }
  | {
      readonly _tag: "Added";
      readonly evicted: ReadonlyArray<PendingHostApproval>;
    };

type RespondModifyOutcome =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Invalid"; readonly detail: string }
  | { readonly _tag: "MovedToInbox" }
  | {
      readonly _tag: "Resolved";
      readonly entry: PendingHostApproval;
    };

const MAX_PENDING_HOST_APPROVALS = 16;

function isKindEnabled(
  kind: HostApprovalKind,
  settings: {
    readonly remoteElevationApproval: boolean;
    readonly passkeyApprovalRequired: boolean;
  },
): boolean {
  return kind === "passkey-verification"
    ? settings.passkeyApprovalRequired
    : settings.remoteElevationApproval;
}

function validateResponseForPrompt(
  prompt: HostApprovalPrompt,
  input: HostApprovalRespondInput,
): string | null {
  if (input.nativeChoice !== undefined) {
    if (input.decision !== "approve" || input.secret || input.action || input.keychainPreference) {
      return "Pressing a dialog button cannot be combined with other answers.";
    }
    return prompt.nativeChoices?.includes(input.nativeChoice) === true
      ? null
      : "That button is not on this dialog.";
  }
  if (prompt.macosPrivacyPrompt && input.decision === "approve") {
    return "Choose Allow or Don’t Allow in the macOS privacy dialog.";
  }
  if (input.keychainPreference) {
    if (prompt.kind !== "macos-keychain") {
      return "Timed options are available for macOS login keychain prompts only.";
    }
    if (input.keychainPreference.mode === "dismiss") {
      return input.decision === "deny" && !input.secret && !input.action
        ? null
        : "A timed dismissal cannot include an approval or password.";
    }
    if (input.decision !== "approve" || input.action !== "unlock-keychain" || !input.secret) {
      return "Enter your macOS login password before enabling automatic keychain unlock.";
    }
  }
  if (input.decision === "deny") return null;

  if (prompt.inputMode === "local-only") {
    if (input.action === "unlock-keychain" && prompt.canUnlockKeychainFallback === true) {
      if (!input.secret || input.secret.length === 0) {
        return "Enter your macOS login password to unlock the login keychain.";
      }
      return null;
    }
    return "This prompt cannot be approved remotely and must be answered on the host computer.";
  }

  if (prompt.inputMode === "password" && (!input.secret || input.secret.length === 0)) {
    return "Enter a password before approving this prompt.";
  }

  if (prompt.inputMode === "pin" && (!input.secret || input.secret.length === 0)) {
    return "Enter a PIN before approving this prompt.";
  }

  return null;
}

/**
 * Dismissing the card for a native dialog that only a person at the host can
 * answer hides the card, not the dialog, which is still waiting. Keep it in
 * Pending approvals until the host reports the dialog closed, so it can be
 * found again. A second Dismiss from Pending approvals clears it for good.
 */
function dismissKeepsPromptPending(
  entry: PendingHostApproval,
  input: HostApprovalRespondInput,
): boolean {
  return (
    entry.deferWhileOpen === true &&
    entry.inInbox !== true &&
    entry.prompt.inputMode === "local-only" &&
    input.decision === "deny" &&
    input.keychainPreference === undefined
  );
}

export class HostApprovalBroker extends Context.Service<
  HostApprovalBroker,
  {
    readonly subscribe: Stream.Stream<HostApprovalSnapshot>;
    readonly request: (
      input: HostApprovalRequestInput,
    ) => Effect.Effect<HostApprovalResolution, HostApprovalError>;
    readonly respond: (input: HostApprovalRespondInput) => Effect.Effect<void, HostApprovalError>;
    readonly cancel: (input: HostApprovalCancelInput) => Effect.Effect<void>;
    readonly currentSnapshot: Effect.Effect<HostApprovalSnapshot>;
  }
>()("t3/hostApproval/HostApprovalBroker") {}

export const make = Effect.gen(function* HostApprovalBrokerMake() {
  const crypto = yield* Crypto.Crypto;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const pendingRef = yield* SynchronizedRef.make<ReadonlyMap<string, PendingHostApproval>>(
    new Map(),
  );
  const changes = yield* PubSub.unbounded<HostApprovalSnapshot>();

  const snapshotOf = (entries: PendingMap): HostApprovalSnapshot => {
    const prompts: HostApprovalPrompt[] = [];
    const deferredPrompts: HostApprovalPrompt[] = [];
    for (const entry of entries.values()) {
      (entry.inInbox ? deferredPrompts : prompts).push(entry.prompt);
    }
    const byCreatedAt = (left: HostApprovalPrompt, right: HostApprovalPrompt) =>
      left.createdAt.localeCompare(right.createdAt);
    prompts.sort(byCreatedAt);
    deferredPrompts.sort(byCreatedAt);
    return deferredPrompts.length ? { prompts, deferredPrompts } : { prompts };
  };

  const publishSnapshot = Effect.fn("HostApprovalBroker.publishSnapshot")(function* () {
    const entries = yield* SynchronizedRef.get(pendingRef);
    yield* PubSub.publish(changes, snapshotOf(entries));
  });

  const removeAndResolve = Effect.fn("HostApprovalBroker.removeAndResolve")(function* (
    requestId: HostApprovalRequestId,
    resolution: HostApprovalResolution,
    expected?: Deferred.Deferred<HostApprovalResolution>,
  ) {
    const removed = yield* SynchronizedRef.modify(pendingRef, (current) => {
      const entry = current.get(requestId);
      if (!entry || (expected && entry.deferred !== expected)) return [null, current] as const;
      const next = new Map(current);
      next.delete(requestId);
      return [entry, next] as const;
    });
    if (!removed) return false;
    yield* publishSnapshot();
    yield* Deferred.succeed(removed.deferred, resolution);
    return true;
  });

  const moveToInbox = Effect.fn("HostApprovalBroker.moveToInbox")(function* (
    requestId: HostApprovalRequestId,
    expected: Deferred.Deferred<HostApprovalResolution>,
  ) {
    const moved = yield* SynchronizedRef.modify(pendingRef, (current) => {
      const entry = current.get(requestId);
      if (!entry || entry.deferred !== expected) return [false, current] as const;
      const next = new Map(current);
      next.set(requestId, { ...entry, inInbox: true });
      return [true, next] as const;
    });
    if (moved) yield* publishSnapshot();
  });

  const cancelDisabledKinds = Effect.fn("HostApprovalBroker.cancelDisabledKinds")(
    function* (settings: {
      readonly remoteElevationApproval: boolean;
      readonly passkeyApprovalRequired: boolean;
    }) {
      const toCancel = yield* SynchronizedRef.modify(pendingRef, (current) => {
        const toCancel: PendingHostApproval[] = [];
        let next: Map<string, PendingHostApproval> | null = null;
        for (const [id, entry] of current) {
          if (isKindEnabled(entry.prompt.kind, settings)) continue;
          next ??= new Map(current);
          next.delete(id);
          toCancel.push(entry);
        }
        return [toCancel, next ?? current] as const;
      });
      if (toCancel.length === 0) return;
      yield* publishSnapshot();
      yield* Effect.forEach(
        toCancel,
        (entry) =>
          Deferred.succeed(entry.deferred, {
            requestId: entry.prompt.requestId,
            decision: "cancelled",
          }),
        { discard: true },
      );
    },
  );

  // Turning a setting off immediately retires any waiting prompts of that kind.
  yield* Effect.forkScoped(
    Effect.scoped(
      Effect.gen(function* () {
        const settingsStream = yield* serverSettings.subscribeChanges;
        yield* Stream.runForEach(settingsStream, (settings) => cancelDisabledKinds(settings));
      }),
    ).pipe(Effect.ignore),
  );

  const currentSnapshot: HostApprovalBroker["Service"]["currentSnapshot"] = SynchronizedRef.get(
    pendingRef,
  ).pipe(Effect.map(snapshotOf));

  const subscribe: HostApprovalBroker["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(changes);
      const initial = yield* currentSnapshot;
      return Stream.concat(Stream.make(initial), Stream.fromSubscription(subscription));
    }),
  );

  const request: HostApprovalBroker["Service"]["request"] = Effect.fn("HostApprovalBroker.request")(
    function* (input) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => ({
          remoteElevationApproval: false,
          passkeyApprovalRequired: false,
        })),
      );
      if (!isKindEnabled(input.kind, settings)) {
        return yield* new HostApprovalDisabledError({ kind: input.kind });
      }

      const deferWhileOpen =
        input.deferWhileOpen &&
        (input.kind === "macos-os-auth" ||
          input.kind === "macos-keychain" ||
          input.kind === "windows-uac");
      const ttlMs = input.ttlMs ?? HOST_APPROVAL_DEFAULT_TTL_MS;
      const now = yield* DateTime.now;
      const createdAt = DateTime.formatIso(now);
      const expiresAt = DateTime.formatIso(DateTime.addDuration(now, Duration.millis(ttlMs)));
      const requestId =
        input.requestId ??
        ((yield* crypto.randomUUIDv4.pipe(Effect.orDie)) as HostApprovalRequestId);
      const deferred = yield* Deferred.make<HostApprovalResolution>();

      const prompt: HostApprovalPrompt = {
        requestId,
        kind: input.kind,
        inputMode: input.inputMode,
        title: input.title,
        message: input.message,
        ...(input.appName !== undefined ? { appName: input.appName } : {}),
        ...(input.publisher !== undefined ? { publisher: input.publisher } : {}),
        ...(input.commandLine !== undefined ? { commandLine: input.commandLine } : {}),
        ...(input.promptImageBase64 !== undefined
          ? { promptImageBase64: input.promptImageBase64 }
          : {}),
        ...(input.promptImageMimeType !== undefined
          ? { promptImageMimeType: input.promptImageMimeType }
          : {}),
        ...(input.canUnlockKeychainFallback !== undefined
          ? { canUnlockKeychainFallback: input.canUnlockKeychainFallback }
          : {}),
        ...(input.macosPrivacyPrompt ? { macosPrivacyPrompt: true as const } : {}),
        ...(input.nativeChoices !== undefined ? { nativeChoices: input.nativeChoices } : {}),
        createdAt,
        expiresAt,
      };

      const registered = yield* SynchronizedRef.modify(
        pendingRef,
        (current): readonly [RegisterModifyOutcome, PendingMap] => {
          if (current.has(requestId)) {
            return [{ _tag: "Duplicate" }, current];
          }
          const next = new Map(current);
          // Bound pending queue size by expiring the oldest request if flooded.
          const evicted: PendingHostApproval[] = [];
          while (next.size >= MAX_PENDING_HOST_APPROVALS) {
            const oldestKey = next.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = next.get(oldestKey);
            next.delete(oldestKey);
            if (oldest) evicted.push(oldest);
          }
          next.set(requestId, {
            prompt,
            deferred,
            ...(deferWhileOpen ? { deferWhileOpen: true as const } : {}),
          });
          return [{ _tag: "Added", evicted }, next];
        },
      );

      if (registered._tag === "Duplicate") {
        return yield* new HostApprovalInvalidResponseError({
          detail: "An approval prompt with this request id is already pending.",
        });
      }

      for (const stale of registered.evicted) {
        yield* Deferred.succeed(stale.deferred, {
          requestId: stale.prompt.requestId,
          decision: "cancelled",
        });
      }
      yield* publishSnapshot();

      const expiryFiber = yield* Effect.forkChild(
        Effect.sleep(Duration.millis(ttlMs)).pipe(
          Effect.andThen(
            deferWhileOpen
              ? moveToInbox(requestId, deferred)
              : removeAndResolve(requestId, { requestId, decision: "expired" }, deferred).pipe(
                  Effect.asVoid,
                ),
          ),
        ),
      );

      return yield* Deferred.await(deferred).pipe(
        Effect.ensuring(Fiber.interrupt(expiryFiber)),
        Effect.onInterrupt(() =>
          removeAndResolve(requestId, { requestId, decision: "cancelled" }, deferred).pipe(
            Effect.asVoid,
          ),
        ),
      );
    },
  );

  const respond: HostApprovalBroker["Service"]["respond"] = Effect.fn("HostApprovalBroker.respond")(
    function* (input) {
      const outcome = yield* SynchronizedRef.modify(
        pendingRef,
        (current): readonly [RespondModifyOutcome, PendingMap] => {
          const entry = current.get(input.requestId);
          if (
            !entry ||
            (input.createdAt !== undefined && input.createdAt !== entry.prompt.createdAt)
          ) {
            return [{ _tag: "NotFound" }, current];
          }
          const validationError = validateResponseForPrompt(entry.prompt, input);
          if (validationError !== null) {
            return [{ _tag: "Invalid", detail: validationError }, current];
          }
          const next = new Map(current);
          if (dismissKeepsPromptPending(entry, input)) {
            next.set(input.requestId, { ...entry, inInbox: true });
            return [{ _tag: "MovedToInbox" }, next];
          }
          next.delete(input.requestId);
          return [{ _tag: "Resolved", entry }, next];
        },
      );

      switch (outcome._tag) {
        case "NotFound":
          return yield* new HostApprovalNotFoundError({ requestId: input.requestId });
        case "Invalid":
          return yield* new HostApprovalInvalidResponseError({ detail: outcome.detail });
        case "MovedToInbox":
          yield* publishSnapshot();
          return;
        case "Resolved": {
          yield* publishSnapshot();
          const resolution: HostApprovalResolution = {
            requestId: input.requestId,
            decision: input.decision,
            ...(input.decision === "approve" && input.secret !== undefined
              ? { secret: input.secret }
              : {}),
            ...(input.action !== undefined ? { action: input.action } : {}),
            ...(input.keychainPreference ? { keychainPreference: input.keychainPreference } : {}),
            ...(input.nativeChoice !== undefined ? { nativeChoice: input.nativeChoice } : {}),
          };
          yield* Deferred.succeed(outcome.entry.deferred, resolution);
        }
      }
    },
  );

  const cancel: HostApprovalBroker["Service"]["cancel"] = Effect.fn("HostApprovalBroker.cancel")(
    function* (input) {
      yield* removeAndResolve(input.requestId, {
        requestId: input.requestId,
        decision: "cancelled",
      }).pipe(Effect.asVoid);
    },
  );

  return HostApprovalBroker.of({
    subscribe,
    request,
    respond,
    cancel,
    currentSnapshot,
  });
}).pipe(Effect.withSpan("HostApprovalBroker.make"));

export const layer = Layer.effect(HostApprovalBroker, make);
