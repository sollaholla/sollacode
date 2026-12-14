// @effect-diagnostics nodeBuiltinImport:off - Run directories and receipts live on the host filesystem.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ThreadId } from "@t3tools/contracts";

import { ServerConfig } from "../../config.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import {
  type VerificationProject,
  commandHash,
  loadVerificationConfig,
  insideCheckout,
  projectFor,
  stateOverlaps,
} from "./config.ts";
import {
  type ReceiptStore,
  type VerificationReceipt,
  interruptStaleRuns,
  listReceipts,
  openReceiptStore,
  pruneReceipts,
  readArtifact,
  readReceipt,
  receiptProves,
  saveReceipt,
} from "./receipts.ts";
import { isWindows } from "./files.ts";
import { removeRunFolder } from "./removal.ts";
import { receiptKey, runVerification, startingReceipt } from "./runner.ts";
import { changedPaths, resolveCommit } from "./snapshot.ts";
import { newReceiptId } from "./receipts.ts";

export class VibeVerificationError extends Data.TaggedError("VibeVerificationError")<{
  readonly detail: string;
}> {}

const MAX_ARTIFACT_TEXT = 64 * 1024;
const MAX_CHANGED_PATHS = 500;

export interface VerificationCommandView {
  readonly id: string;
  readonly required: boolean;
  readonly unsupported?: string;
  readonly snapshot: { readonly kind: "full" | "partial"; readonly roots: ReadonlyArray<string> };
  readonly commandHash: string;
  /** The newest receipt for this commit under the current definition. */
  readonly receipt?: ReceiptSummary;
  /** Changes since the newest commit this command passed at, when that is not this one. */
  readonly changedSincePassed?: {
    readonly commit: string;
    readonly receiptId: string;
    readonly paths: ReadonlyArray<string>;
    readonly truncated: boolean;
  };
}

export interface ReceiptSummary {
  readonly receiptId: string;
  readonly status: VerificationReceipt["status"];
  readonly reason?: string;
  readonly provesCommit: boolean;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface VerificationListing {
  readonly enabled: boolean;
  readonly reason?: string;
  readonly commit?: string;
  /** The reviewed commit's root tree, read from its verified commit object. */
  readonly tree?: string;
  readonly commands: ReadonlyArray<VerificationCommandView>;
}

export interface RunnerGate {
  /** Receipt ids that prove their command passed at the reviewed commit. */
  readonly provenReceipts: ReadonlySet<string>;
  /** Required commands without such a receipt. */
  readonly blockers: ReadonlyArray<string>;
  /**
   * Whether this host can produce new receipts for the repository: the owner
   * configured runner commands for it and the host can contain every process
   * a command starts. Absent means no runner path.
   */
  readonly available?: boolean;
}

export interface VibeVerificationShape {
  readonly list: (threadId: ThreadId) => Effect.Effect<VerificationListing, VibeVerificationError>;
  readonly get: (
    threadId: ThreadId,
    receiptId: string,
  ) => Effect.Effect<
    {
      readonly receipt: VerificationReceipt;
      readonly provesCommit: boolean;
      readonly artifacts: ReadonlyArray<{ readonly name: string; readonly text?: string }>;
    },
    VibeVerificationError
  >;
  readonly run: (
    threadId: ThreadId,
    commandId: string,
  ) => Effect.Effect<
    { readonly receipt: ReceiptSummary; readonly reused: boolean },
    VibeVerificationError
  >;
  readonly gate: (input: {
    readonly repositoryRoot: string | null | undefined;
    /** The item's checkout; runner state inside it is never trusted. */
    readonly worktreePath?: string | null | undefined;
    readonly commit: string | null | undefined;
  }) => Effect.Effect<RunnerGate>;
}

export class VibeVerification extends Context.Service<VibeVerification, VibeVerificationShape>()(
  "t3/vibe/verification/VibeVerification",
) {}

const fail = (detail: string) => new VibeVerificationError({ detail });

/** Whether a receipt proves its own commit under the command's current definition. */
const provesOwnCommit = async (
  store: ReceiptStore,
  receipt: VerificationReceipt,
  project: VerificationProject,
) => {
  const command = project.commands.find((entry) => entry.id === receipt.commandId);
  return (
    command !== undefined &&
    (await receiptProves(store, receipt, {
      commit: receipt.commit,
      commandHash: commandHash(project, command),
    }))
  );
};

const summary = async (
  store: ReceiptStore,
  receipt: VerificationReceipt,
  project: VerificationProject,
): Promise<ReceiptSummary> => ({
  receiptId: receipt.receiptId,
  status: receipt.status,
  ...(receipt.reason ? { reason: receipt.reason } : {}),
  provesCommit: await provesOwnCommit(store, receipt, project),
  startedAt: receipt.startedAt,
  ...(receipt.finishedAt ? { finishedAt: receipt.finishedAt } : {}),
});

/** The first element that satisfies an async predicate, checked in order. */
const findAsync = async <A>(items: ReadonlyArray<A>, test: (item: A) => Promise<boolean>) => {
  for (const item of items) if (await test(item)) return item;
  return undefined;
};

/** Runs waiting or running at once; more are refused until some finish. */
export const MAX_QUEUED_RUNS = 8;

export interface VerificationOptions {
  readonly runner?: typeof runVerification;
  /** Tests only: called once a run has settled and released its command. */
  readonly onSettled?: (receiptId: string) => void;
  /** Tests only: whether the host can contain runs. Defaults to the runner's own rule. */
  readonly containedHost?: boolean;
}

export const makeWith = (options: VerificationOptions = {}) =>
  Effect.gen(function* () {
    const runner = options.runner ?? runVerification;
    // Mirrors the runner's refusal: only Windows can contain every process a command starts.
    const containedHost = options.containedHost ?? isWindows;
    const vibeStore = yield* VibeStore;
    const { stateDir } = yield* ServerConfig;
    const runsDirectory = NodePath.join(stateDir, "vibe-verification", "runs");
    const now = () => DateTime.formatIso(DateTime.nowUnsafe());

    const store = openReceiptStore(stateDir);
    if (store) {
      const receipts = store;
      // Best effort: a store problem shows up on use, never as a failed server start.
      yield* Effect.promise(async () => {
        await interruptStaleRuns(receipts, now()).catch(() => undefined);
        await pruneReceipts(receipts).catch(() => undefined);
        await removeRunFolder(runsDirectory);
      });
    }
    // One reservation per command and commit, held from the moment a run is
    // accepted until it has finished and cleaned up. Only its own run releases it.
    const inFlight = new Map<string, string>();
    const release = (key: string, receiptId: string) => {
      if (inFlight.get(key) === receiptId) inFlight.delete(key);
    };

    // Runs go one at a time through a promise chain that settles only when a
    // run has really finished, so ownership and the next run wait for its
    // processes and cleanup, never just for an interrupted fiber.
    const controllers = new Set<AbortController>();
    let chain: Promise<void> = Promise.resolve();
    const enqueue = (request: Parameters<typeof runVerification>[0] & { receiptId: string }) => {
      const controller = new AbortController();
      controllers.add(controller);
      chain = chain
        .then(() => runner({ ...request, signal: controller.signal }))
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          controllers.delete(controller);
          release(request.key, request.receiptId);
          options.onSettled?.(request.receiptId);
        })
        // Retention is enforced after every settled run, never during one.
        .then(() => pruneReceipts(request.store))
        .catch(() => undefined);
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        for (const controller of controllers) controller.abort();
        return chain;
      }).pipe(Effect.timeout("30 seconds"), Effect.ignore),
    );

    /** Receipt-store work for a reviewer's request; a failure is reported, never a defect. */
    const io = <A>(work: () => Promise<A>) =>
      Effect.tryPromise({
        try: work,
        catch: () => fail("The runner's receipts could not be read or written."),
      });

    /** The reviewer's own review, item, repository and exact commit. Nothing comes from the caller. */
    const scopeFor = Effect.fn("VibeVerification.scopeFor")(function* (threadId: ThreadId) {
      const review = yield* vibeStore.getReviewByThread(threadId).pipe(
        Effect.mapError(() => fail("Could not read this chat's review.")),
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => fail("This chat is not reviewing a Vibe item.")),
      );
      const item = yield* vibeStore.getItem(review.itemId).pipe(
        Effect.mapError(() => fail("Could not read the reviewed item.")),
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => fail("The reviewed item no longer exists.")),
      );
      return { review, item };
    });

    /**
     * `off` means no owner file or no entry for this repository: the runner is
     * not in use. `broken` means the owner turned it on but it cannot be
     * trusted right now, which must never quietly drop a required check.
     */
    type Setup =
      | { readonly reason: string; readonly broken: boolean }
      | { readonly project: VerificationProject; readonly store: ReceiptStore };
    const configured = (
      repositoryRoot: string | null | undefined,
      worktreePath?: string | null,
    ): Setup => {
      // Everything in a state folder inside the reviewed checkout could be the
      // repository's own files, including whether an owner file exists at all,
      // so that layout blocks approvals instead of guessing.
      for (const checkout of [repositoryRoot, worktreePath])
        if (checkout && NodeFS.existsSync(checkout) && stateOverlaps(stateDir, checkout))
          return {
            reason:
              "Solla's state folder is inside this repository or its checkout, so runner settings and receipts cannot be trusted. Move the state folder outside it.",
            broken: true,
          };
      const loaded = loadVerificationConfig(stateDir);
      if (loaded.status === "absent")
        return { reason: "The owner has not enabled the verification runner.", broken: false };
      if (loaded.status === "invalid")
        return {
          reason: `The owner's runner configuration is invalid: ${loaded.reason}.`,
          broken: true,
        };
      if (!store) return { reason: "The receipt store cannot be proven private.", broken: true };
      const receipts: ReceiptStore = store;
      const project = repositoryRoot ? projectFor(loaded.config, repositoryRoot) : undefined;
      // Git and Codex run on the host before any sandbox exists, and Windows
      // loads DLLs from beside a program: neither may live in a checkout.
      if (project && project !== "unresolved")
        for (const tool of [project.git.path, project.codex.path])
          for (const checkout of [repositoryRoot, worktreePath])
            if (
              checkout &&
              NodeFS.existsSync(checkout) &&
              NodeFS.existsSync(NodePath.dirname(tool)) &&
              insideCheckout(NodePath.dirname(tool), checkout)
            )
              return {
                reason:
                  "The pinned git or Codex is installed inside this repository or its checkout. Install it outside.",
                broken: true,
              };
      if (project === "unresolved")
        return {
          reason:
            "The owner configured this repository, but its path cannot be resolved right now.",
          broken: true,
        };
      return project
        ? { project, store: receipts }
        : { reason: "No runner commands are configured for this repository.", broken: false };
    };

    const list: VibeVerificationShape["list"] = (threadId) =>
      Effect.gen(function* () {
        const { review, item } = yield* scopeFor(threadId);
        const setup = configured(item.repositoryRoot, item.worktreePath);
        if (!("project" in setup)) return { enabled: false, reason: setup.reason, commands: [] };
        const { project } = setup;
        const commit = review.reviewedCommit;
        // The tree comes from the verified commit object; runs never read a working tree.
        const tree = commit
          ? yield* Effect.promise(() =>
              resolveCommit(project, commit).then(
                (identity) => identity.tree,
                () => undefined,
              ),
            )
          : undefined;
        const receipts = (yield* io(() => listReceipts(setup.store))).filter(
          (receipt) => receipt.repositoryRoot === project.repositoryRoot,
        );
        const commands: VerificationCommandView[] = [];
        for (const command of project.commands) {
          const hash = commandHash(project, command);
          const mine = receipts.filter((r) => r.commandId === command.id && r.commandHash === hash);
          const current = commit ? mine.find((r) => r.commit === commit) : undefined;
          const lastPassed = yield* io(() =>
            findAsync(
              mine.filter((r) => r.commit !== commit),
              (r) => receiptProves(setup.store, r, { commit: r.commit, commandHash: hash }),
            ),
          );
          const changes =
            commit && lastPassed
              ? yield* io(() => changedPaths(project, lastPassed.commit, commit, MAX_CHANGED_PATHS))
              : undefined;
          commands.push({
            id: command.id,
            required: command.required === true,
            ...(command.unsupported ? { unsupported: command.unsupported } : {}),
            snapshot: command.includeRoots
              ? { kind: "partial", roots: command.includeRoots }
              : { kind: "full", roots: [] },
            commandHash: hash,
            ...(current
              ? { receipt: yield* io(() => summary(setup.store, current, project)) }
              : {}),
            ...(lastPassed && changes
              ? {
                  changedSincePassed: {
                    commit: lastPassed.commit,
                    receiptId: lastPassed.receiptId,
                    ...changes,
                  },
                }
              : {}),
          });
        }
        return {
          enabled: true,
          ...(commit ? { commit } : { reason: "This review has no exact commit to verify." }),
          ...(tree ? { tree } : {}),
          commands,
        };
      });

    const get: VibeVerificationShape["get"] = (threadId, receiptId) =>
      Effect.gen(function* () {
        const { item } = yield* scopeFor(threadId);
        const setup = configured(item.repositoryRoot, item.worktreePath);
        if (!("project" in setup)) return yield* fail(setup.reason);
        const receipt = yield* io(() => readReceipt(setup.store, receiptId));
        if (!receipt || receipt.repositoryRoot !== setup.project.repositoryRoot)
          return yield* fail("No such receipt for this repository.");
        return yield* io(async () => ({
          receipt,
          provesCommit: await provesOwnCommit(setup.store, receipt, setup.project),
          artifacts: await Promise.all(
            receipt.artifacts.map(async (artifact) => {
              const data = await readArtifact(
                setup.store,
                receipt,
                artifact.name,
                MAX_ARTIFACT_TEXT,
              );
              return data
                ? { name: artifact.name, text: data.toString("utf8") }
                : { name: artifact.name };
            }),
          ),
        }));
      });

    const run: VibeVerificationShape["run"] = (threadId, commandId) =>
      Effect.gen(function* () {
        const { review, item } = yield* scopeFor(threadId);
        if (review.status !== "running" || item.activeReviewId !== review.reviewId)
          return yield* fail("Only the open review can start a run.");
        const commit = review.reviewedCommit;
        if (!commit) return yield* fail("This review has no exact commit to verify.");
        const setup = configured(item.repositoryRoot, item.worktreePath);
        if (!("project" in setup)) return yield* fail(setup.reason);
        const { project } = setup;
        const command = project.commands.find((entry) => entry.id === commandId);
        if (!command) return yield* fail("No such command for this repository.");
        const hash = commandHash(project, command);
        const key = receiptKey(project, command, commit);
        // Checking and taking the reservation happen with no yield between
        // them, so two requests can never both start this command.
        const reserved = inFlight.get(key);
        if (reserved) {
          const current = yield* io(() => readReceipt(setup.store, reserved));
          if (!current) return yield* fail("A run of this command is starting; try again shortly.");
          return { receipt: yield* io(() => summary(setup.store, current, project)), reused: true };
        }
        // Reservations count, so concurrent requests cannot overfill the queue.
        if (inFlight.size >= MAX_QUEUED_RUNS)
          return yield* fail("The runner already has a full queue; try again when a run finishes.");
        const receiptId = newReceiptId();
        inFlight.set(key, receiptId);
        let accepted = false;
        return yield* Effect.gen(function* () {
          // A passed receipt for the same commit and definition is reused once its artifacts recheck.
          const existing = yield* io(async () =>
            findAsync(
              (await listReceipts(setup.store)).filter((receipt) => receipt.key === key),
              (receipt) => receiptProves(setup.store, receipt, { commit, commandHash: hash }),
            ),
          );
          if (existing)
            return {
              receipt: yield* io(() => summary(setup.store, existing, project)),
              reused: true,
            };
          const request = {
            store: setup.store,
            runsDirectory,
            project,
            command,
            commit,
            key,
            receiptId,
            now,
          };
          const first = startingReceipt(request);
          yield* Effect.try({
            try: () => saveReceipt(setup.store, first),
            catch: () => fail("The runner's receipts could not be read or written."),
          });
          enqueue(request);
          accepted = true;
          return {
            receipt: yield* io(() => summary(setup.store, first, project)),
            reused: false,
          };
        }).pipe(
          // A request that ends without queueing a run gives the command back.
          Effect.ensuring(Effect.sync(() => accepted || release(key, receiptId))),
        );
      });

    const gate: VibeVerificationShape["gate"] = (input) =>
      Effect.promise(() =>
        evaluateGate(input).catch(() => ({
          provenReceipts: new Set<string>(),
          blockers: ["The runner's receipts could not be read; approvals wait until they can"],
        })),
      );

    const evaluateGate = async ({
      repositoryRoot,
      worktreePath,
      commit,
    }: Parameters<VibeVerificationShape["gate"]>[0]): Promise<RunnerGate> => {
      const setup = configured(repositoryRoot, worktreePath);
      if (!("project" in setup))
        return {
          provenReceipts: new Set<string>(),
          blockers: setup.broken ? [`${setup.reason} Approvals wait until this is fixed`] : [],
        };
      const required = setup.project.commands.filter((command) => command.required);
      if (!commit)
        return {
          provenReceipts: new Set<string>(),
          blockers: required.map(
            (command) =>
              `Required runner check ${command.id} needs an exact commit; this review has none`,
          ),
        };
      const { project } = setup;
      const available = containedHost && project.commands.length > 0;
      const proven = new Set<string>();
      const blockers: string[] = [];
      const receipts = (await listReceipts(setup.store)).filter(
        (receipt) => receipt.repositoryRoot === project.repositoryRoot && receipt.commit === commit,
      );
      for (const command of project.commands) {
        const hash = commandHash(project, command);
        const passed: VerificationReceipt[] = [];
        for (const receipt of receipts)
          if (
            receipt.commandId === command.id &&
            (await receiptProves(setup.store, receipt, { commit, commandHash: hash }))
          )
            passed.push(receipt);
        for (const receipt of passed) proven.add(receipt.receiptId);
        if (command.required && passed.length === 0) {
          const latest = receipts.find(
            (receipt) => receipt.commandId === command.id && receipt.commandHash === hash,
          );
          blockers.push(
            `Required runner check ${command.id} has no passed receipt for ${commit.slice(0, 12)}` +
              (latest
                ? ` (latest: ${latest.status}${latest.reason ? `, ${latest.reason}` : ""})`
                : ""),
          );
        }
      }
      return { provenReceipts: proven, blockers, available };
    };

    return VibeVerification.of({ list, get, run, gate });
  });

export const make = makeWith();

export const VibeVerificationLive = Layer.effect(VibeVerification, make);

/** The gate when the service is not provided, as in tests: no runner, nothing proven. */
export const noRunnerGate: RunnerGate = { provenReceipts: new Set(), blockers: [] };

export const runnerGateFor = (input: Parameters<VibeVerificationShape["gate"]>[0]) =>
  Effect.serviceOption(VibeVerification).pipe(
    Effect.flatMap((service) =>
      Option.isSome(service) ? service.value.gate(input) : Effect.succeed(noRunnerGate),
    ),
  );
