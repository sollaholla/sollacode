import { useCallback, useMemo, useRef } from "react";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  EnvironmentId,
  MessageId,
  ORCHESTRATOR_THREAD_ID,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { createModelSelection } from "@t3tools/shared/model";
import { buildSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { useComposerDraftStore } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import {
  getAppModelOptionsForInstance,
  resolveAppModelSelectionForInstance,
} from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  getProviderInstanceEntry,
  getProviderInstanceModels,
} from "../../providerInstances";
import { getProviderModelCapabilities } from "../../providerModels";
import { readPreparedConnection } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { AwaitedWork } from "../awaitedWork";
import type { OrchestratorWorld, ThreadSnapshot } from "../events";
import { createThreadCreationIntentGuard } from "../threadCreationIntentGuard";
import {
  describeSettingsForPrompt,
  matchModelSlug,
  reserveSettingsUpdatePrompt,
  resolveThreadSettings,
  type ProviderCatalog,
} from "../threadSettings";
import type { ThreadSettingsPlan, ThreadSettingsRequest } from "../tools";
import { resolveAwaitedWorkForTurn } from "../voiceSessionLifecycle";
import { useLatestRef } from "~/hooks/useLatestRef";
import { fetchThreadContents, THREAD_READ_TIMEOUT_MS } from "./threadSnapshot";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeInteractionMode = Schema.decodeUnknownOption(ProviderInteractionMode);

export interface UseThreadToolActionsInput {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly getWorld: () => OrchestratorWorld;
  readonly onAwaitedWork: (work: AwaitedWork) => void;
  readonly rememberRenamedThreadTitle: (input: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly title: string;
  }) => void;
}

/**
 * Thread-scoped command bridges and settings planners exposed to the
 * orchestrator's voice tool executor.
 */
export function useThreadToolActions(input: UseThreadToolActionsInput) {
  const {
    shells,
    projects,
    providers,
    settings,
    getWorld,
    onAwaitedWork,
    rememberRenamedThreadTitle,
  } = input;

  const startThreadTurn = useAtomCommand(threadEnvironment.enqueueTurn, { reportFailure: false });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const setThreadRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const createThreadCommand = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const settleThreadCommand = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettleThreadCommand = useAtomCommand(threadEnvironment.unsettle, {
    reportFailure: false,
  });
  const closeProposedPlanCommand = useAtomCommand(threadEnvironment.closeProposedPlan, {
    reportFailure: false,
  });
  const forkThreadCommand = useAtomCommand(threadEnvironment.fork, { reportFailure: false });

  const threadCreationIntentGuardRef = useRef(createThreadCreationIntentGuard());
  /** Settings marker messages recently sent, keyed by target and final values. */
  const recentSettingsUpdatePromptsRef = useRef(new Map<string, number>());

  const shellsRef = useLatestRef(shells);
  const projectsRef = useLatestRef(projects);

  const sendToThread = useCallback(
    async (args: {
      environmentId: string;
      threadId: string;
      message: string;
      /**
       * Selection this turn must run under, when the caller has just changed it.
       *
       * A turn carries the model it should use, and the server persists what it
       * receives — so sending a stale one does not merely mislabel the turn, it
       * writes the old model back and undoes the change. The shell cannot be
       * trusted here: it is projected from a server broadcast, so it still holds
       * the previous selection for the whole round-trip after a change is
       * applied. A caller that just chose a model knows better than the shell.
       */
      modelSelection?: {
        readonly instanceId: string;
        readonly model: string;
        readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
      };
      /**
       * Interaction mode this turn must run under.
       *
       * Approving a plan is the case that needs it: the thread is sitting in
       * plan mode *because* it proposed one, and sending the implementation
       * prompt back under the thread's own mode would produce another plan
       * instead of the work.
       */
      interactionMode?: string;
      /**
       * False for turns the orchestrator sends for its own bookkeeping — a
       * settings marker, not work the user dispatched. Those must not become
       * promises to report back, or the microphone reopens later to narrate a
       * machine prompt as the user's own request.
       */
      awaited?: boolean;
      /** What to say the user asked for, when the message itself is machine text. */
      requestLabel?: string;
      /** The plan this turn implements, so the server marks that exact plan. */
      sourceProposedPlanId?: string;
    }) => {
      // Read through the ref, not the closed-over render value: this callback
      // outlives the render it was created in, and a send is often the last
      // step of something that just changed the thread.
      const shell = shellsRef.current.find(
        (candidate) =>
          candidate.id === args.threadId && candidate.environmentId === args.environmentId,
      );
      if (!shell) throw new Error("That thread is no longer open.");

      let modelSelection = shell.modelSelection;
      if (args.modelSelection !== undefined) {
        const instanceId = decodeProviderInstanceId(args.modelSelection.instanceId);
        if (Option.isNone(instanceId)) {
          throw new Error(`Unknown provider "${args.modelSelection.instanceId}".`);
        }
        modelSelection = createModelSelection(
          instanceId.value,
          args.modelSelection.model,
          args.modelSelection.options,
        );
      }

      let interactionMode = shell.interactionMode;
      if (args.interactionMode !== undefined) {
        const parsedInteractionMode = decodeInteractionMode(args.interactionMode);
        if (Option.isNone(parsedInteractionMode)) {
          throw new Error(`Unsupported interaction mode "${args.interactionMode}".`);
        }
        interactionMode = parsedInteractionMode.value;
      }

      const result = await startThreadTurn({
        environmentId: EnvironmentId.make(args.environmentId),
        input: {
          threadId: ThreadId.make(args.threadId),
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text: args.message,
            // Renders the same "Transcribed" badge dictation produces, so the
            // user can tell at a glance which messages the orchestrator sent.
            inputOrigin: "transcription",
            attachments: [],
          },
          modelSelection,
          runtimeMode: shell.runtimeMode,
          interactionMode,
          ...(args.sourceProposedPlanId === undefined
            ? {}
            : {
                sourceProposedPlan: {
                  threadId: ThreadId.make(args.threadId),
                  planId: args.sourceProposedPlanId,
                },
              }),
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Failure") throw new Error("Could not send that message.");

      // The orchestrator has just handed work off, which is exactly when it
      // tells the user it will report back. Record the promise so a completion
      // that lands after the silence timeout can still be delivered — unless
      // the caller said this turn is bookkeeping. Recording those too meant
      // the microphone could reopen later to narrate a settings marker as
      // "the user asked you to: [machine prompt]".
      const awaitedWork = resolveAwaitedWorkForTurn({
        awaited: args.awaited,
        environmentId: args.environmentId,
        threadId: args.threadId,
        threadTitle: shell.title,
        message: args.message,
        requestLabel: args.requestLabel,
        askedAt: Date.now(),
      });
      if (awaitedWork !== null) {
        onAwaitedWork(awaitedWork);
      }
    },
    [onAwaitedWork, startThreadTurn],
  );

  const interruptThread = useCallback(
    async (args: { environmentId: string; threadId: string }) => {
      const shell = shells.find(
        (candidate) =>
          candidate.id === args.threadId && candidate.environmentId === args.environmentId,
      );
      if (!shell) throw new Error("That thread is no longer open.");
      const turnId = shell.latestTurn?.turnId;

      const result = await interruptThreadTurn({
        environmentId: EnvironmentId.make(args.environmentId),
        input: {
          threadId: ThreadId.make(args.threadId),
          ...(turnId === undefined ? {} : { turnId }),
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Failure") throw new Error("Could not interrupt that thread.");
    },
    [interruptThreadTurn, shells],
  );

  // ── Provider catalog ───────────────────────────────────────────
  // Backs validation for `update_thread_settings`. Everything the orchestrator
  // is told about which models and effort levels exist comes from here, so a
  // request for a model that is not installed is refused with the real reason
  // instead of dispatched and silently failing later.
  const catalog = useMemo<ProviderCatalog>(() => {
    const providerList = providers ?? [];
    const modelSlugsFor = (instanceId: string): ReadonlyArray<string> => {
      const parsedId = decodeProviderInstanceId(instanceId);
      if (Option.isNone(parsedId)) return [];
      const entry = getProviderInstanceEntry(providerList, parsedId.value);
      if (entry === undefined) return [];
      return getAppModelOptionsForInstance(settings, entry).map((option) => option.slug);
    };
    return {
      hasInstance: (instanceId) => {
        const parsedId = decodeProviderInstanceId(instanceId);
        return (
          Option.isSome(parsedId) &&
          getProviderInstanceEntry(providerList, parsedId.value) !== undefined
        );
      },
      resolveModel: (instanceId, model) => {
        const parsedId = decodeProviderInstanceId(instanceId);
        if (Option.isNone(parsedId)) return null;
        const slugs = modelSlugsFor(parsedId.value);
        if (model === undefined) {
          // No model named: the instance's own default, which is what a bare
          // provider switch wants.
          return resolveAppModelSelectionForInstance(parsedId.value, settings, providerList, null);
        }
        // Strict. `resolveAppModelSelectionForInstance` falls back to the
        // instance default on a miss, which silently turned "switch to
        // claude-opus-5" on a browser-bridge thread into "keep chatgpt-browser"
        // and reported already-set.
        return matchModelSlug(slugs, model);
      },
      listModels: (instanceId) => modelSlugsFor(instanceId),
      findModelAcrossInstances: (model) => {
        const hits: Array<{ instanceId: string; model: string }> = [];
        for (const entry of deriveProviderInstanceEntries(providerList)) {
          const matched = matchModelSlug(modelSlugsFor(entry.instanceId), model);
          if (matched !== null) hits.push({ instanceId: entry.instanceId, model: matched });
        }
        return hits;
      },
      effortOption: (instanceId, model) => {
        const parsedId = decodeProviderInstanceId(instanceId);
        if (Option.isNone(parsedId)) return null;
        const entry = getProviderInstanceEntry(providerList, parsedId.value);
        if (entry === undefined) return null;
        const capabilities = getProviderModelCapabilities(
          getProviderInstanceModels(providerList, parsedId.value),
          model,
          entry.driverKind,
        );
        const descriptor = capabilities?.optionDescriptors?.find((option) =>
          ["effort", "reasoningEffort", "reasoning", "variant"].includes(option.id),
        );
        if (descriptor === undefined || descriptor.type !== "select") return null;
        return {
          id: descriptor.id,
          // The selection value is the choice's id, not its label.
          values: descriptor.options.map((choice) => choice.id),
        };
      },
    };
  }, [providers, settings]);

  const catalogRef = useLatestRef(catalog);

  const findShell = useCallback((environmentId: string, threadId: string) => {
    const shell = shellsRef.current.find(
      (candidate) => candidate.id === threadId && candidate.environmentId === environmentId,
    );
    if (shell === undefined) throw new Error("That thread is no longer open.");
    return shell;
  }, []);

  const resolveSettingsChange = useCallback(
    (args: { thread: ThreadSnapshot; request: ThreadSettingsRequest }) => {
      const shell = findShell(args.thread.environmentId, args.thread.threadId);
      return resolveThreadSettings({
        thread: args.thread,
        current: {
          instanceId: shell.modelSelection.instanceId,
          model: shell.modelSelection.model,
          options: shell.modelSelection.options ?? [],
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
        },
        request: args.request,
        catalog: catalogRef.current,
      });
    },
    [findShell],
  );

  const planThreadSettings = useCallback(
    (args: { thread: ThreadSnapshot; request: ThreadSettingsRequest }) =>
      resolveSettingsChange(args).plan,
    [resolveSettingsChange],
  );

  const applyThreadSettings = useCallback(
    async (args: {
      thread: ThreadSnapshot;
      request: ThreadSettingsRequest;
      plan: ThreadSettingsPlan;
      applyNow: boolean;
    }) => {
      // Re-resolved rather than trusting the plan built at confirmation time:
      // the thread may have moved on between the two calls.
      const { plan, nextModelSelection } = resolveSettingsChange({
        thread: args.thread,
        request: args.request,
      });
      if (plan.rejections.length > 0) throw new Error(plan.rejections.join(" "));
      if (plan.changes.length === 0) return;

      const environmentId = EnvironmentId.make(args.thread.environmentId);
      const threadId = ThreadId.make(args.thread.threadId);
      const createdAt = new Date().toISOString();

      // Three separate commands; there is no combined one. Each is skipped
      // when the plan shows that field unchanged.
      if (nextModelSelection !== null) {
        const parsedInstanceId = decodeProviderInstanceId(nextModelSelection.instanceId);
        if (Option.isNone(parsedInstanceId)) {
          throw new Error(`Unknown provider "${nextModelSelection.instanceId}".`);
        }
        const resolvedModelSelection = createModelSelection(
          parsedInstanceId.value,
          nextModelSelection.model,
          nextModelSelection.options,
        );
        // The composer keeps its own per-provider draft selection, and
        // `ChatView` reads that *before* the thread's own model when deciding
        // what to display. So changing the thread's model out from under a
        // stale draft applied the change for real while the UI went on showing
        // the previous model — the switch looked like it had silently failed.
        // The user explicitly asked for this model, which supersedes whatever
        // they had staged in the composer for that provider.
        useComposerDraftStore.getState().setModelSelection(
          {
            environmentId: EnvironmentId.make(args.thread.environmentId),
            threadId: ThreadId.make(args.thread.threadId),
          },
          resolvedModelSelection,
          { replaceOptions: true },
        );
        const result = await updateThreadMetadata({
          environmentId,
          input: {
            threadId,
            modelSelection: resolvedModelSelection,
          },
        });
        if (result._tag === "Failure") throw new Error("Could not change the model.");
      }

      const accessChange = plan.changes.find((entry) => entry.field === "accessMode");
      if (accessChange !== undefined) {
        const runtimeMode = decodeRuntimeMode(accessChange.to);
        if (Option.isNone(runtimeMode)) {
          throw new Error(`Unsupported access mode "${accessChange.to}".`);
        }
        const result = await setThreadRuntimeMode({
          environmentId,
          input: { threadId, runtimeMode: runtimeMode.value, createdAt },
        });
        if (result._tag === "Failure") throw new Error("Could not change access permissions.");
      }

      const modeChange = plan.changes.find((entry) => entry.field === "interactionMode");
      if (modeChange !== undefined) {
        const interactionMode = decodeInteractionMode(modeChange.to);
        if (Option.isNone(interactionMode)) {
          throw new Error(`Unsupported interaction mode "${modeChange.to}".`);
        }
        const result = await setThreadInteractionMode({
          environmentId,
          input: { threadId, interactionMode: interactionMode.value, createdAt },
        });
        if (result._tag === "Failure") throw new Error("Could not change the mode.");
      }

      // Commands alone only cache the new selection against the thread; the
      // provider keeps using the old one until a turn establishes a session.
      // The marker message is what actually applies it — on a working thread
      // the server stops the turn first so the update is not queued behind work
      // still running under the old settings, and on an idle one it starts a
      // short turn that adopts them. Skipping this for idle threads was why a
      // model switch looked like it had not happened.
      if (args.applyNow) {
        const description = describeSettingsForPrompt(plan);
        const promptKey = `${args.thread.environmentId}:${args.thread.threadId}:${description}`;
        if (
          reserveSettingsUpdatePrompt(recentSettingsUpdatePromptsRef.current, promptKey, Date.now())
        ) {
          try {
            await sendToThread({
              environmentId: args.thread.environmentId,
              threadId: args.thread.threadId,
              message: buildSettingsUpdatePrompt(description),
              // A marker turn adopting the settings, not work anyone asked
              // for; finishing it is not worth reopening the microphone.
              awaited: false,
              // Explicitly, not from the shell. `updateThreadMetadata` above is an
              // RPC, and the shell only catches up when the server broadcasts back
              // — so at this instant it still names the old model. Sending that
              // stale selection made the server persist it again, silently undoing
              // the change and reporting the old model in the settings-applied
              // separator right under a message announcing the new one.
              ...(nextModelSelection === null ? {} : { modelSelection: nextModelSelection }),
            });
          } catch (cause) {
            // A failed send did not notify the agent, so a retry must remain possible.
            recentSettingsUpdatePromptsRef.current.delete(promptKey);
            throw cause;
          }
        }
      }
    },
    [
      resolveSettingsChange,
      sendToThread,
      setThreadInteractionMode,
      setThreadRuntimeMode,
      updateThreadMetadata,
    ],
  );

  const readProposedPlans = useCallback(
    async (args: { environmentId: string; threadId: string }) => {
      const connection = readPreparedConnection(EnvironmentId.make(args.environmentId));
      if (connection === null) return [];
      const contents = await fetchThreadContents(
        {
          httpBaseUrl: connection.httpBaseUrl,
          bearerToken: connection.httpAuthorization?.token ?? null,
        },
        args.threadId,
        THREAD_READ_TIMEOUT_MS,
      );
      return contents.proposedPlans;
    },
    [],
  );

  const createThread = useCallback(
    async (args: { environmentId: string; projectId: string; title: string; message: string }) => {
      await threadCreationIntentGuardRef.current.run(args, async () => {
        const environmentId = EnvironmentId.make(args.environmentId);
        const project = projectsRef.current.find(
          (candidate) =>
            candidate.id === args.projectId && candidate.environmentId === environmentId,
        );
        // A new thread needs a model up front. The project's own default is the
        // right one — it is what the sidebar's "new thread" button uses too.
        const modelSelection =
          project?.defaultModelSelection ??
          [...getWorld().values()]
            .map((thread) => shellsRef.current.find((shell) => shell.id === thread.threadId))
            .find((shell) => shell !== undefined)?.modelSelection;
        if (modelSelection === undefined || modelSelection === null) {
          throw new Error("No model is configured to start a thread with.");
        }

        const threadId = ThreadId.make(randomUUID());
        const created = await createThreadCommand({
          environmentId,
          input: {
            threadId,
            projectId: ProjectId.make(args.projectId),
            title: args.title,
            createdByThreadId: ORCHESTRATOR_THREAD_ID,
            modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          },
        });
        if (created._tag === "Failure") throw new Error("Could not create that thread.");

        const started = await startThreadTurn({
          environmentId,
          input: {
            threadId,
            message: {
              messageId: MessageId.make(randomUUID()),
              role: "user",
              text: args.message,
              inputOrigin: "transcription",
              attachments: [],
            },
            modelSelection,
            runtimeMode: DEFAULT_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: new Date().toISOString(),
          },
        });
        if (started._tag === "Failure") {
          throw new Error("The thread was created but the first message did not send.");
        }
      });
    },
    [createThreadCommand, getWorld, startThreadTurn],
  );

  /**
   * Reads one thread's stored conversation for `read_thread` and
   * `search_threads`. Throws rather than returning empty: "that thread could
   * not be reached" and "that thread has said nothing" are different answers,
   * and reporting the second for the first is how a search silently lies.
   */
  const readThread = useCallback(
    async (args: { environmentId: string; threadId: string }) => {
      const connection = readPreparedConnection(EnvironmentId.make(args.environmentId));
      if (connection === null) throw new Error("That thread's environment is not connected.");
      try {
        return await fetchThreadContents(
          {
            httpBaseUrl: connection.httpBaseUrl,
            bearerToken: connection.httpAuthorization?.token ?? null,
          },
          args.threadId,
          THREAD_READ_TIMEOUT_MS,
        );
      } catch (cause) {
        // Said in terms the model cannot turn into "it is still loading": this
        // read is over, nothing is running, and trying again is the only way
        // forward. A bare AbortError is what it improvised a background job from.
        const aborted = cause instanceof Error && cause.name === "AbortError";
        throw new Error(
          aborted
            ? "Reading that thread timed out and was abandoned. Nothing is still loading. Say so and offer to try again."
            : "That thread could not be read. Nothing is still loading. Say so and offer to try again.",
          { cause },
        );
      }
    },
    // readPreparedConnection is a module import, not reactive state.
    [],
  );

  /**
   * Records the settled flag and nothing else — no archive, no hide. The thread
   * stays in the sidebar exactly where it was.
   *
   * The decider refuses to settle a thread for a short grace window after a
   * user message (it looks like queued work), so a failure right after sending
   * something is expected rather than a bug; it is reported as such.
   */
  const setThreadSettled = useCallback(
    async (args: { environmentId: string; threadId: string; settled: boolean }) => {
      const environmentId = EnvironmentId.make(args.environmentId);
      const threadId = ThreadId.make(args.threadId);
      const result = args.settled
        ? await settleThreadCommand({ environmentId, input: { threadId } })
        : // "user" marks this as a deliberate un-settle rather than the system
          // reviving a thread because new work arrived.
          await unsettleThreadCommand({ environmentId, input: { threadId, reason: "user" } });
      if (result._tag === "Failure") {
        throw new Error(
          args.settled
            ? "Could not mark that settled — it may have just been sent new work."
            : "Could not un-settle that thread.",
        );
      }
      return { deferred: result.value._tag === "Deferred" };
    },
    [settleThreadCommand, unsettleThreadCommand],
  );

  const closeProposedPlan = useCallback(
    async (args: { environmentId: string; threadId: string; planId: string }) => {
      const result = await closeProposedPlanCommand({
        environmentId: EnvironmentId.make(args.environmentId),
        input: { threadId: ThreadId.make(args.threadId), planId: args.planId },
      });
      if (result._tag === "Failure") throw new Error("Could not close that plan.");
    },
    [closeProposedPlanCommand],
  );

  /**
   * Opens a side chat off an existing thread.
   *
   * A fork, not a new thread: the side chat inherits the parent's provider
   * conversation as it stands right now, so it can be asked about the work in
   * progress without the parent replaying anything. The parent keeps running.
   */
  const createSideChat = useCallback(
    async (args: { environmentId: string; threadId: string; title: string; message: string }) => {
      const environmentId = EnvironmentId.make(args.environmentId);
      const shell = findShell(args.environmentId, args.threadId);
      const threadId = ThreadId.make(randomUUID());

      const forked = await forkThreadCommand({
        environmentId,
        input: {
          threadId,
          sourceThreadId: ThreadId.make(args.threadId),
          title: args.title,
          isSideChat: true,
        },
      });
      if (forked._tag === "Failure") throw new Error("Could not open that side chat.");

      const started = await startThreadTurn({
        environmentId,
        input: {
          threadId,
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text: args.message,
            inputOrigin: "transcription",
            attachments: [],
          },
          modelSelection: shell.modelSelection,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          createdAt: new Date().toISOString(),
        },
      });
      if (started._tag === "Failure") {
        throw new Error("The side chat opened but the first message did not send.");
      }
    },
    [findShell, forkThreadCommand, startThreadTurn],
  );

  const renameThread = useCallback(
    async (args: { environmentId: string; threadId: string; title: string }) => {
      const result = await updateThreadMetadata({
        environmentId: EnvironmentId.make(args.environmentId),
        input: { threadId: ThreadId.make(args.threadId), title: args.title },
      });
      if (result._tag === "Failure") throw new Error("Could not rename that thread.");

      rememberRenamedThreadTitle(args);
    },
    [rememberRenamedThreadTitle, updateThreadMetadata],
  );

  return {
    sendToThread,
    interruptThread,
    planThreadSettings,
    applyThreadSettings,
    readProposedPlans,
    createThread,
    readThread,
    setThreadSettled,
    closeProposedPlan,
    createSideChat,
    renameThread,
  };
}
