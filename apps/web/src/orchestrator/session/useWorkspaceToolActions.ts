import { useCallback } from "react";
import {
  EnvironmentId,
  OPENAI_LIVE_MODEL,
  ORCHESTRATOR_LOOKUP_PATH,
  ORCHESTRATOR_RUN_COMMAND_PATH,
  ProjectId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { liveVoiceFor } from "@t3tools/shared/orchestratorVoice";

import { APP_VERSION } from "../../branding";
import {
  deriveProviderUsageSummaries,
  providerUsageName,
} from "../../components/chat/ProviderUsageBar";
import { inferProjectTitleFromPath } from "../../lib/projectPaths";
import { randomUUID } from "../../lib/utils";
import { useProviderUsageStore } from "../../providerUsageStore";
import type { EnvironmentPresentation } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { readPreparedConnection } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { workspaceBasename, type OrchestratorWorld } from "../events";
import { joinUrl } from "../realtimeSession";
import type { OrchestratorTerminalRecord } from "../terminals";
import {
  OrchestratorToolError,
  type OrchestratorCommandResult,
  type OrchestratorRuntimeReport,
  type OrchestratorSelfReport,
  type OrchestratorUsageReport,
} from "../tools";
import {
  dailyBuckets,
  estimateVoiceMinutes,
  localDayKey,
  monthlyBuckets,
  monthKeyOf,
  totalBucket,
  type UsageBucket,
  type UsageDay,
} from "../usageTracking";
import { useLatestRef } from "~/hooks/useLatestRef";
import {
  PROJECT_TOOL_RESULT_LIMIT,
  summarizeProjectListing,
  type ActiveVoiceSessionInfo,
} from "./threadSnapshot";

export interface UseWorkspaceToolActionsInput {
  readonly orchestrator: UnifiedSettings["orchestrator"];
  readonly activeSession: ActiveVoiceSessionInfo | null;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly usageDays: ReadonlyArray<UsageDay>;
  readonly getWorld: () => OrchestratorWorld;
}

/**
 * Non-thread orchestrator tool bridges: self/runtime/usage inspection reports,
 * project listing/creation/file inspection, terminal operations, and host
 * lookup/command/browser actions.
 */
export function useWorkspaceToolActions(input: UseWorkspaceToolActionsInput) {
  const {
    orchestrator,
    activeSession,
    environments,
    primaryEnvironmentId,
    projects,
    providers,
    usageDays,
    getWorld,
  } = input;

  const activeSessionRef = useLatestRef(activeSession);
  const environmentsRef = useLatestRef(environments);
  const primaryEnvironmentIdRef = useLatestRef(primaryEnvironmentId);
  const projectsRef = useLatestRef(projects);
  const providersRef = useLatestRef(providers);
  const usageDaysRef = useLatestRef(usageDays);

  const createProjectCommand = useAtomCommand(projectEnvironment.create, { reportFailure: false });
  const readProjectFile = useAtomCommand(projectEnvironment.readFileNow, { reportFailure: false });
  const listProjectEntries = useAtomCommand(projectEnvironment.listEntriesNow, {
    reportFailure: false,
  });
  const findProjectEntries = useAtomCommand(projectEnvironment.searchEntriesNow, {
    reportFailure: false,
  });
  const searchProjectContents = useAtomCommand(projectEnvironment.searchContentsNow, {
    reportFailure: false,
  });
  const listTerminalsCommand = useAtomCommand(terminalEnvironment.list, { reportFailure: false });
  const readTerminalCommand = useAtomCommand(terminalEnvironment.read, { reportFailure: false });
  const writeTerminalCommand = useAtomCommand(terminalEnvironment.write, { reportFailure: false });

  // ── Self and runtime inspection ────────────────────────────────
  const describeSelf = useCallback((): OrchestratorSelfReport => {
    const active = activeSessionRef.current;
    // GPT-Live falls back to its default for a voice it does not have, so
    // comparing the raw setting would report a restart that changes nothing.
    const configuredVoice =
      orchestrator.model === OPENAI_LIVE_MODEL
        ? liveVoiceFor(orchestrator.voice)
        : orchestrator.voice;
    return {
      activeModel: active?.model ?? "not running",
      configuredModel: orchestrator.model,
      activeVoice: active?.voice ?? "not running",
      configuredVoice,
      activeProvider: active === null ? "not running" : orchestrator.provider,
      configuredProvider: orchestrator.provider,
      language: orchestrator.language,
      authority: orchestrator.authority,
      confirmDestructiveActions: orchestrator.confirmDestructiveActions,
      restartRequiredToApply:
        active !== null &&
        (active.model !== orchestrator.model || active.voice !== configuredVoice),
    };
  }, [
    orchestrator.authority,
    orchestrator.confirmDestructiveActions,
    orchestrator.language,
    orchestrator.model,
    orchestrator.provider,
    orchestrator.voice,
  ]);

  const describeRuntime = useCallback((): OrchestratorRuntimeReport => {
    const threads = [...getWorld().values()];
    return {
      appVersion: APP_VERSION,
      environments: environmentsRef.current.map((environment) => ({
        name: environment.label,
        reachable: environment.connection.phase === "connected",
        threadCount: threads.filter((thread) => thread.environmentId === environment.environmentId)
          .length,
      })),
      threadCounts: {
        total: threads.length,
        working: threads.filter((thread) => thread.isWorking).length,
        idle: threads.filter(
          (thread) => !thread.isWorking && !thread.hasError && !thread.environmentUnreachable,
        ).length,
        error: threads.filter((thread) => thread.hasError).length,
        unreachable: threads.filter((thread) => thread.environmentUnreachable).length,
      },
    };
  }, [getWorld]);

  const describeUsage = useCallback((): OrchestratorUsageReport => {
    const now = new Date();
    // The Providers tab's own derivation, given the same inputs — so the
    // spoken answer and the screen can never disagree about a number. No
    // activities: those only add live-session reports the store already has.
    const summaries = deriveProviderUsageSummaries(
      providersRef.current,
      [],
      useProviderUsageStore.getState().byAccountKey,
      now.getTime(),
      primaryEnvironmentIdRef.current ?? undefined,
    );

    const days = usageDaysRef.current;
    const today = localDayKey(now);
    const month = monthKeyOf(today);
    // `costUsd` is null when a model in the period has no published rate, and
    // that null has to survive: a bucket whose cost is unknown is not a bucket
    // that cost nothing, and reading "$0.00" out loud would be a wrong answer
    // rather than a missing one. Only a period with no usage at all is zero.
    const period = (bucket: UsageBucket | undefined) =>
      bucket === undefined
        ? { spokenMinutes: 0, estimatedCostUsd: 0, models: [] }
        : {
            spokenMinutes: estimateVoiceMinutes(bucket.usage),
            estimatedCostUsd: bucket.costUsd,
            models: bucket.models,
          };

    return {
      providers: summaries.map((summary) => ({
        name: providerUsageName(summary.provider),
        state: summary.state,
        reportedAt: summary.reportedAt,
        windows: summary.windows.map((window) => ({
          label: window.label,
          usedPercent: window.usedPercent,
          resetsAt: window.resetAt === null ? null : new Date(window.resetAt).toISOString(),
          detail: window.detail ?? null,
        })),
      })),
      voice: {
        today: period(dailyBuckets(days).find((bucket) => bucket.key === today)),
        month: period(monthlyBuckets(days).find((bucket) => bucket.key === month)),
        allTime: period(totalBucket(days)),
      },
    };
  }, []);

  // ── Host lookups, commands, and browser opening ────────────────
  const lookup = useCallback(async (name: string, args: Record<string, unknown>) => {
    const environmentId = primaryEnvironmentIdRef.current;
    const connection = environmentId === null ? null : readPreparedConnection(environmentId);
    if (connection === null) throw new OrchestratorToolError("No environment is connected.");
    const response = await fetch(joinUrl(connection.httpBaseUrl, ORCHESTRATOR_LOOKUP_PATH), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(connection.httpAuthorization?.token === undefined
          ? {}
          : { authorization: `Bearer ${connection.httpAuthorization.token}` }),
      },
      body: JSON.stringify({ name, args }),
    });
    if (!response.ok) throw new OrchestratorToolError("That lookup failed.");
    return response.text();
  }, []);

  const runCommand = useCallback(
    async (args: {
      readonly command: string;
      readonly cwd?: string;
    }): Promise<OrchestratorCommandResult> => {
      const environmentId = primaryEnvironmentIdRef.current;
      if (environmentId === null) {
        throw new OrchestratorToolError("No environment is connected, so nothing can be run.");
      }
      const connection = readPreparedConnection(environmentId);
      if (connection === null) {
        throw new OrchestratorToolError("The environment is still connecting.");
      }

      const response = await fetch(joinUrl(connection.httpBaseUrl, ORCHESTRATOR_RUN_COMMAND_PATH), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(connection.httpAuthorization?.token === undefined
            ? {}
            : { authorization: `Bearer ${connection.httpAuthorization.token}` }),
        },
        body: JSON.stringify({
          command: args.command,
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
        }),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new OrchestratorToolError(
          detail.trim().length > 0 ? detail : `The command could not be run (${response.status}).`,
        );
      }
      return (await response.json()) as OrchestratorCommandResult;
    },
    [],
  );

  const openWebsite = useCallback(async (url: string) => {
    if (typeof window === "undefined") {
      throw new OrchestratorToolError("There is no browser here to open it in.");
    }

    // Through the same door a clicked link uses. On desktop that is
    // `shell.openExternal`, allow-listed to http and https in the main process,
    // which reports whether it actually opened.
    const bridge = window.desktopBridge;
    if (bridge !== undefined) {
      const opened = await bridge.openExternal(url);
      if (!opened) throw new OrchestratorToolError("The app would not open that address.");
      return;
    }

    // In a browser, opening a tool call is not a click — there is no user
    // gesture behind it — so a popup blocker refusing is the normal case rather
    // than the exception. `window.open` returns null when that happens, and
    // that null has to become an error: saying "opened YouTube" when the
    // browser silently blocked it is worse than not opening it, because the
    // user goes looking for a tab that was never there.
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (opened === null) {
      throw new OrchestratorToolError(
        "The browser blocked the new tab. Tell the user to allow pop-ups for this site, or to open it themselves — do not say it opened.",
      );
    }
  }, []);

  // ── Projects ───────────────────────────────────────────────────
  const listProjects = useCallback(
    () =>
      projectsRef.current.map((project) => ({
        projectId: project.id,
        environmentId: project.environmentId,
        environmentName:
          environmentsRef.current.find(
            (environment) => environment.environmentId === project.environmentId,
          )?.label ?? project.environmentId,
        name: project.title,
        workspaceName: workspaceBasename(project.workspaceRoot),
      })),
    [],
  );

  const createProjectFromFolder = useCallback(
    async (args: { readonly path: string; readonly name?: string }) => {
      const environmentId = primaryEnvironmentIdRef.current;
      if (environmentId === null) {
        throw new OrchestratorToolError("No environment is connected.");
      }
      const title = args.name ?? inferProjectTitleFromPath(args.path);
      const projectId = ProjectId.make(randomUUID());
      const result = await createProjectCommand({
        environmentId: EnvironmentId.make(environmentId),
        input: {
          projectId,
          title,
          workspaceRoot: args.path,
          // Never true here. The tool exists to *link* a folder the user
          // already has; creating one from a path that arrived by voice is how
          // a mis-transcription becomes an empty directory nobody wanted.
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (result._tag === "Failure") {
        throw new OrchestratorToolError(
          `That folder could not be added — check the path exists and is not already a project.`,
        );
      }
      return { projectId, title };
    },
    [createProjectCommand],
  );

  /**
   * Read-only project inspection for the file tools.
   *
   * Everything is scoped to the project's `workspaceRoot`: the server resolves
   * paths against it and refuses anything that escapes, so a mis-transcribed
   * path fails rather than wandering up the filesystem. Results are trimmed to
   * what is useful spoken aloud — a directory listing of ten thousand files is
   * no more answerable than none.
   */
  const inspectProject = useCallback(
    async (args: {
      environmentId: string;
      projectId: string;
      action: "list" | "read" | "find" | "search";
      path?: string;
      query?: string;
    }) => {
      const environmentId = EnvironmentId.make(args.environmentId);
      const project = projectsRef.current.find(
        (candidate) => candidate.id === args.projectId && candidate.environmentId === environmentId,
      );
      if (project === undefined) throw new Error("That project is no longer open.");
      const cwd = project.workspaceRoot;

      if (args.action === "read") {
        const result = await readProjectFile({
          environmentId,
          input: { cwd, relativePath: args.path ?? "" },
        });
        if (result._tag === "Failure") {
          throw new Error(`Could not read ${args.path ?? "that file"}.`);
        }
        return {
          path: result.value.relativePath,
          contents: result.value.contents,
          truncated: result.value.truncated,
          byteLength: result.value.byteLength,
        };
      }

      if (args.action === "find") {
        const result = await findProjectEntries({
          environmentId,
          input: { cwd, query: args.query ?? "", limit: PROJECT_TOOL_RESULT_LIMIT },
        });
        if (result._tag === "Failure") throw new Error("Could not search that project.");
        return { matches: result.value.entries.map((entry) => entry.path) };
      }

      if (args.action === "search") {
        const result = await searchProjectContents({
          environmentId,
          input: {
            cwd,
            query: args.query ?? "",
            limit: PROJECT_TOOL_RESULT_LIMIT,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          },
        });
        if (result._tag === "Failure") throw new Error("Could not search that project.");
        return {
          matches: result.value.matches.map((match) => ({
            path: match.path,
            line: match.lineNumber,
            text: match.lineContent.trim().slice(0, 200),
          })),
          truncated: result.value.truncated,
        };
      }

      const result = await listProjectEntries({ environmentId, input: { cwd } });
      if (result._tag === "Failure") throw new Error("Could not list that project.");
      return summarizeProjectListing(result.value.entries, args.path);
    },
    [findProjectEntries, listProjectEntries, readProjectFile, searchProjectContents],
  );

  // ── Terminals ──────────────────────────────────────────────────
  const listTerminals = useCallback(async (): Promise<
    ReadonlyArray<OrchestratorTerminalRecord>
  > => {
    const records: Array<OrchestratorTerminalRecord> = [];
    for (const environment of environmentsRef.current) {
      if (environment.connection.phase !== "connected") continue;
      const result = await listTerminalsCommand({
        environmentId: environment.environmentId,
        input: {},
      });
      if (result._tag === "Failure") continue;
      for (const terminal of result.value.terminals) {
        const thread = [...getWorld().values()].find(
          (candidate) =>
            candidate.environmentId === environment.environmentId &&
            candidate.threadId === terminal.threadId,
        );
        records.push({
          environmentId: environment.environmentId,
          threadId: terminal.threadId,
          threadTitle: thread?.title ?? terminal.threadId,
          terminalId: terminal.terminalId,
          label: terminal.label,
          status: terminal.status,
          hasRunningSubprocess: terminal.hasRunningSubprocess,
          cwd: terminal.cwd,
        });
      }
    }
    return records;
  }, [getWorld, listTerminalsCommand]);

  const readTerminal = useCallback(
    async (args: { environmentId: string; threadId: string; terminalId: string }) => {
      const result = await readTerminalCommand({
        environmentId: EnvironmentId.make(args.environmentId),
        input: { threadId: args.threadId, terminalId: args.terminalId },
      });
      if (result._tag === "Failure") {
        throw new OrchestratorToolError("That terminal could not be read.");
      }
      return {
        history: result.value.history,
        status: result.value.status,
        label: result.value.label,
      };
    },
    [readTerminalCommand],
  );

  const writeTerminal = useCallback(
    async (args: { environmentId: string; threadId: string; terminalId: string; data: string }) => {
      const result = await writeTerminalCommand({
        environmentId: EnvironmentId.make(args.environmentId),
        input: {
          threadId: args.threadId,
          terminalId: args.terminalId,
          data: args.data,
        },
      });
      if (result._tag === "Failure") {
        throw new OrchestratorToolError("That terminal could not be written to.");
      }
    },
    [writeTerminalCommand],
  );

  return {
    describeSelf,
    describeRuntime,
    describeUsage,
    lookup,
    runCommand,
    openWebsite,
    listProjects,
    createProjectFromFolder,
    inspectProject,
    listTerminals,
    readTerminal,
    writeTerminal,
  };
}
